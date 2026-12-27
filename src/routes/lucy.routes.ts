import { Router } from 'express';
import {
  analyze,
  getDirectives,
  getSignals,
  health,
  resetDirectives,
  updateDirectives,
} from '../controllers/lucy.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { adminMiddleware } from '../middlewares/admin.middleware';
import { requireModule } from '../middlewares/module.middleware';
import { requireAnyCapability, requireCapability } from '../middlewares/plan.middleware';

const router = Router();

// Chat / análisis: gratis con lucy_chat (cupo en frontend) o planes superiores.
router.post(
  '/analyze',
  authMiddleware,
  requireModule('lucy'),
  requireAnyCapability('lucy_chat', 'lucy_signals', 'lucy_control'),
  analyze
);
router.get('/signals/:symbol', authMiddleware, requireModule('lucy'), requireCapability('lucy_signals'), getSignals);
router.get('/directives', authMiddleware, getDirectives);
router.put('/directives', authMiddleware, adminMiddleware, updateDirectives);
router.post('/directives/reset', authMiddleware, adminMiddleware, resetDirectives);
router.get('/health', health);

export default router;
