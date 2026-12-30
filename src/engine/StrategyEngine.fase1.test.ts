import { strategyEngine, type MarketContext, type StrategyConfig } from './StrategyEngine';

function makeContext(closes: number[], timestamp: number): MarketContext {
  const klines = closes.map((c, idx) => ({
    symbol: 'XAUUSD',
    interval: '15m',
    openTime: timestamp - (closes.length - 1 - idx) * 15 * 60_000,
    closeTime: timestamp - (closes.length - 1 - idx) * 15 * 60_000,
    open: c,
    high: c + 0.5,
    low: c - 0.5,
    close: c,
    volume: 100,
    isFinal: true,
  }));
  return {
    symbol: 'XAUUSD',
    interval: '15m',
    klines,
    closes,
    highs: klines.map((k) => k.high),
    lows: klines.map((k) => k.low),
    volumes: klines.map((k) => k.volume),
    currentPrice: closes[closes.length - 1],
    timestamp,
  };
}

describe('Fase 1 — Horarios/Sesiones IANA, Cronómetro por Trade y Dirección BUY/SELL', () => {
  test('isWithinTimeFilter respeta zona horaria Ecuador (UTC-5), 2 ventanas HH:MM y días activos', () => {
    const filter = {
      timezone: 'America/Guayaquil',
      windows: [
        { start: '00:00', end: '10:00' },
        { start: '13:00', end: '16:00' },
      ],
      activeDays: [1, 2, 3, 4, 5],
    };

    // Martes 14 Jul 2026: 08:30 EC = 13:30 UTC -> dentro de 1.ª ventana
    expect(strategyEngine.isWithinTimeFilter(filter, Date.UTC(2026, 6, 14, 13, 30))).toBe(true);
    // 11:15 EC = 16:15 UTC -> fuera (pausa 10:00–13:00)
    expect(strategyEngine.isWithinTimeFilter(filter, Date.UTC(2026, 6, 14, 16, 15))).toBe(false);
    // 14:45 EC = 19:45 UTC -> dentro de 2.ª ventana
    expect(strategyEngine.isWithinTimeFilter(filter, Date.UTC(2026, 6, 14, 19, 45))).toBe(true);
    // Sábado 18 Jul 2026 08:30 EC -> fuera por día
    expect(strategyEngine.isWithinTimeFilter(filter, Date.UTC(2026, 6, 18, 13, 30))).toBe(false);
  });

  test('isWithinTimeFilter soporta sesiones nocturnas (Asia 19:00–02:00 EC)', () => {
    const asiaFilter = {
      timezone: 'America/Guayaquil',
      windows: [{ start: '19:00', end: '02:00' }],
      activeDays: [0, 1, 2, 3, 4, 5],
    };
    // 22:30 EC = 03:30 UTC del día siguiente -> dentro
    expect(strategyEngine.isWithinTimeFilter(asiaFilter, Date.UTC(2026, 6, 15, 3, 30))).toBe(true);
    // 01:15 EC = 06:15 UTC -> dentro
    expect(strategyEngine.isWithinTimeFilter(asiaFilter, Date.UTC(2026, 6, 15, 6, 15))).toBe(true);
    // 09:00 EC = 14:00 UTC -> fuera
    expect(strategyEngine.isWithinTimeFilter(asiaFilter, Date.UTC(2026, 6, 15, 14, 0))).toBe(false);
  });

  test('shouldAutoCloseByTime cierra por cronómetro máximo de operación y por hora programada autoCloseAt', () => {
    const entryMs = Date.UTC(2026, 6, 14, 13, 0); // 08:00 EC
    const filter = {
      timezone: 'America/Guayaquil',
      autoCloseAt: '16:00',
      maxTradeDurationMin: 45,
    };

    // 30 min después -> aún no cierra
    expect(
      strategyEngine.shouldAutoCloseByTime(filter, entryMs + 30 * 60_000, entryMs).shouldClose
    ).toBe(false);

    // 46 min después -> cierra por cronómetro máximo
    const byTimer = strategyEngine.shouldAutoCloseByTime(filter, entryMs + 46 * 60_000, entryMs);
    expect(byTimer.shouldClose).toBe(true);
    expect(byTimer.reason).toBe('cronometro_max_45m');

    // Sin tope de minutos, pero llega las 16:02 EC (21:02 UTC) -> cierra por horario
    const byClock = strategyEngine.shouldAutoCloseByTime(
      { timezone: 'America/Guayaquil', autoCloseAt: '16:00' },
      Date.UTC(2026, 6, 14, 21, 2),
      entryMs
    );
    expect(byClock.shouldClose).toBe(true);
    expect(byClock.reason).toBe('cierre_horario_16:00');
  });

  test('evaluate soporta condiciones separadas BUY vs SELL y respeta direction (long / short / both)', () => {
    const ts = Date.UTC(2026, 6, 14, 14, 0);
    const closes = Array.from({ length: 30 }, (_, i) => 100 + i * 0.5);
    const ctx = makeContext(closes, ts);

    const baseConfig: StrategyConfig = {
      type: 'indicator_combination',
      broker: 'mt5',
      symbol: 'XAUUSD',
      interval: '15m',
      quantity: 0.1,
      direction: 'both',
      indicators: {},
      entryConditions: [{ indicator: 'rsi', operator: '<', value: 30 }],
      shortEntryConditions: [{ indicator: 'rsi', operator: '>', value: 70 }],
      exitConditions: [],
      logic: 'AND',
    };

    // RSI = 78 -> con direction='both' dispara SELL
    const sellSig = strategyEngine.evaluate(1, ctx, baseConfig, { rsi: 78 });
    expect(sellSig.action).toBe('enter_short');

    // RSI = 78 -> con direction='long' bloquea SELL
    const blockedSell = strategyEngine.evaluate(
      1,
      ctx,
      { ...baseConfig, direction: 'long' },
      { rsi: 78 }
    );
    expect(blockedSell.action).toBe('hold');

    // RSI = 24 -> con direction='long' dispara BUY
    const buySig = strategyEngine.evaluate(
      1,
      ctx,
      { ...baseConfig, direction: 'long' },
      { rsi: 24 }
    );
    expect(buySig.action).toBe('enter_long');

    // RSI = 24 -> con direction='short' bloquea BUY
    const blockedBuy = strategyEngine.evaluate(
      1,
      ctx,
      { ...baseConfig, direction: 'short' },
      { rsi: 24 }
    );
    expect(blockedBuy.action).toBe('hold');
  });
});
