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
import path from 'path';
import { tradingEngine } from './TradingEngine';
import { OrderExecutor } from './OrderExecutor';
import { PositionReconciler } from './PositionReconciler';
import { MT5Adapter } from './adapters/MT5Adapter';
import { ccxtMarketOrder } from './ccxt/ccxtOps';
import { StrategyState } from './StrategyState';
import { mt5NativeService } from '../integrations/metatrader/mt5Native.service';
import { BrokerAccount, Trade } from '../models';
import * as riskService from '../services/risk.service';
import { restoreDatabaseBackup } from '../db/backup';
import sequelize from '../config/database';

describe('Etapa 2.1 — Validación Específica de Correcciones VAL-01 a VAL-06', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    process.env.PAPER_TRADING = 'false';
    process.env.FORCE_PAPER_TRADING = 'false';
    process.env.PAPER_MODE = 'false';
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('VAL-01a: MT5Adapter.getPositionsStrict lanza error ante desconexión y PositionReconciler NO cierra trades abiertos', async () => {
    process.env.MT_ENABLED = 'true';
    jest.spyOn(mt5NativeService, 'ping').mockResolvedValue(true);
    jest.spyOn(mt5NativeService, 'getStatus').mockResolvedValue({
      connected: false,
      sidecarRunning: true,
    } as any);

    const adapter = new MT5Adapter({ userId: 10, accountId: 5, expectedLogin: '12345' });
    await expect(adapter.getPositionsStrict()).rejects.toThrow('desconectada');

    const openTrade = {
      id: 301,
      userId: 10,
      strategyId: 9,
      brokerAccountId: 5,
      broker: 'mt5',
      symbol: 'EURUSD',
      side: 'buy',
      ticket: 'MT5-LIVE-301',
      status: 'open',
      entryPrice: 1.09,
      openedAt: new Date(),
      raw: {},
      update: jest.fn(),
    };
    jest.spyOn(Trade, 'findAll').mockResolvedValueOnce([openTrade] as any);

    const reconciler = new PositionReconciler();
    const res = await reconciler.reconcileAllOpenTrades({
      getPositionsStrict: jest.fn().mockRejectedValue(new Error('Terminal MetaTrader 5 desconectada')),
    });

    expect(res.groupsChecked).toBe(0);
    expect(res.reconciledClosed).toBe(0);
    expect(openTrade.update).not.toHaveBeenCalled();
  });

  it('VAL-01b: Binance Spot con openOrders vacío NO provoca falsos cierres en reconciliación', async () => {
    jest.spyOn(BrokerAccount, 'findOne').mockResolvedValueOnce({
      id: 22,
      userId: 10,
      brokerId: 'binance',
      accountName: 'Binance Spot Real',
      accountType: 'spot',
      environment: 'mainnet',
      status: 'connected',
      meta: { executionMode: 'live' },
      apiKeyEnc: null,
      apiSecretEnc: null,
    } as any);

    const strictRes = await tradingEngine.getPositionsStrict('binance', 10, 22);
    expect(strictRes.supportsPositionTickets).toBe(false);

    const spotTrade = {
      id: 302,
      userId: 10,
      strategyId: 15,
      brokerAccountId: 22,
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'buy',
      ticket: 'BIN-SPOT-302',
      status: 'open',
      entryPrice: 50000,
      openedAt: new Date(),
      raw: {},
      update: jest.fn(),
    };
    jest.spyOn(Trade, 'findAll').mockResolvedValueOnce([spotTrade] as any);

    const reconciler = new PositionReconciler();
    const res = await reconciler.reconcileAllOpenTrades({
      getPositionsStrict: jest.fn().mockResolvedValue({
        positions: [],
        supportsPositionTickets: false,
      }),
    });

    expect(res.groupsChecked).toBe(1);
    expect(res.reconciledClosed).toBe(0);
    expect(spotTrade.update).not.toHaveBeenCalled();
  });

  it('VAL-02: OrderExecutor.closeLeg permite cerrar posiciones perdedoras aunque el riesgo esté pausado', async () => {
    jest.spyOn(riskService, 'assertCanOpen').mockResolvedValue({
      ok: false,
      reason: 'Pérdida diaria excedida — worker pausado por riesgo',
    });
    jest.spyOn(riskService, 'recordBrokerResult').mockResolvedValue(undefined);
    jest.spyOn(tradingEngine, 'closePosition').mockResolvedValue({
      success: false,
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'sell',
      error: 'Spot requiere orden contraria',
    });

    const executeSpy = jest.spyOn(tradingEngine, 'execute').mockResolvedValue({
      success: true,
      broker: 'binance',
      ticket: 'BIN-CLOSE-99',
      symbol: 'BTCUSDT',
      side: 'sell',
      executedPrice: 48500,
    });
    jest.spyOn(Trade, 'update').mockResolvedValue([1] as any);

    const executor = new OrderExecutor();
    const states = new Map<number, StrategyState>([
      [
        7,
        {
          strategyId: 7,
          inPosition: true,
          side: 'buy',
          entryPrice: 50000,
          entryTime: Date.now() - 60_000,
          ticket: 'BIN-OPEN-7',
          tradeId: 700,
          quantity: 0.01,
        },
      ],
    ]);

    await executor.closeTrade(
      { id: 7, userId: 10, name: 'Bot Spot' } as any,
      { broker: 'binance', symbol: 'BTCUSDT', quantity: 0.01, brokerAccountId: 22 } as any,
      states.get(7)!,
      'stop_loss',
      states,
      48500
    );

    expect(executeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        side: 'sell',
        skipRiskCheck: true,
      })
    );
    expect(states.has(7)).toBe(false);
  });

  it('VAL-03: mt5_sidecar.py sin CORS abierto y mt5NativeService envía token y lanza en HTTP 401', async () => {
    const sidecarCode = fs.readFileSync(
      path.resolve(__dirname, '../integrations/metatrader/mt5_sidecar.py'),
      'utf-8'
    );
    expect(sidecarCode).not.toContain('Access-Control-Allow-Origin');
    expect(sidecarCode).toContain('X-Orion-Sidecar-Token');
    expect(sidecarCode).toContain('hmac.compare_digest');
    expect(sidecarCode).toContain('if self.headers.get("Origin"):');

    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ success: false, error: 'Token inválido' }),
    });
    global.fetch = fetchMock as any;

    await expect(mt5NativeService.getPositionsStrict(12345)).rejects.toThrow('HTTP 401');
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/positions?magic=12345'),
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Orion-Sidecar-Token': mt5NativeService.getSidecarToken(),
        }),
      })
    );
  });

  it('VAL-04: recuperar un trade pending de estrategia rehidrata el Map states en memoria', async () => {
    const staleDate = new Date(Date.now() - 5 * 60 * 1000);
    const pendingStratTrade = {
      id: 404,
      userId: 10,
      strategyId: 44,
      brokerAccountId: 5,
      broker: 'mt5',
      symbol: 'XAUUSD',
      side: 'buy',
      quantity: null,
      lot: 0.05,
      ticket: null,
      status: 'pending',
      entryPrice: 2400,
      openedAt: staleDate,
      raw: { clientOrderId: 'orion_st44_pending' },
      update: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Trade, 'findAll').mockResolvedValueOnce([pendingStratTrade] as any);
    const states = new Map<number, StrategyState>();

    const reconciler = new PositionReconciler();
    const res = await reconciler.reconcileAllOpenTrades(
      {
        getPositionsStrict: jest.fn().mockResolvedValue({
          supportsPositionTickets: true,
          positions: [
            {
              broker: 'mt5',
              ticket: 'MT5-RECOVERED-44',
              symbol: 'XAUUSD',
              side: 'buy',
              lot: 0.05,
              openPrice: 2402,
              currentPrice: 2410,
              profit: 40,
            },
          ],
        }),
      },
      states
    );

    expect(res.pendingResolved).toBe(1);
    expect(pendingStratTrade.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'open', ticket: 'MT5-RECOVERED-44' })
    );
    expect(states.get(44)).toEqual(
      expect.objectContaining({
        strategyId: 44,
        inPosition: true,
        side: 'buy',
        ticket: 'MT5-RECOVERED-44',
        tradeId: 404,
      })
    );
  });

  it('VAL-05: restoreDatabaseBackup sincroniza secuencias SERIAL (setval) y omite tablas sin secuencia', async () => {
    const fakeBackup = {
      createdAt: new Date().toISOString(),
      tables: {
        users: [{ id: 15, email: 'u15@test.com' }],
        integration_secrets: [{ id: 'lucy_directives', secretEnc: 'enc' }],
      },
    };
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    jest.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(fakeBackup));
    const querySpy = jest.spyOn(sequelize, 'query').mockResolvedValue([[]] as any);

    await restoreDatabaseBackup('val05_backup.json');

    expect(querySpy).toHaveBeenCalledWith(
      expect.stringContaining(`setval(pg_get_serial_sequence('"users"', 'id')`)
    );
    expect(querySpy).not.toHaveBeenCalledWith(
      expect.stringContaining(`pg_get_serial_sequence('"integration_secrets"'`)
    );
  });

  it('VAL-06a: OrderExecutor.openSpread usa Write-Ahead pending y no revierte pata 1 ante respuesta incierta en pata 2', async () => {
    jest.spyOn(riskService, 'assertCanOpen').mockResolvedValue({ ok: true });
    jest.spyOn(riskService, 'recordBrokerResult').mockResolvedValue(undefined);

    const leg1Row = { id: 901, raw: {}, update: jest.fn().mockResolvedValue(true) };
    const leg2Row = { id: 902, raw: {}, update: jest.fn().mockResolvedValue(true) };
    const createSpy = jest
      .spyOn(Trade, 'create')
      .mockResolvedValueOnce(leg1Row as any)
      .mockResolvedValueOnce(leg2Row as any);

    const execSpy = jest
      .spyOn(tradingEngine, 'execute')
      .mockResolvedValueOnce({
        success: true,
        broker: 'binance',
        ticket: 'LEG1-TICKET',
        symbol: 'BTCUSDT',
        side: 'buy',
        executedPrice: 50000,
      })
      .mockResolvedValueOnce({
        success: false,
        uncertain: true,
        broker: 'binance',
        symbol: 'ETHUSDT',
        side: 'sell',
        error: 'ETIMEDOUT',
      });

    const executor = new OrderExecutor();
    const closeLegSpy = jest.spyOn(executor, 'closeLeg');
    const states = new Map<number, StrategyState>();

    await executor.openSpread(
      { id: 50, userId: 10, name: 'Spread BTC/ETH' } as any,
      { broker: 'binance', symbol: 'BTCUSDT', pairSymbol: 'ETHUSDT', quantity: 0.01 } as any,
      { action: 'buy_spread', zScore: -2.4, price1: 50000, price2: 2500 } as any,
      states,
      []
    );

    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(createSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({ status: 'pending' }));
    expect(createSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ status: 'pending' }));
    expect(leg2Row.update).toHaveBeenCalledWith(
      expect.objectContaining({
        raw: expect.objectContaining({ ambiguousNetwork: true }),
      })
    );
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(closeLegSpy).not.toHaveBeenCalled();
  });

  it('VAL-06b: ccxtMarketOrder intenta colocar órdenes protectoras SL y TP nativas sin romper la entrada', async () => {
    const createOrder = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'ENTRY-1',
        symbol: 'BTC/USDT:USDT',
        side: 'buy',
        filled: 0.01,
        average: 50000,
      })
      .mockResolvedValueOnce({ id: 'SL-1' })
      .mockResolvedValueOnce({ id: 'TP-1' });

    const mockExchange: any = {
      options: { defaultType: 'swap' },
      markets: { 'BTC/USDT:USDT': { limits: { amount: { min: 0.001 } } } },
      loadMarkets: jest.fn(),
      amountToPrecision: jest.fn().mockReturnValue('0.01'),
      createOrder,
    };

    const res = await ccxtMarketOrder(mockExchange, 'bybit', {
      broker: 'bybit',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.01,
      sl: 49000,
      tp: 52000,
    });

    expect(res.success).toBe(true);
    expect(res.ticket).toBe('ENTRY-1');
    expect(createOrder).toHaveBeenCalledTimes(3);
    expect(res.raw?.protectiveOrders).toMatchObject({
      sl: { placed: true, ticket: 'SL-1', verifiedOnExchange: true },
      tp: { placed: true, ticket: 'TP-1', verifiedOnExchange: true },
    });
  });
});
