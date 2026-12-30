import type { WsKline } from '../../services/binanceWs';
import { validateStrategyConfig } from '../../services/strategy.service';
import type { MarketContext, StrategyConfig } from '../StrategyEngine';
import type { StrategyState } from '../StrategyState';
import {
  evaluateJcAcademyStrategy,
  evaluateJcExitAndTrail,
  lockPipsEngano,
  pisoSlUs30,
} from './jcAcademy.strategies';
import {
  JC_ACADEMY_PRESETS,
  JcPresetId,
  usWinterOffsetMin,
} from './jcAcademy.types';
import {
  buscarSenalesOroEngano,
  enHorarioOro,
  seleccionarSenalVivaOroEngano,
  slPipsOroEngano,
} from './oroDobleEngano';

function makeBar(
  openTime: number,
  open: number,
  high: number,
  low: number,
  close: number,
  symbol = 'XAUUSD',
  interval = '5m'
): WsKline {
  return {
    symbol,
    interval,
    openTime,
    closeTime: openTime,
    open,
    high,
    low,
    close,
    volume: 100,
    isFinal: true,
  };
}

function makeCtx(klines: WsKline[], symbol: string, interval: string, timestamp?: number): MarketContext {
  const last = klines[klines.length - 1];
  return {
    symbol,
    interval,
    klines,
    closes: klines.map((k) => k.close),
    highs: klines.map((k) => k.high),
    lows: klines.map((k) => k.low),
    volumes: klines.map((k) => k.volume),
    currentPrice: last.close,
    timestamp: timestamp ?? last.openTime,
  };
}

function makeConfig(presetId: JcPresetId, symbol: string, overrides?: Partial<StrategyConfig>): StrategyConfig {
  return {
    type: 'jc_academy',
    broker: 'mt5',
    symbol,
    interval: '5m',
    quantity: 0.1,
    indicators: {},
    entryConditions: [],
    exitConditions: [],
    logic: 'AND',
    jcPreset: presetId,
    ...overrides,
  };
}

describe('JC Trading Academy (BOTJCACAD2026) — Estrategias integradas en ORION', () => {
  test('expone los 9 presets completos con sus tags BJ26 y parámetros por defecto', () => {
    expect(JC_ACADEMY_PRESETS).toHaveLength(9);
    const ids = JC_ACADEMY_PRESETS.map((p) => p.id);
    expect(ids).toEqual([
      'doble_engano',
      'el_mananero',
      'el_despertar',
      'chocolate_caliente',
      'el_refuerzo',
      'las_09',
      'us100_sweep_fvg',
      'patron_n',
      'bloque_ordenes',
    ]);
  });

  test('validateStrategyConfig acepta jc_academy con preset válido y rechaza preset inválido', () => {
    expect(() =>
      validateStrategyConfig({
        type: 'jc_academy',
        jcPreset: 'doble_engano',
        broker: 'mt5',
        symbol: 'XAUUSD',
        quantity: 0.1,
      })
    ).not.toThrow();

    expect(() =>
      validateStrategyConfig({
        type: 'jc_academy',
        jcPreset: 'inexistente',
        broker: 'mt5',
        symbol: 'XAUUSD',
        quantity: 0.1,
      })
    ).toThrow(/jcPreset inválido/i);
  });

  test('escalera lockPipsEngano y pisoSlUs30 calculan BE y candados progresivos exactos', () => {
    expect(lockPipsEngano(49.9)).toBeNull();
    expect(lockPipsEngano(50)).toBe(0);
    expect(lockPipsEngano(99.9)).toBe(0);
    expect(lockPipsEngano(100)).toBe(50);
    expect(lockPipsEngano(150)).toBe(100);
    expect(lockPipsEngano(200)).toBe(150);
    expect(lockPipsEngano(260)).toBe(200);

    expect(pisoSlUs30(39.9)).toBeNull();
    expect(pisoSlUs30(40)).toBe(0);
    expect(pisoSlUs30(69.9)).toBe(0);
    expect(pisoSlUs30(70)).toBe(50);
    expect(pisoSlUs30(120)).toBe(100);
    expect(pisoSlUs30(170)).toBe(150);
    expect(pisoSlUs30(220)).toBe(200);
  });

  test('usWinterOffsetMin detecta verano US (0m) e invierno US (+60m) y Las 09 opera en invierno (Fix #1)', () => {
    // Julio 15 2026 -> Verano US (EDT) -> offset 0
    const summerTs = Date.UTC(2026, 6, 15, 14, 15); // 09:15 EC
    expect(usWinterOffsetMin(summerTs)).toBe(0);

    // Diciembre 15 2026 -> Invierno US (EST) -> offset +60
    const winterTs = Date.UTC(2026, 11, 15, 15, 15); // 10:15 EC (ventana invierno 10:00-11:00 EC!)
    expect(usWinterOffsetMin(winterTs)).toBe(60);

    // Construir velas M15 en invierno US: M30 09:30 EC (09:30+09:45) bajista -> sesgo BUY; 10:15 cubre piso
    const baseMs = Date.UTC(2026, 11, 15, 10, 0); // 05:00 EC
    const bars: WsKline[] = [];
    for (let i = 0; i < 18; i++) {
      const t = baseMs + i * 15 * 60 * 1000;
      bars.push(makeBar(t, 44000, 44010, 43990, 44002, 'US30', '15m'));
    }
    // 09:30 EC = 14:30 UTC (i=18), 09:45 EC = 14:45 UTC (i=19) -> M30 bajista (44020 -> 43980) -> sesgo BUY
    bars.push(makeBar(Date.UTC(2026, 11, 15, 14, 30), 44020, 44025, 43995, 44000, 'US30', '15m'));
    bars.push(makeBar(Date.UTC(2026, 11, 15, 14, 45), 44000, 44005, 43975, 43980, 'US30', '15m'));
    // 10:00 EC = 15:00 UTC -> vela cubre piso 43980 (low=43979, close=43982)
    bars.push(makeBar(Date.UTC(2026, 11, 15, 15, 0), 43985, 43990, 43979, 43982, 'US30', '15m'));

    const ctx = makeCtx(bars, 'US30', '15m', Date.UTC(2026, 11, 15, 15, 5));
    const sig = evaluateJcAcademyStrategy(1, ctx, makeConfig('las_09', 'US30', { interval: '15m' }));
    expect(sig.tag).toBe('BJ26L');
    expect(sig.action).toBe('enter_long');
  });

  test('Doble Engaño (BJ26E) detecta setup SELL tras primer círculo + alejamiento + filtro H1 + banda 30p', () => {
    // 08:00 EC (13:00 UTC, martes)
    const startUtc = Date.UTC(2026, 6, 14, 11, 0); // 06:00 EC
    const bars: WsKline[] = [];
    for (let i = 0; i < 24; i++) {
      bars.push(makeBar(startUtc + i * 5 * 60 * 1000, 2650, 2651, 2649, 2650.5));
    }
    // 08:00 EC apertura H1 en 2650.0 (hora alcista -> solo permite SELL)
    const h1Start = Date.UTC(2026, 6, 14, 13, 0);
    bars.push(makeBar(h1Start, 2650.0, 2653.0, 2649.8, 2652.5));
    // Primer círculo SELL: mecha superior >= 15 pips ($1.50): open 2652.5, close 2653.0, high 2655.0 (mecha $2.00 = 20p)
    bars.push(makeBar(h1Start + 5 * 60_000, 2652.5, 2655.0, 2652.0, 2653.0));
    // Alejamiento (se_fue): high < 2655.0
    bars.push(makeBar(h1Start + 10 * 60_000, 2653.0, 2654.0, 2652.0, 2652.5));
    bars.push(makeBar(h1Start + 15 * 60_000, 2652.5, 2653.8, 2652.0, 2653.2));
    // Vela previa con mecha superior >= 8p cerca del nivel 2655.0
    bars.push(makeBar(h1Start + 20 * 60_000, 2653.2, 2654.9, 2653.0, 2653.8));
    // Vela gatillo: mecha superior toca 2655.1 (>= 8p) y cierra bajista cerca de línea (2653.8)
    bars.push(makeBar(h1Start + 25 * 60_000, 2653.9, 2655.1, 2653.2, 2653.4));

    const ctx = makeCtx(bars, 'XAUUSD', '5m', h1Start + 26 * 60_000);
    const sig = evaluateJcAcademyStrategy(2, ctx, makeConfig('doble_engano', 'XAUUSD'));
    expect(sig.tag).toBe('BJ26E');
    expect(sig.action).toBe('enter_short');
    expect(sig.slPrice).toBeGreaterThan(2653.4);

    // Probar candado escalonado en vivo (+110 pips -> candado a +50 pips = 2648.4)
    const state: StrategyState = {
      strategyId: 2,
      inPosition: true,
      side: 'sell',
      entryPrice: 2653.4,
      entryTime: h1Start + 26 * 60_000,
      slPrice: sig.slPrice,
      trailingSlPrice: sig.slPrice,
      peakPrice: 2653.4,
    };
    const moveBars = [...bars, makeBar(h1Start + 35 * 60_000, 2650.0, 2650.2, 2642.4, 2645.0)];
    const exitEval = evaluateJcExitAndTrail(makeCtx(moveBars, 'XAUUSD', '5m'), makeConfig('doble_engano', 'XAUUSD'), state);
    expect(exitEval.shouldClose).toBe(false);
    expect(exitEval.nextTrailingSlPrice).toBeCloseTo(2648.4, 2);
  });

  test('Patrón N (BJ26N) detecta spike Boom >= 4x, entra en zona open y cierra al 1er spike favorable', () => {
    const startUtc = Date.UTC(2026, 6, 14, 10, 0);
    const bars: WsKline[] = [];
    // 25 velas pequeñas con rango = 1.0 (vela_pequena = 1.0)
    for (let i = 0; i < 25; i++) {
      bars.push(makeBar(startUtc + i * 60_000, 1000 + i * 0.2, 1000.6 + i * 0.2, 999.6 + i * 0.2, 1000.1 + i * 0.2, 'BOOM1000', '1m'));
    }
    // Spike BUY en i=25: open=1005, low=1004.9, high=1012, close=1011.5 (rango=7.1 >= 4.0, body/range > 0.55, rompe 20 velas)
    bars.push(makeBar(startUtc + 25 * 60_000, 1005.0, 1012.0, 1004.9, 1011.5, 'BOOM1000', '1m'));
    // Retroceso lento hacia zona [linea=1005, limite=1006]
    bars.push(makeBar(startUtc + 26 * 60_000, 1011.5, 1011.5, 1009.5, 1009.6, 'BOOM1000', '1m'));
    bars.push(makeBar(startUtc + 27 * 60_000, 1009.6, 1009.6, 1007.4, 1007.5, 'BOOM1000', '1m'));
    bars.push(makeBar(startUtc + 28 * 60_000, 1007.5, 1007.5, 1006.1, 1006.2, 'BOOM1000', '1m'));
    // Vela actual entra a zona [1005, 1006] en 1005.6
    bars.push(makeBar(startUtc + 29 * 60_000, 1006.2, 1006.3, 1005.5, 1005.6, 'BOOM1000', '1m'));

    const cfg = makeConfig('patron_n', 'BOOM1000', { interval: '1m' });
    const sig = evaluateJcAcademyStrategy(3, makeCtx(bars, 'BOOM1000', '1m'), cfg);
    expect(sig.tag).toBe('BJ26N');
    expect(sig.action).toBe('enter_long');
    expect(sig.slPrice).toBeCloseTo(1000.0, 1);

    // Simular cierre automático en el 1er spike a favor
    const openState: StrategyState = {
      strategyId: 3,
      inPosition: true,
      side: 'buy',
      entryPrice: 1005.6,
      entryTime: startUtc + 29 * 60_000,
      slPrice: sig.slPrice,
      trailingSlPrice: sig.slPrice,
      jcMeta: sig.meta,
    };
    const spikeOutBars = [
      ...bars,
      makeBar(startUtc + 32 * 60_000, 1005.8, 1011.8, 1005.7, 1011.5, 'BOOM1000', '1m'),
    ];
    const exitEval = evaluateJcExitAndTrail(makeCtx(spikeOutBars, 'BOOM1000', '1m'), cfg, openState);
    expect(exitEval.shouldClose).toBe(true);
    expect(exitEval.reason).toBe('BJ26N_spike');
  });

  test('US100 Sweep+FVG (BJ26F) cierra automáticamente a las 12:00 hora Nueva York', () => {
    const nyNoonUtc = Date.UTC(2026, 6, 14, 16, 1); // 12:01 EDT (NY)
    const bars = [makeBar(nyNoonUtc, 19500, 19510, 19495, 19505, 'NAS100', '5m')];
    const state: StrategyState = {
      strategyId: 4,
      inPosition: true,
      side: 'buy',
      entryPrice: 19450,
      entryTime: nyNoonUtc - 60 * 60_000,
      slPrice: 19410,
      trailingSlPrice: 19410,
    };
    const exitEval = evaluateJcExitAndTrail(
      makeCtx(bars, 'NAS100', '5m', nyNoonUtc),
      makeConfig('us100_sweep_fvg', 'NAS100', { interval: '5m' }),
      state
    );
    expect(exitEval.shouldClose).toBe(true);
    expect(exitEval.reason).toBe('cierre_horario_12ny');
  });

  test('validateStrategyConfig soporta thought_tree con subStrategies por usuario y rechaza IDs inválidos', () => {
    expect(() =>
      validateStrategyConfig({
        type: 'thought_tree',
        broker: 'mt5',
        symbol: 'US30',
        quantity: 0.1,
        logic: 'OR',
        subStrategies: [
          { strategyId: 6, name: 'El Mañanero', role: 'entry' },
          { strategyId: 7, name: '06 El Despertar', role: 'entry' },
        ],
      })
    ).not.toThrow();

    expect(() =>
      validateStrategyConfig({
        type: 'thought_tree',
        broker: 'mt5',
        symbol: 'US30',
        quantity: 0.1,
        subStrategies: [{ strategyId: -1 }],
      })
    ).toThrow(/strategyId válido/i);
  });

  test('Oro Doble Engaño (port 1-a-1): horario EC, slPipsOroEngano y corte cronológico lastExitTimeMs', () => {
    // Horarios Ecuador (UTC-5) en martes 14 jul 2026
    expect(enHorarioOro(Date.UTC(2026, 6, 14, 13, 0))).toBe(true); // 08:00 EC
    expect(enHorarioOro(Date.UTC(2026, 6, 14, 16, 30))).toBe(false); // 11:30 EC (pausa 10-13)
    expect(enHorarioOro(Date.UTC(2026, 6, 14, 19, 0))).toBe(true); // 14:00 EC
    expect(enHorarioOro(Date.UTC(2026, 6, 14, 21, 0))).toBe(false); // 16:00 EC (cierre)
    expect(enHorarioOro(Date.UTC(2026, 6, 18, 13, 0))).toBe(false); // Sábado

    // SL dinámico min(panel, max(30, |entrada-punta|/0.1 + 2))
    expect(slPipsOroEngano(2650.0, 2651.5, 50)).toBe(30); // 15+2 = 17 -> piso 30
    expect(slPipsOroEngano(2650.0, 2653.5, 50)).toBeCloseTo(37, 2); // 35+2 = 37
    expect(slPipsOroEngano(2650.0, 2658.0, 50)).toBe(50); // 80+2 -> tope panel 50

    // Setup SELL a las 08:25 EC (13:25 UTC)
    const h1Start = Date.UTC(2026, 6, 14, 13, 0);
    const bars: WsKline[] = [];
    for (let i = 0; i < 12; i++) {
      bars.push(makeBar(h1Start - (12 - i) * 5 * 60_000, 2650, 2651, 2649, 2650.5));
    }
    bars.push(makeBar(h1Start, 2650.0, 2653.0, 2649.8, 2652.5)); // H1 abre en 2650 (hora alcista)
    bars.push(makeBar(h1Start + 5 * 60_000, 2652.5, 2655.0, 2652.0, 2653.0)); // 1er círculo SELL (mecha 20p)
    bars.push(makeBar(h1Start + 10 * 60_000, 2653.0, 2654.0, 2652.0, 2652.5)); // se_fue
    bars.push(makeBar(h1Start + 15 * 60_000, 2652.5, 2653.8, 2652.0, 2653.2));
    bars.push(makeBar(h1Start + 20 * 60_000, 2653.2, 2654.9, 2653.0, 2653.8));
    bars.push(makeBar(h1Start + 25 * 60_000, 2653.9, 2655.1, 2653.2, 2653.4)); // señal SELL en 13:25 UTC

    const ctx = makeCtx(bars, 'XAUUSD', '5m', h1Start + 26 * 60_000);

    // Sin salida previa -> dispara la señal
    const beforeExit = evaluateJcAcademyStrategy(2, ctx, makeConfig('doble_engano', 'XAUUSD'));
    expect(beforeExit.action).toBe('enter_short');

    // Con última salida en o después de la hora de la señal -> se omite (no re-entra en señal vieja)
    const afterExit = evaluateJcAcademyStrategy(2, ctx, makeConfig('doble_engano', 'XAUUSD'), {
      lastExitTimeMs: h1Start + 25 * 60_000,
    });
    expect(afterExit.action).toBe('hold');
    expect(afterExit.reason).toBe('engano_esperando');
  });

  test('Oro Doble Engaño (port 1-a-1): genera reentrada estructural de soporte (_reentradas_soporte) y aplica filtro H1', () => {
    const h1Start = Date.UTC(2026, 6, 14, 13, 0); // 08:00 EC
    const bars: WsKline[] = [];
    // Hora H1 08:00 EC abre alta en 2665.0 -> precio baja a 2650 (hora bajista -> permite BUY)
    bars.push(makeBar(h1Start, 2665.0, 2665.5, 2654.0, 2655.0));
    // 1er círculo BUY en 08:05: mecha inferior >= 15p ($1.50): low=2648.0, min(o,c)=2650.0 (mecha 20p)
    bars.push(makeBar(h1Start + 5 * 60_000, 2651.0, 2652.0, 2648.0, 2650.0));
    // se_fue (low > 2648.0)
    bars.push(makeBar(h1Start + 10 * 60_000, 2650.0, 2652.0, 2649.5, 2651.5));
    // vela previa cerca de 2648.0 con mecha >= 8p
    bars.push(makeBar(h1Start + 15 * 60_000, 2650.5, 2651.0, 2648.2, 2649.5));
    // origen BUY en 08:20 (mecha a 2647.9, cierra alcista 2650.5)
    bars.push(makeBar(h1Start + 20 * 60_000, 2649.5, 2651.0, 2647.9, 2650.5));
    // Impulso alcista >= $8.00 desde pivote (sube a 2662.0 -> 2662 - 2651.0 = $11.00 >= $8.00)
    bars.push(makeBar(h1Start + 25 * 60_000, 2650.5, 2662.0, 2650.5, 2660.0));
    // Retroceso formando pivote local 3 velas en 08:35 (low=2651.0 > base 2647.9 + 0.30, y 2662 - 2651 >= 8.0)
    bars.push(makeBar(h1Start + 30 * 60_000, 2660.0, 2660.5, 2653.0, 2654.0));
    bars.push(makeBar(h1Start + 35 * 60_000, 2654.0, 2654.5, 2651.0, 2652.0)); // b (piso cuerpo = 2652.0)
    // nxt en 08:40: cubre piso 2652.0 (low <= 2652.8), cierra > 2652.0 y alcista (c > o) -> REENTRADA BUY
    bars.push(makeBar(h1Start + 40 * 60_000, 2651.8, 2655.0, 2651.5, 2653.5));

    const allWithH1 = buscarSenalesOroEngano(bars, { h1Filter: true });
    expect(allWithH1.some((s) => s.side === 'BUY' && s.forma !== 'reentrada')).toBe(true);
    const reentry = allWithH1.find((s) => s.side === 'BUY' && s.forma === 'reentrada');
    expect(reentry).toBeDefined();
    expect(reentry!.hora).toBe(h1Start + 40 * 60_000);
    expect(reentry!.entrada).toBeCloseTo(2652.0, 2);

    // Verificar que seleccionarSenalVivaOroEngano recoge la reentrada cuando ya cerramos el origen
    const pickReentry = seleccionarSenalVivaOroEngano(bars, 2653.0, h1Start + 41 * 60_000, {
      lastExitTimeMs: h1Start + 25 * 60_000,
    });
    expect(pickReentry.signal?.forma).toBe('reentrada');
    expect(pickReentry.signal?.side).toBe('BUY');

    // Verificar que si la hora H1 hubiera abierto BAJA (2640 -> hora alcista), filtroHoraH1 bloquea BUY
    const bullishH1Bars = bars.map((b, idx) =>
      idx === 0 ? makeBar(b.openTime, 2640.0, 2665.5, 2640.0, 2655.0) : b
    );
    const blockedByH1 = buscarSenalesOroEngano(bullishH1Bars, { h1Filter: true });
    expect(blockedByH1.filter((s) => s.side === 'BUY')).toHaveLength(0);
  });
});
