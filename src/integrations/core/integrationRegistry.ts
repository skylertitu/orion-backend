import IntegrationSecret from '../../models/IntegrationSecret';
import { decryptSecret, encryptSecret, isEncryptedPayload } from '../../utils/crypto';
import { logger } from '../../utils/logger';
import {
  buildTradingEventWebhookPayload,
  sendDiscordWebhookPayload,
} from '../../services/discordNotifier';
import {
  ALL_INTEGRATION_EVENTS,
  IntegrationDeliveryResult,
  IntegrationEvent,
  IntegrationEventType,
  IntegrationProvider,
  IntegrationStoredConfig,
} from './integration.types';

const SECRET_PREFIX = 'ig_u';

function buildSecretKey(userId: number, providerId: string): string {
  // IntegrationSecret.id is VARCHAR(40): e.g. "ig_u12345_whatsapp" (18 chars)
  const cleanProvider = providerId.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20);
  return `${SECRET_PREFIX}${userId}_${cleanProvider}`.slice(0, 40);
}

function maskSecretValue(val: string): string {
  if (!val) return '';
  if (val.length <= 6) return '••••••';
  return `${val.slice(0, 3)}••••${val.slice(-3)}`;
}

function sanitizeEvents(events: unknown, fallback: IntegrationEventType[]): IntegrationEventType[] {
  if (!Array.isArray(events)) return fallback;
  const valid = events.filter((e): e is IntegrationEventType =>
    typeof e === 'string' && ALL_INTEGRATION_EVENTS.includes(e as IntegrationEventType)
  );
  return valid.length > 0 ? Array.from(new Set(valid)) : fallback;
}

export class IntegrationRegistry {
  private providers = new Map<string, IntegrationProvider>();

  register(provider: IntegrationProvider): void {
    const id = provider.id.toLowerCase();
    this.providers.set(id, provider);
    logger.info(`[Integrations] Proveedor registrado: ${provider.name} (${id})`);
  }

  get(providerId: string): IntegrationProvider | undefined {
    return this.providers.get(providerId.toLowerCase());
  }

  has(providerId: string): boolean {
    return this.providers.has(providerId.toLowerCase());
  }

  listProviders(): IntegrationProvider[] {
    return Array.from(this.providers.values());
  }

  getHealthSummary(): Record<string, { name: string; category: string; configured: boolean; ready: boolean; mode: string }> {
    const summary: Record<string, { name: string; category: string; configured: boolean; ready: boolean; mode: string }> = {};
    for (const provider of this.providers.values()) {
      const st = provider.getStatus(null);
      summary[provider.id] = {
        name: provider.name,
        category: provider.category,
        configured: st.configured,
        ready: st.ready,
        mode: st.mode,
      };
    }
    return summary;
  }

  async loadUserConfig(userId: number, providerId: string): Promise<IntegrationStoredConfig | null> {
    try {
      const key = buildSecretKey(userId, providerId);
      const record = await IntegrationSecret.findOne({ where: { id: key } });
      if (!record?.secretEnc) return null;

      const rawJson = isEncryptedPayload(record.secretEnc)
        ? decryptSecret(record.secretEnc)
        : record.secretEnc;
      const parsed = JSON.parse(rawJson) as Partial<IntegrationStoredConfig>;
      const provider = this.get(providerId);
      return {
        enabled: Boolean(parsed.enabled),
        events: sanitizeEvents(parsed.events, provider?.defaultEvents || ['trade.opened', 'trade.closed']),
        credentials: parsed.credentials && typeof parsed.credentials === 'object' ? parsed.credentials : {},
        settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
        updatedAt: parsed.updatedAt || record.updatedAt?.toISOString(),
      };
    } catch (err: any) {
      logger.warn(`[Integrations] No se pudo leer config user=${userId} provider=${providerId}: ${err?.message}`);
      return null;
    }
  }

  async saveUserConfig(
    userId: number,
    providerId: string,
    input: {
      enabled?: boolean;
      events?: IntegrationEventType[];
      credentials?: Record<string, string | null | undefined>;
      settings?: Record<string, unknown>;
    }
  ): Promise<IntegrationStoredConfig> {
    const provider = this.get(providerId);
    if (!provider) {
      throw new Error(`Integración "${providerId}" no registrada`);
    }

    const existing = await this.loadUserConfig(userId, providerId);
    const mergedCredentials: Record<string, string> = { ...(existing?.credentials || {}) };

    if (input.credentials && typeof input.credentials === 'object') {
      for (const [k, v] of Object.entries(input.credentials)) {
        if (v === null || v === '') {
          delete mergedCredentials[k];
        } else if (typeof v === 'string' && !v.includes('••••')) {
          mergedCredentials[k] = v.trim();
        }
      }
    }

    const nextConfig: IntegrationStoredConfig = {
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? true,
      events: sanitizeEvents(input.events ?? existing?.events, provider.defaultEvents),
      credentials: mergedCredentials,
      settings: {
        ...(existing?.settings || {}),
        ...(input.settings && typeof input.settings === 'object' ? input.settings : {}),
      },
      updatedAt: new Date().toISOString(),
    };

    const encrypted = encryptSecret(JSON.stringify(nextConfig));
    const key = buildSecretKey(userId, providerId);
    await IntegrationSecret.upsert({
      id: key,
      secretEnc: encrypted,
      updatedBy: userId,
    });

    return nextConfig;
  }

  async deleteUserConfig(userId: number, providerId: string): Promise<void> {
    const key = buildSecretKey(userId, providerId);
    await IntegrationSecret.destroy({ where: { id: key } });
  }

  toPublicView(provider: IntegrationProvider, config: IntegrationStoredConfig | null) {
    const status = provider.getStatus(config);
    const maskedCredentials: Record<string, string> = {};
    const secretKeys = new Set(
      provider.credentialFields.filter((f) => f.type === 'secret').map((f) => f.key)
    );

    for (const [k, v] of Object.entries(config?.credentials || {})) {
      maskedCredentials[k] = secretKeys.has(k) ? maskSecretValue(v) : v;
    }

    return {
      id: provider.id,
      name: provider.name,
      category: provider.category,
      description: provider.description,
      capabilities: provider.capabilities,
      credentialFields: provider.credentialFields,
      supportedEvents: ALL_INTEGRATION_EVENTS,
      status,
      config: {
        enabled: config?.enabled ?? status.enabled,
        events: config?.events || provider.defaultEvents,
        credentials: maskedCredentials,
        settings: config?.settings || {},
        updatedAt: config?.updatedAt || null,
      },
    };
  }

  /**
   * Dispatches an Orion platform event to all enabled integrations subscribed to event.type.
   * Never throws — safe to call fire-and-forget from TradingWorker / OrderExecutor / webhooks.
   */
  async dispatchEvent(event: IntegrationEvent): Promise<IntegrationDeliveryResult[]> {
    const results: IntegrationDeliveryResult[] = [];

    // Enviar también tarjetas limpias de trading/señales al webhook de Discord configurado
    if (process.env.NODE_ENV !== 'test') {
      const discordPayload = buildTradingEventWebhookPayload(event);
      void sendDiscordWebhookPayload(discordPayload);
    }

    const providers = this.listProviders();
    if (providers.length === 0) return results;

    await Promise.all(
      providers.map(async (provider) => {
        if (!provider.capabilities.outbound) return;
        try {
          const config = await this.loadUserConfig(event.userId, provider.id);
          const status = provider.getStatus(config);
          if (!status.ready || !status.enabled) return;

          const subscribedEvents = config?.events || provider.defaultEvents;
          if (!subscribedEvents.includes(event.type)) return;

          const delivery = await provider.send(event, config);
          results.push(delivery);
          if (!delivery.success) {
            logger.warn(
              `[Integrations] Envío fallido en ${provider.id} (user=${event.userId}, event=${event.type}): ${delivery.error}`
            );
          }
        } catch (err: any) {
          logger.warn(`[Integrations] Error despachando ${event.type} a ${provider.id}: ${err?.message}`);
          results.push({
            success: false,
            providerId: provider.id,
            error: err?.message || 'Error inesperado',
          });
        }
      })
    );

    return results;
  }
}

export const integrationRegistry = new IntegrationRegistry();
