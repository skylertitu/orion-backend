import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import '../config/loadEnv';
import sequelize from '../config/database';
import { logger } from '../utils/logger';
import { decryptSecret, encryptSecret } from '../utils/crypto';
import { monitoringService } from '../services/monitoring.service';
import {
  withBackupAdvisoryLock,
} from '../services/workerLock.service';
import { recordStabilityEvent } from '../services/stabilityLog.service';

const BACKUP_DIR = path.resolve(__dirname, '../../backups');

export const TABLES_TO_BACKUP = [
  'users',
  'broker_accounts',
  'strategies',
  'signals',
  'trades',
  'indicators',
  'indicator_blocks',
  'wallets',
  'wallet_nonces',
  'wallet_transfers',
  'plan_requests',
  'risk_settings',
  'system_controls',
  'integration_secrets',
  'SequelizeMeta',
] as const;

const TABLE_PK_MAP: Record<string, string> = {
  indicator_blocks: 'sourceHash',
  SequelizeMeta: 'name',
};

export function primaryKeyForTable(table: string): string {
  return TABLE_PK_MAP[table] || 'id';
}

export async function createDatabaseBackup(): Promise<string> {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `backup_${timestamp}.json`;
  const filepath = path.join(BACKUP_DIR, filename);

  const backupData: Record<string, unknown[]> = {};

  for (const table of TABLES_TO_BACKUP) {
    try {
      const [rows] = await sequelize.query(`SELECT * FROM "${table}"`);
      backupData[table] = rows as unknown[];
      logger.info(`[db:backup] Tabla "${table}": ${(rows as unknown[]).length} registros respaldados.`);
    } catch (err: any) {
      logger.warn(`[db:backup] No se pudo respaldar tabla "${table}" (quizás no existe aún): ${err.message}`);
    }
  }

  const payload = {
    createdAt: new Date().toISOString(),
    databaseUrl: process.env.DATABASE_URL ? '[REDACTED]' : undefined,
    tables: backupData,
  };

  fs.writeFileSync(filepath, JSON.stringify(payload, null, 2), 'utf-8');
  logger.info(`[db:backup] Respaldo completado exitosamente en: ${filepath}`);
  return filepath;
}

export async function restoreDatabaseBackup(filepath: string): Promise<void> {
  if (!fs.existsSync(filepath)) {
    throw new Error(`Archivo de respaldo no encontrado: ${filepath}`);
  }

  const content = fs.readFileSync(filepath, 'utf-8');
  const backup = JSON.parse(content);
  const tables = backup.tables || {};

  logger.info(`[db:restore] Restaurando datos desde: ${filepath}`);

  for (const [table, rows] of Object.entries(tables)) {
    if (!Array.isArray(rows) || rows.length === 0) continue;

    logger.info(`[db:restore] Restaurando ${rows.length} registros en "${table}"...`);
    const pkCol = primaryKeyForTable(table);
    for (const row of rows as Record<string, unknown>[]) {
      const keys = Object.keys(row);
      const values = Object.values(row);
      const cols = keys.map((k) => `"${k}"`).join(', ');
      const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
      const updateSet = keys.filter((k) => k !== pkCol).map((k) => `"${k}" = EXCLUDED."${k}"`).join(', ');

      const query = updateSet
        ? `INSERT INTO "${table}" (${cols}) VALUES (${placeholders}) ON CONFLICT ("${pkCol}") DO UPDATE SET ${updateSet}`
        : `INSERT INTO "${table}" (${cols}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

      try {
        await sequelize.query(query, { bind: values });
      } catch (err: any) {
        logger.warn(`[db:restore] Error insertando fila en "${table}": ${err.message}`);
      }
    }

    // VAL-05: Sincronizar secuencia SERIAL tras restaurar IDs explícitos (evita colisión duplicate key)
    if (pkCol === 'id' && !['risk_settings', 'system_controls', 'integration_secrets'].includes(table)) {
      try {
        await sequelize.query(
          `SELECT setval(pg_get_serial_sequence('"${table}"', 'id'), COALESCE((SELECT MAX("id") FROM "${table}"), 1), true)`
        );
      } catch (seqErr: any) {
        logger.warn(`[db:restore] No se pudo sincronizar secuencia en "${table}": ${seqErr.message}`);
      }
    }
  }

  logger.info('[db:restore] Restauración finalizada.');
}

interface EncryptedBackupEnvelope {
  format: 'orion-encrypted-backup-v1';
  createdAt: string;
  sha256: string;
  tablesCount: number;
  cipherText: string;
}

/**
 * Elimina respaldos antiguos manteniendo los últimos `keepCount` archivos.
 */
export function pruneOldBackups(keepCount = 14, dir = BACKUP_DIR): { removed: string[]; kept: number } {
  if (!fs.existsSync(dir)) return { removed: [], kept: 0 };
  const limit = Math.max(1, Math.floor(keepCount));
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^backup_.*\.(json|orion\.enc)$/.test(f))
    .map((name) => {
      const fullPath = path.join(dir, name);
      const stat = fs.statSync(fullPath);
      return { name, fullPath, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const toDelete = files.slice(limit);
  const removed: string[] = [];
  for (const item of toDelete) {
    try {
      fs.unlinkSync(item.fullPath);
      removed.push(item.name);
    } catch (err: any) {
      logger.warn(`[db:backup] No se pudo depurar respaldo antiguo ${item.name}: ${err?.message || err}`);
    }
  }
  if (removed.length > 0) {
    logger.info(`[db:backup] Retención aplicada: ${removed.length} respaldos antiguos eliminados.`);
  }
  return { removed, kept: Math.min(files.length, limit) };
}

/**
 * Crea un respaldo cifrado en reposo (AES-256-GCM + checksum SHA-256) de las 14 tablas
 * y aplica política de retención automática.
 */
export async function createEncryptedBackup(
  keepCount = parseInt(process.env.BACKUP_RETENTION_COUNT || '14', 10),
  dir = BACKUP_DIR
): Promise<string> {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const backupData: Record<string, unknown[]> = {};
  for (const table of TABLES_TO_BACKUP) {
    try {
      const [rows] = await sequelize.query(`SELECT * FROM "${table}"`);
      backupData[table] = rows as unknown[];
    } catch (err: any) {
      logger.warn(`[db:backup:enc] Tabla "${table}" omitida: ${err.message}`);
    }
  }

  const createdAt = new Date().toISOString();
  const plainJson = JSON.stringify({
    createdAt,
    tables: backupData,
  });
  const sha256 = crypto.createHash('sha256').update(plainJson, 'utf8').digest('hex');
  const envelope: EncryptedBackupEnvelope = {
    format: 'orion-encrypted-backup-v1',
    createdAt,
    sha256,
    tablesCount: Object.keys(backupData).length,
    cipherText: encryptSecret(plainJson),
  };

  const timestamp = createdAt.replace(/[:.]/g, '-');
  const filepath = path.join(dir, `backup_${timestamp}.orion.enc`);
  fs.writeFileSync(filepath, JSON.stringify(envelope, null, 2), 'utf-8');

  pruneOldBackups(keepCount, dir);
  monitoringService.recordBackupResult(true, filepath);
  logger.info(`[db:backup:enc] Respaldo cifrado completado en: ${filepath}`);

  // Replicación externa fuera del VPS (S3/R2/B2/MinIO y/o directorio espejo externo)
  await replicateBackupExternally(filepath);

  return filepath;
}

export interface ExternalReplicationResult {
  configured: boolean;
  s3Uploaded: boolean;
  mirrorCopied: boolean;
  targets: string[];
  errors: string[];
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Sube un archivo de respaldo ya cifrado (.orion.enc) a cualquier bucket S3-compatible
 * (Cloudflare R2, AWS S3, Backblaze B2, MinIO, DigitalOcean Spaces) usando AWS SigV4
 * sin añadir dependencias externas.
 */
export async function uploadBackupToS3(
  filepath: string,
  env = process.env
): Promise<{ url: string; status: number }> {
  const endpoint = (env.BACKUP_S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  const bucket = (env.BACKUP_S3_BUCKET || '').trim();
  const region = (env.BACKUP_S3_REGION || 'auto').trim();
  const accessKeyId = (env.BACKUP_S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (env.BACKUP_S3_SECRET_ACCESS_KEY || '').trim();
  const prefix = (env.BACKUP_S3_PREFIX || 'orion-backups').trim().replace(/^\/+|\/+$/g, '');

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error('Configuración S3 incompleta (requiere BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY).');
  }

  const body = fs.readFileSync(filepath);
  const filename = path.basename(filepath);
  const objectKey = prefix ? `${prefix}/${filename}` : filename;
  const parsedEndpoint = new URL(endpoint);
  const canonicalUri = `/${bucket}/${objectKey.split('/').map(encodeURIComponent).join('/')}`;
  const targetUrl = `${parsedEndpoint.origin}${canonicalUri}`;

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const host = parsedEndpoint.host;

  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(targetUrl, {
      method: 'PUT',
      headers: {
        Host: host,
        'Content-Type': 'application/octet-stream',
        'x-amz-date': amzDate,
        'x-amz-content-sha256': payloadHash,
        Authorization: authorization,
      },
      body,
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} subiendo backup a S3: ${detail.slice(0, 200)}`);
    }
    return { url: targetUrl, status: res.status };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Replica el respaldo cifrado fuera del VPS local hacia S3/R2/B2/MinIO y/o un directorio
 * externo montado (BACKUP_MIRROR_DIR, ej. rclone/NFS/NAS).
 */
export async function replicateBackupExternally(
  filepath: string,
  env = process.env
): Promise<ExternalReplicationResult> {
  const s3Configured = Boolean(
    env.BACKUP_S3_ENDPOINT?.trim() &&
      env.BACKUP_S3_BUCKET?.trim() &&
      env.BACKUP_S3_ACCESS_KEY_ID?.trim() &&
      env.BACKUP_S3_SECRET_ACCESS_KEY?.trim()
  );
  const mirrorDir = (env.BACKUP_MIRROR_DIR || '').trim();
  const configured = s3Configured || Boolean(mirrorDir);

  const result: ExternalReplicationResult = {
    configured,
    s3Uploaded: false,
    mirrorCopied: false,
    targets: [],
    errors: [],
  };

  if (!configured) {
    logger.warn(
      '[db:backup:remote] Respaldo externo fuera del VPS no configurado (define BACKUP_S3_* o BACKUP_MIRROR_DIR).'
    );
    return result;
  }

  if (mirrorDir) {
    try {
      if (!fs.existsSync(mirrorDir)) {
        fs.mkdirSync(mirrorDir, { recursive: true });
      }
      const dest = path.join(mirrorDir, path.basename(filepath));
      fs.copyFileSync(filepath, dest);
      result.mirrorCopied = true;
      result.targets.push(dest);
      logger.info(`[db:backup:remote] Respaldo replicado en espejo externo: ${dest}`);
    } catch (err: any) {
      const msg = `Error replicando en BACKUP_MIRROR_DIR: ${err?.message || err}`;
      result.errors.push(msg);
      logger.error(`[db:backup:remote] ${msg}`);
    }
  }

  if (s3Configured) {
    try {
      const uploaded = await uploadBackupToS3(filepath, env);
      result.s3Uploaded = true;
      result.targets.push(uploaded.url);
      logger.info(`[db:backup:remote] Respaldo cifrado subido a objeto S3/R2: ${uploaded.url}`);
    } catch (err: any) {
      const msg = `Error subiendo respaldo a S3/R2: ${err?.message || err}`;
      result.errors.push(msg);
      logger.error(`[db:backup:remote] ${msg}`);
    }
  }

  if (result.errors.length > 0) {
    recordStabilityEvent({
      type: 'backup.remote_failed',
      ok: false,
      message: result.errors.join(' | '),
      meta: { filepath, targets: result.targets },
    });
    await monitoringService.emitOpsAlert({
      severity: 'critical',
      code: 'BACKUP_REMOTE_FAILED',
      title: 'Fallo replicando backup fuera del VPS',
      message: result.errors.join(' | '),
      meta: { filepath },
    });
  } else if (result.targets.length > 0) {
    recordStabilityEvent({
      type: 'backup.remote_ok',
      ok: true,
      message: `Respaldo cifrado replicado fuera del VPS (${result.targets.length} destino/s)`,
      meta: { filepath, targets: result.targets },
    });
  }

  return result;
}

/**
 * Descifra, verifica integridad SHA-256 y restaura un respaldo `.orion.enc`.
 */
export async function restoreEncryptedBackup(filepath: string): Promise<void> {
  if (!fs.existsSync(filepath)) {
    throw new Error(`Archivo de respaldo cifrado no encontrado: ${filepath}`);
  }
  const raw = fs.readFileSync(filepath, 'utf-8');
  const envelope = JSON.parse(raw) as EncryptedBackupEnvelope;
  if (envelope.format !== 'orion-encrypted-backup-v1' || !envelope.cipherText || !envelope.sha256) {
    throw new Error('Formato de respaldo cifrado inválido');
  }

  const plainJson = decryptSecret(envelope.cipherText);
  const actualHash = crypto.createHash('sha256').update(plainJson, 'utf8').digest('hex');
  if (actualHash !== envelope.sha256) {
    throw new Error('Integridad comprometida: checksum SHA-256 no coincide');
  }

  const tempJson = `${filepath}.tmp.restore.json`;
  fs.writeFileSync(tempJson, plainJson, 'utf-8');
  try {
    await restoreDatabaseBackup(tempJson);
  } finally {
    try {
      fs.unlinkSync(tempJson);
    } catch {
      /* ignore */
    }
  }
}

let autoBackupTimer: ReturnType<typeof setInterval> | null = null;

export function startAutoBackupScheduler(): void {
  stopAutoBackupScheduler();
  const hours = Math.max(1, parseInt(process.env.AUTO_BACKUP_INTERVAL_HOURS || '24', 10));
  const keepCount = Math.max(1, parseInt(process.env.BACKUP_RETENTION_COUNT || '14', 10));
  const intervalMs = hours * 60 * 60 * 1000;

  const runOnce = async () => {
    const lockRun = await withBackupAdvisoryLock(async () => {
      try {
        await createEncryptedBackup(keepCount);
      } catch (err: any) {
        const msg = err?.message || String(err);
        monitoringService.recordBackupResult(false, undefined, msg);
        logger.error(`[db:backup:auto] Fallo en respaldo automático: ${msg}`);
      }
    });
    if (!lockRun.acquired) {
      logger.warn('[db:backup:auto] Otro respaldo ya está en curso (advisory lock activo); se omite ejecución duplicada.');
    }
  };

  logger.info(`[db:backup:auto] Programado cada ${hours}h (retención: ${keepCount} archivos cifrados).`);
  autoBackupTimer = setInterval(() => void runOnce(), intervalMs);
  autoBackupTimer.unref?.();
}

export function stopAutoBackupScheduler(): void {
  if (autoBackupTimer) {
    clearInterval(autoBackupTimer);
    autoBackupTimer = null;
  }
}

async function main() {
  const action = process.argv[2] || 'create';
  try {
    await sequelize.authenticate();
    logger.info('[db:backup] Conectado a la base de datos.');

    if (action === 'restore') {
      const target = process.argv[3];
      if (!target) {
        throw new Error('Debes indicar la ruta del archivo de respaldo: npm run db:restore <ruta_archivo>');
      }
      if (target.endsWith('.orion.enc')) {
        await restoreEncryptedBackup(target);
      } else {
        await restoreDatabaseBackup(target);
      }
    } else if (action === 'encrypted') {
      await createEncryptedBackup();
    } else if (action === 'prune') {
      const keep = parseInt(process.argv[3] || process.env.BACKUP_RETENTION_COUNT || '14', 10);
      pruneOldBackups(keep);
    } else {
      await createDatabaseBackup();
    }
  } catch (err: any) {
    logger.error(`[db:backup] Error en operación: ${err.message}`);
    process.exit(1);
  } finally {
    await sequelize.close();
  }
}

if (require.main === module) {
  void main();
}
