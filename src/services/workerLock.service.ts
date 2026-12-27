import os from 'os';
import { QueryTypes } from 'sequelize';
import sequelize from '../config/database';
import IntegrationSecret from '../models/IntegrationSecret';
import { workerLogger } from '../utils/logger';
import { getOrionStage } from '../config/environmentGuard';
import { recordStabilityEvent } from './stabilityLog.service';

// Llaves numéricas determinísticas para PostgreSQL pg_try_advisory_lock
export const WORKER_ADVISORY_LOCK_KEY = 74202601;
export const BACKUP_ADVISORY_LOCK_KEY = 74202602;
export const WORKER_HEARTBEAT_RECORD_ID = 'ops_worker_heartbeat';

export interface CrossProcessWorkerHeartbeat {
  instanceId: string;
  pid: number;
  host: string;
  stage: string;
  startedAt: string;
  lastCycleAt: string;
  cycleCount: number;
  cycleDurationMs: number;
  activeStrategies: number;
  openPositions: number;
  wsConnected: boolean;
  lastBackupAt: string | null;
  lastBackupStatus: string;
}

export interface DedicatedLockClient {
  connect(): Promise<void>;
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, any>> }>;
  end(): Promise<void>;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

const INSTANCE_ID = `${os.hostname()}-${process.pid}-${Date.now().toString(36)}`;

const activeDedicatedLocks = new Map<number, DedicatedLockClient>();
const lockLostHandlers = new Set<(lockKey: number, reason: string) => void>();
let workerLockHeld = false;
let workerLockKeepAliveTimer: ReturnType<typeof setInterval> | null = null;
let lastLockConnectionMode: 'dedicated_pg' | 'dedicated_neon_ws' | 'sequelize_test_fallback' | 'none' = 'none';

export function getWorkerInstanceId(): string {
  return INSTANCE_ID;
}

export function isWorkerLockHeld(): boolean {
  return workerLockHeld;
}

export function getWorkerLockDiagnostics(): {
  instanceId: string;
  held: boolean;
  mode: typeof lastLockConnectionMode;
  activeLockKeys: number[];
  usesPoolerUrl: boolean;
} {
  const url = resolveDirectLockUrl() || '';
  return {
    instanceId: INSTANCE_ID,
    held: workerLockHeld,
    mode: lastLockConnectionMode,
    activeLockKeys: [...activeDedicatedLocks.keys()],
    usesPoolerUrl: url.includes('-pooler.'),
  };
}

export function onWorkerLockLost(handler: (lockKey: number, reason: string) => void): () => void {
  lockLostHandlers.add(handler);
  return () => {
    lockLostHandlers.delete(handler);
  };
}

/**
 * Resuelve la URL de PostgreSQL para locks de sesión persistentes.
 * Prioriza DATABASE_DIRECT_URL. Si usa Neon con "-pooler.", deriva automáticamente
 * el host directo (sin "-pooler") porque PgBouncer en modo transacción no garantiza
 * persistencia de pg_try_advisory_lock entre consultas.
 */
export function resolveDirectLockUrl(env = process.env): string | null {
  const direct = env.DATABASE_DIRECT_URL?.trim();
  if (direct) return direct;

  const uri = env.DATABASE_URL?.trim();
  if (!uri) return null;

  if (uri.includes('neon.tech') && uri.includes('-pooler.')) {
    return uri.replace('-pooler.', '.');
  }
  return uri;
}

function buildDedicatedLockClient(): {
  client: DedicatedLockClient;
  mode: 'dedicated_pg' | 'dedicated_neon_ws';
} {
  const uri = resolveDirectLockUrl();
  const isNeon = Boolean(uri?.includes('neon.tech'));

  if (isNeon && uri) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ws = require('ws');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Client: NeonClient, neonConfig } = require('@neondatabase/serverless');
    neonConfig.webSocketConstructor = ws;
    return {
      client: new NeonClient({ connectionString: uri }) as DedicatedLockClient,
      mode: 'dedicated_neon_ws',
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Client: PgClient } = require('pg');

  if (uri) {
    let host = 'localhost';
    try {
      host = new URL(uri).hostname;
    } catch {
      /* ignore */
    }
    const isLocal = ['localhost', '127.0.0.1'].includes(host);
    const useSsl = process.env.DB_SSL === 'true' || !isLocal;
    return {
      client: new PgClient({
        connectionString: uri,
        keepAlive: true,
        keepAliveInitialDelayMillis: 15_000,
        connectionTimeoutMillis: 10_000,
        ssl: useSsl ? { require: true, rejectUnauthorized: false } : undefined,
      }) as unknown as DedicatedLockClient,
      mode: 'dedicated_pg',
    };
  }

  const host = process.env.DB_HOST || 'localhost';
  const isLocal = ['localhost', '127.0.0.1'].includes(host);
  const useSsl = process.env.DB_SSL === 'true' || !isLocal;
  return {
    client: new PgClient({
      database: process.env.DB_NAME || 'orion',
      user: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      host,
      port: parseInt(process.env.DB_PORT || '5432', 10),
      keepAlive: true,
      keepAliveInitialDelayMillis: 15_000,
      connectionTimeoutMillis: 10_000,
      ssl: useSsl ? { require: true, rejectUnauthorized: false } : undefined,
    }) as unknown as DedicatedLockClient,
    mode: 'dedicated_pg',
  };
}

function shouldUseSequelizeFallbackForUnitTest(): boolean {
  return process.env.NODE_ENV === 'test' && process.env.USE_DEDICATED_PG_LOCK !== 'true';
}

function handleDedicatedClientDisconnect(lockKey: number, client: DedicatedLockClient, reason: string): void {
  if (activeDedicatedLocks.get(lockKey) !== client) return;
  activeDedicatedLocks.delete(lockKey);

  if (lockKey === WORKER_ADVISORY_LOCK_KEY) {
    const wasHeld = workerLockHeld;
    workerLockHeld = false;
    stopWorkerLockKeepAlive();
    if (wasHeld) {
      workerLogger.error(
        `[WorkerLock] Conexión dedicada del advisory lock (${lockKey}) perdida (${reason}). Trading pausado hasta readquirir lock.`
      );
      recordStabilityEvent({
        type: 'worker.lock_lost',
        ok: false,
        message: `Conexión del advisory lock perdida: ${reason}`,
        meta: { lockKey, instanceId: INSTANCE_ID },
      });
      for (const cb of lockLostHandlers) {
        try {
          cb(lockKey, reason);
        } catch {
          /* ignore */
        }
      }
    }
  }
}

function stopWorkerLockKeepAlive(): void {
  if (workerLockKeepAliveTimer) {
    clearInterval(workerLockKeepAliveTimer);
    workerLockKeepAliveTimer = null;
  }
}

function startWorkerLockKeepAlive(): void {
  stopWorkerLockKeepAlive();
  const intervalMs = Math.max(10_000, parseInt(process.env.WORKER_LOCK_PING_MS || '20000', 10));
  workerLockKeepAliveTimer = setInterval(() => {
    void verifyWorkerLock();
  }, intervalMs);
  workerLockKeepAliveTimer.unref?.();
}

/**
 * Verifica que la sesión dedicada que sostiene el lock del Worker siga viva y dueña
 * del advisory lock en PostgreSQL (pg_locks). Si cayó, marca workerLockHeld=false.
 */
export async function verifyWorkerLock(): Promise<boolean> {
  if (shouldUseSequelizeFallbackForUnitTest()) {
    return workerLockHeld;
  }
  const client = activeDedicatedLocks.get(WORKER_ADVISORY_LOCK_KEY);
  if (!client || !workerLockHeld) {
    workerLockHeld = false;
    return false;
  }
  try {
    const res = await client.query(
      `SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory'
          AND pid = pg_backend_pid()
          AND granted = true
          AND ((classid::bigint << 32) | objid::bigint) = $1::bigint
      ) AS still_held`,
      [WORKER_ADVISORY_LOCK_KEY]
    );
    const stillHeld = Boolean(res.rows[0]?.still_held);
    if (!stillHeld) {
      handleDedicatedClientDisconnect(WORKER_ADVISORY_LOCK_KEY, client, 'lock no presente en pg_locks');
      try {
        await client.end();
      } catch {
        /* ignore */
      }
    }
    return stillHeld;
  } catch (err: any) {
    handleDedicatedClientDisconnect(
      WORKER_ADVISORY_LOCK_KEY,
      client,
      `fallo ping pg_locks: ${err?.message || err}`
    );
    try {
      await client.end();
    } catch {
      /* ignore */
    }
    return false;
  }
}

/**
 * Adquiere un Advisory Lock de sesión en PostgreSQL sobre una conexión dedicada y persistente.
 * - Impide dos Workers o dos schedulers de backup simultáneos en procesos separados.
 * - A diferencia de usar el pool de Sequelize (que cierra conexiones idle tras 10s),
 *   esta conexión permanece abierta toda la vida del Worker.
 * - Si el proceso muere abruptamente (SIGKILL/OOM), PostgreSQL cierra el socket y libera el lock.
 */
export async function tryAcquireAdvisoryLock(lockKey: number): Promise<boolean> {
  if (shouldUseSequelizeFallbackForUnitTest()) {
    try {
      const rows = (await sequelize.query('SELECT pg_try_advisory_lock($1) AS locked', {
        bind: [lockKey],
        type: QueryTypes.SELECT,
      })) as Array<{ locked: boolean }>;
      const acquired = Boolean(rows[0]?.locked);
      if (lockKey === WORKER_ADVISORY_LOCK_KEY) {
        workerLockHeld = acquired;
        lastLockConnectionMode = acquired ? 'sequelize_test_fallback' : 'none';
      }
      return acquired;
    } catch (err: any) {
      workerLogger.error(`[WorkerLock] Error adquiriendo advisory lock (${lockKey}): ${err?.message || err}`);
      return false;
    }
  }

  // Si ya tenemos una sesión dedicada activa para esta llave, verificarla antes de reabrir
  const existing = activeDedicatedLocks.get(lockKey);
  if (existing) {
    if (lockKey === WORKER_ADVISORY_LOCK_KEY) {
      const ok = await verifyWorkerLock();
      if (ok) return true;
    } else {
      return true;
    }
  }

  const directUrl = resolveDirectLockUrl();
  if (directUrl && directUrl.includes('-pooler.')) {
    workerLogger.warn(
      '[WorkerLock] ADVERTENCIA: Se detectó un host "-pooler." sin DATABASE_DIRECT_URL. PgBouncer en modo transacción puede invalidar advisory locks.'
    );
  }

  const { client, mode } = buildDedicatedLockClient();
  try {
    await client.connect();
    const res = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [lockKey]);
    const acquired = Boolean(res.rows[0]?.locked);

    if (!acquired) {
      try {
        await client.end();
      } catch {
        /* ignore */
      }
      if (lockKey === WORKER_ADVISORY_LOCK_KEY) {
        workerLockHeld = false;
      }
      return false;
    }

    activeDedicatedLocks.set(lockKey, client);
    client.on('error', (err: any) => {
      handleDedicatedClientDisconnect(lockKey, client, `pg client error: ${err?.message || err}`);
    });
    client.on('end', () => {
      handleDedicatedClientDisconnect(lockKey, client, 'pg client closed');
    });

    if (lockKey === WORKER_ADVISORY_LOCK_KEY) {
      workerLockHeld = true;
      lastLockConnectionMode = mode;
      startWorkerLockKeepAlive();
    }

    workerLogger.info(`[WorkerLock] Advisory lock (${lockKey}) adquirido en sesión dedicada (${mode}).`);
    return true;
  } catch (err: any) {
    try {
      await client.end();
    } catch {
      /* ignore */
    }
    workerLogger.error(`[WorkerLock] Error adquiriendo advisory lock dedicado (${lockKey}): ${err?.message || err}`);
    if (lockKey === WORKER_ADVISORY_LOCK_KEY) {
      workerLockHeld = false;
    }
    return false;
  }
}

/**
 * Asegura la tenencia del lock del Worker. Si la conexión de PostgreSQL se había perdido,
 * intenta readquirir el lock sobre una nueva sesión dedicada.
 */
export async function ensureWorkerLock(): Promise<{ held: boolean; reacquired: boolean }> {
  if (workerLockHeld) {
    const stillValid = await verifyWorkerLock();
    if (stillValid) {
      return { held: true, reacquired: false };
    }
  }
  const acquired = await tryAcquireAdvisoryLock(WORKER_ADVISORY_LOCK_KEY);
  if (acquired) {
    recordStabilityEvent({
      type: 'worker.lock_reacquired',
      ok: true,
      message: `Advisory lock (${WORKER_ADVISORY_LOCK_KEY}) readquirido tras reconexión a PostgreSQL.`,
      meta: { instanceId: INSTANCE_ID, mode: lastLockConnectionMode },
    });
    return { held: true, reacquired: true };
  }
  return { held: false, reacquired: false };
}

export async function releaseAdvisoryLock(lockKey: number): Promise<void> {
  if (shouldUseSequelizeFallbackForUnitTest()) {
    try {
      await sequelize.query('SELECT pg_advisory_unlock($1)', {
        bind: [lockKey],
        type: QueryTypes.SELECT,
      });
    } catch {
      /* ignore */
    } finally {
      if (lockKey === WORKER_ADVISORY_LOCK_KEY) {
        workerLockHeld = false;
      }
    }
    return;
  }

  const client = activeDedicatedLocks.get(lockKey);
  activeDedicatedLocks.delete(lockKey);

  if (lockKey === WORKER_ADVISORY_LOCK_KEY) {
    workerLockHeld = false;
    stopWorkerLockKeepAlive();
  }

  if (!client) return;

  try {
    await client.query('SELECT pg_advisory_unlock($1)', [lockKey]);
  } catch {
    /* ignore */
  }
  try {
    await client.end();
  } catch {
    /* ignore */
  }
}

/**
 * Ejecuta una operación exclusiva (ej. respaldo automático) protegida por una sesión dedicada
 * que garantiza lock + unlock en el mismo backend de PostgreSQL.
 */
export async function withBackupAdvisoryLock<T>(
  fn: () => Promise<T>
): Promise<{ acquired: boolean; result?: T }> {
  const acquired = await tryAcquireAdvisoryLock(BACKUP_ADVISORY_LOCK_KEY);
  if (!acquired) return { acquired: false };
  try {
    const result = await fn();
    return { acquired: true, result };
  } finally {
    await releaseAdvisoryLock(BACKUP_ADVISORY_LOCK_KEY);
  }
}

/**
 * Persiste el latido del Worker en PostgreSQL para que procesos externos (orion-api / orion-watchdog)
 * detecten bloqueos incluso si el proceso del Worker se congela o muere.
 */
export async function writeWorkerHeartbeat(
  payload: Omit<CrossProcessWorkerHeartbeat, 'instanceId' | 'pid' | 'host' | 'stage'>
): Promise<void> {
  try {
    const full: CrossProcessWorkerHeartbeat = {
      instanceId: INSTANCE_ID,
      pid: process.pid,
      host: os.hostname(),
      stage: getOrionStage(),
      ...payload,
    };
    await IntegrationSecret.upsert({
      id: WORKER_HEARTBEAT_RECORD_ID,
      secretEnc: JSON.stringify(full),
      updatedBy: null,
    });
  } catch (err: any) {
    workerLogger.warn(`[Heartbeat] No se pudo persistir latido del Worker: ${err?.message || err}`);
  }
}

export async function readWorkerHeartbeat(): Promise<CrossProcessWorkerHeartbeat | null> {
  try {
    const rec = await IntegrationSecret.findByPk(WORKER_HEARTBEAT_RECORD_ID);
    if (!rec?.secretEnc) return null;
    const parsed = JSON.parse(rec.secretEnc) as CrossProcessWorkerHeartbeat;
    if (!parsed || typeof parsed.lastCycleAt !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}
