import type { WsKline } from '../../services/binanceWs';
import type { MarketContext, StrategyConfig, StrategySignal } from '../StrategyEngine';
import type { StrategyState } from '../StrategyState';
import {
  getJcPreset,
  getZonedClock,
  JcPresetId,
  JcStrategyParams,
  usWinterOffsetMin,
} from './jcAcademy.types';
import { seleccionarSenalVivaOroEngano } from './oroDobleEngano';

export interface JcEvaluationResult extends StrategySignal {
  tag: string;
  presetId: JcPresetId;
  slPrice?: number;
  tpPrice?: number;
  entryLine?: number;
  form?: string;
  sizeMultiplier?: number;
  meta?: Record<string, unknown>;
}

export interface JcExitEvaluation {
  shouldClose: boolean;
  reason?: string;
  nextPeakPrice: number;
  nextTrailingSlPrice?: number;
  tp1Hit?: boolean;
  spikeCount?: number;
  updatedStopNote?: string;
}

// ── Utilidades matemáticas compartidas ──

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function resolveParams(presetId: JcPresetId, override?: JcStrategyParams) {
  const preset = getJcPreset(presetId);
  const base = preset!.defaultParams;
  return {
    pipSize: override?.pipSize && override.pipSize > 0 ? override.pipSize : base.pipSize,
    slPips: override?.slPips && override.slPips > 0 ? override.slPips : base.slPips,
    slMinPips: override?.slMinPips && override.slMinPips > 0 ? override.slMinPips : base.slMinPips,
    tpMinPips: override?.tpMinPips != null && override.tpMinPips >= 0 ? override.tpMinPips : base.tpMinPips,
    entryBandPips:
      override?.entryBandPips && override.entryBandPips > 0 ? override.entryBandPips : base.entryBandPips,
    dailyQuota: override?.dailyQuota != null ? override.dailyQuota : base.dailyQuota,
    maxConsecutiveLosses:
      override?.maxConsecutiveLosses != null ? override.maxConsecutiveLosses : base.maxConsecutiveLosses,
    cooldownAfterSlMin:
      override?.cooldownAfterSlMin != null ? override.cooldownAfterSlMin : base.cooldownAfterSlMin,
    h1Filter: override?.h1Filter != null ? override.h1Filter : base.h1Filter,
    unifiedUs30Floor:
      override?.unifiedUs30Floor != null ? override.unifiedUs30Floor : base.unifiedUs30Floor,
    doubleSizeOnConfluence:
      override?.doubleSizeOnConfluence != null
        ? override.doubleSizeOnConfluence
        : base.doubleSizeOnConfluence,
    spikeMultiplier:
      override?.spikeMultiplier && override.spikeMultiplier > 0
        ? override.spikeMultiplier
        : base.spikeMultiplier,
    spikeBodyRatio:
      override?.spikeBodyRatio && override.spikeBodyRatio > 0
        ? override.spikeBodyRatio
        : base.spikeBodyRatio,
    syntheticDirection: override?.syntheticDirection || base.syntheticDirection,
    ignoreSchedule: Boolean(override?.ignoreSchedule),
  };
}

function holdSignal(
  strategyId: number,
  presetId: JcPresetId,
  tag: string,
  price: number,
  timestamp: number,
  reason: string
): JcEvaluationResult {
  return {
    strategyId,
    presetId,
    tag,
    action: 'hold',
    confidence: 0,
    reason,
    indicators: {},
    timestamp,
    price,
  };
}

// ── Escalera de Candado: Oro Doble Engaño (lock_pips_engano) ──

/**
 * Devuelve el piso en pips asegurado (relativo al precio de entrada), o null si aún sigue en SL inicial.
 * - < 50 pips: null (SL inicial 30–50 pips)
 * - [50, 100): 0.0 pips (Break Even)
 * - >= 100: 50 + 50 * floor((peak - 100) / 50)
 */
export function lockPipsEngano(peakPips: number): number | null {
  if (!Number.isFinite(peakPips) || peakPips < 50) return null;
  if (peakPips < 100) return 0;
  return 50 + 50 * Math.floor((peakPips - 100) / 50);
}

// ── Piso SL Unificado: Índices US (piso_sl_us30) ──

/**
 * Piso progresivo unificado para US30, SPX500 y NAS100 (Fix Auditoría #3):
 * - < 40 pts: null (SL inicial)
 * - [40, 70): 0.0 pts (Break Even)
 * - [70, 120): +50.0 pts
 * - >= 120: 100 + 50 * floor((peak - 120) / 50)
 */
export function pisoSlUs30(peakPts: number): number | null {
  if (!Number.isFinite(peakPts) || peakPts < 40) return null;
  if (peakPts < 70) return 0;
  if (peakPts < 120) return 50;
  return 100 + 50 * Math.floor((peakPts - 120) / 50);
}

// ── 1. Estrategia ORO: Doble Engaño (BJ26E — Port 1-a-1 de BOTJCACAD2026/forex/oro/estrategia_oro_engano.py) ──

function evaluateDobleEngano(
  strategyId: number,
  ctx: MarketContext,
  override?: JcStrategyParams,
  lastExitTimeMs?: number | null
): JcEvaluationResult {
  const p = resolveParams('doble_engano', override);
  const tag = 'BJ26E';

  const pick = seleccionarSenalVivaOroEngano(ctx.klines, ctx.currentPrice, ctx.timestamp, {
    pipSize: p.pipSize,
    slPanelPips: p.slPips,
    slMinPips: p.slMinPips,
    entryBandPips: p.entryBandPips,
    h1Filter: p.h1Filter,
    ignoreSchedule: p.ignoreSchedule,
    lastExitTimeMs,
  });

  if (!pick.signal) {
    return holdSignal(strategyId, 'doble_engano', tag, ctx.currentPrice, ctx.timestamp, pick.reason);
  }

  const s = pick.signal;
  return {
    strategyId,
    presetId: 'doble_engano',
    tag,
    action: s.side === 'BUY' ? 'enter_long' : 'enter_short',
    confidence: s.forma === 'mecha' ? 0.86 : s.forma === 'cubre' ? 0.82 : 0.78,
    reason: pick.reason,
    indicators: {},
    timestamp: ctx.timestamp,
    price: ctx.currentPrice,
    slPrice: pick.slPrice,
    entryLine: s.entrada,
    form: s.forma,
    meta: {
      nivel: s.nivel,
      punta: s.punta,
      slPips: pick.slPips,
      horaSenalMs: s.hora,
      forma: s.forma,
    },
  };
}

// ── 2. Estrategias de Índices Americanos (Mañana · Asia Session Map) ──

interface AsiaSessionBox {
  dayKey: string;
  high: number;
  low: number;
  mid: number;
  doji50: number;
}

function buildAsiaSessions(klines: WsKline[]): AsiaSessionBox[] {
  const buckets = new Map<string, WsKline[]>();

  for (const k of klines) {
    const c = getZonedClock(k.openTime, 'America/Guayaquil');
    // Sesión Asia: 19:00 <= hora < 24:00 (pertenece al día operativo siguiente) o 00:00 <= hora < 02:00
    if (c.hour >= 19) {
      const nextDay = getZonedClock(k.openTime + 6 * 3600 * 1000, 'America/Guayaquil').dayKey;
      const arr = buckets.get(nextDay) || [];
      arr.push(k);
      buckets.set(nextDay, arr);
    } else if (c.hour < 2) {
      const arr = buckets.get(c.dayKey) || [];
      arr.push(k);
      buckets.set(c.dayKey, arr);
    }
  }

  const sessions: AsiaSessionBox[] = [];
  for (const [dayKey, arr] of buckets.entries()) {
    if (arr.length < 4) continue;
    const high = Math.max(...arr.map((k) => k.high));
    const low = Math.min(...arr.map((k) => k.low));
    const mid = (high + low) / 2;
    const first = arr[0];
    const last = arr[arr.length - 1];
    const doji50 = (first.open + last.close) / 2;
    sessions.push({ dayKey, high, low, mid, doji50 });
  }

  return sessions.sort((a, b) => a.dayKey.localeCompare(b.dayKey));
}

function getAsiaReactionPoints(sessions: AsiaSessionBox[], currentPrice: number, onlyFifty = false): number[] {
  const pts: number[] = [];
  const recent6 = sessions.slice(-6);
  for (const s of recent6) {
    pts.push(s.mid);
    if (!onlyFifty) {
      pts.push(s.high, s.low, s.doji50);
    }
  }
  for (const s of sessions) {
    if (Math.abs(s.mid - currentPrice) <= 180) {
      pts.push(s.mid);
    }
  }
  return pts;
}

function countHistoricalReactions(klines: WsKline[], level: number, tol = 2.0): number {
  let count = 0;
  for (let i = 0; i < klines.length - 1; i++) {
    const k = klines[i];
    const bodyTop = Math.max(k.open, k.close);
    const bodyBot = Math.min(k.open, k.close);
    const touchedFromBelow = k.high >= level - tol && bodyTop <= level + tol;
    const touchedFromAbove = k.low <= level + tol && bodyBot >= level - tol;
    if (touchedFromBelow || touchedFromAbove) count++;
  }
  return count;
}

function findCandleAtMinuteEC(klines: WsKline[], dayKey: string, minuteOfDay: number): WsKline | null {
  for (let i = klines.length - 1; i >= 0; i--) {
    const c = getZonedClock(klines[i].openTime, 'America/Guayaquil');
    if (c.dayKey === dayKey && c.minutesOfDay === minuteOfDay) {
      return klines[i];
    }
  }
  return null;
}

function evaluateUsIndicesMorning(
  strategyId: number,
  presetId: 'el_mananero' | 'el_despertar' | 'chocolate_caliente' | 'el_refuerzo' | 'las_09',
  ctx: MarketContext,
  override?: JcStrategyParams
): JcEvaluationResult {
  const p = resolveParams(presetId, override);
  const tagMap: Record<typeof presetId, string> = {
    el_mananero: 'BJ26M',
    el_despertar: 'BJ26S',
    chocolate_caliente: 'BJ26C',
    el_refuerzo: 'BJ26R',
    las_09: 'BJ26L',
  };
  const tag = tagMap[presetId];
  const klines = ctx.klines;
  if (klines.length < 15) {
    return holdSignal(strategyId, presetId, tag, ctx.currentPrice, ctx.timestamp, 'Esperando mínimo 15 velas M15');
  }

  const clock = getZonedClock(ctx.timestamp, 'America/Guayaquil');
  const winterShift = usWinterOffsetMin(ctx.timestamp); // 0 verano, +60 invierno US

  // Ventanas exactas con Fix Auditoría #1 para Las 09 en invierno: [540+shift, 600+shift)
  const windows: Record<typeof presetId, [number, number]> = {
    el_mananero: [360 + winterShift, 375 + winterShift], // 06:00-06:15 (+60 inv)
    el_despertar: [375 + winterShift, 420 + winterShift], // 06:15-07:00 (+60 inv)
    chocolate_caliente: [435 + winterShift, 480 + winterShift], // 07:15-08:00 (+60 inv)
    el_refuerzo: [480 + winterShift, 540 + winterShift], // 08:00-09:00 (+60 inv)
    las_09: [540 + winterShift, 600 + winterShift], // 09:00-10:00 verano / 10:00-11:00 inv (FIX!)
  };

  const [winStart, winEnd] = windows[presetId];
  if (!p.ignoreSchedule) {
    const isWeekday = clock.weekday >= 1 && clock.weekday <= 5;
    if (!isWeekday || clock.minutesOfDay < winStart || clock.minutesOfDay >= winEnd) {
      return holdSignal(
        strategyId,
        presetId,
        tag,
        ctx.currentPrice,
        ctx.timestamp,
        `Fuera de ventana ${tag} (${clock.hour.toString().padStart(2, '0')}:${clock.minute.toString().padStart(2, '0')} EC)`
      );
    }
  }

  const cur = klines[klines.length - 1];
  const prev = klines[klines.length - 2];
  const prev2 = klines[klines.length - 3];
  const pip = p.pipSize;
  const sessions = buildAsiaSessions(klines);

  // Determinar sesgo obligatorio según la estrategia
  let bias: 'buy' | 'sell' | null = null;
  let refCandle: WsKline | null = prev;

  if (presetId === 'el_mananero') {
    const c0545 = findCandleAtMinuteEC(klines, clock.dayKey, 345 + winterShift) || prev;
    if (Math.abs(c0545.close - c0545.open) >= 1.0 * pip) {
      bias = c0545.close < c0545.open ? 'buy' : 'sell';
      refCandle = c0545;
    }
  } else if (presetId === 'el_despertar') {
    const c1 = findCandleAtMinuteEC(klines, clock.dayKey, 345 + winterShift) || prev2;
    const c2 = findCandleAtMinuteEC(klines, clock.dayKey, 360 + winterShift) || prev;
    const mid = (Math.max(c1.high, c2.high) + Math.min(c1.low, c2.low)) / 2;
    if (c2.close !== mid) bias = c2.close < mid ? 'buy' : 'sell';
  } else if (presetId === 'chocolate_caliente') {
    const c1 = findCandleAtMinuteEC(klines, clock.dayKey, 405 + winterShift) || prev2;
    const c2 = findCandleAtMinuteEC(klines, clock.dayKey, 420 + winterShift) || prev;
    const mid = (Math.max(c1.high, c2.high) + Math.min(c1.low, c2.low)) / 2;
    if (c2.close !== mid) bias = c2.close < mid ? 'buy' : 'sell';
  } else if (presetId === 'el_refuerzo') {
    const c0745 = findCandleAtMinuteEC(klines, clock.dayKey, 465 + winterShift) || prev;
    if (Math.abs(c0745.close - c0745.open) >= 0.5 * pip) {
      bias = c0745.close < c0745.open ? 'buy' : 'sell';
      refCandle = c0745;
    }
  } else if (presetId === 'las_09') {
    const c0830 = findCandleAtMinuteEC(klines, clock.dayKey, 510 + winterShift) || prev2;
    const c0845 = findCandleAtMinuteEC(klines, clock.dayKey, 525 + winterShift) || prev;
    const m30Open = c0830.open;
    const m30Close = c0845.close;
    if (m30Close !== m30Open) {
      // Contra-vela M30 08:30 (código vivo actual)
      bias = m30Close < m30Open ? 'buy' : 'sell';
    }
  }

  if (!bias) {
    return holdSignal(strategyId, presetId, tag, ctx.currentPrice, ctx.timestamp, `${tag}: sin sesgo definido`);
  }

  // Forma 1: Reacción en puntos Asia (50% en Chocolate/Refuerzo/Las09; mapa completo en Mañanero/Despertar)
  const onlyFifty = presetId === 'chocolate_caliente' || presetId === 'el_refuerzo' || presetId === 'las_09';
  const reactionPoints = getAsiaReactionPoints(sessions, ctx.currentPrice, onlyFifty);
  const maxNear = presetId === 'las_09' ? 15 * pip : 8 * pip;
  const wickTol = presetId === 'las_09' ? 2 * pip : 1 * pip;

  let reactionLine: number | null = null;
  for (const pt of reactionPoints) {
    if (Math.abs(ctx.currentPrice - pt) > maxNear) continue;
    const bodyTop = Math.max(cur.open, cur.close);
    const bodyBot = Math.min(cur.open, cur.close);
    const hit =
      bias === 'buy'
        ? cur.low <= pt + wickTol && bodyBot >= pt - wickTol && cur.close >= cur.low
        : cur.high >= pt - wickTol && bodyTop <= pt + wickTol && cur.close <= cur.high;
    if (!hit) continue;

    if (presetId === 'el_despertar') {
      const hist = countHistoricalReactions(klines.slice(-160), pt, 2 * pip);
      if (hist < 2) continue;
    }
    reactionLine = pt;
    break;
  }

  // Forma 2: Cubre cuerpo de vela anterior / origen
  let coverLine: number | null = null;
  const targetRef = refCandle || prev;
  const refBody = Math.abs(targetRef.close - targetRef.open);
  const allowCoverNow =
    presetId !== 'el_refuerzo' || p.ignoreSchedule || clock.minutesOfDay < 510 + winterShift; // antes 08:30 (+60 inv)

  if (allowCoverNow && refBody >= 1.0 * pip) {
    const refTop = Math.max(targetRef.open, targetRef.close);
    const refBot = Math.min(targetRef.open, targetRef.close);
    const line = bias === 'buy' ? refBot : refTop;
    const touched =
      bias === 'buy'
        ? cur.low <= line + 1.0 * pip && cur.close >= line - 1.0 * pip
        : cur.high >= line - 1.0 * pip && cur.close <= line + 1.0 * pip;

    // En Chocolate exige no haber llenado todo el cuerpo opuesto
    const chocoOk =
      presetId !== 'chocolate_caliente' ||
      (bias === 'buy' ? cur.high < refTop : cur.low > refBot);

    if (touched && chocoOk) {
      const slipFavor = bias === 'buy' ? ctx.currentPrice - line : line - ctx.currentPrice;
      if (slipFavor <= p.entryBandPips * pip && Math.abs(ctx.currentPrice - line) <= maxNear) {
        coverLine = line;
      }
    }
  }

  if (reactionLine === null && coverLine === null) {
    return holdSignal(
      strategyId,
      presetId,
      tag,
      ctx.currentPrice,
      ctx.timestamp,
      `${tag} sesgo=${bias.toUpperCase()} sin gatillo Reacción/Cubre`
    );
  }

  const bothHit = reactionLine !== null && coverLine !== null;
  const entryLine = reactionLine ?? coverLine!;
  const form = bothHit ? 'reaccion+cubre' : reactionLine !== null ? 'reaccion_asia' : 'cubre_linea';
  const slDist = p.slPips * pip;
  const slPrice =
    bias === 'buy'
      ? Number((entryLine - slDist).toFixed(4))
      : Number((entryLine + slDist).toFixed(4));
  const tpPrice =
    p.tpMinPips > 0
      ? bias === 'buy'
        ? Number((ctx.currentPrice + p.tpMinPips * pip).toFixed(4))
        : Number((ctx.currentPrice - p.tpMinPips * pip).toFixed(4))
      : undefined;

  const sizeMultiplier =
    presetId === 'las_09' && p.doubleSizeOnConfluence && bothHit ? 2 : 1;

  return {
    strategyId,
    presetId,
    tag,
    action: bias === 'buy' ? 'enter_long' : 'enter_short',
    confidence: bothHit ? 0.92 : 0.82,
    reason: `${tag} (${form}) · sesgo=${bias.toUpperCase()} · línea=${entryLine.toFixed(2)} · SL=${p.slPips}pts${
      sizeMultiplier > 1 ? ' · 2x confluencia' : ''
    }`,
    indicators: {},
    timestamp: ctx.timestamp,
    price: ctx.currentPrice,
    slPrice,
    tpPrice,
    entryLine,
    form,
    sizeMultiplier,
    meta: { winterShift, bothHit, asiaSessions: sessions.length },
  };
}

// ── 3. Estrategia Exclusiva US100: Liquidity Sweep + FVG (BJ26F) ──

function evaluateUs100SweepFvg(
  strategyId: number,
  ctx: MarketContext,
  override?: JcStrategyParams
): JcEvaluationResult {
  const p = resolveParams('us100_sweep_fvg', override);
  const tag = 'BJ26F';
  const klines = ctx.klines;
  if (klines.length < 30) {
    return holdSignal(strategyId, 'us100_sweep_fvg', tag, ctx.currentPrice, ctx.timestamp, 'Esperando velas M5 NY');
  }

  const ny = getZonedClock(ctx.timestamp, 'America/New_York');
  if (!p.ignoreSchedule) {
    const isWeekday = ny.weekday >= 1 && ny.weekday <= 5;
    if (!isWeekday || ny.minutesOfDay < 300 || ny.minutesOfDay >= 660) {
      // Ventana barrido/entrada 05:00-11:00 NY
      return holdSignal(
        strategyId,
        'us100_sweep_fvg',
        tag,
        ctx.currentPrice,
        ctx.timestamp,
        `Fuera de ventana US100 NY (${ny.hour.toString().padStart(2, '0')}:${ny.minute.toString().padStart(2, '0')} NY)`
      );
    }
  }

  // 1. Caja de Londres: velas M5 entre 02:00 (120) y 05:00 (300) NY del mismo día
  const londonCandles = klines.filter((k) => {
    const c = getZonedClock(k.openTime, 'America/New_York');
    return c.dayKey === ny.dayKey && c.minutesOfDay >= 120 && c.minutesOfDay < 300;
  });
  if (londonCandles.length < 4 && !p.ignoreSchedule) {
    return holdSignal(strategyId, 'us100_sweep_fvg', tag, ctx.currentPrice, ctx.timestamp, 'Caja Londres incompleta');
  }

  const boxSource = londonCandles.length >= 4 ? londonCandles : klines.slice(0, Math.min(18, klines.length - 12));
  const londonHi = Math.max(...boxSource.map((k) => k.high));
  const londonLo = Math.min(...boxSource.map((k) => k.low));
  const londonRange = Math.max(1e-6, londonHi - londonLo);
  const midLow = londonLo + londonRange * 0.4;
  const midHigh = londonLo + londonRange * 0.6;

  // 2. Buscar Liquidity Sweep reciente (últimas 14 velas)
  const startSearch = Math.max(3, klines.length - 14);
  let sweepIdx = -1;
  let side: 'buy' | 'sell' | null = null;
  let sweepExtreme = 0;

  for (let i = startSearch; i < klines.length - 2; i++) {
    const k = klines[i];
    if (k.high > londonHi && k.close < londonHi) {
      sweepIdx = i;
      side = 'sell';
      sweepExtreme = k.high;
    } else if (k.low < londonLo && k.close > londonLo) {
      sweepIdx = i;
      side = 'buy';
      sweepExtreme = k.low;
    }
  }

  if (sweepIdx < 0 || !side) {
    return holdSignal(strategyId, 'us100_sweep_fvg', tag, ctx.currentPrice, ctx.timestamp, 'Sin Liquidity Sweep de Londres');
  }

  // 3. Quiebre de Estructura (MSS) tras sweep sin cierre fuera de la caja
  let mssIdx = -1;
  const pivotWindow = klines.slice(Math.max(0, sweepIdx - 6), sweepIdx + 1);
  const fractalLow = Math.min(...pivotWindow.map((k) => k.low));
  const fractalHigh = Math.max(...pivotWindow.map((k) => k.high));

  for (let i = sweepIdx + 1; i < klines.length; i++) {
    const k = klines[i];
    if (side === 'sell' && k.close > londonHi) return holdSignal(strategyId, 'us100_sweep_fvg', tag, ctx.currentPrice, ctx.timestamp, 'Cierre fuera de Londres anuló sweep SELL');
    if (side === 'buy' && k.close < londonLo) return holdSignal(strategyId, 'us100_sweep_fvg', tag, ctx.currentPrice, ctx.timestamp, 'Cierre fuera de Londres anuló sweep BUY');
    if ((side === 'sell' && k.close < fractalLow) || (side === 'buy' && k.close > fractalHigh)) {
      mssIdx = i;
      break;
    }
  }

  if (mssIdx < 0) {
    return holdSignal(strategyId, 'us100_sweep_fvg', tag, ctx.currentPrice, ctx.timestamp, 'Sweep detectado; esperando MSS');
  }

  // 4. Buscar Fair Value Gap (FVG >= 5.0 pts) en el impulso
  const fvgMin = 5.0 * p.pipSize;
  let fvgEdge: number | null = null;
  let massiveMid: number | null = null;
  const avgRange12 =
    klines.slice(Math.max(0, mssIdx - 12), mssIdx).reduce((acc, k) => acc + (k.high - k.low), 0) /
    Math.max(1, Math.min(12, mssIdx));

  for (let i = Math.max(sweepIdx + 1, 2); i <= mssIdx; i++) {
    const a = klines[i - 2];
    const b = klines[i - 1];
    const c = klines[i];
    if (side === 'sell') {
      const gap = a.low - c.high;
      if (gap >= fvgMin) {
        fvgEdge = c.high;
        const bRange = Math.max(1e-6, b.high - b.low);
        const bBody = Math.abs(b.close - b.open);
        if (bBody / bRange >= 0.7 && bRange >= 1.5 * avgRange12) {
          massiveMid = (b.high + b.low) / 2;
        }
      }
    } else {
      const gap = c.low - a.high;
      if (gap >= fvgMin) {
        fvgEdge = c.low;
        const bRange = Math.max(1e-6, b.high - b.low);
        const bBody = Math.abs(b.close - b.open);
        if (bBody / bRange >= 0.7 && bRange >= 1.5 * avgRange12) {
          massiveMid = (b.high + b.low) / 2;
        }
      }
    }
  }

  if (fvgEdge === null) {
    return holdSignal(strategyId, 'us100_sweep_fvg', tag, ctx.currentPrice, ctx.timestamp, 'MSS detectado sin FVG >= 5 pts');
  }

  // 5. Filtro de zona media (40%-60% de la caja de Londres)
  if (fvgEdge >= midLow && fvgEdge <= midHigh) {
    return holdSignal(strategyId, 'us100_sweep_fvg', tag, ctx.currentPrice, ctx.timestamp, 'FVG en zona media 40%-60% de Londres');
  }

  // 6. Confirmar precio tocando borde FVG
  const cur = klines[klines.length - 1];
  const touchedFvg =
    side === 'sell'
      ? cur.high >= fvgEdge && ctx.currentPrice <= fvgEdge + p.entryBandPips * p.pipSize
      : cur.low <= fvgEdge && ctx.currentPrice >= fvgEdge - p.entryBandPips * p.pipSize;

  if (!touchedFvg) {
    return holdSignal(strategyId, 'us100_sweep_fvg', tag, ctx.currentPrice, ctx.timestamp, `Esperando retest FVG en ${fvgEdge.toFixed(2)}`);
  }

  // 7. Stop Loss (mecha + 3 pts o 50% vela masiva ± 3 pts si mejora riesgo y >= 10 pts)
  const pad = 3.0 * p.pipSize;
  const minRisk = p.slMinPips * p.pipSize;
  let slPrice = side === 'sell' ? sweepExtreme + pad : sweepExtreme - pad;
  if (massiveMid !== null) {
    const altSl = side === 'sell' ? massiveMid + pad : massiveMid - pad;
    const origRisk = Math.abs(ctx.currentPrice - slPrice);
    const altRisk = Math.abs(ctx.currentPrice - altSl);
    if (altRisk < origRisk && altRisk >= minRisk) {
      slPrice = altSl;
    }
  }

  const risk = Math.max(minRisk, Math.abs(ctx.currentPrice - slPrice));
  const tp1Price = side === 'buy' ? ctx.currentPrice + 1.5 * risk : ctx.currentPrice - 1.5 * risk;
  const tp2ByR = side === 'buy' ? ctx.currentPrice + 3.0 * risk : ctx.currentPrice - 3.0 * risk;
  const tpPrice =
    side === 'buy' ? Math.max(londonHi, tp2ByR) : Math.min(londonLo, tp2ByR);

  return {
    strategyId,
    presetId: 'us100_sweep_fvg',
    tag,
    action: side === 'buy' ? 'enter_long' : 'enter_short',
    confidence: 0.88,
    reason: `BJ26F US100 Sweep+FVG · FVG=${fvgEdge.toFixed(2)} · riesgo=${risk.toFixed(1)}pts · TP1(1.5R)=${tp1Price.toFixed(2)}`,
    indicators: {},
    timestamp: ctx.timestamp,
    price: ctx.currentPrice,
    slPrice: Number(slPrice.toFixed(4)),
    tpPrice: Number(tpPrice.toFixed(4)),
    entryLine: fvgEdge,
    form: 'sweep_fvg',
    meta: { londonHi, londonLo, risk, tp1Price, tp2Price: tpPrice },
  };
}

// ── 4. Estrategias de Índices Sintéticos Deriv (Boom & Crash: Patrón N y Bloque) ──

function inferSyntheticSide(symbol: string, dir: 'auto' | 'buy' | 'sell'): 'buy' | 'sell' {
  if (dir === 'buy' || dir === 'sell') return dir;
  return symbol.toUpperCase().includes('CRASH') ? 'sell' : 'buy';
}

function evaluateSynthetics(
  strategyId: number,
  presetId: 'patron_n' | 'bloque_ordenes',
  ctx: MarketContext,
  override?: JcStrategyParams
): JcEvaluationResult {
  const p = resolveParams(presetId, override);
  const tag = presetId === 'patron_n' ? 'BJ26N' : 'BJ26B';
  const klines = ctx.klines;
  if (klines.length < 30) {
    return holdSignal(strategyId, presetId, tag, ctx.currentPrice, ctx.timestamp, 'Esperando velas M1 sintéticos');
  }

  const side = inferSyntheticSide(ctx.symbol, p.syntheticDirection);

  // Medida dinámica de volatilidad: mediana de rango de últimas 80 velas M1
  const closed = klines.slice(0, -1);
  const sample80 = closed.slice(-80);
  const velaPequena = Math.max(
    1e-6,
    median(sample80.map((k) => Math.max(0, k.high - k.low)))
  );

  // Filtro de tendencia macro (equivalente a 6 cierres M15 cuando hay suficiente historial)
  if (closed.length >= 90) {
    const ultimo = closed[closed.length - 1].close;
    const medio = closed[closed.length - 45].close;
    const antes = closed[closed.length - 90].close;
    const trendOk =
      side === 'buy' ? ultimo > antes && ultimo >= medio : ultimo < antes && ultimo <= medio;
    if (!trendOk) {
      return holdSignal(strategyId, presetId, tag, ctx.currentPrice, ctx.timestamp, `${tag}: filtro tendencia M15 en contra`);
    }
  }

  // Buscar spike base dentro de las últimas 60 velas cerradas
  const lookbackStart = Math.max(20, closed.length - 60);
  let spikeIdx = -1;
  for (let i = closed.length - 1; i >= lookbackStart; i--) {
    const k = closed[i];
    const range = k.high - k.low;
    const body = Math.abs(k.close - k.open);
    const dirOk = side === 'buy' ? k.close > k.open : k.close < k.open;
    if (!dirOk || range < p.spikeMultiplier * velaPequena) continue;
    if (body / Math.max(1e-6, range) < p.spikeBodyRatio) continue;

    const prev20 = closed.slice(Math.max(0, i - 20), i);
    const broke20 =
      side === 'buy'
        ? k.high >= Math.max(...prev20.map((x) => x.high))
        : k.low <= Math.min(...prev20.map((x) => x.low));
    if (broke20) {
      spikeIdx = i;
      break;
    }
  }

  if (spikeIdx < 0) {
    return holdSignal(strategyId, presetId, tag, ctx.currentPrice, ctx.timestamp, `${tag}: sin spike base >= ${p.spikeMultiplier}x`);
  }

  const spike = closed[spikeIdx];
  const curPrice = ctx.currentPrice;

  if (presetId === 'patron_n') {
    const linea = spike.open;
    const limite = side === 'buy' ? linea + velaPequena : linea - velaPequena;
    const slPrice = side === 'buy' ? linea - 5 * velaPequena : linea + 5 * velaPequena;

    // Invalidación si tocó SL o ya cruzó la línea
    const afterSpike = klines.slice(spikeIdx + 1);
    const invalidated = afterSpike.some((k) => (side === 'buy' ? k.low <= slPrice : k.high >= slPrice));
    if (invalidated) {
      return holdSignal(strategyId, presetId, tag, curPrice, ctx.timestamp, 'BJ26N invalidado (precio tocó SL)');
    }

    const inZone =
      side === 'buy' ? curPrice <= limite && curPrice >= linea : curPrice >= limite && curPrice <= linea;

    if (!inZone) {
      return holdSignal(
        strategyId,
        presetId,
        tag,
        curPrice,
        ctx.timestamp,
        `BJ26N esperando retroceso a [${linea.toFixed(2)}, ${limite.toFixed(2)}]`
      );
    }

    return {
      strategyId,
      presetId: 'patron_n',
      tag,
      action: side === 'buy' ? 'enter_long' : 'enter_short',
      confidence: 0.82,
      reason: `BJ26N Patrón N (${side.toUpperCase()}) · zona=[${linea.toFixed(2)}, ${limite.toFixed(2)}] · v=${velaPequena.toFixed(2)}`,
      indicators: {},
      timestamp: ctx.timestamp,
      price: curPrice,
      slPrice: Number(slPrice.toFixed(4)),
      entryLine: linea,
      form: 'patron_n',
      meta: { velaPequena, spikeOpen: spike.open, spikeTime: spike.openTime },
    };
  }

  // Bloque de Órdenes (BJ26B)
  const postSpike = closed.slice(spikeIdx + 1);
  if (postSpike.length < 3) {
    return holdSignal(strategyId, presetId, tag, curPrice, ctx.timestamp, 'BJ26B esperando >= 3 velas de caída diagonal');
  }
  const hasBigCounter = postSpike.some((k) => {
    const isCounter = side === 'buy' ? k.close < k.open : k.close > k.open;
    return isCounter && k.high - k.low >= p.spikeMultiplier * velaPequena;
  });
  if (hasBigCounter) {
    return holdSignal(strategyId, presetId, tag, curPrice, ctx.timestamp, 'BJ26B descartado por spike grande en contra');
  }

  // Buscar última vela pequeña de color contrario hasta 5 velas antes del spike
  let blockCandle: WsKline | null = null;
  for (let i = spikeIdx - 1; i >= Math.max(0, spikeIdx - 5); i--) {
    const k = closed[i];
    const isOpposite = side === 'buy' ? k.close < k.open : k.close > k.open;
    if (isOpposite && k.high - k.low < p.spikeMultiplier * velaPequena) {
      blockCandle = k;
      break;
    }
  }
  if (!blockCandle) {
    return holdSignal(strategyId, presetId, tag, curPrice, ctx.timestamp, 'BJ26B sin vela de bloque previa al spike');
  }

  const piso = blockCandle.low;
  const techo = blockCandle.high;
  const borde = side === 'buy' ? techo : piso;
  const slPrice = side === 'buy' ? piso - 3 * velaPequena : techo + 3 * velaPequena;
  const tpPrice = side === 'buy' ? spike.high : spike.low;

  const insideBlock =
    side === 'buy' ? curPrice <= borde && curPrice >= piso : curPrice >= borde && curPrice <= techo;
  if (!insideBlock) {
    return holdSignal(
      strategyId,
      presetId,
      tag,
      curPrice,
      ctx.timestamp,
      `BJ26B esperando llegada al bloque [${piso.toFixed(2)}, ${techo.toFixed(2)}]`
    );
  }

  return {
    strategyId,
    presetId: 'bloque_ordenes',
    tag,
    action: side === 'buy' ? 'enter_long' : 'enter_short',
    confidence: 0.85,
    reason: `BJ26B Bloque de Órdenes (${side.toUpperCase()}) · bloque=[${piso.toFixed(2)}, ${techo.toFixed(2)}] · TP=${tpPrice.toFixed(2)}`,
    indicators: {},
    timestamp: ctx.timestamp,
    price: curPrice,
    slPrice: Number(slPrice.toFixed(4)),
    tpPrice: Number(tpPrice.toFixed(4)),
    entryLine: borde,
    form: 'bloque_ordenes',
    meta: { velaPequena, piso, techo, spikeExtreme: tpPrice, spikeTime: spike.openTime },
  };
}

// ── Despachador unificado de entrada JC Academy ──

export function evaluateJcAcademyStrategy(
  strategyId: number,
  ctx: MarketContext,
  config: StrategyConfig,
  runtimeContext?: { lastExitTimeMs?: number | null }
): JcEvaluationResult {
  const presetId = (config.jcPreset || 'doble_engano') as JcPresetId;
  const params = config.jcParams;

  switch (presetId) {
    case 'doble_engano':
      return evaluateDobleEngano(strategyId, ctx, params, runtimeContext?.lastExitTimeMs);
    case 'el_mananero':
    case 'el_despertar':
    case 'chocolate_caliente':
    case 'el_refuerzo':
    case 'las_09':
      return evaluateUsIndicesMorning(strategyId, presetId, ctx, params);
    case 'us100_sweep_fvg':
      return evaluateUs100SweepFvg(strategyId, ctx, params);
    case 'patron_n':
    case 'bloque_ordenes':
      return evaluateSynthetics(strategyId, presetId, ctx, params);
    default:
      return holdSignal(strategyId, 'doble_engano', 'BJ26', ctx.currentPrice, ctx.timestamp, `Preset JC desconocido: ${String(presetId)}`);
  }
}

// ── Gestión de Salidas y Trailing SL Dinámico (Candado / Piso US30 / Spikes / 12:00 NY) ──

export function evaluateJcExitAndTrail(
  ctx: MarketContext,
  config: StrategyConfig,
  state: StrategyState
): JcExitEvaluation {
  const presetId = (config.jcPreset || 'doble_engano') as JcPresetId;
  const p = resolveParams(presetId, config.jcParams);
  const pip = p.pipSize;
  const cur = ctx.currentPrice;
  const lastBar = ctx.klines[ctx.klines.length - 1];
  const isBuy = state.side === 'buy';

  // Actualizar pico máximo a favor (MFE)
  const prevPeak = state.peakPrice ?? state.entryPrice;
  const barFavorable = lastBar ? (isBuy ? Math.max(cur, lastBar.high) : Math.min(cur, lastBar.low)) : cur;
  const nextPeakPrice = isBuy ? Math.max(prevPeak, barFavorable) : Math.min(prevPeak, barFavorable);
  const peakPips = isBuy ? (nextPeakPrice - state.entryPrice) / pip : (state.entryPrice - nextPeakPrice) / pip;

  let trailingSl = state.trailingSlPrice ?? state.slPrice;
  let updatedStopNote: string | undefined;
  let tp1Hit = Boolean(state.tp1Hit);
  let spikeCount = state.spikeCount ?? 0;

  // 1. Calcular nuevo piso SL según estrategia
  if (presetId === 'doble_engano') {
    const locked = lockPipsEngano(peakPips);
    if (locked !== null) {
      const candidateSl = isBuy ? state.entryPrice + locked * pip : state.entryPrice - locked * pip;
      if (trailingSl === undefined || (isBuy ? candidateSl > trailingSl : candidateSl < trailingSl)) {
        trailingSl = Number(candidateSl.toFixed(4));
        updatedStopNote = locked === 0 ? 'BE (+50p)' : `Candado +${locked}p`;
      }
    }
  } else if (
    presetId === 'el_mananero' ||
    presetId === 'el_despertar' ||
    presetId === 'chocolate_caliente' ||
    presetId === 'el_refuerzo' ||
    presetId === 'las_09'
  ) {
    const locked = pisoSlUs30(peakPips);
    if (locked !== null) {
      const candidateSl = isBuy ? state.entryPrice + locked * pip : state.entryPrice - locked * pip;
      // Solo sube si el precio actual sigue al menos +1 pip por encima del piso
      const safeNow = isBuy ? cur >= candidateSl + pip : cur <= candidateSl - pip;
      if (safeNow && (trailingSl === undefined || (isBuy ? candidateSl > trailingSl : candidateSl < trailingSl))) {
        trailingSl = Number(candidateSl.toFixed(4));
        updatedStopNote = locked === 0 ? 'BE (+40pts)' : `Piso +${locked}pts`;
      }
    }
  } else if (presetId === 'us100_sweep_fvg') {
    // Cierre horario obligatorio a las 12:00 NY
    if (!p.ignoreSchedule) {
      const ny = getZonedClock(ctx.timestamp, 'America/New_York');
      if (ny.minutesOfDay >= 720) {
        return { shouldClose: true, reason: 'cierre_horario_12ny', nextPeakPrice, nextTrailingSlPrice: trailingSl, tp1Hit, spikeCount };
      }
    }
    const risk = Math.max(
      p.slMinPips * pip,
      state.slPrice ? Math.abs(state.entryPrice - state.slPrice) : p.slPips * pip
    );
    const curFavor = isBuy ? cur - state.entryPrice : state.entryPrice - cur;
    if (!tp1Hit && curFavor >= 1.5 * risk) {
      tp1Hit = true;
      // Mover SL a Break Even tras TP1
      if (trailingSl === undefined || (isBuy ? state.entryPrice > trailingSl : state.entryPrice < trailingSl)) {
        trailingSl = state.entryPrice;
        updatedStopNote = 'TP1 1.5R -> BE';
      }
    }
  } else if (presetId === 'patron_n' || presetId === 'bloque_ordenes') {
    // Evaluar spikes posteriores a la entrada
    if (lastBar && lastBar.openTime > state.entryTime) {
      const velaPequena =
        Number(state.jcMeta?.velaPequena) ||
        Math.max(1e-6, median(ctx.klines.slice(-80).map((k) => k.high - k.low)));
      const range = lastBar.high - lastBar.low;
      const body = Math.abs(lastBar.close - lastBar.open);
      const isFavorable = isBuy ? lastBar.close > lastBar.open : lastBar.close < lastBar.open;
      const bodyOk = body / Math.max(1e-6, range) >= p.spikeBodyRatio;

      if (presetId === 'patron_n') {
        if (isFavorable && bodyOk && range >= p.spikeMultiplier * velaPequena) {
          return { shouldClose: true, reason: 'BJ26N_spike', nextPeakPrice, nextTrailingSlPrice: trailingSl, tp1Hit, spikeCount: spikeCount + 1 };
        }
      } else {
        // Bloque de Órdenes: 1er spike [2x, 4x) -> BE, 2.º spike >= 2x -> cierre
        if (isFavorable && bodyOk && range >= 2.0 * velaPequena) {
          const nextSpikes = spikeCount + 1;
          if (nextSpikes >= 2 || range >= p.spikeMultiplier * velaPequena) {
            return { shouldClose: true, reason: 'BJ26B_spike', nextPeakPrice, nextTrailingSlPrice: trailingSl, tp1Hit, spikeCount: nextSpikes };
          }
          spikeCount = nextSpikes;
          if (trailingSl === undefined || (isBuy ? state.entryPrice > trailingSl : state.entryPrice < trailingSl)) {
            trailingSl = state.entryPrice;
            updatedStopNote = '1er spike en bloque -> BE';
          }
        }
      }
    }
  }

  // 2. Verificar ejecución de SL (inicial o trailing) y TP
  if (trailingSl !== undefined) {
    const hitSl = isBuy ? cur <= trailingSl : cur >= trailingSl;
    if (hitSl) {
      const isBeOrLock = isBuy ? trailingSl >= state.entryPrice : trailingSl <= state.entryPrice;
      return {
        shouldClose: true,
        reason: isBeOrLock ? 'trailing_lock' : 'stop_loss',
        nextPeakPrice,
        nextTrailingSlPrice: trailingSl,
        tp1Hit,
        spikeCount,
      };
    }
  }

  if (state.tpPrice !== undefined) {
    const hitTp = isBuy ? cur >= state.tpPrice : cur <= state.tpPrice;
    if (hitTp) {
      return {
        shouldClose: true,
        reason: 'take_profit',
        nextPeakPrice,
        nextTrailingSlPrice: trailingSl,
        tp1Hit,
        spikeCount,
      };
    }
  }

  return {
    shouldClose: false,
    nextPeakPrice,
    nextTrailingSlPrice: trailingSl,
    tp1Hit,
    spikeCount,
    updatedStopNote,
  };
}
