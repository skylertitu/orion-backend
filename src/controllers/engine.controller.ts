import { Request, Response } from 'express';
import { tradingEngine } from '../engine/TradingEngine';
import { BrokerId, UnifiedOrder } from '../engine/engine.types';
import { isPaperTradingForced } from '../engine/executionMode';
import { assertCanOpen, recordBrokerResult } from '../services/risk.service';
import { ApiResponse } from '../types';
import { logger } from '../utils/logger';
import { Trade } from '../models';

function getUserId(req: Request): number | undefined {
  return (req as Request & { user?: { id: number } }).user?.id;
}

export const getBrokers = async (_req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const statuses = await tradingEngine.getBrokerStatuses();
    response.data = statuses;
    res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err.message;
    res.status(500).json(response);
  }
};

export const executeOrder = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = getUserId(req);
    const { broker, symbol, side, quantity, lot, sl, tp, comment, brokerAccountId } = req.body;

    if (!broker || !symbol || !side) {
      response.success = false;
      response.error = 'Faltan campos obligatorios: broker, symbol, side';
      return res.status(400).json(response);
    }
    if (!['buy', 'sell'].includes(side)) {
      response.success = false;
      response.error = '"side" debe ser "buy" o "sell"';
      return res.status(400).json(response);
    }
    if (!quantity && !lot) {
      response.success = false;
      response.error = 'Debes especificar "quantity" (crypto) o "lot" (forex/CFD)';
      return res.status(400).json(response);
    }

    const qtyNum = quantity ? Number(quantity) : undefined;
    const lotNum = lot ? Number(lot) : undefined;
    if ((qtyNum !== undefined && (!Number.isFinite(qtyNum) || qtyNum <= 0)) ||
        (lotNum !== undefined && (!Number.isFinite(lotNum) || lotNum <= 0))) {
      response.success = false;
      response.error = 'La cantidad o lote debe ser un número mayor a 0';
      return res.status(400).json(response);
    }

    const parsedBrokerAccountId = brokerAccountId ? Number(brokerAccountId) : undefined;
    const refPrice = await tradingEngine
      .getPrice(broker as BrokerId, String(symbol).toUpperCase(), userId, parsedBrokerAccountId)
      .catch(() => 0);
    const notionalUsd = refPrice > 0 ? (qtyNum ?? lotNum ?? 0) * refPrice : 0;

    // Validar motor de riesgo (pérdida diaria, tope por orden, posiciones máximas)
    const riskCheck = await assertCanOpen({
      notionalUsd,
      symbol: String(symbol).toUpperCase(),
      userId,
      brokerAccountId: parsedBrokerAccountId,
    });
    if (!riskCheck.ok) {
      logger.warn(`[engine][Risk] Orden manual bloqueada user=${userId}: ${riskCheck.reason}`);
      response.success = false;
      response.error = `Bloqueado por riesgo: ${riskCheck.reason}`;
      return res.status(403).json(response);
    }

    const clientOrderId = req.body.clientOrderId || `orion_man_u${userId}_${Date.now()}`;
    const order: UnifiedOrder = {
      broker: broker as BrokerId,
      symbol: String(symbol).toUpperCase(),
      side,
      quantity: qtyNum,
      lot: lotNum,
      sl: sl ? Number(sl) : undefined,
      tp: tp ? Number(tp) : undefined,
      comment,
      userId,
      brokerAccountId: parsedBrokerAccountId,
      clientOrderId,
    };

    // Write-Ahead: crear registro pending antes de enviar la orden real al broker
    let pendingTrade: Trade | null = null;
    if (userId) {
      pendingTrade = await Trade.create({
        userId,
        strategyId: null,
        brokerAccountId: parsedBrokerAccountId ?? null,
        broker: order.broker,
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity ?? null,
        lot: order.lot ?? null,
        ticket: null,
        status: 'pending',
        entryPrice: refPrice || 0,
        openedAt: new Date(),
        raw: {
          source: 'manual',
          clientOrderId,
          comment: comment || null,
          sl: order.sl ?? null,
          tp: order.tp ?? null,
        },
      }).catch((err: unknown) => {
        logger.warn(`[engine] No se pudo crear Trade pending: ${err instanceof Error ? err.message : err}`);
        return null;
      });
    }

    order.pendingTradeId = pendingTrade?.id;
    order.notionalUsd = notionalUsd;
    order.skipRiskCheck = true;

    const result = await tradingEngine.execute(order);
    await recordBrokerResult(result.success, result.error).catch(() => {});

    if (!result.success) {
      logger.error(
        `[engine] Error al enviar orden ${order.side} ${order.symbol} en ${order.broker}: ${result.error}`
      );
      if (result.uncertain && pendingTrade) {
        await pendingTrade
          .update({
            raw: {
              ...(result.raw || {}),
              source: 'manual',
              clientOrderId,
              ambiguousNetwork: true,
              error: result.error,
            },
          })
          .catch(() => {});
        response.success = false;
        response.error = `Respuesta incierta del broker (${result.error}). La orden quedó en estado pendiente para reconciliación; no reenvíes manualmente sin verificar.`;
        response.data = result;
        return res.status(504).json(response);
      }
      const failedPatch = {
        brokerAccountId: result.brokerAccountId ?? order.brokerAccountId ?? null,
        ticket: result.ticket != null ? String(result.ticket) : null,
        status: 'failed' as const,
        entryPrice: result.executedPrice || refPrice || 0,
        closedAt: new Date(),
        closeReason: (result.error || 'Rechazada por el broker').slice(0, 80),
        raw: {
          ...(result.raw || {}),
          source: 'manual',
          clientOrderId,
          error: result.error,
        },
      };
      if (pendingTrade) {
        await pendingTrade.update(failedPatch).catch(() => {});
      } else if (userId) {
        await Trade.create({
          userId,
          strategyId: null,
          broker: order.broker,
          symbol: order.symbol,
          side: order.side,
          quantity: order.quantity ?? null,
          lot: order.lot ?? null,
          openedAt: new Date(),
          ...failedPatch,
        }).catch(() => {});
      }
      response.success = false;
      response.error = result.error;
      response.data = result;
      return res.status(400).json(response);
    }

    const openPatch = {
      brokerAccountId: result.brokerAccountId ?? order.brokerAccountId ?? null,
      ticket: result.ticket != null ? String(result.ticket) : null,
      status: 'open' as const,
      entryPrice: result.executedPrice || refPrice || 0,
      raw: {
        ...(result.raw || {}),
        source: 'manual',
        clientOrderId,
        comment: comment || null,
        sl: order.sl ?? null,
        tp: order.tp ?? null,
      },
    };
    if (pendingTrade) {
      await pendingTrade.update(openPatch).catch((err: unknown) => {
        logger.error(`[engine] CRÍTICO: orden ejecutada en broker (ticket=${result.ticket}) pero falló update Trade #${pendingTrade!.id}: ${err instanceof Error ? err.message : err}`);
      });
    } else if (userId) {
      await Trade.create({
        userId,
        strategyId: null,
        broker: order.broker,
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity ?? null,
        lot: order.lot ?? null,
        openedAt: new Date(),
        ...openPatch,
      }).catch((err: unknown) => {
        logger.error(`[engine] CRÍTICO: orden ejecutada en broker (ticket=${result.ticket}) pero no se persistió: ${err instanceof Error ? err.message : err}`);
      });
    }

    logger.info(
      `[engine] Orden enviada ${order.side} ${order.symbol} en ${order.broker} ticket=${result.ticket ?? '-'}`
    );
    response.data = result;
    res.status(201).json(response);
  } catch (err: any) {
    logger.error(`[engine] Error al enviar orden: ${err.message || err}`);
    response.success = false;
    response.error = err.message;
    res.status(500).json(response);
  }
};

export const getTrades = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = getUserId(req);
    if (!userId) {
      response.success = false;
      response.error = 'Usuario no autenticado';
      return res.status(401).json(response);
    }

    const limitRaw = Number(req.query.limit || 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
    const statusParam = typeof req.query.status === 'string' ? req.query.status.toLowerCase() : 'all';

    const where: Record<string, unknown> = { userId };
    if (statusParam === 'open' || statusParam === 'closed' || statusParam === 'failed') {
      where.status = statusParam;
    }

    const rows = await Trade.findAll({
      where,
      order: [['openedAt', 'DESC'], ['id', 'DESC']],
      limit,
    });

    response.data = rows.map((t) => {
      const raw = (t.raw || {}) as Record<string, any>;
      const source: 'bot' | 'tradingview' | 'manual' =
        raw.source === 'tradingview'
          ? 'tradingview'
          : t.strategyId != null || raw.source === 'strategy' || raw.source === 'lucy'
            ? 'bot'
            : 'manual';

      return {
        id: t.id,
        strategyId: t.strategyId,
        brokerAccountId: t.brokerAccountId,
        broker: t.broker,
        symbol: t.symbol,
        side: t.side,
        quantity: t.quantity != null ? Number(t.quantity) : null,
        lot: t.lot != null ? Number(t.lot) : null,
        ticket: t.ticket,
        status: t.status,
        entryPrice: Number(t.entryPrice || 0),
        exitPrice: t.exitPrice != null ? Number(t.exitPrice) : null,
        pnlPct: t.pnlPct != null ? Number(t.pnlPct) : null,
        sl: raw.sl != null && !isNaN(Number(raw.sl)) ? Number(raw.sl) : null,
        tp: raw.tp != null && !isNaN(Number(raw.tp)) ? Number(raw.tp) : null,
        openedAt: t.openedAt,
        closedAt: t.closedAt,
        closeReason: t.closeReason,
        source,
        comment: typeof raw.comment === 'string' ? raw.comment : null,
        error: typeof raw.error === 'string' ? raw.error : null,
      };
    });

    res.json(response);
  } catch (err: any) {
    logger.error(`[engine] Error al listar órdenes/trades: ${err.message || err}`);
    response.success = false;
    response.error = err.message || 'Error al listar órdenes';
    res.status(500).json(response);
  }
};

export const getPositions = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const broker = req.query.broker as BrokerId | undefined;
    const brokerAccountId = req.query.brokerAccountId
      ? Number(req.query.brokerAccountId)
      : undefined;
    const userId = getUserId(req);

    const positions = broker
      ? await tradingEngine.getPositions(broker, userId, brokerAccountId)
      : await tradingEngine.getAllPositions(userId);

    response.data = positions;
    res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err.message;
    res.status(500).json(response);
  }
};

export const closePosition = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const { broker, ticket } = req.params;
    const brokerAccountId = req.query.brokerAccountId
      ? Number(req.query.brokerAccountId)
      : undefined;
    const userId = getUserId(req);

    const result = await tradingEngine.closePosition(
      broker as BrokerId,
      ticket as string,
      userId,
      brokerAccountId
    );

    if (!result.success) {
      logger.error(`[engine] Error al cerrar posición ${broker} ticket=${ticket}: ${result.error}`);
      response.success = false;
      response.error = result.error;
      return res.status(400).json(response);
    }

    logger.info(`[engine] Posición cerrada ${broker} ticket=${ticket}`);
    response.data = result;
    res.json(response);
  } catch (err: any) {
    logger.error(`[engine] Error al cerrar posición: ${err.message || err}`);
    response.success = false;
    response.error = err.message;
    res.status(500).json(response);
  }
};

export const closeAllPositions = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = getUserId(req);
    if (!userId) {
      response.success = false;
      response.error = 'Usuario no autenticado';
      return res.status(401).json(response);
    }
    const broker = (req.body?.broker || req.query?.broker) as BrokerId | undefined;
    const brokerAccountId = (req.body?.brokerAccountId || req.query?.brokerAccountId)
      ? Number(req.body?.brokerAccountId || req.query?.brokerAccountId)
      : undefined;

    const result = await tradingEngine.closeAllPositions(userId, broker, brokerAccountId);

    logger.info(
      `[engine] Cierre masivo ejecutado para userId=${userId}: total=${result.total}, cerradas=${result.closed}, fallidas=${result.failed}`
    );
    response.data = result;
    res.json(response);
  } catch (err: any) {
    logger.error(`[engine] Error en cierre masivo de posiciones: ${err.message || err}`);
    response.success = false;
    response.error = err.message;
    res.status(500).json(response);
  }
};

export const modifyPosition = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = getUserId(req);
    if (!userId) {
      response.success = false;
      response.error = 'Usuario no autenticado';
      return res.status(401).json(response);
    }
    const { broker, ticket } = req.params;
    const { sl, tp } = req.body || {};
    const brokerAccountId = req.query.brokerAccountId || req.body?.brokerAccountId
      ? Number(req.query.brokerAccountId || req.body?.brokerAccountId)
      : undefined;

    const result = await tradingEngine.modifyPosition({
      brokerId: broker as BrokerId,
      ticket: String(ticket),
      userId,
      brokerAccountId,
      sl: sl !== undefined ? (sl === null ? null : Number(sl)) : undefined,
      tp: tp !== undefined ? (tp === null ? null : Number(tp)) : undefined,
    });

    if (!result.success) {
      response.success = false;
      response.error = result.error;
      return res.status(400).json(response);
    }

    logger.info(
      `[engine] Posición modificada ${broker} ticket=${ticket} sl=${sl ?? '-'} tp=${tp ?? '-'}`
    );
    response.data = result.data;
    res.json(response);
  } catch (err: any) {
    logger.error(`[engine] Error al modificar posición: ${err.message || err}`);
    response.success = false;
    response.error = err.message;
    res.status(500).json(response);
  }
};

export const getPrice = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const broker = req.query.broker as BrokerId;
    const symbol = req.query.symbol as string;
    const brokerAccountId = req.query.brokerAccountId
      ? Number(req.query.brokerAccountId)
      : undefined;
    const userId = getUserId(req);

    if (!broker || !symbol) {
      response.success = false;
      response.error = 'Parámetros requeridos: broker, symbol';
      return res.status(400).json(response);
    }

    const price = await tradingEngine.getPrice(broker, symbol, userId, brokerAccountId);
    response.data = { broker, symbol, price, brokerAccountId: brokerAccountId || null };
    res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err.message;
    res.status(500).json(response);
  }
};

export const handleKillSwitch = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const user = (req as Request & { user?: { id: number; role?: string } }).user;
    const { action, reason, closeAllPositions, targetUserId } = req.body;

    const isAdmin = user?.role === 'admin' || user?.role === 'superadmin';
    const effectiveUserId = isAdmin && targetUserId != null ? Number(targetUserId) : !isAdmin ? user?.id : undefined;

    const { activateKillSwitch, deactivateKillSwitch } = await import('../services/killSwitch.service');

    if (action === 'activate') {
      const result = await activateKillSwitch({
        userId: effectiveUserId,
        reason: reason || (isAdmin ? 'Kill Switch activado por administrador' : 'Kill Switch activado por usuario'),
        closeAllPositions: Boolean(closeAllPositions),
        activatedBy: user?.id,
      });
      response.data = result;
      response.message = 'Kill Switch activado con éxito';
      return res.json(response);
    } else if (action === 'deactivate') {
      const result = await deactivateKillSwitch(effectiveUserId, user?.id);
      response.data = result;
      response.message = 'Kill Switch desactivado con éxito';
      return res.json(response);
    }

    response.success = false;
    response.error = '"action" debe ser "activate" o "deactivate"';
    return res.status(400).json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err.message || 'Error en Kill Switch';
    res.status(500).json(response);
  }
};

export const getPaperSummary = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    if (!isPaperTradingForced()) {
      response.success = false;
      response.error = 'El modo DEMO/Paper fue deshabilitado. Orion opera exclusivamente en modo REAL.';
      return res.status(403).json(response);
    }
    const userId = getUserId(req);
    if (!userId) {
      response.success = false;
      response.error = 'Usuario no autenticado';
      return res.status(401).json(response);
    }
    const brokerAccountId = req.query.brokerAccountId ? Number(req.query.brokerAccountId) : undefined;
    const { paperTradingService } = await import('../services/paperTrading.service');
    response.data = await paperTradingService.getPaperSummary(userId, brokerAccountId);
    res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err.message || 'Error al obtener resumen de paper trading';
    res.status(500).json(response);
  }
};

export const resetPaperAccount = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    if (!isPaperTradingForced()) {
      response.success = false;
      response.error = 'El modo DEMO/Paper fue deshabilitado. Orion opera exclusivamente en modo REAL.';
      return res.status(403).json(response);
    }
    const userId = getUserId(req);
    if (!userId) {
      response.success = false;
      response.error = 'Usuario no autenticado';
      return res.status(401).json(response);
    }
    const { brokerAccountId, newBalance } = req.body || {};
    const { paperTradingService } = await import('../services/paperTrading.service');
    response.data = await paperTradingService.resetPaperTrading(
      userId,
      brokerAccountId ? Number(brokerAccountId) : undefined,
      newBalance ? Number(newBalance) : undefined
    );
    response.message = 'Cuenta Paper Trading reiniciada con éxito';
    res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err.message || 'Error al reiniciar cuenta paper';
    res.status(500).json(response);
  }
};
