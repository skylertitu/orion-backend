import { tradingEngine } from './TradingEngine';
import { accountResolver } from './AccountResolver';
import { Trade, BrokerAccount } from '../models';
import * as riskService from '../services/risk.service';
import { IBrokerAdapter } from './IBrokerAdapter';
import { PositionReconciler } from './PositionReconciler';
import { StrategyState } from './StrategyState';

describe('Order Lifecycle, Idempotency & Reconciliation Tests', () => {
  const reconciler = new PositionReconciler();

  const mockAdapter: IBrokerAdapter = {
    brokerId: 'binance',
    label: 'Mock Binance',
    isConnected: jest.fn().mockResolvedValue(true),
    getPrice: jest.fn().mockResolvedValue(50000),
    getPositions: jest.fn().mockResolvedValue([]),
    executeOrder: jest.fn(),
    closePosition: jest.fn(),
  };

  const mockMt5Adapter: IBrokerAdapter = {
    brokerId: 'mt5',
    label: 'Mock MetaTrader 5',
    isConnected: jest.fn().mockResolvedValue(true),
    getPrice: jest.fn().mockResolvedValue(1.0850),
    getPositions: jest.fn().mockResolvedValue([]),
    executeOrder: jest.fn().mockResolvedValue({
      success: true,
      ticket: 'MT5_TICKET_901',
      executedPrice: 1.0850,
      executedQuantity: 0.1,
      status: 'filled',
    }),
    closePosition: jest.fn().mockResolvedValue(true),
  };

  beforeAll(() => {
    tradingEngine.register(mockAdapter);
    tradingEngine.register(mockMt5Adapter);
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    mockMt5Adapter.executeOrder = jest.fn().mockResolvedValue({
      success: true,
      ticket: 'MT5_TICKET_901',
      executedPrice: 1.0850,
      executedQuantity: 0.1,
      status: 'filled',
    });
    mockMt5Adapter.getPrice = jest.fn().mockResolvedValue(1.0850);
    jest.spyOn(accountResolver, 'createAdapter').mockImplementation((acc: any) => {
      if (acc?.brokerId === 'mt5' || acc?.broker === 'mt5') return mockMt5Adapter;
      return mockAdapter;
    });
  });

  describe('1. Idempotency via clientOrderId', () => {
    it('returns existing trade and skips broker order when clientOrderId already exists', async () => {
      const existingTrade: any = {
        id: 101,
        userId: 1,
        ticket: 'EXCHANGE_TICKET_101',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.5,
        entryPrice: 48000,
        raw: { clientOrderId: 'orion_dup_123' },
      };

      jest.spyOn(Trade, 'findAll').mockResolvedValue([existingTrade] as any);
      const executeSpy = jest.spyOn(mockAdapter, 'executeOrder');

      const result = await tradingEngine.execute({
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.5,
        userId: 1,
        clientOrderId: 'orion_dup_123',
      });

      expect(result.success).toBe(true);
      expect(result.ticket).toBe('EXCHANGE_TICKET_101');
      expect(result.executedPrice).toBe(48000);
      expect(result.raw?.idempotentReplay).toBe(true);
      expect(executeSpy).not.toHaveBeenCalled();
    });
  });

  describe('2. Order Execution & Failed Orders', () => {
    it('handles broker rejection cleanly', async () => {
      jest.spyOn(riskService, 'assertCanOpen').mockResolvedValueOnce({ ok: true });
      jest.spyOn(Trade, 'findAll').mockResolvedValue([] as any);
      jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue({
        id: 1,
        userId: 1,
        brokerId: 'binance',
        status: 'active',
        meta: { executionMode: 'live' },
        credentials: {},
      } as any);

      (mockAdapter.executeOrder as jest.Mock).mockResolvedValueOnce({
        success: false,
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        error: 'Insufficient margin for requested lot size',
      });

      const result = await tradingEngine.execute({
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 10,
        userId: 1,
        clientOrderId: 'order_failed_test',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Insufficient margin');
    });
  });

  describe('3. Reconciliation with Broker after Worker Restart', () => {
    it('restores open trades from DB into in-memory strategy states', async () => {
      const openDbTrades: any = [
        {
          id: 501,
          strategyId: 10,
          userId: 1,
          ticket: 'TICKET-501',
          side: 'buy',
          entryPrice: 50000,
          openedAt: new Date(Date.now() - 60000),
          quantity: 1,
          raw: {},
        },
      ];

      jest.spyOn(Trade, 'findAll').mockResolvedValue(openDbTrades as any);
      const states = new Map<number, StrategyState>();

      const count = await reconciler.restoreOpenTrades(states);

      expect(count).toBe(1);
      expect(states.has(10)).toBe(true);
      const restored = states.get(10);
      expect(restored?.inPosition).toBe(true);
      expect(restored?.ticket).toBe('TICKET-501');
      expect(restored?.entryPrice).toBe(50000);
    });

    it('detects trades closed externally on the broker and reconciles DB & state', async () => {
      const mockTrade: any = {
        id: 601,
        userId: 1,
        broker: 'binance',
        strategyId: 20,
        ticket: 'TICKET-EXTERNALLY-CLOSED',
        status: 'open',
        update: jest.fn().mockImplementation((updates) => Object.assign(mockTrade, updates)),
      };

      jest.spyOn(Trade, 'findAll').mockResolvedValue([mockTrade] as any);

      const states = new Map<number, StrategyState>();
      states.set(20, {
        strategyId: 20,
        inPosition: true,
        side: 'buy',
        entryPrice: 50000,
        entryTime: Date.now() - 3600000,
        ticket: 'TICKET-EXTERNALLY-CLOSED',
        tradeId: 601,
      });

      // Live broker positions returned from exchange does NOT contain TICKET-EXTERNALLY-CLOSED (e.g. SL hit)
      const liveBrokerPositions = [
        { broker: 'binance' as const, ticket: 'SOME-OTHER-TICKET', symbol: 'ETHUSDT', side: 'buy' as const, openPrice: 3000, currentPrice: 3100, profit: 100 },
      ];

      const { reconciledClosed, openMatched } = await reconciler.reconcileWithBroker(
        1,
        'binance',
        liveBrokerPositions,
        states
      );

      expect(reconciledClosed).toBe(1);
      expect(openMatched).toBe(0);
      expect(mockTrade.status).toBe('closed');
      expect(mockTrade.closeReason).toBe('reconciled_closed_on_broker');
      // In-memory state for strategy #20 must be cleared so it can take new trades
      expect(states.has(20)).toBe(false);
    });
  });

  describe('4. Multi-Market Execution (Forex, Commodities & Crypto)', () => {
    let savedForce: string | undefined;
    let savedPaper: string | undefined;
    let savedAllowTestnet: string | undefined;

    beforeEach(() => {
      savedForce = process.env.FORCE_PAPER_TRADING;
      savedPaper = process.env.PAPER_TRADING;
      savedAllowTestnet = process.env.ALLOW_TESTNET_EXECUTION;
      delete process.env.FORCE_PAPER_TRADING;
      delete process.env.PAPER_TRADING;
      delete process.env.ALLOW_TESTNET_EXECUTION;
      jest.spyOn(riskService, 'assertCanOpen').mockResolvedValue({ ok: true });
      jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue(null);
      jest.spyOn(Trade, 'findAll').mockResolvedValue([]);
    });

    afterEach(() => {
      if (savedForce !== undefined) process.env.FORCE_PAPER_TRADING = savedForce;
      if (savedPaper !== undefined) process.env.PAPER_TRADING = savedPaper;
      if (savedAllowTestnet !== undefined) process.env.ALLOW_TESTNET_EXECUTION = savedAllowTestnet;
      else delete process.env.ALLOW_TESTNET_EXECUTION;
    });

    it('executes Forex EURUSD order on MT5 without corrupting symbol into USDT', async () => {
      jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue({
        id: 15,
        userId: 2,
        brokerId: 'mt5',
        status: 'active',
        environment: 'mainnet',
        isPaperTrading: false,
        paperBalance: 10000,
        meta: { executionMode: 'live' },
      } as any);

      jest.spyOn(Trade, 'findAll').mockResolvedValue([]);
      jest.spyOn(Trade, 'create').mockResolvedValue({ id: 901 } as any);

      const result = await tradingEngine.execute({
        broker: 'mt5',
        symbol: 'EURUSD',
        side: 'buy',
        quantity: 0.1,
        userId: 2,
        clientOrderId: 'mt5_fx_order_1',
      });

      expect(result.success).toBe(true);
      expect(result.ticket).toBe('MT5_TICKET_901');
      expect(mockMt5Adapter.executeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          symbol: 'EURUSD',
          side: 'buy',
          quantity: 0.1,
        })
      );
    });

    it('executes Gold XAUUSD commodity order on MT5 preserving exact symbol', async () => {
      jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue({
        id: 15,
        userId: 2,
        brokerId: 'mt5',
        status: 'active',
        environment: 'mainnet',
        isPaperTrading: false,
        paperBalance: 10000,
        meta: { executionMode: 'live' },
      } as any);

      jest.spyOn(Trade, 'findAll').mockResolvedValue([]);
      jest.spyOn(Trade, 'create').mockResolvedValue({ id: 902 } as any);

      const result = await tradingEngine.execute({
        broker: 'mt5',
        symbol: 'XAUUSD',
        side: 'buy',
        quantity: 0.05,
        userId: 2,
        clientOrderId: 'mt5_gold_order_1',
      });

      expect(result.success).toBe(true);
      expect(mockMt5Adapter.executeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          symbol: 'XAUUSD',
        })
      );
    });

    it('simulates Forex EURUSD Paper Trading with slippage and realistic pnl', async () => {
      process.env.FORCE_PAPER_TRADING = 'true';

      const result = await tradingEngine.execute({
        broker: 'mt5',
        symbol: 'EURUSD',
        side: 'buy',
        quantity: 0.1,
        userId: 2,
      });

      expect(result.success).toBe(true);
      expect(result.symbol).toBe('EURUSD');
      expect(String(result.ticket)).toMatch(/^SIMULATED-/);
      expect(result.raw?.mode).toBe('demo');
    });
  });
});
