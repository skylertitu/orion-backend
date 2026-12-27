import { spawn } from 'child_process';
import path from 'path';

jest.mock('../config/firebase', () => ({
  initFirebaseAdmin: jest.fn(),
  isFirebaseAdminReady: () => false,
  isFirebaseAuthReady: () => false,
}));

jest.mock('../services/systemControl.service', () => ({
  isModuleEnabled: jest.fn().mockResolvedValue(true),
  ensureSystemControls: jest.fn().mockResolvedValue(undefined),
}));

const mockMt5Ping = jest.fn();
const mockMt5Status = jest.fn();
const mockMt5Execute = jest.fn();
jest.mock('../integrations/metatrader/mt5Native.service', () => ({
  mt5NativeService: {
    ping: (...args: any[]) => mockMt5Ping(...args),
    getStatus: (...args: any[]) => mockMt5Status(...args),
    executeOrder: (...args: any[]) => mockMt5Execute(...args),
  },
}));

const mockZmqBuy = jest.fn();
const mockZmqSell = jest.fn();
jest.mock('../integrations/metatrader/mt.service', () => ({
  metatraderService: {
    ping: jest.fn().mockResolvedValue(true),
    buyMarket: (...args: any[]) => mockZmqBuy(...args),
    sellMarket: (...args: any[]) => mockZmqSell(...args),
  },
}));

import { OrderExecutor } from './OrderExecutor';
import { tradingEngine } from './TradingEngine';
import { MT5Adapter } from './adapters/MT5Adapter';
import { Trade } from '../models';
import * as riskService from '../services/risk.service';
import { TradingWorker } from './TradingWorker';
import * as workerLockService from '../services/workerLock.service';
import Strategy from '../models/Strategy';
import { User } from '../models';

describe('Etapa 3.3 Fase 1 — Validación previa (Lock Mid-Cycle, MT5 estricto DEMO, Watchdog crash)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ORION_ENV = 'staging';
    process.env.PAPER_TRADING = 'true';
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  test('1 & 2. OrderExecutor aborta inmediatamente si pierde advisory lock antes de enviar al broker', async () => {
    let lockHeld = true;
    const execSpy = jest.spyOn(tradingEngine, 'execute').mockResolvedValue({
      success: true,
      broker: 'binance',
      ticket: 'SHOULD_NOT_HAPPEN',
      symbol: 'BTCUSDT',
      side: 'buy',
      executedPrice: 50000,
    });
    const riskSpy = jest.spyOn(riskService, 'assertCanOpen').mockImplementation(async () => {
      // Simular pérdida de lock JUSTO en medio de la operación (tras pasar riesgo, antes de ejecutar)
      lockHeld = false;
      return { ok: true };
    });
    const fakePending = { id: 999, update: jest.fn().mockResolvedValue(undefined) };
    const createSpy = jest.spyOn(Trade, 'create').mockResolvedValue(fakePending as any);

    const executor = new OrderExecutor();
    executor.setLockGuard(() => lockHeld);

    const strategy = { id: 77, userId: 1, name: 'LockLossStrat' } as any;
    const config = { broker: 'binance', symbol: 'BTCUSDT', quantity: 0.01 } as any;
    const states = new Map();
    const errors: string[] = [];

    try {
      await executor.openTrade(strategy, config, 'buy', 50000, states, errors);

      expect(execSpy).not.toHaveBeenCalled();
      expect(fakePending.update).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', closeReason: 'aborted_advisory_lock_lost' })
      );
      expect(errors.some((e) => e.includes('LockLost'))).toBe(true);
      expect(states.has(77)).toBe(false);
    } finally {
      execSpy.mockRestore();
      riskSpy.mockRestore();
      createSpy.mockRestore();
    }
  });

  test('1 & 2. TradingWorker detiene el bucle inmediatamente al perder el advisory lock a mitad del ciclo', async () => {
    let lockHeld = true;
    const ensureSpy = jest
      .spyOn(workerLockService, 'ensureWorkerLock')
      .mockResolvedValue({ held: true, reacquired: false });
    const isHeldSpy = jest
      .spyOn(workerLockService, 'isWorkerLockHeld')
      .mockImplementation(() => lockHeld);
    const hbSpy = jest.spyOn(workerLockService, 'writeWorkerHeartbeat').mockResolvedValue(undefined);
    const userSpy = jest
      .spyOn(User, 'findAll')
      .mockResolvedValue([{ id: 1, role: 'admin', plan: 'pro' }] as any);
    const stratSpy = jest.spyOn(Strategy, 'findAll').mockResolvedValue([
      { id: 1, userId: 1, name: 'S1', isActive: true, config: { broker: 'binance', symbol: 'BTCUSDT' } },
      { id: 2, userId: 1, name: 'S2', isActive: true, config: { broker: 'binance', symbol: 'ETHUSDT' } },
    ] as any);

    const worker = new TradingWorker(30, { enforceAdvisoryLock: true });
    const processedIds: number[] = [];
    (worker as any).running = true;
    (worker as any).runner = {
      processStrategy: jest.fn(async (s: any) => {
        processedIds.push(s.id);
        // Al terminar S1, el advisory lock se pierde — S2 NO debe ejecutarse
        lockHeld = false;
      }),
    };
    (worker as any).reconciler = {
      reconcileAllOpenTrades: jest.fn().mockResolvedValue({ reconciledClosed: 0, pendingResolved: 0 }),
      cleanupClosedStates: jest.fn().mockResolvedValue(undefined),
    };

    try {
      await (worker as any).runCycle();
      expect(processedIds).toEqual([1]);
    } finally {
      ensureSpy.mockRestore();
      isHeldSpy.mockRestore();
      hbSpy.mockRestore();
      userSpy.mockRestore();
      stratSpy.mockRestore();
    }
  });

  test('4. MT5Adapter rechaza cualquier cuenta con trade_mode !== DEMO (incluso si el servidor contiene "Demo") y bloquea ZeroMQ en staging', async () => {
    const adapter = new MT5Adapter({
      userId: 1,
      accountId: 5,
      expectedLogin: '12345',
      expectedServer: 'Broker-Demo-FakeReal',
    });

    // Caso A: trade_mode="real" con nombre de servidor engañoso "Demo" -> RECHAZADO
    mockMt5Ping.mockResolvedValue(true);
    mockMt5Status.mockResolvedValue({
      connected: true,
      sidecarRunning: true,
      account: { login: 12345, server: 'Broker-Demo-FakeReal', trade_mode: 'real', trade_mode_code: 2 },
    });
    const resReal = await adapter.executeOrder({ broker: 'mt5', symbol: 'EURUSD', side: 'buy', lot: 0.01 });
    expect(resReal.success).toBe(false);
    expect(resReal.error).toMatch(/no es DEMO/i);
    expect(mockMt5Execute).not.toHaveBeenCalled();

    // Caso B: trade_mode="contest" (code 1) -> RECHAZADO
    mockMt5Status.mockResolvedValue({
      connected: true,
      sidecarRunning: true,
      account: { login: 12345, server: 'Broker-Demo-FakeReal', trade_mode: 'contest', trade_mode_code: 1 },
    });
    const resContest = await adapter.executeOrder({ broker: 'mt5', symbol: 'EURUSD', side: 'buy', lot: 0.01 });
    expect(resContest.success).toBe(false);
    expect(resContest.error).toMatch(/no es DEMO/i);

    // Caso C: trade_mode ausente -> RECHAZADO
    mockMt5Status.mockResolvedValue({
      connected: true,
      sidecarRunning: true,
      account: { login: 12345, server: 'Broker-Demo-FakeReal' },
    });
    const resMissing = await adapter.executeOrder({ broker: 'mt5', symbol: 'EURUSD', side: 'buy', lot: 0.01 });
    expect(resMissing.success).toBe(false);
    expect(resMissing.error).toMatch(/no es DEMO/i);

    // Caso D: Sidecar nativo caído -> ZeroMQ fallback BLOQUEADO en staging
    mockMt5Ping.mockResolvedValue(false);
    const resZmq = await adapter.executeOrder({ broker: 'mt5', symbol: 'EURUSD', side: 'buy', lot: 0.01 });
    expect(resZmq.success).toBe(false);
    expect(resZmq.error).toMatch(/ZeroMQ está prohibido en staging/i);
    expect(mockZmqBuy).not.toHaveBeenCalled();

    // Caso E: trade_mode="demo" (code 0) auténtico -> PERMITIDO
    mockMt5Ping.mockResolvedValue(true);
    mockMt5Status.mockResolvedValue({
      connected: true,
      sidecarRunning: true,
      account: { login: 12345, server: 'Broker-Demo-FakeReal', trade_mode: 'demo', trade_mode_code: 0 },
    });
    mockMt5Execute.mockResolvedValue({ success: true, ticket: 88801, volume: 0.01, executedPrice: 1.091 });
    const resDemo = await adapter.executeOrder({ broker: 'mt5', symbol: 'EURUSD', side: 'buy', lot: 0.01 });
    expect(resDemo.success).toBe(true);
    expect(resDemo.ticket).toBe(88801);
  });

  test('3. Watchdog externo sale con código 1 ante error fatal para que Docker/PM2 lo reinicie automáticamente', async () => {
    const backendRoot = path.resolve(__dirname, '../..');
    // Simular falla de arranque / excepción fatal en proceso real de dist/watchdog.js (ORION_ENV=staging + PAPER_TRADING=false)
    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [path.join(backendRoot, 'dist/watchdog.js')], {
        cwd: backendRoot,
        env: { ...process.env, NODE_ENV: 'production', ORION_ENV: 'staging', PAPER_TRADING: 'false' },
        stdio: 'ignore',
      });
      child.on('close', (code) => resolve(code));
    });
    expect(exitCode).toBe(1);
  });
});
