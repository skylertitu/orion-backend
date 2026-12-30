/**
 * Research backtest (Freqtrade/Jesse-inspired): dry simulation on OHLCV.
 * Does not place live orders and does not touch TradingWorker state.
 */
import { createCcxtExchange, type CcxtBrokerId } from '../engine/ccxt/ccxtFactory';
import { ccxtFetchOhlcv } from '../engine/ccxt/ccxtOps';
import { mt5NativeService } from '../integrations/metatrader/mt5Native.service';
import {
  strategyEngine,
  type MarketContext,
  type StrategyConfig,
} from '../engine/StrategyEngine';
import { WsKline } from '../services/binanceWs';
import { binancePublicGet } from '../services/binancePublic';
import { normalizeSymbol } from '../config/binance';
import { signedPnlPct, evaluateRiskLimits } from '../engine/pnl';
import type { StrategyState } from '../engine/StrategyState';
import {
  computeInitialSlTpPrices,
  evaluateCustomRiskAndTrail,
} from '../engine/riskManagement';
import {
  evaluateJcExitAndTrail,
  type JcEvaluationResult,
} from '../engine/jcAcademy/jcAcademy.strategies';
import { getJcPreset, getZonedClock } from '../engine/jcAcademy/jcAcademy.types';

export interface BacktestTrade {
  side: 'buy' | 'sell';
  entryTime: number;
  exitTime: number;
  durationMin: number;
  entryPrice: number;
  exitPrice: number;
  pnlPct: number;
  rawPnlPct?: number;
  feePct?: number;
  reason: string;
}

export interface BacktestResult {
  broker: string;
  symbol: string;
  interval: string;
  candles: number;
  trades: BacktestTrade[];
  winRate: number;
  profitFactor: number;
  avgDurationMin: number;
  bestHour: string | null;
  totalPnlPct: number;
  grossPnlPct: number;
  totalFeesPct: number;
  maxDrawdownPct: number;
  via: 'ccxt' | 'binance_public' | 'mt5_native';
}

export interface BacktestRequest {
  broker?: CcxtBrokerId | 'mt5';
  symbol: string;
  interval?: string;
  limit?: number;
  config: StrategyConfig;
  feeRate?: number;
  slippagePct?: number;
}

function toKlines(
  rows: Array<[number, number, number, number, number, number]>,
  symbol: string,
  interval: string
): WsKline[] {
  return rows.map((r) => ({
    symbol,
    interval,
    openTime: r[0],
    open: r[1],
    high: r[2],
    low: r[3],
    close: r[4],
    volume: r[5],
    closeTime: r[0],
    isFinal: true,
  }));
}

async function fetchCandles(
  broker: CcxtBrokerId | 'mt5',
  symbol: string,
  interval: string,
  limit: number
): Promise<{
  rows: Array<[number, number, number, number, number, number]>;
  via: 'ccxt' | 'binance_public' | 'mt5_native';
}> {
  if (broker === 'mt5') {
    const mtKlines = await mt5NativeService.getKlines(symbol, interval, limit);
    if (mtKlines.length < 20) {
      throw new Error(
        `No hay velas históricas disponibles para ${symbol} en MT5. Abre MetaTrader 5 en Windows con el símbolo visible en Observación de Mercado.`
      );
    }
    return {
      rows: mtKlines.map((k) => [k.openTime, k.open, k.high, k.low, k.close, k.volume]),
      via: 'mt5_native',
    };
  }

  try {
    const exchange = createCcxtExchange(broker, {});
    const rows = await ccxtFetchOhlcv(exchange, symbol, interval, limit);
    if (rows.length > 10) return { rows, via: 'ccxt' };
  } catch {
    /* public Binance fallback for research */
  }

  const normalized = normalizeSymbol(symbol);
  const qs = new URLSearchParams({
    symbol: normalized,
    interval,
    limit: String(Math.min(1000, Math.max(50, limit))),
  });
  const raw = await binancePublicGet<string[][]>(`/klines?${qs.toString()}`);
  const rows = raw.map((k) => [
    Number(k[0]),
    Number(k[1]),
    Number(k[2]),
    Number(k[3]),
    Number(k[4]),
    Number(k[5]),
  ]) as Array<[number, number, number, number, number, number]>;
  return { rows, via: 'binance_public' };
}

export async function runBacktest(req: BacktestRequest): Promise<BacktestResult> {
  const broker = req.broker || 'binance';
  const symbol = (req.symbol || 'BTCUSDT').toUpperCase();
  const interval = req.interval || req.config.interval || '15m';
  const limit = Math.min(1000, Math.max(80, req.limit || 300));
  const config: StrategyConfig = {
    ...req.config,
    symbol,
    interval,
    broker,
  };

  if (config.type === 'lucy') {
    throw new Error('Backtest no disponible para estrategias Lucy (SDK pendiente)');
  }
  if (config.type === 'spread_zscore') {
    throw new Error('Backtest de spread aún no soportado; usa indicadores (RSI)');
  }

  const { rows, via } = await fetchCandles(broker, symbol, interval, limit);
  const klines = toKlines(rows, symbol, interval);
  const warmup = Math.min(80, Math.floor(klines.length / 3));

  // Pre-extraer series numéricas una sola vez y limitar ventana móvil (bajo consumo de RAM O(N))
  const allCloses = klines.map((k) => k.close);
  const allHighs = klines.map((k) => k.high);
  const allLows = klines.map((k) => k.low);
  const allVolumes = klines.map((k) => k.volume);
  const maxWindow = config.type === 'jc_academy' ? 350 : 220;

  const trades: BacktestTrade[] = [];
  let state: StrategyState | null = null;
  let lastExitTimeMs: number | null = null;
  const tz = config.timeFilter?.timezone || 'America/Guayaquil';
  let dayKey = '';
  let dailyEntries = 0;
  let consecutiveLosses = 0;
  let lastSlAt = 0;

  const feeRate = req.feeRate != null && req.feeRate >= 0 ? req.feeRate : 0.001;
  const slippagePct = req.slippagePct != null && req.slippagePct >= 0 ? req.slippagePct : 0.05;
  const roundtripFeePct = feeRate * 200;

  let equity = 0;
  let grossEquity = 0;
  let totalFees = 0;
  let peak = 0;
  let maxDrawdownPct = 0;

  const recordClose = (exitPrice: number, exitTime: number, reason: string) => {
    if (!state) return;
    const rawPnl = signedPnlPct(state.side, state.entryPrice, exitPrice);
    const netPnl = rawPnl - roundtripFeePct - slippagePct;
    const durationMin = Math.max(0, Math.round(((exitTime - state.entryTime) / 60_000) * 10) / 10);
    trades.push({
      side: state.side,
      entryTime: state.entryTime,
      exitTime,
      durationMin,
      entryPrice: state.entryPrice,
      exitPrice,
      pnlPct: Math.round(netPnl * 100) / 100,
      rawPnlPct: Math.round(rawPnl * 100) / 100,
      feePct: Math.round((roundtripFeePct + slippagePct) * 100) / 100,
      reason,
    });
    equity += netPnl;
    grossEquity += rawPnl;
    totalFees += roundtripFeePct + slippagePct;
    peak = Math.max(peak, equity);
    maxDrawdownPct = Math.max(maxDrawdownPct, peak - equity);
    if (netPnl < 0) {
      consecutiveLosses += 1;
      if (reason === 'stop_loss') lastSlAt = exitTime;
    } else {
      consecutiveLosses = 0;
    }
    lastExitTimeMs = exitTime;
    state = null;
  };

  const jcPreset = config.type === 'jc_academy' ? getJcPreset(config.jcPreset || 'doble_engano') : undefined;
  const dailyQuota =
    config.type === 'jc_academy'
      ? config.jcParams?.dailyQuota ?? jcPreset?.defaultParams.dailyQuota ?? 0
      : config.riskConfig?.dailyQuota ?? 0;
  const maxLosses =
    config.type === 'jc_academy'
      ? config.jcParams?.maxConsecutiveLosses ?? jcPreset?.defaultParams.maxConsecutiveLosses ?? 0
      : config.riskConfig?.maxConsecutiveLosses ?? 0;
  const cooldownMin =
    config.type === 'jc_academy'
      ? config.jcParams?.cooldownAfterSlMin ?? jcPreset?.defaultParams.cooldownAfterSlMin ?? 0
      : config.riskConfig?.cooldownAfterSlMin ?? 0;

  for (let i = warmup; i < klines.length; i++) {
    const startIdx = Math.max(0, i + 1 - maxWindow);
    const bar = klines[i];
    const window = klines.slice(startIdx, i + 1);
    const closes = allCloses.slice(startIdx, i + 1);
    const ctx: MarketContext = {
      symbol,
      interval,
      klines: window,
      closes,
      highs: allHighs.slice(startIdx, i + 1),
      lows: allLows.slice(startIdx, i + 1),
      volumes: allVolumes.slice(startIdx, i + 1),
      currentPrice: bar.close,
      timestamp: bar.openTime,
    };

    const curDay = getZonedClock(ctx.timestamp, tz).dayKey;
    if (curDay !== dayKey) {
      dayKey = curDay;
      dailyEntries = 0;
      consecutiveLosses = 0;
    }

    const indicators = strategyEngine.computeIndicators(closes, config.indicators || {});
    const signal = strategyEngine.evaluate(0, ctx, config, indicators, { lastExitTimeMs });
    const price = ctx.currentPrice;

    if (state?.inPosition) {
      // 1. Cierre por cronómetro o cierre programado por hora
      const timerExit = strategyEngine.shouldAutoCloseByTime(
        config.timeFilter,
        ctx.timestamp,
        state.entryTime
      );
      if (timerExit.shouldClose) {
        recordClose(price, ctx.timestamp, timerExit.reason || 'cierre_horario');
        continue;
      }

      // 2. Salida dinámica de estrategias JC Academy (Candado / Piso SL / Spikes / 12:00 NY)
      if (config.type === 'jc_academy') {
        const jcExit = evaluateJcExitAndTrail(ctx, config, state);
        state.peakPrice = jcExit.nextPeakPrice;
        state.trailingSlPrice = jcExit.nextTrailingSlPrice;
        state.tp1Hit = jcExit.tp1Hit;
        state.spikeCount = jcExit.spikeCount;
        if (jcExit.shouldClose) {
          recordClose(price, ctx.timestamp, jcExit.reason || 'jc_exit');
          continue;
        }
      }

      // 3. Salida por señal explícita
      if (signal.action === 'exit') {
        recordClose(price, ctx.timestamp, signal.reason || 'exit');
        continue;
      }

      // 4. Gestión profesional de riesgo (Pips / R:R / Break Even / Trailing) o % clásico
      if (config.riskConfig) {
        const riskEval = evaluateCustomRiskAndTrail(price, bar.high, bar.low, state, config);
        state.peakPrice = riskEval.nextPeakPrice;
        state.trailingSlPrice = riskEval.nextTrailingSlPrice;
        if (riskEval.shouldClose) {
          recordClose(price, ctx.timestamp, riskEval.reason || 'stop_loss');
        }
      } else if (config.stop_loss_pct || config.take_profit_pct) {
        const rawPnl = signedPnlPct(state.side, state.entryPrice, price);
        const riskTrigger = evaluateRiskLimits(rawPnl, config.stop_loss_pct, config.take_profit_pct);
        if (riskTrigger) {
          recordClose(price, ctx.timestamp, riskTrigger);
        }
      }
    } else if (signal.action === 'enter_long' || signal.action === 'enter_short') {
      if (dailyQuota > 0 && dailyEntries >= dailyQuota) continue;
      if (maxLosses > 0 && consecutiveLosses >= maxLosses) continue;
      if (cooldownMin > 0 && lastSlAt > 0 && ctx.timestamp - lastSlAt < cooldownMin * 60_000) continue;

      const side: 'buy' | 'sell' = signal.action === 'enter_long' ? 'buy' : 'sell';
      const jcSig = config.type === 'jc_academy' ? (signal as JcEvaluationResult) : null;
      const customSlTp =
        config.type !== 'jc_academy' && config.riskConfig
          ? computeInitialSlTpPrices(side, price, config)
          : {};

      const slPrice = jcSig?.slPrice ?? customSlTp.slPrice;
      const tpPrice = jcSig?.tpPrice ?? customSlTp.tpPrice;

      state = {
        strategyId: 0,
        inPosition: true,
        side,
        entryPrice: price,
        entryTime: ctx.timestamp,
        peakPrice: price,
        slPrice,
        trailingSlPrice: slPrice,
        tpPrice,
        jcTag: jcSig?.tag,
        jcMeta: jcSig?.meta,
      };
      dailyEntries += 1;
    }
  }

  if (state && klines.length) {
    const last = klines[klines.length - 1];
    recordClose(last.close, last.openTime, 'end_of_series');
  }

  const wins = trades.filter((t) => t.pnlPct > 0);
  const losses = trades.filter((t) => t.pnlPct < 0);
  const grossWinSum = wins.reduce((acc, t) => acc + t.pnlPct, 0);
  const grossLossAbs = Math.abs(losses.reduce((acc, t) => acc + t.pnlPct, 0));
  const profitFactor =
    grossLossAbs > 1e-6
      ? Math.round((grossWinSum / grossLossAbs) * 100) / 100
      : grossWinSum > 0
        ? 99
        : 0;
  const avgDurationMin =
    trades.length > 0
      ? Math.round((trades.reduce((acc, t) => acc + t.durationMin, 0) / trades.length) * 10) / 10
      : 0;

  // Mejor hora del día según PnL acumulado (en zona horaria de la estrategia)
  const hourPnl = new Map<number, number>();
  for (const t of trades) {
    const h = getZonedClock(t.entryTime, tz).hour;
    hourPnl.set(h, (hourPnl.get(h) || 0) + t.pnlPct);
  }
  let bestHour: string | null = null;
  let bestHourVal = -Infinity;
  for (const [h, pnl] of hourPnl.entries()) {
    if (pnl > bestHourVal) {
      bestHourVal = pnl;
      bestHour = `${String(h).padStart(2, '0')}:00`;
    }
  }

  return {
    broker,
    symbol,
    interval,
    candles: klines.length,
    trades,
    winRate: trades.length ? Math.round((wins.length / trades.length) * 1000) / 10 : 0,
    profitFactor,
    avgDurationMin,
    bestHour,
    totalPnlPct: Math.round(equity * 100) / 100,
    grossPnlPct: Math.round(grossEquity * 100) / 100,
    totalFeesPct: Math.round(totalFees * 100) / 100,
    maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
    via,
  };
}
