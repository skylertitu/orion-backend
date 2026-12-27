export type IntegrationCategory = 'social' | 'messaging' | 'signals' | 'broker' | 'ai';

export type IntegrationEventType =
  | 'trade.opened'
  | 'trade.closed'
  | 'trade.failed'
  | 'signal.detected'
  | 'risk.alert'
  | 'custom';

export const ALL_INTEGRATION_EVENTS: IntegrationEventType[] = [
  'trade.opened',
  'trade.closed',
  'trade.failed',
  'signal.detected',
  'risk.alert',
  'custom',
];

export interface IntegrationCredentialField {
  key: string;
  label: string;
  type: 'text' | 'secret' | 'url' | 'select';
  required?: boolean;
  placeholder?: string;
  description?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface IntegrationStoredConfig {
  enabled: boolean;
  events: IntegrationEventType[];
  credentials: Record<string, string>;
  settings?: Record<string, unknown>;
  updatedAt?: string;
}

export interface IntegrationEvent {
  type: IntegrationEventType;
  userId: number;
  title: string;
  message: string;
  symbol?: string;
  side?: 'buy' | 'sell';
  broker?: string;
  price?: number;
  quantity?: number;
  pnlPct?: number;
  strategyId?: number;
  timestamp?: number;
  meta?: Record<string, unknown>;
}

export interface IntegrationDeliveryResult {
  success: boolean;
  providerId: string;
  externalId?: string;
  mode?: string;
  error?: string;
  raw?: Record<string, unknown>;
}

export interface IntegrationStatus {
  configured: boolean;
  enabled: boolean;
  ready: boolean;
  mode: string;
  missingFields: string[];
}

export interface InboundWebhookContext {
  query: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  rawBody?: string;
}

export interface InboundWebhookResult {
  status: number;
  body: unknown;
  plainText?: boolean;
}

export interface IntegrationProvider {
  readonly id: string;
  readonly name: string;
  readonly category: IntegrationCategory;
  readonly description: string;
  readonly capabilities: {
    outbound: boolean;
    inboundWebhook: boolean;
    signals: boolean;
    alerts: boolean;
  };
  readonly credentialFields: IntegrationCredentialField[];
  readonly defaultEvents: IntegrationEventType[];

  /** Evaluates whether the merged (user + env fallback) config is ready to operate */
  getStatus(config: IntegrationStoredConfig | null): IntegrationStatus;

  /** Sends an outbound notification/post through this provider */
  send(event: IntegrationEvent, config: IntegrationStoredConfig | null): Promise<IntegrationDeliveryResult>;

  /** Validates credentials / connectivity without breaking production state */
  testConnection(
    config: IntegrationStoredConfig | null
  ): Promise<{ ok: boolean; message: string; mode?: string; details?: Record<string, unknown> }>;

  /** Optional GET webhook verification (e.g., Meta WhatsApp hub.challenge) */
  verifyWebhook?(ctx: InboundWebhookContext): Promise<InboundWebhookResult>;

  /** Optional POST inbound webhook receiver */
  handleInboundWebhook?(ctx: InboundWebhookContext): Promise<InboundWebhookResult>;
}
