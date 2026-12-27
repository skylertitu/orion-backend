import IntegrationSecret from '../models/IntegrationSecret';
import { logger } from '../utils/logger';

export interface LucyCustomRule {
  id: string;
  title: string;
  content: string;
  enabled: boolean;
}

export interface LucyRiskRules {
  maxRiskPerTradePct: number;
  defaultStopLossPct: number;
  defaultTakeProfitPct: number;
  minConfidence: number;
  allowedTimeframes: string[];
}

export interface LucyIndicatorMetrics {
  rsiPeriod: number;
  rsiOversold: number;
  rsiOverbought: number;
  emaFast: number;
  emaSlow: number;
  smaPeriod: number;
  macdFast: number;
  macdSlow: number;
  macdSignal: number;
  bbPeriod: number;
  bbStdDev: number;
}

export interface LucyDirectivesConfig {
  systemPrompt: string;
  riskRules: LucyRiskRules;
  metrics: LucyIndicatorMetrics;
  customRules: LucyCustomRule[];
  updatedAt: string | null;
  updatedBy: number | null;
}

const DIRECTIVES_KEY = 'lucy_directives_v1';

export const DEFAULT_LUCY_DIRECTIVES: LucyDirectivesConfig = {
  systemPrompt:
    'Eres Lucy IA, el motor de análisis y asistencia de Orion. Responde con precisión técnica basada únicamente en velas e indicadores reales, priorizando preservación de capital, confluencia de tendencia y disciplina de Stop Loss y Take Profit.',
  riskRules: {
    maxRiskPerTradePct: 1.5,
    defaultStopLossPct: 2,
    defaultTakeProfitPct: 4,
    minConfidence: 0.6,
    allowedTimeframes: ['5m', '15m', '1h', '4h'],
  },
  metrics: {
    rsiPeriod: 14,
    rsiOversold: 30,
    rsiOverbought: 70,
    emaFast: 9,
    emaSlow: 21,
    smaPeriod: 50,
    macdFast: 12,
    macdSlow: 26,
    macdSignal: 9,
    bbPeriod: 20,
    bbStdDev: 2,
  },
  customRules: [
    {
      id: 'rule_trend_confluence',
      title: 'Confluencia de tendencia EMA/SMA',
      content: 'Priorizar entradas largas cuando EMA rápida > EMA lenta y precio sobre SMA.',
      enabled: true,
    },
    {
      id: 'rule_volume_confirm',
      title: 'Confirmación de volumen',
      content: 'Validar rupturas cuando el volumen actual supere 1.2x la media de las últimas 20 velas.',
      enabled: true,
    },
    {
      id: 'rule_rr_min',
      title: 'Relación Riesgo/Beneficio 1:2',
      content: 'Mantener un Take Profit al menos al doble de distancia del Stop Loss configurado.',
      enabled: true,
    },
  ],
  updatedAt: null,
  updatedBy: null,
};

let cache: LucyDirectivesConfig | null = null;

function clampNum(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeDirectives(raw: Partial<LucyDirectivesConfig> | null | undefined): LucyDirectivesConfig {
  const r = raw || {};
  const rr = (r.riskRules || {}) as Partial<LucyRiskRules>;
  const m = (r.metrics || {}) as Partial<LucyIndicatorMetrics>;

  const allowedTf = Array.isArray(rr.allowedTimeframes)
    ? rr.allowedTimeframes.filter((tf): tf is string => typeof tf === 'string' && tf.trim().length > 0).slice(0, 8)
    : DEFAULT_LUCY_DIRECTIVES.riskRules.allowedTimeframes;

  const customRules: LucyCustomRule[] = Array.isArray(r.customRules)
    ? r.customRules
        .filter((rule) => rule && typeof rule === 'object' && typeof rule.title === 'string' && rule.title.trim())
        .slice(0, 25)
        .map((rule, idx) => ({
          id: typeof rule.id === 'string' && rule.id.trim() ? rule.id.trim().slice(0, 40) : `rule_${idx + 1}`,
          title: rule.title.trim().slice(0, 120),
          content: typeof rule.content === 'string' ? rule.content.trim().slice(0, 500) : '',
          enabled: rule.enabled !== false,
        }))
    : DEFAULT_LUCY_DIRECTIVES.customRules.map((x) => ({ ...x }));

  return {
    systemPrompt:
      typeof r.systemPrompt === 'string' && r.systemPrompt.trim()
        ? r.systemPrompt.trim().slice(0, 2500)
        : DEFAULT_LUCY_DIRECTIVES.systemPrompt,
    riskRules: {
      maxRiskPerTradePct: clampNum(rr.maxRiskPerTradePct, DEFAULT_LUCY_DIRECTIVES.riskRules.maxRiskPerTradePct, 0.1, 25),
      defaultStopLossPct: clampNum(rr.defaultStopLossPct, DEFAULT_LUCY_DIRECTIVES.riskRules.defaultStopLossPct, 0.1, 50),
      defaultTakeProfitPct: clampNum(rr.defaultTakeProfitPct, DEFAULT_LUCY_DIRECTIVES.riskRules.defaultTakeProfitPct, 0.1, 200),
      minConfidence: clampNum(rr.minConfidence, DEFAULT_LUCY_DIRECTIVES.riskRules.minConfidence, 0.1, 0.99),
      allowedTimeframes: allowedTf.length > 0 ? allowedTf : DEFAULT_LUCY_DIRECTIVES.riskRules.allowedTimeframes,
    },
    metrics: {
      rsiPeriod: Math.round(clampNum(m.rsiPeriod, DEFAULT_LUCY_DIRECTIVES.metrics.rsiPeriod, 2, 100)),
      rsiOversold: clampNum(m.rsiOversold, DEFAULT_LUCY_DIRECTIVES.metrics.rsiOversold, 5, 49),
      rsiOverbought: clampNum(m.rsiOverbought, DEFAULT_LUCY_DIRECTIVES.metrics.rsiOverbought, 51, 95),
      emaFast: Math.round(clampNum(m.emaFast, DEFAULT_LUCY_DIRECTIVES.metrics.emaFast, 2, 100)),
      emaSlow: Math.round(clampNum(m.emaSlow, DEFAULT_LUCY_DIRECTIVES.metrics.emaSlow, 3, 250)),
      smaPeriod: Math.round(clampNum(m.smaPeriod, DEFAULT_LUCY_DIRECTIVES.metrics.smaPeriod, 5, 250)),
      macdFast: Math.round(clampNum(m.macdFast, DEFAULT_LUCY_DIRECTIVES.metrics.macdFast, 2, 60)),
      macdSlow: Math.round(clampNum(m.macdSlow, DEFAULT_LUCY_DIRECTIVES.metrics.macdSlow, 5, 120)),
      macdSignal: Math.round(clampNum(m.macdSignal, DEFAULT_LUCY_DIRECTIVES.metrics.macdSignal, 2, 50)),
      bbPeriod: Math.round(clampNum(m.bbPeriod, DEFAULT_LUCY_DIRECTIVES.metrics.bbPeriod, 5, 100)),
      bbStdDev: clampNum(m.bbStdDev, DEFAULT_LUCY_DIRECTIVES.metrics.bbStdDev, 0.5, 5),
    },
    customRules,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
    updatedBy: typeof r.updatedBy === 'number' ? r.updatedBy : null,
  };
}

export async function getLucyDirectives(forceReload = false): Promise<LucyDirectivesConfig> {
  if (cache && !forceReload) return cache;
  try {
    const row = await IntegrationSecret.findOne({ where: { id: DIRECTIVES_KEY } });
    if (row?.secretEnc) {
      const parsed = JSON.parse(row.secretEnc) as Partial<LucyDirectivesConfig>;
      cache = normalizeDirectives({
        ...parsed,
        updatedAt: parsed.updatedAt || row.updatedAt?.toISOString() || null,
        updatedBy: parsed.updatedBy ?? row.updatedBy ?? null,
      });
      return cache;
    }
  } catch (err: any) {
    logger.warn(`[lucy:directives] Usando directrices por defecto: ${err?.message}`);
  }
  cache = normalizeDirectives(DEFAULT_LUCY_DIRECTIVES);
  return cache;
}

export async function saveLucyDirectives(
  patch: Partial<LucyDirectivesConfig>,
  updatedBy: number | null
): Promise<LucyDirectivesConfig> {
  const current = await getLucyDirectives();
  const next = normalizeDirectives({
    ...current,
    ...patch,
    riskRules: { ...current.riskRules, ...(patch.riskRules || {}) },
    metrics: { ...current.metrics, ...(patch.metrics || {}) },
    customRules: patch.customRules !== undefined ? patch.customRules : current.customRules,
    updatedAt: new Date().toISOString(),
    updatedBy,
  });

  await IntegrationSecret.upsert({
    id: DIRECTIVES_KEY,
    secretEnc: JSON.stringify(next),
    updatedBy,
  });

  cache = next;
  return next;
}

export async function resetLucyDirectives(updatedBy: number | null): Promise<LucyDirectivesConfig> {
  return saveLucyDirectives(DEFAULT_LUCY_DIRECTIVES, updatedBy);
}

export function clearLucyDirectivesCache(): void {
  cache = null;
}
