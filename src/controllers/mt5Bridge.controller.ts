import { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { ApiResponse } from '../types';
import { metatraderService } from '../integrations/metatrader/mt.service';

export const getMt5BridgeStatus = async (_req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const enabled = process.env.MT_ENABLED === 'true';
    if (!enabled) {
      response.data = {
        enabled: false,
        connected: false,
        message: 'MetaTrader 5 deshabilitado en servidor (MT_ENABLED=false)',
      };
      return res.json(response);
    }

    let pingOk = await metatraderService.ping();
    if (!pingOk) {
      // Reintentar reconectando sockets por si el EA arrancó después del backend
      try {
        await metatraderService.disconnect();
        await metatraderService.connect();
        pingOk = metatraderService.isConnected();
      } catch {}
    }

    response.data = {
      enabled: true,
      connected: pingOk,
      pushPort: parseInt(process.env.MT_ZMQ_PUSH_PORT || '5555', 10),
      pullPort: parseInt(process.env.MT_ZMQ_PULL_PORT || '5556', 10),
      host: process.env.MT_ZMQ_HOST || '127.0.0.1',
      message: pingOk
        ? 'OrionBridge EA conectado y respondiendo PONG en MetaTrader 5'
        : 'Puente ZeroMQ abierto. Esperando que adjuntes OrionBridge.mq5 a un gráfico en MT5.',
    };
    res.json(response);
  } catch (err: any) {
    response.success = false;
    response.error = err.message || 'Error al consultar estado de MetaTrader 5';
    res.status(500).json(response);
  }
};

export const downloadOrionBridge = async (_req: Request, res: Response) => {
  try {
    const filePath = path.resolve(__dirname, '../../metatrader/OrionBridge.mq5');
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, error: 'Archivo OrionBridge.mq5 no encontrado' });
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="OrionBridge.mq5"');
    fs.createReadStream(filePath).pipe(res);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
};
