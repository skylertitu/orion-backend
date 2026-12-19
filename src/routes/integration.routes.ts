import { Router } from 'express';
import { authMiddleware } from '../middlewares/auth.middleware';
import { webhookLimiter } from '../middlewares/rateLimiter';
import {
  deleteIntegrationConfig,
  getIntegration,
  handleIntegrationWebhook,
  listIntegrations,
  saveIntegrationConfig,
  sendIntegrationMessage,
  testIntegration,
  verifyIntegrationWebhook,
} from '../controllers/integration.controller';

const router = Router();

// Webhooks públicos por proveedor (ej. Meta WhatsApp Cloud API verification & inbound)
router.get('/:providerId/webhook', webhookLimiter, verifyIntegrationWebhook);
router.post('/:providerId/webhook', webhookLimiter, handleIntegrationWebhook);

// Gestión autenticada de integraciones (Twitter/X, WhatsApp y futuros conectores)
router.get('/', authMiddleware, listIntegrations);
router.get('/:providerId', authMiddleware, getIntegration);
router.put('/:providerId/config', authMiddleware, saveIntegrationConfig);
router.delete('/:providerId/config', authMiddleware, deleteIntegrationConfig);
router.post('/:providerId/test', authMiddleware, testIntegration);
router.post('/:providerId/send', authMiddleware, sendIntegrationMessage);

export default router;
