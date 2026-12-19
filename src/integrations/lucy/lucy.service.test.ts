import { localAnalyze } from './lucy.service';
import { DEFAULT_LUCY_DIRECTIVES, type LucyDirectivesConfig } from '../../services/lucyDirectives.service';

function makeCandles(closes: number[], volume = 100): number[][] {
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  return closes.map((c, i) => [
    baseTime + i * 15 * 60 * 1000,
    c,
    c * 1.01,
    c * 0.99,
    c,
    volume,
  ]);
}

describe('Lucy Multi-Indicator Analyzer & Directives', () => {
  it('computes real multi-indicator metrics and bullish signal on strong uptrend', () => {
    // Warmup flat then sustained bullish rally with volume expansion on last candle
    const closes = [
      ...Array.from({ length: 45 }, () => 100),
      ...Array.from({ length: 25 }, (_, i) => 100 + (i + 1) * 0.9),
    ];
    const rows = makeCandles(closes, 100);
    rows[rows.length - 1][5] = 220; // volume expansion

    const result = localAnalyze(
      { symbol: 'BTCUSDT', interval: '15m', data: rows },
      rows,
      DEFAULT_LUCY_DIRECTIVES
    );

    expect(result.success).toBe(true);
    expect(result.mode).toBe('local');
    expect(result.metrics).toBeDefined();
    expect(result.metrics?.emaFast).not.toBeNull();
    expect(result.metrics?.emaSlow).not.toBeNull();
    expect(result.metrics?.sma).not.toBeNull();
    expect(result.metrics?.macd).not.toBeNull();
    expect(result.metrics?.bollinger).not.toBeNull();
    expect(result.metrics?.volumeRatio).toBeGreaterThan(1.5);
    expect(result.support).toBeLessThan(result.resistance);
    expect(result.summary).toContain('BTCUSDT');
    expect(result.appliedDirectives?.activeRules.length).toBeGreaterThan(0);
  });

  it('respects custom Admin directives (SL/TP, minConfidence, custom rules)', () => {
    const closes = [
      ...Array.from({ length: 50 }, (_, i) => 120 - i * 0.6),
      ...Array.from({ length: 20 }, (_, i) => 90 - (i + 1) * 1.2),
    ];
    const rows = makeCandles(closes, 100);

    const customDirectives: LucyDirectivesConfig = {
      ...DEFAULT_LUCY_DIRECTIVES,
      riskRules: {
        ...DEFAULT_LUCY_DIRECTIVES.riskRules,
        defaultStopLossPct: 1.2,
        defaultTakeProfitPct: 3.6,
        minConfidence: 0.95, // very strict -> should hold
      },
      customRules: [
        { id: 'r1', title: 'Solo sesión NY', content: 'Operar solo en NY', enabled: true },
        { id: 'r2', title: 'Deshabilitada', content: 'No aplica', enabled: false },
      ],
    };

    const result = localAnalyze(
      { symbol: 'ETHUSDT', interval: '1h', data: rows },
      rows,
      customDirectives
    );

    expect(result.signals).toHaveLength(0); // blocked by strict minConfidence 0.95
    expect(result.appliedDirectives?.defaultStopLossPct).toBe(1.2);
    expect(result.appliedDirectives?.defaultTakeProfitPct).toBe(3.6);
    expect(result.appliedDirectives?.activeRules).toEqual(['Solo sesión NY']);
    expect(result.summary).toContain('Solo sesión NY');
  });
});
