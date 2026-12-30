import crypto from 'crypto';
import { IntegrationRegistry } from './integrationRegistry';
import { DiscordIntegrationProvider } from '../discord/discord.provider';
import { TwitterIntegrationProvider, buildOAuth1Header, formatTweetText } from '../twitter/twitter.provider';
import {
  WhatsAppIntegrationProvider,
  formatWhatsAppMessage,
  verifyMetaSignature,
} from '../whatsapp/whatsapp.provider';
import { IntegrationEvent, IntegrationProvider, IntegrationStoredConfig } from './integration.types';

describe('Integration Hub (Discord, Twitter/X & WhatsApp)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('registers Twitter and WhatsApp providers and builds public schema view with masked secrets', () => {
    const registry = new IntegrationRegistry();
    const twitter = new TwitterIntegrationProvider();
    const whatsapp = new WhatsAppIntegrationProvider();

    registry.register(twitter);
    registry.register(whatsapp);

    expect(registry.has('twitter')).toBe(true);
    expect(registry.has('whatsapp')).toBe(true);
    expect(registry.listProviders()).toHaveLength(2);

    const view = registry.toPublicView(whatsapp, {
      enabled: true,
      events: ['trade.opened', 'trade.closed'],
      credentials: {
        phoneNumberId: '1234567890',
        accessToken: 'EAAGm0PX4ZCpsBA_SECRET_TOKEN_XYZ',
        recipientPhone: '573001112233',
      },
    });

    expect(view.status.configured).toBe(true);
    expect(view.status.ready).toBe(true);
    expect(view.status.mode).toBe('meta_cloud');
    expect(view.config.credentials.phoneNumberId).toBe('1234567890');
    expect(view.config.credentials.accessToken).toContain('••••');
    expect(view.config.credentials.accessToken).not.toContain('SECRET_TOKEN');
  });

  it('formats Twitter posts under 280 chars and builds valid OAuth 1.0a headers', () => {
    const event: IntegrationEvent = {
      type: 'trade.closed',
      userId: 1,
      title: 'Posición cerrada',
      symbol: 'BTCUSDT',
      pnlPct: 4.25,
      message: 'A'.repeat(350),
    };
    const tweet = formatTweetText(event);
    expect(tweet.length).toBeLessThanOrEqual(280);
    expect(tweet).toContain('$BTC');

    const header = buildOAuth1Header({
      method: 'POST',
      url: 'https://api.twitter.com/2/tweets',
      apiKey: 'ck',
      apiSecret: 'cs',
      accessToken: 'at',
      accessSecret: 'as',
    });
    expect(header.startsWith('OAuth ')).toBe(true);
    expect(header).toContain('oauth_signature=');
    expect(header).toContain('oauth_signature_method="HMAC-SHA1"');
  });

  it('formats WhatsApp messages and verifies Meta webhook challenge and HMAC signature', async () => {
    const whatsapp = new WhatsAppIntegrationProvider();
    const msg = formatWhatsAppMessage({
      type: 'trade.opened',
      userId: 7,
      title: 'Posición abierta (RSI Bot)',
      symbol: 'ETHUSDT',
      broker: 'binance',
      side: 'buy',
      price: 2500,
      message: 'Entrada confirmada',
    });
    expect(msg).toContain('*Orion Trading*');
    expect(msg).toContain('ETHUSDT');
    expect(msg).toContain('COMPRA');

    process.env.WHATSAPP_VERIFY_TOKEN = 'orion_wa_verify_123';
    const validChallenge = await whatsapp.verifyWebhook({
      query: {
        'hub.mode': 'subscribe',
        'hub.verify_token': 'orion_wa_verify_123',
        'hub.challenge': 'challenge_xyz',
      },
      headers: {},
      body: {},
    });
    expect(validChallenge.status).toBe(200);
    expect(validChallenge.body).toBe('challenge_xyz');
    expect(validChallenge.plainText).toBe(true);

    const invalidChallenge = await whatsapp.verifyWebhook({
      query: {
        'hub.mode': 'subscribe',
        'hub.verify_token': 'wrong_token',
        'hub.challenge': 'challenge_xyz',
      },
      headers: {},
      body: {},
    });
    expect(invalidChallenge.status).toBe(403);

    const secret = 'meta_app_secret_test';
    const rawBody = JSON.stringify({ entry: [] });
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    expect(verifyMetaSignature(rawBody, sig, secret)).toBe(true);
    expect(verifyMetaSignature(rawBody, 'sha256=deadbeef', secret)).toBe(false);
  });

  it('dispatches events only to enabled & subscribed providers without throwing on errors', async () => {
    const registry = new IntegrationRegistry();
    const sent: string[] = [];

    const mockProvider: IntegrationProvider = {
      id: 'mock_channel',
      name: 'Mock Channel',
      category: 'messaging',
      description: 'Test provider',
      capabilities: { outbound: true, inboundWebhook: false, signals: false, alerts: true },
      credentialFields: [],
      defaultEvents: ['trade.opened'],
      getStatus: (cfg) => ({
        configured: true,
        enabled: Boolean(cfg?.enabled),
        ready: Boolean(cfg?.enabled),
        mode: 'webhook',
        missingFields: [],
      }),
      send: async (evt) => {
        sent.push(evt.type);
        return { success: true, providerId: 'mock_channel', mode: 'webhook' };
      },
      testConnection: async () => ({ ok: true, message: 'ok' }),
    };

    registry.register(mockProvider);
    jest.spyOn(registry, 'loadUserConfig').mockResolvedValue({
      enabled: true,
      events: ['trade.opened'],
      credentials: {},
    } as IntegrationStoredConfig);

    await registry.dispatchEvent({
      type: 'trade.opened',
      userId: 1,
      title: 'Abierta',
      message: 'BUY BTCUSDT',
    });
    await registry.dispatchEvent({
      type: 'trade.closed',
      userId: 1,
      title: 'Cerrada',
      message: 'No suscrito',
    });

    expect(sent).toEqual(['trade.opened']);
  });

  it('registers Discord provider, masks webhook URL and delivers trading embeds', async () => {
    const registry = new IntegrationRegistry();
    const discord = new DiscordIntegrationProvider();
    registry.register(discord);

    const view = registry.toPublicView(discord, {
      enabled: true,
      events: ['signal.detected', 'trade.opened', 'trade.closed'],
      credentials: {
        webhookUrl: 'https://discord.com/api/webhooks/1234567890/super-secret-token-xyz',
        channelLabel: '#senales-vip',
      },
    });

    expect(view.status.configured).toBe(true);
    expect(view.status.ready).toBe(true);
    expect(view.status.mode).toBe('webhook');
    expect(view.config.credentials.webhookUrl).toContain('••••');
    expect(view.config.credentials.webhookUrl).not.toContain('super-secret-token');
    expect(view.config.credentials.channelLabel).toBe('#senales-vip');

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 204,
    } as Response);

    const delivery = await discord.send(
      {
        type: 'signal.detected',
        userId: 1,
        title: 'EMA Trend BTC',
        message: 'Cruce alcista confirmado',
        symbol: 'BTCUSDT',
        side: 'buy',
        broker: 'binance',
        price: 49100,
      },
      {
        enabled: true,
        events: ['signal.detected'],
        credentials: {
          webhookUrl: 'https://discord.com/api/webhooks/1234567890/super-secret-token-xyz',
          channelLabel: '#senales-vip',
        },
      }
    );

    expect(delivery.success).toBe(true);
    expect(delivery.providerId).toBe('discord');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const testRes = await discord.testConnection({
      enabled: true,
      events: ['signal.detected'],
      credentials: {
        webhookUrl: 'https://discord.com/api/webhooks/1234567890/super-secret-token-xyz',
        channelLabel: '#senales-vip',
      },
    });
    expect(testRes.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
