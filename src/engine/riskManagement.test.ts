import type { StrategyConfig } from './StrategyEngine';
import type { StrategyState } from './StrategyState';
import {
  computeInitialSlTpPrices,
  defaultPipSizeForSymbol,
  evaluateCustomRiskAndTrail,
} from './riskManagement';

function makeCfg(overrides: Partial<StrategyConfig> = {}): StrategyConfig {
  return {
    type: 'indicator_combination',
    broker: 'mt5',
    symbol: 'XAUUSD',
    interval: '5m',
    quantity: 0.1,
    indicators: {},
    entryConditions: [],
    exitConditions: [],
    logic: 'AND',
    ...overrides,
  };
}

describe('Fase 3 — Gestión Profesional de Riesgo (Pips, R:R, Break Even y Trailing)', () => {
  test('defaultPipSizeForSymbol identifica Oro (0.1), Forex (0.0001), JPY (0.01) e Índices (1)', () => {
    expect(defaultPipSizeForSymbol('XAUUSD')).toBe(0.1);
    expect(defaultPipSizeForSymbol('EURUSD')).toBe(0.0001);
    expect(defaultPipSizeForSymbol('USDJPY')).toBe(0.01);
    expect(defaultPipSizeForSymbol('US30')).toBe(1);
    expect(defaultPipSizeForSymbol('BTCUSDT')).toBe(1);
  });

  test('computeInitialSlTpPrices calcula SL y TP exactos en modos pips, R:R y %', () => {
    // Oro BUY en 2650.0, SL 30p ($3.00), Ratio 1:2 -> TP 60p ($6.00)
    const rrBuy = computeInitialSlTpPrices(
      'buy',
      2650.0,
      makeCfg({
        symbol: 'XAUUSD',
        riskConfig: { mode: 'rr', pipSize: 0.1, slPips: 30, rrRatio: 2 },
      })
    );
    expect(rrBuy.slPrice).toBeCloseTo(2647.0, 4);
    expect(rrBuy.tpPrice).toBeCloseTo(2656.0, 4);

    // Oro SELL en 2650.0, SL 40p ($4.00), TP 80p ($8.00)
    const pipsSell = computeInitialSlTpPrices(
      'sell',
      2650.0,
      makeCfg({
        symbol: 'XAUUSD',
        riskConfig: { mode: 'pips', pipSize: 0.1, slPips: 40, tpPips: 80 },
      })
    );
    expect(pipsSell.slPrice).toBeCloseTo(2654.0, 4);
    expect(pipsSell.tpPrice).toBeCloseTo(2642.0, 4);

    // Modo % clásico: BTC BUY en 100000, SL 2%, TP 4%
    const pctBuy = computeInitialSlTpPrices(
      'buy',
      100000,
      makeCfg({
        symbol: 'BTCUSDT',
        stop_loss_pct: 2,
        take_profit_pct: 4,
      })
    );
    expect(pctBuy.slPrice).toBeCloseTo(98000, 2);
    expect(pctBuy.tpPrice).toBeCloseTo(104000, 2);
  });

  test('evaluateCustomRiskAndTrail aplica Break Even, Candado progresivo y cierra por trailing_lock', () => {
    const cfg = makeCfg({
      symbol: 'XAUUSD',
      riskConfig: {
        mode: 'pips',
        pipSize: 0.1,
        slPips: 30,
        tpPips: 0,
        breakEvenTriggerPips: 30,
        breakEvenOffsetPips: 2,
        trailingTriggerPips: 60,
        trailingStepPips: 25,
      },
    });

    const state: StrategyState = {
      strategyId: 50,
      inPosition: true,
      side: 'buy',
      entryPrice: 2650.0,
      entryTime: Date.now(),
      slPrice: 2647.0,
      trailingSlPrice: 2647.0,
      peakPrice: 2650.0,
    };

    // 1. Sube +35 pips (high=2653.5) -> activa Break Even a 2650.2 (+2 pips)
    const step1 = evaluateCustomRiskAndTrail(2653.0, 2653.5, 2651.0, state, cfg);
    expect(step1.shouldClose).toBe(false);
    expect(step1.nextTrailingSlPrice).toBeCloseTo(2650.2, 4);
    expect(step1.updatedStopNote).toContain('BE');

    state.peakPrice = step1.nextPeakPrice;
    state.trailingSlPrice = step1.nextTrailingSlPrice;

    // 2. Sube +90 pips (high=2659.0) -> activa Candado: 60 - 25 + floor((90-60)/25)*25 = 60 pips -> SL en 2656.0
    const step2 = evaluateCustomRiskAndTrail(2658.0, 2659.0, 2657.0, state, cfg);
    expect(step2.shouldClose).toBe(false);
    expect(step2.nextTrailingSlPrice).toBeCloseTo(2656.0, 4);
    expect(step2.updatedStopNote).toContain('Trailing');

    state.peakPrice = step2.nextPeakPrice;
    state.trailingSlPrice = step2.nextTrailingSlPrice;

    // 3. Retrocede a 2655.8 (cruza el candado 2656.0) -> cierra protegido como trailing_lock (con ganancia)
    const step3 = evaluateCustomRiskAndTrail(2655.8, 2657.0, 2655.5, state, cfg);
    expect(step3.shouldClose).toBe(true);
    expect(step3.reason).toBe('trailing_lock');
  });

  test('evaluateCustomRiskAndTrail detecta Take Profit y Stop Loss inicial', () => {
    const cfg = makeCfg({
      symbol: 'XAUUSD',
      riskConfig: { mode: 'rr', pipSize: 0.1, slPips: 30, rrRatio: 2 },
    });

    const buyState: StrategyState = {
      strategyId: 51,
      inPosition: true,
      side: 'buy',
      entryPrice: 2650.0,
      entryTime: Date.now(),
      slPrice: 2647.0,
      trailingSlPrice: 2647.0,
      tpPrice: 2656.0,
      peakPrice: 2650.0,
    };

    expect(evaluateCustomRiskAndTrail(2656.2, 2656.5, 2654.0, buyState, cfg).reason).toBe('take_profit');
    expect(evaluateCustomRiskAndTrail(2646.9, 2649.0, 2646.8, buyState, cfg).reason).toBe('stop_loss');
  });
});
