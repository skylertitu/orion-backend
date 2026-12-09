import { Router } from 'express';
import {
  handleTradingViewWebhook,
  getTradingViewConfig,
  regenerateTradingViewToken,
} from '../controllers/webhook.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { webhookLimiter } from '../middlewares/rateLimiter';

const router = Router();

// Receptor público para las alertas de TradingView (protegido contra fuerza bruta / flood)
router.post('/tradingview', webhookLimiter, handleTradingViewWebhook);

// Configuración privada del usuario (Token y URL)
router.get('/tradingview/config', authMiddleware, getTradingViewConfig);
router.post('/tradingview/regenerate', authMiddleware, regenerateTradingViewToken);

export default router;

