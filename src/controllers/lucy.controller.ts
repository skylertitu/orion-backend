import { Request, Response } from 'express';
import { lucyService } from '../integrations/lucy/lucy.service';
import { LUCY_INTEGRATION } from '../integrations/lucy/lucy.pending';
import {
  getLucyDirectives,
  resetLucyDirectives,
  saveLucyDirectives,
} from '../services/lucyDirectives.service';
import { ApiResponse } from '../types';
import { routeParam } from '../utils/params';
import { logger } from '../utils/logger';

function pendingPayload() {
  return {
    pending: true,
    enabled: false,
    reason: LUCY_INTEGRATION.reason,
  };
}

export const analyze = async (_req: Request, res: Response) => {
  const response: ApiResponse = { success: false };
  if (LUCY_INTEGRATION.pending) {
    response.error = LUCY_INTEGRATION.reason;
    response.data = pendingPayload();
    return res.status(501).json(response);
  }
  try {
    const result = await lucyService.analyzeChart(_req.body);
    response.success = true;
    response.data = result;
    res.json(response);
  } catch (err: any) {
    logger.error(`[lucy] Error al analizar el gráfico: ${err.message || err}`);
    response.error = 'Error al analizar el gráfico';
    res.status(502).json(response);
  }
};

export const getSignals = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: false };
  if (LUCY_INTEGRATION.pending) {
    response.error = LUCY_INTEGRATION.reason;
    response.data = pendingPayload();
    return res.status(501).json(response);
  }
  try {
    const symbol = routeParam(req.params.symbol);
    const signals = await lucyService.getSignals(symbol);
    response.success = true;
    response.data = signals;
    res.json(response);
  } catch (err: any) {
    logger.error(`[lucy] Error al obtener señales: ${err.message || err}`);
    response.error = 'Error al obtener señales';
    res.status(502).json(response);
  }
};

export const getDirectives = async (_req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    response.data = await getLucyDirectives();
    return res.json(response);
  } catch (err: any) {
    logger.error(`[lucy] Error leyendo directrices: ${err?.message || err}`);
    response.success = false;
    response.error = 'No se pudieron cargar las directrices de Lucy';
    return res.status(500).json(response);
  }
};

export const updateDirectives = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = (req as any).user?.id ?? null;
    const saved = await saveLucyDirectives(req.body || {}, userId);
    response.data = saved;
    response.message = 'Directrices y métricas de Lucy actualizadas';
    return res.json(response);
  } catch (err: any) {
    logger.error(`[lucy] Error actualizando directrices: ${err?.message || err}`);
    response.success = false;
    response.error = err?.message || 'No se pudieron guardar las directrices de Lucy';
    return res.status(400).json(response);
  }
};

export const resetDirectives = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = (req as any).user?.id ?? null;
    const saved = await resetLucyDirectives(userId);
    response.data = saved;
    response.message = 'Directrices de Lucy restauradas a valores predeterminados';
    return res.json(response);
  } catch (err: any) {
    logger.error(`[lucy] Error restaurando directrices: ${err?.message || err}`);
    response.success = false;
    response.error = err?.message || 'No se pudieron restaurar las directrices de Lucy';
    return res.status(500).json(response);
  }
};

export const health = async (_req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  if (LUCY_INTEGRATION.pending) {
    response.data = {
      alive: false,
      pending: true,
      enabled: false,
      mode: LUCY_INTEGRATION.mode,
      autoTrade: LUCY_INTEGRATION.autoTrade,
      reason: LUCY_INTEGRATION.reason,
    };
    return res.json(response);
  }
  try {
    const alive = await lucyService.healthCheck();
    response.data = {
      alive,
      pending: false,
      enabled: LUCY_INTEGRATION.enabled,
      mode: LUCY_INTEGRATION.mode,
      autoTrade: LUCY_INTEGRATION.autoTrade,
      reason: LUCY_INTEGRATION.reason,
    };
    res.json(response);
  } catch {
    response.success = false;
    response.error = 'Error al verificar servicio Lucy';
    res.status(502).json(response);
  }
};
