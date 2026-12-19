jest.mock('../config/firebase', () => ({
  initFirebaseAdmin: jest.fn(),
  isFirebaseAdminReady: () => false,
  isFirebaseAuthReady: () => false,
}));

const mockMt5Ping = jest.fn();
const mockMt5Status = jest.fn();
const mockMt5Positions = jest.fn();
const mockMt5Execute = jest.fn();
const mockMt5Close = jest.fn();
jest.mock('../integrations/metatrader/mt5Native.service', () => ({
  mt5NativeService: {
    ping: (...args: any[]) => mockMt5Ping(...args),
    getStatus: (...args: any[]) => mockMt5Status(...args),
    getPositions: (...args: any[]) => mockMt5Positions(...args),
    executeOrder: (...args: any[]) => mockMt5Execute(...args),
    closePosition: (...args: any[]) => mockMt5Close(...args),
  },
}));

const mockCcxtOrder = jest.fn();
const mockCcxtClose = jest.fn();
jest.mock('./ccxt/ccxtOps', () => ({
  ...jest.requireActual('./ccxt/ccxtOps'),
  ccxtMarketOrder: (...args: any[]) => mockCcxtOrder(...args),
  ccxtClosePosition: (...args: any[]) => mockCcxtClose(...args),
}));

import { OrderExecutor } from './OrderExecutor';
import { PositionReconciler } from './PositionReconciler';
import { tradingEngine } from './TradingEngine';
import { BinanceAdapter } from './adapters/BinanceAdapter';
import { BybitAdapter } from './adapters/BybitAdapter';
import { MT5Adapter } from './adapters/MT5Adapter';
import { Trade } from '../models';
import * as riskService from '../services/risk.service';
import { StrategyState } from './StrategyState';

describe('Etapa 3.3.1 — Concurrencia lock-loss durante orden y auditoría completa de adaptadores', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ORION_ENV = 'staging';
    process.env.PAPER_TRADING = 'true';
    delete process.env.ALLOW_TESTNET_EXECUTION;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  test('1. Escenario completo Worker A pierde lock durante orden en vuelo → Worker B toma lock → respuesta tardía → reconciliación sin duplicar', async () => {
    let workerALock = true;
    let workerBLock = false;
    let executeCallCount = 0;

    // Registro simulado de la fila Trade en BD compartida entre Worker A y Worker B
    const dbRow: any = {
      id: 5001,
      userId: 1,
      strategyId: 88,
      brokerAccountId: 7,
      broker: 'mt5',
      symbol: 'EURUSD',
      side: 'buy',
      quantity: 0.05,
      lot: null,
      ticket: null,
      status: 'pending',
      entryPrice: 1.085,
      openedAt: new Date(),
      raw: {},
      update: jest.fn(async function (this: any, patch: any) {
        Object.assign(this, patch);
        return this;
      }),
    };

    let resolveExchange!: (v: any) => void;
    const exchangePromise = new Promise((r) => {
      resolveExchange = r;
    });

    const riskSpy = jest.spyOn(riskService, 'assertCanOpen').mockResolvedValue({ ok: true });
    const recordBrokerSpy = jest.spyOn(riskService, 'recordBrokerResult').mockResolvedValue(undefined);
    const findOneSpy = jest.spyOn(Trade, 'findOne').mockImplementation(async () => {
      return dbRow.status === 'pending' || dbRow.status === 'open' ? dbRow : null;
    });
    const findAllSpy = jest.spyOn(Trade, 'findAll').mockImplementation(async () => [dbRow]);
    const createSpy = jest.spyOn(Trade, 'create').mockImplementation(async (payload: any) => {
      Object.assign(dbRow, payload, { status: 'pending' });
      return dbRow;
    });
    const updateSpy = jest.spyOn(Trade, 'update').mockImplementation(async (patch: any, opts: any) => {
      if (opts?.where?.id === dbRow.id && opts?.where?.status === dbRow.status) {
        Object.assign(dbRow, patch);
        return [1] as any;
      }
      return [0] as any;
    });
    const execSpy = jest.spyOn(tradingEngine, 'execute').mockImplementation(async () => {
      executeCallCount++;
      return (await exchangePromise) as any;
    });

    try {
      const executorA = new OrderExecutor();
      executorA.setLockGuard(() => workerALock);
      const statesA = new Map<number, StrategyState>();
      const errorsA: string[] = [];

      const strategy = { id: 88, userId: 1, name: 'RaceStrat' } as any;
      const config = { broker: 'mt5', symbol: 'EURUSD', quantity: 0.05, brokerAccountId: 7 } as any;

      // Paso 1 & 2: Worker A con lock inicia la orden (queda esperando respuesta del exchange)
      findOneSpy.mockResolvedValueOnce(null); // antes de crear el pending no existía trade previo
      const inFlightA = executorA.openTrade(strategy, config, 'buy', 1.085, statesA, errorsA);
      await new Promise((r) => setTimeout(r, 20));
      expect(executeCallCount).toBe(1);
      expect(dbRow.status).toBe('pending');

      // Paso 3 & 4: Se pierde PostgreSQL en Worker A y Worker B adquiere el lock
      workerALock = false;
      workerBLock = true;

      const reconcilerB = new PositionReconciler();
      const statesB = new Map<number, StrategyState>();
      await reconcilerB.restoreOpenTrades(statesB);
      // Worker B restaura el trade pending como bloqueante para no abrir una segunda orden
      expect(statesB.get(88)?.inPosition).toBe(true);

      // Si Worker B intenta abrir otra orden en estrategia #88 (incluso con statesB vacío), queda BLOQUEADA por PostgreSQL
      const executorB = new OrderExecutor();
      executorB.setLockGuard(() => workerBLock);
      const errorsB: string[] = [];
      await executorB.openTrade(strategy, config, 'buy', 1.086, new Map(), errorsB);
      expect(executeCallCount).toBe(1); // ¡Jamás se reenvió ni se creó segunda operación!
      expect(errorsB.some((e) => e.includes('PendingGuard'))).toBe(true);

      // Paso 5 & 6: El exchange confirma ejecución y Worker A recibe respuesta tardía
      resolveExchange({
        success: true,
        broker: 'mt5',
        ticket: 'EXCH_77701',
        symbol: 'EURUSD',
        side: 'buy',
        executedPrice: 1.0852,
        brokerAccountId: 7,
      });
      await inFlightA;

      // Worker A NO asumió propiedad en memoria y registró la respuesta tardía como incierta/delegada
      expect(statesA.has(88)).toBe(false);
      expect(dbRow.raw.lateResponseAfterLockLoss).toBe(true);
      expect(dbRow.raw.uncertain).toBe(true);
      expect(dbRow.status).toBe('pending'); // Delegado al Worker B líder

      // Reconciliación de Worker B consulta el exchange y recupera el estado real (pending -> open)
      const rec = await reconcilerB.reconcileAllOpenTrades(
        {
          getPositionsStrict: async () => ({
            supportsPositionTickets: true,
            positions: [
              {
                broker: 'mt5',
                ticket: 'EXCH_77701',
                symbol: 'EURUSD',
                side: 'buy',
                lot: 0.05,
                openPrice: 1.0852,
                currentPrice: 1.086,
                profit: 4,
              },
            ],
          }),
        },
        statesB
      );

      expect(rec.pendingResolved).toBe(1);
      expect(dbRow.status).toBe('open');
      expect(dbRow.ticket).toBe('EXCH_77701');
      expect(statesB.get(88)?.inPosition).toBe(true);
      expect(statesB.get(88)?.ticket).toBe('EXCH_77701');
      expect(executeCallCount).toBe(1);
    } finally {
      riskSpy.mockRestore();
      recordBrokerSpy.mockRestore();
      findOneSpy.mockRestore();
      findAllSpy.mockRestore();
      createSpy.mockRestore();
      updateSpy.mockRestore();
      execSpy.mockRestore();
    }
  });

  test('3. Auditoría completa de adaptadores (apertura Y cierre): Mainnet/REAL/CONTEST rechazados; Testnet exige autorización explícita; MT5 DEMO permitido', async () => {
    // Binance Mainnet: apertura y cierre RECHAZADOS
    const binanceMain = new BinanceAdapter({ apiKey: 'k', apiSecret: 's', environment: 'mainnet' });
    expect((await binanceMain.executeOrder({ broker: 'binance', symbol: 'BTCUSDT', side: 'buy', quantity: 0.01 })).success).toBe(false);
    expect((await binanceMain.closePosition('REAL_TICKET_1')).success).toBe(false);

    // Binance Testnet SIN autorización explícita: apertura y cierre RECHAZADOS
    const binanceTest = new BinanceAdapter({ apiKey: 'k', apiSecret: 's', environment: 'testnet' });
    const btOpenDenied = await binanceTest.executeOrder({ broker: 'binance', symbol: 'BTCUSDT', side: 'buy', quantity: 0.01 });
    expect(btOpenDenied.success).toBe(false);
    expect(btOpenDenied.error).toMatch(/ALLOW_TESTNET_EXECUTION=true/i);
    const btCloseDenied = await binanceTest.closePosition('TESTNET_TICKET_1');
    expect(btCloseDenied.success).toBe(false);
    expect(btCloseDenied.error).toMatch(/ALLOW_TESTNET_EXECUTION=true/i);

    // Binance Testnet CON autorización explícita: apertura y cierre PERMITIDOS
    process.env.ALLOW_TESTNET_EXECUTION = 'true';
    mockCcxtOrder.mockResolvedValue({ success: true, broker: 'binance', ticket: 'TN_1', symbol: 'BTCUSDT', side: 'buy', executedPrice: 50000 });
    mockCcxtClose.mockResolvedValue({ success: true, broker: 'binance', ticket: 'TN_1', symbol: 'BTCUSDT', side: 'sell' });
    expect((await binanceTest.executeOrder({ broker: 'binance', symbol: 'BTCUSDT', side: 'buy', quantity: 0.01 })).success).toBe(true);
    expect((await binanceTest.closePosition('TN_1')).success).toBe(true);
    delete process.env.ALLOW_TESTNET_EXECUTION;

    // Bybit Mainnet: apertura y cierre RECHAZADOS
    const bybitMain = new BybitAdapter({ apiKey: 'k', apiSecret: 's', environment: 'mainnet' });
    expect((await bybitMain.executeOrder({ broker: 'bybit', symbol: 'BTCUSDT', side: 'buy', quantity: 0.01 })).success).toBe(false);
    expect((await bybitMain.closePosition('BYBIT_REAL_1')).success).toBe(false);

    // MT5 REAL, CONTEST y DEMO (apertura Y cierre)
    const mt5 = new MT5Adapter({ userId: 1, accountId: 12, expectedLogin: '555', expectedServer: 'Srv' });
    mockMt5Ping.mockResolvedValue(true);
    mockMt5Positions.mockResolvedValue([
      { ticket: 700, symbol: 'EURUSD', side: 'buy', lot: 0.01, openPrice: 1.08, currentPrice: 1.09, profit: 10 },
    ]);

    // MT5 REAL -> apertura y cierre RECHAZADOS
    mockMt5Status.mockResolvedValue({
      connected: true,
      account: { login: 555, server: 'Srv', trade_mode: 'real', trade_mode_code: 2 },
    });
    expect((await mt5.executeOrder({ broker: 'mt5', symbol: 'EURUSD', side: 'buy', lot: 0.01 })).success).toBe(false);
    expect((await mt5.closePosition(700)).success).toBe(false);

    // MT5 CONTEST -> apertura y cierre RECHAZADOS
    mockMt5Status.mockResolvedValue({
      connected: true,
      account: { login: 555, server: 'Srv', trade_mode: 'contest', trade_mode_code: 1 },
    });
    expect((await mt5.executeOrder({ broker: 'mt5', symbol: 'EURUSD', side: 'buy', lot: 0.01 })).success).toBe(false);
    expect((await mt5.closePosition(700)).success).toBe(false);

    // MT5 DEMO -> apertura y cierre PERMITIDOS
    mockMt5Status.mockResolvedValue({
      connected: true,
      account: { login: 555, server: 'Srv', trade_mode: 'demo', trade_mode_code: 0 },
    });
    mockMt5Execute.mockResolvedValue({ success: true, ticket: 701, volume: 0.01, executedPrice: 1.085 });
    mockMt5Close.mockResolvedValue({ success: true, ticket: 700 });
    expect((await mt5.executeOrder({ broker: 'mt5', symbol: 'EURUSD', side: 'buy', lot: 0.01 })).success).toBe(true);
    expect((await mt5.closePosition(700)).success).toBe(true);
  });
});
