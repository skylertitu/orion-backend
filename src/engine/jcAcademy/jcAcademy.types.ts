export type JcPresetId =
  | 'doble_engano'
  | 'el_mananero'
  | 'el_despertar'
  | 'chocolate_caliente'
  | 'el_refuerzo'
  | 'las_09'
  | 'us100_sweep_fvg'
  | 'patron_n'
  | 'bloque_ordenes';

export type JcCategory = 'oro' | 'indices_us' | 'sinteticos';

export interface JcStrategyParams {
  /** Tamaño de 1 pip en precio (ej. 0.10 para XAUUSD, 1.0 para US30/NAS100/Boom/Crash) */
  pipSize?: number;
  /** Stop Loss base en pips/puntos */
  slPips?: number;
  /** Stop Loss mínimo en pips (ej. 30 para Doble Engaño) */
  slMinPips?: number;
  /** Take Profit mínimo en pips/puntos (0 = salida solo por candado/spike) */
  tpMinPips?: number;
  /** Banda máxima de entrada a mercado respecto a la línea (pips/pts) */
  entryBandPips?: number;
  /** Cupo máximo de entradas por día (0 = sin tope fijo) */
  dailyQuota?: number;
  /** Tope de pérdidas consecutivas por día para protección (Fix Auditoría #6) */
  maxConsecutiveLosses?: number;
  /** Cooldown en minutos tras cerrar en SL */
  cooldownAfterSlMin?: number;
  /** Activar filtro de apertura H1 en Doble Engaño */
  h1Filter?: boolean;
  /** Aplicar piso escalonado unificado en US30/SPX500/NAS100 (Fix Auditoría #3) */
  unifiedUs30Floor?: boolean;
  /** Doble tamaño cuando confluyen Reacción + Cubre en Las 09 */
  doubleSizeOnConfluence?: boolean;
  /** Multiplicador mínimo de spike en sintéticos (default 4.0) */
  spikeMultiplier?: number;
  /** Ratio mínimo de cuerpo en spike sintéticos (default 0.55) */
  spikeBodyRatio?: number;
  /** Dirección fija en sintéticos ('auto' infiere BUY en Boom y SELL en Crash) */
  syntheticDirection?: 'auto' | 'buy' | 'sell';
  /** Desactivar filtro horario para pruebas o backtest en cualquier hora */
  ignoreSchedule?: boolean;
}

export interface JcStrategyPreset {
  id: JcPresetId;
  tag: string;
  name: string;
  shortName: string;
  category: JcCategory;
  categoryLabel: string;
  defaultBroker: 'mt5' | 'binance' | 'bybit';
  defaultSymbol: string;
  compatibleSymbols: string[];
  interval: '1m' | '5m' | '15m';
  defaultQuantity: number;
  scheduleLabel: string;
  exitSummary: string;
  description: string;
  auditFixes: string[];
  defaultParams: Required<
    Pick<
      JcStrategyParams,
      | 'pipSize'
      | 'slPips'
      | 'slMinPips'
      | 'tpMinPips'
      | 'entryBandPips'
      | 'dailyQuota'
      | 'maxConsecutiveLosses'
      | 'cooldownAfterSlMin'
      | 'h1Filter'
      | 'unifiedUs30Floor'
      | 'doubleSizeOnConfluence'
      | 'spikeMultiplier'
      | 'spikeBodyRatio'
      | 'syntheticDirection'
    >
  >;
}

export const JC_PRESET_IDS: readonly JcPresetId[] = [
  'doble_engano',
  'el_mananero',
  'el_despertar',
  'chocolate_caliente',
  'el_refuerzo',
  'las_09',
  'us100_sweep_fvg',
  'patron_n',
  'bloque_ordenes',
] as const;

export function isValidJcPreset(value: unknown): value is JcPresetId {
  return typeof value === 'string' && (JC_PRESET_IDS as readonly string[]).includes(value);
}

export const JC_ACADEMY_PRESETS: JcStrategyPreset[] = [
  {
    id: 'doble_engano',
    tag: 'BJ26E',
    name: 'Doble Engaño (Oro)',
    shortName: 'Doble Engaño',
    category: 'oro',
    categoryLabel: 'Oro · XAUUSD',
    defaultBroker: 'mt5',
    defaultSymbol: 'XAUUSD',
    compatibleSymbols: ['XAUUSD', 'XAGUSD', 'BTCUSDT'],
    interval: '5m',
    defaultQuantity: 0.1,
    scheduleLabel: 'L-V 00:00–10:00 y 13:00–16:00 EC',
    exitSummary: 'Candado escalonado: +50->BE, +100->+50, +150->+100 (+50/+50)',
    description:
      'Detecta primer círculo (>=15 pips en M5), alejamiento confirmado y gatillos mecha/segundo/cubre/reentrada con filtro de apertura H1 y candado dinámico sin TP fijo.',
    auditFixes: [
      'Banda de entrada calibrada a ±30 pips por defecto (coherente con .mdc y simulación +1589.1p).',
      'Tope de 3 pérdidas consecutivas por día para evitar secuencias en tendencia fuerte.',
    ],
    defaultParams: {
      pipSize: 0.1,
      slPips: 50,
      slMinPips: 30,
      tpMinPips: 0,
      entryBandPips: 30,
      dailyQuota: 0,
      maxConsecutiveLosses: 3,
      cooldownAfterSlMin: 0,
      h1Filter: true,
      unifiedUs30Floor: false,
      doubleSizeOnConfluence: false,
      spikeMultiplier: 4,
      spikeBodyRatio: 0.55,
      syntheticDirection: 'auto',
    },
  },
  {
    id: 'el_mananero',
    tag: 'BJ26M',
    name: 'El Mañanero (Índices US)',
    shortName: 'El Mañanero',
    category: 'indices_us',
    categoryLabel: 'Índices US · Mañana',
    defaultBroker: 'mt5',
    defaultSymbol: 'US30',
    compatibleSymbols: ['US30', 'SPX500', 'NAS100'],
    interval: '15m',
    defaultQuantity: 0.1,
    scheduleLabel: '06:00–06:15 EC verano (+60m inv. US)',
    exitSummary: 'Piso SL unificado: +40->BE, +70->+50, +120->+100 (+50/+50)',
    description:
      'Usa el sesgo contra-vela de la M15 05:45 y ejecuta Reacción sobre mapa de Sesión Asia (19:00–02:00 EC) o Cubre piso/techo con deslizamiento máximo de 4 pts.',
    auditFixes: [
      'Piso progresivo unificado aplicado también a SPX500 y NAS100.',
    ],
    defaultParams: {
      pipSize: 1,
      slPips: 30,
      slMinPips: 15,
      tpMinPips: 0,
      entryBandPips: 4,
      dailyQuota: 2,
      maxConsecutiveLosses: 2,
      cooldownAfterSlMin: 0,
      h1Filter: false,
      unifiedUs30Floor: true,
      doubleSizeOnConfluence: false,
      spikeMultiplier: 4,
      spikeBodyRatio: 0.55,
      syntheticDirection: 'auto',
    },
  },
  {
    id: 'el_despertar',
    tag: 'BJ26S',
    name: '06 El Despertar (Sunrise Scalper)',
    shortName: '06 El Despertar',
    category: 'indices_us',
    categoryLabel: 'Índices US · Mañana',
    defaultBroker: 'mt5',
    defaultSymbol: 'US30',
    compatibleSymbols: ['US30', 'SPX500', 'NAS100'],
    interval: '15m',
    defaultQuantity: 0.1,
    scheduleLabel: '06:15–07:00 EC verano (+60m inv. US)',
    exitSummary: 'Piso SL unificado (+40->BE, +70->+50, +120->+100) · TP >= 50 pts',
    description:
      'Construye la caja 05:45 + 06:00 para definir sesgo y opera Reacción en puntos de Asia o Cubre línea previa exigiendo >= 2 reacciones históricas respetadas.',
    auditFixes: [
      'Piso progresivo unificado para US30, SPX500 y NAS100.',
    ],
    defaultParams: {
      pipSize: 1,
      slPips: 30,
      slMinPips: 15,
      tpMinPips: 50,
      entryBandPips: 4,
      dailyQuota: 2,
      maxConsecutiveLosses: 2,
      cooldownAfterSlMin: 0,
      h1Filter: false,
      unifiedUs30Floor: true,
      doubleSizeOnConfluence: false,
      spikeMultiplier: 4,
      spikeBodyRatio: 0.55,
      syntheticDirection: 'auto',
    },
  },
  {
    id: 'chocolate_caliente',
    tag: 'BJ26C',
    name: '07 Chocolate Caliente',
    shortName: '07 Chocolate',
    category: 'indices_us',
    categoryLabel: 'Índices US · Mañana',
    defaultBroker: 'mt5',
    defaultSymbol: 'US30',
    compatibleSymbols: ['US30', 'SPX500', 'NAS100'],
    interval: '15m',
    defaultQuantity: 0.1,
    scheduleLabel: '07:15–08:00 EC verano (+60m inv. US)',
    exitSummary: 'Piso SL unificado + cooldown 15 min tras SL',
    description:
      'Caja 06:45 + 07:00 en 3 slots M15 (07:15, 07:30, 07:45). Opera Reacción en 50% de sesiones Asia (actual e históricas) o Cubre vela previa sin llenar cuerpo.',
    auditFixes: [
      'Cupo diario configurable (default 2, ajustable a 3 slots).',
      'Piso progresivo unificado para US30, SPX500 y NAS100.',
    ],
    defaultParams: {
      pipSize: 1,
      slPips: 30,
      slMinPips: 15,
      tpMinPips: 0,
      entryBandPips: 4,
      dailyQuota: 2,
      maxConsecutiveLosses: 2,
      cooldownAfterSlMin: 15,
      h1Filter: false,
      unifiedUs30Floor: true,
      doubleSizeOnConfluence: false,
      spikeMultiplier: 4,
      spikeBodyRatio: 0.55,
      syntheticDirection: 'auto',
    },
  },
  {
    id: 'el_refuerzo',
    tag: 'BJ26R',
    name: '08 El Refuerzo (Trade 3 · 08:30)',
    shortName: '08 El Refuerzo',
    category: 'indices_us',
    categoryLabel: 'Índices US · Mañana',
    defaultBroker: 'mt5',
    defaultSymbol: 'US30',
    compatibleSymbols: ['US30', 'SPX500', 'NAS100'],
    interval: '15m',
    defaultQuantity: 0.1,
    scheduleLabel: '08:00–09:00 EC verano (+60m inv. US)',
    exitSummary: 'Piso SL unificado · TP mínimo 280 pts',
    description:
      'Sesgo obligatorio contra-vela M15 07:45. Mecha en 50% Asia (slots 08:00–08:45) o Cubre piso/techo de 07:45/08:00/08:15 antes de las 08:30.',
    auditFixes: [
      'Cupo diario configurable (default 2, ampliable hasta 5 según reglas .mdc).',
    ],
    defaultParams: {
      pipSize: 1,
      slPips: 30,
      slMinPips: 15,
      tpMinPips: 280,
      entryBandPips: 4,
      dailyQuota: 2,
      maxConsecutiveLosses: 3,
      cooldownAfterSlMin: 0,
      h1Filter: false,
      unifiedUs30Floor: true,
      doubleSizeOnConfluence: false,
      spikeMultiplier: 4,
      spikeBodyRatio: 0.55,
      syntheticDirection: 'auto',
    },
  },
  {
    id: 'las_09',
    tag: 'BJ26L',
    name: '09 Las 09 (Trade 4 · M30)',
    shortName: '09 Las 09',
    category: 'indices_us',
    categoryLabel: 'Índices US · Mañana',
    defaultBroker: 'mt5',
    defaultSymbol: 'US30',
    compatibleSymbols: ['US30', 'SPX500', 'NAS100'],
    interval: '15m',
    defaultQuantity: 0.1,
    scheduleLabel: '09:00–10:00 EC verano (10:00–11:00 inv. US)',
    exitSummary: 'Piso SL unificado · TP mínimo 280 pts · Confluencia 2 formas',
    description:
      'Construye M30 08:30 (08:30+08:45) con sesgo contra-vela. Opera Reacción M30 en 50% de 8 sesiones Asia anteriores o Cubre cuerpo previo M15/M30.',
    auditFixes: [
      'Corregido bug de horario invierno US: ahora opera correctamente de 10:00 a 11:00 EC en invierno en lugar de ventana vacía [10:00, 10:00).',
    ],
    defaultParams: {
      pipSize: 1,
      slPips: 30,
      slMinPips: 15,
      tpMinPips: 280,
      entryBandPips: 4,
      dailyQuota: 2,
      maxConsecutiveLosses: 2,
      cooldownAfterSlMin: 0,
      h1Filter: false,
      unifiedUs30Floor: true,
      doubleSizeOnConfluence: true,
      spikeMultiplier: 4,
      spikeBodyRatio: 0.55,
      syntheticDirection: 'auto',
    },
  },
  {
    id: 'us100_sweep_fvg',
    tag: 'BJ26F',
    name: 'Liquidity Sweep + FVG (US100)',
    shortName: 'Sweep + FVG US100',
    category: 'indices_us',
    categoryLabel: 'Índices US · Nasdaq NY',
    defaultBroker: 'mt5',
    defaultSymbol: 'NAS100',
    compatibleSymbols: ['NAS100', 'US30', 'SPX500', 'BTCUSDT'],
    interval: '5m',
    defaultQuantity: 0.1,
    scheduleLabel: '02:00–12:00 Hora Nueva York (cierre 12:00 NY)',
    exitSummary: 'TP1 1.5R -> BE automático · TP2 >= 3R · Cierre horario 12:00 NY',
    description:
      'Caja de Londres (02:00–05:00 NY), barrido de liquidez (05:00–11:00 NY), quiebre de estructura MSS fractal (N=2), Fair Value Gap >= 5 pts fuera del tercio medio 40%-60%.',
    auditFixes: [
      'Conectada al motor vivo de ORION con reloj oficial America/New_York y cierre automático a las 12:00 NY.',
    ],
    defaultParams: {
      pipSize: 1,
      slPips: 40,
      slMinPips: 10,
      tpMinPips: 60,
      entryBandPips: 5,
      dailyQuota: 2,
      maxConsecutiveLosses: 2,
      cooldownAfterSlMin: 0,
      h1Filter: false,
      unifiedUs30Floor: false,
      doubleSizeOnConfluence: false,
      spikeMultiplier: 4,
      spikeBodyRatio: 0.55,
      syntheticDirection: 'auto',
    },
  },
  {
    id: 'patron_n',
    tag: 'BJ26N',
    name: 'Patrón N (Boom & Crash)',
    shortName: 'Patrón N',
    category: 'sinteticos',
    categoryLabel: 'Sintéticos Deriv · 24/7',
    defaultBroker: 'mt5',
    defaultSymbol: 'BOOM1000',
    compatibleSymbols: ['BOOM1000', 'BOOM500', 'BOOM300', 'CRASH1000', 'CRASH500', 'CRASH300'],
    interval: '1m',
    defaultQuantity: 0.2,
    scheduleLabel: '24/7 (Mercado sintético continuo)',
    exitSummary: 'SL 5× vela pequeña · Cierre automático al 1er spike a favor >= 4× vela',
    description:
      'Mide volatilidad base (mediana de 80 velas M1), detecta spike >= 4× vela con ruptura de 20 velas y tendencia M15, entra en la zona del open del spike y cierra al primer spike favorable.',
    auditFixes: [
      'Dirección BUY/SELL inferida automáticamente para Boom/Crash con opción manual.',
    ],
    defaultParams: {
      pipSize: 1,
      slPips: 25,
      slMinPips: 5,
      tpMinPips: 0,
      entryBandPips: 1,
      dailyQuota: 0,
      maxConsecutiveLosses: 4,
      cooldownAfterSlMin: 0,
      h1Filter: false,
      unifiedUs30Floor: false,
      doubleSizeOnConfluence: false,
      spikeMultiplier: 4,
      spikeBodyRatio: 0.55,
      syntheticDirection: 'auto',
    },
  },
  {
    id: 'bloque_ordenes',
    tag: 'BJ26B',
    name: 'Bloque de Órdenes (Boom & Crash)',
    shortName: 'Bloque de Órdenes',
    category: 'sinteticos',
    categoryLabel: 'Sintéticos Deriv · 24/7',
    defaultBroker: 'mt5',
    defaultSymbol: 'BOOM1000',
    compatibleSymbols: ['BOOM1000', 'BOOM500', 'BOOM300', 'CRASH1000', 'CRASH500', 'CRASH300'],
    interval: '1m',
    defaultQuantity: 0.2,
    scheduleLabel: '24/7 (Mercado sintético continuo)',
    exitSummary: 'SL 3× fuera del bloque · TP extremo spike · 1er spike [2x,4x)->BE, 2.º->cierre',
    description:
      'Identifica la última vela pequeña contraria antes del spike como bloque mecha-a-mecha, filtra caída diagonal (>= 3 velas M1), gestiona BE al 1er spike en bloque y cierra en el 2.º spike.',
    auditFixes: [
      'Gestión en 2 etapas (BE + cierre en 2.º spike) integrada en el Worker 24/7 de ORION.',
    ],
    defaultParams: {
      pipSize: 1,
      slPips: 20,
      slMinPips: 5,
      tpMinPips: 0,
      entryBandPips: 1,
      dailyQuota: 0,
      maxConsecutiveLosses: 4,
      cooldownAfterSlMin: 0,
      h1Filter: false,
      unifiedUs30Floor: false,
      doubleSizeOnConfluence: false,
      spikeMultiplier: 4,
      spikeBodyRatio: 0.55,
      syntheticDirection: 'auto',
    },
  },
];

export function getJcPreset(id: string): JcStrategyPreset | undefined {
  return JC_ACADEMY_PRESETS.find((p) => p.id === id);
}

// ── Reloj único (Hora Ecuador UTC-5 + Auto-DST Nueva York / Invierno US) ──

export interface ZonedClock {
  year: number;
  month: number;
  day: number;
  weekday: number; // 0=Sun..6=Sat
  hour: number;
  minute: number;
  minutesOfDay: number;
  dayKey: string;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getZonedClock(tsMs: number, timeZone: string): ZonedClock {
  const d = new Date(tsMs);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '0';
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const weekday = WEEKDAY_MAP[get('weekday')] ?? d.getUTCDay();
  const dayKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  return {
    year,
    month,
    day,
    weekday,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    dayKey,
  };
}

/**
 * Devuelve 0 min en horario de verano US (EDT, UTC-4) y +60 min en invierno US (EST, UTC-5).
 * Equivalente exacto a desfase_invierno_us_min() de BOTJCACAD2026/config.py.
 */
export function usWinterOffsetMin(tsMs: number): number {
  const ec = getZonedClock(tsMs, 'America/Guayaquil'); // Siempre UTC-5
  const ny = getZonedClock(tsMs, 'America/New_York'); // UTC-4 verano (EDT), UTC-5 invierno (EST)
  let diffMin = ny.minutesOfDay - ec.minutesOfDay;
  if (ny.dayKey !== ec.dayKey) {
    // Cruce de medianoche (NY está adelante 1h en verano)
    diffMin += ny.dayKey > ec.dayKey ? 1440 : -1440;
  }
  // En verano US (EDT), NY = EC + 60 min -> offset = 0
  // En invierno US (EST), NY = EC + 0 min -> offset = +60
  return diffMin >= 30 ? 0 : 60;
}
