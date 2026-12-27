import fs from 'fs';
import path from 'path';
import './config/loadEnv';
import sequelize from './config/database';
import './models';
import { logger } from './utils/logger';
import { assertEnvironmentIsolation } from './config/environmentGuard';
import { monitoringService } from './services/monitoring.service';
import { recordStabilityEvent } from './services/stabilityLog.service';

const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, '../logs');
const WATCHDOG_HEARTBEAT_FILE = path.join(LOG_DIR, 'watchdog_heartbeat.json');

export interface WatchdogProbeResult {
  apiHealthy: boolean;
  apiStatusCode: number | null;
  apiLatencyMs: number;
  workerStalled: boolean;
  workerHeartbeatAgeMs: number | null;
  workerInstanceId: string | null;
}

export class IndependentWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  private apiDown = false;
  private readonly checkIntervalMs: number;
  private readonly maxWorkerSilenceMs: number;
  private readonly apiHealthUrl: string;

  constructor(options?: {
    checkIntervalMs?: number;
    maxWorkerSilenceMs?: number;
    apiHealthUrl?: string;
  }) {
    const cycleSeconds = parseInt(process.env.WORKER_CYCLE_SECONDS || '30', 10);
    this.checkIntervalMs = Math.max(
      5_000,
      options?.checkIntervalMs ?? parseInt(process.env.WATCHDOG_INTERVAL_MS || '30000', 10)
    );
    this.maxWorkerSilenceMs = Math.max(
      cycleSeconds * 3 * 1000,
      options?.maxWorkerSilenceMs ?? parseInt(process.env.WATCHDOG_MAX_SILENCE_MS || '120000', 10)
    );
    this.apiHealthUrl =
      (options?.apiHealthUrl || process.env.API_HEALTH_URL || 'http://127.0.0.1:3008/api/health').trim();
  }

  async probeOnce(): Promise<WatchdogProbeResult> {
    // 1. Verificar API HTTP independientemente (detecta caída y recuperación tras reinicio)
    let apiHealthy = false;
    let apiStatusCode: number | null = null;
    const t0 = Date.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(this.apiHealthUrl, { signal: controller.signal });
      clearTimeout(timer);
      apiStatusCode = res.status;
      apiHealthy = res.ok;
    } catch {
      apiHealthy = false;
    }
    const apiLatencyMs = Date.now() - t0;

    if (!apiHealthy && !this.apiDown) {
      this.apiDown = true;
      const msg = `orion-api no responde en ${this.apiHealthUrl} (status=${apiStatusCode ?? 'ERR'}, ${apiLatencyMs}ms).`;
      recordStabilityEvent({
        type: 'api.down',
        ok: false,
        message: msg,
        meta: { apiHealthUrl: this.apiHealthUrl, statusCode: apiStatusCode, apiLatencyMs },
      });
      await monitoringService.emitOpsAlert({
        severity: 'critical',
        code: 'API_DOWN',
        title: 'API de Orion caída o reiniciando',
        message: msg,
        meta: { apiHealthUrl: this.apiHealthUrl, statusCode: apiStatusCode },
      });
    } else if (apiHealthy && this.apiDown) {
      this.apiDown = false;
      const msg = `orion-api recuperó salud en ${this.apiHealthUrl} (status=${apiStatusCode}, ${apiLatencyMs}ms).`;
      recordStabilityEvent({
        type: 'api.recovered',
        ok: true,
        message: msg,
        meta: { apiHealthUrl: this.apiHealthUrl, statusCode: apiStatusCode, apiLatencyMs },
      });
      await monitoringService.emitOpsAlert({
        severity: 'info',
        code: 'API_RECOVERED',
        title: 'API de Orion recuperada',
        message: msg,
        meta: { apiHealthUrl: this.apiHealthUrl, statusCode: apiStatusCode },
      });
    }

    // 2. Verificar latido del Worker directamente en PostgreSQL (funciona aunque orion-api esté caída)
    const workerCheck = await monitoringService.checkCrossProcessWorkerHeartbeat(this.maxWorkerSilenceMs);

    const result: WatchdogProbeResult = {
      apiHealthy,
      apiStatusCode,
      apiLatencyMs,
      workerStalled: workerCheck.stalled,
      workerHeartbeatAgeMs: workerCheck.ageMs,
      workerInstanceId: workerCheck.heartbeat?.instanceId ?? null,
    };

    try {
      if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
      fs.writeFileSync(
        WATCHDOG_HEARTBEAT_FILE,
        JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...result }),
        'utf-8'
      );
    } catch {
      /* ignore */
    }

    return result;
  }

  start(): void {
    this.stop();
    logger.info(
      `[Watchdog] Proceso independiente iniciado (interval=${Math.round(this.checkIntervalMs / 1000)}s, maxSilence=${Math.round(this.maxWorkerSilenceMs / 1000)}s, api=${this.apiHealthUrl}).`
    );
    void this.probeOnce();
    this.timer = setInterval(() => {
      void this.probeOnce();
    }, this.checkIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

async function bootstrapWatchdog() {
  try {
    const envStatus = assertEnvironmentIsolation();
    logger.info(`[Watchdog] Entorno verificado: stage=${envStatus.stage} paperTrading=${envStatus.paperTrading}`);
    await sequelize.authenticate();
    logger.info('[Watchdog] Conexión a PostgreSQL establecida.');

    const watchdog = new IndependentWatchdog();
    watchdog.start();

    const shutdown = async (signal: string) => {
      logger.info(`[Watchdog] Recibida señal ${signal}. Cerrando watchdog...`);
      watchdog.stop();
      try {
        await sequelize.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    };

    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    // Si el watchdog sufre un error fatal no manejado, salir con código 1 para que Docker/PM2 lo reinicie inmediatamente
    process.on('uncaughtException', (err) => {
      logger.error(`[Watchdog] UncaughtException fatal (saliendo para reinicio automático): ${err?.message || err}`);
      recordStabilityEvent({
        type: 'ops.alert',
        ok: false,
        message: `Watchdog crash (uncaughtException): ${err?.message || err}`,
      });
      process.exit(1);
    });
    process.on('unhandledRejection', (reason) => {
      logger.error(`[Watchdog] UnhandledRejection fatal (saliendo para reinicio automático): ${String(reason)}`);
      recordStabilityEvent({
        type: 'ops.alert',
        ok: false,
        message: `Watchdog crash (unhandledRejection): ${String(reason)}`,
      });
      process.exit(1);
    });
  } catch (err: any) {
    logger.error(`[Watchdog] Error crítico iniciando watchdog independiente: ${err?.message || err}`);
    process.exit(1);
  }
}

if (require.main === module) {
  void bootstrapWatchdog();
}
