import type { StrategyConfig } from './StrategyEngine';
import type { StrategyState } from './StrategyState';

export type SlTpMode = 'pct' | 'pips' | 'rr';

export interface StrategyRiskConfig {
  mode?: SlTpMode;
  pipSize?: number;
  slPips?: number;
  tpPips?: number;
  rrRatio?: number;
  breakEvenTriggerPips?: number;
  breakEvenOffsetPips?: number;
  trailingTriggerPips?: number;
  trailingStepPips?: number;
  dailyQuota?: number;
  maxConsecutiveLosses?: number;
  cooldownAfterSlMin?: number;
  orderType?: 'market' | 'limit';
}

export interface CustomRiskEvaluation {
  shouldClose: boolean;
  reason?: string;
  nextPeakPrice: number;
  nextTrailingSlPrice?: number;
  updatedStopNote?: string;
}

export function defaultPipSizeForSymbol(symbol: string): number {
  const s = (symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.includes('XAU') || s.includes('GOLD')) return 0.1;
  if (s.includes('XAG') || s.includes('SILVER')) return 0.01;
  if (s.endsWith('JPY')) return 0.01;
  if (/^(EUR|GBP|AUD|NZD|USD|CAD|CHF){2}$/.test(s)) return 0.0001;
  return 1;
}

export function resolvePipSize(symbol: string, risk?: StrategyRiskConfig): number {
  if (risk?.pipSize && Number.isFinite(risk.pipSize) && risk.pipSize > 0) {
    return risk.pipSize;
  }
  return defaultPipSizeForSymbol(symbol);
}

/**
 * Calcula precios reales de Stop Loss y Take Profit al abrir una operación
 * según el modo configurado: porcentaje ('pct'), pips/puntos ('pips') o ratio R:R ('rr').
 */
export function computeInitialSlTpPrices(
  side: 'buy' | 'sell',
  entryPrice: number,
  config: StrategyConfig
): { slPrice?: number; tpPrice?: number } {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) return {};

  const risk = config.riskConfig;
  const mode: SlTpMode = risk?.mode || 'pct';
  const isBuy = side === 'buy';

  if (mode === 'pips' || mode === 'rr') {
    const pip = resolvePipSize(config.symbol, risk);
    const slPips = risk?.slPips && risk.slPips > 0 ? risk.slPips : 0;
    const tpPips =
      mode === 'rr'
        ? slPips > 0 && risk?.rrRatio && risk.rrRatio > 0
          ? slPips * risk.rrRatio
          : 0
        : risk?.tpPips && risk.tpPips > 0
          ? risk.tpPips
          : 0;

    const slPrice =
      slPips > 0
        ? Number((isBuy ? entryPrice - slPips * pip : entryPrice + slPips * pip).toFixed(5))
        : undefined;
    const tpPrice =
      tpPips > 0
        ? Number((isBuy ? entryPrice + tpPips * pip : entryPrice - tpPips * pip).toFixed(5))
        : undefined;
    return { slPrice, tpPrice };
  }

  // Modo porcentaje clásico ('pct')
  const slPct = config.stop_loss_pct && config.stop_loss_pct > 0 ? config.stop_loss_pct : 0;
  const tpPct = config.take_profit_pct && config.take_profit_pct > 0 ? config.take_profit_pct : 0;
  const slPrice =
    slPct > 0
      ? Number((isBuy ? entryPrice * (1 - slPct / 100) : entryPrice * (1 + slPct / 100)).toFixed(5))
      : undefined;
  const tpPrice =
    tpPct > 0
      ? Number((isBuy ? entryPrice * (1 + tpPct / 100) : entryPrice * (1 - tpPct / 100)).toFixed(5))
      : undefined;
  return { slPrice, tpPrice };
}

/**
 * Evalúa Break Even automático, Trailing / Candado escalonado y toques de SL/TP
 * para cualquier estrategia personalizada o árbol de pensamiento.
 */
export function evaluateCustomRiskAndTrail(
  currentPrice: number,
  barHigh: number,
  barLow: number,
  state: StrategyState,
  config: StrategyConfig
): CustomRiskEvaluation {
  const risk = config.riskConfig;
  const isBuy = state.side === 'buy';
  const entry = state.entryPrice;
  const pip = resolvePipSize(config.symbol, risk);

  const prevPeak = state.peakPrice ?? entry;
  const favExtreme = isBuy ? Math.max(currentPrice, barHigh) : Math.min(currentPrice, barLow);
  const nextPeakPrice = isBuy ? Math.max(prevPeak, favExtreme) : Math.min(prevPeak, favExtreme);
  const peakPips = (isBuy ? nextPeakPrice - entry : entry - nextPeakPrice) / pip;

  let trailingSl = state.trailingSlPrice ?? state.slPrice;
  let updatedStopNote: string | undefined;

  const tryRaiseSl = (candidateSl: number, note: string) => {
    const rounded = Number(candidateSl.toFixed(5));
    if (trailingSl === undefined || (isBuy ? rounded > trailingSl : rounded < trailingSl)) {
      trailingSl = rounded;
      updatedStopNote = note;
    }
  };

  // 1. Break Even automático
  if (risk?.breakEvenTriggerPips && risk.breakEvenTriggerPips > 0 && peakPips >= risk.breakEvenTriggerPips) {
    const offset = Math.max(0, Number(risk.breakEvenOffsetPips) || 0);
    const beSl = isBuy ? entry + offset * pip : entry - offset * pip;
    tryRaiseSl(beSl, `BE +${offset}p (pico +${peakPips.toFixed(1)}p)`);
  }

  // 2. Trailing / Candado escalonado (nunca retrocede el SL)
  if (
    risk?.trailingTriggerPips &&
    risk.trailingTriggerPips > 0 &&
    risk?.trailingStepPips &&
    risk.trailingStepPips > 0 &&
    peakPips >= risk.trailingTriggerPips
  ) {
    const step = risk.trailingStepPips;
    const stepsAbove = Math.floor((peakPips - risk.trailingTriggerPips) / step);
    const lockedPips = Math.max(0, risk.trailingTriggerPips - step + stepsAbove * step);
    const trailSl = isBuy ? entry + lockedPips * pip : entry - lockedPips * pip;
    tryRaiseSl(trailSl, `Trailing +${lockedPips.toFixed(1)}p (pico +${peakPips.toFixed(1)}p)`);
  }

  // 3. Verificar ejecución de SL (inicial, Break Even o Trailing)
  if (trailingSl !== undefined) {
    const hitSl = isBuy ? currentPrice <= trailingSl : currentPrice >= trailingSl;
    if (hitSl) {
      const isProtected = isBuy ? trailingSl >= entry : trailingSl <= entry;
      return {
        shouldClose: true,
        reason: isProtected ? 'trailing_lock' : 'stop_loss',
        nextPeakPrice,
        nextTrailingSlPrice: trailingSl,
        updatedStopNote,
      };
    }
  }

  // 4. Verificar ejecución de Take Profit
  if (state.tpPrice !== undefined) {
    const hitTp = isBuy ? currentPrice >= state.tpPrice : currentPrice <= state.tpPrice;
    if (hitTp) {
      return {
        shouldClose: true,
        reason: 'take_profit',
        nextPeakPrice,
        nextTrailingSlPrice: trailingSl,
        updatedStopNote,
      };
    }
  }

  return {
    shouldClose: false,
    nextPeakPrice,
    nextTrailingSlPrice: trailingSl,
    updatedStopNote,
  };
}
