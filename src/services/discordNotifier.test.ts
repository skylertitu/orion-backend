import {
  buildOpsAlertWebhookPayload,
  buildTradingEventWebhookPayload,
} from './discordNotifier';

describe('discordNotifier — Tarjetas claras para Sistema y Trading', () => {
  test('traduce alertas técnicas de sistema a español claro e identifica que no es una operación', () => {
    const payload = buildOpsAlertWebhookPayload({
      id: 'ops_1',
      at: '2026-12-28T23:30:00.000Z',
      severity: 'critical',
      code: 'WORKER_LOCK_LOST',
      title: 'Advisory lock de PostgreSQL perdido',
      message: 'pg client error',
    });

    expect(payload.category).toBe('system');
    expect(payload.embeds).toHaveLength(1);
    expect(payload.embeds[0].author?.name).toContain('SISTEMA');
    expect(payload.embeds[0].title).toContain('Base de datos desconectada');
    expect(payload.embeds[0].fields?.some((f) => f.value.includes('no es orden de trading'))).toBe(true);
  });

  test('formatea oportunidades de compra/venta detectadas con precio, par y estrategia', () => {
    const payload = buildTradingEventWebhookPayload({
      type: 'signal.detected',
      userId: 1,
      title: 'EMA Trend BTC',
      message: 'Cruce alcista confirmado en 15m',
      symbol: 'BTCUSDT',
      side: 'buy',
      broker: 'binance',
      price: 48650.5,
      meta: { strategyName: 'EMA Trend BTC', confidence: 0.84, source: 'lucy' },
    });

    expect(payload.category).toBe('trading');
    expect(payload.embeds[0].author?.name).toContain('OPORTUNIDAD');
    expect(payload.embeds[0].title).toContain('COMPRA (BUY)');
    expect(payload.embeds[0].title).toContain('BTCUSDT');
    expect(payload.embeds[0].fields?.some((f) => f.name === 'Confianza' && f.value === '84%')).toBe(true);
  });

  test('formatea operaciones abiertas con SL, TP y ticket, y cierres con PnL', () => {
    const opened = buildTradingEventWebhookPayload({
      type: 'trade.opened',
      userId: 1,
      title: 'Posición abierta (BTC Grid)',
      message: 'BUY 0.002 BTCUSDT',
      symbol: 'BTCUSDT',
      side: 'buy',
      broker: 'binance',
      price: 48600,
      quantity: 0.002,
      meta: { strategyName: 'BTC Grid', sl: 47100, tp: 50100, ticket: '9230330' },
    });

    expect(opened.embeds[0].author?.name).toContain('OPERACIÓN ABIERTA');
    expect(opened.embeds[0].fields?.some((f) => f.name === 'Stop Loss (SL)' && f.value.includes('47,100'))).toBe(true);
    expect(opened.embeds[0].fields?.some((f) => f.name === 'Take Profit (TP)' && f.value.includes('50,100'))).toBe(true);

    const closed = buildTradingEventWebhookPayload({
      type: 'trade.closed',
      userId: 1,
      title: 'Posición cerrada (BTC Grid)',
      message: 'Take Profit',
      symbol: 'BTCUSDT',
      side: 'buy',
      broker: 'binance',
      price: 50100,
      pnlPct: 3.09,
      meta: { strategyName: 'BTC Grid', entryPrice: 48600, reason: 'take_profit', holdMin: '42.0' },
    });

    expect(closed.embeds[0].author?.name).toContain('OPERACIÓN CERRADA');
    expect(closed.embeds[0].title).toContain('GANANCIA (+3.09%)');
  });
});
