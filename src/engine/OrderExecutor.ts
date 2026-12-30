import { Op } from 'sequelize';
import Strategy from '../models/Strategy';
import Signal from '../models/Signal';
import Trade from '../models/Trade';
import { tradingEngine } from './TradingEngine';
import { UnifiedOrder, BrokerId } from './engine.types';
import { StrategyConfig as EngineConfig } from './StrategyEngine';
import { SpreadSignal } from '../services/spreadAnalyzer';
import { workerLogger, tradeLogger } from '../utils/logger';
import { assertCanOpen, recordBrokerResult } from '../services/risk.service';
import { signedPnlRatio, signedPnlPct, spreadPnlRatio, spreadPnlPct } from './pnl';
import { StrategyState, recordStrategyTelemetry } from './StrategyState';
import { integrationRegistry } from '../integrations';
import { recordStabilityEvent } from '../services/stabilityLog.service';

export class OrderExecutor {
  private lockGuard: (() => boolean) | null = null;

  setLockGuard(guard: (() => boolean) | null): void {
    this.lockGuard = guard;
  }

  private isLockLost(): boolean {
    return this.lockGuard !== null && !this.lockGuard();
  }

  roundQty(qty: number): number {
    if (!Number.isFinite(qty) || qty <= 0) return 0;
    if (qty >= 1) return Math.round(qty * 1000) / 1000;
    return Math.round(qty * 1e6) / 1e6;
  }

  async openTrade(
    strategy: Strategy,
    config: EngineConfig,
    side: 'buy' | 'sell',
    price: number,
    states: Map<number, StrategyState>,
    errors: string[],
    fromLucy = false,
    overrides?: {
      slPrice?: number;
      tpPrice?: number;
      comment?: string;
      orderType?: 'market' | 'limit';
      entryPrice?: number;
    }
  ): Promise<void> {
    const state = states.get(strategy.id);
    if (state?.inPosition) return;
    if (this.isLockLost()) {
      workerLogger.error(`[OrderExecutor] Apertura abortada (#${strategy.id} ${config.symbol}): advisory lock perdido.`);
      errors.push(`LockLost: apertura abortada en ${config.symbol}`);
      return;
    }

    // Guardia persistente en PostgreSQL: impedir nueva apertura si ya existe un trade pending/open sin reconciliar
    const existingBlockingTrade = await Trade.findOne({
      where: {
        strategyId: strategy.id,
        status: { [Op.in]: ['pending', 'open'] },
      },
    }).catch(() => null);
    if (existingBlockingTrade) {
      workerLogger.warn(
        `[OrderExecutor] Apertura bloqueada (#${strategy.id} ${config.symbol}): existe trade #${existingBlockingTrade.id} en estado "${existingBlockingTrade.status}" pendiente de reconciliación.`
      );
      errors.push(`PendingGuard: trade #${existingBlockingTrade.id} (${existingBlockingTrade.status}) activo`);
      return;
    }

    const notional = (config.quantity || 0) * price;
    const allowed = await assertCanOpen({
      notionalUsd: notional,
      symbol: config.symbol,
      strategyId: strategy.id,
      userId: strategy.userId,
      brokerAccountId: config.brokerAccountId,
    });
    if (!allowed.ok) {
      workerLogger.warn(`[Risk] Bloqueo en estrategia #${strategy.id}: ${allowed.reason}`);
      errors.push(`Risk: ${allowed.reason}`);
      recordStrategyTelemetry(strategy.id, {
        kind: 'risk',
        action: 'blocked_risk',
        message: allowed.reason || 'Orden bloqueada por límite de riesgo',
        price,
        blockedByRisk: allowed.reason || 'Orden bloqueada por límite de riesgo',
      });
      return;
    }

    const clientOrderId = `orion_st${strategy.id}_u${strategy.userId}_${Date.now()}`;
    const slPrice =
      overrides?.slPrice && overrides.slPrice > 0
        ? overrides.slPrice
        : config.stop_loss_pct && config.stop_loss_pct > 0 && price > 0
          ? Number(
              (side === 'buy'
                ? price * (1 - config.stop_loss_pct / 100)
                : price * (1 + config.stop_loss_pct / 100)
              ).toFixed(price >= 10 ? 4 : 8)
            )
          : undefined;
    const tpPrice =
      overrides?.tpPrice && overrides.tpPrice > 0
        ? overrides.tpPrice
        : config.take_profit_pct && config.take_profit_pct > 0 && price > 0
          ? Number(
              (side === 'buy'
                ? price * (1 + config.take_profit_pct / 100)
                : price * (1 - config.take_profit_pct / 100)
              ).toFixed(price >= 10 ? 4 : 8)
            )
          : undefined;

    const order: UnifiedOrder = {
      broker: config.broker as BrokerId,
      symbol: config.symbol,
      side,
      quantity: config.quantity,
      sl: slPrice,
      tp: tpPrice,
      comment: overrides?.comment,
      orderType: overrides?.orderType,
      limitPrice: overrides?.entryPrice,
      userId: strategy.userId,
      brokerAccountId: config.brokerAccountId,
      clientOrderId,
    };

    // Write-Ahead: persistir registro pending antes de enviar al broker
    let pendingTrade: Trade | null = null;
    try {
      pendingTrade = await Trade.create({
        userId: strategy.userId,
        strategyId: strategy.id,
        brokerAccountId: config.brokerAccountId ?? null,
        broker: config.broker,
        symbol: config.symbol,
        side,
        quantity: config.quantity ?? null,
        ticket: null,
        status: 'pending',
        entryPrice: price,
        openedAt: new Date(),
        raw: {
          source: fromLucy ? 'lucy' : 'strategy',
          clientOrderId,
          sl: slPrice ?? null,
          tp: tpPrice ?? null,
        },
      });
    } catch (err: any) {
      workerLogger.warn(`[OrderExecutor] No se pudo crear Trade pending: ${err.message}`);
    }

    order.pendingTradeId = pendingTrade?.id;
    order.notionalUsd = notional;
    order.skipRiskCheck = true;

    if (this.isLockLost()) {
      workerLogger.error(`[OrderExecutor] Envío al broker abortado (#${strategy.id} ${config.symbol}): advisory lock perdido antes de ejecutar.`);
      if (pendingTrade) {
        await pendingTrade
          .update({
            status: 'failed',
            closedAt: new Date(),
            closeReason: 'aborted_advisory_lock_lost',
          })
          .catch(() => {});
      }
      errors.push(`LockLost: envío abortado en ${config.symbol}`);
      return;
    }

    const result = await tradingEngine.execute(order);
    await recordBrokerResult(result.success, result.error);

    // Si el Worker perdió el advisory lock MIENTRAS esperaba la respuesta del exchange:
    // NO reenviar, NO asumir propiedad en memoria y NO sobrescribir un estado ya reconciliado por otro Worker.
    if (this.isLockLost()) {
      workerLogger.error(
        `[OrderExecutor] Respuesta tardía recibida tras perder advisory lock (#${strategy.id} ${config.symbol}, success=${result.success}, ticket=${result.ticket ?? 'none'}). Se delega reconciliación al Worker líder.`
      );
      recordStabilityEvent({
        type: 'order.uncertain',
        ok: false,
        message: `Respuesta tardía tras pérdida de advisory lock en #${strategy.id} ${config.symbol}`,
        meta: {
          strategyId: strategy.id,
          clientOrderId,
          pendingTradeId: pendingTrade?.id ?? null,
          brokerSuccess: result.success,
          lateTicket: result.ticket ?? null,
        },
      });
      if (pendingTrade) {
        await Trade.update(
          {
            raw: {
              ...((pendingTrade.raw as Record<string, unknown>) || {}),
              ...(result.raw || {}),
              source: fromLucy ? 'lucy' : 'strategy',
              clientOrderId,
              sl: slPrice ?? null,
              tp: tpPrice ?? null,
              lateResponseAfterLockLoss: true,
              uncertain: true,
              lateBrokerSuccess: result.success,
              lateTicket: result.ticket != null ? String(result.ticket) : null,
              lateExecutedPrice: result.executedPrice ?? null,
              lateError: result.error ?? null,
            },
          },
          { where: { id: pendingTrade.id, status: 'pending' } }
        ).catch(() => {});
      }
      errors.push(`LockLostLateResponse: #${strategy.id} ${config.symbol} delegado a reconciliación`);
      return;
    }

    if (!result.success) {
      workerLogger.error(`[OrderExecutor] Error abriendo orden: ${result.error}`);
      errors.push(`Open ${config.symbol}: ${result.error}`);
      recordStrategyTelemetry(strategy.id, {
        kind: 'error',
        action: 'order_failed',
        message: result.error || 'Orden rechazada por el broker',
        price,
      });
      if (result.uncertain && pendingTrade) {
        await pendingTrade
          .update({
            raw: {
              ...(result.raw || {}),
              source: fromLucy ? 'lucy' : 'strategy',
              clientOrderId,
              sl: slPrice ?? null,
              tp: tpPrice ?? null,
              ambiguousNetwork: true,
              error: result.error,
            },
          })
          .catch(() => {});
        return;
      }
      const failedPatch = {
        brokerAccountId: result.brokerAccountId ?? config.brokerAccountId ?? null,
        status: 'failed' as const,
        entryPrice: price,
        closedAt: new Date(),
        closeReason: (result.error || 'Rechazada por el broker').slice(0, 80),
        raw: {
          ...(result.raw || {}),
          source: fromLucy ? 'lucy' : 'strategy',
          clientOrderId,
          sl: slPrice ?? null,
          tp: tpPrice ?? null,
          error: result.error,
        },
      };
      try {
        if (pendingTrade) {
          await pendingTrade.update(failedPatch);
        } else {
          await Trade.create({
            userId: strategy.userId,
            strategyId: strategy.id,
            broker: config.broker,
            symbol: config.symbol,
            side,
            quantity: config.quantity ?? null,
            openedAt: new Date(),
            ...failedPatch,
          });
        }
      } catch (err: any) {
        workerLogger.warn(`[OrderExecutor] No se pudo persistir trade fallido: ${err.message}`);
      }
      void integrationRegistry.dispatchEvent({
        type: 'trade.failed',
        userId: strategy.userId,
        title: `Orden rechazada (${strategy.name})`,
        message: result.error || 'Rechazada por el broker',
        symbol: config.symbol,
        side,
        broker: config.broker,
        price,
        strategyId: strategy.id,
        timestamp: Date.now(),
      });
      return;
    }

    const lastSignal = await Signal.findOne({
      where: {
        strategyId: strategy.id,
        userId: strategy.userId,
        source: fromLucy ? 'lucy' : 'strategy',
        executed: false,
      },
      order: [['createdAt', 'DESC']],
    });
    if (lastSignal) await lastSignal.update({ executed: true });

    let tradeId: number | undefined = pendingTrade?.id;
    const openPatch = {
      brokerAccountId: result.brokerAccountId ?? config.brokerAccountId ?? null,
      signalId: lastSignal?.id ?? null,
      ticket: result.ticket != null ? String(result.ticket) : null,
      status: 'open' as const,
      entryPrice: result.executedPrice || price,
      raw: {
        ...(result.raw || {}),
        source: fromLucy ? 'lucy' : 'strategy',
        clientOrderId,
        sl: slPrice ?? null,
        tp: tpPrice ?? null,
      },
    };
    try {
      if (pendingTrade) {
        await pendingTrade.update(openPatch);
        tradeId = pendingTrade.id;
      } else {
        const trade = await Trade.create({
          userId: strategy.userId,
          strategyId: strategy.id,
          broker: config.broker,
          symbol: config.symbol,
          side,
          quantity: config.quantity ?? null,
          openedAt: new Date(),
          ...openPatch,
        });
        tradeId = trade.id;
      }
    } catch (err: any) {
      workerLogger.error(`[OrderExecutor] No se pudo persistir trade abierto: ${err.message}`);
    }

    states.set(strategy.id, {
      strategyId: strategy.id,
      inPosition: true,
      side,
      entryPrice: result.executedPrice || price,
      entryTime: Date.now(),
      ticket: result.ticket,
      tradeId,
      quantity: config.quantity,
    });

    recordStrategyTelemetry(strategy.id, {
      kind: 'order',
      action: side === 'buy' ? 'opened_long' : 'opened_short',
      message: `Orden ${side.toUpperCase()} ejecutada @ ${(result.executedPrice || price).toFixed(2)} (ticket ${result.ticket ?? '-'})`,
      price: result.executedPrice || price,
      blockedByRisk: null,
    });

    tradeLogger.info('POSITION_OPENED', {
      strategyId: strategy.id,
      side,
      symbol: config.symbol,
      price: result.executedPrice || price,
      ticket: result.ticket,
    });

    void integrationRegistry.dispatchEvent({
      type: 'trade.opened',
      userId: strategy.userId,
      title: `Posición abierta (${strategy.name})`,
      message: `${side.toUpperCase()} ${config.quantity} ${config.symbol} @ ${result.executedPrice || price}`,
      symbol: config.symbol,
      side,
      broker: config.broker,
      price: result.executedPrice || price,
      quantity: config.quantity,
      strategyId: strategy.id,
      timestamp: Date.now(),
      meta: {
        strategyName: strategy.name,
        ticket: result.ticket ?? null,
        sl: slPrice ?? null,
        tp: tpPrice ?? null,
        source: fromLucy ? 'lucy' : 'strategy',
      },
    });
  }

  async openSpread(
    strategy: Strategy,
    config: EngineConfig,
    signal: SpreadSignal,
    states: Map<number, StrategyState>,
    errors: string[]
  ): Promise<void> {
    const state = states.get(strategy.id);
    if (state?.inPosition) return;
    if (!config.pairSymbol) return;
    if (this.isLockLost()) {
      workerLogger.error(`[OrderExecutor] Apertura spread abortada (#${strategy.id}): advisory lock perdido.`);
      errors.push(`LockLost: apertura spread abortada en ${config.symbol}/${config.pairSymbol}`);
      return;
    }

    const qty1 = this.roundQty(config.quantity);
    const qty2 = this.roundQty((qty1 * signal.price1) / signal.price2);
    if (!qty1 || !qty2) {
      workerLogger.error(`[Spread] Estrategia #${strategy.id}: cantidad inválida qty1=${qty1} qty2=${qty2}`);
      return;
    }

    const allowed = await assertCanOpen({
      notionalUsd: qty1 * signal.price1 + qty2 * signal.price2,
      symbol: `${config.symbol}/${config.pairSymbol}`,
      strategyId: strategy.id,
      userId: strategy.userId,
      brokerAccountId: config.brokerAccountId,
    });
    if (!allowed.ok) {
      workerLogger.warn(`[Risk] Bloqueo spread #${strategy.id}: ${allowed.reason}`);
      errors.push(`Risk: ${allowed.reason}`);
      return;
    }

    const side1: 'buy' | 'sell' = signal.action === 'buy_spread' ? 'buy' : 'sell';
    const side2: 'buy' | 'sell' = side1 === 'buy' ? 'sell' : 'buy';

    // VAL-06: Write-Ahead pending para pata 1 antes de enviar al broker
    const clientOrderId1 = `orion_st${strategy.id}_${config.symbol}_${side1}_${Date.now()}`;
    const pendingLeg1 = await this.createPendingSpreadLeg(strategy, config, {
      symbol: config.symbol,
      side: side1,
      quantity: qty1,
      price: signal.price1,
      raw: { spreadLeg: 'primary', pairSymbol: config.pairSymbol, clientOrderId: clientOrderId1 },
    });

    const leg1 = await this.executeLeg(strategy, config, config.symbol, side1, qty1, {
      clientOrderId: clientOrderId1,
      pendingTradeId: pendingLeg1?.id,
      notionalUsd: qty1 * signal.price1,
      skipRiskCheck: true,
    });
    if (!leg1.success) {
      workerLogger.error(`[Spread] Estrategia #${strategy.id}: falló pata ${config.symbol}: ${leg1.error}`);
      if (pendingLeg1) {
        if (leg1.uncertain) {
          await pendingLeg1
            .update({ raw: { ...(pendingLeg1.raw || {}), ambiguousNetwork: true, error: leg1.error } })
            .catch(() => {});
        } else {
          await pendingLeg1
            .update({
              status: 'failed',
              closedAt: new Date(),
              closeReason: (leg1.error || 'spread_leg1_failed').slice(0, 80),
            })
            .catch(() => {});
        }
      }
      return;
    }

    const tradeId = await this.finalizeSpreadLeg(pendingLeg1, strategy, config, {
      symbol: config.symbol,
      side: side1,
      quantity: qty1,
      ticket: leg1.ticket,
      price: leg1.executedPrice || signal.price1,
      raw: { ...(leg1.raw || {}), spreadLeg: 'primary', pairSymbol: config.pairSymbol, clientOrderId: clientOrderId1 },
    });

    // Write-Ahead pending para pata 2
    const clientOrderId2 = `orion_st${strategy.id}_${config.pairSymbol}_${side2}_${Date.now()}`;
    const pendingLeg2 = await this.createPendingSpreadLeg(strategy, config, {
      symbol: config.pairSymbol,
      side: side2,
      quantity: qty2,
      price: signal.price2,
      raw: { spreadLeg: 'hedge', pairSymbol: config.symbol, clientOrderId: clientOrderId2 },
    });

    const leg2 = await this.executeLeg(strategy, config, config.pairSymbol, side2, qty2, {
      clientOrderId: clientOrderId2,
      pendingTradeId: pendingLeg2?.id,
      notionalUsd: qty2 * signal.price2,
      skipRiskCheck: true,
    });
    if (!leg2.success) {
      workerLogger.error(
        `[Spread] Estrategia #${strategy.id}: falló pata ${config.pairSymbol}: ${leg2.error}. Revirtiendo ${config.symbol}.`
      );
      if (pendingLeg2) {
        if (leg2.uncertain) {
          await pendingLeg2
            .update({ raw: { ...(pendingLeg2.raw || {}), ambiguousNetwork: true, error: leg2.error } })
            .catch(() => {});
        } else {
          await pendingLeg2
            .update({
              status: 'failed',
              closedAt: new Date(),
              closeReason: (leg2.error || 'spread_leg2_failed').slice(0, 80),
            })
            .catch(() => {});
        }
      }
      if (!leg2.uncertain) {
        const reverted = await this.closeLeg(strategy, config, {
          symbol: config.symbol,
          side: side1,
          quantity: qty1,
          ticket: leg1.ticket,
          price: signal.price1,
        });
        if (reverted.success) {
          await this.persistClose(tradeId, signal.price1, 'spread_leg2_revert', 0, leg1.ticket);
        }
      }
      return;
    }

    const pairTradeId = await this.finalizeSpreadLeg(pendingLeg2, strategy, config, {
      symbol: config.pairSymbol,
      side: side2,
      quantity: qty2,
      ticket: leg2.ticket,
      price: leg2.executedPrice || signal.price2,
      raw: { ...(leg2.raw || {}), spreadLeg: 'hedge', pairSymbol: config.symbol, clientOrderId: clientOrderId2 },
    });

    states.set(strategy.id, {
      strategyId: strategy.id,
      inPosition: true,
      side: side1,
      entryPrice: leg1.executedPrice || signal.price1,
      entryTime: Date.now(),
      ticket: leg1.ticket,
      tradeId,
      quantity: qty1,
      pairSymbol: config.pairSymbol,
      pairSide: side2,
      pairEntryPrice: leg2.executedPrice || signal.price2,
      pairTicket: leg2.ticket,
      pairTradeId,
      pairQuantity: qty2,
    });

    tradeLogger.info('SPREAD_OPENED', {
      strategyId: strategy.id,
      action: signal.action,
      zScore: signal.zScore,
      leg1: { symbol: config.symbol, side: side1, qty: qty1, ticket: leg1.ticket },
      leg2: { symbol: config.pairSymbol, side: side2, qty: qty2, ticket: leg2.ticket },
    });
  }

  async executeLeg(
    strategy: Strategy,
    config: EngineConfig,
    symbol: string,
    side: 'buy' | 'sell',
    quantity: number,
    opts?: {
      clientOrderId?: string;
      pendingTradeId?: number;
      notionalUsd?: number;
      skipRiskCheck?: boolean;
    }
  ) {
    const clientOrderId =
      opts?.clientOrderId || `orion_st${strategy.id}_${symbol}_${side}_${Date.now()}`;
    if (this.isLockLost()) {
      workerLogger.error(`[OrderExecutor] Ejecución de pata abortada (#${strategy.id} ${symbol}): advisory lock perdido.`);
      return {
        success: false,
        broker: config.broker as BrokerId,
        symbol,
        side,
        error: 'Operación abortada: advisory lock de PostgreSQL perdido',
      };
    }
    const result = await tradingEngine.execute({
      broker: config.broker as BrokerId,
      symbol,
      side,
      quantity,
      userId: strategy.userId,
      brokerAccountId: config.brokerAccountId,
      clientOrderId,
      pendingTradeId: opts?.pendingTradeId,
      notionalUsd: opts?.notionalUsd,
      skipRiskCheck: opts?.skipRiskCheck,
    });
    await recordBrokerResult(result.success, result.error);
    return result;
  }

  private async createPendingSpreadLeg(
    strategy: Strategy,
    config: EngineConfig,
    leg: {
      symbol: string;
      side: 'buy' | 'sell';
      quantity: number;
      price: number;
      raw?: Record<string, unknown> | null;
    }
  ): Promise<Trade | null> {
    try {
      return await Trade.create({
        userId: strategy.userId,
        strategyId: strategy.id,
        brokerAccountId: config.brokerAccountId ?? null,
        broker: config.broker,
        symbol: leg.symbol,
        side: leg.side,
        quantity: leg.quantity,
        ticket: null,
        status: 'pending',
        entryPrice: leg.price,
        openedAt: new Date(),
        raw: leg.raw || null,
      });
    } catch (err: any) {
      workerLogger.warn(`[OrderExecutor] No se pudo crear spread leg pending: ${err.message}`);
      return null;
    }
  }

  private async finalizeSpreadLeg(
    pending: Trade | null,
    strategy: Strategy,
    config: EngineConfig,
    leg: {
      symbol: string;
      side: 'buy' | 'sell';
      quantity: number;
      ticket?: string | number;
      price: number;
      raw?: Record<string, unknown> | null;
    }
  ): Promise<number | undefined> {
    if (pending) {
      try {
        await pending.update({
          status: 'open',
          ticket: leg.ticket != null ? String(leg.ticket) : null,
          entryPrice: leg.price,
          raw: leg.raw || null,
        });
        return pending.id;
      } catch (err: any) {
        workerLogger.error(`[OrderExecutor] No se pudo actualizar spread leg #${pending.id}: ${err.message}`);
      }
    }
    return this.persistOpenTrade(strategy, config, leg);
  }

  async persistOpenTrade(
    strategy: Strategy,
    config: EngineConfig,
    leg: {
      symbol: string;
      side: 'buy' | 'sell';
      quantity: number;
      ticket?: string | number;
      price: number;
      raw?: Record<string, unknown> | null;
    }
  ): Promise<number | undefined> {
    try {
      const trade = await Trade.create({
        userId: strategy.userId,
        strategyId: strategy.id,
        brokerAccountId: config.brokerAccountId ?? null,
        broker: config.broker,
        symbol: leg.symbol,
        side: leg.side,
        quantity: leg.quantity,
        ticket: leg.ticket != null ? String(leg.ticket) : null,
        status: 'open',
        entryPrice: leg.price,
        openedAt: new Date(),
        raw: leg.raw || null,
      });
      return trade.id;
    } catch (err: any) {
      workerLogger.error(`[OrderExecutor] No se pudo persistir trade abierto: ${err.message}`);
      return undefined;
    }
  }

  async closeTrade(
    strategy: Strategy,
    config: EngineConfig,
    state: StrategyState,
    reason: string,
    states: Map<number, StrategyState>,
    currentPrice: number,
    pairPrice?: number
  ): Promise<void> {
    if (state.pairSymbol && state.pairSide) {
      await this.closeSpread(
        strategy,
        config,
        state,
        reason,
        states,
        currentPrice,
        pairPrice ?? state.pairEntryPrice ?? currentPrice
      );
      return;
    }

    const result = await this.closeLeg(strategy, config, {
      symbol: config.symbol,
      side: state.side,
      quantity: state.quantity ?? config.quantity,
      ticket: state.ticket,
      price: currentPrice,
    });

    if (!result.success) {
      workerLogger.error(`[OrderExecutor] Error cerrando estrategia #${strategy.id}: ${result.error}`);
      return;
    }

    await this.persistClose(
      state.tradeId,
      currentPrice,
      reason,
      signedPnlRatio(state.side, state.entryPrice, currentPrice),
      result.ticket ?? state.ticket
    );
    states.delete(strategy.id);

    const holdMin = ((Date.now() - state.entryTime) / 60_000).toFixed(1);
    const pnl = signedPnlPct(state.side, state.entryPrice, currentPrice).toFixed(2);
    tradeLogger.info('POSITION_CLOSED', {
      strategyId: strategy.id,
      reason,
      holdMin,
      pnl: `${pnl}%`,
      entry: state.entryPrice,
      exit: currentPrice,
      side: state.side,
      ticket: state.ticket,
    });

    void integrationRegistry.dispatchEvent({
      type: 'trade.closed',
      userId: strategy.userId,
      title: `Posición cerrada (${strategy.name})`,
      message: `Motivo: ${reason} · Entrada ${state.entryPrice} → Salida ${currentPrice}`,
      symbol: config.symbol,
      side: state.side,
      broker: config.broker,
      price: currentPrice,
      pnlPct: Number(pnl),
      strategyId: strategy.id,
      timestamp: Date.now(),
      meta: {
        strategyName: strategy.name,
        entryPrice: state.entryPrice,
        reason,
        holdMin,
        ticket: state.ticket ?? null,
      },
    });
  }

  async closeSpread(
    strategy: Strategy,
    config: EngineConfig,
    state: StrategyState,
    reason: string,
    states: Map<number, StrategyState>,
    price1: number,
    price2: number
  ): Promise<void> {
    const leg1 = await this.closeLeg(strategy, config, {
      symbol: config.symbol,
      side: state.side,
      quantity: state.quantity ?? config.quantity,
      ticket: state.ticket,
      price: price1,
    });
    const leg2 = await this.closeLeg(strategy, config, {
      symbol: state.pairSymbol!,
      side: state.pairSide!,
      quantity: state.pairQuantity ?? config.quantity,
      ticket: state.pairTicket,
      price: price2,
    });

    if (leg1.success) {
      await this.persistClose(
        state.tradeId,
        price1,
        reason,
        signedPnlRatio(state.side, state.entryPrice, price1),
        leg1.ticket ?? state.ticket
      );
    }
    if (leg2.success) {
      await this.persistClose(
        state.pairTradeId,
        price2,
        reason,
        signedPnlRatio(state.pairSide!, state.pairEntryPrice || price2, price2),
        leg2.ticket ?? state.pairTicket
      );
    }

    if (!leg1.success || !leg2.success) {
      workerLogger.error(
        `[Spread] #${strategy.id}: cierre incompleto leg1=${leg1.success} leg2=${leg2.success} ${leg1.error || ''} ${leg2.error || ''}`
      );
      if (leg1.success) {
        state.ticket = undefined;
        state.tradeId = undefined;
      }
      if (leg2.success) {
        state.pairTicket = undefined;
        state.pairTradeId = undefined;
        state.pairSymbol = undefined;
      }
      states.set(strategy.id, state);
      return;
    }

    states.delete(strategy.id);
    const pnl = spreadPnlPct(
      state.side,
      state.entryPrice,
      price1,
      state.quantity ?? 0,
      state.pairSide,
      state.pairEntryPrice,
      price2,
      state.pairQuantity ?? 0
    ).toFixed(2);

    tradeLogger.info('SPREAD_CLOSED', {
      strategyId: strategy.id,
      reason,
      pnl: `${pnl}%`,
      leg1: { symbol: config.symbol, exit: price1 },
      leg2: { symbol: state.pairSymbol, exit: price2 },
    });
  }

  async closeLeg(
    strategy: Strategy,
    config: EngineConfig,
    leg: { symbol: string; side: 'buy' | 'sell'; quantity: number; ticket?: string | number; price: number }
  ) {
    const closeSide = leg.side === 'buy' ? 'sell' : 'buy';
    const broker = config.broker as BrokerId;
    let result = leg.ticket
      ? await tradingEngine.closePosition(broker, leg.ticket, strategy.userId, config.brokerAccountId)
      : null;

    // VAL-02: Las órdenes de cierre/reducción NUNCA deben ser bloqueadas por el motor de riesgo
    if (!result?.success) {
      result = await tradingEngine.execute({
        broker,
        symbol: leg.symbol,
        side: closeSide,
        quantity: leg.quantity,
        userId: strategy.userId,
        brokerAccountId: config.brokerAccountId,
        skipRiskCheck: true,
        comment: 'orion_close',
      });
    }

    await recordBrokerResult(result.success, result.error);
    return result;
  }

  async persistClose(
    tradeId: number | undefined,
    exitPrice: number,
    reason: string,
    pnlPct: number,
    ticket?: string | number | null
  ): Promise<void> {
    if (!tradeId) return;
    try {
      await Trade.update(
        {
          status: 'closed',
          exitPrice,
          closedAt: new Date(),
          closeReason: reason,
          pnlPct,
          ticket: ticket != null ? String(ticket) : null,
        },
        { where: { id: tradeId } }
      );
    } catch (err: any) {
      workerLogger.error(`[OrderExecutor] No se pudo persistir cierre de trade: ${err.message}`);
    }
  }
}

export const orderExecutor = new OrderExecutor();
