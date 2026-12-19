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
import { integrationRegistry } from '../integrations';

const router = Router();

router.get('/health', async (_req, res) => {
  let database = false;
  try {
    await sequelize.authenticate();
    database = true;
  } catch {
    database = false;
  }

  const mem = process.memoryUsage();

  res.json({
    success: true,
    data: {
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      environment: process.env.NODE_ENV || 'development',
      nodeVersion: process.version,
      memory: {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
      },
      database,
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
