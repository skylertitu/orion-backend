import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';

jest.mock('../config/firebase', () => ({
  initFirebaseAdmin: jest.fn(),
  isFirebaseAdminReady: () => false,
  isFirebaseAuthReady: () => false,
}));

jest.mock('../integrations/metatrader/mt5Native.service', () => ({
  mt5NativeService: {
    ping: jest.fn().mockResolvedValue(true),
    getStatus: jest.fn().mockResolvedValue({
      connected: true,
      sidecarRunning: true,
      account: { login: 999888, server: 'ICMarkets-Live01', trade_mode: 2 },
    }),
    executeOrder: jest.fn(),
  },
}));

import { resolveDirectLockUrl } from '../services/workerLock.service';
import { BinanceAdapter } from './adapters/BinanceAdapter';
import { BybitAdapter } from './adapters/BybitAdapter';
import { MT5Adapter } from './adapters/MT5Adapter';
import { IndependentWatchdog } from '../watchdog';
import { monitoringService } from '../services/monitoring.service';
import { replicateBackupExternally } from '../db/backup';

describe('Etapa 3.2 — Guardias de Pre-Despliegue, Watchdog Independiente y Backups Externos', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    monitoringService.resetForTest();
  });

  test('resolveDirectLockUrl prioriza DATABASE_DIRECT_URL y deriva host directo en Neon (-pooler)', () => {
    expect(
      resolveDirectLockUrl({
        DATABASE_DIRECT_URL: 'postgresql://u:p@direct.example.com:5432/orion',
        DATABASE_URL: 'postgresql://u:p@ep-abc-pooler.us-east-1.aws.neon.tech/orion',
      } as NodeJS.ProcessEnv)
    ).toBe('postgresql://u:p@direct.example.com:5432/orion');

    expect(
      resolveDirectLockUrl({
        DATABASE_URL: 'postgresql://u:p@ep-abc-pooler.us-east-1.aws.neon.tech/orion?sslmode=require',
      } as NodeJS.ProcessEnv)
    ).toBe('postgresql://u:p@ep-abc.us-east-1.aws.neon.tech/orion?sslmode=require');
  });

  test('BinanceAdapter, BybitAdapter y MT5Adapter bloquean cuentas reales/mainnet en ORION_ENV=staging', async () => {
    process.env.ORION_ENV = 'staging';
    process.env.PAPER_TRADING = 'true';

    const binanceMainnet = new BinanceAdapter({
      apiKey: 'fake_mainnet_key',
      apiSecret: 'fake_mainnet_secret',
      environment: 'mainnet',
    });
    const bRes = await binanceMainnet.executeOrder({
      broker: 'binance',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.001,
    });
    expect(bRes.success).toBe(false);
    expect(bRes.error).toMatch(/Bloqueo de seguridad staging\/paper/i);

    const bybitMainnet = new BybitAdapter({
      apiKey: 'fake_mainnet_key',
      apiSecret: 'fake_mainnet_secret',
      environment: 'mainnet',
    });
    const yRes = await bybitMainnet.executeOrder({
      broker: 'bybit',
      symbol: 'BTCUSDT',
      side: 'buy',
      quantity: 0.001,
    });
    expect(yRes.success).toBe(false);
    expect(yRes.error).toMatch(/Bloqueo de seguridad staging\/paper/i);

    const mt5Live = new MT5Adapter({
      userId: 1,
      accountId: 10,
      expectedLogin: '999888',
      expectedServer: 'ICMarkets-Live01',
    });
    const mRes = await mt5Live.executeOrder({
      broker: 'mt5',
      symbol: 'EURUSD',
      side: 'buy',
      lot: 0.01,
    });
    expect(mRes.success).toBe(false);
    expect(mRes.error).toMatch(/no es Demo/i);
  });

  test('IndependentWatchdog detecta caída y recuperación de orion-api vía HTTP real', async () => {
    let healthy = false;
    const server = http.createServer((_req, res) => {
      res.statusCode = healthy ? 200 : 503;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: healthy }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const healthUrl = `http://127.0.0.1:${addr.port}/api/health`;

    const checkSpy = jest
      .spyOn(monitoringService, 'checkCrossProcessWorkerHeartbeat')
      .mockResolvedValue({ stalled: false, ageMs: 1200, heartbeat: null });

    try {
      const wd = new IndependentWatchdog({
        apiHealthUrl: healthUrl,
        checkIntervalMs: 10_000,
        maxWorkerSilenceMs: 60_000,
      });

      const r1 = await wd.probeOnce();
      expect(r1.apiHealthy).toBe(false);
      expect(r1.apiStatusCode).toBe(503);
      expect(monitoringService.getSnapshot().recentAlerts.some((a) => a.code === 'API_DOWN')).toBe(true);

      healthy = true;
      const r2 = await wd.probeOnce();
      expect(r2.apiHealthy).toBe(true);
      expect(r2.apiStatusCode).toBe(200);
      expect(monitoringService.getSnapshot().recentAlerts.some((a) => a.code === 'API_RECOVERED')).toBe(true);
    } finally {
      checkSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('replicateBackupExternally replica a BACKUP_MIRROR_DIR y sube con firma AWS SigV4 a endpoint S3 HTTP', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-ext-backup-'));
    const srcFile = path.join(tmpRoot, 'backup_test.orion.enc');
    const mirrorDir = path.join(tmpRoot, 'mirror');
    const payloadContent = JSON.stringify({ format: 'orion-encrypted-backup-v1', cipherText: 'abc' });
    fs.writeFileSync(srcFile, payloadContent, 'utf-8');

    let receivedAuth = '';
    let receivedUrl = '';
    let receivedBody = '';
    const s3Stub = http.createServer((req, res) => {
      receivedAuth = String(req.headers['authorization'] || '');
      receivedUrl = String(req.url || '');
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        receivedBody = Buffer.concat(chunks).toString('utf-8');
        res.statusCode = 200;
        res.end('OK');
      });
    });

    await new Promise<void>((resolve) => s3Stub.listen(0, '127.0.0.1', () => resolve()));
    const addr = s3Stub.address() as { port: number };

    try {
      const rep = await replicateBackupExternally(srcFile, {
        ...process.env,
        BACKUP_MIRROR_DIR: mirrorDir,
        BACKUP_S3_ENDPOINT: `http://127.0.0.1:${addr.port}`,
        BACKUP_S3_BUCKET: 'orion-staging',
        BACKUP_S3_REGION: 'auto',
        BACKUP_S3_ACCESS_KEY_ID: 'TEST_KEY_ID',
        BACKUP_S3_SECRET_ACCESS_KEY: 'TEST_SECRET_KEY',
        BACKUP_S3_PREFIX: 'nightly',
      } as NodeJS.ProcessEnv);

      expect(rep.configured).toBe(true);
      expect(rep.mirrorCopied).toBe(true);
      expect(rep.s3Uploaded).toBe(true);
      expect(rep.errors).toHaveLength(0);
      expect(fs.existsSync(path.join(mirrorDir, 'backup_test.orion.enc'))).toBe(true);
      expect(receivedUrl).toBe('/orion-staging/nightly/backup_test.orion.enc');
      expect(receivedAuth).toMatch(/^AWS4-HMAC-SHA256 Credential=TEST_KEY_ID\//);
      expect(receivedBody).toBe(payloadContent);
    } finally {
      await new Promise<void>((resolve) => s3Stub.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
