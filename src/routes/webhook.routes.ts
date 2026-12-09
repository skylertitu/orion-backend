import { Router } from 'express';
import {
  handleTradingViewWebhook,
  getTradingViewConfig,
  regenerateTradingViewToken,
} from '../controllers/webhook.controller';
import { authMiddleware } from '../middlewares/auth.middleware';

const router = Router();

// Receptor público para las alertas de TradingView
router.post('/tradingview', handleTradingViewWebhook);

// Configuración privada del usuario (Token y URL)
router.get('/tradingview/config', authMiddleware, getTradingViewConfig);
router.post('/tradingview/regenerate', authMiddleware, regenerateTradingViewToken);

export default router;

