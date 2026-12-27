import { Router } from 'express';
import { authMiddleware } from '../middlewares/auth.middleware';
import { requireModule } from '../middlewares/module.middleware';
import { requireCapability } from '../middlewares/plan.middleware';
import { tradingLimiter } from '../middlewares/rateLimiter';
import {
  getBrokers,
  executeOrder,
  getTrades,
  getPositions,
  closePosition,
  closeAllPositions,
  modifyPosition,
  getPrice,
  handleKillSwitch,
  getPaperSummary,
  resetPaperAccount,
} from '../controllers/engine.controller';
import {
  getMt5BridgeStatus,
  downloadOrionBridge,
} from '../controllers/mt5Bridge.controller';

const router = Router();

router.get('/brokers', getBrokers);
router.get('/price', getPrice);
router.get('/mt5/status', authMiddleware, getMt5BridgeStatus);
router.get('/mt5/download-bridge', authMiddleware, downloadOrionBridge);
router.get('/paper-summary', authMiddleware, getPaperSummary);
router.post('/paper-reset', authMiddleware, resetPaperAccount);
router.post(
  '/order',
  authMiddleware,
  requireModule('trading'),
  requireCapability('manual_orders'),
  tradingLimiter,
  executeOrder
);
router.get(
  '/trades',
  authMiddleware,
  requireModule('trading'),
  getTrades
);
router.get(
  '/positions',
  authMiddleware,
  requireModule('trading'),
  requireCapability('manual_orders'),
  getPositions
);
router.delete(
  '/positions/:broker/:ticket',
  authMiddleware,
  requireModule('trading'),
  requireCapability('manual_orders'),
  closePosition
);
router.patch(
  '/positions/:broker/:ticket',
  authMiddleware,
  requireModule('trading'),
  requireCapability('manual_orders'),
  tradingLimiter,
  modifyPosition
);
router.post(
  '/positions/close-all',
  authMiddleware,
  requireModule('trading'),
  requireCapability('manual_orders'),
  tradingLimiter,
  closeAllPositions
);
router.post(
  '/kill-switch',
  authMiddleware,
  handleKillSwitch
);

export default router;
