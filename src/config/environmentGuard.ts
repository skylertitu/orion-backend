import { isPaperTradingForced } from '../engine/executionMode';
import { assertEncryptionKeySecurity } from '../utils/crypto';

export type OrionStage = 'development' | 'test' | 'staging' | 'production';

export function getOrionStage(env = process.env): OrionStage {
  const raw = (env.ORION_ENV || '').trim().toLowerCase();
  if (raw === 'staging' || raw === 'production' || raw === 'development' || raw === 'test') {
    return raw;
  }
  if (env.NODE_ENV === 'test') return 'test';
  if (env.NODE_ENV === 'production') return 'production';
  return 'development';
}

/**
 * Guardia estricta de aislamiento entre staging y producción:
 * 1. En ORION_ENV=staging, PAPER_TRADING=true es OBLIGATORIO (falla el arranque si se intenta dinero real).
 * 2. En staging y production, exige ENCRYPTION_KEY fuerte (>=32 chars, sin placeholders) y JWT_SECRET fuerte.
 * 3. En staging, rechaza la cadena de BD si contiene el marcador de producción definido en PRODUCTION_DB_HOST_GUARD.
 */
export function assertEnvironmentIsolation(env = process.env): {
  stage: OrionStage;
  paperTrading: boolean;
  realTradingAllowed: boolean;
} {
  const stage = getOrionStage(env);
  const paperTrading =
    env.PAPER_TRADING === 'true' ||
    env.FORCE_PAPER_TRADING === 'true' ||
    env.PAPER_MODE === 'true' ||
    (env === process.env && isPaperTradingForced());

  if (stage === 'staging' && !paperTrading) {
    throw new Error(
      '[Aislamiento Staging] ORION_ENV=staging exige PAPER_TRADING=true. Arranque abortado para impedir ejecución con dinero real.'
    );
  }

  if (stage === 'staging') {
    const prodGuard = (env.PRODUCTION_DB_HOST_GUARD || '').trim().toLowerCase();
    const dbUrl = (env.DATABASE_URL || env.DB_HOST || '').toLowerCase();
    if (prodGuard && dbUrl.includes(prodGuard)) {
      throw new Error(
        `[Aislamiento Staging] DATABASE_URL coincide con el host de producción protegido (${prodGuard}). Usa una BD staging separada.`
      );
    }
  }

  if (stage === 'staging' || stage === 'production') {
    assertEncryptionKeySecurity(env);
    const jwtSecret = (env.JWT_SECRET || '').trim();
    if (!jwtSecret || jwtSecret.length < 32) {
      throw new Error('JWT_SECRET debe tener al menos 32 caracteres aleatorios en staging/producción.');
    }
  }

  return {
    stage,
    paperTrading,
    realTradingAllowed: stage === 'production' && !paperTrading,
  };
}
