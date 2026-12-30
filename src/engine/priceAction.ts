import type { WsKline } from '../services/binanceWs';

export type HtfInterval = '15m' | '30m' | '1h' | '4h' | '1d';

export interface PriceActionConfig {
  structurePeriod?: number; // default 20 velas (highest_high, lowest_low, sweep)
  atrPeriod?: number; // default 14
  volumePeriod?: number; // default 20
  htfInterval?: HtfInterval; // default '1h'
}

export interface PriceActionSnapshot {
  candle_dir: number; // 1 alcista, -1 bajista, 0 doji
  body_pct: number; // 0..100
  upper_wick_pct: number; // 0..100
  lower_wick_pct: number; // 0..100
  upper_wick_pts: number;
  lower_wick_pts: number;
  candle_range_ratio: number; // rango actual / mediana(20)
  engulfing: number; // 1 alcista, -1 bajista, 0 ninguno
  highest_high: number | null;
  lowest_low: number | null;
  sweep: number; // 1 barrido de piso (BUY), -1 barrido de techo (SELL), 0 ninguno
  atr: number | null;
  volume_ratio: number | null;
  htf_bias: number; // 1 vela HTF alcista, -1 bajista, 0 plana
}

const HTF_MS: Record<HtfInterval, number> = {
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
  '1d': 24 * 60 * 60_000,
};

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function calcATR(klines: WsKline[], period = 14): number | null {
  const len = Math.max(2, Math.floor(period));
  if (klines.length < len + 1) return null;
  const trs: number[] = [];
  for (let i = 1; i < klines.length; i++) {
    const cur = klines[i];
    const prevClose = klines[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    trs.push(tr);
  }
  const recent = trs.slice(-len);
  const sum = recent.reduce((acc, v) => acc + v, 0);
  return Math.round((sum / recent.length) * 100000) / 100000;
}

export function calcHtfBias(klines: WsKline[], htfInterval: HtfInterval = '1h'): number {
  if (klines.length === 0) return 0;
  const bucketMs = HTF_MS[htfInterval] || HTF_MS['1h'];
  const last = klines[klines.length - 1];
  const bucketStart = Math.floor(last.openTime / bucketMs) * bucketMs;

  let htfOpen = last.open;
  for (let i = klines.length - 1; i >= 0; i--) {
    const k = klines[i];
    if (Math.floor(k.openTime / bucketMs) * bucketMs !== bucketStart) break;
    htfOpen = k.open;
  }

  if (last.close > htfOpen) return 1;
  if (last.close < htfOpen) return -1;
  return 0;
}

/**
 * Calcula métricas completas de Acción de Precio, Velas, Liquidez, ATR, Volumen y Sesgo HTF
 * sobre el cierre de `klines` (usando `klines.slice(0, -1)` cuando se necesita el valor previo).
 */
export function computePriceAction(
  klines: WsKline[],
  cfg: PriceActionConfig = {}
): PriceActionSnapshot {
  if (!klines || klines.length === 0) {
    return {
      candle_dir: 0,
      body_pct: 0,
      upper_wick_pct: 0,
      lower_wick_pct: 0,
      upper_wick_pts: 0,
      lower_wick_pts: 0,
      candle_range_ratio: 1,
      engulfing: 0,
      highest_high: null,
      lowest_low: null,
      sweep: 0,
      atr: null,
      volume_ratio: null,
      htf_bias: 0,
    };
  }

  const cur = klines[klines.length - 1];
  const prev = klines.length >= 2 ? klines[klines.length - 2] : null;
  const range = Math.max(0, cur.high - cur.low);
  const body = Math.abs(cur.close - cur.open);
  const upperWickPts = Math.max(0, cur.high - Math.max(cur.open, cur.close));
  const lowerWickPts = Math.max(0, Math.min(cur.open, cur.close) - cur.low);

  const candleDir = cur.close > cur.open ? 1 : cur.close < cur.open ? -1 : 0;
  const bodyPct = range > 1e-9 ? Math.round((body / range) * 1000) / 10 : 0;
  const upperWickPct = range > 1e-9 ? Math.round((upperWickPts / range) * 1000) / 10 : 0;
  const lowerWickPct = range > 1e-9 ? Math.round((lowerWickPts / range) * 1000) / 10 : 0;

  // Ratio de rango actual vs mediana de las últimas 20 velas previas (spikes / impulsos)
  const prevRanges = klines
    .slice(Math.max(0, klines.length - 21), klines.length - 1)
    .map((k) => Math.max(0, k.high - k.low))
    .filter((r) => r > 0);
  const medRange = median(prevRanges);
  const candleRangeRatio =
    medRange > 1e-9 ? Math.round((range / medRange) * 100) / 100 : 1;

  // Envolvente (Engulfing) alcista (+1) o bajista (-1)
  let engulfing = 0;
  if (prev) {
    const prevBear = prev.close < prev.open;
    const prevBull = prev.close > prev.open;
    const curBull = cur.close > cur.open;
    const curBear = cur.close < cur.open;
    if (prevBear && curBull && cur.open <= prev.close && cur.close >= prev.open) {
      engulfing = 1;
    } else if (prevBull && curBear && cur.open >= prev.close && cur.close <= prev.open) {
      engulfing = -1;
    }
  }

  // Estructura de las últimas N velas PREVIAS (excluyendo la vela actual para detectar rupturas y barridos)
  const structN = Math.max(2, Math.floor(cfg.structurePeriod || 20));
  const lookback = klines.slice(Math.max(0, klines.length - 1 - structN), klines.length - 1);
  const highestHigh = lookback.length >= 2 ? Math.max(...lookback.map((k) => k.high)) : null;
  const lowestLow = lookback.length >= 2 ? Math.min(...lookback.map((k) => k.low)) : null;

  // Liquidity Sweep: barre el mínimo/máximo previo con mecha y cierra de vuelta adentro
  let sweep = 0;
  if (lowestLow !== null && cur.low < lowestLow && cur.close > lowestLow) {
    sweep = 1;
  } else if (highestHigh !== null && cur.high > highestHigh && cur.close < highestHigh) {
    sweep = -1;
  }

  // ATR
  const atr = calcATR(klines, cfg.atrPeriod || 14);

  // Volumen relativo (actual / promedio de las últimas N previas)
  const volN = Math.max(2, Math.floor(cfg.volumePeriod || 20));
  const prevVols = klines
    .slice(Math.max(0, klines.length - 1 - volN), klines.length - 1)
    .map((k) => Number(k.volume) || 0)
    .filter((v) => v > 0);
  const avgVol = prevVols.length > 0 ? prevVols.reduce((a, b) => a + b, 0) / prevVols.length : 0;
  const volumeRatio =
    avgVol > 1e-9 ? Math.round(((Number(cur.volume) || 0) / avgVol) * 100) / 100 : null;

  // Sesgo en temporalidad mayor (HTF)
  const htfBias = calcHtfBias(klines, cfg.htfInterval || '1h');

  return {
    candle_dir: candleDir,
    body_pct: bodyPct,
    upper_wick_pct: upperWickPct,
    lower_wick_pct: lowerWickPct,
    upper_wick_pts: Math.round(upperWickPts * 100000) / 100000,
    lower_wick_pts: Math.round(lowerWickPts * 100000) / 100000,
    candle_range_ratio: candleRangeRatio,
    engulfing,
    highest_high: highestHigh,
    lowest_low: lowestLow,
    sweep,
    atr,
    volume_ratio: volumeRatio,
    htf_bias: htfBias,
  };
}
