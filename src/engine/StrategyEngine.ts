import { WsKline } from '../services/binanceWs';
import { workerLogger } from '../utils/logger';
import { evaluateJcAcademyStrategy } from './jcAcademy/jcAcademy.strategies';
import { getZonedClock, type JcPresetId, type JcStrategyParams } from './jcAcademy/jcAcademy.types';
import {
  computePriceAction,
  type HtfInterval,
  type PriceActionConfig,
  type PriceActionSnapshot,
} from './priceAction';
import type { StrategyRiskConfig } from './riskManagement';

export type { StrategyRiskConfig };

// ── Indicadores (replicados del frontend para correr en server) ──

export function calcEMA(closes: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const result: number[] = [];
  let ema = 0;
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) { result.push(0); continue; }
    if (i === period - 1) {
      ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
    } else {
      ema = closes[i] * k + ema * (1 - k);
    }
    result.push(ema);
  }
  return result;
}

export function calcSMA(closes: number[], period: number): number[] {
  return closes.map((_, i) => {
    if (i < period - 1) return 0;
    return closes.slice(i - period + 1, i + 1).reduce((a, b) => a + b, 0) / period;
  });
}

export function calcRSI(closes: number[], period: number): number[] {
  const result: number[] = [0];
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    if (i < period) { avgGain += gain; avgLoss += loss; result.push(0); continue; }
    if (i === period) {
      avgGain = (avgGain + gain) / period;
      avgLoss = (avgLoss + loss) / period;
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    result.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
  }
  return result;
}

export function calcMACD(closes: number[], fast: number, slow: number, signal: number) {
  const emaFast = calcEMA(closes, fast);
  const emaSlow = calcEMA(closes, slow);
  const startIdx = Math.max(fast, slow) - 1;
  const macdLine = emaFast.map((f, i) => (i >= startIdx ? f - emaSlow[i] : 0));
  const validMacd = macdLine.slice(startIdx);
  const signalEma = calcEMA(validMacd, signal);
  const signalLine = macdLine.map((_, i) => (i >= startIdx ? signalEma[i - startIdx] ?? 0 : 0));
  const histogram = macdLine.map((m, i) => (i >= startIdx + signal - 1 ? m - signalLine[i] : 0));
  return { macd: macdLine, signal: signalLine, histogram };
}

// ── Tipos del motor ──

export interface IndicatorValues {
  rsi?: { period: number; overbought: number; oversold: number };
  ema?: { fast: number; slow: number };
  sma?: { period: number };
  macd?: { fast: number; slow: number; signal: number };
  bollinger?: { period: number; stdDev: number };
  structure?: { period: number };
  atr?: { period: number };
  volume?: { period: number };
  htf?: { interval: HtfInterval };
}

export interface Condition {
  indicator: string;
  operator: '>' | '<' | '>=' | '<=' | 'cross_above' | 'cross_below' | 'between';
  value: number | string;
  value2?: number;
  compareWith?: string;
}

export interface TimeWindow {
  /** Hora de inicio en formato HH:MM (ej. "08:30") */
  start: string;
  /** Hora de fin en formato HH:MM (ej. "16:00") */
  end: string;
}

export interface TimeFilter {
  /** Compatibilidad legacy: ventanas por hora entera */
  activeHours?: { start: number; end: number }[];
  /** Ventanas precisas con horas y minutos (HH:MM) en la zona horaria elegida */
  windows?: TimeWindow[];
  activeDays?: number[];
  /** Zona horaria IANA (ej. "America/Guayaquil", "America/New_York", "Europe/London", "UTC") */
  timezone?: string;
  /** Cierre automático diario de posiciones abiertas a esta hora HH:MM en la zona horaria elegida */
  autoCloseAt?: string | null;
  /** Cronómetro máximo por operación en minutos (cierra automáticamente al cumplirse) */
  maxTradeDurationMin?: number | null;
}

export interface SubStrategyRef {
  strategyId: number;
  name?: string;
  role?: 'entry' | 'confirm' | 'exit';
}

export type TradeDirection = 'both' | 'long' | 'short';

export interface StrategyConfig {
  type: 'indicator_combination' | 'spread_zscore' | 'lucy' | 'jc_academy' | 'thought_tree';
  broker: string;
  brokerAccountId?: number;
  symbol: string;
  pairSymbol?: string;
  interval: string;
  quantity: number;
  /** Dirección permitida para operar: ambas, solo compras (long) o solo ventas (short) */
  direction?: TradeDirection;
  indicators: IndicatorValues;
  /** Condiciones de entrada (BUY cuando hay shortEntryConditions, o entrada general) */
  entryConditions: Condition[];
  /** Condiciones separadas de entrada para VENTA (SELL) */
  shortEntryConditions?: Condition[];
  exitConditions: Condition[];
  logic: 'AND' | 'OR';
  timeFilter?: TimeFilter;
  stop_loss_pct?: number;
  take_profit_pct?: number;
  /** Gestión profesional de riesgo (Pips / R:R / %, Break Even, Trailing, límites diarios) */
  riskConfig?: StrategyRiskConfig;
  max_open_trades?: number;
  lookback?: number;
  zscore_entry?: number;
  zscore_exit?: number;
  /** Ejecutar órdenes automáticas cuando Lucy aprueba (type=lucy) */
  autoExecute?: boolean;
  /** Confianza mínima de Lucy para auto-ejecutar (0-1) */
  minConfidence?: number;
  /** Preset algorítmico privado (type=jc_academy) */
  jcPreset?: JcPresetId;
  /** Parámetros configurables del preset */
  jcParams?: JcStrategyParams;
  /** Sub-estrategias del mismo usuario integradas en un árbol de pensamiento */
  subStrategies?: SubStrategyRef[];
}

export interface MarketContext {
  symbol: string;
  interval: string;
  klines: WsKline[];
  closes: number[];
  highs: number[];
  lows: number[];
  volumes: number[];
  currentPrice: number;
  timestamp: number;
}

export interface EvaluatedIndicators {
  rsi?: number;
  emaFast?: number;
  emaSlow?: number;
  sma?: number;
  macd?: { macd: number; signal: number; histogram: number };
  bollinger?: { upper: number; middle: number; lower: number };
  priceAction?: PriceActionSnapshot;
}

export interface StrategySignal {
  strategyId: number;
  action: 'enter_long' | 'enter_short' | 'exit' | 'hold';
  confidence: number;
  reason: string;
  indicators: EvaluatedIndicators;
  timestamp: number;
  price: number;
}

// ── Motor de estrategias ──

export class StrategyEngine {

  computeIndicators(closes: number[], config: IndicatorValues): EvaluatedIndicators {
    const result: EvaluatedIndicators = {};

    if (config.rsi && closes.length >= config.rsi.period + 1) {
      const rsi = calcRSI(closes, config.rsi.period);
      result.rsi = Math.round(rsi[rsi.length - 1] * 100) / 100;
    }

    if (config.ema && closes.length >= Math.max(config.ema.fast, config.ema.slow) + 1) {
      const emaFast = calcEMA(closes, config.ema.fast);
      const emaSlow = calcEMA(closes, config.ema.slow);
      result.emaFast = emaFast[emaFast.length - 1];
      result.emaSlow = emaSlow[emaSlow.length - 1];
    }

    if (config.sma && closes.length >= config.sma.period) {
      const sma = calcSMA(closes, config.sma.period);
      result.sma = sma[sma.length - 1];
    }

    if (config.macd && closes.length >= Math.max(config.macd.fast, config.macd.slow) + config.macd.signal) {
      const { macd, signal, histogram } = calcMACD(closes, config.macd.fast, config.macd.slow, config.macd.signal);
      result.macd = {
        macd: macd[macd.length - 1],
        signal: signal[signal.length - 1],
        histogram: histogram[histogram.length - 1],
      };
    }

    if (config.bollinger && closes.length >= config.bollinger.period) {
      const window = closes.slice(-config.bollinger.period);
      const mean = window.reduce((a, b) => a + b, 0) / window.length;
      const std = Math.sqrt(window.reduce((s, v) => s + (v - mean) ** 2, 0) / window.length);
      result.bollinger = {
        upper: mean + config.bollinger.stdDev * std,
        middle: mean,
        lower: mean - config.bollinger.stdDev * std,
      };
    }

    return result;
  }

  evaluate(
    strategyId: number,
    ctx: MarketContext,
    config: StrategyConfig,
    indicators: EvaluatedIndicators,
    runtimeContext?: { lastExitTimeMs?: number | null }
  ): StrategySignal {
    if (config.timeFilter && !this.isWithinTimeFilter(config.timeFilter, ctx.timestamp)) {
      return {
        strategyId,
        action: 'hold',
        confidence: 0,
        reason: 'Fuera del horario de la estrategia',
        indicators,
        timestamp: ctx.timestamp,
        price: ctx.currentPrice,
      };
    }
    if (config.type === 'lucy') {
      return {
        strategyId,
        action: 'hold',
        confidence: 0,
        reason: 'Lucy pendiente: SDK/API aún no conectada',
        indicators,
        timestamp: Date.now(),
        price: ctx.currentPrice,
      };
    }
    if (config.type === 'spread_zscore') {
      return this.evaluateSpread(strategyId, ctx, config, indicators);
    }
    if (config.type === 'jc_academy') {
      const rawJcSignal = evaluateJcAcademyStrategy(strategyId, ctx, config, runtimeContext);
      const jcSignal = this.applyDirectionFilter(rawJcSignal, config.direction);
      // Si el usuario añadió nodos condicionales (RSI/EMA/MACD/BB) al árbol JC, combinarlos según logic
      const hasExtraEntry =
        (Array.isArray(config.entryConditions) && config.entryConditions.length > 0) ||
        (Array.isArray(config.shortEntryConditions) && config.shortEntryConditions.length > 0);
      const hasExtraExit = Array.isArray(config.exitConditions) && config.exitConditions.length > 0;
      if (!hasExtraEntry && !hasExtraExit) {
        return jcSignal;
      }
      const indSignal = this.evaluateIndicatorCombination(strategyId, ctx, config, indicators);
      if (hasExtraExit && indSignal.action === 'exit') {
        return indSignal;
      }
      if (hasExtraEntry) {
        if (config.logic === 'OR') {
          if (jcSignal.action === 'enter_long' || jcSignal.action === 'enter_short') return jcSignal;
          return indSignal;
        }
        // AND: exige que el motor JC dispare Y se cumplan los filtros de indicadores
        if (jcSignal.action === 'enter_long' || jcSignal.action === 'enter_short') {
          const indMatched = indSignal.action === 'enter_long' || indSignal.action === 'enter_short';
          if (indMatched) {
            return {
              ...jcSignal,
              confidence: Math.min(1, (jcSignal.confidence + indSignal.confidence) / 2 + 0.1),
              reason: `${jcSignal.reason} + ${indSignal.reason}`,
              indicators,
            };
          }
          return {
            ...jcSignal,
            action: 'hold',
            confidence: 0,
            reason: `${jcSignal.reason} (esperando filtro de indicadores)`,
            indicators,
          };
        }
      }
      return jcSignal;
    }
    return this.evaluateIndicatorCombination(strategyId, ctx, config, indicators);
  }

  private applyDirectionFilter<T extends StrategySignal>(
    signal: T,
    direction?: TradeDirection
  ): T {
    if (!direction || direction === 'both') return signal;
    if (direction === 'long' && signal.action === 'enter_short') {
      return {
        ...signal,
        action: 'hold',
        confidence: 0,
        reason: `${signal.reason} (bloqueado: estrategia configurada solo BUY)`,
      };
    }
    if (direction === 'short' && signal.action === 'enter_long') {
      return {
        ...signal,
        action: 'hold',
        confidence: 0,
        reason: `${signal.reason} (bloqueado: estrategia configurada solo SELL)`,
      };
    }
    return signal;
  }

  private extractPriceActionConfig(indicators?: IndicatorValues): PriceActionConfig {
    return {
      structurePeriod: indicators?.structure?.period ?? 20,
      atrPeriod: indicators?.atr?.period ?? 14,
      volumePeriod: indicators?.volume?.period ?? 20,
      htfInterval: indicators?.htf?.interval ?? '1h',
    };
  }

  private evaluateIndicatorCombination(
    strategyId: number, ctx: MarketContext, config: StrategyConfig, indicators: EvaluatedIndicators
  ): StrategySignal {
    const paCfg = this.extractPriceActionConfig(config.indicators);
    const enrichedIndicators: EvaluatedIndicators = indicators.priceAction
      ? indicators
      : { ...indicators, priceAction: computePriceAction(ctx.klines, paCfg) };
    const prevIndicators: EvaluatedIndicators = {
      ...this.computeIndicators(ctx.closes.slice(0, -1), config.indicators || {}),
      priceAction:
        ctx.klines.length > 1
          ? computePriceAction(ctx.klines.slice(0, -1), paCfg)
          : undefined,
    };
    const prevPrice = ctx.closes.length > 1 ? ctx.closes[ctx.closes.length - 2] : null;
    const direction: TradeDirection = config.direction || 'both';
    const shortConditions = Array.isArray(config.shortEntryConditions) ? config.shortEntryConditions : [];
    const hasSeparateShort = shortConditions.length > 0;

    const exitHit = this.evaluateConditions(config.exitConditions, enrichedIndicators, ctx, config.logic, prevIndicators, prevPrice);

    let action: StrategySignal['action'] = 'hold';
    let confidence = 0;
    let reason = '';

    if (exitHit.met) {
      action = 'exit';
      confidence = exitHit.score;
      reason = `Exit: ${exitHit.reasons.join(', ')}`;
    } else if (hasSeparateShort) {
      const longHit =
        direction !== 'short'
          ? this.evaluateConditions(config.entryConditions, enrichedIndicators, ctx, config.logic, prevIndicators, prevPrice)
          : { met: false, score: 0, reasons: [] };
      const shortHit =
        direction !== 'long'
          ? this.evaluateConditions(shortConditions, enrichedIndicators, ctx, config.logic, prevIndicators, prevPrice)
          : { met: false, score: 0, reasons: [] };

      if (longHit.met && (!shortHit.met || longHit.score > shortHit.score)) {
        action = 'enter_long';
        confidence = longHit.score;
        reason = `BUY: ${longHit.reasons.join(', ')}`;
      } else if (shortHit.met && (!longHit.met || shortHit.score > longHit.score)) {
        action = 'enter_short';
        confidence = shortHit.score;
        reason = `SELL: ${shortHit.reasons.join(', ')}`;
      }
    } else {
      const entryHit = this.evaluateConditions(config.entryConditions, enrichedIndicators, ctx, config.logic, prevIndicators, prevPrice);
      if (entryHit.met) {
        if (direction === 'long') {
          action = 'enter_long';
        } else if (direction === 'short') {
          action = 'enter_short';
        } else {
          const hasBearish = config.entryConditions.some(
            (c) => c.indicator === 'rsi' && (c.operator === '>' || c.operator === '>=')
          );
          action = hasBearish ? 'enter_short' : 'enter_long';
        }
        confidence = entryHit.score;
        reason = `${action === 'enter_short' ? 'SELL' : 'BUY'}: ${entryHit.reasons.join(', ')}`;
      }
    }

    return { strategyId, action, confidence, reason, indicators: enrichedIndicators, timestamp: ctx.timestamp, price: ctx.currentPrice };
  }

  private evaluateSpread(
    strategyId: number, ctx: MarketContext, config: StrategyConfig, indicators: EvaluatedIndicators
  ): StrategySignal {
    const prevIndicators = this.computeIndicators(ctx.closes.slice(0, -1), config.indicators || {});
    const prevPrice = ctx.closes.length > 1 ? ctx.closes[ctx.closes.length - 2] : null;
    const entry = this.evaluateConditions(config.entryConditions, indicators, ctx, config.logic, prevIndicators, prevPrice);
    const exit = this.evaluateConditions(config.exitConditions, indicators, ctx, config.logic, prevIndicators, prevPrice);

    let action: StrategySignal['action'] = 'hold';
    let reason = '';

    if (exit.met) { action = 'exit'; reason = `Exit: ${exit.reasons.join(', ')}`; }
    else if (entry.met) { action = 'enter_long'; reason = `Entry: ${entry.reasons.join(', ')}`; }

    return { strategyId, action, confidence: entry.score, reason, indicators, timestamp: ctx.timestamp, price: ctx.currentPrice };
  }

  private evaluateConditions(
    conditions: Condition[],
    indicators: EvaluatedIndicators,
    ctx: MarketContext,
    logic: 'AND' | 'OR' = 'AND',
    prevIndicators?: EvaluatedIndicators,
    prevPrice?: number | null,
  ): { met: boolean; score: number; reasons: string[] } {
    if (!conditions || conditions.length === 0) return { met: false, score: 0, reasons: [] };

    const results = conditions.map((c) => this.evaluateCondition(c, indicators, ctx, prevIndicators, prevPrice));
    const met = logic === 'OR' ? results.some((r) => r.met) : results.every((r) => r.met);
    const score = results.filter((r) => r.met).length / results.length;
    const reasons = results.filter((r) => r.met).map((r) => r.reason);

    return { met, score, reasons };
  }

  private evaluateCondition(
    condition: Condition,
    indicators: EvaluatedIndicators,
    ctx: MarketContext,
    prevIndicators?: EvaluatedIndicators,
    prevPrice?: number | null,
  ): { met: boolean; reason: string } {
    const val = this.getIndicatorValue(condition.indicator, indicators, ctx);
    if (val === null) return { met: false, reason: `${condition.indicator}: sin datos` };

    const target = typeof condition.value === 'string'
      ? this.getIndicatorValue(condition.value, indicators, ctx)
      : condition.value;
    if (target === null) return { met: false, reason: `${condition.value}: sin datos` };

    let met = false;
    switch (condition.operator) {
      case '>': met = val > target; break;
      case '<': met = val < target; break;
      case '>=': met = val >= target; break;
      case '<=': met = val <= target; break;
      case 'between': met = val >= target && val <= (condition.value2 ?? Infinity); break;
      case 'cross_above': {
        const prev = this.getPrevIndicatorValue(condition.indicator, prevIndicators, prevPrice);
        const prevTarget = typeof condition.value === 'string'
          ? this.getPrevIndicatorValue(condition.value, prevIndicators, prevPrice)
          : condition.value;
        met = prev !== null && prevTarget !== null && prev <= prevTarget && val > target;
        break;
      }
      case 'cross_below': {
        const prev = this.getPrevIndicatorValue(condition.indicator, prevIndicators, prevPrice);
        const prevTarget = typeof condition.value === 'string'
          ? this.getPrevIndicatorValue(condition.value, prevIndicators, prevPrice)
          : condition.value;
        met = prev !== null && prevTarget !== null && prev >= prevTarget && val < target;
        break;
      }
    }

    return {
      met,
      reason: `${condition.indicator}=${val.toFixed(2)} ${condition.operator} ${target}`,
    };
  }

  private resolveIndicatorValue(name: string, indicators: EvaluatedIndicators, price: number | null): number | null {
    const pa = indicators.priceAction;
    switch (name) {
      case 'rsi': return indicators.rsi ?? null;
      case 'emaFast': return indicators.emaFast ?? null;
      case 'emaSlow': return indicators.emaSlow ?? null;
      case 'sma': return indicators.sma ?? null;
      case 'macd': return indicators.macd?.macd ?? null;
      case 'macd_signal': return indicators.macd?.signal ?? null;
      case 'macd_histogram': return indicators.macd?.histogram ?? null;
      case 'bollinger_upper': return indicators.bollinger?.upper ?? null;
      case 'bollinger_lower': return indicators.bollinger?.lower ?? null;
      case 'bollinger_middle': return indicators.bollinger?.middle ?? null;
      case 'price': return price;
      // Acción de Precio, Velas, Estructura, Volatilidad y Multi-Temporalidad (Fase 2)
      case 'candle_dir': return pa?.candle_dir ?? null;
      case 'body_pct': return pa?.body_pct ?? null;
      case 'upper_wick_pct': return pa?.upper_wick_pct ?? null;
      case 'lower_wick_pct': return pa?.lower_wick_pct ?? null;
      case 'upper_wick_pts': return pa?.upper_wick_pts ?? null;
      case 'lower_wick_pts': return pa?.lower_wick_pts ?? null;
      case 'candle_range_ratio': return pa?.candle_range_ratio ?? null;
      case 'engulfing': return pa?.engulfing ?? null;
      case 'highest_high': return pa?.highest_high ?? null;
      case 'lowest_low': return pa?.lowest_low ?? null;
      case 'sweep': return pa?.sweep ?? null;
      case 'atr': return pa?.atr ?? null;
      case 'volume_ratio': return pa?.volume_ratio ?? null;
      case 'htf_bias': return pa?.htf_bias ?? null;
      default: return null;
    }
  }

  private getIndicatorValue(name: string, indicators: EvaluatedIndicators, ctx: MarketContext): number | null {
    return this.resolveIndicatorValue(name, indicators, ctx.currentPrice);
  }

  private getPrevIndicatorValue(
    name: string,
    prevIndicators?: EvaluatedIndicators,
    prevPrice?: number | null,
  ): number | null {
    if (name === 'price') return prevPrice ?? null;
    if (!prevIndicators) return null;
    return this.resolveIndicatorValue(name, prevIndicators, prevPrice ?? null);
  }

  private parseHmToMinutes(hm?: string | null): number | null {
    if (!hm || typeof hm !== 'string') return null;
    const match = hm.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const h = Number(match[1]);
    const m = Number(match[2]);
    if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 24 || m < 0 || m > 59) return null;
    if (h === 24 && m > 0) return null;
    return h * 60 + m;
  }

  private getClockForFilter(filter: TimeFilter, timestamp?: number) {
    const ts = timestamp || Date.now();
    const tz = filter.timezone && filter.timezone.trim() ? filter.timezone.trim() : 'UTC';
    try {
      return getZonedClock(ts, tz);
    } catch {
      return getZonedClock(ts, 'UTC');
    }
  }

  isWithinTimeFilter(filter: TimeFilter, timestamp?: number): boolean {
    const clock = this.getClockForFilter(filter, timestamp);
    if (filter.activeDays?.length && !filter.activeDays.includes(clock.weekday)) {
      return false;
    }

    if (Array.isArray(filter.windows) && filter.windows.length > 0) {
      const validWindows = filter.windows
        .map((w) => ({
          start: this.parseHmToMinutes(w.start),
          end: this.parseHmToMinutes(w.end),
        }))
        .filter((w): w is { start: number; end: number } => w.start !== null && w.end !== null);

      if (validWindows.length > 0) {
        const cur = clock.minutesOfDay;
        const inWindow = validWindows.some((w) => {
          if (w.start === w.end) return true; // 24h
          return w.start < w.end
            ? cur >= w.start && cur < w.end
            : cur >= w.start || cur < w.end;
        });
        if (!inWindow) return false;
      }
      return true;
    }

    if (filter.activeHours?.length) {
      const hour = clock.hour;
      const inWindow = filter.activeHours.some((h) =>
        h.start <= h.end ? hour >= h.start && hour < h.end : hour >= h.start || hour < h.end
      );
      if (!inWindow) return false;
    }
    return true;
  }

  /**
   * Cronómetro de cierre automático:
   * 1) Si maxTradeDurationMin > 0 y la operación lleva abierta ese tiempo o más -> cierra.
   * 2) Si autoCloseAt (HH:MM) está configurado y la hora local en timezone llegó a ese minuto -> cierra.
   */
  shouldAutoCloseByTime(
    filter: TimeFilter | null | undefined,
    timestamp: number,
    entryTimeMs?: number
  ): { shouldClose: boolean; reason?: string } {
    if (!filter) return { shouldClose: false };

    if (
      filter.maxTradeDurationMin &&
      filter.maxTradeDurationMin > 0 &&
      entryTimeMs &&
      entryTimeMs > 0
    ) {
      const elapsedMin = (timestamp - entryTimeMs) / 60_000;
      if (elapsedMin >= filter.maxTradeDurationMin) {
        return {
          shouldClose: true,
          reason: `cronometro_max_${Math.round(filter.maxTradeDurationMin)}m`,
        };
      }
    }

    const closeMin = this.parseHmToMinutes(filter.autoCloseAt);
    if (closeMin !== null) {
      const clock = this.getClockForFilter(filter, timestamp);
      // Cierra cuando llegamos o superamos la hora programada (en ventana de 60 min para no re-disparar al abrir otro día)
      const diff = clock.minutesOfDay - closeMin;
      if (diff >= 0 && diff < 60) {
        // Evitar cerrar inmediatamente si la operación se abrió exactamente después de la hora de cierre
        if (!entryTimeMs || entryTimeMs < timestamp - 30_000) {
          return {
            shouldClose: true,
            reason: `cierre_horario_${filter.autoCloseAt}`,
          };
        }
      }
    }

    return { shouldClose: false };
  }
}

export const strategyEngine = new StrategyEngine();
