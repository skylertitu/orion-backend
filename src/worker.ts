import './config/loadEnv';
import sequelize from './config/database';
import { workerLogger } from './utils/logger';
import { TradingWorker } from './engine/TradingWorker';
import { tradingEngine } from './engine/TradingEngine';
import { BinanceAdapter } from './engine/adapters/BinanceAdapter';
import { MT5Adapter } from './engine/adapters/MT5Adapter';
import { BybitAdapter } from './engine/adapters/BybitAdapter';
import { metatraderService } from './integrations/metatrader/mt.service';
import { registerDefaultIntegrations } from './integrations';
import { isModuleEnabled } from './services/systemControl.service';
import { isPausedByRiskSync } from './services/risk.service';
import { runMigrations } from './db/migrator';
import { startAutoBackupScheduler, stopAutoBackupScheduler } from './db/backup';
import { monitoringService } from './services/monitoring.service';
import { assertEnvironmentIsolation } from './config/environmentGuard';
import {
  tryAcquireAdvisoryLock,
  releaseAdvisoryLock,
  WORKER_ADVISORY_LOCK_KEY,
  getWorkerInstanceId,
} from './services/workerLock.service';
import { recordStabilityEvent } from './services/stabilityLog.service';
import './models';

async function bootstrapWorker() {
  workerLogger.info('=============================================');
  workerLogger.info('Iniciando Proceso Autónomo de Trading Worker');
  workerLogger.info('=============================================');

  try {
    const envStatus = assertEnvironmentIsolation();
    workerLogger.info(
      `[Worker] Entorno verificado: stage=${envStatus.stage} paperTrading=${envStatus.paperTrading} instance=${getWorkerInstanceId()}`
    );

    await sequelize.authenticate();
    workerLogger.info('[Worker] Conexión establecida con la base de datos.');

    // Asegurar migraciones al arrancar
    await runMigrations();

    // Anti-duplicación: solo una instancia de orion-worker + auto-backup puede liderar la BD
    const lockOk = await tryAcquireAdvisoryLock(WORKER_ADVISORY_LOCK_KEY);
    if (!lockOk) {
      const msg = `Ya existe otro proceso TradingWorker activo liderando esta BD. Esta instancia (${getWorkerInstanceId()}) se detiene para evitar duplicación de órdenes y backups.`;
      workerLogger.warn(`[WorkerLock] ${msg}`);
      recordStabilityEvent({ type: 'worker.duplicate_blocked', ok: true, message: msg });
      await sequelize.close();
      process.exit(0);
    }
    recordStabilityEvent({
      type: 'worker.started',
      ok: true,
      message: `Worker líder iniciado (${getWorkerInstanceId()})`,
      meta: { stage: envStatus.stage, paperTrading: envStatus.paperTrading },
    });

    // Registrar adaptadores de broker e integraciones externas
    tradingEngine.register(new BinanceAdapter());
    tradingEngine.register(new MT5Adapter());
    tradingEngine.register(new BybitAdapter());
    registerDefaultIntegrations();

    if (process.env.MT_ENABLED === 'true') {
      void metatraderService.connect();
    } else {
      workerLogger.info('[MetaTrader] Deshabilitado (MT_ENABLED=false)');
    }

    const cycleSeconds = parseInt(process.env.WORKER_CYCLE_SECONDS || '30', 10);
    const worker = new TradingWorker(cycleSeconds, { enforceAdvisoryLock: true });

    const workerAllowed = process.env.WORKER_ENABLED !== 'false';
    const flagOn = await isModuleEnabled('worker');

    if (workerAllowed) {
      worker.start();
      workerLogger.info(
        flagOn && !isPausedByRiskSync()
          ? '[Worker 24/7] Bucle de trading automático activo.'
          : '[Worker 24/7] Iniciado en modo vigilancia (en espera de habilitación de módulo/riesgo).'
      );
    } else {
      workerLogger.warn('[Worker] Deshabilitado explícitamente por WORKER_ENABLED=false.');
    }

    if (process.env.AUTO_BACKUP_ENABLED === 'true') {
      startAutoBackupScheduler();
    }

    process.on('unhandledRejection', (reason) => {
      workerLogger.error(`[Worker 24/7] UnhandledRejection capturado (proceso sigue activo): ${reason}`);
      void monitoringService.emitOpsAlert({
        severity: 'critical',
        code: 'WORKER_UNHANDLED_REJECTION',
        title: 'UnhandledRejection en Worker 24/7',
        message: String(reason),
      });
    });
    process.on('uncaughtException', (err) => {
      workerLogger.error(`[Worker 24/7] UncaughtException capturado: ${err.message}`);
      void monitoringService.emitOpsAlert({
        severity: 'critical',
        code: 'WORKER_UNCAUGHT_EXCEPTION',
        title: 'UncaughtException en Worker 24/7',
        message: err.message,
      });
    });

    // Graceful shutdown
    const shutdown = async (signal: string) => {
      workerLogger.info(`[Worker] Recibida señal ${signal}. Deteniendo bucle de trading...`);
      stopAutoBackupScheduler();
      worker.stop();
      recordStabilityEvent({ type: 'worker.stopped', ok: true, message: `Apagado ordenado (${signal})` });
      await releaseAdvisoryLock(WORKER_ADVISORY_LOCK_KEY);
      try {
        await sequelize.close();
      } catch {
        // ignore
      }
      workerLogger.info('[Worker] Proceso finalizado limpiamente.');
      process.exit(0);
    };

    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    workerLogger.error(`[Worker] Error crítico iniciando el proceso: ${message}`);
    process.exit(1);
  }
}

void bootstrapWorker();
