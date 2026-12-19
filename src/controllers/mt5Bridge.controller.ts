import { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { ApiResponse } from '../types';
import { metatraderService } from '../integrations/metatrader/mt.service';
import { mt5NativeService } from '../integrations/metatrader/mt5Native.service';
import { BrokerAccount } from '../models';

export const getMt5BridgeStatus = async (req: Request, res: Response) => {
  const response: ApiResponse = { success: true };
  try {
    const authUser = (req as Request & { user?: { id: number; role?: string } }).user;
    if (!authUser?.id) {
      response.success = false;
      response.error = 'No autenticado';
      return res.status(401).json(response);
    }

    const enabled = process.env.MT_ENABLED === 'true';
    if (!enabled) {
      response.data = {
        enabled: false,
        connected: false,
        message: 'MetaTrader 5 deshabilitado en servidor (MT_ENABLED=false)',
      };
      return res.json(response);
    }

    // 1. Verificar primero el conector nativo de escritorio (Python MetaTrader5)
    const nativeStatus = await mt5NativeService.getStatus().catch(() => ({
      connected: false,
      sidecarRunning: false,
      terminal: undefined,
      account: undefined,
    }));

    if (nativeStatus.connected && nativeStatus.account) {
      const acc = nativeStatus.account;
      const algoOn = nativeStatus.terminal?.trade_allowed !== false;
      const isStaff = authUser.role === 'admin' || authUser.role === 'superadmin';
      const ownsMatchingAccount = isStaff
        ? true
        : Boolean(
            await BrokerAccount.findOne({
              where: {
                userId: authUser.id,
                brokerId: 'mt5',
                externalRef: String(acc.login),
              },
              attributes: ['id'],
            }).catch(() => null)
          );

      response.data = {
        enabled: true,
        connected: true,
        mode: 'native',
        sidecarRunning: true,
        tradeAllowed: algoOn,
        ...(ownsMatchingAccount ? { account: acc } : {}),
        pushPort: parseInt(process.env.MT_ZMQ_PUSH_PORT || '5555', 10),
        pullPort: parseInt(process.env.MT_ZMQ_PULL_PORT || '5556', 10),
        host: '127.0.0.1',
        message: ownsMatchingAccount
          ? algoOn
            ? `MetaTrader 5 conectado nativamente (#${acc.login} · ${acc.server} · Balance ${acc.balance} ${acc.currency || 'USD'})`
            : `MetaTrader 5 conectado (#${acc.login}), pero 'Algo Trading' está apagado en tu terminal MT5.`
          : algoOn
            ? 'Terminal MetaTrader 5 detectada en este equipo. Vincula tu cuenta desde Conexiones.'
            : "Terminal MetaTrader 5 detectada, pero 'Algo Trading' está apagado.",
      };
      return res.json(response);
    }

    // 2. Fallback a puente ZeroMQ (OrionBridge.mq5)
    let pingOk = await metatraderService.ping().catch(() => false);
    if (!pingOk && !nativeStatus.sidecarRunning) {
      try {
        await metatraderService.disconnect();
        await metatraderService.connect();
        pingOk = metatraderService.isConnected();
      } catch {
        /* ignore */
      }
    }

    response.data = {
      enabled: true,
      connected: pingOk,
      mode: pingOk ? 'zeromq' : nativeStatus.sidecarRunning ? 'native' : 'disconnected',
      sidecarRunning: nativeStatus.sidecarRunning,
      pushPort: parseInt(process.env.MT_ZMQ_PUSH_PORT || '5555', 10),
      pullPort: parseInt(process.env.MT_ZMQ_PULL_PORT || '5556', 10),
      host: process.env.MT_ZMQ_HOST || '127.0.0.1',
      message: pingOk
        ? 'OrionBridge EA conectado y respondiendo PONG en MetaTrader 5'
        : nativeStatus.sidecarRunning
          ? 'Conector nativo MT5 activo. Abre MetaTrader 5 e inicia sesión desde Conexiones (Login, Contraseña y Servidor).'
          : 'MetaTrader 5 no detectado aún. Abre la app MetaTrader 5 en tu PC y vuelve a verificar.',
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
