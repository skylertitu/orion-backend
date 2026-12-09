import { BrokerEnvironment } from '../types';

export type ExecutionMode = 'demo' | 'live';

export function isPaperTradingForced(): boolean {
  return (
    process.env.PAPER_TRADING === 'true' ||
    process.env.FORCE_PAPER_TRADING === 'true' ||
    process.env.PAPER_MODE === 'true'
  );
}

export function executionModeOf(
  meta?: Record<string, unknown> | null,
  environment?: BrokerEnvironment | string
): ExecutionMode {
  // 1. Flag global de paper trading: siempre demo
  if (isPaperTradingForced()) return 'demo';
  // 2. Entorno físico tiene prioridad sobre cualquier preferencia de meta:
  //    testnet → siempre demo (no se puede operar en real en testnet)
  if (environment === 'testnet') return 'demo';
  // 3. Meta explícita (solo aplica cuando el entorno no lo fuerza)
  if (meta?.executionMode === 'live') return 'live';
  if (meta?.executionMode === 'demo') return 'demo';
  // 4. mainnet sin meta explícita → live (cuenta real conectada)
  if (environment === 'mainnet') return 'live';
  // 5. Sin información suficiente → demo por seguridad
  return 'demo';
}

export function withExecutionMode(
  meta: Record<string, unknown> | null | undefined,
  mode: ExecutionMode
): Record<string, unknown> {
  return { ...(meta || {}), executionMode: mode };
}
