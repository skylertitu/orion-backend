import { integrationRegistry } from './core/integrationRegistry';
import { twitterProvider } from './twitter/twitter.provider';
import { whatsappProvider } from './whatsapp/whatsapp.provider';

let initialized = false;

/**
 * Registra todos los conectores externos (redes sociales, mensajería, señales).
 * Para agregar una nueva integración (ej. Telegram, Discord), crea su provider
 * implementando IntegrationProvider y regístralo aquí con una sola línea.
 */
export function registerDefaultIntegrations(): void {
  if (initialized) return;
  integrationRegistry.register(twitterProvider);
  integrationRegistry.register(whatsappProvider);
  initialized = true;
}

export { integrationRegistry } from './core/integrationRegistry';
export { twitterProvider } from './twitter/twitter.provider';
export { whatsappProvider } from './whatsapp/whatsapp.provider';
export * from './core/integration.types';
