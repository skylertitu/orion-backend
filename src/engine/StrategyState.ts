export interface StrategyState {
  strategyId: number;
  inPosition: boolean;
  side: 'buy' | 'sell';
  entryPrice: number;
  entryTime: number;
  ticket?: string | number;
  tradeId?: number;
  quantity?: number;
  pairSymbol?: string;
  pairSide?: 'buy' | 'sell';
  pairEntryPrice?: number;
  pairTicket?: string | number;
  pairTradeId?: number;
  pairQuantity?: number;
  /** Seguimiento dinámico para estrategias JC Academy (Candado Oro / Piso US30 / Spikes / US100) */
  peakPrice?: number;
  trailingSlPrice?: number;
  slPrice?: number;
  tpPrice?: number;
  tp1Hit?: boolean;
  spikeCount?: number;
  jcTag?: string;
  jcMeta?: Record<string, unknown>;
}

export interface StrategyLiveEvent {
  ts: string;
  kind: 'scan' | 'signal' | 'risk' | 'order' | 'error';
  message: string;
  action?: string;
  price?: number;
}

export interface StrategyLiveTelemetry {
  strategyId: number;
  lastEvalAt: string;
  lastAction: string;
  lastReason: string;
  lastPrice?: number;
  lastConfidence?: number;
  blockedByRisk?: string | null;
  recentEvents: StrategyLiveEvent[];
}

const telemetryStore = new Map<number, StrategyLiveTelemetry>();

export function recordStrategyTelemetry(
  strategyId: number,
  event: {
    kind: StrategyLiveEvent['kind'];
    action?: string;
    message: string;
    price?: number;
    confidence?: number;
    blockedByRisk?: string | null;
  }
): void {
  const ts = new Date().toISOString();
  const prev = telemetryStore.get(strategyId);
  const events = prev ? [...prev.recentEvents] : [];
  const last = events[0];
  const isDuplicateScan =
    last &&
    last.kind === event.kind &&
    last.message === event.message &&
    event.kind === 'scan';

  if (isDuplicateScan) {
    events[0] = { ts, kind: event.kind, message: event.message, action: event.action, price: event.price };
  } else {
    events.unshift({ ts, kind: event.kind, message: event.message, action: event.action, price: event.price });
    if (events.length > 15) events.length = 15;
  }

  telemetryStore.set(strategyId, {
    strategyId,
    lastEvalAt: ts,
    lastAction: event.action ?? prev?.lastAction ?? 'scan',
    lastReason: event.message,
    lastPrice: event.price ?? prev?.lastPrice,
    lastConfidence: event.confidence ?? prev?.lastConfidence,
    blockedByRisk:
      event.blockedByRisk !== undefined
        ? event.blockedByRisk
        : event.kind === 'risk'
          ? event.message
          : event.kind === 'order'
            ? null
            : prev?.blockedByRisk ?? null,
    recentEvents: events,
  });
}

export function getStrategyTelemetry(strategyId: number): StrategyLiveTelemetry | null {
  return telemetryStore.get(strategyId) ?? null;
}

export interface WorkerStatus {
  running: boolean;
  uptime: number;
  cycleCount: number;
  lastCycleAt: string | null;
  activeStrategies: number;
  openPositions: number;
  wsConnected: boolean;
  errors: string[];
  strategyStates: {
    strategyId: number;
    name: string;
    inPosition: boolean;
    entryPrice: number;
    entryTime: string | null;
  }[];
}
