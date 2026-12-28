import type { Exchange } from 'ccxt';
import {
  ccxtCancelOpenOrdersForSymbol,
  ccxtClosePosition,
  ccxtMarketOrder,
} from './ccxt/ccxtOps';

function buildMockBinanceExchange(overrides: Record<string, any> = {}): Exchange {
  return {
    options: { defaultType: 'spot' },
    markets: {
      'BTC/USDT': {
        id: 'BTCUSDT',
        symbol: 'BTC/USDT',
        limits: { amount: { min: 0.00001 } },
      },
    },
    has: {
      fetchOrder: true,
      fetchOrders: true,
      fetchOpenOrders: true,
      cancelOrder: true,
    },
    amountToPrecision: (_s: string, v: number) => String(Number(v.toFixed(6))),
    priceToPrecision: (_s: string, v: number) => String(Number(v.toFixed(2))),
    loadMarkets: jest.fn().mockResolvedValue({}),
    fetchOrders: jest.fn().mockResolvedValue([]),
    fetchOpenOrders: jest.fn().mockResolvedValue([]),
    fetchOrder: jest.fn().mockResolvedValue({ id: '1', status: 'canceled' }),
    createOrder: jest.fn().mockResolvedValue({
      id: '90001',
      symbol: 'BTC/USDT',
      side: 'buy',
      filled: 0.002,
      amount: 0.002,
      average: 50000,
      status: 'closed',
    }),
    cancelOrder: jest.fn().mockResolvedValue({
      id: '90001',
      symbol: 'BTC/USDT',
      side: 'buy',
      amount: 0.002,
      status: 'canceled',
    }),
    ...overrides,
  } as unknown as Exchange;
}

describe('Etapa 3.3.2 Fase 4 — Correcciones reales Binance Spot (F4-BUG-01, F4-BUG-02, F4-BUG-03)', () => {
  test('F4-BUG-01: ccxtClosePosition resuelve symbol desde fetchOpenOrders, cancela con symbol y confirma estado', async () => {
    const cancelOrder = jest.fn().mockResolvedValue({
      id: '9226251',
      symbol: 'BTC/USDT',
      side: 'buy',
      amount: 0.001,
      status: 'canceled',
    });
    const fetchOrder = jest.fn().mockResolvedValue({
      id: '9226251',
      symbol: 'BTC/USDT',
      status: 'canceled',
    });
    const ex = buildMockBinanceExchange({
      fetchOpenOrders: jest.fn().mockResolvedValue([
        { id: '9226251', symbol: 'BTC/USDT', side: 'buy', amount: 0.001, status: 'open' },
      ]),
      cancelOrder,
      fetchOrder,
    });

    const res = await ccxtClosePosition(ex, 'binance', '9226251');

    expect(res.success).toBe(true);
    expect(cancelOrder).toHaveBeenCalledWith('9226251', 'BTC/USDT');
    expect(fetchOrder).toHaveBeenCalledWith('9226251', 'BTC/USDT');
    expect(res.symbol).toBe('BTCUSDT');
    expect(res.raw?.verifiedOnExchange).toBe(true);
    expect(res.raw?.confirmedStatus).toBe('canceled');
  });

  test('F4-BUG-01: ccxtClosePosition rechaza cancelar una orden que no pertenece a las órdenes abiertas de la cuenta', async () => {
    const cancelOrder = jest.fn();
    const ex = buildMockBinanceExchange({
      fetchOpenOrders: jest.fn().mockResolvedValue([]),
      cancelOrder,
    });

    const res = await ccxtClosePosition(ex, 'binance', '9999999');

    expect(res.success).toBe(false);
    expect(res.error).toContain('no encontrada');
    expect(cancelOrder).not.toHaveBeenCalled();
  });

  test('F4-BUG-02: SL y TP simultáneos en Binance Spot colocan orden OCO y verifican ambas patas abiertas en el exchange', async () => {
    const privatePostOrderListOco = jest.fn().mockResolvedValue({
      orderListId: 777123,
      orderReports: [
        { orderId: 88001, type: 'STOP_LOSS_LIMIT', status: 'NEW' },
        { orderId: 88002, type: 'LIMIT_MAKER', status: 'NEW' },
      ],
    });
    const ex = buildMockBinanceExchange({
      privatePostOrderListOco,
      fetchOpenOrders: jest.fn().mockResolvedValue([
        { id: '88001', symbol: 'BTC/USDT', status: 'open' },
        { id: '88002', symbol: 'BTC/USDT', status: 'open' },
      ]),
    });

    const res = await ccxtMarketOrder(ex, 'binance', {
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.002,
      sl: 48500,
      tp: 51500,
    });

    expect(res.success).toBe(true);
    expect(privatePostOrderListOco).toHaveBeenCalledTimes(1);
    expect(privatePostOrderListOco).toHaveBeenCalledWith(
      expect.objectContaining({
        symbol: 'BTCUSDT',
        side: 'SELL',
        aboveType: 'LIMIT_MAKER',
        abovePrice: '51500',
        belowType: 'STOP_LOSS_LIMIT',
        belowStopPrice: '48500',
      })
    );
    expect(res.raw?.protectiveOrders?.oco?.placed).toBe(true);
    expect(res.raw?.protectiveOrders?.oco?.verifiedOnExchange).toBe(true);
    expect(res.raw?.protectiveOrders?.sl?.ticket).toBe('88001');
    expect(res.raw?.protectiveOrders?.tp?.ticket).toBe('88002');
  });

  test('F4-BUG-02: TP individual en Binance Spot usa TAKE_PROFIT_LIMIT y confirma apertura en el exchange', async () => {
    const createOrder = jest
      .fn()
      .mockResolvedValueOnce({
        id: '90010',
        symbol: 'BTC/USDT',
        side: 'buy',
        filled: 0.002,
        amount: 0.002,
        average: 50000,
        status: 'closed',
      })
      .mockResolvedValueOnce({
        id: '90011',
        symbol: 'BTC/USDT',
        side: 'sell',
        amount: 0.002,
        price: 51500,
        status: 'open',
      });
    const ex = buildMockBinanceExchange({
      createOrder,
      fetchOpenOrders: jest.fn().mockResolvedValue([
        { id: '90011', symbol: 'BTC/USDT', status: 'open' },
      ]),
    });

    const res = await ccxtMarketOrder(ex, 'binance', {
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.002,
      tp: 51500,
    });

    expect(res.success).toBe(true);
    expect(createOrder).toHaveBeenNthCalledWith(
      2,
      'BTC/USDT',
      'TAKE_PROFIT_LIMIT',
      'sell',
      0.002,
      51500,
      expect.objectContaining({ stopPrice: 51500, timeInForce: 'GTC' })
    );
    expect(res.raw?.protectiveOrders?.tp?.placed).toBe(true);
    expect(res.raw?.protectiveOrders?.tp?.verifiedOnExchange).toBe(true);
  });

  test('F4-BUG-02: ccxtCancelOpenOrdersForSymbol cancela órdenes protectoras antes de cierre y confirma 0 restantes', async () => {
    const cancelOrder = jest.fn().mockResolvedValue({ status: 'canceled' });
    const fetchOpenOrders = jest
      .fn()
      .mockResolvedValueOnce([
        { id: '88001', symbol: 'BTC/USDT' },
        { id: '88002', symbol: 'BTC/USDT' },
      ])
      .mockResolvedValueOnce([]);
    const ex = buildMockBinanceExchange({ cancelOrder, fetchOpenOrders });

    const res = await ccxtCancelOpenOrdersForSymbol(ex, 'BTCUSDT');

    expect(cancelOrder).toHaveBeenCalledTimes(2);
    expect(res.cancelledIds).toEqual(['88001', '88002']);
    expect(res.remainingOpen).toBe(0);
  });

  test('F4-BUG-03: idempotencia preventiva del adaptador evita duplicado cuando clientOrderId ya fue FILLED en Binance', async () => {
    const createOrder = jest.fn();
    const ex = buildMockBinanceExchange({
      fetchOrders: jest.fn().mockResolvedValue([
        {
          id: '9226248',
          clientOrderId: 'orion_f4_idem_1',
          symbol: 'BTC/USDT',
          side: 'buy',
          filled: 0.002,
          amount: 0.002,
          average: 48682.1,
          status: 'closed',
        },
      ]),
      createOrder,
    });

    const res = await ccxtMarketOrder(ex, 'binance', {
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.002,
      clientOrderId: 'orion_f4_idem_1',
    });

    expect(res.success).toBe(true);
    expect(res.ticket).toBe('9226248');
    expect(res.raw?.deduplicatedByClientOrderId).toBe(true);
    expect(createOrder).not.toHaveBeenCalled();
  });

  test('F4-BUG-03: orden limit soportada nativamente y timeout sin recuperación marca uncertain=true', async () => {
    const createOrder = jest.fn().mockRejectedValueOnce(new Error('ETIMEDOUT socket hang up'));
    const ex = buildMockBinanceExchange({
      fetchOrders: jest.fn().mockResolvedValue([]),
      createOrder,
    });

    const res = await ccxtMarketOrder(ex, 'binance', {
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'buy',
      orderType: 'limit',
      limitPrice: 39000,
      quantity: 0.001,
      clientOrderId: 'orion_f4_lim_timeout',
    });

    expect(res.success).toBe(false);
    expect(res.uncertain).toBe(true);
    expect(createOrder).toHaveBeenCalledWith(
      'BTC/USDT',
      'limit',
      'buy',
      0.001,
      39000,
      expect.objectContaining({ timeInForce: 'GTC', newClientOrderId: 'orion_f4_lim_timeout' })
    );
  });
});
