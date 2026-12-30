import { getOrionStage } from '../config/environmentGuard';
import { isPaperTradingForced } from '../engine/executionMode';
import type { IntegrationEvent } from '../integrations/core/integration.types';
import { logger } from '../utils/logger';

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  author?: { name: string };
  title: string;
  description?: string;
  color: number;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordWebhookPayload {
  username: string;
  content?: string;
  embeds: DiscordEmbed[];
  // Metadatos estructurados preservados para receptores genéricos (n8n/Slack/custom)
  service: 'orion-backend';
  stage: string;
  category: 'system' | 'trading';
  code?: string;
  eventType?: string;
}

const COLORS = {
  teal: 0x14b8a6,
  green: 0x10b981,
  red: 0xef4444,
  coral: 0xf43f5e,
  amber: 0xf59e0b,
  slate: 0x64748b,
};

function modeLabel(): string {
  const stage = getOrionStage();
  if (isPaperTradingForced() || stage === 'staging') {
    return 'PRUEBA (Sin dinero real)';
  }
  return 'OPERACIÓN REAL';
}

function footerLabel(code?: string): string {
  const stage = getOrionStage().toUpperCase();
  const base = `Orion ${stage} · ${modeLabel()}`;
  return code ? `${base} · Ref: ${code}` : base;
}

function formatNumber(val: unknown, decimals = 4): string {
  const num = Number(val);
  if (!Number.isFinite(num)) return '—';
  if (Math.abs(num) >= 100) return num.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return num.toFixed(decimals).replace(/\.?0+$/, '');
}

function brokerLabel(broker?: string): string {
  const b = String(broker || '').toLowerCase();
  if (b === 'binance') return 'Binance';
  if (b === 'bybit') return 'Bybit';
  if (b === 'mt5') return 'MetaTrader 5';
  return broker ? broker.toUpperCase() : 'No especificado';
}

function closeReasonLabel(reason?: string): string {
  const r = String(reason || '').toLowerCase();
  if (r === 'take_profit') return 'Take Profit alcanzado';
  if (r === 'stop_loss') return 'Stop Loss ejecutado';
  if (r === 'signal' || r === 'opposite_signal') return 'Señal contraria';
  if (r === 'paused') return 'Estrategia pausada';
  if (r === 'manual') return 'Cierre manual';
  if (r === 'external_close') return 'Cierre externo en broker';
  return reason || 'Cierre de posición';
}

interface HumanOpsMeta {
  area: string;
  title: string;
  summary: string;
  action: string;
  color: number;
}

function translateOpsAlert(alert: {
  severity: 'info' | 'warning' | 'critical';
  code: string;
  title: string;
  message: string;
}): HumanOpsMeta {
  switch (alert.code) {
    case 'API_DOWN':
      return {
        area: 'SERVIDOR API',
        title: 'Servidor API sin respuesta',
        summary: 'El servidor de Orion dejó de responder momentáneamente.',
        action: 'Vigilancia automática activa; no requiere acción manual salvo que persista.',
        color: COLORS.red,
      };
    case 'API_RECOVERED':
      return {
        area: 'SERVIDOR API',
        title: 'Servidor API en línea nuevamente',
        summary: 'El servidor volvió a responder con normalidad.',
        action: 'Ninguna acción necesaria.',
        color: COLORS.green,
      };
    case 'WORKER_LOCK_LOST':
      return {
        area: 'BASE DE DATOS · MOTOR 24/7',
        title: 'Base de datos desconectada — Bot pausado por seguridad',
        summary: 'Se perdió la conexión con PostgreSQL y Orion pausó las operaciones automáticamente para evitar órdenes duplicadas.',
        action: 'Reconectando automáticamente...',
        color: COLORS.red,
      };
    case 'WORKER_LOCK_REACQUIRED':
      return {
        area: 'BASE DE DATOS · MOTOR 24/7',
        title: 'Motor 24/7 reconectado y sincronizado',
        summary: 'Se recuperó PostgreSQL y Orion verificó las posiciones antes de continuar.',
        action: 'Operación normal restaurada.',
        color: COLORS.green,
      };
    case 'WORKER_STALLED':
    case 'WORKER_CONSECUTIVE_ERRORS':
      return {
        area: 'MOTOR 24/7',
        title: 'Aviso en el motor automático 24/7',
        summary: alert.message,
        action: 'Revisar estado del contenedor orion-worker si el aviso se repite.',
        color: COLORS.red,
      };
    case 'BACKUP_REMOTE_FAILED':
    case 'BACKUP_FAILED':
      return {
        area: 'RESPALDOS (BACKUP)',
        title: 'Fallo en el respaldo automático',
        summary: 'No se pudo completar o subir la copia cifrada de seguridad al bucket remoto.',
        action: 'Revisar conexión y permisos del bucket S3/Oracle.',
        color: COLORS.red,
      };
    case 'RECONCILED_PENDING_TRADES':
      return {
        area: 'RECONCILIACIÓN DE ÓRDENES',
        title: 'Órdenes pendientes sincronizadas con el broker',
        summary: alert.message,
        action: 'Estado actualizado automáticamente en base de datos.',
        color: COLORS.amber,
      };
    default: {
      const color =
        alert.severity === 'critical'
          ? COLORS.red
          : alert.severity === 'warning'
            ? COLORS.amber
            : COLORS.teal;
      return {
        area: 'SISTEMA',
        title: alert.title,
        summary: alert.message,
        action: alert.severity === 'critical' ? 'Requiere revisión.' : 'Solo informativo (sin operaciones abiertas).',
        color,
      };
    }
  }
}

export function buildOpsAlertWebhookPayload(alert: {
  id: string;
  at: string;
  severity: 'info' | 'warning' | 'critical';
  code: string;
  title: string;
  message: string;
  meta?: Record<string, unknown>;
}): DiscordWebhookPayload {
  const stage = getOrionStage();
  const h = translateOpsAlert(alert);
  const sevLabel =
    alert.severity === 'critical'
      ? 'CRÍTICO'
      : alert.severity === 'warning'
        ? 'AVISO'
        : 'INFORMATIVO';

  const embed: DiscordEmbed = {
    author: { name: `ORION · SISTEMA · ${h.area}` },
    title: h.title,
    description: h.summary,
    color: h.color,
    fields: [
      { name: 'Tipo de mensaje', value: 'Sistema / Infraestructura (no es orden de trading)', inline: false },
      { name: 'Nivel', value: sevLabel, inline: true },
      { name: 'Modo actual', value: modeLabel(), inline: true },
      { name: 'Acción recomendada', value: h.action, inline: false },
    ],
    footer: { text: footerLabel(alert.code) },
    timestamp: alert.at,
  };

  if (alert.message && alert.message !== h.summary) {
    embed.fields!.push({
      name: 'Detalle',
      value: alert.message.slice(0, 300),
      inline: false,
    });
  }

  return {
    username: 'Orion Alertas',
    embeds: [embed],
    service: 'orion-backend',
    stage,
    category: 'system',
    code: alert.code,
  };
}

export function buildTradingEventWebhookPayload(event: IntegrationEvent): DiscordWebhookPayload {
  const stage = getOrionStage();
  const side = event.side === 'sell' ? 'sell' : 'buy';
  const sideLabel = side === 'buy' ? 'COMPRA (BUY)' : 'VENTA (SELL)';
  const symbol = event.symbol ? event.symbol.toUpperCase() : 'ACTIVO';
  const meta = event.meta || {};
  const strategyName = String(meta.strategyName || event.title || 'Estrategia Orion');
  const tsIso = new Date(event.timestamp || Date.now()).toISOString();

  let embed: DiscordEmbed;

  if (event.type === 'signal.detected') {
    const confidence = meta.confidence != null ? `${Math.round(Number(meta.confidence) * 100)}%` : '—';
    const sourceLabel = meta.source === 'lucy' ? 'Lucy IA' : 'Estrategia automática';
    const executedNote = meta.autoExecute
      ? 'Se evaluará ejecución automática según reglas de riesgo'
      : 'Oportunidad detectada (revisa y decide si operar)';

    embed = {
      author: { name: 'ORION · OPORTUNIDAD DE TRADING' },
      title: `Posible ${sideLabel} en ${symbol}`,
      description: event.message || executedNote,
      color: side === 'buy' ? COLORS.teal : COLORS.amber,
      fields: [
        { name: 'Acción sugerida', value: sideLabel, inline: true },
        { name: 'Par', value: symbol, inline: true },
        { name: 'Precio actual', value: event.price ? `$${formatNumber(event.price)}` : '—', inline: true },
        { name: 'Broker', value: brokerLabel(event.broker), inline: true },
        { name: 'Origen', value: sourceLabel, inline: true },
        { name: 'Confianza', value: confidence, inline: true },
        { name: 'Estrategia', value: strategyName, inline: false },
      ],
      footer: { text: footerLabel('SIGNAL_DETECTED') },
      timestamp: tsIso,
    };
  } else if (event.type === 'trade.opened') {
    const sl = meta.sl != null && Number(meta.sl) > 0 ? `$${formatNumber(meta.sl)}` : 'Sin SL';
    const tp = meta.tp != null && Number(meta.tp) > 0 ? `$${formatNumber(meta.tp)}` : 'Sin TP';
    const ticket = meta.ticket ? `#${meta.ticket}` : 'Pendiente';

    embed = {
      author: { name: 'ORION · OPERACIÓN ABIERTA' },
      title: `${sideLabel} ejecutada en ${symbol}`,
      description: `Se abrió una nueva posición en **${brokerLabel(event.broker)}** desde **${strategyName}**.`,
      color: side === 'buy' ? COLORS.green : COLORS.coral,
      fields: [
        { name: 'Dirección', value: sideLabel, inline: true },
        { name: 'Par', value: symbol, inline: true },
        { name: 'Precio entrada', value: event.price ? `$${formatNumber(event.price)}` : '—', inline: true },
        { name: 'Cantidad', value: event.quantity != null ? formatNumber(event.quantity, 6) : '—', inline: true },
        { name: 'Stop Loss (SL)', value: sl, inline: true },
        { name: 'Take Profit (TP)', value: tp, inline: true },
        { name: 'Ticket', value: ticket, inline: true },
        { name: 'Modo', value: modeLabel(), inline: true },
      ],
      footer: { text: footerLabel('TRADE_OPENED') },
      timestamp: tsIso,
    };
  } else if (event.type === 'trade.closed') {
    const pnl = Number(event.pnlPct ?? 0);
    const isWin = pnl >= 0;
    const pnlText = `${isWin ? '+' : ''}${pnl.toFixed(2)}%`;
    const entry = meta.entryPrice ? `$${formatNumber(meta.entryPrice)}` : '—';
    const exit = event.price ? `$${formatNumber(event.price)}` : '—';
    const hold = meta.holdMin ? `${meta.holdMin} min` : '—';

    embed = {
      author: { name: 'ORION · OPERACIÓN CERRADA' },
      title: `Cierre en ${isWin ? 'GANANCIA' : 'PÉRDIDA'} (${pnlText}) — ${symbol}`,
      description: `Posición cerrada desde **${strategyName}** en **${brokerLabel(event.broker)}**.`,
      color: isWin ? COLORS.green : COLORS.red,
      fields: [
        { name: 'Par', value: symbol, inline: true },
        { name: 'Resultado (PnL)', value: pnlText, inline: true },
        { name: 'Motivo', value: closeReasonLabel(String(meta.reason || '')), inline: true },
        { name: 'Entrada -> Salida', value: `${entry} -> ${exit}`, inline: true },
        { name: 'Duración', value: hold, inline: true },
        { name: 'Modo', value: modeLabel(), inline: true },
      ],
      footer: { text: footerLabel('TRADE_CLOSED') },
      timestamp: tsIso,
    };
  } else {
    embed = {
      author: {
        name:
          event.type === 'risk.alert'
            ? 'ORION · CONTROL DE RIESGO'
            : 'ORION · ORDEN NO EJECUTADA',
      },
      title: event.title || `Orden rechazada en ${symbol}`,
      description: event.message || 'La operación no fue ejecutada.',
      color: event.type === 'risk.alert' ? COLORS.amber : COLORS.red,
      fields: [
        { name: 'Par', value: symbol, inline: true },
        { name: 'Dirección', value: sideLabel, inline: true },
        { name: 'Broker', value: brokerLabel(event.broker), inline: true },
      ],
      footer: { text: footerLabel(event.type.toUpperCase()) },
      timestamp: tsIso,
    };
  }

  return {
    username: 'Orion Trading',
    embeds: [embed],
    service: 'orion-backend',
    stage,
    category: 'trading',
    eventType: event.type,
  };
}

export async function postDiscordWebhook(
  webhookUrl: string,
  payload: DiscordWebhookPayload
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const url = webhookUrl.trim();
  if (!url) {
    return { ok: false, error: 'Falta la URL del Webhook de Discord' };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      const detail = `Discord respondió HTTP ${res.status}`;
      logger.warn(`[DiscordWebhook] ${detail} al enviar ${payload.code || payload.eventType || 'test'}`);
      return { ok: false, status: res.status, error: detail };
    }
    return { ok: true, status: res.status };
  } catch (err: any) {
    const msg = err?.message || String(err);
    logger.warn(`[DiscordWebhook] No se pudo entregar mensaje a webhook: ${msg}`);
    return { ok: false, error: msg };
  }
}

export async function sendDiscordWebhookPayload(
  payload: DiscordWebhookPayload,
  webhookUrlOverride?: string
): Promise<boolean> {
  if (process.env.NODE_ENV === 'test') return false;
  const webhookUrl = (
    webhookUrlOverride ||
    (payload.category === 'trading'
      ? process.env.TRADING_ALERT_WEBHOOK_URL || process.env.OPS_ALERT_WEBHOOK_URL
      : process.env.OPS_ALERT_WEBHOOK_URL) ||
    ''
  ).trim();
  if (!webhookUrl) return false;

  const result = await postDiscordWebhook(webhookUrl, payload);
  return result.ok;
}
