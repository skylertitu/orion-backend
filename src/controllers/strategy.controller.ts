import { Request, Response } from 'express';
import { StrategyService } from '../services/strategy.service';
import { ApiResponse } from '../types';
import { BrokerAccount, Signal, Trade } from '../models';
import { getWorkerInstance } from '../engine/workerRegistry';
import { getStrategyTelemetry } from '../engine/StrategyState';
import { tradingEngine } from '../engine/TradingEngine';
import { executionModeOf, isPaperTradingForced } from '../engine/executionMode';
import { getRiskSnapshot } from '../services/risk.service';
import { mt5NativeService } from '../integrations/metatrader/mt5Native.service';
import type { BrokerId } from '../engine/engine.types';

const strategyService = new StrategyService();

function tokenUserId(req: Request): number {
  return Number((req as Request & { user?: { id: number } }).user?.id);
}

function fail(res: Response, response: ApiResponse, err: any) {
  response.success = false;
  response.error = err.message || 'Error en estrategias';
  return res.status(err.status || 400).json(response);
}

export const getStrategies = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const strategies = await strategyService.getUserStrategies(tokenUserId(req));
    response.data = strategies;
    res.json(response);
  } catch (err: any) {
    return fail(res, response, err);
  }
};

export const getStrategy = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const id = Number(req.params.id);
    if (!id) {
      response.success = false;
      response.error = 'ID inválido';
      return res.status(400).json(response);
    }
    response.data = await strategyService.getStrategy(id, tokenUserId(req));
    res.json(response);
  } catch (err: any) {
    return fail(res, response, err);
  }
};

export const getStrategyLive = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const id = Number(req.params.id);
    const userId = tokenUserId(req);
    if (!id) {
      response.success = false;
      response.error = 'ID inválido';
      return res.status(400).json(response);
    }

    const strategy = await strategyService.getStrategy(id, userId);
    const cfg = (strategy.config || {}) as unknown as Record<string, unknown>;
    const broker = String(cfg.broker || 'mt5').toLowerCase() as BrokerId;
    const symbol = String(cfg.symbol || 'XAUUSD').toUpperCase();
    const interval = String(cfg.interval || '15m');
    const quantity = Number(cfg.quantity ?? 0);
    const brokerAccountId = cfg.brokerAccountId ? Number(cfg.brokerAccountId) : undefined;

    const workerRef = getWorkerInstance() as {
      getStatus?: () => {
        running: boolean;
        cycleCount: number;
        lastCycleAt: string | null;
        openPositions: number;
        strategyStates: Array<{
          strategyId: number;
          inPosition: boolean;
          entryPrice: number;
          entryTime: string | null;
        }>;
      };
    } | null;
    const workerStatus = workerRef?.getStatus?.() || null;

    // Cuenta conectada del usuario para este broker
    const accounts = await BrokerAccount.findAll({
      where: { userId, brokerId: broker },
      order: [
        ['isPrimary', 'DESC'],
        ['updatedAt', 'DESC'],
      ],
    });
    const matchedAccount =
      (brokerAccountId ? accounts.find((a) => a.id === brokerAccountId) : undefined) ||
      accounts.find((a) => a.status === 'connected') ||
      accounts[0] ||
      null;

    const paperForced = isPaperTradingForced();
    const allowTestnet = process.env.ALLOW_TESTNET_EXECUTION === 'true';
    const accountMeta = (matchedAccount?.meta || {}) as Record<string, unknown>;
    const execMode = matchedAccount
      ? executionModeOf(accountMeta, matchedAccount.environment)
      : paperForced
        ? 'demo'
        : 'live';
    const willExecuteOnBroker =
      Boolean(matchedAccount && matchedAccount.status === 'connected') &&
      !paperForced &&
      (execMode === 'live' || (matchedAccount?.environment === 'testnet' && allowTestnet));

    // Estado en vivo de MT5 nativo si el broker es mt5
    let mt5Live: {
      connected: boolean;
      balance?: number;
      equity?: number;
      currency?: string;
      tradeAllowed?: boolean;
      server?: string;
      login?: number;
    } | null = null;
    if (broker === 'mt5') {
      try {
        const st = await mt5NativeService.getStatus();
        mt5Live = {
          connected: Boolean(st.connected),
          balance: st.account?.balance,
          equity: st.account?.equity,
          currency: st.account?.currency,
          tradeAllowed: st.terminal?.trade_allowed,
          server: st.account?.server,
          login: st.account?.login,
        };
      } catch {
        mt5Live = null;
      }
    }

    const [riskSnapshot, livePrice, rawPositions, recentTrades, recentSignals] = await Promise.all([
      getRiskSnapshot(userId).catch(() => null),
      tradingEngine
        .getPrice(broker, symbol, userId, matchedAccount?.id)
        .then((p) => (Number.isFinite(p) && p > 0 ? p : null))
        .catch(() => null),
      tradingEngine
        .getPositions(broker, userId, matchedAccount?.id)
        .catch(() => []),
      Trade.findAll({
        where: { strategyId: id, userId },
        order: [['createdAt', 'DESC']],
        limit: 10,
      }).catch(() => []),
      Signal.findAll({
        where: { strategyId: id, userId },
        order: [['createdAt', 'DESC']],
        limit: 8,
      }).catch(() => []),
    ]);

    const telemetry = getStrategyTelemetry(id);
    const workerStratState = workerStatus?.strategyStates?.find((s) => s.strategyId === id) || null;
    const cycleSeconds = Math.max(5, parseInt(process.env.WORKER_CYCLE_SECONDS || '30', 10) || 30);

    // Si aún no hay telemetría en memoria tras un reinicio, reconstruir último evento desde Signal
    const fallbackEvents =
      telemetry?.recentEvents && telemetry.recentEvents.length > 0
        ? telemetry.recentEvents
        : recentSignals.map((sig) => ({
            ts: sig.createdAt ? new Date(sig.createdAt).toISOString() : new Date().toISOString(),
            kind: sig.action === 'hold' ? ('scan' as const) : ('signal' as const),
            action: sig.action,
            message: sig.reason || `${sig.action} ${sig.symbol}`,
            price: sig.price != null ? Number(sig.price) : undefined,
          }));

    const estimatedNotionalUsd =
      livePrice != null && quantity > 0 ? Number((livePrice * quantity).toFixed(2)) : null;

    response.data = {
      worker: {
        running: Boolean(workerStatus?.running),
        cycleCount: workerStatus?.cycleCount ?? 0,
        lastCycleAt: workerStatus?.lastCycleAt ?? null,
        cycleSeconds,
        paperTradingForced: paperForced,
        allowTestnetExecution: allowTestnet,
      },
      strategy: {
        id: strategy.id,
        name: strategy.name,
        isActive: strategy.isActive,
        broker,
        symbol,
        interval,
        quantity,
        estimatedNotionalUsd,
      },
      brokerAccount: matchedAccount
        ? {
            id: matchedAccount.id,
            connected: matchedAccount.status === 'connected',
            accountName: matchedAccount.accountName,
            environment: matchedAccount.environment,
            executionMode: execMode,
            willExecuteOnBroker,
            externalRef: matchedAccount.externalRef || (mt5Live?.login ? String(mt5Live.login) : null),
            server: String(mt5Live?.server || accountMeta.server || ''),
            balance: mt5Live?.balance ?? (accountMeta.balance != null ? Number(accountMeta.balance) : null),
            equity: mt5Live?.equity ?? null,
            currency: String(mt5Live?.currency || accountMeta.currency || 'USD'),
            tradeAllowed:
              mt5Live?.tradeAllowed !== undefined
                ? mt5Live.tradeAllowed
                : accountMeta.tradeAllowed !== undefined
                  ? Boolean(accountMeta.tradeAllowed)
                  : true,
          }
        : null,
      risk: riskSnapshot
        ? {
            maxOrderUsd: riskSnapshot.limits.maxOrderUsd,
            maxOpenPositions: riskSnapshot.limits.maxOpenPositions,
            maxDailyLossUsd: riskSnapshot.limits.maxDailyLossUsd,
            pausedByRisk: riskSnapshot.pausedByRisk,
            pauseReason: riskSnapshot.pauseReason,
            lastRejectReason:
              riskSnapshot.lastReject?.strategyId === id
                ? riskSnapshot.lastReject.reason
                : null,
            wouldBlockCurrentSize:
              riskSnapshot.limits.maxOrderUsd > 0 &&
              estimatedNotionalUsd != null &&
              estimatedNotionalUsd > riskSnapshot.limits.maxOrderUsd,
          }
        : null,
      livePrice,
      inPosition: Boolean(workerStratState?.inPosition),
      telemetry: {
        lastEvalAt: telemetry?.lastEvalAt ?? fallbackEvents[0]?.ts ?? null,
        lastAction: telemetry?.lastAction ?? fallbackEvents[0]?.action ?? 'idle',
        lastReason:
          telemetry?.lastReason ??
          fallbackEvents[0]?.message ??
          (strategy.isActive
            ? 'Esperando siguiente ciclo de evaluación...'
            : 'Bot en pausa. Activa el interruptor para comenzar a escanear.'),
        lastPrice: telemetry?.lastPrice ?? livePrice,
        lastConfidence: telemetry?.lastConfidence ?? null,
        blockedByRisk:
          telemetry?.blockedByRisk ??
          (riskSnapshot?.lastReject?.strategyId === id ? riskSnapshot.lastReject.reason : null),
        recentEvents: fallbackEvents,
      },
      openPositions: rawPositions.map((p) => ({
        ticket: String(p.ticket),
        symbol: p.symbol,
        side: p.side,
        volume: p.lot ?? p.quantity ?? 0,
        openPrice: p.openPrice,
        currentPrice: p.currentPrice,
        profit: p.profit,
        sl: p.sl ?? null,
        tp: p.tp ?? null,
        comment: p.comment ?? '',
      })),
      recentTrades: recentTrades.map((t) => ({
        id: t.id,
        ticket: t.ticket,
        symbol: t.symbol,
        side: t.side,
        quantity: t.quantity != null ? Number(t.quantity) : null,
        status: t.status,
        entryPrice: Number(t.entryPrice),
        exitPrice: t.exitPrice != null ? Number(t.exitPrice) : null,
        pnlPct: t.pnlPct != null ? Number(t.pnlPct) : null,
        closeReason: t.closeReason ?? null,
        openedAt: t.openedAt ? new Date(t.openedAt).toISOString() : null,
        closedAt: t.closedAt ? new Date(t.closedAt).toISOString() : null,
      })),
    };

    res.json(response);
  } catch (err: any) {
    return fail(res, response, err);
  }
};

export const createStrategy = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = tokenUserId(req);
    const { name, description, config } = req.body;
    if (req.body.userId && Number(req.body.userId) !== userId) {
      response.success = false;
      response.error = 'No autorizado';
      return res.status(403).json(response);
    }
    const strategy = await strategyService.createStrategy(userId, name, description, config);
    response.data = strategy;
    res.status(201).json(response);
  } catch (err: any) {
    return fail(res, response, err);
  }
};

export const updateStrategy = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const id = Number(req.params.id);
    if (!id) {
      response.success = false;
      response.error = 'ID inválido';
      return res.status(400).json(response);
    }
    const { name, description, config, isActive } = req.body;
    response.data = await strategyService.updateStrategy(id, tokenUserId(req), {
      name,
      description,
      config,
      isActive,
    });
    res.json(response);
  } catch (err: any) {
    return fail(res, response, err);
  }
};

export const toggleStrategy = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const id = Number(req.params.id);
    const userId = tokenUserId(req);
    if (req.body?.userId && Number(req.body.userId) !== userId) {
      response.success = false;
      response.error = 'No autorizado';
      return res.status(403).json(response);
    }
    response.data = await strategyService.toggleStrategy(id, userId);
    res.json(response);
  } catch (err: any) {
    return fail(res, response, err);
  }
};

export const deleteStrategy = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const id = Number(req.params.id);
    if (!id) {
      response.success = false;
      response.error = 'ID inválido';
      return res.status(400).json(response);
    }
    await strategyService.deleteStrategy(id, tokenUserId(req));
    response.message = 'Estrategia eliminada';
    res.json(response);
  } catch (err: any) {
    return fail(res, response, err);
  }
};
