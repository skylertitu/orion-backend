import { getOrionStage } from '../../config/environmentGuard';
import {
  buildTradingEventWebhookPayload,
  DiscordWebhookPayload,
  postDiscordWebhook,
} from '../../services/discordNotifier';
import {
  IntegrationCredentialField,
  IntegrationDeliveryResult,
  IntegrationEvent,
  IntegrationEventType,
  IntegrationProvider,
  IntegrationStatus,
  IntegrationStoredConfig,
} from '../core/integration.types';

interface ResolvedDiscordCreds {
  webhookUrl: string;
  channelLabel: string;
  usingEnvFallback: boolean;
  enabled: boolean;
}

function isValidWebhookUrl(url: string): boolean {
  return /^https?:\/\/.+/i.test(url.trim());
}

function resolveCreds(config: IntegrationStoredConfig | null): ResolvedDiscordCreds {
  const c = config?.credentials || {};
  const userWebhook = (c.webhookUrl || '').trim();
  const envFallback = (
    process.env.TRADING_ALERT_WEBHOOK_URL ||
    process.env.OPS_ALERT_WEBHOOK_URL ||
    ''
  ).trim();

  const webhookUrl = userWebhook || envFallback;
  const usingEnvFallback = !userWebhook && Boolean(envFallback);
  const channelLabel =
    (c.channelLabel || '').trim() || (usingEnvFallback ? 'Canal global configurado en servidor' : '');
  const enabled = config ? Boolean(config.enabled) : Boolean(envFallback);

  return {
    webhookUrl,
    channelLabel,
    usingEnvFallback,
    enabled,
  };
}

export class DiscordIntegrationProvider implements IntegrationProvider {
  readonly id = 'discord';
  readonly name = 'Discord';
  readonly category = 'messaging' as const;
  readonly description =
    'Envía oportunidades de compra/venta, aperturas, cierres con PnL y alertas de riesgo a tu servidor o comunidad de Discord vía Webhook.';

  readonly capabilities = {
    outbound: true,
    inboundWebhook: false,
    signals: true,
    alerts: true,
  };

  readonly defaultEvents: IntegrationEventType[] = [
    'signal.detected',
    'trade.opened',
    'trade.closed',
    'trade.failed',
    'risk.alert',
  ];

  readonly credentialFields: IntegrationCredentialField[] = [
    {
      key: 'webhookUrl',
      label: 'URL del Webhook de Discord',
      type: 'secret',
      required: true,
      placeholder: 'https://discord.com/api/webhooks/...',
      description: 'En tu servidor de Discord: Editar canal -> Integraciones -> Webhooks -> Copiar URL.',
    },
    {
      key: 'channelLabel',
      label: 'Nombre del canal o comunidad (opcional)',
      type: 'text',
      required: false,
      placeholder: 'Ej. #senales-vip · Comunidad Orion',
      description: 'Etiqueta visible para identificar el canal al que llegan las señales.',
    },
  ];

  getStatus(config: IntegrationStoredConfig | null): IntegrationStatus {
    const creds = resolveCreds(config);
    const configured = Boolean(creds.webhookUrl && isValidWebhookUrl(creds.webhookUrl));
    const mode = !configured
      ? 'unconfigured'
      : creds.usingEnvFallback
        ? 'server_webhook'
        : 'webhook';

    return {
      configured,
      enabled: creds.enabled,
      ready: configured && creds.enabled,
      mode,
      missingFields: configured ? [] : ['webhookUrl'],
    };
  }

  async send(
    event: IntegrationEvent,
    config: IntegrationStoredConfig | null
  ): Promise<IntegrationDeliveryResult> {
    const creds = resolveCreds(config);
    if (!creds.webhookUrl || !isValidWebhookUrl(creds.webhookUrl)) {
      return {
        success: false,
        providerId: this.id,
        mode: 'unconfigured',
        error: 'Webhook de Discord no configurado.',
      };
    }

    const payload = buildTradingEventWebhookPayload(event);
    if (creds.channelLabel && payload.embeds[0]?.footer?.text) {
      payload.embeds[0].footer.text = `${payload.embeds[0].footer.text} · ${creds.channelLabel}`;
    }

    const res = await postDiscordWebhook(creds.webhookUrl, payload);
    const mode = creds.usingEnvFallback ? 'server_webhook' : 'webhook';

    return {
      success: res.ok,
      providerId: this.id,
      mode,
      error: res.error,
      raw: res.status ? { status: res.status } : undefined,
    };
  }

  async testConnection(
    config: IntegrationStoredConfig | null
  ): Promise<{ ok: boolean; message: string; mode?: string; details?: Record<string, unknown> }> {
    const creds = resolveCreds(config);
    if (!creds.webhookUrl || !isValidWebhookUrl(creds.webhookUrl)) {
      return {
        ok: false,
        mode: 'unconfigured',
        message: 'Pega primero la URL de tu Webhook de Discord y guarda la configuración.',
      };
    }

    const events = config?.events?.length ? config.events : this.defaultEvents;
    const stage = getOrionStage();
    const payload: DiscordWebhookPayload = {
      username: 'Orion Trading',
      service: 'orion-backend',
      stage,
      category: 'trading',
      eventType: 'custom',
      embeds: [
        {
          author: { name: 'ORION · CANAL DE SEÑALES CONECTADO' },
          title: 'Conexión con Discord verificada',
          description:
            'Este canal quedó vinculado correctamente para recibir oportunidades de compra/venta, aperturas, cierres con PnL y alertas de riesgo.',
          color: 0x14b8a6,
          fields: [
            {
              name: 'Canal / Comunidad',
              value: creds.channelLabel || 'Webhook de Discord',
              inline: true,
            },
            {
              name: 'Eventos suscritos',
              value: `${events.length} tipos activos`,
              inline: true,
            },
          ],
          footer: { text: `Orion ${stage.toUpperCase()} · Prueba de conexión` },
          timestamp: new Date().toISOString(),
        },
      ],
    };

    const res = await postDiscordWebhook(creds.webhookUrl, payload);
    const mode = creds.usingEnvFallback ? 'server_webhook' : 'webhook';
    if (!res.ok) {
      return {
        ok: false,
        mode,
        message: res.error || 'No se pudo enviar el mensaje de prueba a Discord.',
      };
    }

    return {
      ok: true,
      mode,
      message: 'Tarjeta de prueba enviada a tu canal de Discord correctamente.',
      details: { status: res.status, channelLabel: creds.channelLabel || null },
    };
  }
}

export const discordProvider = new DiscordIntegrationProvider();
