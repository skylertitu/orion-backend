import { Op } from 'sequelize';
import { binanceWs, WsKline } from '../services/binanceWs';
import Strategy from '../models/Strategy';
import { User } from '../models';
import { workerLogger } from '../utils/logger';
import { isPausedByRiskSync } from '../services/risk.service';
import { isModuleEnabled } from '../services/systemControl.service';
import { hasCapability } from '../config/plans';
import { StrategyConfig as EngineConfig } from './StrategyEngine';
import { StrategyState, WorkerStatus } from './StrategyState';
import { positionReconciler, PositionReconciler } from './PositionReconciler';
import { orderExecutor, OrderExecutor } from './OrderExecutor';
import { StrategyRunner } from './StrategyRunner';
import { tradingEngine } from './TradingEngine';
import { monitoringService } from '../services/monitoring.service';
import {
  writeWorkerHeartbeat,
  ensureWorkerLock,
  isWorkerLockHeld,
  onWorkerLockLost,
} from '../services/workerLock.service';
import { recordStabilityEvent } from '../services/stabilityLog.service';

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const extra = err as { parent?: { message?: string }; original?: { message?: string } };
    const nested = extra.parent?.message || extra.original?.message;
    const parts = [err.name !== 'Error' ? err.name : '', err.message, nested].filter(Boolean);
    return [...new Set(parts)].join(': ') || err.stack || 'Error sin mensaje';
  }
  if (typeof err === 'string' && err.trim()) return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export { StrategyState, WorkerStatus };

export class TradingWorker {
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private cycleMs: number;
  private running = false;
  private cycleInProgress = false;
  private wsListenersBound = false;
  private cycleCount = 0;
  private lastCycleAt: string | null = null;
  private startTime = 0;
  private errors: string[] = [];
  private states = new Map<number, StrategyState>();
  private subscribedSymbols = new Set<string>();

  private reconciler: PositionReconciler;
  private executor: OrderExecutor;
  private runner: StrategyRunner;
  private readonly enforceAdvisoryLock: boolean;
  private unsubscribeLockLost: (() => void) | null = null;

  constructor(cycleSeconds = 30, options?: { enforceAdvisoryLock?: boolean }) {
    this.cycleMs = Math.max(5000, cycleSeconds * 1000);
    this.reconciler = positionReconciler;
    this.executor = options?.enforceAdvisoryLock ? new OrderExecutor() : orderExecutor;
    if (options?.enforceAdvisoryLock) {
      this.executor.setLockGuard(() => isWorkerLockHeld());
    }
    this.runner = new StrategyRunner(this.executor);
    this.enforceAdvisoryLock = options?.enforceAdvisoryLock ?? false;
  }

  start(): void {
    if (this.running) {
      workerLogger.warn('Ya está corriendo.');
      return;
    }
    this.running = true;
    this.startTime = Date.now();
    workerLogger.info(`Puente 24/7 iniciado. Ciclo cada ${this.cycleMs / 1000}s`);

    if (!this.wsListenersBound) {
      this.wsListenersBound = true;
      binanceWs.on('kline_closed', (kline: WsKline) => {
        this.onKlineClosed(kline);
      });
      // Si el WebSocket se desconecta durante operación 24/7, limpiar cache para re-suscribir automáticamente
      binanceWs.on('close', () => {
        if (this.subscribedSymbols.size > 0) {
          workerLogger.warn('[24/7] WebSocket cerrado; se re-suscribirán símbolos en el próximo ciclo.');
          this.subscribedSymbols.clear();
        }
      });
    }

    if (this.enforceAdvisoryLock && !this.unsubscribeLockLost) {
      this.unsubscribeLockLost = onWorkerLockLost((_lockKey, reason) => {
        void monitoringService.emitOpsAlert({
          severity: 'critical',
          code: 'WORKER_LOCK_LOST',
          title: 'Advisory lock de PostgreSQL perdido',
          message: `El Worker perdió el lock exclusivo (${reason}). Se suspenden evaluaciones hasta recuperar PostgreSQL y readquirir el lock.`,
        });
      });
    }

    void this.bootstrap();
    this.intervalId = setInterval(() => {
      void this.runCycle();
    }, this.cycleMs);
    monitoringService.startWatchdog(this.cycleMs);
  }

  private async bootstrap(): Promise<void> {
    try {
      await this.reconciler.restoreOpenTrades(this.states);
      const rec = await this.reconciler.reconcileAllOpenTrades(tradingEngine, this.states);
      if (rec.reconciledClosed > 0 || rec.pendingResolved > 0) {
        monitoringService.recordReconciliation(rec.reconciledClosed, rec.pendingResolved);
      }
    } catch (err: unknown) {
      workerLogger.error(`[24/7] Error restaurando trades abiertos al arranque: ${errorText(err)}`);
    }
    await this.runCycle();
  }

  stop(): void {
    monitoringService.stopWatchdog();
    if (this.unsubscribeLockLost) {
      this.unsubscribeLockLost();
      this.unsubscribeLockLost = null;
    }
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.running = false;
    this.cycleInProgress = false;
    workerLogger.info('Detenido.');
  }

  getStatus(): WorkerStatus {
    return {
      running: this.running,
      uptime: this.running ? Date.now() - this.startTime : 0,
      cycleCount: this.cycleCount,
      lastCycleAt: this.lastCycleAt,
      activeStrategies: this.states.size,
      openPositions: [...this.states.values()].filter((s) => s.inPosition).length,
      wsConnected: binanceWs.isConnected(),
      errors: this.errors
        .filter((row) => {
          const text = String(row).trim();
          return text.length > 0 && !/^Cycle:\s*(undefined|null)?\s*$/i.test(text);
        })
        .slice(-20),
      strategyStates: [...this.states.entries()].map(([id, s]) => ({
        strategyId: id,
        name: '',
        inPosition: s.inPosition,
        entryPrice: s.entryPrice,
        entryTime: s.entryTime ? new Date(s.entryTime).toISOString() : null,
      })),
    };
  }

  async pauseStrategy(strategyId: number): Promise<void> {
    const state = this.states.get(strategyId);
    const strategy = await Strategy.findByPk(strategyId);
    if (state?.inPosition && strategy) {
      const config = strategy.config as unknown as EngineConfig;
      const interval = config.interval || '1m';
      const price =
        binanceWs.getKlines(config.symbol, interval).at(-1)?.close ??
        binanceWs.getLatestPrice(config.symbol) ??
        state.entryPrice;
      const pairPrice = state.pairSymbol
        ? (binanceWs.getKlines(state.pairSymbol, interval).at(-1)?.close ??
          binanceWs.getLatestPrice(state.pairSymbol) ??
          state.pairEntryPrice ??
          price)
        : undefined;

      await this.executor.closeTrade(strategy, config, state, 'paused', this.states, price, pairPrice);
    }
    this.states.delete(strategyId);
    if (strategy && strategy.isActive) {
      await strategy.update({ isActive: false });
    }
    workerLogger.info(`Estrategia ${strategyId} pausada.`);
  }

  // ── Ciclo principal 24/7 con guardia de concurrencia y validación de plan ──

  private async runCycle(): Promise<void> {
    if (!this.running) return;
    if (this.cycleInProgress) {
      workerLogger.warn('[24/7] Ciclo anterior aún en curso; omitiendo tick solapado.');
      return;
    }

    this.cycleInProgress = true;
    const cycleStartedAt = Date.now();
    this.cycleCount++;
    this.lastCycleAt = new Date().toISOString();

    try {
      // 0. Guardia de lock exclusivo en PostgreSQL: si se perdió conexión a BD,
      //    pausar trading hasta readquirir el advisory lock y reconciliar estado.
      if (this.enforceAdvisoryLock) {
        const lockState = await ensureWorkerLock();
        if (!lockState.held) {
          workerLogger.warn(
            '[24/7][WorkerLock] Lock exclusivo de PostgreSQL no activo; ciclo omitido para impedir split-brain.'
          );
          return;
        }
        if (lockState.reacquired) {
          workerLogger.info(
            '[24/7][WorkerLock] Lock readquirido tras caída de PostgreSQL; reconciliando posiciones abiertas antes de operar...'
          );
          await this.reconciler.restoreOpenTrades(this.states);
          const rec = await this.reconciler.reconcileAllOpenTrades(tradingEngine, this.states);
          if (rec.reconciledClosed > 0 || rec.pendingResolved > 0) {
            monitoringService.recordReconciliation(rec.reconciledClosed, rec.pendingResolved);
          }
          void monitoringService.emitOpsAlert({
            severity: 'info',
            code: 'WORKER_LOCK_REACQUIRED',
            title: 'Worker recuperado tras caída de PostgreSQL',
            message: `Lock exclusivo readquirido y posiciones reconciliadas (cerradas=${rec.reconciledClosed}, pending=${rec.pendingResolved}).`,
          });
        }
      }

      // 1. Verificar controles globales en caliente (motor de riesgo y módulo worker)
      if (isPausedByRiskSync()) {
        return;
      }
      const workerModuleOn = await isModuleEnabled('worker').catch(() => true);
      if (!workerModuleOn) {
        return;
      }

      // 2. Validar usuarios elegibles según rol, bloqueo y suscripción/plan activo
      const adminOnly = process.env.ADMIN_ONLY_TRADING === 'true';
      const candidateUsers = await User.findAll({
        where: adminOnly
          ? { role: { [Op.in]: ['admin', 'superadmin'] }, blocked: false }
          : { blocked: false },
        attributes: ['id', 'role', 'plan'],
      });

      const eligibleUserIds = candidateUsers
        .filter((u) => hasCapability(u.role, u.plan, 'strategies_auto'))
        .map((u) => u.id);
      const eligibleSet = new Set(eligibleUserIds);

      // 3. Cargar TODAS las estrategias marcadas activas y desactivar las de usuarios sin plan/bloqueados
      const allActiveStrategies = await Strategy.findAll({ where: { isActive: true } });
      const strategies: Strategy[] = [];

      for (const strat of allActiveStrategies) {
        if (!eligibleSet.has(strat.userId)) {
          workerLogger.warn(
            `[24/7][Plan] Estrategia #${strat.id} (${strat.name}) de user=${strat.userId} detenida: suscripción vencida/cancelada o usuario sin permiso.`
          );
          await this.pauseStrategy(strat.id).catch(async () => {
            await strat.update({ isActive: false }).catch(() => {});
            this.states.delete(strat.id);
          });
          continue;
        }
        strategies.push(strat);
      }

      // 4. Si no hay conexión WS pero sí estrategias activas, forzar re-suscripción
      if (strategies.length > 0 && !binanceWs.isConnected() && this.subscribedSymbols.size > 0) {
        this.subscribedSymbols.clear();
      }

      for (const strategy of strategies) {
        if (this.enforceAdvisoryLock && !isWorkerLockHeld()) {
          workerLogger.error(
            `[24/7][WorkerLock] Lock perdido en mitad del ciclo; deteniendo evaluación inmediatamente antes de estrategia #${strategy.id}.`
          );
          break;
        }
        try {
          await this.runner.processStrategy(
            strategy,
            this.states,
            this.errors,
            (sym, int) => this.ensureSubscribed(sym, int)
          );
        } catch (err: unknown) {
          const text = errorText(err);
          workerLogger.error(`Error en estrategia ${strategy.id} (${strategy.name}): ${text}`);
          this.errors.push(`Strategy ${strategy.id}: ${text}`);
          if (this.errors.length > 100) this.errors = this.errors.slice(-50);
        }
      }

      // 5. Reconciliación periódica con brokers reales (cada 2 ciclos ~60s)
      const reconcileEvery = Math.max(1, parseInt(process.env.WORKER_RECONCILE_CYCLES || '2', 10));
      if (this.cycleCount % reconcileEvery === 0) {
        const rec = await this.reconciler.reconcileAllOpenTrades(tradingEngine, this.states);
        if (rec.reconciledClosed > 0 || rec.pendingResolved > 0) {
          monitoringService.recordReconciliation(rec.reconciledClosed, rec.pendingResolved);
        }
      }

      await this.reconciler.cleanupClosedStates(
        this.states,
        strategies.map((s) => s.id)
      );
      const durationMs = Date.now() - cycleStartedAt;
      monitoringService.recordWorkerCycle(durationMs);
      const snap = monitoringService.getSnapshot();
      void writeWorkerHeartbeat({
        startedAt: new Date(this.startTime || Date.now()).toISOString(),
        lastCycleAt: this.lastCycleAt || new Date().toISOString(),
        cycleCount: this.cycleCount,
        cycleDurationMs: durationMs,
        activeStrategies: this.states.size,
        openPositions: [...this.states.values()].filter((s) => s.inPosition).length,
        wsConnected: binanceWs.isConnected(),
        lastBackupAt: snap.backup.lastBackupAt,
        lastBackupStatus: snap.backup.lastBackupStatus,
      });
      if (this.cycleCount === 1 || this.cycleCount % 10 === 0) {
        recordStabilityEvent({
          type: 'worker.cycle',
          ok: true,
          message: `Ciclo #${this.cycleCount} completado en ${durationMs}ms`,
          meta: { activeStrategies: this.states.size, openPositions: [...this.states.values()].filter((s) => s.inPosition).length },
        });
      }
    } catch (err: unknown) {
      const text = errorText(err);
      workerLogger.error(`Error general en ciclo 24/7: ${text}`);
      monitoringService.recordWorkerError(text);
      if (text && text !== 'Error sin mensaje') {
        this.errors.push(`Cycle: ${text}`);
        if (this.errors.length > 100) this.errors = this.errors.slice(-50);
      }
    } finally {
      this.cycleInProgress = false;
    }
  }

  private async ensureSubscribed(symbol: string, interval: string): Promise<void> {
    const subKey = `${symbol}_${interval}`;
    if (this.subscribedSymbols.has(subKey)) return;
    await binanceWs.subscribe(symbol, interval);
    this.subscribedSymbols.add(subKey);
    workerLogger.info(`Suscrito a ${symbol} ${interval}`);
  }

  private onKlineClosed(_kline: WsKline): void {
    // kline event hook
  }
}
