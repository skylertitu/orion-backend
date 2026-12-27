/**
 * Configuración de modo de Lucy IA:
 *
 * LUCY_MODE=local   → (default) motor técnico multi-indicador real + directrices cargadas por Admin.
 *                     Auto-trade permanece desactivado salvo LUCY_AUTO_TRADE=true.
 * LUCY_MODE=remote  → conecta con SDK/API externa en LUCY_API_URL (+ LUCY_API_KEY) enviando las directrices.
 * LUCY_MODE=off     → apaga completamente Lucy.
 */
export type LucyMode = 'off' | 'local' | 'remote';

function resolveMode(): LucyMode {
  const raw = (process.env.LUCY_MODE || '').trim().toLowerCase();
  if (raw === 'local' || raw === 'remote' || raw === 'off') return raw;
  if (process.env.LUCY_ENABLED === 'true' && process.env.LUCY_API_URL?.trim()) return 'remote';
  return 'local';
}

const mode = resolveMode();
const autoTrade = process.env.LUCY_AUTO_TRADE === 'true';

function reasonFor(mode: LucyMode): string {
  if (mode === 'local') {
    return autoTrade
      ? 'Lucy local (multi-indicador + directrices) activa con auto-trade.'
      : 'Lucy local (multi-indicador + directrices) activa para análisis y asistencia. Auto-trade desactivado (LUCY_AUTO_TRADE).';
  }
  if (mode === 'remote') {
    return 'Lucy remota vía LUCY_API_URL (con directrices de Orion).';
  }
  return 'Lucy apagada explícitamente (LUCY_MODE=off). Usa LUCY_MODE=local o LUCY_MODE=remote.';
}

export const LUCY_INTEGRATION = {
  pending: mode === 'off',
  enabled: mode !== 'off',
  autoTrade: mode !== 'off' && autoTrade,
  mode,
  reason: reasonFor(mode),
} as const;
