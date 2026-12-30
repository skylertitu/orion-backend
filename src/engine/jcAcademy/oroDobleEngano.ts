/**
 * Port fiel 1-a-1 de BOTJCACAD2026/forex/oro/estrategia_oro_engano.py (Doble Engaño — BJ26E).
 *
 * Incluye:
 * - _primeros_circulo (mecha >= 15 pips, cierre interior)
 * - _senales_lado completo (estado nivel/cuerpo/se_fue/ya, 4 gatillos: mecha, segundo con zona cuerpo-mecha,
 *   cubre con barrido >= 8 pips, reentrada y rearmado por barrido)
 * - _cerca_del_nivel (extremo 2h <= 80 pips para mecha/cubre; reentrada pasa directo)
 * - _reentradas_soporte y _reentradas_resistencia (pivotes locales 3 velas + impulso >= $8 + máx 2/día/lado)
 * - _filtro_hora (apertura H1 Ecuador vs cierre M5 en la hora exacta de la señal)
 * - Selección cronológica de la primera señal pendiente en la ventana activa (> ultimaSalida y dentro de banda)
 * - sl_pips_engano (min(slPanel, max(SL_MIN, |linea - punta|/pip + 2))) y lock_pips_engano
 */
import type { WsKline } from '../../services/binanceWs';
import { getZonedClock } from './jcAcademy.types';

export interface OroBar {
  t: number; // openTime UTC ms
  dayKey: string;
  hourEc: number;
  minuteEc: number;
  minutesOfDayEc: number;
  weekdayEc: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface OroSignalRecord {
  side: 'BUY' | 'SELL';
  entrada: number;
  punta: number;
  nivel: number;
  mecha: number;
  forma: 'mecha' | 'cubre' | 'reentrada';
  hora: number; // timestamp UTC ms de la vela señal
  dayKey: string;
}

export interface OroDobleEnganoOptions {
  pipSize?: number; // default 0.10 ($0.10 = 1 pip en Oro)
  slPanelPips?: number; // default 50.0
  slMinPips?: number; // default 30.0
  entryBandPips?: number; // default 30.0 (configurable hasta 50.0)
  h1Filter?: boolean; // default true
  ignoreSchedule?: boolean; // default false
  lastExitTimeMs?: number | null; // equivalente a ultima_salida_engano(simbolo)
}

const FIVE_MIN_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const TWO_HOURS_MS = 2 * ONE_HOUR_MS;
const FOUR_HOURS_MS = 4 * ONE_HOUR_MS;

const VENTANAS_EC: ReadonlyArray<readonly [number, number]> = [
  [0, 10 * 60], // 00:00 - 10:00 EC
  [13 * 60, 16 * 60], // 13:00 - 16:00 EC
];

const MECHA_PRIMER_CIRCULO = 15.0;
const MECHA_MIN = 8.0;
const MAX_CERCA = 25.0;
const SL_PAD = 2.0;

function toOroBars(klines: WsKline[]): OroBar[] {
  return klines.map((k) => {
    const ec = getZonedClock(k.openTime, 'America/Guayaquil');
    return {
      t: k.openTime,
      dayKey: ec.dayKey,
      hourEc: ec.hour,
      minuteEc: ec.minute,
      minutesOfDayEc: ec.minutesOfDay,
      weekdayEc: ec.weekday,
      o: Number(k.open),
      h: Number(k.high),
      l: Number(k.low),
      c: Number(k.close),
    };
  });
}

export function enHorarioOro(tsMs: number): boolean {
  const ec = getZonedClock(tsMs, 'America/Guayaquil');
  if (ec.weekday === 0 || ec.weekday === 6) return false;
  return VENTANAS_EC.some(([desde, hasta]) => ec.minutesOfDay >= desde && ec.minutesOfDay < hasta);
}

export function inicioVentanaOroMs(tsMs: number): number | null {
  const ec = getZonedClock(tsMs, 'America/Guayaquil');
  if (ec.weekday === 0 || ec.weekday === 6) return null;
  for (const [desde, hasta] of VENTANAS_EC) {
    if (ec.minutesOfDay >= desde && ec.minutesOfDay < hasta) {
      // America/Guayaquil es siempre UTC-5 sin DST
      const startHourEc = Math.floor(desde / 60);
      const startMinEc = desde % 60;
      return Date.UTC(ec.year, ec.month - 1, ec.day, startHourEc + 5, startMinEc, 0, 0);
    }
  }
  return null;
}

export function slPipsOroEngano(entrada: number, punta: number, slPanel: number, pip = 0.1, slMin = 30.0): number {
  const panel = Number(slPanel || 0);
  const tope = panel > 0 ? panel : slMin;
  const dist = Math.max(slMin, Math.abs(entrada - punta) / pip + SL_PAD);
  return Math.min(tope, dist);
}

interface PrimerCirculo {
  t: number; // abre + 5 min
  dayKey: string;
  precio: number;
  cuerpo: number;
}

function primerosCirculo(barras: OroBar[], sell: boolean, pip: number): PrimerCirculo[] {
  const out: PrimerCirculo[] = [];
  for (const b of barras) {
    if (sell) {
      const mecha = (b.h - Math.max(b.o, b.c)) / pip;
      if (!(mecha >= MECHA_PRIMER_CIRCULO && b.c < b.h)) continue;
      out.push({
        t: b.t + FIVE_MIN_MS,
        dayKey: b.dayKey,
        precio: b.h,
        cuerpo: Math.max(b.o, b.c),
      });
    } else {
      const mecha = (Math.min(b.o, b.c) - b.l) / pip;
      if (!(mecha >= MECHA_PRIMER_CIRCULO && b.c > b.l)) continue;
      out.push({
        t: b.t + FIVE_MIN_MS,
        dayKey: b.dayKey,
        precio: b.l,
        cuerpo: Math.min(b.o, b.c),
      });
    }
  }
  return out;
}

interface ArmedLevel {
  precio: number;
  cuerpo: number;
  t: number;
  dayKey: string;
  se_fue: boolean;
  ya?: boolean;
}

function senalesLado(barras: OroBar[], niveles: PrimerCirculo[], sell: boolean, pip: number): OroSignalRecord[] {
  let nivel: ArmedLevel | null = null;
  let ni = 0;
  const senales: OroSignalRecord[] = [];
  const cerca = MAX_CERCA * pip;
  const salioUmbral = 8.0 * pip;
  const zoneCap = 20.0 * pip; // $2.00 con pip=0.10
  const zonePad = 2.0 * pip; // $0.20 con pip=0.10

  for (let i = 0; i < barras.length; i++) {
    const b = barras[i];

    while (ni < niveles.length && niveles[ni].t <= b.t) {
      const nv = niveles[ni];
      const otroDia = nivel !== null && nivel.dayKey !== nv.dayKey;
      const masExtremo =
        nivel === null || (sell ? nv.precio >= nivel.precio : nv.precio <= nivel.precio);

      let mejor = false;
      if (nivel === null || otroDia || masExtremo) {
        mejor = true;
      } else if (nivel.se_fue && nv.t - nivel.t > ONE_HOUR_MS) {
        mejor = true;
      }

      if (mejor) {
        nivel = {
          precio: nv.precio,
          cuerpo: nv.cuerpo,
          t: nv.t,
          dayKey: nv.dayKey,
          se_fue: false,
        };
      }
      ni++;
    }

    const precio = nivel !== null ? nivel.precio : 0;
    if (nivel !== null && !nivel.se_fue) {
      const salio = sell ? b.h < precio : b.l > precio;
      if (salio) nivel.se_fue = true;
    }

    if (i === 0) continue;
    const prev = barras[i - 1];

    let esMecha = false;
    let esSegundo = false;
    let esCubre = false;
    let esReentrada = false;
    let linea = 0;
    let extremo = 0;
    let forma: 'mecha' | 'cubre' | 'reentrada' = 'cubre';
    let mecha = 0;

    if (sell) {
      const techo = prev.h;
      const cuerpo = Math.abs(b.c - b.o) / pip;
      mecha = (b.h - Math.max(b.o, b.c)) / pip;
      const slice24 = barras.slice(Math.max(0, i - 24), i);
      const extremoSesion = slice24.length > 0 ? Math.max(...slice24.map((x) => x.h)) : 0;

      esMecha =
        mecha >= MECHA_MIN &&
        slice24.length > 0 &&
        b.h + 1e-9 >= extremoSesion &&
        (mecha > cuerpo || b.c < b.o) &&
        nivel !== null &&
        nivel.se_fue &&
        Math.abs(precio - b.h) <= cerca;

      const cuerpoN = nivel !== null ? nivel.cuerpo : precio;
      const pisoZona = Math.max(Math.min(precio, cuerpoN), precio - zoneCap);
      const enResistencia =
        nivel !== null && b.h <= precio + zonePad && b.h >= pisoZona - cerca;

      esSegundo =
        !esMecha &&
        nivel !== null &&
        !nivel.ya &&
        nivel.se_fue &&
        b.c < b.h &&
        ((mecha >= MECHA_MIN && Math.abs(precio - b.h) <= cerca) ||
          (enResistencia && b.c < pisoZona && b.c < b.o));

      const mechaPrev = (prev.h - Math.max(prev.o, prev.c)) / pip;
      const techoCuerpo = Math.max(prev.o, prev.c);
      const arriba = nivel !== null && prev.h >= nivel.precio + salioUmbral && prev.c < prev.h;

      esCubre =
        !esMecha &&
        !esSegundo &&
        nivel !== null &&
        (nivel.se_fue || arriba) &&
        b.h >= techoCuerpo &&
        ((mechaPrev >= MECHA_MIN && Math.abs(precio - techo) <= cerca) || arriba);

      esReentrada =
        !esMecha &&
        !esSegundo &&
        !esCubre &&
        nivel !== null &&
        nivel.se_fue &&
        Math.abs(precio - prev.h) <= cerca &&
        b.h >= techoCuerpo &&
        b.c <= techoCuerpo;

      if (esMecha || esSegundo) {
        linea = techoCuerpo;
        extremo = b.h;
        forma = 'mecha';
      } else if (esCubre) {
        linea = techoCuerpo;
        extremo = prev.h;
        forma = 'cubre';
      } else if (esReentrada) {
        linea = techoCuerpo;
        extremo = prev.h;
        forma = 'reentrada';
      } else {
        if (arriba && nivel !== null) {
          nivel = {
            precio: prev.h,
            cuerpo: techoCuerpo,
            t: b.t,
            dayKey: b.dayKey,
            se_fue: true,
          };
        }
        continue;
      }
    } else {
      const piso = prev.l;
      const cuerpo = Math.abs(b.c - b.o) / pip;
      mecha = (Math.min(b.o, b.c) - b.l) / pip;
      const slice24 = barras.slice(Math.max(0, i - 24), i);
      const extremoSesion = slice24.length > 0 ? Math.min(...slice24.map((x) => x.l)) : 0;

      esMecha =
        mecha >= MECHA_MIN &&
        slice24.length > 0 &&
        b.l - 1e-9 <= extremoSesion &&
        (mecha > cuerpo || b.c > b.o) &&
        nivel !== null &&
        nivel.se_fue &&
        Math.abs(precio - b.l) <= cerca;

      const cuerpoN = nivel !== null ? nivel.cuerpo : precio;
      const techoZona = Math.min(Math.max(precio, cuerpoN), precio + zoneCap);
      const enSoporte =
        nivel !== null && b.l >= precio - zonePad && b.l <= techoZona + cerca;

      esSegundo =
        !esMecha &&
        nivel !== null &&
        !nivel.ya &&
        nivel.se_fue &&
        b.c > b.l &&
        ((mecha >= MECHA_MIN && Math.abs(precio - b.l) <= cerca) ||
          (enSoporte && b.c > techoZona && b.c > b.o));

      const mechaPrev = (Math.min(prev.o, prev.c) - prev.l) / pip;
      const pisoCuerpo = Math.min(prev.o, prev.c);
      const abajo = nivel !== null && prev.l <= nivel.precio - salioUmbral && prev.c > prev.l;

      esCubre =
        !esMecha &&
        !esSegundo &&
        nivel !== null &&
        (nivel.se_fue || abajo) &&
        b.l <= pisoCuerpo &&
        ((mechaPrev >= MECHA_MIN && Math.abs(precio - piso) <= cerca) || abajo);

      esReentrada =
        !esMecha &&
        !esSegundo &&
        !esCubre &&
        nivel !== null &&
        nivel.se_fue &&
        Math.abs(precio - prev.l) <= cerca &&
        b.l <= pisoCuerpo &&
        b.c >= pisoCuerpo;

      if (esMecha || esSegundo) {
        linea = pisoCuerpo;
        extremo = b.l;
        forma = 'mecha';
      } else if (esCubre) {
        linea = pisoCuerpo;
        extremo = prev.l;
        forma = 'cubre';
      } else if (esReentrada) {
        linea = pisoCuerpo;
        extremo = prev.l;
        forma = 'reentrada';
      } else {
        if (abajo && nivel !== null) {
          nivel = {
            precio: prev.l,
            cuerpo: pisoCuerpo,
            t: b.t,
            dayKey: b.dayKey,
            se_fue: true,
          };
        }
        continue;
      }
    }

    senales.push({
      side: sell ? 'SELL' : 'BUY',
      entrada: linea,
      punta: extremo,
      nivel: precio,
      mecha: Math.round(mecha * 10) / 10,
      forma,
      hora: b.t,
      dayKey: b.dayKey,
    });

    if (esSegundo && nivel !== null) {
      nivel.ya = true;
    } else if (esMecha || esCubre || esReentrada) {
      nivel = null;
    }
  }

  return senales;
}

function cercaDelNivel(senales: OroSignalRecord[], barras: OroBar[], pip: number): OroSignalRecord[] {
  const maxDist = 80.0 * pip; // $8.00 con pip=0.10
  return senales.filter((s) => {
    if (s.forma === 'reentrada') return true;
    const punta = s.punta || s.entrada;
    const desde = s.hora - TWO_HOURS_MS;
    let piso: number | null = null;
    let techo: number | null = null;
    for (const b of barras) {
      if (b.t >= desde && b.t <= s.hora) {
        piso = piso === null ? b.l : Math.min(piso, b.l);
        techo = techo === null ? b.h : Math.max(techo, b.h);
      }
    }
    if (s.side === 'BUY') {
      return piso === null || punta <= piso + maxDist;
    }
    return techo === null || punta >= techo - maxDist;
  });
}

function reentradasEstructurales(
  senales: OroSignalRecord[],
  barras: OroBar[],
  side: 'BUY' | 'SELL',
  pip: number
): OroSignalRecord[] {
  const idx = new Map<number, number>();
  barras.forEach((b, i) => idx.set(b.t, i));

  const extra: OroSignalRecord[] = [];
  const ya = new Set(senales.map((s) => `${s.hora}_${s.side}`));
  const vistos = new Set<number>();

  const breakTol = 2.0 * pip; // $0.20
  const betterPivotMin = 3.0 * pip; // $0.30
  const impulseMin = 80.0 * pip; // $8.00
  const coverTol = 8.0 * pip; // $0.80

  for (const origen of senales) {
    if (origen.side !== side || origen.forma === 'reentrada') continue;
    if (vistos.has(origen.hora)) continue;
    vistos.add(origen.hora);

    const i0 = idx.get(origen.hora);
    if (i0 === undefined) continue;

    const base = origen.punta || origen.entrada;
    let ultimo = base;
    let extremeRun = side === 'BUY' ? barras[i0].h : barras[i0].l;

    for (let i = i0 + 1; i < barras.length - 1; i++) {
      const b = barras[i];
      if (b.dayKey !== origen.dayKey) break;
      if (b.t - origen.hora > FOUR_HOURS_MS) break;

      if (side === 'BUY') {
        if (b.c < base - breakTol) break;
        if (b.h > extremeRun) extremeRun = b.h;
        const prev = barras[i - 1];
        const nxt = barras[i + 1];
        if (!(b.l <= prev.l && b.l <= nxt.l)) continue;
        if (b.l <= ultimo + betterPivotMin) continue;
        if (extremeRun - b.l < impulseMin) continue;
        const piso = Math.min(b.o, b.c);
        if (nxt.l > piso + coverTol || nxt.c <= piso || nxt.c <= nxt.o) continue;

        const key = `${nxt.t}_BUY`;
        if (ya.has(key)) {
          ultimo = b.l;
          extremeRun = Math.max(extremeRun, nxt.h);
          continue;
        }
        if (extra.filter((e) => e.dayKey === origen.dayKey).length >= 2) break;

        extra.push({
          side: 'BUY',
          entrada: piso,
          punta: b.l,
          nivel: b.l,
          mecha: Math.round(((piso - b.l) / pip) * 10) / 10,
          forma: 'reentrada',
          hora: nxt.t,
          dayKey: nxt.dayKey,
        });
        ya.add(key);
        ultimo = b.l;
        extremeRun = nxt.h;
        if (extra.filter((e) => e.dayKey === origen.dayKey).length >= 2) break;
      } else {
        if (b.c > base + breakTol) break;
        if (b.l < extremeRun) extremeRun = b.l;
        const prev = barras[i - 1];
        const nxt = barras[i + 1];
        if (!(b.h >= prev.h && b.h >= nxt.h)) continue;
        if (b.h >= ultimo - betterPivotMin) continue;
        if (b.h - extremeRun < impulseMin) continue;
        const techo = Math.max(b.o, b.c);
        if (nxt.h < techo - coverTol || nxt.c >= techo || nxt.c >= nxt.o) continue;

        const key = `${nxt.t}_SELL`;
        if (ya.has(key)) {
          ultimo = b.h;
          extremeRun = Math.min(extremeRun, nxt.l);
          continue;
        }
        if (extra.filter((e) => e.dayKey === origen.dayKey).length >= 2) break;

        extra.push({
          side: 'SELL',
          entrada: techo,
          punta: b.h,
          nivel: b.h,
          mecha: Math.round(((b.h - techo) / pip) * 10) / 10,
          forma: 'reentrada',
          hora: nxt.t,
          dayKey: nxt.dayKey,
        });
        ya.add(key);
        ultimo = b.h;
        extremeRun = nxt.l;
        if (extra.filter((e) => e.dayKey === origen.dayKey).length >= 2) break;
      }
    }
  }

  return [...senales, ...extra].sort((a, b) => a.hora - b.hora);
}

function filtroHoraH1(senales: OroSignalRecord[], barras: OroBar[]): OroSignalRecord[] {
  if (!senales.length || !barras.length) return senales;

  const aperturaHora = new Map<string, number>();
  const cierreM5 = new Map<number, number>();

  for (const b of barras) {
    const hKey = `${b.dayKey}_${b.hourEc}`;
    if (!aperturaHora.has(hKey)) {
      aperturaHora.set(hKey, b.o);
    }
    cierreM5.set(b.t + FIVE_MIN_MS, b.c);
  }

  return senales.filter((s) => {
    const ec = getZonedClock(s.hora, 'America/Guayaquil');
    const abre = aperturaHora.get(`${ec.dayKey}_${ec.hour}`);
    const px = cierreM5.get(s.hora);
    if (abre === undefined || px === undefined || px === abre) return true;
    // Contra el movimiento de la hora H1
    if (px > abre) return s.side === 'SELL';
    return s.side === 'BUY';
  });
}

export function buscarSenalesOroEngano(
  klinesM5: WsKline[],
  options: OroDobleEnganoOptions = {}
): OroSignalRecord[] {
  if (!klinesM5 || klinesM5.length < 7) return [];
  const pip = options.pipSize && options.pipSize > 0 ? options.pipSize : 0.1;
  const h1Filter = options.h1Filter !== false;

  const barras = toOroBars(klinesM5);
  const altosP = primerosCirculo(barras, true, pip);
  const bajosP = primerosCirculo(barras, false, pip);

  let senales: OroSignalRecord[] = [
    ...senalesLado(barras, altosP, true, pip),
    ...senalesLado(barras, bajosP, false, pip),
  ].sort((a, b) => a.hora - b.hora);

  senales = cercaDelNivel(senales, barras, pip);
  senales = reentradasEstructurales(senales, barras, 'BUY', pip);
  senales = reentradasEstructurales(senales, barras, 'SELL', pip);
  if (h1Filter) {
    senales = filtroHoraH1(senales, barras);
  }
  senales.sort((a, b) => a.hora - b.hora);
  return senales;
}

export function seleccionarSenalVivaOroEngano(
  klinesM5: WsKline[],
  currentPrice: number,
  nowMs: number,
  options: OroDobleEnganoOptions = {}
): {
  signal: OroSignalRecord | null;
  reason: string;
  slPips?: number;
  slPrice?: number;
} {
  const pip = options.pipSize && options.pipSize > 0 ? options.pipSize : 0.1;
  const slPanel = options.slPanelPips && options.slPanelPips > 0 ? options.slPanelPips : 50.0;
  const slMin = options.slMinPips && options.slMinPips > 0 ? options.slMinPips : 30.0;
  const bandPrice = (options.entryBandPips && options.entryBandPips > 0 ? options.entryBandPips : 30.0) * pip;

  if (!klinesM5 || klinesM5.length < 7) {
    return { signal: null, reason: 'engano_sin_datos' };
  }

  if (!options.ignoreSchedule && !enHorarioOro(nowMs)) {
    const ec = getZonedClock(nowMs, 'America/Guayaquil');
    return {
      signal: null,
      reason: `Fuera de horario Oro (${String(ec.hour).padStart(2, '0')}:${String(ec.minute).padStart(2, '0')} EC)`,
    };
  }

  const senales = buscarSenalesOroEngano(klinesM5, options);
  const ahoraCubre = klinesM5[klinesM5.length - 1].openTime;
  const inicioVentana = options.ignoreSchedule ? null : inicioVentanaOroMs(nowMs);
  const corte = options.lastExitTimeMs ?? null;

  // Mismo orden cronológico que evaluar_setup_engano(): primera señal pendiente en la ventana activa dentro de banda
  for (const s of senales) {
    if (!options.ignoreSchedule && !enHorarioOro(s.hora)) continue;
    if (s.hora > ahoraCubre) continue;
    if (inicioVentana !== null && s.hora < inicioVentana) continue;
    if (corte !== null && s.hora <= corte) continue;
    if (Math.abs(currentPrice - s.entrada) > bandPrice) continue;

    const slPips = slPipsOroEngano(s.entrada, s.punta, slPanel, pip, slMin);
    const slPrice =
      s.side === 'SELL'
        ? Number((currentPrice + slPips * pip).toFixed(4))
        : Number((currentPrice - slPips * pip).toFixed(4));

    return {
      signal: s,
      reason: `BJ26E Doble Engaño (${s.forma}) · línea=${s.entrada.toFixed(2)} · SL=${slPips.toFixed(1)}p`,
      slPips,
      slPrice,
    };
  }

  return { signal: null, reason: 'engano_esperando' };
}
