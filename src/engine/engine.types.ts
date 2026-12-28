// ============================================================
// Trading Engine - Tipos Unificados
// Usado por todos los adaptadores de broker
// ============================================================

/** Brokers soportados por la plataforma */
export type BrokerId = 'binance' | 'mt5' | 'bybit' | 'okx' | 'oanda';

/** Dirección de la orden */
export type OrderSide = 'buy' | 'sell';

/**
 * Orden unificada que el frontend envía al backend.
 * El motor decide qué adaptador usar según `broker`.
 */
export interface UnifiedOrder {
  broker: BrokerId;
  symbol: string;
  side: OrderSide;
  /** Tipo de orden: market por defecto; limit requiere limitPrice */
  orderType?: 'market' | 'limit';
  /** Precio límite (obligatorio cuando orderType === 'limit') */
  limitPrice?: number;
  quantity?: number;
  lot?: number;
  sl?: number;
  tp?: number;
  comment?: string;
  /** Usuario dueño de la cuenta (requerido para ejecución por cuenta) */
  userId?: number;
  /** Cuenta conectada específica; si no se indica, usa la principal del broker */
  brokerAccountId?: number;
  /** ID de idempotencia del cliente para evitar ejecuciones duplicadas en el exchange */
  clientOrderId?: string;
  /** ID del registro Trade en estado 'pending' (Write-Ahead) del llamador actual */
  pendingTradeId?: number;
  /** Valor nocional estimado en USD (si el llamador ya lo calculó) */
  notionalUsd?: number;
  /** Solo true para órdenes de cierre/reducción o cuando el llamador ya validó riesgo explícitamente */
  skipRiskCheck?: boolean;
}

/**
 * Resultado estándar de una orden ejecutada.
 * Todos los adaptadores devuelven este formato.
 */
export interface OrderResult {
  success: boolean;
  broker: BrokerId;
  ticket?: string | number;
  symbol: string;
  side: OrderSide;
  quantity?: number;
  lot?: number;
  executedPrice?: number;
  error?: string;
  /** true cuando hubo timeout/error de red ambiguo tras enviar la orden (NO reintentar a ciegas) */
  uncertain?: boolean;
  brokerAccountId?: number;
  raw?: any;
}

/**
 * Posición abierta en un broker.
 * Formato normalizado independiente del broker.
 */
export interface BrokerPosition {
  broker: BrokerId;
  ticket: string | number;
  symbol: string;
  side: OrderSide;
  quantity?: number;
  lot?: number;
  openPrice: number;
  currentPrice: number;
  profit: number;
  sl?: number;
  tp?: number;
  openTime?: string;
  comment?: string;
  brokerAccountId?: number;
}

/**
 * Estado de conexión de un broker registrado
 */
export interface BrokerStatus {
  id: BrokerId;
  label: string;
  connected: boolean;
  enabled: boolean;
  message?: string;
  error?: string;
}
