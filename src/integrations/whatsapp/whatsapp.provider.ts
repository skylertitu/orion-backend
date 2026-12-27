import crypto from 'crypto';
import { logger } from '../../utils/logger';
import {
  InboundWebhookContext,
  InboundWebhookResult,
  IntegrationCredentialField,
  IntegrationDeliveryResult,
  IntegrationEvent,
  IntegrationEventType,
  IntegrationProvider,
  IntegrationStatus,
  IntegrationStoredConfig,
} from '../core/integration.types';

const META_GRAPH_VERSION = 'v21.0';

function normalizePhone(raw: string): string {
  return raw.replace(/[^\d]/g, '');
}

export function formatWhatsAppMessage(event: IntegrationEvent): string {
  const lines: string[] = [`*Orion Trading* — ${event.title}`];
  if (event.symbol) {
    lines.push(`Mercado: ${event.symbol}${event.broker ? ` (${event.broker.toUpperCase()})` : ''}`);
  }
  if (event.side) {
    lines.push(`Acción: ${event.side === 'buy' ? 'COMPRA' : 'VENTA'}`);
  }
  if (typeof event.price === 'number' && Number.isFinite(event.price) && event.price > 0) {
    lines.push(`Precio: ${event.price}`);
  }
  if (typeof event.pnlPct === 'number' && Number.isFinite(event.pnlPct)) {
    const sign = event.pnlPct >= 0 ? '+' : '';
    lines.push(`Resultado: ${sign}${event.pnlPct.toFixed(2)}%`);
  }
  if (event.message) {
    lines.push(event.message);
  }
  return lines.join('\n');
}

interface ResolvedWhatsAppCreds {
  mode: 'meta_cloud' | 'webhook' | 'unconfigured';
  phoneNumberId: string;
  accessToken: string;
  recipientPhone: string;
  verifyToken: string;
  appSecret: string;
  webhookUrl: string;
  webhookApiKey: string;
  enabled: boolean;
}

function resolveCreds(config: IntegrationStoredConfig | null): ResolvedWhatsAppCreds {
  const c = config?.credentials || {};
  const phoneNumberId = c.phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || '';
  const accessToken = c.accessToken || process.env.WHATSAPP_ACCESS_TOKEN || '';
  const recipientPhone = normalizePhone(c.recipientPhone || process.env.WHATSAPP_RECIPIENT_PHONE || '');
  const verifyToken = c.verifyToken || process.env.WHATSAPP_VERIFY_TOKEN || '';
  const appSecret = c.appSecret || process.env.WHATSAPP_APP_SECRET || '';
  const webhookUrl = c.webhookUrl || process.env.WHATSAPP_WEBHOOK_URL || '';
  const webhookApiKey = c.webhookApiKey || process.env.WHATSAPP_WEBHOOK_API_KEY || '';

  const requestedMode = (c.mode || process.env.WHATSAPP_MODE || '').toLowerCase();
  let mode: ResolvedWhatsAppCreds['mode'] = 'unconfigured';

  if (requestedMode === 'webhook' && webhookUrl) {
    mode = 'webhook';
  } else if (phoneNumberId && accessToken && recipientPhone) {
    mode = 'meta_cloud';
  } else if (webhookUrl) {
    mode = 'webhook';
  }

  const enabled = config ? config.enabled : process.env.WHATSAPP_ENABLED === 'true';

  return {
    mode,
    phoneNumberId,
    accessToken,
    recipientPhone,
    verifyToken,
    appSecret,
    webhookUrl,
    webhookApiKey,
    enabled,
  };
}

export function verifyMetaSignature(rawBody: string, signatureHeader: string | undefined, appSecret: string): boolean {
  if (!appSecret) return true;
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class WhatsAppIntegrationProvider implements IntegrationProvider {
  readonly id = 'whatsapp';
  readonly name = 'WhatsApp';
  readonly category = 'messaging' as const;
  readonly description =
    'Recibe alertas de operaciones, señales y estado del bot en WhatsApp vía Meta Cloud API oficial o puente externo (Evolution API / n8n).';
  readonly capabilities = {
    outbound: true,
    inboundWebhook: true,
    signals: true,
    alerts: true,
  };
  readonly defaultEvents: IntegrationEventType[] = [
    'trade.opened',
    'trade.closed',
    'trade.failed',
    'risk.alert',
  ];
  readonly credentialFields: IntegrationCredentialField[] = [
    {
      key: 'mode',
      label: 'Modo de conexión',
      type: 'select',
      required: false,
      options: [
        { value: 'meta_cloud', label: 'Meta WhatsApp Cloud API (Oficial)' },
        { value: 'webhook', label: 'Puente Webhook (Evolution API / n8n / Twilio)' },
      ],
    },
    {
      key: 'phoneNumberId',
      label: 'Phone Number ID (Meta)',
      type: 'text',
      placeholder: 'Ej. 109876543210987',
    },
    {
      key: 'accessToken',
      label: 'Access Token (Meta)',
      type: 'secret',
      placeholder: 'Token permanente de Meta Cloud API',
    },
    {
      key: 'recipientPhone',
      label: 'Número destino (con código de país)',
      type: 'text',
      placeholder: 'Ej. 573001234567',
    },
    {
      key: 'webhookUrl',
      label: 'URL puente Webhook (opcional)',
      type: 'url',
      placeholder: 'https://tu-evolution-o-n8n.com/send-whatsapp',
    },
    {
      key: 'webhookApiKey',
      label: 'API Key del puente (opcional)',
      type: 'secret',
      placeholder: 'Header apikey / Bearer del puente',
    },
  ];

  getStatus(config: IntegrationStoredConfig | null): IntegrationStatus {
    const creds = resolveCreds(config);
    const configured = creds.mode !== 'unconfigured';
    const missingFields: string[] = [];

    if (!configured) {
      missingFields.push('phoneNumberId + accessToken + recipientPhone (Meta) o webhookUrl');
    }

    return {
      configured,
      enabled: creds.enabled,
      ready: configured && creds.enabled,
      mode: creds.mode,
      missingFields,
    };
  }

  async send(event: IntegrationEvent, config: IntegrationStoredConfig | null): Promise<IntegrationDeliveryResult> {
    const creds = resolveCreds(config);
    if (creds.mode === 'unconfigured') {
      return {
        success: false,
        providerId: this.id,
        mode: 'unconfigured',
        error: 'WhatsApp no está configurado aún.',
      };
    }

    const bodyText = formatWhatsAppMessage(event);

    if (creds.mode === 'webhook') {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (creds.webhookApiKey) {
        headers['apikey'] = creds.webhookApiKey;
        headers['Authorization'] = `Bearer ${creds.webhookApiKey}`;
      }
      const res = await fetch(creds.webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: 'whatsapp',
          event: event.type,
          to: creds.recipientPhone || undefined,
          text: bodyText,
          symbol: event.symbol,
          side: event.side,
          price: event.price,
          pnlPct: event.pnlPct,
          timestamp: event.timestamp || Date.now(),
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return {
          success: false,
          providerId: this.id,
          mode: 'webhook',
          error: `Webhook WhatsApp respondió ${res.status}: ${body.slice(0, 180)}`,
        };
      }
      return { success: true, providerId: this.id, mode: 'webhook' };
    }

    const endpoint = `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(
      creds.phoneNumberId
    )}/messages`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: creds.recipientPhone,
        type: 'text',
        text: {
          preview_url: false,
          body: bodyText,
        },
      }),
    });

    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        success: false,
        providerId: this.id,
        mode: 'meta_cloud',
        error: data?.error?.message || `Error WhatsApp Cloud API (${res.status})`,
        raw: data,
      };
    }

    return {
      success: true,
      providerId: this.id,
      mode: 'meta_cloud',
      externalId: data?.messages?.[0]?.id,
      raw: data,
    };
  }

  async testConnection(
    config: IntegrationStoredConfig | null
  ): Promise<{ ok: boolean; message: string; mode?: string; details?: Record<string, unknown> }> {
    const creds = resolveCreds(config);
    if (creds.mode === 'unconfigured') {
      return {
        ok: false,
        mode: 'unconfigured',
        message: 'Faltan credenciales de WhatsApp. Configura Meta Cloud API o un puente Webhook.',
      };
    }

    if (creds.mode === 'webhook') {
      try {
        const parsed = new URL(creds.webhookUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          return { ok: false, mode: 'webhook', message: 'La URL del puente WhatsApp debe usar http o https.' };
        }
        return {
          ok: true,
          mode: 'webhook',
          message: `Puente Webhook de WhatsApp listo (${parsed.host}).`,
          details: { host: parsed.host, recipientPhone: creds.recipientPhone || null },
        };
      } catch {
        return { ok: false, mode: 'webhook', message: 'La URL del puente WhatsApp no es válida.' };
      }
    }

    try {
      const endpoint = `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(
        creds.phoneNumberId
      )}?fields=verified_name,display_phone_number`;
      const res = await fetch(endpoint, {
        method: 'GET',
        headers: { Authorization: `Bearer ${creds.accessToken}` },
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          mode: 'meta_cloud',
          message: data?.error?.message || `Meta Cloud API rechazó las credenciales (${res.status})`,
        };
      }
      return {
        ok: true,
        mode: 'meta_cloud',
        message: `WhatsApp conectado: ${data?.verified_name || data?.display_phone_number || creds.phoneNumberId}`,
        details: data,
      };
    } catch (err: any) {
      return {
        ok: false,
        mode: 'meta_cloud',
        message: err?.message || 'No se pudo contactar con Meta WhatsApp Cloud API',
      };
    }
  }

  /**
   * Handles Meta WhatsApp Webhook verification challenge:
   * GET /api/integrations/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...
   */
  async verifyWebhook(ctx: InboundWebhookContext): Promise<InboundWebhookResult> {
    const mode = String(ctx.query['hub.mode'] || '');
    const token = String(ctx.query['hub.verify_token'] || '');
    const challenge = String(ctx.query['hub.challenge'] || '');
    const expectedToken = (process.env.WHATSAPP_VERIFY_TOKEN || '').trim();

    if (!expectedToken) {
      return {
        status: 503,
        body: { success: false, error: 'WHATSAPP_VERIFY_TOKEN no está configurado en el servidor.' },
      };
    }

    if (mode === 'subscribe' && token === expectedToken && challenge) {
      logger.info('[WhatsApp] Webhook verificado correctamente por Meta.');
      return { status: 200, body: challenge, plainText: true };
    }

    return { status: 403, body: { success: false, error: 'Token de verificación de WhatsApp inválido.' } };
  }

  /**
   * Receives incoming WhatsApp messages/events from Meta Cloud API or bridge webhooks.
   * Ready to route commands to Lucy or Orion actions in future phases.
   */
  async handleInboundWebhook(ctx: InboundWebhookContext): Promise<InboundWebhookResult> {
    const appSecret = (process.env.WHATSAPP_APP_SECRET || '').trim();
    const sigHeader = Array.isArray(ctx.headers['x-hub-signature-256'])
      ? ctx.headers['x-hub-signature-256'][0]
      : ctx.headers['x-hub-signature-256'];

    if (appSecret && ctx.rawBody !== undefined && !verifyMetaSignature(ctx.rawBody, sigHeader, appSecret)) {
      logger.warn('[WhatsApp] Firma X-Hub-Signature-256 inválida en webhook entrante.');
      return { status: 401, body: { success: false, error: 'Firma de webhook inválida' } };
    }

    const payload = ctx.body as any;
    const inboundMessages: Array<{ from: string; text: string; messageId?: string }> = [];

    if (Array.isArray(payload?.entry)) {
      for (const entry of payload.entry) {
        for (const change of entry?.changes || []) {
          for (const msg of change?.value?.messages || []) {
            if (msg?.type === 'text' && msg?.text?.body) {
              inboundMessages.push({
                from: String(msg.from || ''),
                text: String(msg.text.body),
                messageId: msg.id ? String(msg.id) : undefined,
              });
            }
          }
        }
      }
    } else if (payload?.from && payload?.text) {
      inboundMessages.push({
        from: String(payload.from),
        text: String(payload.text),
      });
    }

    if (inboundMessages.length > 0) {
      logger.info(`[WhatsApp] Recibidos ${inboundMessages.length} mensaje(s) entrante(s).`);
    }

    return {
      status: 200,
      body: {
        success: true,
        received: inboundMessages.length,
      },
    };
  }
}

export const whatsappProvider = new WhatsAppIntegrationProvider();
