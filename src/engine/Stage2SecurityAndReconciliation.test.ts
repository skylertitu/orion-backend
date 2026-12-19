jest.mock('../config/firebase', () => ({
  initFirebaseAdmin: jest.fn(),
  isFirebaseAdminReady: () => false,
  isFirebaseAuthReady: () => false,
}));
jest.mock('../services/systemControl.service', () => ({
  isModuleEnabled: jest.fn().mockResolvedValue(true),
  ensureSystemControls: jest.fn().mockResolvedValue(undefined),
}));

import fs from 'fs';
import { tradingEngine } from './TradingEngine';
import { MT5Adapter } from './adapters/MT5Adapter';
import { OrderExecutor } from './OrderExecutor';
import { PositionReconciler } from './PositionReconciler';
import { TradingWorker } from './TradingWorker';
import { StrategyState } from './StrategyState';
import { mt5NativeService } from '../integrations/metatrader/mt5Native.service';
import { BrokerAccount, Signal, Trade } from '../models';
import * as riskService from '../services/risk.service';
import { executeOrder as manualExecuteOrder, getPaperSummary } from '../controllers/engine.controller';
import { getMt5BridgeStatus } from '../controllers/mt5Bridge.controller';
import { listBrokerAccounts, deleteBrokerAccount } from '../controllers/brokerAccount.controller';
import { TABLES_TO_BACKUP, primaryKeyForTable, restoreDatabaseBackup } from '../db/backup';
import sequelize from '../config/database';

function mockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('Etapa 2 — Seguridad Trading Real, Riesgo, Write-Ahead y Reconciliación', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    process.env.PAPER_TRADING = 'false';
    process.env.FORCE_PAPER_TRADING = 'false';
    process.env.PAPER_MODE = 'false';
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rechaza orden real si el usuario no tiene cuenta conectada (sin fallback DEMO silencioso)', async () => {
    jest.spyOn(Trade, 'findAll').mockResolvedValue([] as any);
    jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue(null);

    const result = await tradingEngine.execute({
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.01,
      userId: 999,
      clientOrderId: 'orion_no_demo_test_1',
    });

    expect(result.success).toBe(false);
    expect(String(result.ticket || '')).not.toContain('SIMULATED-');
    expect(result.error).toContain('No hay cuenta conectada');
  });

  it('bloquea ejecución MT5 si el login de terminal64.exe no coincide con la cuenta vinculada', async () => {
    jest.spyOn(mt5NativeService, 'ping').mockResolvedValue(true);
    jest.spyOn(mt5NativeService, 'getStatus').mockResolvedValue({
      connected: true,
      sidecarRunning: true,
      account: { login: 999999, server: 'OtherBroker-Live', balance: 5000, currency: 'USD' },
    } as any);
    const execSpy = jest.spyOn(mt5NativeService, 'executeOrder');

    const adapter = new MT5Adapter({
      userId: 7,
      accountId: 21,
      expectedLogin: '111111',
    });

    const result = await adapter.executeOrder({
      broker: 'mt5',
      symbol: 'EURUSD',
      side: 'buy',
      lot: 0.05,
      userId: 7,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Aislamiento MT5');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('protege GET /api/engine/mt5/status contra usuarios sin sesión y oculta saldo a terceros', async () => {
    process.env.MT_ENABLED = 'true';

    // Sin usuario autenticado -> 401
    const resUnauth = mockRes();
    await getMt5BridgeStatus({} as any, resUnauth);
    expect(resUnauth.statusCode).toBe(401);

    // Usuario normal que no es dueño del login activo -> no recibe account/balance
    jest.spyOn(mt5NativeService, 'getStatus').mockResolvedValue({
      connected: true,
      sidecarRunning: true,
      terminal: { trade_allowed: true },
      account: { login: 555001, server: 'Exness-Real', balance: 12500, currency: 'USD' },
    } as any);
    jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue(null);

    const resUser = mockRes();
    await getMt5BridgeStatus({ user: { id: 88, role: 'user' } } as any, resUser);
    expect(resUser.statusCode).toBe(200);
    expect(resUser.body.data.account).toBeUndefined();
    expect(resUser.body.data.message).not.toContain('12500');
  });

  it('aplica assertCanOpen en órdenes manuales y bloquea endpoints paper en modo real', async () => {
    jest.spyOn(tradingEngine, 'getPrice').mockResolvedValue(50000);
    jest.spyOn(riskService, 'assertCanOpen').mockResolvedValue({
      ok: false,
      reason: 'Orden supera el tope máximo de 50 USD',
    });
    const executeSpy = jest.spyOn(tradingEngine, 'execute');

    const res = mockRes();
    await manualExecuteOrder(
      {
        user: { id: 10 },
        body: { broker: 'binance', symbol: 'BTCUSDT', side: 'buy', quantity: 0.1 },
      } as any,
      res
    );

    expect(res.statusCode).toBe(403);
    expect(res.body.error).toContain('Bloqueado por riesgo');
    expect(executeSpy).not.toHaveBeenCalled();

    // Paper summary bloqueado cuando PAPER_TRADING !== true
    const resPaper = mockRes();
    await getPaperSummary({ user: { id: 10 } } as any, resPaper);
    expect(resPaper.statusCode).toBe(403);
  });

  it('OrderExecutor usa Write-Ahead (pending -> open) y envía SL/TP nativos al broker', async () => {
    jest.spyOn(riskService, 'assertCanOpen').mockResolvedValue({ ok: true });
    jest.spyOn(riskService, 'recordBrokerResult').mockResolvedValue(undefined);
    jest.spyOn(Signal, 'findOne').mockResolvedValue(null);

    const mockPendingTrade = {
      id: 777,
      update: jest.fn().mockResolvedValue(true),
    };
    const createSpy = jest.spyOn(Trade, 'create').mockResolvedValue(mockPendingTrade as any);
    const executeSpy = jest.spyOn(tradingEngine, 'execute').mockResolvedValue({
      success: true,
      broker: 'binance',
      ticket: 'BIN-9001',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.01,
      executedPrice: 50000,
      brokerAccountId: 5,
    });

    const executor = new OrderExecutor();
    const states = new Map<number, StrategyState>();
    const errors: string[] = [];

    await executor.openTrade(
      { id: 3, userId: 10, name: 'Bot RSI' } as any,
      {
        broker: 'binance',
        symbol: 'BTCUSDT',
        interval: '15m',
        quantity: 0.01,
        stop_loss_pct: 2,
        take_profit_pct: 4,
        brokerAccountId: 5,
      } as any,
      'buy',
      50000,
      states,
      errors
    );

    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }));
    expect(executeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sl: 49000,
        tp: 52000,
      })
    );
    expect(mockPendingTrade.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'open',
        ticket: 'BIN-9001',
      })
    );
    expect(states.get(3)?.inPosition).toBe(true);
    expect(states.get(3)?.tradeId).toBe(777);
  });

  it('PositionReconciler sincroniza cierres externos, recupera pending huérfanos y resiste caídas de red', async () => {
    const reconciler = new PositionReconciler();
    const staleDate = new Date(Date.now() - 5 * 60 * 1000);

    const openTrade = {
      id: 101,
      userId: 10,
      strategyId: 12,
      brokerAccountId: 5,
      broker: 'mt5',
      symbol: 'EURUSD',
      side: 'buy',
      ticket: 'MT5-CLOSED-BY-TP',
      status: 'open',
      entryPrice: 1.1,
      openedAt: staleDate,
      raw: {},
      update: jest.fn().mockResolvedValue(true),
    };
    const recoveredPending = {
      id: 102,
      userId: 10,
      strategyId: null,
      brokerAccountId: 5,
      broker: 'mt5',
      symbol: 'XAUUSD',
      side: 'sell',
      ticket: null,
      status: 'pending',
      entryPrice: 2400,
      openedAt: staleDate,
      raw: {},
      update: jest.fn().mockResolvedValue(true),
    };
    const orphanPending = {
      id: 103,
      userId: 10,
      strategyId: null,
      brokerAccountId: 5,
      broker: 'mt5',
      symbol: 'GBPUSD',
      side: 'buy',
      ticket: null,
      status: 'pending',
      entryPrice: 1.25,
      openedAt: staleDate,
      raw: {},
      update: jest.fn().mockResolvedValue(true),
    };

    jest
      .spyOn(Trade, 'findAll')
      .mockResolvedValueOnce([openTrade, recoveredPending, orphanPending] as any)
      .mockResolvedValueOnce([openTrade] as any);

    const states = new Map<number, StrategyState>([
      [
        12,
        {
          strategyId: 12,
          inPosition: true,
          side: 'buy',
          entryPrice: 1.1,
          entryTime: staleDate.getTime(),
          ticket: 'MT5-CLOSED-BY-TP',
          tradeId: 101,
        },
      ],
    ]);

    const summary = await reconciler.reconcileAllOpenTrades(
      {
        getPositions: jest.fn().mockResolvedValue([
          {
            broker: 'mt5',
            ticket: 'MT5-LIVE-XAU',
            symbol: 'XAUUSD',
            side: 'sell',
            openPrice: 2405,
            currentPrice: 2395,
            profit: 100,
          },
        ]),
        getPrice: jest.fn().mockResolvedValue(1.12),
      },
      states
    );

    expect(summary.groupsChecked).toBe(1);
    expect(summary.reconciledClosed).toBe(1);
    expect(summary.pendingResolved).toBe(2);
    expect(openTrade.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'closed',
        exitPrice: 1.12,
        closeReason: 'reconciled_closed_on_broker',
      })
    );
    expect(states.has(12)).toBe(false);
    expect(recoveredPending.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'open',
        ticket: 'MT5-LIVE-XAU',
      })
    );
    expect(orphanPending.update).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        closeReason: 'reconciled_stale_pending_not_found',
      })
    );

    // Si el broker falla por red, NO cierra nada erróneamente
    const untouchedOpen = { ...openTrade, update: jest.fn() };
    jest.spyOn(Trade, 'findAll').mockResolvedValueOnce([untouchedOpen] as any);
    const networkFailSummary = await reconciler.reconcileAllOpenTrades({
      getPositions: jest.fn().mockRejectedValue(new Error('ETIMEDOUT')),
    });
    expect(networkFailSummary.groupsChecked).toBe(0);
    expect(untouchedOpen.update).not.toHaveBeenCalled();
  });

  it('db:backup cubre las 14 tablas reales de PostgreSQL y restaura respetando PK dinámica', async () => {
    const requiredTables = [
      'users',
      'broker_accounts',
      'strategies',
      'signals',
      'trades',
      'indicators',
      'indicator_blocks',
      'wallets',
      'wallet_nonces',
      'wallet_transfers',
      'plan_requests',
      'risk_settings',
      'system_controls',
      'integration_secrets',
      'SequelizeMeta',
    ];
    for (const table of requiredTables) {
      expect(TABLES_TO_BACKUP).toContain(table);
    }
    expect(primaryKeyForTable('indicator_blocks')).toBe('sourceHash');
    expect(primaryKeyForTable('SequelizeMeta')).toBe('name');
    expect(primaryKeyForTable('users')).toBe('id');

    const fakeBackup = {
      createdAt: new Date().toISOString(),
      tables: {
        indicator_blocks: [{ sourceHash: 'abc123', name: 'BlockedScript', blockedBy: 1 }],
        integration_secrets: [{ id: 'lucy_directives', secretEnc: 'enc-val', updatedBy: 1 }],
        SequelizeMeta: [{ name: '20261219_003_stage2_stabilization.ts' }],
      },
    };
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    jest.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(fakeBackup));
    const querySpy = jest.spyOn(sequelize, 'query').mockResolvedValue([[]] as any);

    await restoreDatabaseBackup('stage2_backup.json');

    expect(querySpy).toHaveBeenCalledWith(
      expect.stringContaining('ON CONFLICT ("sourceHash")'),
      expect.objectContaining({ bind: ['abc123', 'BlockedScript', 1] })
    );
    expect(querySpy).toHaveBeenCalledWith(
      expect.stringContaining('ON CONFLICT ("id")'),
      expect.objectContaining({ bind: ['lucy_directives', 'enc-val', 1] })
    );
    expect(querySpy).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO "SequelizeMeta"'),
      expect.objectContaining({ bind: ['20261219_003_stage2_stabilization.ts'] })
    );
  });

  it('bloquea acceso cruzado entre usuarios (IDOR) en cuentas de broker', async () => {
    const resList = mockRes();
    await listBrokerAccounts(
      { user: { id: 20, role: 'user' }, params: { userId: '10' } } as any,
      resList
    );
    expect(resList.statusCode).toBe(403);

    const resDel = mockRes();
    await deleteBrokerAccount(
      { user: { id: 20, role: 'user' }, params: { userId: '10', id: '5' } } as any,
      resDel
    );
    expect(resDel.statusCode).toBe(403);
  });

  it('bloquea ejecución MT5 si el servidor activo no coincide aunque el login sea igual', async () => {
    jest.spyOn(mt5NativeService, 'ping').mockResolvedValue(true);
    jest.spyOn(mt5NativeService, 'getStatus').mockResolvedValue({
      connected: true,
      sidecarRunning: true,
      account: { login: 111111, server: 'OtroBroker-Real', balance: 2500, currency: 'USD' },
    } as any);
    const execSpy = jest.spyOn(mt5NativeService, 'executeOrder');

    const adapter = new MT5Adapter({
      userId: 7,
      accountId: 21,
      expectedLogin: '111111',
      expectedServer: 'Exness-Real',
    });

    const result = await adapter.executeOrder({
      broker: 'mt5',
      symbol: 'EURUSD',
      side: 'buy',
      lot: 0.01,
      userId: 7,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('servidor activo');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('TradingEngine.execute aplica riesgo centralizado incluso en llamadas directas y bloquea reenvíos ciegos tras ETIMEDOUT', async () => {
    // 1. Llamada directa a TradingEngine.execute() sin pasar por controller -> bloqueada por riesgo
    jest.spyOn(Trade, 'findAll').mockResolvedValueOnce([] as any);
    jest.spyOn(BrokerAccount, 'findOne').mockResolvedValueOnce({
      id: 5,
      userId: 10,
      brokerId: 'binance',
      accountName: 'Binance Real',
      accountType: 'spot',
      environment: 'mainnet',
      status: 'connected',
      meta: { executionMode: 'live' },
      apiKeyEnc: null,
      apiSecretEnc: null,
    } as any);
    jest.spyOn(riskService, 'assertCanOpen').mockResolvedValueOnce({
      ok: false,
      reason: 'Pérdida diaria excedida',
    });

    const riskRes = await tradingEngine.execute({
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.01,
      userId: 10,
      notionalUsd: 500,
      clientOrderId: 'orion_direct_risk_check',
    });
    expect(riskRes.success).toBe(false);
    expect(riskRes.error).toContain('Bloqueado por riesgo');

    // 2. Bloqueo de reenvío ciego cuando existe un trade 'pending' con mismo clientOrderId
    jest.spyOn(Trade, 'findAll').mockResolvedValueOnce([
      {
        id: 808,
        userId: 10,
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        status: 'pending',
        raw: { clientOrderId: 'orion_uncertain_tx_1', ambiguousNetwork: true },
      },
    ] as any);

    const dupRes = await tradingEngine.execute({
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.01,
      userId: 10,
      clientOrderId: 'orion_uncertain_tx_1',
    });
    expect(dupRes.success).toBe(false);
    expect(dupRes.uncertain).toBe(true);
    expect(dupRes.error).toContain('respuesta incierta');
  });

  it('TradingWorker restaura posiciones y reconcilia automáticamente al arrancar tras reinicio', async () => {
    const worker = new TradingWorker(60);
    const restoreSpy = jest
      .spyOn((worker as any).reconciler, 'restoreOpenTrades')
      .mockResolvedValue(1);
    const reconcileSpy = jest
      .spyOn((worker as any).reconciler, 'reconcileAllOpenTrades')
      .mockResolvedValue({ groupsChecked: 1, reconciledClosed: 0, pendingResolved: 0 });
    const cycleSpy = jest.spyOn(worker as any, 'runCycle').mockResolvedValue(undefined);

    await (worker as any).bootstrap();

    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(cycleSpy).toHaveBeenCalledTimes(1);
  });
});
