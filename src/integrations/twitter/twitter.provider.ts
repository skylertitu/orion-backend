import crypto from 'crypto';
import {
  IntegrationCredentialField,
  IntegrationDeliveryResult,
  IntegrationEvent,
  IntegrationEventType,
  IntegrationProvider,
  IntegrationStatus,
  IntegrationStoredConfig,
} from '../core/integration.types';

const X_TWEETS_URL = 'https://api.twitter.com/2/tweets';
const X_ME_URL = 'https://api.twitter.com/2/users/me';

function percentEncode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Generates an RFC 5849 OAuth 1.0a Authorization header (HMAC-SHA1) for X API v2
 * without requiring external dependencies.
 */
export function buildOAuth1Header(params: {
  method: string;
  url: string;
  apiKey: string;
  apiSecret: string;
  accessToken: string;
  accessSecret: string;
}): string {
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: params.apiKey,
    oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: params.accessToken,
    oauth_version: '1.0',
  };

  const parsed = new URL(params.url);
  const baseUrl = `${parsed.origin}${parsed.pathname}`;
  const allParams: Array<[string, string]> = Object.entries(oauthParams);
  parsed.searchParams.forEach((v, k) => allParams.push([k, v]));

  const paramString = allParams
    .map(([k, v]) => [percentEncode(k), percentEncode(v)] as [string, string])
    .sort(([aK, aV], [bK, bV]) => (aK === bK ? aV.localeCompare(bV) : aK.localeCompare(bK)))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const baseString = [
    params.method.toUpperCase(),
    percentEncode(baseUrl),
    percentEncode(paramString),
  ].join('&');

  const signingKey = `${percentEncode(params.apiSecret)}&${percentEncode(params.accessSecret)}`;
  const signature = crypto.createHmac('sha1', signingKey).update(baseString).digest('base64');

  const headerPairs = Object.entries({ ...oauthParams, oauth_signature: signature })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
    .join(', ');

  return `OAuth ${headerPairs}`;
}

export function formatTweetText(event: IntegrationEvent): string {
  const parts: string[] = [];
  if (event.symbol) {
    const base = event.symbol.replace(/(USDT|USDC|USD|BUSD)$/i, '');
    parts.push(`$${base || event.symbol}`);
  }
  if (event.title) parts.push(event.title);
  if (event.message) parts.push(event.message);
  if (typeof event.pnlPct === 'number' && Number.isFinite(event.pnlPct)) {
    const sign = event.pnlPct >= 0 ? '+' : '';
    parts.push(`PnL: ${sign}${event.pnlPct.toFixed(2)}%`);
  }
  const text = `[Orion] ${parts.join(' | ')}`.replace(/\s+/g, ' ').trim();
  return text.length > 280 ? `${text.slice(0, 277)}...` : text;
}

interface ResolvedTwitterCreds {
  mode: 'oauth1' | 'oauth2' | 'webhook' | 'unconfigured';
  apiKey: string;
  apiSecret: string;
  accessToken: string;
  accessSecret: string;
  bearerToken: string;
  webhookUrl: string;
  enabled: boolean;
}

function resolveCreds(config: IntegrationStoredConfig | null): ResolvedTwitterCreds {
  const c = config?.credentials || {};
  const apiKey = c.apiKey || process.env.TWITTER_API_KEY || '';
  const apiSecret = c.apiSecret || process.env.TWITTER_API_SECRET || '';
  const accessToken = c.accessToken || process.env.TWITTER_ACCESS_TOKEN || '';
  const accessSecret = c.accessSecret || process.env.TWITTER_ACCESS_SECRET || '';
  const bearerToken = c.bearerToken || process.env.TWITTER_BEARER_TOKEN || '';
  const webhookUrl = c.webhookUrl || process.env.TWITTER_WEBHOOK_URL || '';

  const requestedMode = (c.mode || process.env.TWITTER_MODE || '').toLowerCase();
  let mode: ResolvedTwitterCreds['mode'] = 'unconfigured';

  if (requestedMode === 'webhook' && webhookUrl) {
    mode = 'webhook';
  } else if (requestedMode === 'oauth2' && bearerToken) {
    mode = 'oauth2';
  } else if (apiKey && apiSecret && accessToken && accessSecret) {
    mode = 'oauth1';
  } else if (bearerToken) {
    mode = 'oauth2';
  } else if (webhookUrl) {
    mode = 'webhook';
  }

  const enabled = config ? config.enabled : process.env.TWITTER_ENABLED === 'true';

  return {
    mode,
    apiKey,
    apiSecret,
    accessToken,
    accessSecret,
    bearerToken,
    webhookUrl,
    enabled,
  };
}

export class TwitterIntegrationProvider implements IntegrationProvider {
  readonly id = 'twitter';
  readonly name = 'X (Twitter)';
  readonly category = 'social' as const;
  readonly description =
    'Publica señales, aperturas y cierres de operaciones automáticamente en tu cuenta de X (Twitter) vía API v2 o puente Webhook.';
  readonly capabilities = {
    outbound: true,
    inboundWebhook: false,
    signals: true,
    alerts: true,
  };
  readonly defaultEvents: IntegrationEventType[] = ['trade.opened', 'trade.closed', 'signal.detected'];
  readonly credentialFields: IntegrationCredentialField[] = [
    {
      key: 'mode',
      label: 'Modo de conexión',
      type: 'select',
      required: false,
      options: [
        { value: 'oauth1', label: 'X API v2 (OAuth 1.0a)' },
        { value: 'oauth2', label: 'X API v2 (Bearer User Token)' },
        { value: 'webhook', label: 'Puente Webhook (n8n / Make / Propio)' },
      ],
    },
    { key: 'apiKey', label: 'API Key (Consumer Key)', type: 'secret', placeholder: 'X Consumer Key' },
    { key: 'apiSecret', label: 'API Secret', type: 'secret', placeholder: 'X Consumer Secret' },
    { key: 'accessToken', label: 'Access Token', type: 'secret', placeholder: 'X Access Token' },
    { key: 'accessSecret', label: 'Access Token Secret', type: 'secret', placeholder: 'X Access Token Secret' },
    {
      key: 'bearerToken',
      label: 'OAuth 2.0 User Access Token (opcional)',
      type: 'secret',
      placeholder: 'Alternativa a OAuth 1.0a con permiso tweet.write',
    },
    {
      key: 'webhookUrl',
      label: 'Webhook puente (opcional)',
      type: 'url',
      placeholder: 'https://tu-puente.com/webhook/twitter',
    },
  ];

  getStatus(config: IntegrationStoredConfig | null): IntegrationStatus {
    const creds = resolveCreds(config);
    const configured = creds.mode !== 'unconfigured';
    const missingFields: string[] = [];

    if (!configured) {
      missingFields.push('apiKey/apiSecret/accessToken/accessSecret o bearerToken o webhookUrl');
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
        error: 'X (Twitter) no está configurado aún.',
      };
    }

    const text = formatTweetText(event);

    if (creds.mode === 'webhook') {
      const res = await fetch(creds.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'twitter',
          event: event.type,
          text,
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
          error: `Webhook Twitter respondió ${res.status}: ${body.slice(0, 180)}`,
        };
      }
      return { success: true, providerId: this.id, mode: 'webhook' };
    }

    const authHeader =
      creds.mode === 'oauth1'
        ? buildOAuth1Header({
            method: 'POST',
            url: X_TWEETS_URL,
            apiKey: creds.apiKey,
            apiSecret: creds.apiSecret,
            accessToken: creds.accessToken,
            accessSecret: creds.accessSecret,
          })
        : `Bearer ${creds.bearerToken}`;

    const res = await fetch(X_TWEETS_URL, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text }),
    });

    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        success: false,
        providerId: this.id,
        mode: creds.mode,
        error: data?.detail || data?.title || `Error X API (${res.status})`,
        raw: data,
      };
    }

    return {
      success: true,
      providerId: this.id,
      mode: creds.mode,
      externalId: data?.data?.id,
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
        message: 'Faltan credenciales de X (Twitter). Configura OAuth 1.0a, Bearer Token o Webhook.',
      };
    }

    if (creds.mode === 'webhook') {
      try {
        const parsed = new URL(creds.webhookUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          return { ok: false, mode: 'webhook', message: 'La URL del webhook debe usar http o https.' };
        }
        return {
          ok: true,
          mode: 'webhook',
          message: `Puente Webhook de X listo (${parsed.host}).`,
          details: { host: parsed.host },
        };
      } catch {
        return { ok: false, mode: 'webhook', message: 'La URL del webhook de X no es válida.' };
      }
    }

    try {
      const authHeader =
        creds.mode === 'oauth1'
          ? buildOAuth1Header({
              method: 'GET',
              url: X_ME_URL,
              apiKey: creds.apiKey,
              apiSecret: creds.apiSecret,
              accessToken: creds.accessToken,
              accessSecret: creds.accessSecret,
            })
          : `Bearer ${creds.bearerToken}`;

      const res = await fetch(X_ME_URL, {
        method: 'GET',
        headers: { Authorization: authHeader },
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          mode: creds.mode,
          message: data?.detail || data?.title || `X API rechazó las credenciales (${res.status})`,
        };
      }
      return {
        ok: true,
        mode: creds.mode,
        message: `Conectado a X como @${data?.data?.username || 'cuenta verificada'}`,
        details: data?.data || {},
      };
    } catch (err: any) {
      return {
        ok: false,
        mode: creds.mode,
        message: err?.message || 'No se pudo contactar con la API de X',
      };
    }
  }
}

export const twitterProvider = new TwitterIntegrationProvider();
