import { Op } from 'sequelize';
import Strategy from '../models/Strategy';
import Signal from '../models/Signal';
import Trade from '../models/Trade';
import IntegrationSecret from '../models/IntegrationSecret';
import { binanceWs, WsKline } from '../services/binanceWs';
import { mt5NativeService } from '../integrations/metatrader/mt5Native.service';
import { spreadAnalyzer, SpreadConfig } from '../services/spreadAnalyzer';
import { lucyOrchestrator } from '../services/lucyOrchestrator.service';
import { LUCY_INTEGRATION } from '../integrations/lucy/lucy.pending';
import {
  strategyEngine,
  StrategyConfig as EngineConfig,
  MarketContext,
  EvaluatedIndicators,
  StrategySignal,
} from './StrategyEngine';
import { workerLogger, tradeLogger } from '../utils/logger';
import { integrationRegistry } from '../integrations';
import { signedPnlPct, spreadPnlPct, evaluateRiskLimits } from './pnl';
import { StrategyState, recordStrategyTelemetry } from './StrategyState';
import { OrderExecutor } from './OrderExecutor';
import { tradingEngine } from './TradingEngine';
import { BrokerId } from './engine.types';
import { evaluateJcAcademyStrategy, evaluateJcExitAndTrail } from './jcAcademy/jcAcademy.strategies';
import { getJcPreset, getZonedClock } from './jcAcademy/jcAcademy.types';
import { computeInitialSlTpPrices, evaluateCustomRiskAndTrail } from './riskManagement';

interface JcDailyTracker {
  dayKey: string;
  entries: number;
  consecutiveLosses: number;
  lastSlAt: number;
  lastClosedAt: number;
}

export class StrategyRunner {
  private jcDaily = new Map<number, JcDailyTracker>();

  constructor(private orderExecutor: OrderExecutor) {}

  private async fetchKlines(
    broker: string,
    symbol: string,
    interval: string,
    limit = 300
  ): Promise<WsKline[]> {
    if (broker === 'mt5') {
      return mt5NativeService.getKlines(symbol, interval, limit);
    }
    return binanceWs.getKlines(symbol, interval);
  }

  private async loadJcDaily(strategyId: number, dayKey: string): Promise<JcDailyTracker> {
    const cached = this.jcDaily.get(strategyId);
    if (cached && cached.dayKey === dayKey) return cached;

    try {
      const key = `jc_day_${strategyId}`.slice(0, 40);
      const row = await IntegrationSecret.findOne({ where: { id: key } });
      if (row?.secretEnc) {
        const parsed = JSON.parse(row.secretEnc) as Partial<JcDailyTracker>;
        if (parsed.dayKey === dayKey) {
          const restored: JcDailyTracker = {
            dayKey,
            entries: Number(parsed.entries) || 0,
            consecutiveLosses: Number(parsed.consecutiveLosses) || 0,
            lastSlAt: Number(parsed.lastSlAt) || 0,
            lastClosedAt: Number(parsed.lastClosedAt) || 0,
          };
          this.jcDaily.set(strategyId, restored);
          return restored;
        }
      }
    } catch {
      /* fallback en memoria */
    }

    const fresh: JcDailyTracker = { dayKey, entries: 0, consecutiveLosses: 0, lastSlAt: 0, lastClosedAt: 0 };
    this.jcDaily.set(strategyId, fresh);
    return fresh;
  }

  /**
   * Equivalente a ultima_salida_engano(simbolo) en BOTJCACAD2026:
   * combina la última salida registrada en memoria/tracker y el último Trade cerrado en PostgreSQL
   * (incluyendo cierres externos detectados por el reconciliador del broker).
   */
  private async getLatestClosedTradeMs(strategyId: number, tracker?: JcDailyTracker): Promise<number | null> {
    let latest = tracker?.lastClosedAt || 0;
    try {
      const lastClosed = await Trade.findOne({
        where: { strategyId, status: 'closed' },
        order: [['closedAt', 'DESC']],
        attributes: ['closedAt', 'updatedAt'],
      });
      const ts = lastClosed?.closedAt
        ? new Date(lastClosed.closedAt).getTime()
        : lastClosed?.updatedAt
          ? new Date(lastClosed.updatedAt).getTime()
          : 0;
      if (Number.isFinite(ts) && ts > latest) {
        latest = ts;
        if (tracker) tracker.lastClosedAt = latest;
      }
    } catch {
      /* fallback al tracker */
    }
    return latest > 0 ? latest : null;
  }

  private async saveJcDaily(strategyId: number, userId: number, tracker: JcDailyTracker): Promise<void> {
    this.jcDaily.set(strategyId, tracker);
    try {
      const key = `jc_day_${strategyId}`.slice(0, 40);
      await IntegrationSecret.upsert({
        id: key,
        secretEnc: JSON.stringify(tracker),
        updatedBy: userId,
      });
    } catch {
      /* no bloquear trading por fallo de persistencia auxiliar */
    }
  }

  private async persistTrailingState(state: StrategyState): Promise<void> {
    if (!state.tradeId) return;
    try {
      const trade = await Trade.findByPk(state.tradeId);
      if (!trade || trade.status !== 'open') return;
      const existingRaw = (trade.raw || {}) as Record<string, unknown>;
      await trade.update({
        raw: {
          ...existingRaw,
          peakPrice: state.peakPrice ?? null,
          trailingSlPrice: state.trailingSlPrice ?? null,
          sl: state.trailingSlPrice ?? state.slPrice ?? existingRaw.sl ?? null,
          tp: state.tpPrice ?? existingRaw.tp ?? null,
          tp1Hit: Boolean(state.tp1Hit),
          spikeCount: state.spikeCount ?? 0,
          jcTag: state.jcTag ?? existingRaw.jcTag ?? null,
          jcMeta: state.jcMeta ?? existingRaw.jcMeta ?? null,
        },
      });
    } catch {
      /* mantener estado en memoria */
    }
  }

  private isBlockedByCustomRiskLimits(
    config: EngineConfig,
    tracker: JcDailyTracker,
    now: number
  ): boolean {
    const risk = config.riskConfig;
    if (!risk) return false;
    if (risk.dailyQuota && risk.dailyQuota > 0 && tracker.entries >= risk.dailyQuota) return true;
    if (
      risk.maxConsecutiveLosses &&
      risk.maxConsecutiveLosses > 0 &&
      tracker.consecutiveLosses >= risk.maxConsecutiveLosses
    ) {
      return true;
    }
    if (
      risk.cooldownAfterSlMin &&
      risk.cooldownAfterSlMin > 0 &&
      tracker.lastSlAt > 0 &&
      now - tracker.lastSlAt < risk.cooldownAfterSlMin * 60_000
    ) {
      return true;
    }
    return false;
  }

  private async handleCustomRiskInPosition(
    strategy: Strategy,
    config: EngineConfig,
    state: StrategyState,
    ctx: MarketContext,
    states: Map<number, StrategyState>,
    tracker: JcDailyTracker
  ): Promise<boolean> {
    if (!config.riskConfig) return false;
    const lastBar = ctx.klines[ctx.klines.length - 1];
    const prevTrailingSl = state.trailingSlPrice;
    const riskEval = evaluateCustomRiskAndTrail(
      ctx.currentPrice,
      lastBar ? lastBar.high : ctx.currentPrice,
      lastBar ? lastBar.low : ctx.currentPrice,
      state,
      config
    );
    state.peakPrice = riskEval.nextPeakPrice;
    state.trailingSlPrice = riskEval.nextTrailingSlPrice;

    if (riskEval.shouldClose) {
      const pnl = signedPnlPct(state.side, state.entryPrice, ctx.currentPrice);
      if (pnl < 0) {
        tracker.consecutiveLosses += 1;
        if (riskEval.reason === 'stop_loss') tracker.lastSlAt = ctx.timestamp;
      } else {
        tracker.consecutiveLosses = 0;
      }
      tracker.lastClosedAt = ctx.timestamp;
      await this.saveJcDaily(strategy.id, strategy.userId, tracker);
      await this.orderExecutor.closeTrade(
        strategy,
        config,
        state,
        riskEval.reason || 'stop_loss',
        states,
        ctx.currentPrice
      );
      return true;
    }

    if (
      riskEval.updatedStopNote &&
      riskEval.nextTrailingSlPrice != null &&
      riskEval.nextTrailingSlPrice !== prevTrailingSl &&
      state.ticket
    ) {
      const mod = await tradingEngine.modifyPosition({
        brokerId: config.broker as BrokerId,
        ticket: state.ticket,
        userId: strategy.userId,
        brokerAccountId: config.brokerAccountId,
        sl: riskEval.nextTrailingSlPrice,
      });
      if (mod.success) {
        workerLogger.info(
          `#${strategy.id} ${strategy.name} | SL actualizado en ${config.broker}: ${riskEval.updatedStopNote} -> ${riskEval.nextTrailingSlPrice}`
        );
      }
      await this.persistTrailingState(state);
    } else if (state.peakPrice !== riskEval.nextPeakPrice) {
      await this.persistTrailingState(state);
    }

    return false;
  }

  private async syncTrailingAndPartialExit(
    strategy: Strategy,
    config: EngineConfig,
    state: StrategyState,
    prevTp1Hit: boolean,
    prevTrailingSl: number | undefined,
    exitEval: ReturnType<typeof evaluateJcExitAndTrail>
  ): Promise<void> {
    // 1. Cierre parcial 50% en TP1 para US100 Sweep+FVG (BJ26F)
    if (
      !prevTp1Hit &&
      exitEval.tp1Hit &&
      state.ticket &&
      state.quantity &&
      state.quantity > 0.01 &&
      config.jcPreset === 'us100_sweep_fvg'
    ) {
      const halfQty = Math.max(0.01, Number((state.quantity / 2).toFixed(2)));
      if (halfQty < state.quantity) {
        const partRes = await tradingEngine.partialClosePosition({
          brokerId: config.broker as BrokerId,
          ticket: state.ticket,
          volume: halfQty,
          userId: strategy.userId,
          brokerAccountId: config.brokerAccountId,
        });
        if (partRes.success) {
          state.quantity = Number((state.quantity - halfQty).toFixed(4));
          workerLogger.info(
            `#${strategy.id} ${strategy.name} | BJ26F TP1 1.5R: cierre parcial 50% (${halfQty}) ejecutado; restante=${state.quantity}`
          );
        }
      }
    }

    // 2. Mover Stop Loss real en el broker (Candado Oro / Piso SL US30 / Break Even)
    if (
      exitEval.updatedStopNote &&
      exitEval.nextTrailingSlPrice != null &&
      exitEval.nextTrailingSlPrice !== prevTrailingSl &&
      state.ticket
    ) {
      const mod = await tradingEngine.modifyPosition({
        brokerId: config.broker as BrokerId,
        ticket: state.ticket,
        userId: strategy.userId,
        brokerAccountId: config.brokerAccountId,
        sl: exitEval.nextTrailingSlPrice,
      });
      if (mod.success) {
        workerLogger.info(
          `#${strategy.id} ${strategy.name} | SL real actualizado en ${config.broker}: ${exitEval.updatedStopNote} -> ${exitEval.nextTrailingSlPrice}`
        );
      } else {
        workerLogger.warn(
          `#${strategy.id} ${strategy.name} | No se pudo mover SL en ${config.broker} (${mod.error}); se mantiene vigilancia en Worker.`
        );
      }
    }

    // 3. Persistir peakPrice / trailingSlPrice / tp1Hit en PostgreSQL
    if (
      exitEval.updatedStopNote ||
      exitEval.tp1Hit !== prevTp1Hit ||
      state.peakPrice !== exitEval.nextPeakPrice
    ) {
      await this.persistTrailingState(state);
    }
  }

  async processStrategy(
    strategy: Strategy,
    states: Map<number, StrategyState>,
    errors: string[],
    ensureSubscribed: (symbol: string, interval: string) => Promise<void>
  ): Promise<void> {
    const config = strategy.config as unknown as EngineConfig;
    if (!config || !config.broker || !config.symbol) return;

    const interval = config.interval || '1m';
    if (config.broker !== 'mt5') {
      await ensureSubscribed(config.symbol, interval);
      if (config.type === 'spread_zscore' && config.pairSymbol) {
        await ensureSubscribed(config.pairSymbol, interval);
      }
    }

    if (config.type === 'spread_zscore') {
      await this.processSpreadStrategy(strategy, config, states, errors);
    } else if (config.type === 'lucy') {
      await this.processLucyStrategy(strategy, config, states, errors);
    } else if (config.type === 'thought_tree' || (Array.isArray(config.subStrategies) && config.subStrategies.length > 0)) {
      await this.processThoughtTreeStrategy(strategy, config, states, errors);
    } else if (config.type === 'jc_academy') {
      await this.processJcAcademyStrategy(strategy, config, states, errors);
    } else {
      await this.processIndicatorStrategy(strategy, config, states, errors);
    }
  }

  async processSpreadStrategy(
    strategy: Strategy,
    config: EngineConfig,
    states: Map<number, StrategyState>,
    errors: string[]
  ): Promise<void> {
    if (!config.pairSymbol) return;

    const spreadConfig: SpreadConfig = {
      symbol: config.symbol,
      pairSymbol: config.pairSymbol,
      lookbackPeriod: config.lookback || 100,
      zscoreEntry: config.zscore_entry || 2.0,
      zscoreExit: config.zscore_exit || 0.5,
      klinesInterval: config.interval || '1m',
    };

    const signal = await spreadAnalyzer.analyze(spreadConfig);
    const state = states.get(strategy.id);

    workerLogger.info(
      `#${strategy.id} ${strategy.name} | SPREAD ${config.symbol}/${config.pairSymbol} | zScore=${signal.zScore.toFixed(2)} | action=${signal.action} | pos=${state?.inPosition ? 'OPEN' : 'NONE'}`
    );

    if (state?.inPosition) {
      const opposite =
        (state.side === 'buy' && signal.action === 'sell_spread') ||
        (state.side === 'sell' && signal.action === 'buy_spread');
      if (signal.action === 'close' || opposite) {
        await this.orderExecutor.closeTrade(
          strategy,
          config,
          state,
          'signal_exit',
          states,
          signal.price1,
          signal.price2
        );
      } else if (config.stop_loss_pct || config.take_profit_pct) {
        await this.checkSpreadRiskLimits(strategy, config, state, signal.price1, signal.price2, states);
      }
    } else if (signal.action === 'buy_spread' || signal.action === 'sell_spread') {
      await this.orderExecutor.openSpread(strategy, config, signal, states, errors);
    }
  }

  async processLucyStrategy(
    strategy: Strategy,
    config: EngineConfig,
    states: Map<number, StrategyState>,
    errors: string[]
  ): Promise<void> {
    if (LUCY_INTEGRATION.pending) {
      workerLogger.info(`#${strategy.id} ${strategy.name} | LUCY pendiente — ${LUCY_INTEGRATION.reason}`);
      return;
    }

    const klines = binanceWs.getKlines(config.symbol, config.interval || '1m');
    if (klines.length < 30) return;

    const indicators = strategyEngine.computeIndicators(
      klines.map((k) => k.close),
      config.indicators || {}
    );

    const result = await lucyOrchestrator.runPipeline(strategy, klines, indicators);
    const state = states.get(strategy.id);

    workerLogger.info(
      `#${strategy.id} ${strategy.name} | LUCY ${config.symbol} | action=${result.action} | conf=${result.confidence.toFixed(2)} | pos=${state?.inPosition ? 'OPEN' : 'NONE'} | ${result.reason}`
    );

    const ctx: MarketContext = {
      symbol: config.symbol,
      interval: config.interval || '1m',
      klines,
      closes: klines.map((k) => k.close),
      highs: klines.map((k) => k.high),
      lows: klines.map((k) => k.low),
      volumes: klines.map((k) => k.volume),
      currentPrice: result.price,
      timestamp: Date.now(),
    };

    if (!lucyOrchestrator.shouldAutoExecute(config, result)) {
      if (state?.inPosition && result.action === 'exit') {
        await this.orderExecutor.closeTrade(strategy, config, state, result.reason, states, ctx.currentPrice);
      }
      return;
    }

    if (state?.inPosition) {
      const opposite =
        (state.side === 'buy' && result.action === 'enter_short') ||
        (state.side === 'sell' && result.action === 'enter_long');
      if (result.action === 'exit' || opposite) {
        await this.orderExecutor.closeTrade(strategy, config, state, result.reason, states, ctx.currentPrice);
      } else if (config.stop_loss_pct || config.take_profit_pct) {
        await this.checkRiskLimits(strategy, config, state, ctx.currentPrice, states);
      }
    } else if (result.action === 'enter_long' || result.action === 'enter_short') {
      const side = result.action === 'enter_long' ? 'buy' : 'sell';
      await this.orderExecutor.openTrade(strategy, config, side, ctx.currentPrice, states, errors, true);
    }
  }

  async processJcAcademyStrategy(
    strategy: Strategy,
    config: EngineConfig,
    states: Map<number, StrategyState>,
    errors: string[]
  ): Promise<void> {
    const preset = getJcPreset(config.jcPreset || 'doble_engano');
    const interval = config.interval || preset?.interval || '5m';
    const klines = await this.fetchKlines(config.broker, config.symbol, interval, 350);
    if (klines.length < 15) return;

    const now = Date.now();
    const ctx: MarketContext = {
      symbol: config.symbol,
      interval,
      klines,
      closes: klines.map((k) => k.close),
      highs: klines.map((k) => k.high),
      lows: klines.map((k) => k.low),
      volumes: klines.map((k) => k.volume),
      currentPrice: klines[klines.length - 1].close,
      timestamp: now,
    };

    const state = states.get(strategy.id);
    const dayKey = getZonedClock(now, 'America/Guayaquil').dayKey;
    const tracker = await this.loadJcDaily(strategy.id, dayKey);

    // 1. Si hay posición abierta, gestionar candado / piso progresivo / cierre parcial / spikes / cierre horario / cronómetro
    if (state?.inPosition) {
      const timerExit = strategyEngine.shouldAutoCloseByTime(config.timeFilter, now, state.entryTime);
      if (timerExit.shouldClose) {
        tracker.lastClosedAt = now;
        await this.saveJcDaily(strategy.id, strategy.userId, tracker);
        await this.orderExecutor.closeTrade(
          strategy,
          config,
          state,
          timerExit.reason || 'cierre_horario',
          states,
          ctx.currentPrice
        );
        return;
      }

      const prevTp1Hit = Boolean(state.tp1Hit);
      const prevTrailingSl = state.trailingSlPrice;
      const exitEval = evaluateJcExitAndTrail(ctx, config, state);
      state.peakPrice = exitEval.nextPeakPrice;
      state.trailingSlPrice = exitEval.nextTrailingSlPrice;
      state.tp1Hit = exitEval.tp1Hit;
      state.spikeCount = exitEval.spikeCount;

      if (exitEval.shouldClose) {
        const pnl = signedPnlPct(state.side, state.entryPrice, ctx.currentPrice);
        if (pnl < 0) {
          tracker.consecutiveLosses += 1;
          if (exitEval.reason === 'stop_loss') tracker.lastSlAt = now;
        } else {
          tracker.consecutiveLosses = 0;
        }
        tracker.lastClosedAt = now;
        await this.saveJcDaily(strategy.id, strategy.userId, tracker);
        await this.orderExecutor.closeTrade(
          strategy,
          config,
          state,
          exitEval.reason || 'jc_exit',
          states,
          ctx.currentPrice
        );
        return;
      }

      await this.syncTrailingAndPartialExit(strategy, config, state, prevTp1Hit, prevTrailingSl, exitEval);

      if (config.stop_loss_pct || config.take_profit_pct) {
        await this.checkRiskLimits(strategy, config, state, ctx.currentPrice, states);
      }
      return;
    }

    // 2. Protecciones diarias (cupo, racha máxima de pérdidas y cooldown tras SL)
    const dailyQuota = config.jcParams?.dailyQuota ?? preset?.defaultParams.dailyQuota ?? 0;
    const maxLosses =
      config.jcParams?.maxConsecutiveLosses ?? preset?.defaultParams.maxConsecutiveLosses ?? 0;
    const cooldownMin =
      config.jcParams?.cooldownAfterSlMin ?? preset?.defaultParams.cooldownAfterSlMin ?? 0;

    if (dailyQuota > 0 && tracker.entries >= dailyQuota) return;
    if (maxLosses > 0 && tracker.consecutiveLosses >= maxLosses) return;
    if (cooldownMin > 0 && tracker.lastSlAt > 0 && now - tracker.lastSlAt < cooldownMin * 60 * 1000) {
      return;
    }

    // 3. Evaluar señal JC Academy (combinada con indicadores si el usuario agregó nodos al árbol)
    const indicators =
      config.indicators && Object.keys(config.indicators).length > 0
        ? strategyEngine.computeIndicators(ctx.closes, config.indicators)
        : {};
    const lastExitTimeMs = await this.getLatestClosedTradeMs(strategy.id, tracker);
    const signal = strategyEngine.evaluate(strategy.id, ctx, config, indicators, {
      lastExitTimeMs,
    }) as ReturnType<typeof evaluateJcAcademyStrategy>;
    await this.logSignal(strategy, signal, indicators);

    workerLogger.info(
      `#${strategy.id} ${strategy.name} | JC ${signal.tag || preset?.tag || 'BJ26'} ${config.symbol} | action=${signal.action} | conf=${signal.confidence.toFixed(2)} | ${signal.reason}`
    );
    recordStrategyTelemetry(strategy.id, {
      kind: signal.action === 'hold' ? 'scan' : 'signal',
      action: signal.action,
      message: signal.reason || `Escaneo ${config.symbol}`,
      price: ctx.currentPrice,
      confidence: signal.confidence,
      blockedByRisk: signal.action === 'hold' ? null : undefined,
    });

    if (signal.action === 'enter_long' || signal.action === 'enter_short') {
      const side = signal.action === 'enter_long' ? 'buy' : 'sell';
      const effectiveConfig: EngineConfig =
        signal.sizeMultiplier && signal.sizeMultiplier > 1
          ? { ...config, quantity: Number((config.quantity * signal.sizeMultiplier).toFixed(6)) }
          : config;

      await this.orderExecutor.openTrade(
        strategy,
        effectiveConfig,
        side,
        ctx.currentPrice,
        states,
        errors,
        false,
        {
          slPrice: signal.slPrice,
          tpPrice: signal.tpPrice,
          comment: signal.tag || preset?.tag,
        }
      );

      const opened = states.get(strategy.id);
      if (opened?.inPosition) {
        tracker.entries += 1;
        await this.saveJcDaily(strategy.id, strategy.userId, tracker);
        opened.peakPrice = opened.entryPrice;
        opened.slPrice = signal.slPrice;
        opened.trailingSlPrice = signal.slPrice;
        opened.tpPrice = signal.tpPrice;
        opened.jcTag = signal.tag || preset?.tag;
        opened.jcMeta = signal.meta;
        await this.persistTrailingState(opened);
      }
    }
  }

  /**
   * Evalúa un Árbol de Pensamiento compuesto por sub-estrategias PROPIAS del mismo usuario
   * más nodos condicionales locales (RSI/EMA/MACD/Bollinger/Horario/JC).
   * Aislamiento estricto: jamás carga estrategias de otro userId.
   */
  async processThoughtTreeStrategy(
    strategy: Strategy,
    config: EngineConfig,
    states: Map<number, StrategyState>,
    errors: string[]
  ): Promise<void> {
    const interval = config.interval || '15m';
    const klines = await this.fetchKlines(config.broker, config.symbol, interval, 350);
    if (klines.length < 15) return;

    const now = Date.now();
    const ctx: MarketContext = {
      symbol: config.symbol,
      interval,
      klines,
      closes: klines.map((k) => k.close),
      highs: klines.map((k) => k.high),
      lows: klines.map((k) => k.low),
      volumes: klines.map((k) => k.volume),
      currentPrice: klines[klines.length - 1].close,
      timestamp: now,
    };

    const state = states.get(strategy.id);

    // Si hay posición abierta y provino de un nodo JC, aplicar gestión dinámica de salida/candado
    if (state?.inPosition && state.jcMeta?.jcPreset) {
      const jcChildCfg: EngineConfig = {
        ...config,
        type: 'jc_academy',
        jcPreset: state.jcMeta.jcPreset as EngineConfig['jcPreset'],
        jcParams: (state.jcMeta.jcParams as EngineConfig['jcParams']) || config.jcParams,
      };
      const prevTp1Hit = Boolean(state.tp1Hit);
      const prevTrailingSl = state.trailingSlPrice;
      const exitEval = evaluateJcExitAndTrail(ctx, jcChildCfg, state);
      state.peakPrice = exitEval.nextPeakPrice;
      state.trailingSlPrice = exitEval.nextTrailingSlPrice;
      state.tp1Hit = exitEval.tp1Hit;
      state.spikeCount = exitEval.spikeCount;
      if (exitEval.shouldClose) {
        await this.orderExecutor.closeTrade(
          strategy,
          config,
          state,
          exitEval.reason || 'tree_jc_exit',
          states,
          ctx.currentPrice
        );
        return;
      }
      await this.syncTrailingAndPartialExit(strategy, jcChildCfg, state, prevTp1Hit, prevTrailingSl, exitEval);
    }

    // Cargar exclusivamente sub-estrategias pertenecientes al MISMO usuario
    const subRefs = (config.subStrategies || []).filter(
      (ref) => Number.isFinite(ref.strategyId) && ref.strategyId !== strategy.id
    );
    const subIds = Array.from(new Set(subRefs.map((r) => Number(r.strategyId))));
    const childRows =
      subIds.length > 0
        ? await Strategy.findAll({
            where: {
              id: { [Op.in]: subIds },
              userId: strategy.userId,
            },
          })
        : [];
    const childMap = new Map(childRows.map((row) => [row.id, row]));

    const entryVotes: Array<{
      label: string;
      action: StrategySignal['action'];
      confidence: number;
      reason: string;
      jcPreset?: EngineConfig['jcPreset'];
      jcParams?: EngineConfig['jcParams'];
      slPrice?: number;
      tpPrice?: number;
      tag?: string;
      meta?: Record<string, unknown>;
    }> = [];
    let exitReason: string | null = null;

    // 1. Evaluar cada sub-estrategia propia conectada al árbol
    const treeLastExitMs = await this.getLatestClosedTradeMs(strategy.id);
    for (const ref of subRefs) {
      const child = childMap.get(Number(ref.strategyId));
      if (!child) continue; // Ignora cualquier ID inexistente o de otro usuario
      const childCfg = child.config as unknown as EngineConfig;
      if (!childCfg) continue;

      const childInds =
        childCfg.indicators && Object.keys(childCfg.indicators).length > 0
          ? strategyEngine.computeIndicators(ctx.closes, childCfg.indicators)
          : {};
      const sig = strategyEngine.evaluate(child.id, ctx, childCfg, childInds, {
        lastExitTimeMs: treeLastExitMs,
      }) as StrategySignal & {
        slPrice?: number;
        tpPrice?: number;
        tag?: string;
        meta?: Record<string, unknown>;
      };

      if (ref.role === 'exit') {
        if (sig.action === 'exit') {
          exitReason = `Sub-estrategia salida (${child.name}): ${sig.reason}`;
        }
        continue;
      }

      if (sig.action === 'exit') {
        exitReason = `${child.name}: ${sig.reason}`;
      }

      entryVotes.push({
        label: child.name,
        action: sig.action,
        confidence: sig.confidence,
        reason: `${child.name}: ${sig.reason}`,
        jcPreset: childCfg.type === 'jc_academy' ? childCfg.jcPreset : undefined,
        jcParams: childCfg.type === 'jc_academy' ? childCfg.jcParams : undefined,
        slPrice: sig.slPrice,
        tpPrice: sig.tpPrice,
        tag: sig.tag,
        meta: sig.meta,
      });
    }

    // 2. Evaluar nodos condicionales propios del árbol (indicadores o motor JC propio)
    const localIndicators =
      config.indicators && Object.keys(config.indicators).length > 0
        ? strategyEngine.computeIndicators(ctx.closes, config.indicators)
        : {};

    if (config.jcPreset) {
      const localJc = evaluateJcAcademyStrategy(
        strategy.id,
        ctx,
        { ...config, type: 'jc_academy' },
        { lastExitTimeMs: treeLastExitMs }
      );
      entryVotes.push({
        label: localJc.tag,
        action: localJc.action,
        confidence: localJc.confidence,
        reason: localJc.reason,
        jcPreset: config.jcPreset,
        jcParams: config.jcParams,
        slPrice: localJc.slPrice,
        tpPrice: localJc.tpPrice,
        tag: localJc.tag,
        meta: localJc.meta,
      });
    }

    const hasLocalEntry = Array.isArray(config.entryConditions) && config.entryConditions.length > 0;
    const hasLocalExit = Array.isArray(config.exitConditions) && config.exitConditions.length > 0;
    if (hasLocalEntry || hasLocalExit) {
      const localIndSig = strategyEngine.evaluate(
        strategy.id,
        ctx,
        { ...config, type: 'indicator_combination' },
        localIndicators
      );
      if (localIndSig.action === 'exit') {
        exitReason = localIndSig.reason;
      }
      if (hasLocalEntry) {
        entryVotes.push({
          label: 'Indicadores',
          action: localIndSig.action,
          confidence: localIndSig.confidence,
          reason: localIndSig.reason,
        });
      }
    }

    // 3. Resolver salida si ya estamos dentro
    const dayKey = getZonedClock(now, config.timeFilter?.timezone || 'America/Guayaquil').dayKey;
    const treeTracker = await this.loadJcDaily(strategy.id, dayKey);
    if (state?.inPosition) {
      const timerExit = strategyEngine.shouldAutoCloseByTime(config.timeFilter, now, state.entryTime);
      if (timerExit.shouldClose) {
        treeTracker.lastClosedAt = now;
        await this.saveJcDaily(strategy.id, strategy.userId, treeTracker);
        await this.orderExecutor.closeTrade(
          strategy,
          config,
          state,
          timerExit.reason || 'cierre_horario',
          states,
          ctx.currentPrice
        );
        return;
      }
      if (exitReason) {
        treeTracker.lastClosedAt = now;
        await this.saveJcDaily(strategy.id, strategy.userId, treeTracker);
        await this.orderExecutor.closeTrade(strategy, config, state, exitReason, states, ctx.currentPrice);
        return;
      }
      if (config.riskConfig) {
        const closed = await this.handleCustomRiskInPosition(
          strategy,
          config,
          state,
          ctx,
          states,
          treeTracker
        );
        if (closed) return;
      } else if (config.stop_loss_pct || config.take_profit_pct) {
        await this.checkRiskLimits(strategy, config, state, ctx.currentPrice, states);
      }
      return;
    }

    // 4. Respetar horario/cronómetro y límites diarios del árbol antes de abrir
    if (config.timeFilter && !strategyEngine.isWithinTimeFilter(config.timeFilter, now)) {
      return;
    }
    if (this.isBlockedByCustomRiskLimits(config, treeTracker, now)) {
      return;
    }

    // 5. Combinar votos según lógica del árbol (AND = consenso, OR = cualquiera) y dirección
    if (entryVotes.length === 0) return;

    const longVotes =
      config.direction === 'short' ? [] : entryVotes.filter((v) => v.action === 'enter_long');
    const shortVotes =
      config.direction === 'long' ? [] : entryVotes.filter((v) => v.action === 'enter_short');
    let chosenSide: 'buy' | 'sell' | null = null;
    let winningVotes: typeof entryVotes = [];

    if (config.logic === 'OR') {
      const bestLong = longVotes.sort((a, b) => b.confidence - a.confidence)[0];
      const bestShort = shortVotes.sort((a, b) => b.confidence - a.confidence)[0];
      if (bestLong && (!bestShort || bestLong.confidence >= bestShort.confidence)) {
        chosenSide = 'buy';
        winningVotes = longVotes;
      } else if (bestShort) {
        chosenSide = 'sell';
        winningVotes = shortVotes;
      }
    } else {
      // AND: todos los nodos del árbol deben aprobar la misma dirección
      if (longVotes.length === entryVotes.length) {
        chosenSide = 'buy';
        winningVotes = longVotes;
      } else if (shortVotes.length === entryVotes.length) {
        chosenSide = 'sell';
        winningVotes = shortVotes;
      }
    }

    if (!chosenSide || winningVotes.length === 0) return;

    const jcVote = winningVotes.find((v) => v.jcPreset);
    const combinedSignal: StrategySignal = {
      strategyId: strategy.id,
      action: chosenSide === 'buy' ? 'enter_long' : 'enter_short',
      confidence:
        winningVotes.reduce((sum, v) => sum + v.confidence, 0) / winningVotes.length,
      reason: `Árbol (${config.logic}): ${winningVotes.map((v) => v.reason).join(' | ')}`,
      indicators: localIndicators,
      timestamp: now,
      price: ctx.currentPrice,
    };

    await this.logSignal(strategy, combinedSignal, localIndicators);
    workerLogger.info(
      `#${strategy.id} ${strategy.name} | TREE ${config.symbol} | action=${combinedSignal.action} | ${combinedSignal.reason}`
    );

    const customSlTp = !jcVote && config.riskConfig
      ? computeInitialSlTpPrices(chosenSide, ctx.currentPrice, config)
      : {};

    await this.orderExecutor.openTrade(
      strategy,
      config,
      chosenSide,
      ctx.currentPrice,
      states,
      errors,
      false,
      jcVote
        ? {
            slPrice: jcVote.slPrice,
            tpPrice: jcVote.tpPrice,
            comment: jcVote.tag,
          }
        : customSlTp.slPrice || customSlTp.tpPrice
          ? {
              slPrice: customSlTp.slPrice,
              tpPrice: customSlTp.tpPrice,
              orderType: config.riskConfig?.orderType,
            }
          : undefined
    );

    const opened = states.get(strategy.id);
    if (opened?.inPosition) {
      treeTracker.entries += 1;
      await this.saveJcDaily(strategy.id, strategy.userId, treeTracker);
      if (jcVote) {
        opened.peakPrice = opened.entryPrice;
        opened.slPrice = jcVote.slPrice;
        opened.trailingSlPrice = jcVote.slPrice;
        opened.tpPrice = jcVote.tpPrice;
        opened.jcTag = jcVote.tag;
        opened.jcMeta = {
          ...(jcVote.meta || {}),
          jcPreset: jcVote.jcPreset,
          jcParams: jcVote.jcParams,
        };
        await this.persistTrailingState(opened);
      } else if (customSlTp.slPrice || customSlTp.tpPrice || config.riskConfig) {
        opened.peakPrice = opened.entryPrice;
        opened.slPrice = customSlTp.slPrice;
        opened.trailingSlPrice = customSlTp.slPrice;
        opened.tpPrice = customSlTp.tpPrice;
        await this.persistTrailingState(opened);
      }
    }
  }

  async processIndicatorStrategy(
    strategy: Strategy,
    config: EngineConfig,
    states: Map<number, StrategyState>,
    errors: string[]
  ): Promise<void> {
    const klines = await this.fetchKlines(config.broker, config.symbol, config.interval || '1m', 250);
    if (klines.length < 30) return;

    const now = Date.now();
    const ctx: MarketContext = {
      symbol: config.symbol,
      interval: config.interval || '1m',
      klines,
      closes: klines.map((k) => k.close),
      highs: klines.map((k) => k.high),
      lows: klines.map((k) => k.low),
      volumes: klines.map((k) => k.volume),
      currentPrice: klines[klines.length - 1].close,
      timestamp: now,
    };

    const indicators = strategyEngine.computeIndicators(ctx.closes, config.indicators || {});
    const signal = strategyEngine.evaluate(strategy.id, ctx, config, indicators);
    const state = states.get(strategy.id);
    const dayKey = getZonedClock(now, config.timeFilter?.timezone || 'America/Guayaquil').dayKey;
    const tracker = await this.loadJcDaily(strategy.id, dayKey);

    await this.logSignal(strategy, signal, indicators);

    workerLogger.info(
      `#${strategy.id} ${strategy.name} | ${config.symbol} | action=${signal.action} | conf=${signal.confidence.toFixed(2)} | pos=${state?.inPosition ? 'OPEN' : 'NONE'} | ${signal.reason}`
    );
    recordStrategyTelemetry(strategy.id, {
      kind: signal.action === 'hold' ? 'scan' : 'signal',
      action: signal.action,
      message: signal.reason || `Escaneo ${config.symbol}`,
      price: ctx.currentPrice,
      confidence: signal.confidence,
      blockedByRisk: signal.action === 'hold' ? null : undefined,
    });

    if (state?.inPosition) {
      const timerExit = strategyEngine.shouldAutoCloseByTime(
        config.timeFilter,
        ctx.timestamp,
        state.entryTime
      );
      if (timerExit.shouldClose) {
        tracker.lastClosedAt = now;
        await this.saveJcDaily(strategy.id, strategy.userId, tracker);
        await this.orderExecutor.closeTrade(
          strategy,
          config,
          state,
          timerExit.reason || 'cierre_horario',
          states,
          ctx.currentPrice
        );
      } else if (signal.action === 'exit') {
        tracker.lastClosedAt = now;
        await this.saveJcDaily(strategy.id, strategy.userId, tracker);
        await this.orderExecutor.closeTrade(strategy, config, state, signal.reason, states, ctx.currentPrice);
      } else if (config.riskConfig) {
        await this.handleCustomRiskInPosition(strategy, config, state, ctx, states, tracker);
      } else if (config.stop_loss_pct || config.take_profit_pct) {
        await this.checkRiskLimits(strategy, config, state, ctx.currentPrice, states);
      }
    } else if (signal.action === 'enter_long' || signal.action === 'enter_short') {
      if (this.isBlockedByCustomRiskLimits(config, tracker, now)) return;

      const side = signal.action === 'enter_long' ? 'buy' : 'sell';
      const { slPrice, tpPrice } = computeInitialSlTpPrices(side, ctx.currentPrice, config);
      await this.orderExecutor.openTrade(
        strategy,
        config,
        side,
        ctx.currentPrice,
        states,
        errors,
        false,
        slPrice || tpPrice || config.riskConfig?.orderType
          ? { slPrice, tpPrice, orderType: config.riskConfig?.orderType }
          : undefined
      );

      const opened = states.get(strategy.id);
      if (opened?.inPosition) {
        tracker.entries += 1;
        await this.saveJcDaily(strategy.id, strategy.userId, tracker);
        if (slPrice || tpPrice || config.riskConfig) {
          opened.peakPrice = opened.entryPrice;
          opened.slPrice = slPrice;
          opened.trailingSlPrice = slPrice;
          opened.tpPrice = tpPrice;
          await this.persistTrailingState(opened);
        }
      }
    }
  }

  async checkRiskLimits(
    strategy: Strategy,
    config: EngineConfig,
    state: StrategyState,
    currentPrice: number,
    states: Map<number, StrategyState>
  ): Promise<void> {
    const pnl = signedPnlPct(state.side, state.entryPrice, currentPrice);
    const trigger = evaluateRiskLimits(pnl, config.stop_loss_pct, config.take_profit_pct);

    if (trigger === 'stop_loss') {
      tradeLogger.info('STOP_LOSS', { strategyId: strategy.id, pnl: `${pnl.toFixed(2)}%` });
      await this.orderExecutor.closeTrade(strategy, config, state, 'stop_loss', states, currentPrice);
    } else if (trigger === 'take_profit') {
      tradeLogger.info('TAKE_PROFIT', { strategyId: strategy.id, pnl: `${pnl.toFixed(2)}%` });
      await this.orderExecutor.closeTrade(strategy, config, state, 'take_profit', states, currentPrice);
    }
  }

  async checkSpreadRiskLimits(
    strategy: Strategy,
    config: EngineConfig,
    state: StrategyState,
    price1: number,
    price2: number,
    states: Map<number, StrategyState>
  ): Promise<void> {
    const pnl = spreadPnlPct(
      state.side,
      state.entryPrice,
      price1,
      state.quantity ?? 0,
      state.pairSide,
      state.pairEntryPrice,
      price2,
      state.pairQuantity ?? 0
    );
    const trigger = evaluateRiskLimits(pnl, config.stop_loss_pct, config.take_profit_pct);

    if (trigger === 'stop_loss') {
      tradeLogger.info('STOP_LOSS', { strategyId: strategy.id, pnl: `${pnl.toFixed(2)}%` });
      await this.orderExecutor.closeTrade(strategy, config, state, 'stop_loss', states, price1, price2);
    } else if (trigger === 'take_profit') {
      tradeLogger.info('TAKE_PROFIT', { strategyId: strategy.id, pnl: `${pnl.toFixed(2)}%` });
      await this.orderExecutor.closeTrade(strategy, config, state, 'take_profit', states, price1, price2);
    }
  }

  async logSignal(strategy: Strategy, signal: any, indicators: EvaluatedIndicators): Promise<void> {
    if (signal.action === 'hold') return;
    const cfg = (strategy.config as any) || {};
    const symbol = signal.symbol || cfg.symbol || '';
    try {
      await Signal.create({
        strategyId: strategy.id,
        userId: strategy.userId,
        symbol,
        action: signal.action,
        confidence: signal.confidence || 0,
        reason: signal.reason || '',
        indicators,
        price: signal.price || 0,
        executed: false,
        source: 'strategy',
      });
      if (signal.action === 'buy' || signal.action === 'sell') {
        void integrationRegistry.dispatchEvent({
          type: 'signal.detected',
          userId: strategy.userId,
          title: strategy.name,
          message: signal.reason || `Oportunidad de ${signal.action === 'buy' ? 'COMPRA' : 'VENTA'} detectada en ${symbol}`,
          symbol,
          side: signal.action,
          broker: cfg.broker || 'binance',
          price: Number(signal.price || 0) || undefined,
          strategyId: strategy.id,
          timestamp: Date.now(),
          meta: {
            strategyName: strategy.name,
            confidence: signal.confidence ?? null,
            source: 'strategy',
            autoExecute: Boolean(strategy.isActive),
          },
        });
      }
    } catch (err: any) {
      workerLogger.error(`[StrategyRunner] Error guardando señal: ${err.message}`);
    }
  }
}
