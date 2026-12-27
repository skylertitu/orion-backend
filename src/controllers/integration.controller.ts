import { Request, Response } from 'express';
import { ApiResponse } from '../types';
import { routeParam } from '../utils/params';
import { integrationRegistry } from '../integrations';
import { IntegrationEventType } from '../integrations/core/integration.types';

interface AuthedRequest extends Request {
  user?: { id: number; role?: string };
  rawBody?: string;
}

/**
 * GET /api/integrations
 * Lista todas las integraciones disponibles (Twitter/X, WhatsApp y futuras) con su esquema y estado para el usuario.
 */
export const listIntegrations = async (req: AuthedRequest, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'No autorizado' });
    }

    const providers = integrationRegistry.listProviders();
    const items = await Promise.all(
      providers.map(async (provider) => {
        const config = await integrationRegistry.loadUserConfig(userId, provider.id);
        return integrationRegistry.toPublicView(provider, config);
      })
    );

    response.data = items;
    return res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err?.message || 'Error al listar integraciones';
    return res.status(500).json(response);
  }
};

/**
 * GET /api/integrations/:providerId
 * Obtiene el estado y configuración enmascarada de una integración específica.
 */
export const getIntegration = async (req: AuthedRequest, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'No autorizado' });
    }

    const providerId = routeParam(req.params.providerId).toLowerCase();
    const provider = integrationRegistry.get(providerId);
    if (!provider) {
      return res.status(404).json({ success: false, error: `Integración "${providerId}" no encontrada` });
    }

    const config = await integrationRegistry.loadUserConfig(userId, provider.id);
    response.data = integrationRegistry.toPublicView(provider, config);
    return res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err?.message || 'Error al consultar la integración';
    return res.status(500).json(response);
  }
};

/**
 * PUT /api/integrations/:providerId/config
 * Guarda credenciales cifradas (AES-256-GCM), eventos suscritos y estado activo/pausado.
 */
export const saveIntegrationConfig = async (req: AuthedRequest, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'No autorizado' });
    }

    const providerId = routeParam(req.params.providerId).toLowerCase();
    const provider = integrationRegistry.get(providerId);
    if (!provider) {
      return res.status(404).json({ success: false, error: `Integración "${providerId}" no encontrada` });
    }

    const { enabled, events, credentials, settings } = req.body || {};
    const saved = await integrationRegistry.saveUserConfig(userId, provider.id, {
      enabled,
      events: events as IntegrationEventType[] | undefined,
      credentials,
      settings,
    });

    response.data = integrationRegistry.toPublicView(provider, saved);
    response.message = `Configuración de ${provider.name} guardada de forma cifrada.`;
    return res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err?.message || 'No se pudo guardar la configuración de la integración';
    return res.status(400).json(response);
  }
};

/**
 * DELETE /api/integrations/:providerId/config
 * Desconecta y borra las credenciales almacenadas del usuario para esta integración.
 */
export const deleteIntegrationConfig = async (req: AuthedRequest, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'No autorizado' });
    }

    const providerId = routeParam(req.params.providerId).toLowerCase();
    const provider = integrationRegistry.get(providerId);
    if (!provider) {
      return res.status(404).json({ success: false, error: `Integración "${providerId}" no encontrada` });
    }

    await integrationRegistry.deleteUserConfig(userId, provider.id);
    response.message = `${provider.name} desconectado.`;
    response.data = integrationRegistry.toPublicView(provider, null);
    return res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err?.message || 'Error al desconectar integración';
    return res.status(500).json(response);
  }
};

/**
 * POST /api/integrations/:providerId/test
 * Verifica conectividad y credenciales de la integración.
 */
export const testIntegration = async (req: AuthedRequest, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'No autorizado' });
    }

    const providerId = routeParam(req.params.providerId).toLowerCase();
    const provider = integrationRegistry.get(providerId);
    if (!provider) {
      return res.status(404).json({ success: false, error: `Integración "${providerId}" no encontrada` });
    }

    const config = await integrationRegistry.loadUserConfig(userId, provider.id);
    const result = await provider.testConnection(config);
    response.success = result.ok;
    response.message = result.message;
    response.data = result;
    return res.status(result.ok ? 200 : 400).json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err?.message || 'Error probando la integración';
    return res.status(500).json(response);
  }
};

/**
 * POST /api/integrations/:providerId/send
 * Envía un mensaje/publicación manual a través de la integración configurada.
 */
export const sendIntegrationMessage = async (req: AuthedRequest, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'No autorizado' });
    }

    const providerId = routeParam(req.params.providerId).toLowerCase();
    const provider = integrationRegistry.get(providerId);
    if (!provider) {
      return res.status(404).json({ success: false, error: `Integración "${providerId}" no encontrada` });
    }

    const title = String(req.body?.title || 'Mensaje desde Orion').trim();
    const message = String(req.body?.message || '').trim();
    if (!message) {
      return res.status(400).json({ success: false, error: 'El campo "message" es obligatorio' });
    }

    const config = await integrationRegistry.loadUserConfig(userId, provider.id);
    const delivery = await provider.send(
      {
        type: 'custom',
        userId,
        title,
        message,
        symbol: req.body?.symbol ? String(req.body.symbol).toUpperCase() : undefined,
        timestamp: Date.now(),
      },
      config
    );

    response.success = delivery.success;
    response.data = delivery;
    if (!delivery.success) response.error = delivery.error;
    return res.status(delivery.success ? 200 : 400).json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err?.message || 'Error enviando mensaje';
    return res.status(500).json(response);
  }
};

/**
 * GET /api/integrations/:providerId/webhook
 * Verificación de webhook (ej. Meta WhatsApp Cloud API hub.challenge).
 */
export const verifyIntegrationWebhook = async (req: AuthedRequest, res: Response) => {
  try {
    const providerId = routeParam(req.params.providerId).toLowerCase();
    const provider = integrationRegistry.get(providerId);
    if (!provider || !provider.verifyWebhook) {
      return res.status(404).json({ success: false, error: 'Webhook no disponible para esta integración' });
    }

    const result = await provider.verifyWebhook({
      query: req.query as Record<string, unknown>,
      headers: req.headers,
      body: req.body,
      rawBody: req.rawBody,
    });

    if (result.plainText) {
      return res.status(result.status).send(String(result.body));
    }
    return res.status(result.status).json(result.body);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Error verificando webhook' });
  }
};

/**
 * POST /api/integrations/:providerId/webhook
 * Receptor genérico de eventos entrantes (WhatsApp mensajes/estados, futuras integraciones).
 */
export const handleIntegrationWebhook = async (req: AuthedRequest, res: Response) => {
  try {
    const providerId = routeParam(req.params.providerId).toLowerCase();
    const provider = integrationRegistry.get(providerId);
    if (!provider || !provider.handleInboundWebhook) {
      return res.status(404).json({ success: false, error: 'Webhook entrante no disponible para esta integración' });
    }

    const result = await provider.handleInboundWebhook({
      query: req.query as Record<string, unknown>,
      headers: req.headers,
      body: req.body,
      rawBody: req.rawBody,
    });

    return res.status(result.status).json(result.body);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Error procesando webhook' });
  }
};
