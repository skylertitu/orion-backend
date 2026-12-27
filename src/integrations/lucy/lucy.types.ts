import type { LucyDirectivesConfig } from '../../services/lucyDirectives.service';

export interface LucyConfig {
  apiUrl: string;
  apiKey: string;
  timeout?: number;
}

export interface LucyChartRequest {
  symbol: string;
  interval: string;
  data: number[][];
  indicators?: Record<string, unknown>;
  script?: string;
  prompt?: string;
  directives?: LucyDirectivesConfig;
}

export interface LucySignal {
  symbol: string;
  action: 'buy' | 'sell' | 'hold' | 'exit' | 'close';
  confidence: number;
  timestamp: string;
  indicators: Record<string, any>;
}

export interface LucyTechnicalMetrics {
  price: number;
  changePct: number;
  rsi: number | null;
  emaFast: number | null;
  emaSlow: number | null;
  sma: number | null;
  macd: { macd: number; signal: number; histogram: number } | null;
  bollinger: { upper: number; middle: number; lower: number } | null;
  volumeRatio: number | null;
  suggestedStopLoss: number | null;
  suggestedTakeProfit: number | null;
}

export interface LucyAnalysisResult {
  success: boolean;
  mode?: 'local' | 'remote';
  symbol?: string;
  interval?: string;
  signals: LucySignal[];
  patterns: string[];
  support: number;
  resistance: number;
  trend: 'bullish' | 'bearish' | 'neutral';
  summary?: string;
  metrics?: LucyTechnicalMetrics;
  appliedDirectives?: {
    activeRules: string[];
    defaultStopLossPct: number;
    defaultTakeProfitPct: number;
    minConfidence: number;
  };
}
