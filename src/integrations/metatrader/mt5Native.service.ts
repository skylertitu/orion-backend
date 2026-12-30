// ============================================================
// MT5 Native Service - Conector oficial de escritorio MetaTrader 5
// Se comunica con el sidecar nativo de Python en 127.0.0.1:5558
// Permite Login directo con Usuario, Contraseña y Servidor (sin EAs)
// ============================================================
import { spawn, ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../../utils/logger';

const SIDECAR_URL = process.env.MT5_SIDECAR_URL || 'http://127.0.0.1:5558';

class MT5NativeService {
  private sidecarProcess: ChildProcess | null = null;
  private isStarting = false;
  private retryCooldownUntil = 0;
  private readonly sidecarToken: string;

  constructor() {
    this.sidecarToken = (process.env.ORION_MT5_SIDECAR_TOKEN || randomBytes(32).toString('hex')).trim();
  }

  getSidecarToken(): string {
    return this.sidecarToken;
  }

  /** Detiene el proceso hijo de Python al cerrar el backend para evitar procesos huérfanos en RAM. */
  stopSidecar(): void {
    const proc = this.sidecarProcess;
    this.sidecarProcess = null;
    if (!proc || proc.killed) return;
    try {
      proc.kill();
    } catch {
      /* ignorar si ya salió */
    }
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'X-Orion-Sidecar-Token': this.sidecarToken,
      ...extra,
    };
  }

  private async probeSidecar(): Promise<'ok' | 'unauthorized' | 'down'> {
    if (process.env.NODE_ENV === 'test') return 'down';
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(`${SIDECAR_URL}/status`, {
        headers: this.authHeaders(),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) return 'ok';
      if (res.status === 401 || res.status === 403) return 'unauthorized';
      return 'down';
    } catch {
      return 'down';
    }
  }

  async ensureSidecar(): Promise<boolean> {
    if (process.env.NODE_ENV === 'test') return false;
    const probe = await this.probeSidecar();
    if (probe === 'ok') return true;
    if (probe === 'unauthorized') {
      // Ya existe un sidecar escuchando en 5558 con otro token: NO spawnear procesos duplicados en bucle.
      if (Date.now() >= this.retryCooldownUntil) {
        logger.warn(
          '[MT5-Native] Ya hay un proceso en 127.0.0.1:5558 con otro token. Define ORION_MT5_SIDECAR_TOKEN fijo en .env o cierra el sidecar anterior.'
        );
        this.retryCooldownUntil = Date.now() + 60_000;
      }
      return false;
    }

    if (this.isStarting || Date.now() < this.retryCooldownUntil) return false;
    this.isStarting = true;

    try {
      // Si había un proceso hijo anterior colgado, cerrarlo antes de abrir otro
      this.stopSidecar();

      const distScript = path.resolve(__dirname, 'mt5_sidecar.py');
      const srcScript = path.resolve(__dirname, '../../../src/integrations/metatrader/mt5_sidecar.py');
      const scriptPath = fs.existsSync(distScript) ? distScript : srcScript;
      logger.info(`[MT5-Native] Iniciando sidecar nativo de MetaTrader 5: py ${scriptPath}`);

      const child = spawn('py', [scriptPath], {
        detached: false,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          ORION_MT5_SIDECAR_TOKEN: this.sidecarToken,
        },
      });

      child.once('exit', () => {
        if (this.sidecarProcess === child) {
          this.sidecarProcess = null;
        }
      });

      this.sidecarProcess = child;

      // Esperar hasta 6 segundos a que el sidecar abra el puerto HTTP
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if ((await this.probeSidecar()) === 'ok') {
          logger.info('[MT5-Native] Sidecar nativo de MetaTrader 5 listo en 127.0.0.1:5558');
          this.retryCooldownUntil = 0;
          this.isStarting = false;
          return true;
        }
      }

      // Cooldown de 30s tras fallo para no multiplicar procesos Python en cada ciclo del Worker
      this.retryCooldownUntil = Date.now() + 30_000;
    } catch (err: any) {
      this.retryCooldownUntil = Date.now() + 30_000;
      logger.error('[MT5-Native] Error al iniciar sidecar de Python:', err?.message || err);
    } finally {
      this.isStarting = false;
    }

    return false;
  }

  async ping(): Promise<boolean> {
    return (await this.probeSidecar()) === 'ok';
  }

  async getStatus(): Promise<{
    connected: boolean;
    terminal?: any;
    account?: any;
    sidecarRunning: boolean;
  }> {
    const running = await this.ensureSidecar();
    if (!running) {
      return { connected: false, sidecarRunning: false };
    }

    try {
      const res = await fetch(`${SIDECAR_URL}/status`, { headers: this.authHeaders() });
      const data = (await res.json()) as any;
      return {
        connected: Boolean(data?.data?.connected),
        terminal: data?.data?.terminal,
        account: data?.data?.account,
        sidecarRunning: true,
      };
    } catch {
      return { connected: false, sidecarRunning: false };
    }
  }

  async attachLocalTerminal(): Promise<{
    success: boolean;
    account?: any;
    error?: string;
  }> {
    const running = await this.ensureSidecar();
    if (!running) {
      return {
        success: false,
        error: 'No se pudo iniciar el conector nativo de MetaTrader 5 en este PC (verifica Python y el paquete MetaTrader5).',
      };
    }
    try {
      const res = await fetch(`${SIDECAR_URL}/attach`, {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        body: '{}',
      });
      const data = (await res.json()) as any;
      if (!res.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || 'No se pudo enlazar con la aplicación de MetaTrader 5 abierta en tu PC.',
        };
      }
      return { success: true, account: data?.data };
    } catch (err: any) {
      return { success: false, error: `Error de conexión con conector MT5 local: ${err.message}` };
    }
  }

  async connectAccount(login: number | string, password = '', server = ''): Promise<{
    success: boolean;
    account?: any;
    error?: string;
  }> {
    await this.ensureSidecar();
    try {
      const res = await fetch(`${SIDECAR_URL}/connect`, {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ login: Number(login), password, server }),
      });
      const data = (await res.json()) as any;
      if (!res.ok || !data?.success) {
        return { success: false, error: data?.error || 'Fallo de autenticación en MT5' };
      }
      return { success: true, account: data?.data };
    } catch (err: any) {
      return { success: false, error: `Error de conexión con sidecar MT5: ${err.message}` };
    }
  }

  async executeOrder(order: {
    symbol: string;
    side: 'buy' | 'sell';
    lot?: number;
    volume?: number;
    sl?: number;
    tp?: number;
    comment?: string;
    magic?: number;
    orderType?: 'market' | 'limit';
    price?: number;
  }): Promise<{
    success: boolean;
    ticket?: number | string;
    executedPrice?: number;
    volume?: number;
    error?: string;
  }> {
    await this.ensureSidecar();
    try {
      const res = await fetch(`${SIDECAR_URL}/order`, {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(order),
      });
      const data = (await res.json()) as any;
      if (!res.ok || !data?.success) {
        return { success: false, error: data?.error || 'MT5 rechazó la orden' };
      }
      return {
        success: true,
        ticket: data?.data?.ticket,
        executedPrice: data?.data?.price,
        volume: data?.data?.volume,
      };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  async getPositions(magic?: number): Promise<any[]> {
    await this.ensureSidecar();
    try {
      const url = magic ? `${SIDECAR_URL}/positions?magic=${magic}` : `${SIDECAR_URL}/positions`;
      const res = await fetch(url, { headers: this.authHeaders() });
      const data = (await res.json()) as any;
      return Array.isArray(data?.data) ? data.data : [];
    } catch {
      return [];
    }
  }

  /**
   * Variante estricta para reconciliación: lanza error si el sidecar no responde o devuelve HTTP != 2xx.
   */
  async getPositionsStrict(magic?: number): Promise<any[]> {
    const url = magic ? `${SIDECAR_URL}/positions?magic=${magic}` : `${SIDECAR_URL}/positions`;
    const res = await fetch(url, { headers: this.authHeaders() });
    if (!res.ok) {
      throw new Error(`Sidecar MT5 respondió HTTP ${res.status} al consultar posiciones`);
    }
    const data = (await res.json()) as any;
    if (!data?.success || !Array.isArray(data?.data)) {
      throw new Error(data?.error || 'Respuesta inválida de posiciones en sidecar MT5');
    }
    return data.data;
  }

  async closePosition(
    ticket: number | string,
    volume?: number
  ): Promise<{ success: boolean; partial?: boolean; volume?: number; error?: string }> {
    await this.ensureSidecar();
    try {
      const qs = volume && volume > 0 ? `?volume=${encodeURIComponent(String(volume))}` : '';
      const res = await fetch(`${SIDECAR_URL}/positions/${ticket}${qs}`, {
        method: 'DELETE',
        headers: this.authHeaders(),
      });
      const data = (await res.json()) as any;
      return {
        success: Boolean(data?.success),
        partial: Boolean(data?.data?.partial),
        volume: data?.data?.volume,
        error: data?.error,
      };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  async modifyPosition(
    ticket: number | string,
    sl?: number | null,
    tp?: number | null
  ): Promise<{ success: boolean; sl?: number; tp?: number; error?: string }> {
    await this.ensureSidecar();
    try {
      const res = await fetch(`${SIDECAR_URL}/positions/${ticket}`, {
        method: 'PATCH',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ sl, tp }),
      });
      const data = (await res.json()) as any;
      if (!res.ok || !data?.success) {
        return { success: false, error: data?.error || 'No se pudo modificar SL/TP en MT5' };
      }
      return { success: true, sl: data?.data?.sl, tp: data?.data?.tp };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  async getKlines(
    symbol: string,
    interval = '5m',
    limit = 300
  ): Promise<
    Array<{
      symbol: string;
      interval: string;
      openTime: number;
      closeTime: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      isFinal: boolean;
    }>
  > {
    if (process.env.NODE_ENV === 'test') return [];
    const alive = await this.ensureSidecar();
    if (!alive) return [];
    try {
      const qs = new URLSearchParams({
        symbol,
        interval,
        limit: String(Math.max(10, Math.min(4000, limit))),
      });
      const res = await fetch(`${SIDECAR_URL}/klines?${qs.toString()}`, {
        headers: this.authHeaders(),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as any;
      return Array.isArray(data?.data) ? data.data : [];
    } catch {
      return [];
    }
  }

  async getPrice(symbol: string): Promise<number> {
    await this.ensureSidecar();
    try {
      const res = await fetch(`${SIDECAR_URL}/price?symbol=${encodeURIComponent(symbol)}`, {
        headers: this.authHeaders(),
      });
      const data = (await res.json()) as any;
      return Number(data?.data?.price) || 0;
    } catch {
      return 0;
    }
  }
}

export const mt5NativeService = new MT5NativeService();

process.once('exit', () => {
  mt5NativeService.stopSidecar();
});
