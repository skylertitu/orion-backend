import { Request, Response } from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import User from '../models/User';
import BrokerAccount from '../models/BrokerAccount';
import Signal from '../models/Signal';
import Trade from '../models/Trade';
import IntegrationSecret from '../models/IntegrationSecret';
import { tradingEngine } from '../engine/TradingEngine';
import { logger } from '../utils/logger';
import { ApiResponse } from '../types';
import { BrokerId, UnifiedOrder } from '../engine/engine.types';
import { hasCapability } from '../config/plans';
import { isModuleEnabled } from '../services/systemControl.service';
import { assertCanOpen, isPausedByRiskSync, recordBrokerResult } from '../services/risk.service';
import { decryptSecret, encryptSecret } from '../utils/crypto';

function getWebhookSigningKey(): string {
  const key = (process.env.ENCRYPTION_KEY || process.env.JWT_SECRET || '').trim();
  if (!key) {
    throw new Error('ENCRYPTION_KEY o JWT_SECRET requerido para firmar tokens de webhook');
  }
  return key;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function getDeterministicToken(userId: number): string {
  return (
    `otv_u${userId}_` +
    createHmac('sha256', getWebhookSigningKey())
      .update(`tradingview_user_${userId}`)
      .digest('hex')
      .slice(0, 24)
  );
}

function getLegacyDeterministicToken(userId: number): string {
  return (
    'otv_' +
    createHmac('sha256', getWebhookSigningKey())
      .update(`tradingview_user_${userId}`)
      .digest('hex')
      .slice(0, 24)
  );
}

function decodeStoredToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (raw.startsWith('otv_')) return raw; // legado sin cifrar
  try {
    return decryptSecret(raw);
  } catch {
    return null;
  }
}

function parseUserIdFromToken(token: string): number | null {
  const m = /^otv_u(\d+)_[a-f0-9]+$/i.exec(token.trim());
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Obtener o regenerar el token y URL de TradingView para el usuario autenticado
 */
export const getTradingViewConfig = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'No autorizado' });
    }

    const secretRecord = await IntegrationSecret.findOne({ where: { id: `tv_token_user_${userId}` } });
    let token = decodeStoredToken(secretRecord?.secretEnc);

    if (!token) {
      token = getDeterministicToken(userId);
      await IntegrationSecret.upsert({
        id: `tv_token_user_${userId}`,
        secretEnc: encryptSecret(token),
        updatedBy: userId,
      });
    } else if (secretRecord?.secretEnc?.startsWith('otv_')) {
      // Migrar automáticamente tokens legados en texto plano a AES-256-GCM
      await IntegrationSecret.upsert({
        id: `tv_token_user_${userId}`,
        secretEnc: encryptSecret(token),
        updatedBy: userId,
      });
    }

    const host = req.get('host') || 'localhost:3008';
    const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
    const webhookUrl = `${protocol}://${host}/api/webhook/tradingview`;

    response.data = {
      token,
      webhookUrl,
      examples: {
        binance: {
          secret: token,
          broker: 'binance',
          symbol: 'BTCUSDT',
          action: 'buy',
          quantity: 0.001,
        },
        mt5: {
          secret: token,
          broker: 'mt5',
          symbol: 'EURUSD',
          action: 'buy',
          lot: 0.01,
          sl: 1.0800,
          tp: 1.1000,
        },
      },
    };

    res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err.message || 'Error al obtener configuración de TradingView';
    res.status(500).json(response);
  }
};

/**
 * Regenerar un token fresco para TradingView
 */
export const regenerateTradingViewToken = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'No autorizado' });
    }

    const newToken = `otv_u${userId}_${randomBytes(16).toString('hex')}`;
    await IntegrationSecret.upsert({
      id: `tv_token_user_${userId}`,
      secretEnc: encryptSecret(newToken),
      updatedBy: userId,
    });

    const host = req.get('host') || 'localhost:3008';
    const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
    const webhookUrl = `${protocol}://${host}/api/webhook/tradingview`;

    response.data = {
      token: newToken,
      webhookUrl,
    };
    response.message = 'Token de TradingView regenerado exitosamente';
    res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err.message || 'Error al regenerar token';
    res.status(500).json(response);
  }
};

async function resolveWebhookUserId(secret: string): Promise<number | null> {
  // 1. Camino rápido O(1): tokens nuevos con prefijo otv_u<userId>_<hex>
  const parsedUserId = parseUserIdFromToken(secret);
  if (parsedUserId) {
    const rec = await IntegrationSecret.findByPk(`tv_token_user_${parsedUserId}`);
    const stored = decodeStoredToken(rec?.secretEnc);
    if (stored && safeEqual(stored, secret)) {
      return parsedUserId;
    }
    if (!stored && safeEqual(getDeterministicToken(parsedUserId), secret)) {
      return parsedUserId;
    }
    return null;
  }

  // 2. Retrocompatibilidad con tokens legados (sin prefijo _u<id>_)
  const allTvSecrets = await IntegrationSecret.findAll();
  for (const rec of allTvSecrets) {
    if (!rec.id.startsWith('tv_token_user_')) continue;
    const stored = decodeStoredToken(rec.secretEnc);
    if (stored && safeEqual(stored, secret) && rec.updatedBy) {
      return rec.updatedBy;
    }
  }

  const users = await User.findAll({ attributes: ['id'] });
  for (const u of users) {
    if (safeEqual(getLegacyDeterministicToken(u.id), secret)) {
      return u.id;
    }
  }

  return null;
}

/**
 * Receptor de Webhooks de TradingView
 * Acepta JSON estructurado enviado desde alertas de TradingView
 */
export const handleTradingViewWebhook = async (req: Request, res: Response) => {
  try {
    let payload = req.body;

    // Si TradingView envió como string plano o text/plain
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        return res.status(400).json({ success: false, error: 'El cuerpo debe ser JSON válido' });
      }
    }

    const secret = payload.secret || req.query.secret || req.headers['x-tradingview-secret'];
    if (!secret || typeof secret !== 'string') {
      return res.status(401).json({ success: false, error: 'Token de webhook no proporcionado (campo "secret")' });
    }

    const userId = await resolveWebhookUserId(secret.trim());
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Token de TradingView inválido o no reconocido' });
    }

    const user = await User.findByPk(userId);
    if (!user || user.blocked) {
      return res.status(403).json({ success: false, error: 'Usuario bloqueado o no encontrado' });
    }

    // Validar suscripción/plan activo para trading automático 24/7 vía webhook
    const hasAutoAccess =
      hasCapability(user.role, user.plan, 'strategies_auto') ||
      hasCapability(user.role, user.plan, 'manual_orders');
    if (!hasAutoAccess) {
      logger.warn(`[webhook] Alerta rechazada para user=${user.id}: plan sin permiso de trading automático (${user.plan || 'free'})`);
      return res.status(403).json({
        success: false,
        error: 'Tu plan actual no incluye ejecución automática 24/7 o la suscripción fue cancelada.',
      });
    }

    if (isPausedByRiskSync()) {
      return res.status(503).json({
        success: false,
        error: 'Ejecución pausada temporalmente por el motor de riesgo.',
      });
    }

    if (!(await isModuleEnabled('trading'))) {
      return res.status(503).json({
        success: false,
        error: 'El módulo de trading está desactivado temporalmente por administración.',
      });
    }

    // Normalizar campos del payload
    const rawAction = String(payload.action || payload.type || payload.side || '').toLowerCase();
    let side: 'buy' | 'sell';
    if (rawAction.includes('buy') || rawAction.includes('long') || rawAction.includes('compra')) {
      side = 'buy';
    } else if (rawAction.includes('sell') || rawAction.includes('short') || rawAction.includes('venta')) {
      side = 'sell';
    } else {
      return res.status(400).json({ success: false, error: 'Acción no válida. Usa "buy" o "sell".' });
    }

    // Normalizar símbolo (limpiar posibles prefijos como BINANCE: o FX:)
    let rawSymbol = String(payload.symbol || payload.ticker || '').toUpperCase();
    if (rawSymbol.includes(':')) {
      rawSymbol = rawSymbol.split(':')[1];
    }
    rawSymbol = rawSymbol.replace(/[^A-Z0-9]/g, '');
    if (!rawSymbol) {
      return res.status(400).json({ success: false, error: 'Símbolo no especificado' });
    }

    // Determinar broker
    let broker = String(payload.broker || '').toLowerCase();
    if (!broker || (broker !== 'binance' && broker !== 'bybit' && broker !== 'mt5')) {
      const isForexOrMetal = ['EURUSD', 'GBPUSD', 'USDJPY', 'XAUUSD', 'US30', 'NAS100', 'SPX500', 'BTCUSD'].includes(rawSymbol);
      broker = isForexOrMetal ? 'mt5' : 'binance';
    }

    // Cantidad o lotes
    const qty = parseFloat(String(payload.quantity ?? payload.qty ?? payload.amount ?? 0));
    const lot = parseFloat(String(payload.lot ?? payload.lots ?? 0));
    const finalLot = lot > 0 ? lot : broker === 'mt5' && qty > 0 ? qty : 0.01;
    const finalQty = qty > 0 ? qty : 0.001;

    // Buscar cuenta broker conectada del usuario
    const userAccounts = await BrokerAccount.findAll({
      where: { userId: user.id, brokerId: broker },
      order: [['isPrimary', 'DESC'], ['createdAt', 'ASC']],
    });
    const activeAccount = userAccounts.find((a) => a.status === 'connected');

    // Validar motor de riesgo (pérdida diaria, tope por orden, posiciones máximas)
    const refPrice = await tradingEngine
      .getPrice(broker as BrokerId, rawSymbol, user.id, activeAccount?.id)
      .catch(() => 0);
    const notionalUsd = refPrice > 0 ? (broker === 'mt5' ? finalLot * refPrice : finalQty * refPrice) : 0;
    const riskCheck = await assertCanOpen({
      notionalUsd,
      symbol: rawSymbol,
      userId: user.id,
      brokerAccountId: activeAccount?.id,
    });
    if (!riskCheck.ok) {
      logger.warn(`[webhook][Risk] Alerta bloqueada para user=${user.id}: ${riskCheck.reason}`);
      return res.status(403).json({
        success: false,
        error: `Bloqueado por riesgo: ${riskCheck.reason}`,
      });
    }

    const comment = payload.comment || 'TradingView Webhook';
    const clientOrderId =
      typeof payload.clientOrderId === 'string' && payload.clientOrderId.trim()
        ? payload.clientOrderId.trim()
        : `orion_tv_u${user.id}_${Date.now()}`;

    // Write-Ahead: crear registro pending antes de enviar al broker
    const pendingTrade = await Trade.create({
      userId: user.id,
      strategyId: null,
      brokerAccountId: activeAccount?.id ?? null,
      broker,
      symbol: rawSymbol,
      side,
      quantity: broker === 'mt5' ? null : finalQty,
      lot: broker === 'mt5' ? finalLot : null,
      ticket: null,
      status: 'pending',
      entryPrice: refPrice || 0,
      openedAt: new Date(),
      raw: {
        source: 'tradingview',
        clientOrderId,
        comment,
        sl: payload.sl ? Number(payload.sl) : null,
        tp: payload.tp ? Number(payload.tp) : null,
      },
    }).catch((err) => {
      logger.warn(`[webhook] No se pudo crear Trade pending: ${err.message}`);
      return null;
    });

    const orderPayload: UnifiedOrder = {
      broker: broker as BrokerId,
      symbol: rawSymbol,
      side,
      comment,
      userId: user.id,
      brokerAccountId: activeAccount ? activeAccount.id : undefined,
      clientOrderId,
      pendingTradeId: pendingTrade?.id,
      notionalUsd,
      skipRiskCheck: true,
      sl: payload.sl ? Number(payload.sl) : undefined,
      tp: payload.tp ? Number(payload.tp) : undefined,
      ...(broker === 'mt5' ? { lot: finalLot } : { quantity: finalQty }),
    };

    const orderResult = await tradingEngine.execute(orderPayload);
    await recordBrokerResult(orderResult.success, orderResult.error).catch(() => {});

    // Si la respuesta de red fue incierta, conservar estado 'pending' para reconciliación
    if (!orderResult.success && orderResult.uncertain && pendingTrade) {
      await pendingTrade
        .update({
          raw: {
            ...(orderResult.raw || {}),
            source: 'tradingview',
            clientOrderId,
            comment,
            ambiguousNetwork: true,
            error: orderResult.error || null,
          },
        })
        .catch(() => {});
      return res.status(504).json({
        success: false,
        error: 'Respuesta incierta del broker. La orden quedó en estado pendiente para reconciliación.',
        data: orderResult,
      });
    }

    // Actualizar Trade Write-Ahead con respuesta real del broker
    const tradeUpdate = {
      brokerAccountId: orderResult.brokerAccountId ?? activeAccount?.id ?? null,
      ticket: orderResult.ticket != null ? String(orderResult.ticket) : null,
      status: (orderResult.success ? 'open' : 'failed') as 'open' | 'failed',
      entryPrice: orderResult.executedPrice || refPrice || 0,
      closedAt: orderResult.success ? null : new Date(),
      closeReason: orderResult.success ? null : (orderResult.error || 'rejected').slice(0, 80),
      raw: {
        ...(orderResult.raw || {}),
        source: 'tradingview',
        clientOrderId,
        comment,
        sl: payload.sl ? Number(payload.sl) : null,
        tp: payload.tp ? Number(payload.tp) : null,
        error: orderResult.error || null,
      },
    };
    if (pendingTrade) {
      await pendingTrade.update(tradeUpdate).catch((err) => {
        logger.warn(`[webhook] No se pudo actualizar Trade #${pendingTrade.id}: ${err.message}`);
      });
    } else {
      await Trade.create({
        userId: user.id,
        strategyId: null,
        broker,
        symbol: rawSymbol,
        side,
        quantity: broker === 'mt5' ? null : finalQty,
        lot: broker === 'mt5' ? finalLot : null,
        openedAt: new Date(),
        ...tradeUpdate,
      }).catch((err) => {
        logger.warn(`[webhook] No se pudo persistir Trade: ${err.message}`);
      });
    }

    // Registrar señal en base de datos (strategyId: null para señales externas)
    await Signal.create({
      strategyId: null,
      userId: user.id,
      symbol: rawSymbol,
      action: side,
      confidence: 1.0,
      reason: `TradingView Alert: ${comment}`,
      indicators: { source: 'tradingview', symbol: rawSymbol, broker },
      price: orderResult.executedPrice || refPrice || 0,
      executed: orderResult.success,
      source: 'external',
      brokerAccountId: activeAccount ? activeAccount.id : null,
    }).catch((err) => {
      logger.warn(`[webhook] No se pudo guardar Signal: ${err.message}`);
    });

    logger.info(`[webhook] TradingView alert procesada: ${side.toUpperCase()} ${rawSymbol} en ${broker} (user ${user.id})`);

    return res.status(orderResult.success ? 200 : 400).json({
      success: orderResult.success,
      message: orderResult.success ? 'Orden ejecutada desde TradingView' : 'Alerta recibida con observaciones',
      error: orderResult.success ? undefined : orderResult.error,
      data: orderResult,
    });
  } catch (err: any) {
    logger.error(`[webhook] Error procesando alerta de TradingView: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message || 'Error interno al procesar webhook' });
  }
};
