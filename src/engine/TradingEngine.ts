// ============================================================
// TradingEngine - Orquestador Central Multi-Broker
// ============================================================
import { accountResolver } from './AccountResolver';
import { IBrokerAdapter } from './IBrokerAdapter';
import { BrokerId, BrokerPosition, BrokerStatus, OrderResult, OrderSide, UnifiedOrder } from './engine.types';
import { BrokerAccount, Trade } from '../models';
import { engineLogger } from '../utils/logger';
import { ExecutionMode, isPaperTradingForced } from './executionMode';
import { signedPnlRatio } from './pnl';
import { assertCanOpen } from '../services/risk.service';
import { isAmbiguousNetworkError } from './ccxt/ccxtOps';

function looksLikeAmbiguousErrorText(text?: string): boolean {
  if (!text) return false;
  return /ETIMEDOUT|ECONNRESET|ECONNABORTED|ENOTFOUND|RequestTimeout|NetworkError|timeout|respuesta ambigua|tiempo de espera/i.test(
    text
  );
}

class TradingEngine {
  private adapters = new Map<BrokerId, IBrokerAdapter>();

  register(adapter: IBrokerAdapter): void {
    this.adapters.set(adapter.brokerId, adapter);
    engineLogger.info(`Adaptador registrado: ${adapter.label} (${adapter.brokerId})`);
  }

  getAdapter(brokerId: BrokerId): IBrokerAdapter {
    const adapter = this.adapters.get(brokerId);
    if (!adapter) {
      throw new Error(
        `Broker no registrado: "${brokerId}". Brokers disponibles: ${[...this.adapters.keys()].join(', ')}`
      );
    }
    return adapter;
  }

  private async resolveAdapter(order: UnifiedOrder): Promise<{
    adapter: IBrokerAdapter;
    brokerAccountId?: number;
    executionMode: ExecutionMode;
    brokerEnvironment?: string;
    userId?: number;
  }> {
    if (order.userId) {
      const { resolved, adapter } = await accountResolver.resolveAdapter({
        userId: order.userId,
        brokerAccountId: order.brokerAccountId,
        brokerId: order.broker,
        requireActive: true,
        allowVirtualDemo: isPaperTradingForced(),
      });
      const executionMode = isPaperTradingForced() ? 'demo' : resolved.executionMode;
      return {
        adapter,
        brokerAccountId: resolved.accountId || undefined,
        executionMode,
        brokerEnvironment: resolved.environment,
        userId: resolved.userId,
      };
    }

    const defaultMode: ExecutionMode = isPaperTradingForced() ? 'demo' : 'live';
    return { adapter: this.getAdapter(order.broker), executionMode: defaultMode };
  }

  private async paperFill(order: UnifiedOrder, adapter: IBrokerAdapter, brokerAccountId?: number): Promise<OrderResult> {
    const symbol = order.symbol.toUpperCase();
    const rawPrice = await adapter.getPrice(symbol).catch(() => 0);
    if (!rawPrice || rawPrice <= 0) {
      return {
        success: false,
        broker: order.broker,
        symbol,
        side: order.side,
        error: `No se pudo obtener el precio de mercado para ${symbol} en ${order.broker}`,
      };
    }

    const slippagePct = Number(process.env.PAPER_SLIPPAGE_PCT) || 0.0005; // 0.05%
    const executedPrice =
      order.side === 'buy'
        ? rawPrice * (1 + slippagePct)
        : rawPrice * (1 - slippagePct);

    const feeRate = Number(process.env.PAPER_FEE_RATE) || 0.001; // 0.1% taker fee
    const quantity = order.quantity ?? order.lot ?? 0;
    const estimatedFeeUsd = executedPrice * quantity * feeRate;

    return {
      success: true,
      broker: order.broker,
      ticket: `SIMULATED-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      symbol,
      side: order.side,
      quantity: order.quantity,
      lot: order.lot,
      executedPrice,
      brokerAccountId,
      raw: {
        mode: 'demo',
        rawPrice,
        slippagePct,
        feeRate,
        estimatedFeeUsd,
        message: 'Orden DEMO ejecutada con simulación de precio real, deslizamiento y comisiones.',
      },
    };
  }

  private async listPaperPositions(
    userId: number,
    adapter: IBrokerAdapter,
    brokerId: BrokerId,
    brokerAccountId?: number
  ): Promise<BrokerPosition[]> {
    const trades = await Trade.findAll({
      where: {
        userId,
        ...(brokerAccountId ? { brokerAccountId } : {}),
        status: 'open',
      },
      order: [['openedAt', 'DESC']],
    });
    const positions: BrokerPosition[] = [];
    for (const trade of trades) {
      const entry = Number(trade.entryPrice);
      const qty = Number(trade.quantity) || Number(trade.lot) || 0;
      const current = await adapter.getPrice(trade.symbol).catch(() => entry);
      const delta = trade.side === 'sell' ? entry - current : current - entry;
      const raw = (trade.raw || {}) as Record<string, any>;
      const sl = raw.sl != null && !isNaN(Number(raw.sl)) ? Number(raw.sl) : undefined;
      const tp = raw.tp != null && !isNaN(Number(raw.tp)) ? Number(raw.tp) : undefined;
      positions.push({
        broker: brokerId,
        ticket: trade.ticket || trade.id,
        symbol: trade.symbol,
        side: trade.side,
        quantity: trade.quantity != null ? Number(trade.quantity) : undefined,
        lot: trade.lot != null ? Number(trade.lot) : undefined,
        openPrice: entry,
        currentPrice: current,
        profit: delta * qty,
        sl,
        tp,
        comment: 'DEMO',
        brokerAccountId: trade.brokerAccountId || brokerAccountId,
      });
    }
    return positions;
  }

  private async closePaperTrade(
    userId: number,
    ticket: string | number,
    adapter: IBrokerAdapter,
    brokerId: BrokerId,
    brokerAccountId?: number
  ): Promise<OrderResult> {
    const trade = await Trade.findOne({
      where: {
        userId,
        ticket: String(ticket),
        status: 'open',
        ...(brokerAccountId ? { brokerAccountId } : {}),
      },
    });

    if (!trade) {
      return {
        success: false,
        broker: brokerId,
        ticket,
        symbol: '',
        side: 'sell',
        error: 'Posición simulada no encontrada para este usuario',
      };
    }

    const symbol = trade.symbol;
    const side = (trade.side || 'sell') as OrderSide;
    const rawExitPrice = await adapter.getPrice(symbol).catch(() => Number(trade.entryPrice || 0));
    const slippagePct = Number(process.env.PAPER_SLIPPAGE_PCT) || 0.0005;
    const closeSide: OrderSide = side === 'buy' ? 'sell' : 'buy';
    const exitPrice =
      closeSide === 'buy'
        ? rawExitPrice * (1 + slippagePct)
        : rawExitPrice * (1 - slippagePct);

    const feeRate = Number(process.env.PAPER_FEE_RATE) || 0.001;
    const entry = Number(trade.entryPrice) || 0;
    const qty = Number(trade.quantity) || Number(trade.lot) || 0;
    const pnlPct = signedPnlRatio(side, entry, exitPrice);
    const grossPnlUsd = side === 'sell' ? (entry - exitPrice) * qty : (exitPrice - entry) * qty;
    const totalFeesUsd = (entry * qty + exitPrice * qty) * feeRate;
    const pnlUsd = grossPnlUsd - totalFeesUsd;

    await trade.update({
      status: 'closed',
      exitPrice,
      closedAt: new Date(),
      closeReason: 'demo_close',
      pnlPct,
      raw: {
        ...(trade.raw || {}),
        exitPrice,
        pnlPct,
        pnlUsd,
        totalFeesUsd,
        closedMode: 'demo',
      },
    });

    return {
      success: true,
      broker: brokerId,
      ticket,
      symbol,
      side: closeSide,
      executedPrice: exitPrice,
      brokerAccountId,
      raw: { mode: 'demo', pnlPct, pnlUsd },
    };
  }

  async execute(order: UnifiedOrder): Promise<OrderResult> {
    try {
      if (order.userId && order.clientOrderId) {
        const recentTrades = await Trade.findAll({
          where: {
            userId: order.userId,
          },
          order: [['createdAt', 'DESC']],
          limit: 50,
        });
        const match = recentTrades.find(
          (t) =>
            t.id !== order.pendingTradeId &&
            t.status !== 'failed' &&
            ((t.raw as any)?.clientOrderId === order.clientOrderId || t.ticket === order.clientOrderId)
        );
        if (match) {
          if (match.status === 'pending') {
            engineLogger.warn(
              `[Idempotency] Reenvío bloqueado: clientOrderId=${order.clientOrderId} sigue en estado pending/incierto (tradeId=${match.id})`
            );
            return {
              success: false,
              uncertain: true,
              broker: order.broker,
              ticket: match.ticket || match.id,
              symbol: match.symbol,
              side: match.side,
              brokerAccountId: match.brokerAccountId ?? undefined,
              error:
                'Orden en curso o con respuesta incierta para este clientOrderId. Esperando reconciliación con el broker antes de reintentar.',
              raw: {
                ...(match.raw || {}),
                blockedDuplicatePending: true,
                originalTradeId: match.id,
              },
            };
          }

          engineLogger.warn(
            `[Idempotency] Orden duplicada ignorada: clientOrderId=${order.clientOrderId} ya existe (tradeId=${match.id})`
          );
          return {
            success: true,
            broker: order.broker,
            ticket: match.ticket || match.id,
            symbol: match.symbol,
            side: match.side,
            quantity: match.quantity ? Number(match.quantity) : undefined,
            lot: match.lot ? Number(match.lot) : undefined,
            executedPrice: Number(match.entryPrice),
            brokerAccountId: match.brokerAccountId ?? undefined,
            raw: {
              ...(match.raw || {}),
              idempotentReplay: true,
              originalTradeId: match.id,
            },
          };
        }
      }

      const { adapter, brokerAccountId, executionMode, brokerEnvironment } = await this.resolveAdapter(order);
      const executeOnTestnetExchange =
        executionMode === 'demo' &&
        process.env.ALLOW_TESTNET_EXECUTION === 'true' &&
        brokerEnvironment === 'testnet' &&
        Boolean(brokerAccountId);

      // Guardia centralizada e ineludible del motor de riesgo para toda orden real o de testnet real
      if (order.userId && !order.skipRiskCheck && (executionMode === 'live' || executeOnTestnetExchange)) {
        let notionalUsd = order.notionalUsd ?? 0;
        if (notionalUsd <= 0) {
          const unitSize = order.quantity ?? order.lot ?? 0;
          if (unitSize > 0) {
            const refPrice = await adapter.getPrice(order.symbol).catch(() => 0);
            if (refPrice > 0) notionalUsd = unitSize * refPrice;
          }
        }
        const riskCheck = await assertCanOpen({
          notionalUsd,
          symbol: order.symbol.toUpperCase(),
          userId: order.userId,
          brokerAccountId: brokerAccountId ?? order.brokerAccountId,
        });
        if (!riskCheck.ok) {
          engineLogger.warn(
            `[Risk] Bloqueo centralizado en TradingEngine.execute user=${order.userId} ${order.symbol}: ${riskCheck.reason}`
          );
          return {
            success: false,
            broker: order.broker,
            symbol: order.symbol,
            side: order.side,
            brokerAccountId,
            error: `Bloqueado por riesgo: ${riskCheck.reason}`,
            raw: { blockedByRisk: true, reason: riskCheck.reason },
          };
        }
      }

      let result =
        executionMode === 'demo' && !executeOnTestnetExchange
          ? await this.paperFill(order, adapter, brokerAccountId)
          : await adapter.executeOrder(order);

      if (!result) {
        result = {
          success: false,
          broker: order.broker,
          symbol: order.symbol,
          side: order.side,
          error: 'El adaptador no retornó respuesta de ejecución',
        };
      }

      if (!result.success && (result.uncertain || looksLikeAmbiguousErrorText(result.error))) {
        result.uncertain = true;
      }

      if (brokerAccountId) {
        result.brokerAccountId = brokerAccountId;
      }
      if (!result.success) {
        engineLogger.error(
          `Envío fallido ${order.side} ${order.symbol} → ${order.broker}: ${result.error}`
        );
      } else {
        engineLogger.info(
          `Envío ${executionMode === 'demo' ? 'DEMO ' : ''}${order.side} ${order.symbol} → ${order.broker} ticket=${result.ticket ?? '-'}`
        );
      }
      return result;
    } catch (err: any) {
      const uncertain = isAmbiguousNetworkError(err) || looksLikeAmbiguousErrorText(err?.message);
      engineLogger.error(
        `Envío fallido ${order.side} ${order.symbol} → ${order.broker}: ${err?.message || err}`
      );
      return {
        success: false,
        uncertain,
        broker: order.broker,
        symbol: order.symbol,
        side: order.side,
        error: err?.message || 'No se pudo resolver la cuenta del broker',
      };
    }
  }

  async getBrokerStatuses(): Promise<BrokerStatus[]> {
    const statuses: BrokerStatus[] = [];
    for (const [id, adapter] of this.adapters) {
      if (id === 'mt5' && process.env.MT_ENABLED !== 'true') {
        statuses.push({
          id,
          label: adapter.label,
          connected: false,
          enabled: false,
          message: 'MetaTrader está deshabilitado en el servidor.',
          error: 'MT_ENABLED=false en backend/.env',
        });
        continue;
      }

      let connected = false;
      let message = '';
      let error: string | undefined;

      try {
        connected = await adapter.isConnected();
        if (id === 'mt5') {
          message = connected
            ? 'Conector nativo MetaTrader 5 conectado.'
            : 'Conector nativo MT5 listo en PC. Inicia sesión con tu cuenta en Conexiones.';
        } else if (id === 'bybit') {
          message = connected
            ? 'API pública de Bybit responde.'
            : 'Bybit no está disponible desde este servidor.';
        } else {
          message = connected ? 'Conexión activa y respondiendo.' : 'API pública no respondió.';
        }
      } catch (err: any) {
        const errMsg = err?.message || 'Error al verificar conexión';
        error = errMsg;
        message = errMsg;
      }

      statuses.push({
        id,
        label: adapter.label,
        connected,
        enabled: true,
        message,
        error: connected ? undefined : error,
      });
    }
    return statuses;
  }

  async getAllPositions(userId?: number): Promise<BrokerPosition[]> {
    if (userId) {
      return this.getUserPositions(userId);
    }

    const allPositions: BrokerPosition[] = [];
    for (const adapter of this.adapters.values()) {
      const positions = await adapter.getPositions().catch(() => []);
      allPositions.push(...positions);
    }
    return allPositions;
  }

  async getUserPositions(
    userId: number,
    brokerId?: BrokerId,
    brokerAccountId?: number
  ): Promise<BrokerPosition[]> {
    if (brokerAccountId || brokerId) {
      try {
        const { resolved, adapter } = await accountResolver.resolveAdapter({
          userId,
          brokerAccountId,
          brokerId,
        });
        if (resolved.executionMode === 'demo') {
          return this.listPaperPositions(userId, adapter, resolved.brokerId, resolved.accountId);
        }
        const positions = await adapter.getPositions().catch(() => []);
        return positions.map((p) => ({ ...p, brokerAccountId: resolved.accountId }));
      } catch {
        return [];
      }
    }

    const accounts = await BrokerAccount.findAll({
      where: { userId },
      order: [
        ['isPrimary', 'DESC'],
        ['updatedAt', 'DESC'],
      ],
    });

    const allPositions: BrokerPosition[] = [];
    for (const account of accounts) {
      try {
        const { resolved, adapter } = await accountResolver.resolveAdapter({
          userId,
          brokerAccountId: account.id,
        });
        const positions =
          resolved.executionMode === 'demo'
            ? await this.listPaperPositions(userId, adapter, resolved.brokerId, resolved.accountId)
            : (await adapter.getPositions().catch(() => [])).map((p) => ({
                ...p,
                brokerAccountId: resolved.accountId,
              }));
        allPositions.push(...positions);
      } catch {
        /* omitir cuentas sin adaptador */
      }
    }

    return allPositions;
  }

  async getPositions(
    brokerId: BrokerId,
    userId?: number,
    brokerAccountId?: number
  ): Promise<BrokerPosition[]> {
    if (userId) {
      return this.getUserPositions(userId, brokerId, brokerAccountId);
    }
    return this.getAdapter(brokerId).getPositions();
  }

  /**
   * Variante estricta para PositionReconciler:
   * - NUNCA traga errores de red como [] (evita falsos cierres masivos en BD).
   * - Indica si el mercado soporta reconciliación por ticket/posición abierta
   *   (true en MT5 y Futuros/Linear; false en Spot donde las órdenes Market no aparecen en openOrders).
   */
  async getPositionsStrict(
    brokerId: BrokerId,
    userId: number,
    brokerAccountId?: number
  ): Promise<{ positions: BrokerPosition[]; supportsPositionTickets: boolean }> {
    const { resolved, adapter } = await accountResolver.resolveAdapter({
      userId,
      brokerAccountId,
      brokerId,
      requireActive: true,
      allowVirtualDemo: isPaperTradingForced(),
    });

    if (resolved.executionMode === 'demo') {
      const positions = await this.listPaperPositions(userId, adapter, resolved.brokerId, resolved.accountId);
      return { positions, supportsPositionTickets: true };
    }

    const supportsPositionTickets =
      resolved.brokerId === 'mt5' || resolved.accountType === 'futures';

    if (!supportsPositionTickets) {
      return { positions: [], supportsPositionTickets: false };
    }

    const strictFn = (adapter as IBrokerAdapter & {
      getPositionsStrict?: () => Promise<BrokerPosition[]>;
    }).getPositionsStrict;

    const positions = strictFn
      ? await strictFn.call(adapter)
      : await adapter.getPositions();

    return {
      positions: positions.map((p) => ({ ...p, brokerAccountId: resolved.accountId })),
      supportsPositionTickets: true,
    };
  }

  async closePosition(
    brokerId: BrokerId,
    ticket: string | number,
    userId?: number,
    brokerAccountId?: number
  ): Promise<OrderResult> {
    if (userId) {
      try {
        const { resolved, adapter } = await accountResolver.resolveAdapter({
          userId,
          brokerAccountId,
          brokerId,
          requireActive: true,
          allowVirtualDemo: isPaperTradingForced(),
        });
        if (resolved.executionMode === 'demo' || String(ticket).startsWith('SIMULATED-')) {
          return this.closePaperTrade(userId, ticket, adapter, brokerId, resolved.accountId);
        }
        const result = await adapter.closePosition(ticket);
        result.brokerAccountId = resolved.accountId;
        return result;
      } catch (err: any) {
        if (String(ticket).startsWith('SIMULATED-')) {
          return this.closePaperTrade(userId, ticket, this.getAdapter(brokerId), brokerId, brokerAccountId);
        }
        return {
          success: false,
          broker: brokerId,
          ticket,
          symbol: '',
          side: 'sell',
          error: err?.message || 'No se pudo resolver la cuenta para cerrar',
        };
      }
    }

    return this.getAdapter(brokerId).closePosition(ticket);
  }

  async closeAllPositions(
    userId: number,
    brokerId?: BrokerId,
    brokerAccountId?: number
  ): Promise<{
    total: number;
    closed: number;
    failed: number;
    results: Array<{ ticket: string | number; broker: BrokerId; success: boolean; error?: string }>;
  }> {
    const positions = await this.getUserPositions(userId, brokerId, brokerAccountId);
    if (!positions || positions.length === 0) {
      return { total: 0, closed: 0, failed: 0, results: [] };
    }

    const settled = await Promise.allSettled(
      positions.map((pos) =>
        this.closePosition(pos.broker, pos.ticket, userId, pos.brokerAccountId)
      )
    );

    const results = settled.map((res, idx) => {
      const pos = positions[idx];
      if (res.status === 'fulfilled') {
        return {
          ticket: pos.ticket,
          broker: pos.broker,
          success: res.value.success,
          error: res.value.error,
        };
      } else {
        return {
          ticket: pos.ticket,
          broker: pos.broker,
          success: false,
          error: res.reason?.message || 'Error desconocido al cerrar posición',
        };
      }
    });

    const closed = results.filter((r) => r.success).length;
    const failed = results.length - closed;

    return {
      total: positions.length,
      closed,
      failed,
      results,
    };
  }

  async modifyPosition(params: {
    brokerId: BrokerId;
    ticket: string | number;
    userId: number;
    brokerAccountId?: number;
    sl?: number | null;
    tp?: number | null;
  }): Promise<{ success: boolean; error?: string; data?: any }> {
    const { brokerId, ticket, userId, brokerAccountId, sl, tp } = params;
    const isSimulated = String(ticket).startsWith('SIMULATED-');

    // Si es una posición real (no SIMULATED-*), enviar modificación real al broker (ej. MT5 TRADE_ACTION_SLTP)
    if (!isSimulated) {
      try {
        const { adapter } = await accountResolver.resolveAdapter({
          userId,
          brokerAccountId,
          brokerId,
          requireActive: true,
          allowVirtualDemo: false,
        });
        if (adapter.modifyPosition) {
          const brokerRes = await adapter.modifyPosition(ticket, { sl, tp });
          if (!brokerRes.success) {
            return {
              success: false,
              error: brokerRes.error || `No se pudo modificar SL/TP en ${brokerId}`,
            };
          }
        }
      } catch (err: any) {
        engineLogger.warn(`[modifyPosition] Error resolviendo adaptador real ${brokerId}: ${err?.message}`);
      }
    }

    const trade = await Trade.findOne({
      where: {
        userId,
        ticket: String(ticket),
        status: 'open',
        ...(brokerAccountId ? { brokerAccountId } : {}),
      },
    });

    if (trade) {
      const existingRaw = (trade.raw || {}) as Record<string, any>;
      const updatedRaw = {
        ...existingRaw,
        ...(sl !== undefined ? { sl } : {}),
        ...(tp !== undefined ? { tp } : {}),
        modifiedAt: new Date().toISOString(),
      };
      await trade.update({ raw: updatedRaw });
      return {
        success: true,
        data: {
          ticket,
          sl: updatedRaw.sl,
          tp: updatedRaw.tp,
          modifiedAt: updatedRaw.modifiedAt,
        },
      };
    }

    return {
      success: false,
      error: `No se encontró la posición activa con ticket ${ticket} para el usuario.`,
    };
  }

  async partialClosePosition(params: {
    brokerId: BrokerId;
    ticket: string | number;
    volume: number;
    userId: number;
    brokerAccountId?: number;
  }): Promise<{ success: boolean; error?: string }> {
    const { brokerId, ticket, volume, userId, brokerAccountId } = params;
    if (!Number.isFinite(volume) || volume <= 0) {
      return { success: false, error: 'Volumen de cierre parcial inválido' };
    }
    const isSimulated = String(ticket).startsWith('SIMULATED-');

    if (!isSimulated) {
      try {
        const { adapter } = await accountResolver.resolveAdapter({
          userId,
          brokerAccountId,
          brokerId,
          requireActive: true,
          allowVirtualDemo: false,
        });
        const res = adapter.partialClosePosition
          ? await adapter.partialClosePosition(ticket, volume)
          : await adapter.closePosition(ticket);
        if (!res.success) {
          return { success: false, error: res.error || 'Fallo en cierre parcial en broker' };
        }
      } catch (err: any) {
        return { success: false, error: err?.message || 'Error en cierre parcial' };
      }
    }

    const trade = await Trade.findOne({
      where: {
        userId,
        ticket: String(ticket),
        status: 'open',
        ...(brokerAccountId ? { brokerAccountId } : {}),
      },
    });
    if (trade) {
      const remaining = Math.max(0.000001, Number(((trade.quantity || 0) - volume).toFixed(6)));
      const existingRaw = (trade.raw || {}) as Record<string, any>;
      await trade.update({
        quantity: remaining,
        raw: {
          ...existingRaw,
          partialClosedVolume: (Number(existingRaw.partialClosedVolume) || 0) + volume,
          partialClosedAt: new Date().toISOString(),
        },
      });
    }
    return { success: true };
  }

  async getPrice(
    brokerId: BrokerId,
    symbol: string,
    userId?: number,
    brokerAccountId?: number
  ): Promise<number> {
    if (userId) {
      try {
        const { adapter } = await accountResolver.resolveAdapter({
          userId,
          brokerAccountId,
          brokerId,
          allowVirtualDemo: true,
        });
        return await adapter.getPrice(symbol);
      } catch {
        return this.getAdapter(brokerId).getPrice(symbol);
      }
    }
    return this.getAdapter(brokerId).getPrice(symbol);
  }

  getRegisteredBrokers(): BrokerId[] {
    return [...this.adapters.keys()];
  }
}

export const tradingEngine = new TradingEngine();
