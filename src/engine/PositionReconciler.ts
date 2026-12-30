import { Op } from 'sequelize';
import Trade from '../models/Trade';
import { workerLogger } from '../utils/logger';
import { StrategyState } from './StrategyState';
import { BrokerId, BrokerPosition } from './engine.types';
import { signedPnlRatio } from './pnl';

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

const STALE_PENDING_MS = 2 * 60 * 1000;

export interface ReconcileBrokerFetcher {
  getPositions?: (broker: BrokerId, userId: number, brokerAccountId?: number) => Promise<BrokerPosition[]>;
  getPositionsStrict?: (
    broker: BrokerId,
    userId: number,
    brokerAccountId?: number
  ) => Promise<{ positions: BrokerPosition[]; supportsPositionTickets: boolean }>;
  getPrice?: (broker: BrokerId, symbol: string, userId?: number, brokerAccountId?: number) => Promise<number>;
}

export class PositionReconciler {
  /**
   * Sincroniza y restaura en memoria las posiciones 'open' y bloquea estrategias con trades 'pending'
   * sin reconciliar para impedir que un nuevo Worker líder duplique operaciones en vuelo.
   */
  async restoreOpenTrades(states: Map<number, StrategyState>): Promise<number> {
    try {
      const openTrades = await Trade.findAll({ where: { status: { [Op.in]: ['open', 'pending'] } } });
      const byStrategy = new Map<number, Trade[]>();

      for (const trade of openTrades) {
        if (!trade.strategyId) continue;
        const list = byStrategy.get(trade.strategyId) || [];
        list.push(trade);
        byStrategy.set(trade.strategyId, list);
      }

      for (const [strategyId, trades] of byStrategy) {
        const primary =
          trades.find((t) => (t.raw as any)?.spreadLeg !== 'hedge') || trades[0];
        const hedge = trades.find((t) => (t.raw as any)?.spreadLeg === 'hedge');

        const raw = (primary.raw || {}) as Record<string, any>;
        states.set(strategyId, {
          strategyId,
          inPosition: true,
          side: primary.side,
          entryPrice: Number(primary.entryPrice),
          entryTime: primary.openedAt.getTime(),
          ticket: primary.ticket || undefined,
          tradeId: primary.id,
          quantity: primary.quantity != null ? Number(primary.quantity) : undefined,
          pairSymbol: hedge?.symbol,
          pairSide: hedge?.side,
          pairEntryPrice: hedge ? Number(hedge.entryPrice) : undefined,
          pairTicket: hedge?.ticket || undefined,
          pairTradeId: hedge?.id,
          pairQuantity: hedge?.quantity != null ? Number(hedge.quantity) : undefined,
          peakPrice: raw.peakPrice != null ? Number(raw.peakPrice) : undefined,
          trailingSlPrice: raw.trailingSlPrice != null ? Number(raw.trailingSlPrice) : raw.sl != null ? Number(raw.sl) : undefined,
          slPrice: raw.sl != null ? Number(raw.sl) : undefined,
          tpPrice: raw.tp != null ? Number(raw.tp) : undefined,
          tp1Hit: Boolean(raw.tp1Hit),
          spikeCount: raw.spikeCount != null ? Number(raw.spikeCount) : undefined,
          jcTag: raw.jcTag ? String(raw.jcTag) : undefined,
          jcMeta: raw.jcMeta && typeof raw.jcMeta === 'object' ? raw.jcMeta : undefined,
        });
      }

      if (openTrades.length) {
        workerLogger.info(`[Reconciler] Restauradas ${openTrades.length} posiciones abiertas desde la base de datos`);
      }
      return openTrades.length;
    } catch (err: unknown) {
      workerLogger.error(`[Reconciler] No se pudieron restaurar trades: ${errorText(err)}`);
      return 0;
    }
  }

  /**
   * Limpia estados en memoria para estrategias que han sido desactivadas (si no tienen posición abierta).
   */
  async cleanupClosedStates(states: Map<number, StrategyState>, activeIds: number[]): Promise<void> {
    for (const [id, state] of states) {
      if (activeIds.includes(id)) continue;
      if (state.inPosition) {
        workerLogger.warn(`[Reconciler] Estrategia #${id} inactiva pero con posición abierta; se conserva el estado.`);
        continue;
      }
      states.delete(id);
      workerLogger.info(`[Reconciler] Estado en memoria purgado para estrategia #${id}`);
    }
  }

  /**
   * Compara las posiciones abiertas en la base de datos contra las posiciones reales del broker.
   * Si una posición ya no existe en el broker (cerrada por SL/TP en broker o cierre manual),
   * se marca como cerrada en la base de datos y se limpia de los estados en memoria.
   */
  async reconcileWithBroker(
    userId: number,
    brokerId: BrokerId,
    brokerPositions: BrokerPosition[],
    states?: Map<number, StrategyState>,
    brokerAccountId?: number,
    priceResolver?: (symbol: string) => Promise<number>
  ): Promise<{ reconciledClosed: number; openMatched: number }> {
    try {
      const openTrades = await Trade.findAll({
        where: {
          userId,
          broker: brokerId,
          status: 'open',
          ...(brokerAccountId ? { brokerAccountId } : {}),
        },
      });

      let reconciledClosed = 0;
      let openMatched = 0;
      const brokerTickets = new Set(brokerPositions.map((p) => String(p.ticket)));

      for (const trade of openTrades) {
        const ticketStr = String(trade.ticket || trade.id);
        if (brokerTickets.has(ticketStr)) {
          openMatched++;
        } else {
          reconciledClosed++;
          const entry = Number(trade.entryPrice) || 0;
          let exitPrice: number | null = null;
          let pnlPct: number | null = null;
          if (priceResolver) {
            const marketPrice = await priceResolver(trade.symbol).catch(() => 0);
            if (marketPrice > 0) {
              exitPrice = marketPrice;
              if (entry > 0) {
                pnlPct = signedPnlRatio(trade.side, entry, marketPrice);
              }
            }
          }
          await trade.update({
            status: 'closed',
            ...(exitPrice != null ? { exitPrice } : {}),
            ...(pnlPct != null ? { pnlPct } : {}),
            closedAt: new Date(),
            closeReason: 'reconciled_closed_on_broker',
          });
          workerLogger.info(
            `[Reconciler] Trade #${trade.id} (ticket=${trade.ticket}) cerrado en broker; sincronizado en BD.`
          );

          if (states && trade.strategyId && states.has(trade.strategyId)) {
            const state = states.get(trade.strategyId);
            if (state?.tradeId === trade.id || state?.ticket === trade.ticket) {
              states.delete(trade.strategyId);
              workerLogger.info(`[Reconciler] Estado en memoria purgado para estrategia #${trade.strategyId}`);
            }
          }
        }
      }

      return { reconciledClosed, openMatched };
    } catch (err: unknown) {
      workerLogger.error(`[Reconciler] Error en reconciliación con broker: ${errorText(err)}`);
      return { reconciledClosed: 0, openMatched: 0 };
    }
  }

  /**
   * Reconciliación integral ejecutada por el TradingWorker 24/7:
   * 1. Verifica cada trade 'open' contra las posiciones reales de su broker.
   * 2. Recupera o expira trades 'pending' huérfanos (>2 min) si hubo caída en medio de una ejecución.
   */
  async reconcileAllOpenTrades(
    fetcher: ReconcileBrokerFetcher,
    states?: Map<number, StrategyState>
  ): Promise<{ groupsChecked: number; reconciledClosed: number; pendingResolved: number }> {
    try {
      const candidates = await Trade.findAll({
        where: {
          status: { [Op.in]: ['open', 'pending'] },
        },
      });
      if (candidates.length === 0) {
        return { groupsChecked: 0, reconciledClosed: 0, pendingResolved: 0 };
      }

      const groups = new Map<
        string,
        { userId: number; broker: BrokerId; brokerAccountId?: number; trades: Trade[] }
      >();

      for (const t of candidates) {
        const broker = t.broker as BrokerId;
        const key = `${t.userId}:${broker}:${t.brokerAccountId ?? 'default'}`;
        if (!groups.has(key)) {
          groups.set(key, {
            userId: t.userId,
            broker,
            brokerAccountId: t.brokerAccountId ?? undefined,
            trades: [],
          });
        }
        groups.get(key)!.trades.push(t);
      }

      let groupsChecked = 0;
      let reconciledClosed = 0;
      let pendingResolved = 0;
      const now = Date.now();

      for (const group of groups.values()) {
        // Omitir cuentas sin broker real o trades estrictamente simulados
        const hasRealNonSimulated = group.trades.some(
          (t) => !String(t.ticket || '').startsWith('SIMULATED-')
        );
        if (!hasRealNonSimulated) continue;

        let brokerPositions: BrokerPosition[] = [];
        let supportsPositionTickets = true;
        try {
          if (fetcher.getPositionsStrict) {
            const strict = await fetcher.getPositionsStrict(
              group.broker,
              group.userId,
              group.brokerAccountId
            );
            brokerPositions = strict.positions;
            supportsPositionTickets = strict.supportsPositionTickets;
          } else if (fetcher.getPositions) {
            brokerPositions = await fetcher.getPositions(
              group.broker,
              group.userId,
              group.brokerAccountId
            );
          } else {
            continue;
          }
        } catch (err: unknown) {
          workerLogger.warn(
            `[Reconciler] Broker ${group.broker} no respondió para user=${group.userId}; se reintentará en el próximo ciclo (${errorText(err)})`
          );
          continue;
        }

        groupsChecked++;

        // En Spot (Binance/Bybit sin Futuros), las compras Market ejecutadas NO aparecen en openOrders.
        // Nunca cerrar automáticamente trades abiertos Spot solo porque openOrders venga vacío.
        if (!supportsPositionTickets) {
          workerLogger.info(
            `[Reconciler] ${group.broker} Spot (user=${group.userId}): se omiten cierres automáticos por ausencia en openOrders para proteger posiciones reales Spot.`
          );
          continue;
        }

        // 1. Reconciliar trades abiertos (solo brokers con posiciones por ticket: MT5 / Futuros)
        const hasOpen = group.trades.some((t) => t.status === 'open');
        if (hasOpen) {
          const res = await this.reconcileWithBroker(
            group.userId,
            group.broker,
            brokerPositions,
            states,
            group.brokerAccountId,
            fetcher.getPrice
              ? (sym) => fetcher.getPrice!(group.broker, sym, group.userId, group.brokerAccountId)
              : undefined
          );
          reconciledClosed += res.reconciledClosed;
        }

        // 2. Resolver trades pending (verificación inmediata contra posiciones reales del broker;
        //    solo se marcan como failed si no existen en el broker y superan STALE_PENDING_MS).
        const pendingTrades = group.trades.filter((t) => t.status === 'pending');
        for (const pending of pendingTrades) {
          const matchedPos = brokerPositions.find(
            (p) =>
              p.symbol.toUpperCase() === pending.symbol.toUpperCase() &&
              p.side === pending.side
          );
          if (matchedPos) {
            const recoveredEntry = matchedPos.openPrice || Number(pending.entryPrice) || 0;
            await pending.update({
              status: 'open',
              ticket: String(matchedPos.ticket),
              entryPrice: recoveredEntry,
              raw: { ...(pending.raw || {}), recoveredFromPending: true },
            });
            // VAL-04: Rehidratar estado en memoria para evitar apertura duplicada en el siguiente ciclo
            if (states && pending.strategyId) {
              states.set(pending.strategyId, {
                strategyId: pending.strategyId,
                inPosition: true,
                side: pending.side,
                entryPrice: recoveredEntry,
                entryTime: new Date(pending.openedAt).getTime(),
                ticket: String(matchedPos.ticket),
                tradeId: pending.id,
                quantity:
                  pending.quantity != null
                    ? Number(pending.quantity)
                    : pending.lot != null
                      ? Number(pending.lot)
                      : undefined,
              });
            }
            pendingResolved++;
            workerLogger.info(
              `[Reconciler] Trade pending #${pending.id} recuperado como abierto (ticket=${matchedPos.ticket}) y rehidratado en memoria.`
            );
          } else if (now - new Date(pending.openedAt).getTime() > STALE_PENDING_MS) {
            await pending.update({
              status: 'failed',
              closedAt: new Date(),
              closeReason: 'reconciled_stale_pending_not_found',
            });
            if (states && pending.strategyId && states.get(pending.strategyId)?.tradeId === pending.id) {
              states.delete(pending.strategyId);
            }
            pendingResolved++;
            workerLogger.warn(
              `[Reconciler] Trade pending huérfano #${pending.id} marcado como failed (no existe en broker).`
            );
          }
        }
      }

      return { groupsChecked, reconciledClosed, pendingResolved };
    } catch (err: unknown) {
      workerLogger.error(`[Reconciler] Error en reconciliación global: ${errorText(err)}`);
      return { groupsChecked: 0, reconciledClosed: 0, pendingResolved: 0 };
    }
  }
}

export const positionReconciler = new PositionReconciler();
