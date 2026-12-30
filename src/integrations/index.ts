import { integrationRegistry } from './core/integrationRegistry';
import { discordProvider } from './discord/discord.provider';
import { twitterProvider } from './twitter/twitter.provider';
import { whatsappProvider } from './whatsapp/whatsapp.provider';

let initialized = false;

/**
 * Registra todos los conectores externos (comunidades, mensajería, señales).
 * Para agregar una nueva integración (ej. Telegram, Slack), crea su provider
 * implementando IntegrationProvider y regístralo aquí con una sola línea.
 */
export function registerDefaultIntegrations(): void {
  if (initialized) return;
  integrationRegistry.register(discordProvider);
  integrationRegistry.register(whatsappProvider);
  integrationRegistry.register(twitterProvider);
  initialized = true;
}

export { integrationRegistry } from './core/integrationRegistry';
export { discordProvider } from './discord/discord.provider';
export { twitterProvider } from './twitter/twitter.provider';
export { whatsappProvider } from './whatsapp/whatsapp.provider';
export * from './core/integration.types';
