import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertEncryptionKeySecurity } from '../utils/crypto';
import { assertEnvironmentIsolation } from '../config/environmentGuard';
import {
  tryAcquireAdvisoryLock,
  releaseAdvisoryLock,
  WORKER_ADVISORY_LOCK_KEY,
  type CrossProcessWorkerHeartbeat,
} from '../services/workerLock.service';
import { monitoringService } from '../services/monitoring.service';
import { recordStabilityEvent, summarizeStabilityLog } from '../services/stabilityLog.service';
import sequelize from '../config/database';

describe('Etapa 3.1 — Cifrado AES-256-GCM, Aislamiento Staging, Locks Anti-Duplicados y Watchdog Cross-Process', () => {
  const tmpDirs: string[] = [];

  beforeEach(() => {
    jest.restoreAllMocks();
    monitoringService.resetForTest();
  });

  afterEach(() => {
    monitoringService.resetForTest();
    jest.restoreAllMocks();
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('audita ENCRYPTION_KEY rechazando claves ausentes, cortas o placeholders en staging/producción', () => {
    expect(() =>
      assertEncryptionKeySecurity({ NODE_ENV: 'production', ORION_ENV: 'staging' } as any)
    ).toThrow('obligatorio');

    expect(() =>
      assertEncryptionKeySecurity({
        NODE_ENV: 'production',
        ORION_ENV: 'staging',
        ENCRYPTION_KEY: 'too-short-key',
      } as any)
    ).toThrow('al menos 32');

    expect(() =>
      assertEncryptionKeySecurity({
        NODE_ENV: 'production',
        ORION_ENV: 'staging',
        ENCRYPTION_KEY: 'orion-docker-local-encryption-key-32b',
      } as any)
    ).toThrow('placeholder');

    const strongKey = 'a9f3e7b1c4d82065f1a9c3e7b2d40689a1c3e5f7091b2d4f6a8c0e2b4d6f8a01';
    expect(
      assertEncryptionKeySecurity({
        NODE_ENV: 'production',
        ORION_ENV: 'staging',
        ENCRYPTION_KEY: strongKey,
      } as any)
    ).toEqual({ ok: true, source: 'ENCRYPTION_KEY' });
  });

  it('impide arrancar ORION_ENV=staging con PAPER_TRADING=false o apuntando al host de BD de producción', () => {
    const strongKey = 'a9f3e7b1c4d82065f1a9c3e7b2d40689a1c3e5f7091b2d4f6a8c0e2b4d6f8a01';

    expect(() =>
      assertEnvironmentIsolation({
        NODE_ENV: 'production',
        ORION_ENV: 'staging',
        PAPER_TRADING: 'false',
        ENCRYPTION_KEY: strongKey,
        JWT_SECRET: strongKey,
      } as any)
    ).toThrow('ORION_ENV=staging exige PAPER_TRADING=true');

    expect(() =>
      assertEnvironmentIsolation({
        NODE_ENV: 'production',
        ORION_ENV: 'staging',
        PAPER_TRADING: 'true',
        PRODUCTION_DB_HOST_GUARD: 'prod-orion.neon.tech',
        DATABASE_URL: 'postgresql://user:pass@prod-orion.neon.tech/orion',
        ENCRYPTION_KEY: strongKey,
        JWT_SECRET: strongKey,
      } as any)
    ).toThrow('host de producción protegido');

    const ok = assertEnvironmentIsolation({
      NODE_ENV: 'production',
      ORION_ENV: 'staging',
      PAPER_TRADING: 'true',
      PRODUCTION_DB_HOST_GUARD: 'prod-orion.neon.tech',
      DATABASE_URL: 'postgresql://user:pass@staging-orion.neon.tech/orion_staging',
      ENCRYPTION_KEY: strongKey,
      JWT_SECRET: strongKey,
    } as any);
    expect(ok).toEqual({ stage: 'staging', paperTrading: true, realTradingAllowed: false });
  });

  it('evita Workers y schedulers duplicados usando PostgreSQL Advisory Lock', async () => {
    const querySpy = jest
      .spyOn(sequelize, 'query')
      .mockResolvedValueOnce([{ locked: true }] as any)
      .mockResolvedValueOnce([{ locked: false }] as any)
      .mockResolvedValueOnce([{ pg_advisory_unlock: true }] as any);

    const first = await tryAcquireAdvisoryLock(WORKER_ADVISORY_LOCK_KEY);
    const second = await tryAcquireAdvisoryLock(WORKER_ADVISORY_LOCK_KEY);
    await releaseAdvisoryLock(WORKER_ADVISORY_LOCK_KEY);

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(querySpy).toHaveBeenCalledWith(
      'SELECT pg_try_advisory_lock($1) AS locked',
      expect.objectContaining({ bind: [WORKER_ADVISORY_LOCK_KEY] })
    );
  });

  it('Watchdog cross-process detecta un Worker congelado/caído desde orion-api mediante latido vencido en PostgreSQL', async () => {
    const staleHb: CrossProcessWorkerHeartbeat = {
      instanceId: 'vps-staging-9999',
      pid: 9999,
      host: 'vps-staging',
      stage: 'staging',
      startedAt: new Date(Date.now() - 3600_000).toISOString(),
      lastCycleAt: new Date(Date.now() - 240_000).toISOString(), // 4 min sin latido
      cycleCount: 120,
      cycleDurationMs: 45,
      activeStrategies: 2,
      openPositions: 1,
      wsConnected: true,
      lastBackupAt: null,
      lastBackupStatus: 'ok',
    };

    const res = await monitoringService.checkCrossProcessWorkerHeartbeat(
      120_000,
      Date.now(),
      async () => staleHb
    );

    expect(res.stalled).toBe(true);
    expect(res.ageMs).toBeGreaterThan(120_000);
    const snap = monitoringService.getSnapshot();
    expect(snap.worker.stalled).toBe(true);
    expect(
      snap.recentAlerts.some(
        (a) => a.code === 'WORKER_HEARTBEAT_STALE' && a.severity === 'critical'
      )
    ).toBe(true);
  });

  it('StabilityLog registra eventos JSONL y genera resumen preciso para la prueba de 24-72h', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-stab-'));
    tmpDirs.push(tmpDir);
    const file = path.join(tmpDir, 'stability_events.jsonl');

    recordStabilityEvent({ type: 'worker.started', ok: true, message: 'Inicio staging' }, file);
    recordStabilityEvent({ type: 'worker.cycle', ok: true, message: 'Ciclo #1' }, file);
    recordStabilityEvent({ type: 'worker.duplicate_blocked', ok: true, message: 'Duplicado bloqueado' }, file);
    recordStabilityEvent({ type: 'backup.ok', ok: true, message: 'Backup cifrado OK' }, file);
    recordStabilityEvent({ type: 'worker.error', ok: false, message: 'Microcorte DNS' }, file);

    const summary = summarizeStabilityLog(file);
    expect(summary.totalEvents).toBe(5);
    expect(summary.duplicateWorkersBlocked).toBe(1);
    expect(summary.backupsOk).toBe(1);
    expect(summary.errorEvents).toBe(1);
    expect(summary.countsByType['worker.started']).toBe(1);
  });
});
