import { Router } from 'express';
import sequelize from '../config/database';
import { isFirebaseAdminReady, isFirebaseAuthReady } from '../config/firebase';
import { LUCY_INTEGRATION } from '../integrations/lucy/lucy.pending';
import { metatraderService } from '../integrations/metatrader/mt.service';
import authRoutes from './auth.routes';
import strategyRoutes from './strategy.routes';
import lucyRoutes from './lucy.routes';
import metatraderRoutes from './metatrader.routes';
import engineRoutes from './engine.routes';
import adminRoutes from './admin.routes';
import superadminRoutes from './superadmin.routes';
import brokerAccountRoutes from './brokerAccount.routes';
import signalRoutes from './signal.routes';
import walletRoutes from './wallet.routes';
import marketRoutes from './market.routes';
import indicatorRoutes from './indicator.routes';
import jupiterRoutes from './jupiter.routes';
import researchRoutes from './research.routes';
import billingRoutes from './billing.routes';
import webhookRoutes from './webhook.routes';
import integrationRoutes from './integration.routes';
import { getSystemOverview } from '../controllers/system.controller';
import { ccxtStatus } from '../engine/ccxt/ccxtConfig';
import { tradingEngine } from '../engine/TradingEngine';
import { isPaperTradingForced } from '../engine/executionMode';
import { getOrionStage } from '../config/environmentGuard';
import { integrationRegistry } from '../integrations';
import { monitoringService } from '../services/monitoring.service';
import { readWorkerHeartbeat, getWorkerLockDiagnostics } from '../services/workerLock.service';

const router = Router();

router.get('/health', async (_req, res) => {
  let database = false;
  let dbLatencyMs: number | null = null;
  const dbStart = Date.now();
  try {
    await sequelize.authenticate();
    database = true;
    dbLatencyMs = Date.now() - dbStart;
  } catch {
    database = false;
  }

  const mem = process.memoryUsage();
  const mon = monitoringService.getSnapshot();
  const stage = getOrionStage();
  const paperTrading = isPaperTradingForced();
  const externalHb = database ? await readWorkerHeartbeat().catch(() => null) : null;
  const hbAgeSec = externalHb
    ? Math.max(0, Math.round((Date.now() - new Date(externalHb.lastCycleAt).getTime()) / 1000))
    : null;

  res.status(database ? 200 : 503).json({
    success: database,
    data: {
      status: database ? 'ok' : 'degraded',
      stage,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV || 'development',
      paperTrading,
      realTradingAllowed: stage === 'production' && !paperTrading,
      nodeVersion: process.version,
      memory: {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
      },
      database,
      dbLatencyMs,
      firebaseAdmin: isFirebaseAdminReady(),
      firebaseAuth: isFirebaseAuthReady(),
      metatrader: {
        enabled: process.env.MT_ENABLED === 'true',
        connected: metatraderService.isConnected(),
      },
      lucy: {
        pending: LUCY_INTEGRATION.pending,
        enabled: LUCY_INTEGRATION.enabled,
        mode: LUCY_INTEGRATION.mode,
        autoTrade: LUCY_INTEGRATION.autoTrade,
        reason: LUCY_INTEGRATION.reason,
      },
      ccxt: ccxtStatus(),
      tradingEngine: {
        registeredBrokers: tradingEngine.getRegisteredBrokers(),
      },
      integrations: integrationRegistry.getHealthSummary(),
      monitoring: {
        workerCycles: externalHb?.cycleCount ?? mon.worker.cycles,
        workerErrors: mon.worker.errors,
        workerStalled: mon.worker.stalled,
        lastWorkerCycleAt: externalHb?.lastCycleAt ?? mon.worker.lastCycleAt,
        workerHeartbeatAgeSec: hbAgeSec,
        workerInstanceId: externalHb?.instanceId ?? null,
        lastBackupAt: externalHb?.lastBackupAt ?? mon.backup.lastBackupAt,
        lastBackupStatus: externalHb?.lastBackupStatus ?? mon.backup.lastBackupStatus,
        alertsCount: mon.recentAlerts.length,
        workerLock: getWorkerLockDiagnostics(),
      },
    },
  });
});

router.use('/auth', authRoutes);
router.use('/market', marketRoutes);
router.use('/strategies', strategyRoutes);
router.use('/lucy', lucyRoutes);
router.use('/mt', metatraderRoutes);
router.use('/engine', engineRoutes);
router.use('/admin', adminRoutes);
router.use('/superadmin', superadminRoutes);
router.use('/broker-accounts', brokerAccountRoutes);
router.use('/signals', signalRoutes);
router.use('/wallets', walletRoutes);
router.use('/indicators', indicatorRoutes);
router.use('/jupiter', jupiterRoutes);
router.use('/research', researchRoutes);
router.use('/billing', billingRoutes);
router.use('/webhook', webhookRoutes);
router.use('/integrations', integrationRoutes);
router.get('/system/status', getSystemOverview);

export default router;
