import {
  LucyConfig,
  LucyChartRequest,
  LucyAnalysisResult,
  LucySignal,
  LucyTechnicalMetrics,
} from './lucy.types';
import { LUCY_INTEGRATION } from './lucy.pending';
import { strategyEngine } from '../../engine/StrategyEngine';
import { binancePublicGet } from '../../services/binancePublic';
import { normalizeSymbol } from '../../config/binance';
import {
  getLucyDirectives,
  type LucyDirectivesConfig,
} from '../../services/lucyDirectives.service';
import { logger } from '../../utils/logger';

const DEFAULT_CONFIG: LucyConfig = {
  apiUrl: process.env.LUCY_API_URL || 'http://localhost:5000',
  apiKey: process.env.LUCY_API_KEY || '',
  timeout: 30000,
};

function fmtPrice(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (Math.abs(v) >= 1000) return v.toFixed(2);
  if (Math.abs(v) >= 1) return v.toFixed(4);
  if (Math.abs(v) >= 0.01) return v.toFixed(5);
  return v.toFixed(8);
}

async function ensureCloses(data: LucyChartRequest): Promise<number[][]> {
  if (Array.isArray(data.data) && data.data.length >= 60) return data.data;
  try {
    const symbol = normalizeSymbol(data.symbol || 'BTCUSDT');
    const interval = data.interval || '15m';
    const raw = await binancePublicGet<string[][]>(
      `/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=150`
    );
    return raw.map((k) => [
      Number(k[0]),
      Number(k[1]),
      Number(k[2]),
      Number(k[3]),
      Number(k[4]),
      Number(k[5]),
    ]);
  } catch (err: any) {
    logger.warn(`[lucy] No se pudieron cargar velas locales: ${err?.message || err}`);
    return data.data || [];
  }
}

export function localAnalyze(
  data: LucyChartRequest,
  rows: number[][],
  directives: LucyDirectivesConfig
): LucyAnalysisResult {
  const validRows = rows.filter((r) => Number.isFinite(Number(r[4] ?? r[1])) && Number(r[4] ?? r[1]) > 0);
  const closes = validRows.map((row) => Number(row[4] ?? row[1] ?? 0));
  const highs = validRows.map((row) => Number(row[2] ?? row[4] ?? 0));
  const lows = validRows.map((row) => Number(row[3] ?? row[4] ?? 0));
  const volumes = validRows.map((row) => Number(row[5] ?? 0));

  const price = closes[closes.length - 1] || 0;
  const lookbackStart = closes.length >= 20 ? closes[closes.length - 20] : closes[0] || price;
  const changePct = lookbackStart > 0 ? ((price - lookbackStart) / lookbackStart) * 100 : 0;

  const m = directives.metrics;
  const evaluated = strategyEngine.computeIndicators(closes, {
    rsi: { period: m.rsiPeriod, oversold: m.rsiOversold, overbought: m.rsiOverbought },
    ema: { fast: m.emaFast, slow: m.emaSlow },
    sma: { period: m.smaPeriod },
    macd: { fast: m.macdFast, slow: m.macdSlow, signal: m.macdSignal },
    bollinger: { period: m.bbPeriod, stdDev: m.bbStdDev },
  });

  // Volumen relativo frente a la media de las últimas 20 velas
  let volumeRatio: number | null = null;
  if (volumes.length >= 5) {
    const volWindow = volumes.slice(-21, -1);
    const avgVol = volWindow.length
      ? volWindow.reduce((a, b) => a + b, 0) / volWindow.length
      : volumes[volumes.length - 1];
    if (avgVol > 0) {
      volumeRatio = Math.round((volumes[volumes.length - 1] / avgVol) * 100) / 100;
    }
  }

  // Soportes y resistencias sobre mínimos/máximos reales de las últimas 30 velas
  const srHighs = highs.slice(-30).filter((n) => n > 0);
  const srLows = lows.slice(-30).filter((n) => n > 0);
  const support = srLows.length ? Math.min(...srLows) : price;
  const resistance = srHighs.length ? Math.max(...srHighs) : price;

  // Puntuación compuesta multi-indicador (alcista > 0, bajista < 0)
  let score = 0;
  let factors = 0;
  const patterns: string[] = [];

  if (evaluated.rsi != null) {
    factors += 1;
    if (evaluated.rsi <= m.rsiOversold) {
      score += 1.4;
      patterns.push('rsi_oversold');
    } else if (evaluated.rsi >= m.rsiOverbought) {
      score -= 1.4;
      patterns.push('rsi_overbought');
    } else if (evaluated.rsi > 55) {
      score += 0.35;
    } else if (evaluated.rsi < 45) {
      score -= 0.35;
    }
  }

  if (evaluated.emaFast != null && evaluated.emaSlow != null) {
    factors += 1;
    if (evaluated.emaFast > evaluated.emaSlow) {
      score += 1.0;
      patterns.push('ema_bullish_alignment');
    } else if (evaluated.emaFast < evaluated.emaSlow) {
      score -= 1.0;
      patterns.push('ema_bearish_alignment');
    }
  }

  if (evaluated.sma != null && price > 0) {
    factors += 1;
    if (price > evaluated.sma) {
      score += 0.7;
      patterns.push('price_above_sma');
    } else if (price < evaluated.sma) {
      score -= 0.7;
      patterns.push('price_below_sma');
    }
  }

  if (evaluated.macd != null) {
    factors += 1;
    if (evaluated.macd.macd > evaluated.macd.signal && evaluated.macd.histogram > 0) {
      score += 0.9;
      patterns.push('macd_bullish_momentum');
    } else if (evaluated.macd.macd < evaluated.macd.signal && evaluated.macd.histogram < 0) {
      score -= 0.9;
      patterns.push('macd_bearish_momentum');
    }
  }

  if (evaluated.bollinger != null && price > 0) {
    factors += 1;
    if (price <= evaluated.bollinger.lower) {
      score += 1.0;
      patterns.push('bollinger_lower_touch');
    } else if (price >= evaluated.bollinger.upper) {
      score -= 1.0;
      patterns.push('bollinger_upper_touch');
    }
  }

  if (volumeRatio != null && volumeRatio >= 1.2) {
    patterns.push('volume_expansion');
    score *= 1.1;
  }

  const maxPossible = Math.max(1, factors * 1.1);
  const normalized = Math.max(-1, Math.min(1, score / maxPossible));
  const absStrength = Math.abs(normalized);

  let trend: LucyAnalysisResult['trend'] = 'neutral';
  if (normalized >= 0.25) trend = 'bullish';
  else if (normalized <= -0.25) trend = 'bearish';

  let action: LucySignal['action'] = 'hold';
  let confidence = Math.round(Math.min(0.92, Math.max(0.25, 0.35 + absStrength * 0.55)) * 100) / 100;

  if (normalized >= 0.4 && confidence >= directives.riskRules.minConfidence) {
    action = 'buy';
  } else if (normalized <= -0.4 && confidence >= directives.riskRules.minConfidence) {
    action = 'sell';
  }

  if (patterns.length === 0) patterns.push('market_neutral');

  const slPct = directives.riskRules.defaultStopLossPct;
  const tpPct = directives.riskRules.defaultTakeProfitPct;
  const suggestedStopLoss =
    price > 0
      ? action === 'sell'
        ? price * (1 + slPct / 100)
        : price * (1 - slPct / 100)
      : null;
  const suggestedTakeProfit =
    price > 0
      ? action === 'sell'
        ? price * (1 - tpPct / 100)
        : price * (1 + tpPct / 100)
      : null;

  const metrics: LucyTechnicalMetrics = {
    price,
    changePct: Math.round(changePct * 100) / 100,
    rsi: evaluated.rsi ?? null,
    emaFast: evaluated.emaFast ?? null,
    emaSlow: evaluated.emaSlow ?? null,
    sma: evaluated.sma ?? null,
    macd: evaluated.macd ?? null,
    bollinger: evaluated.bollinger ?? null,
    volumeRatio,
    suggestedStopLoss,
    suggestedTakeProfit,
  };

  const activeRules = directives.customRules.filter((r) => r.enabled).map((r) => r.title);
  const trendLabel = trend === 'bullish' ? 'alcista' : trend === 'bearish' ? 'bajista' : 'neutral';
  const actionLabel =
    action === 'buy'
      ? `COMPRA (confianza ${Math.round(confidence * 100)}%)`
      : action === 'sell'
        ? `VENTA (confianza ${Math.round(confidence * 100)}%)`
        : `ESPERAR — sin confluencia suficiente (mínimo ${Math.round(directives.riskRules.minConfidence * 100)}%)`;

  const lines: string[] = [
    `${data.symbol} (${data.interval || '15m'}) · Precio actual $${fmtPrice(price)} (${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}% últimas 20 velas).`,
    `Tendencia: ${trendLabel.toUpperCase()} · Veredicto: ${actionLabel}.`,
  ];

  const indParts: string[] = [];
  if (evaluated.rsi != null) indParts.push(`RSI(${m.rsiPeriod}): ${evaluated.rsi.toFixed(1)}`);
  if (evaluated.emaFast != null && evaluated.emaSlow != null) {
    indParts.push(
      `EMA ${m.emaFast}/${m.emaSlow}: ${evaluated.emaFast > evaluated.emaSlow ? 'cruce alcista' : 'cruce bajista'}`
    );
  }
  if (evaluated.macd != null) {
    indParts.push(`MACD Hist: ${evaluated.macd.histogram >= 0 ? '+' : ''}${evaluated.macd.histogram.toPrecision(4)}`);
  }
  if (volumeRatio != null) indParts.push(`Volumen: ${volumeRatio}x media`);
  if (indParts.length) lines.push(`Indicadores: ${indParts.join(' · ')}.`);

  lines.push(`Niveles clave (30 velas): Soporte $${fmtPrice(support)} · Resistencia $${fmtPrice(resistance)}.`);

  if (suggestedStopLoss != null && suggestedTakeProfit != null && action !== 'hold') {
    lines.push(
      `Gestión sugerida (directriz Orion SL ${slPct}% / TP ${tpPct}%): SL $${fmtPrice(suggestedStopLoss)} · TP $${fmtPrice(suggestedTakeProfit)}.`
    );
  }

  if (activeRules.length > 0) {
    lines.push(`Directrices aplicadas: ${activeRules.slice(0, 3).join(' · ')}.`);
  }

  const signal: LucySignal = {
    symbol: data.symbol,
    action,
    confidence,
    timestamp: new Date().toISOString(),
    indicators: {
      rsi: evaluated.rsi,
      emaFast: evaluated.emaFast,
      emaSlow: evaluated.emaSlow,
      sma: evaluated.sma,
      macd: evaluated.macd,
      bollinger: evaluated.bollinger,
      volumeRatio,
      mode: 'local',
      price,
    },
  };

  return {
    success: true,
    mode: 'local',
    symbol: data.symbol,
    interval: data.interval || '15m',
    signals: action === 'hold' ? [] : [signal],
    patterns,
    support,
    resistance,
    trend,
    summary: lines.join('\n'),
    metrics,
    appliedDirectives: {
      activeRules,
      defaultStopLossPct: slPct,
      defaultTakeProfitPct: tpPct,
      minConfidence: directives.riskRules.minConfidence,
    },
  };
}

class LucyService {
  private config: LucyConfig;

  constructor(config: Partial<LucyConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  private get headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.config.apiKey}`,
    };
  }

  async analyzeChart(data: LucyChartRequest): Promise<LucyAnalysisResult> {
    if (LUCY_INTEGRATION.pending) {
      throw new Error(LUCY_INTEGRATION.reason);
    }

    const directives = data.directives || (await getLucyDirectives());

    if (LUCY_INTEGRATION.mode === 'local') {
      const rows = await ensureCloses(data);
      return localAnalyze({ ...data, data: rows }, rows, directives);
    }

    try {
      const rows = await ensureCloses(data);
      const payload = { ...data, data: rows, directives };
      const res = await fetch(`${this.config.apiUrl}/analyze`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.timeout!),
      });

      if (!res.ok) {
        const err = `Lucy API error: ${res.status} ${res.statusText}`;
        logger.error(`[lucy] Envío /analyze fallido: ${err}`);
        throw new Error(err);
      }

      const remoteResult = (await res.json()) as LucyAnalysisResult;
      return { ...remoteResult, mode: 'remote' };
    } catch (err: any) {
      if (!String(err.message || '').startsWith('Lucy API error')) {
        logger.error(`[lucy] Envío /analyze fallido: ${err.message || err}`);
      }
      throw err;
    }
  }

  async getSignals(symbol: string): Promise<LucyAnalysisResult> {
    if (LUCY_INTEGRATION.pending) {
      throw new Error(LUCY_INTEGRATION.reason);
    }
    if (LUCY_INTEGRATION.mode === 'local') {
      return this.analyzeChart({ symbol, interval: '15m', data: [] });
    }

    try {
      const res = await fetch(`${this.config.apiUrl}/signals/${symbol}`, {
        headers: this.headers,
      });

      if (!res.ok) {
        const err = `Lucy API error: ${res.status} ${res.statusText}`;
        logger.error(`[lucy] Envío /signals/${symbol} fallido: ${err}`);
        throw new Error(err);
      }

      return res.json() as Promise<LucyAnalysisResult>;
    } catch (err: any) {
      if (!String(err.message || '').startsWith('Lucy API error')) {
        logger.error(`[lucy] Envío /signals/${symbol} fallido: ${err.message || err}`);
      }
      throw err;
    }
  }

  async healthCheck(): Promise<boolean> {
    if (LUCY_INTEGRATION.pending) return false;
    if (LUCY_INTEGRATION.mode === 'local') return true;

    try {
      const res = await fetch(`${this.config.apiUrl}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

export const lucyService = new LucyService();
export { DEFAULT_CONFIG };
