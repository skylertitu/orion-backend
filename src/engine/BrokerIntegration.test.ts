import { BinanceAdapter } from './adapters/BinanceAdapter';
import { BybitAdapter } from './adapters/BybitAdapter';
import { MT5Adapter } from './adapters/MT5Adapter';
import { ccxtMarketOrder, formatCcxtError, isAmbiguousNetworkError } from './ccxt/ccxtOps';
import { brokerAccountService } from '../services/brokerAccount.service';
import { BrokerAccount } from '../models';
import { tradingEngine } from './TradingEngine';
import { accountResolver } from './AccountResolver';
import { metatraderService } from '../integrations/metatrader/mt.service';

describe('Broker Integration & Resilience (Binance, Bybit & MT5)', () => {
  const savedAllowTestnet = process.env.ALLOW_TESTNET_EXECUTION;

  beforeEach(() => {
    jest.restoreAllMocks();
    process.env.PAPER_TRADING = 'false';
    delete process.env.ALLOW_TESTNET_EXECUTION;
  });

  afterEach(() => {
    process.env.PAPER_TRADING = 'false';
    if (savedAllowTestnet !== undefined) {
      process.env.ALLOW_TESTNET_EXECUTION = savedAllowTestnet;
    } else {
      delete process.env.ALLOW_TESTNET_EXECUTION;
    }
  });

  // ============================================================
  // SUITE 1 — Binance: Credenciales, Precisión, Resiliencia
  // ============================================================
  describe('1. Binance — Validar Credenciales, Permisos y Conectividad', () => {
    it('accepts connection when credentials are valid and balance is retrieved', async () => {
      const adapter = new BinanceAdapter({
        apiKey: 'valid-api-key',
        apiSecret: 'valid-api-secret',
        environment: 'testnet',
      });

      const mockExchange: any = {
        fetchTicker: jest.fn().mockResolvedValue({ last: 65000 }),
        fetchBalance: jest.fn().mockResolvedValue({ total: { USDT: 1000 } }),
      };
      (adapter as any).exchange = mockExchange;

      const connected = await adapter.isConnected();
      expect(connected).toBe(true);
      expect(mockExchange.fetchBalance).toHaveBeenCalled();
    });

    it('rejects connection when API credentials are rejected by the exchange', async () => {
      const adapter = new BinanceAdapter({
        apiKey: 'bad-api-key',
        apiSecret: 'bad-api-secret',
        environment: 'testnet',
      });

      const authError = new Error('Invalid API-key, IP, or permissions for action');
      authError.name = 'AuthenticationError';

      const mockExchange: any = {
        fetchTicker: jest.fn().mockResolvedValue({ last: 65000 }),
        fetchBalance: jest.fn().mockRejectedValue(authError),
      };
      (adapter as any).exchange = mockExchange;

      // Mock legacy fallback HTTP response as 401 Unauthorized
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' }),
      } as any);

      const connected = await adapter.isConnected();
      expect(connected).toBe(false);
    });

    it('updates BrokerAccount status to error and sets informative error message on invalid credentials', async () => {
      const mockAccount = {
        id: 42,
        userId: 10,
        brokerId: 'binance',
        accountName: 'Binance Live',
        accountType: 'spot',
        environment: 'mainnet',
        status: 'pending',
        isPrimary: true,
        meta: { executionMode: 'live' },
        apiKeyEnc: 'enc-bad-key',
        apiSecretEnc: 'enc-bad-secret',
        createdAt: new Date(),
        updatedAt: new Date(),
        update: jest.fn().mockResolvedValue(true),
      };

      jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue(mockAccount as any);

      const mockAdapter = {
        isConnected: jest.fn().mockResolvedValue(false),
      };
      jest.spyOn(accountResolver, 'resolveAdapter').mockResolvedValue({
        resolved: {
          accountId: 42,
          userId: 10,
          brokerId: 'binance',
          accountName: 'Binance Live',
          accountType: 'spot',
          environment: 'mainnet',
          executionMode: 'live',
          status: 'pending',
          externalRef: null,
          meta: {},
          credentials: { apiKey: 'key', apiSecret: 'secret', passphrase: '', accessToken: '', refreshToken: '' },
        },
        adapter: mockAdapter as any,
      });

      const result = await brokerAccountService.testConnection(10, 42);

      expect(result.connected).toBe(false);
      expect(result.status).toBe('failed');
      expect(result.message).toContain('Credenciales o permisos rechazados por BINANCE');
      expect(mockAccount.update).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'error',
          lastError: expect.stringContaining('Credenciales o permisos rechazados'),
        })
      );
    });
  });

  // ============================================================
  // SUITE 2 — Precisión Decimal, Cantidades Mínimas y Filtros
  // ============================================================
  describe('2. Precisión Decimal, Cantidades Mínimas y Filtros del Exchange', () => {
    it('automatically formats quantity to exchange decimal precision stepSize', async () => {
      const mockExchange: any = {
        markets: {
          'BTC/USDT': {
            symbol: 'BTC/USDT',
            precision: { amount: 4 },
            limits: { amount: { min: 0.0001, max: 100 } },
          },
        },
        loadMarkets: jest.fn().mockResolvedValue({}),
        amountToPrecision: jest.fn().mockReturnValue('0.1234'),
        createOrder: jest.fn().mockResolvedValue({
          id: 'BINANCE-FILL-1',
          symbol: 'BTC/USDT',
          side: 'buy',
          amount: 0.1234,
          price: 65000,
          average: 65000,
          filled: 0.1234,
        }),
      };

      const result = await ccxtMarketOrder(mockExchange, 'binance', {
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.123456789, // 9 decimal places
      });

      expect(mockExchange.amountToPrecision).toHaveBeenCalledWith('BTC/USDT', 0.123456789);
      expect(mockExchange.createOrder).toHaveBeenCalledWith(
        'BTC/USDT',
        'market',
        'buy',
        0.1234,
        undefined,
        expect.anything()
      );
      expect(result.success).toBe(true);
      expect(result.quantity).toBe(0.1234);
    });

    it('rejects order with clear error when quantity is below exchange minimum lot size', async () => {
      const mockExchange: any = {
        markets: {
          'BTC/USDT': {
            symbol: 'BTC/USDT',
            limits: { amount: { min: 0.001 } },
          },
        },
        loadMarkets: jest.fn().mockResolvedValue({}),
        amountToPrecision: jest.fn().mockReturnValue('0.0001'),
        createOrder: jest.fn(),
      };

      const result = await ccxtMarketOrder(mockExchange, 'binance', {
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.0001, // Below 0.001 min limit
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('inferior al mínimo permitido por el broker');
      expect(mockExchange.createOrder).not.toHaveBeenCalled();
    });

    it('formats exchange filter failure (-1013) cleanly in direct Binance adapter', () => {
      const adapter = new BinanceAdapter();
      const formatted = (adapter as any).formatBinanceError(
        { code: -1013, msg: 'Filter failure: MIN_NOTIONAL' },
        400
      );

      expect(formatted).toContain('[Filtro de orden]');
      expect(formatted).toContain('MIN_NOTIONAL');
    });
  });

  // ============================================================
  // SUITE 3 — Desconexiones, Rate Limit y Respuestas Ambiguas
  // ============================================================
  describe('3. Desconexiones, Límite de Solicitudes y Respuestas Ambiguas', () => {
    it('translates 429 RateLimitExceeded error into an explicit rate-limit message', () => {
      const rateErr = new Error('binance 429 Too Many Requests - IP banned or rate limit exceeded');
      rateErr.name = 'RateLimitExceeded';

      const formatted = formatCcxtError(rateErr);
      expect(formatted).toContain('[RateLimit]');
      expect(formatted).toContain('Límite de solicitudes del exchange alcanzado');
    });

    it('detects ambiguous network timeout errors', () => {
      const timeoutErr = new Error('connect ETIMEDOUT 18.156.128.12:443');
      const resetErr = new Error('read ECONNRESET');
      const regularErr = new Error('Balance insufficient');

      expect(isAmbiguousNetworkError(timeoutErr)).toBe(true);
      expect(isAmbiguousNetworkError(resetErr)).toBe(true);
      expect(isAmbiguousNetworkError(regularErr)).toBe(false);
    });

    it('recovers ambiguous order on timeout by querying recent orders using clientOrderId', async () => {
      const timeoutErr = new Error('Request timed out: Gateway Timeout (504)');
      timeoutErr.name = 'RequestTimeout';

      const mockExchange: any = {
        markets: {},
        loadMarkets: jest.fn().mockResolvedValue({}),
        has: { fetchOrder: true, fetchOrders: true },
        createOrder: jest.fn().mockRejectedValue(timeoutErr),
        // fetchOrder con clientOrderId devuelve error (comportamiento real de Binance/Bybit)
        fetchOrder: jest.fn().mockRejectedValue(new Error('Order not found by clientOrderId')),
        // Primera consulta preventiva (antes de enviar): orden aún no existe en el exchange.
        // Segunda consulta (tras timeout): orden sí llegó al exchange y se recupera.
        fetchOrders: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: 'ORDER-MATCHED-ON-EXCHANGE-999',
              symbol: 'BTC/USDT',
              status: 'closed',
              side: 'buy',
              amount: 0.05,
              filled: 0.05,
              price: 65100,
              average: 65100,
              clientOrderId: 'orion_ambiguous_123',
              info: { origClientOrderId: 'orion_ambiguous_123' },
            },
          ]),
      };

      const result = await ccxtMarketOrder(mockExchange, 'binance', {
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.05,
        clientOrderId: 'orion_ambiguous_123',
      });

      expect(mockExchange.createOrder).toHaveBeenCalled();
      expect(result.success).toBe(true);
      expect(result.ticket).toBe('ORDER-MATCHED-ON-EXCHANGE-999');
      expect((result.raw as any).recoveredAmbiguous).toBe(true);
    });

    it('returns network error when recovery also fails', async () => {
      const timeoutErr = new Error('connect ETIMEDOUT');
      timeoutErr.name = 'NetworkError';

      const mockExchange: any = {
        markets: {},
        loadMarkets: jest.fn().mockResolvedValue({}),
        has: { fetchOrder: false, fetchOrders: false },
        createOrder: jest.fn().mockRejectedValue(timeoutErr),
      };

      const result = await ccxtMarketOrder(mockExchange, 'binance', {
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.05,
        clientOrderId: 'orion_no_recovery',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('[Error de red / Timeout]');
    });
  });

  // ============================================================
  // SUITE 4 — Paper Trading vs Operativa Real
  // ============================================================
  describe('4. Aislamiento Estricto: Paper Trading vs Operativa Real', () => {
    it('routes demo orders strictly to paperFill without calling broker executeOrder', async () => {
      const mockLiveAdapter = {
        brokerId: 'binance',
        label: 'Binance Spot',
        isConnected: jest.fn().mockResolvedValue(true),
        getPrice: jest.fn().mockResolvedValue(60000),
        executeOrder: jest.fn(), // MUST NOT BE CALLED
      };

      jest.spyOn(accountResolver, 'resolveAdapter').mockResolvedValue({
        resolved: {
          accountId: 5,
          userId: 1,
          brokerId: 'binance',
          accountName: 'Demo Account',
          accountType: 'spot',
          environment: 'testnet',
          executionMode: 'demo', // DEMO MODE
          status: 'connected',
          externalRef: null,
          meta: { executionMode: 'demo' },
          credentials: { apiKey: 'key', apiSecret: 'secret', passphrase: '', accessToken: '', refreshToken: '' },
        },
        adapter: mockLiveAdapter as any,
      });

      const result = await tradingEngine.execute({
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.1,
        userId: 1,
        brokerAccountId: 5,
      });

      expect(result.success).toBe(true);
      expect(String(result.ticket)).toMatch(/^SIMULATED-/);
      expect((result.raw as any).mode).toBe('demo');
      expect(mockLiveAdapter.executeOrder).not.toHaveBeenCalled();
    });

    it('forces paper execution when global PAPER_TRADING=true even if account is configured as live', async () => {
      process.env.PAPER_TRADING = 'true';

      const mockLiveAdapter = {
        brokerId: 'binance',
        label: 'Binance Spot',
        isConnected: jest.fn().mockResolvedValue(true),
        getPrice: jest.fn().mockResolvedValue(60000),
        executeOrder: jest.fn(), // MUST NOT BE CALLED
      };

      jest.spyOn(accountResolver, 'resolveAdapter').mockResolvedValue({
        resolved: {
          accountId: 6,
          userId: 2,
          brokerId: 'binance',
          accountName: 'Live Account with Real Money',
          accountType: 'spot',
          environment: 'mainnet',
          executionMode: 'live', // Configured as LIVE
          status: 'connected',
          externalRef: null,
          meta: { executionMode: 'live' },
          credentials: { apiKey: 'live_key', apiSecret: 'live_secret', passphrase: '', accessToken: '', refreshToken: '' },
        },
        adapter: mockLiveAdapter as any,
      });

      const result = await tradingEngine.execute({
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.1,
        userId: 2,
        brokerAccountId: 6,
      });

      expect(result.success).toBe(true);
      expect(String(result.ticket)).toMatch(/^SIMULATED-/);
      expect((result.raw as any).mode).toBe('demo');
      expect(mockLiveAdapter.executeOrder).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // SUITE 5 — Bybit: Spot y Futuros (Linear)
  // ============================================================
  describe('5. Bybit — Conectividad, Spot y Futuros', () => {
    it('connects successfully with valid Bybit credentials via CCXT', async () => {
      const adapter = new BybitAdapter({
        apiKey: 'valid-bybit-key',
        apiSecret: 'valid-bybit-secret',
        environment: 'testnet',
      });

      const mockExchange: any = {
        fetchTicker: jest.fn().mockResolvedValue({ last: 65000 }),
        fetchBalance: jest.fn().mockResolvedValue({ total: { USDT: 500 } }),
      };
      (adapter as any).exchange = mockExchange;

      const connected = await adapter.isConnected();
      expect(connected).toBe(true);
      expect(mockExchange.fetchBalance).toHaveBeenCalled();
    });

    it('rejects connection when Bybit API credentials are invalid via CCXT', async () => {
      const adapter = new BybitAdapter({
        apiKey: 'bad-bybit-key',
        apiSecret: 'bad-bybit-secret',
        environment: 'testnet',
      });

      const authError = new Error('Bybit: invalid API key or signature');
      authError.name = 'AuthenticationError';

      const mockExchange: any = {
        fetchTicker: jest.fn().mockResolvedValue({ last: 65000 }),
        fetchBalance: jest.fn().mockRejectedValue(authError),
      };
      (adapter as any).exchange = mockExchange;

      // Legacy fallback: publicGet succeeds but privateGet 403
      global.fetch = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ retCode: 0, result: { list: [{ lastPrice: '65000' }] } }),
        } as any)
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
          text: async () => 'Forbidden',
        } as any);

      await expect(adapter.isConnected()).rejects.toThrow();
    });

    it('executes spot market order via CCXT on Bybit', async () => {
      const adapter = new BybitAdapter({
        apiKey: 'valid-key',
        apiSecret: 'valid-secret',
        accountType: 'spot',
      });

      const mockExchange: any = {
        markets: { 'BTC/USDT': { limits: { amount: { min: 0.0001 } } } },
        loadMarkets: jest.fn().mockResolvedValue({}),
        amountToPrecision: jest.fn().mockReturnValue('0.05'),
        createOrder: jest.fn().mockResolvedValue({
          id: 'BYBIT-ORDER-777',
          symbol: 'BTC/USDT',
          side: 'buy',
          amount: 0.05,
          filled: 0.05,
          average: 65000,
        }),
      };
      (adapter as any).exchange = mockExchange;

      const result = await adapter.executeOrder({
        broker: 'bybit',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.05,
        userId: 1,
      });

      expect(result.success).toBe(true);
      expect(result.ticket).toBe('BYBIT-ORDER-777');
      expect(result.broker).toBe('bybit');
    });

    it('returns paper_trading ticket when Bybit has no credentials and PAPER_TRADING=true', async () => {
      process.env.PAPER_TRADING = 'true';
      const adapter = new BybitAdapter();
      (adapter as any).apiKey = '';
      (adapter as any).apiSecret = '';

      // getPrice mock (CCXT disabled, falls back to legacy public endpoint)
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        text: async () => JSON.stringify({ retCode: 0, result: { list: [{ lastPrice: '65000' }] } }),
      } as any);

      const result = await adapter.executeOrder({
        broker: 'bybit',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.01,
      });

      expect(result.success).toBe(true);
      expect(String(result.ticket)).toMatch(/^SIMULATED-/);
      expect((result.raw as any).mode).toBe('paper_trading');
    });

    it('returns error on Bybit HTTP 403 in private endpoint', async () => {
      const adapter = new BybitAdapter({
        apiKey: 'geo-blocked-key',
        apiSecret: 'geo-blocked-secret',
      });
      // Deshabilitar CCXT para forzar path legacy
      const originalIsCcxtEnabled = require('./ccxt/ccxtConfig').isCcxtEnabled;
      jest.spyOn(require('./ccxt/ccxtConfig'), 'isCcxtEnabled').mockReturnValue(false);

      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 403,
        text: async () => 'The request is blocked because cloud access from your country',
      } as any);

      await expect(
        (adapter as any).privateGet('/v5/account/wallet-balance', { accountType: 'UNIFIED' })
      ).rejects.toThrow('Bybit bloquea este pais');

      jest.spyOn(require('./ccxt/ccxtConfig'), 'isCcxtEnabled').mockRestore?.();
    });
  });

  // ============================================================
  // SUITE 6 — MT5: Aislamiento por magic, PING y comandos
  // ============================================================
  describe('6. MT5 — Aislamiento por Cuenta, Ping y Comandos', () => {
    it('returns false for isConnected when MT_ENABLED is not set', async () => {
      delete process.env.MT_ENABLED;
      const adapter = new MT5Adapter({ userId: 1, accountId: 10 });
      const connected = await adapter.isConnected();
      expect(connected).toBe(false);
    });

    it('returns true for isConnected when MT_ENABLED=true and metatrader pings OK', async () => {
      process.env.MT_ENABLED = 'true';
      jest.spyOn(metatraderService, 'ping').mockResolvedValue(true);

      const adapter = new MT5Adapter({ userId: 1, accountId: 10 });
      const connected = await adapter.isConnected();
      expect(connected).toBe(true);

      delete process.env.MT_ENABLED;
    });

    it('returns error when executeOrder is called without accountId', async () => {
      const adapter = new MT5Adapter(); // Sin userId ni accountId
      const result = await adapter.executeOrder({
        broker: 'mt5',
        symbol: 'EURUSD',
        side: 'buy',
        lot: 0.01,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Conecta una cuenta MetaTrader');
    });

    it('successfully executes buy market order via MetaTrader service', async () => {
      jest.spyOn(metatraderService, 'buyMarket').mockResolvedValue({
        status: 'OK',
        ticket: 123456,
        symbol: 'EURUSD',
        lots: 0.01,
        openPrice: 1.0850,
      } as any);

      const adapter = new MT5Adapter({ userId: 1, accountId: 10 });
      const result = await adapter.executeOrder({
        broker: 'mt5',
        symbol: 'EURUSD',
        side: 'buy',
        lot: 0.01,
      });

      expect(result.success).toBe(true);
      expect(result.ticket).toBe(123456);
      expect(result.broker).toBe('mt5');
      expect(result.executedPrice).toBe(1.0850);
    });

    it('returns error when MetaTrader service returns ERROR status', async () => {
      jest.spyOn(metatraderService, 'sellMarket').mockResolvedValue({
        status: 'ERROR',
        error: 'Not enough money',
      } as any);

      const adapter = new MT5Adapter({ userId: 1, accountId: 10 });
      const result = await adapter.executeOrder({
        broker: 'mt5',
        symbol: 'GBPUSD',
        side: 'sell',
        lot: 1.0,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Not enough money');
    });

    it('only returns positions owned by this account magic number', async () => {
      // magicForAccount(10) = MT_MAGIC_BASE(20240000) + 10 = 20240010
      // commentForAccount(1, 10) = 'Orion:u1:a10'
      jest.spyOn(metatraderService, 'getPositions').mockResolvedValue({
        status: 'OK',
        positions: [
          { ticket: 111, symbol: 'EURUSD', type: 'buy', lots: 0.01, magic: 20240010, comment: 'Orion:u1:a10', openPrice: 1.085, currentPrice: 1.09, profit: 5, sl: 0, tp: 0 },
          { ticket: 222, symbol: 'BTCUSD', type: 'sell', lots: 0.05, magic: 20240099, comment: 'Orion:u9:a99', openPrice: 65000, currentPrice: 64500, profit: 25, sl: 0, tp: 0 },
        ],
      } as any);

      const adapter = new MT5Adapter({ userId: 1, accountId: 10 });
      const positions = await adapter.getPositions();

      // Solo debe devolver la posición con magic=20240010 (accountId=10)
      expect(positions).toHaveLength(1);
      expect(positions[0].ticket).toBe(111);
    });

    it('refuses to close position that does not belong to this account', async () => {
      jest.spyOn(metatraderService, 'getPositions').mockResolvedValue({
        status: 'OK',
        positions: [
          // ticket 999 pertenece a accountId=99 (magic=20240099), NO a accountId=10 (magic=20240010)
          { ticket: 999, symbol: 'EURUSD', type: 'buy', lots: 0.01, magic: 20240099, comment: 'Orion:u9:a99', openPrice: 1.085, currentPrice: 1.09, profit: 5, sl: 0, tp: 0 },
        ],
      } as any);

      const adapter = new MT5Adapter({ userId: 1, accountId: 10 });
      const result = await adapter.closePosition(999);

      expect(result.success).toBe(false);
      expect(result.error).toContain('no pertenece a tu cuenta');
    });
  });

  // ============================================================
  // SUITE 7 — executionMode: mainnet sin meta → live
  // ============================================================
  describe('7. executionModeOf — lógica de modo de ejecución', () => {
    const { executionModeOf } = require('./executionMode');

    it('returns live for mainnet account without explicit meta', () => {
      expect(executionModeOf(null, 'mainnet')).toBe('live');
      expect(executionModeOf({}, 'mainnet')).toBe('live');
    });

    it('returns demo for testnet regardless of meta', () => {
      expect(executionModeOf({ executionMode: 'live' }, 'testnet')).toBe('demo');
    });

    it('returns demo when meta.executionMode is demo, even in mainnet', () => {
      expect(executionModeOf({ executionMode: 'demo' }, 'mainnet')).toBe('demo');
    });

    it('returns demo as safe fallback when no info is provided', () => {
      expect(executionModeOf(null, undefined)).toBe('demo');
      expect(executionModeOf(null, '')).toBe('demo');
    });

    it('returns demo when PAPER_TRADING=true regardless of meta or environment', () => {
      process.env.PAPER_TRADING = 'true';
      expect(executionModeOf({ executionMode: 'live' }, 'mainnet')).toBe('demo');
      delete process.env.PAPER_TRADING;
    });
  });
});
