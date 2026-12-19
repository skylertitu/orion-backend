import { logger } from '../utils/logger';
import { readWorkerHeartbeat, type CrossProcessWorkerHeartbeat } from './workerLock.service';
import { recordStabilityEvent } from './stabilityLog.service';
import { getOrionStage } from '../config/environmentGuard';

export type OpsAlertSeverity = 'info' | 'warning' | 'critical';

export interface OpsAlert {
  id: string;
  at: string;
  severity: OpsAlertSeverity;
  code: string;
  title: string;
  message: string;
  meta?: Record<string, unknown>;
}

export interface MonitoringSnapshot {
  startedAt: string;
  uptimeSeconds: number;
  memory: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
  };
  worker: {
    cycles: number;
    errors: number;
    consecutiveErrors: number;
    lastCycleAt: string | null;
    lastCycleDurationMs: number | null;
    reconciledClosedTotal: number;
    pendingResolvedTotal: number;
    stalled: boolean;
  };
  backup: {
    lastBackupAt: string | null;
    lastBackupPath: string | null;
    lastBackupStatus: 'never' | 'ok' | 'failed';
    lastBackupError: string | null;
  };
  recentAlerts: OpsAlert[];
}

const MAX_ALERTS = 50;

class MonitoringService {
  private readonly startedAt = new Date().toISOString();
  private readonly startMs = Date.now();
  private workerCycles = 0;
  private workerErrors = 0;
  private consecutiveWorkerErrors = 0;
  private lastWorkerCycleAt: string | null = null;
  private lastWorkerCycleMs = 0;
  private lastCycleDurationMs: number | null = null;
  private reconciledClosedTotal = 0;
  private pendingResolvedTotal = 0;
  private workerStalled = false;

  private lastBackupAt: string | null = null;
  private lastBackupPath: string | null = null;
  private lastBackupStatus: 'never' | 'ok' | 'failed' = 'never';
  private lastBackupError: string | null = null;

  private alerts: OpsAlert[] = [];
  private alertSeq = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private externalWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  private externalWorkerStalled = false;

  recordWorkerCycle(durationMs: number): void {
    this.workerCycles++;
    this.consecutiveWorkerErrors = 0;
    this.workerStalled = false;
    this.lastWorkerCycleMs = Date.now();
    this.lastWorkerCycleAt = new Date(this.lastWorkerCycleMs).toISOString();
    this.lastCycleDurationMs = Math.max(0, Math.round(durationMs));
  }

  recordWorkerError(message: string): void {
    this.workerErrors++;
    this.consecutiveWorkerErrors++;
    recordStabilityEvent({ type: 'worker.error', ok: false, message });
    if (this.consecutiveWorkerErrors >= 3) {
      void this.emitOpsAlert({
        severity: 'critical',
        code: 'WORKER_CONSECUTIVE_ERRORS',
        title: 'Errores consecutivos en TradingWorker 24/7',
        message: `${this.consecutiveWorkerErrors} ciclos consecutivos con error: ${message}`,
      });
    }
  }

  recordReconciliation(reconciledClosed: number, pendingResolved: number): void {
    this.reconciledClosedTotal += reconciledClosed;
    this.pendingResolvedTotal += pendingResolved;
    if (pendingResolved > 0) {
      void this.emitOpsAlert({
        severity: 'warning',
        code: 'RECONCILED_PENDING_TRADES',
        title: 'Reconciliación de órdenes pendientes',
        message: `Se resolvieron ${pendingResolved} operaciones pending huérfanas y ${reconciledClosed} cierres externos.`,
        meta: { reconciledClosed, pendingResolved },
      });
    }
  }

  recordBackupResult(ok: boolean, filepath?: string, error?: string): void {
    this.lastBackupAt = new Date().toISOString();
    if (ok) {
      this.lastBackupStatus = 'ok';
      this.lastBackupPath = filepath || null;
      this.lastBackupError = null;
      recordStabilityEvent({
        type: 'backup.ok',
        ok: true,
        message: 'Respaldo cifrado completado',
        meta: { filepath },
      });
    } else {
      this.lastBackupStatus = 'failed';
      this.lastBackupError = error || 'Error desconocido en backup';
      recordStabilityEvent({
        type: 'backup.failed',
        ok: false,
        message: this.lastBackupError,
      });
      void this.emitOpsAlert({
        severity: 'critical',
        code: 'BACKUP_FAILED',
        title: 'Fallo en respaldo automático de PostgreSQL',
        message: this.lastBackupError,
      });
    }
  }

  async emitOpsAlert(input: {
    severity: OpsAlertSeverity;
    code: string;
    title: string;
    message: string;
    meta?: Record<string, unknown>;
  }): Promise<OpsAlert> {
    const alert: OpsAlert = {
      id: `ops_${Date.now()}_${++this.alertSeq}`,
      at: new Date().toISOString(),
      ...input,
    };

    this.alerts.push(alert);
    if (this.alerts.length > MAX_ALERTS) {
      this.alerts = this.alerts.slice(-MAX_ALERTS);
    }

    const logPayload = {
      opsAlert: true,
      code: alert.code,
      severity: alert.severity,
      title: alert.title,
      ...(alert.meta || {}),
    };
    if (alert.severity === 'critical') {
      logger.error(`[OPS_ALERT] ${alert.title}: ${alert.message}`, logPayload);
    } else if (alert.severity === 'warning') {
      logger.warn(`[OPS_ALERT] ${alert.title}: ${alert.message}`, logPayload);
    } else {
      logger.info(`[OPS_ALERT] ${alert.title}: ${alert.message}`, logPayload);
    }

    const webhookUrl = (process.env.OPS_ALERT_WEBHOOK_URL || '').trim();
    if (webhookUrl && process.env.NODE_ENV !== 'test') {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            service: 'orion-backend',
            stage: getOrionStage(),
            ...alert,
            content: `[ORION:${getOrionStage().toUpperCase()}][${alert.severity.toUpperCase()}] ${alert.title}: ${alert.message}`,
          }),
          signal: controller.signal,
        });
        clearTimeout(timer);
      } catch (err: any) {
        logger.warn(`[OPS_ALERT] No se pudo enviar alerta a OPS_ALERT_WEBHOOK_URL: ${err?.message || err}`);
      }
    }

    return alert;
  }

  checkWorkerStall(maxSilenceMs: number, nowMs = Date.now()): boolean {
    if (this.lastWorkerCycleMs === 0) return false;
    const elapsed = nowMs - this.lastWorkerCycleMs;
    if (elapsed > maxSilenceMs) {
      if (!this.workerStalled) {
        this.workerStalled = true;
        void this.emitOpsAlert({
          severity: 'critical',
          code: 'WORKER_STALLED',
          title: 'TradingWorker 24/7 sin latido',
          message: `El worker lleva ${Math.round(elapsed / 1000)}s sin completar un ciclo (umbral ${Math.round(maxSilenceMs / 1000)}s).`,
        });
      }
      return true;
    }
    this.workerStalled = false;
    return false;
  }

  startWatchdog(cycleMs: number, onStalled?: () => void): void {
    this.stopWatchdog();
    const maxSilenceMs = Math.max(cycleMs * 3, 90_000);
    const checkEveryMs = Math.max(cycleMs, 30_000);
    this.watchdogTimer = setInterval(() => {
      if (this.checkWorkerStall(maxSilenceMs)) {
        onStalled?.();
      }
    }, checkEveryMs);
    this.watchdogTimer.unref?.();
  }

  /**
   * Watchdog externo (cross-process): ejecutado desde orion-api para detectar
   * si el proceso autónomo orion-worker se colgó, murió o dejó de actualizar su latido en PostgreSQL.
   */
  async checkCrossProcessWorkerHeartbeat(
    maxSilenceMs = 120_000,
    nowMs = Date.now(),
    reader: () => Promise<CrossProcessWorkerHeartbeat | null> = readWorkerHeartbeat
  ): Promise<{ stalled: boolean; ageMs: number | null; heartbeat: CrossProcessWorkerHeartbeat | null }> {
    const hb = await reader();
    if (!hb) {
      return { stalled: false, ageMs: null, heartbeat: null };
    }
    const lastMs = new Date(hb.lastCycleAt).getTime();
    if (!Number.isFinite(lastMs)) {
      return { stalled: true, ageMs: null, heartbeat: hb };
    }
    const ageMs = Math.max(0, nowMs - lastMs);
    if (ageMs > maxSilenceMs) {
      if (!this.externalWorkerStalled) {
        this.externalWorkerStalled = true;
        this.workerStalled = true;
        const msg = `Latido cross-process de ${hb.instanceId} (pid=${hb.pid}) vencido hace ${Math.round(ageMs / 1000)}s (umbral ${Math.round(maxSilenceMs / 1000)}s).`;
        recordStabilityEvent({
          type: 'worker.stalled',
          ok: false,
          message: msg,
          meta: { instanceId: hb.instanceId, pid: hb.pid, ageMs },
        });
        await this.emitOpsAlert({
          severity: 'critical',
          code: 'WORKER_HEARTBEAT_STALE',
          title: 'Worker autónomo 24/7 bloqueado o caído',
          message: msg,
          meta: { instanceId: hb.instanceId, pid: hb.pid, lastCycleAt: hb.lastCycleAt },
        });
      }
      return { stalled: true, ageMs, heartbeat: hb };
    }
    if (this.externalWorkerStalled) {
      this.externalWorkerStalled = false;
      this.workerStalled = false;
      const recoveredMsg = `Worker ${hb.instanceId} (pid=${hb.pid}) recuperó latido cross-process (ciclo #${hb.cycleCount}, edad ${Math.round(ageMs / 1000)}s).`;
      recordStabilityEvent({
        type: 'worker.recovered',
        ok: true,
        message: recoveredMsg,
        meta: { instanceId: hb.instanceId, pid: hb.pid, cycleCount: hb.cycleCount },
      });
      await this.emitOpsAlert({
        severity: 'info',
        code: 'WORKER_RECOVERED',
        title: 'Worker autónomo 24/7 recuperado',
        message: recoveredMsg,
        meta: { instanceId: hb.instanceId, pid: hb.pid, lastCycleAt: hb.lastCycleAt },
      });
    } else {
      this.workerStalled = false;
    }
    return { stalled: false, ageMs, heartbeat: hb };
  }

  startExternalWorkerWatchdog(cycleMs: number): void {
    this.stopExternalWorkerWatchdog();
    const maxSilenceMs = Math.max(cycleMs * 3, 120_000);
    const checkEveryMs = Math.max(cycleMs, 45_000);
    // Verificación inmediata al iniciar/reiniciar la API (no esperar el primer intervalo)
    void this.checkCrossProcessWorkerHeartbeat(maxSilenceMs);
    this.externalWatchdogTimer = setInterval(() => {
      void this.checkCrossProcessWorkerHeartbeat(maxSilenceMs);
    }, checkEveryMs);
    this.externalWatchdogTimer.unref?.();
  }

  stopExternalWorkerWatchdog(): void {
    if (this.externalWatchdogTimer) {
      clearInterval(this.externalWatchdogTimer);
      this.externalWatchdogTimer = null;
    }
  }

  stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.stopExternalWorkerWatchdog();
  }

  getSnapshot(): MonitoringSnapshot {
    const mem = process.memoryUsage();
    return {
      startedAt: this.startedAt,
      uptimeSeconds: Math.round((Date.now() - this.startMs) / 1000),
      memory: {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
      },
      worker: {
        cycles: this.workerCycles,
        errors: this.workerErrors,
        consecutiveErrors: this.consecutiveWorkerErrors,
        lastCycleAt: this.lastWorkerCycleAt,
        lastCycleDurationMs: this.lastCycleDurationMs,
        reconciledClosedTotal: this.reconciledClosedTotal,
        pendingResolvedTotal: this.pendingResolvedTotal,
        stalled: this.workerStalled,
      },
      backup: {
        lastBackupAt: this.lastBackupAt,
        lastBackupPath: this.lastBackupPath,
        lastBackupStatus: this.lastBackupStatus,
        lastBackupError: this.lastBackupError,
      },
      recentAlerts: [...this.alerts].reverse().slice(0, 20),
    };
  }

  resetForTest(): void {
    this.workerCycles = 0;
    this.workerErrors = 0;
    this.consecutiveWorkerErrors = 0;
    this.lastWorkerCycleAt = null;
    this.lastWorkerCycleMs = 0;
    this.lastCycleDurationMs = null;
    this.reconciledClosedTotal = 0;
    this.pendingResolvedTotal = 0;
    this.workerStalled = false;
    this.lastBackupAt = null;
    this.lastBackupPath = null;
    this.lastBackupStatus = 'never';
    this.lastBackupError = null;
    this.alerts = [];
    this.externalWorkerStalled = false;
    this.stopWatchdog();
  }
}

export const monitoringService = new MonitoringService();
