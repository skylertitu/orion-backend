import crypto from 'crypto';
import { logger } from './logger';

const ALGO = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;

const WEAK_KEY_PATTERNS = [
  'changeme',
  'orion-docker-local',
  'default',
  'secret',
  'password',
  '123456',
  'example',
  'test-key',
];

/**
 * Audita y valida la fortaleza de ENCRYPTION_KEY en staging/producción.
 * Lanza error en arranque si falta, tiene < 32 caracteres o coincide con placeholders conocidos.
 */
export function assertEncryptionKeySecurity(env = process.env): { ok: true; source: 'ENCRYPTION_KEY' | 'JWT_SECRET_DEV' } {
  const dedicated = (env.ENCRYPTION_KEY || '').trim();
  const isProdLike = env.NODE_ENV === 'production' || env.ORION_ENV === 'staging' || env.ORION_ENV === 'production';

  if (isProdLike) {
    if (!dedicated) {
      throw new Error('ENCRYPTION_KEY es obligatorio en staging y producción (mínimo 32 caracteres aleatorios).');
    }
    if (dedicated.length < 32) {
      throw new Error(`ENCRYPTION_KEY demasiado corta (${dedicated.length} chars). Se requieren al menos 32 caracteres.`);
    }
    const lower = dedicated.toLowerCase();
    for (const pattern of WEAK_KEY_PATTERNS) {
      if (lower.includes(pattern)) {
        throw new Error(`ENCRYPTION_KEY contiene un patrón inseguro/placeholder ("${pattern}"). Genera una clave aleatoria con openssl rand -hex 32.`);
      }
    }
    return { ok: true, source: 'ENCRYPTION_KEY' };
  }

  if (dedicated) return { ok: true, source: 'ENCRYPTION_KEY' };
  if ((env.JWT_SECRET || '').trim()) return { ok: true, source: 'JWT_SECRET_DEV' };
  throw new Error('ENCRYPTION_KEY es requerido para cifrar credenciales');
}

function getEncryptionKey(): Buffer {
  const dedicated = (process.env.ENCRYPTION_KEY || '').trim();
  if (dedicated) {
    return crypto.createHash('sha256').update(dedicated).digest();
  }
  if (process.env.NODE_ENV === 'production' || process.env.ORION_ENV === 'staging' || process.env.ORION_ENV === 'production') {
    throw new Error('ENCRYPTION_KEY es obligatorio en staging/producción');
  }
  const fallback = (process.env.JWT_SECRET || '').trim();
  if (!fallback) {
    throw new Error('ENCRYPTION_KEY es requerido para cifrar credenciales');
  }
  logger.warn('[crypto] ENCRYPTION_KEY no está definido; se usa JWT_SECRET solo en desarrollo');
  return crypto.createHash('sha256').update(fallback).digest();
}

export function encryptSecret(plainText: string): string {
  if (!plainText) return '';
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

export function decryptSecret(payload: string): string {
  if (!payload) return '';
  const key = getEncryptionKey();
  const buf = Buffer.from(payload, 'base64');
  const iv = buf.subarray(0, IV_LENGTH);
  const tag = buf.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const encrypted = buf.subarray(IV_LENGTH + TAG_LENGTH);
  const decipher = crypto.createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

export function isEncryptedPayload(value: string): boolean {
  if (!value) return false;
  try {
    const buf = Buffer.from(value, 'base64');
    return buf.length > IV_LENGTH + TAG_LENGTH;
  } catch {
    return false;
  }
}
