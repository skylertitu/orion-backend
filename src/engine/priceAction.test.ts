import type { WsKline } from '../services/binanceWs';
import { computePriceAction } from './priceAction';
import { strategyEngine, type MarketContext, type StrategyConfig } from './StrategyEngine';

function bar(
  openTime: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 100
): WsKline {
  return {
    symbol: 'XAUUSD',
    interval: '5m',
    openTime,
    closeTime: openTime,
    open,
    high,
    low,
    close,
    volume,
    isFinal: true,
  };
}

function makeCtx(klines: WsKline[]): MarketContext {
  const last = klines[klines.length - 1];
  return {
    symbol: last.symbol,
    interval: last.interval,
    klines,
    closes: klines.map((k) => k.close),
    highs: klines.map((k) => k.high),
    lows: klines.map((k) => k.low),
    volumes: klines.map((k) => k.volume),
    currentPrice: last.close,
    timestamp: last.openTime,
  };
}

describe('Fase 2 — Acción de Precio, Velas, Estructura, Liquidez y Filtro HTF', () => {
  test('computePriceAction detecta mechas en %, puntos, dirección, spike y envolvente alcista', () => {
    const t0 = Date.UTC(2026, 6, 14, 13, 0);
    const klines: WsKline[] = [];
    // 20 velas normales de rango ~2.0 y volumen 100
    for (let i = 0; i < 20; i++) {
      klines.push(bar(t0 + i * 5 * 60_000, 2650, 2651, 2649, 2650.2, 100));
    }
    // Vela previa bajista (2651 -> 2649.5)
    klines.push(bar(t0 + 20 * 5 * 60_000, 2651.0, 2651.2, 2649.2, 2649.5, 100));
    // Vela actual: envolvente alcista + mecha inferior larga + spike >= 3x + volumen 2.5x
    // open=2649.4, low=2644.0 (mecha inf = 5.4), close=2652.0 (cuerpo = 2.6), high=2652.2 (rango = 8.2 => 4.1x mediana 2.0)
    klines.push(bar(t0 + 21 * 5 * 60_000, 2649.4, 2652.2, 2644.0, 2652.0, 250));

    const pa = computePriceAction(klines, { structurePeriod: 10, atrPeriod: 14, volumePeriod: 10, htfInterval: '1h' });
    expect(pa.candle_dir).toBe(1);
    expect(pa.engulfing).toBe(1);
    expect(pa.lower_wick_pts).toBeCloseTo(5.4, 3);
    expect(pa.lower_wick_pct).toBeGreaterThan(60);
    expect(pa.candle_range_ratio).toBeGreaterThanOrEqual(4);
    expect(pa.volume_ratio).toBeCloseTo(2.5, 2);
    expect(pa.atr).not.toBeNull();
    expect(pa.atr!).toBeGreaterThan(1.5);
  });

  test('detecta Liquidity Sweep alcista (barre mínimo de N velas y cierra arriba) y bajista', () => {
    const t0 = Date.UTC(2026, 6, 14, 13, 0);
    const klines: WsKline[] = [];
    for (let i = 0; i < 12; i++) {
      klines.push(bar(t0 + i * 5 * 60_000, 2650, 2654, 2648, 2651, 100));
    }
    // Sweep BUY: perfora low=2648 hasta 2646.5 pero cierra en 2650.5 (> 2648)
    const buySweepBars = [...klines, bar(t0 + 12 * 5 * 60_000, 2650, 2651, 2646.5, 2650.5, 180)];
    expect(computePriceAction(buySweepBars, { structurePeriod: 10 }).sweep).toBe(1);

    // Sweep SELL: perfora high=2654 hasta 2656 pero cierra en 2652 (< 2654)
    const sellSweepBars = [...klines, bar(t0 + 12 * 5 * 60_000, 2652, 2656, 2651.5, 2652.0, 180)];
    expect(computePriceAction(sellSweepBars, { structurePeriod: 10 }).sweep).toBe(-1);
  });

  test('StrategyEngine.evaluate ejecuta estrategia 100% Price Action + Filtro HTF H1 (BUY vs SELL)', () => {
    // Hora H1 13:00 UTC abre en 2660 y cae a 2650 -> htf_bias = -1 (hora bajista)
    const h1 = Date.UTC(2026, 6, 14, 13, 0);
    const klines: WsKline[] = [
      bar(h1, 2660.0, 2661.0, 2654.0, 2655.0, 100),
      bar(h1 + 5 * 60_000, 2655.0, 2656.0, 2651.0, 2652.0, 100),
      bar(h1 + 10 * 60_000, 2652.0, 2653.0, 2650.0, 2651.0, 100),
      // Vela actual: barrido de piso 2650 (low=2648.5) + mecha inf >= 50% + cierra 2651.2 (pero < H1 open 2660 -> htf_bias = -1)
      bar(h1 + 15 * 60_000, 2650.8, 2651.5, 2648.5, 2651.2, 200),
    ];

    const config: StrategyConfig = {
      type: 'indicator_combination',
      broker: 'mt5',
      symbol: 'XAUUSD',
      interval: '5m',
      quantity: 0.1,
      direction: 'both',
      indicators: {
        structure: { period: 3 },
        htf: { interval: '1h' },
      },
      // BUY cuando hay sweep de soporte + mecha inf >= 50% + contra-hora H1 (htf_bias <= -1)
      entryConditions: [
        { indicator: 'sweep', operator: '>=', value: 1 },
        { indicator: 'lower_wick_pct', operator: '>=', value: 50 },
        { indicator: 'htf_bias', operator: '<=', value: -1 },
      ],
      // SELL cuando hay sweep de techo + mecha sup >= 50% + contra-hora H1 (htf_bias >= 1)
      shortEntryConditions: [
        { indicator: 'sweep', operator: '<=', value: -1 },
        { indicator: 'upper_wick_pct', operator: '>=', value: 50 },
        { indicator: 'htf_bias', operator: '>=', value: 1 },
      ],
      exitConditions: [],
      logic: 'AND',
    };

    const sig = strategyEngine.evaluate(99, makeCtx(klines), config, {});
    expect(sig.action).toBe('enter_long');
    expect(sig.reason).toContain('sweep=1.00');
    expect(sig.reason).toContain('htf_bias=-1.00');

    // Si exigimos htf_bias >= 1 (tendencia H1 alcista), debe quedar en hold
    const blockedSig = strategyEngine.evaluate(
      99,
      makeCtx(klines),
      {
        ...config,
        entryConditions: [
          { indicator: 'sweep', operator: '>=', value: 1 },
          { indicator: 'htf_bias', operator: '>=', value: 1 },
        ],
      },
      {}
    );
    expect(blockedSig.action).toBe('hold');
  });

  test('detecta ruptura de máximo de N velas comparando Precio > highest_high', () => {
    const t0 = Date.UTC(2026, 6, 14, 13, 0);
    const klines: WsKline[] = [];
    for (let i = 0; i < 6; i++) {
      klines.push(bar(t0 + i * 5 * 60_000, 100, 105, 98, 102, 100));
    }
    // Vela actual rompe por encima de 105 (close = 107)
    klines.push(bar(t0 + 6 * 5 * 60_000, 102, 108, 101.5, 107, 160));

    const config: StrategyConfig = {
      type: 'indicator_combination',
      broker: 'mt5',
      symbol: 'US30',
      interval: '5m',
      quantity: 0.1,
      direction: 'long',
      indicators: { structure: { period: 5 } },
      entryConditions: [{ indicator: 'price', operator: '>', value: 'highest_high' }],
      exitConditions: [],
      logic: 'AND',
    };

    const sig = strategyEngine.evaluate(100, makeCtx(klines), config, {});
    expect(sig.action).toBe('enter_long');
  });
});
