jest.mock('../config/firebase', () => ({
  initFirebaseAdmin: jest.fn(),
  isFirebaseAdminReady: () => false,
  isFirebaseAuthReady: () => false,
}));
jest.mock('../services/systemControl.service', () => ({
  isModuleEnabled: jest.fn().mockResolvedValue(true),
  ensureSystemControls: jest.fn().mockResolvedValue(undefined),
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import { TradingWorker } from './TradingWorker';
import { OrderExecutor } from './OrderExecutor';
import { StrategyState } from './StrategyState';
import { tradingEngine } from './TradingEngine';
import { Trade } from '../models';
import * as riskService from '../services/risk.service';
import { monitoringService } from '../services/monitoring.service';
import {
  createEncryptedBackup,
  restoreEncryptedBackup,
  pruneOldBackups,
} from '../db/backup';
import sequelize from '../config/database';

describe('Etapa 3 — Infraestructura 24/7, Backups Cifrados, Watchdog y No-Duplicación tras Reinicio', () => {
  const tmpDirs: string[] = [];

  beforeEach(() => {
    jest.restoreAllMocks();
    monitoringService.resetForTest();
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'stage3-test-encryption-key-32bytes!!';
    process.env.PAPER_TRADING = 'false';
  });

  afterEach(() => {
    monitoringService.resetForTest();
    jest.restoreAllMocks();
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('crea backup cifrado AES-256-GCM sin texto plano, detecta manipulación SHA-256 y aplica retención', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-bkp-'));
    tmpDirs.push(tmpDir);

    jest.spyOn(sequelize, 'query').mockImplementation((sql: any) => {
      if (String(sql).includes('SELECT * FROM "users"')) {
        return Promise.resolve([[{ id: 1, email: 'secret-user@orion.test', password: '$2b$12$fakehash' }]] as any);
      }
      return Promise.resolve([[]] as any);
    });

    // Crear 3 backups cifrados con retención máxima = 2
    const file1 = await createEncryptedBackup(2, tmpDir);
    await new Promise((r) => setTimeout(r, 25));
    const file2 = await createEncryptedBackup(2, tmpDir);
    await new Promise((r) => setTimeout(r, 25));
    const file3 = await createEncryptedBackup(2, tmpDir);

    expect(file3.endsWith('.orion.enc')).toBe(true);
    const rawDisk = fs.readFileSync(file3, 'utf-8');
    // Ningún dato sensible debe quedar en texto plano en disco
    expect(rawDisk).not.toContain('secret-user@orion.test');
    expect(rawDisk).not.toContain('$2b$12$fakehash');
    expect(rawDisk).toContain('orion-encrypted-backup-v1');

    // Retención: el más antiguo (file1) debe haberse eliminado automáticamente
    expect(fs.existsSync(file1)).toBe(false);
    expect(fs.existsSync(file2)).toBe(true);
    expect(fs.existsSync(file3)).toBe(true);

    // Restaurar archivo cifrado válido
    const restoreSpy = jest.spyOn(sequelize, 'query').mockResolvedValue([[]] as any);
    await restoreEncryptedBackup(file3);
    expect(restoreSpy).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO "users"'),
      expect.objectContaining({ bind: [1, 'secret-user@orion.test', '$2b$12$fakehash'] })
    );

    // Manipular checksum -> debe rechazar por integridad SHA-256
    const tamperedPath = path.join(tmpDir, 'tampered.orion.enc');
    const envObj = JSON.parse(rawDisk);
    envObj.sha256 = '0'.repeat(64);
    fs.writeFileSync(tamperedPath, JSON.stringify(envObj), 'utf-8');
    await expect(restoreEncryptedBackup(tamperedPath)).rejects.toThrow('checksum SHA-256');

    // Prune explícito a 1 archivo
    const pruned = pruneOldBackups(1, tmpDir);
    expect(pruned.kept).toBe(1);
    expect(pruned.removed.length).toBeGreaterThanOrEqual(1);
  });

  it('MonitoringService detecta racha de errores y bloqueo (stall) del Worker 24/7 emitiendo alertas críticas', () => {
    monitoringService.recordWorkerCycle(42);
    expect(monitoringService.getSnapshot().worker.cycles).toBe(1);
    expect(monitoringService.getSnapshot().worker.stalled).toBe(false);

    // 3 errores consecutivos -> alerta crítica
    monitoringService.recordWorkerError('ENOTFOUND neon.tech');
    monitoringService.recordWorkerError('ENOTFOUND neon.tech');
    monitoringService.recordWorkerError('ENOTFOUND neon.tech');

    const snap1 = monitoringService.getSnapshot();
    expect(snap1.worker.consecutiveErrors).toBe(3);
    expect(snap1.recentAlerts.some((a) => a.code === 'WORKER_CONSECUTIVE_ERRORS' && a.severity === 'critical')).toBe(true);

    // Simular 5 minutos sin latido -> watchdog dispara WORKER_STALLED
    const futureMs = Date.now() + 5 * 60 * 1000;
    const stalled = monitoringService.checkWorkerStall(90_000, futureMs);
    expect(stalled).toBe(true);
    const snap2 = monitoringService.getSnapshot();
    expect(snap2.worker.stalled).toBe(true);
    expect(snap2.recentAlerts.some((a) => a.code === 'WORKER_STALLED' && a.severity === 'critical')).toBe(true);
  });

  it('Worker tras reinicio restaura su estado abierto y NO duplica órdenes aunque vuelva la señal de entrada', async () => {
    const existingOpenTrade = {
      id: 501,
      userId: 10,
      strategyId: 77,
      brokerAccountId: 5,
      broker: 'mt5',
      symbol: 'EURUSD',
      side: 'buy',
      quantity: null,
      lot: 0.05,
      ticket: 'MT5-OPEN-501',
      status: 'open',
      entryPrice: 1.095,
      openedAt: new Date(Date.now() - 120_000),
      raw: {},
      update: jest.fn().mockResolvedValue(true),
    };

    jest.spyOn(Trade, 'findAll').mockResolvedValue([existingOpenTrade] as any);
    jest.spyOn(tradingEngine, 'getPositionsStrict').mockResolvedValue({
      supportsPositionTickets: true,
      positions: [
        {
          broker: 'mt5',
          ticket: 'MT5-OPEN-501',
          symbol: 'EURUSD',
          side: 'buy',
          lot: 0.05,
          openPrice: 1.095,
          currentPrice: 1.097,
          profit: 10,
        },
      ],
    });

    // Simular reinicio de proceso con nueva instancia limpia de TradingWorker
    const restartedWorker = new TradingWorker(30);
    jest.spyOn(restartedWorker as any, 'runCycle').mockResolvedValue(undefined);
    await (restartedWorker as any).bootstrap();

    const states = (restartedWorker as any).states as Map<number, StrategyState>;
    expect(states.get(77)?.inPosition).toBe(true);
    expect(states.get(77)?.ticket).toBe('MT5-OPEN-501');

    // Si en el siguiente ciclo vuelve a llegar señal BUY para estrategia #77, OrderExecutor NO debe duplicar orden
    const execSpy = jest.spyOn(tradingEngine, 'execute');
    const riskSpy = jest.spyOn(riskService, 'assertCanOpen');
    const executor = new OrderExecutor();
    await executor.openTrade(
      { id: 77, userId: 10, name: 'Bot EURUSD' } as any,
      { broker: 'mt5', symbol: 'EURUSD', quantity: 0.05, brokerAccountId: 5 } as any,
      'buy',
      1.097,
      states,
      []
    );

    expect(riskSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
  });
});
