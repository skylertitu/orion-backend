import './config/loadEnv';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import sequelize from './config/database';
import { cleanupOrphanTables } from './config/cleanupDatabase';
import { initFirebaseAdmin } from './config/firebase';
import './models';
import { runMigrations } from './db/migrator';
import routes from './routes';
import { metatraderService } from './integrations/metatrader/mt.service';
import { mt5NativeService } from './integrations/metatrader/mt5Native.service';
import { registerDefaultIntegrations } from './integrations';
import { tradingEngine } from './engine/TradingEngine';
import { BinanceAdapter } from './engine/adapters/BinanceAdapter';
import { BybitAdapter } from './engine/adapters/BybitAdapter';
import { MT5Adapter } from './engine/adapters/MT5Adapter';
import { TradingWorker } from './engine/TradingWorker';
import workerRoutes, { setWorkerInstance } from './routes/worker.routes';
import { logger } from './utils/logger';
import { ensureBootstrapAdmin } from './utils/roles';
import { ensureSystemControls, isModuleEnabled } from './services/systemControl.service';
import { ensureRiskSettings, isPausedByRiskSync } from './services/risk.service';
import { monitoringService } from './services/monitoring.service';
import { assertEnvironmentIsolation } from './config/environmentGuard';
import {
  tryAcquireAdvisoryLock,
  releaseAdvisoryLock,
  WORKER_ADVISORY_LOCK_KEY,
} from './services/workerLock.service';
import { setupMarketWs } from './routes/marketWs';
import { stripeWebhook } from './controllers/billing.controller';
import { globalApiLimiter } from './middlewares/rateLimiter';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3008;

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
    },
  },
  referrerPolicy: { policy: 'same-origin' },
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
}));
const corsOrigins = (process.env.CORS_ORIGIN || 'http://localhost:3000')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);
app.use(cors({
  origin: corsOrigins.length === 1 ? corsOrigins[0] : corsOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    if (res.statusCode < 400) return;
    if (req.originalUrl.startsWith('/api/docs')) return;
    logger.warn(`[http] ${req.method} ${req.originalUrl} → ${res.statusCode} (${Date.now() - started}ms)`);
  });
  next();
});

// Stripe webhook needs raw body (before express.json)
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), stripeWebhook);

app.use(express.json({
  limit: '400kb',
  verify: (req: any, _res, buf) => {
    req.rawBody = buf.toString('utf8');
  },
}));
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ success: false, error: 'JSON inválido' });
  }
  return next(err);
});
if (process.env.NODE_ENV !== 'production' && process.env.ENABLE_SWAGGER === 'true') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const swaggerUi = require('swagger-ui-express');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { swaggerSpec } = require('./config/swagger');
    app.use(
      '/api/docs',
      swaggerUi.serve,
      swaggerUi.setup(swaggerSpec, { swaggerOptions: { persistAuthorization: true } }),
    );
    app.get('/api/docs.json', (_req, res) => res.json(swaggerSpec));
  } catch (err: any) {
    logger.warn(`[Swagger] Omitido (dependencia dev no instalada): ${err?.message || err}`);
  }
}

// Rutas API v1 (nuevo contrato)
app.use('/api/v1', globalApiLimiter, routes);
app.use('/api/v1/worker', globalApiLimiter, workerRoutes);

// Rutas heredadas /api (retrocompatibilidad)
app.use('/api', globalApiLimiter, routes);
app.use('/api/worker', globalApiLimiter, workerRoutes);

const workerCycleSeconds = parseInt(process.env.WORKER_CYCLE_SECONDS || '30', 10);
const tradingWorker = new TradingWorker(workerCycleSeconds, {
  enforceAdvisoryLock: process.env.WORKER_STANDALONE !== 'true',
});
setWorkerInstance(tradingWorker);

const start = async () => {
  try {
    const envStatus = assertEnvironmentIsolation();
    logger.info(
      `[EnvGuard] stage=${envStatus.stage} paperTrading=${envStatus.paperTrading} realTradingAllowed=${envStatus.realTradingAllowed}`
    );
    await sequelize.authenticate();
    logger.info('Database connected successfully');
    if (process.env.CLEANUP_ORPHAN_TABLES === 'true') {
      await cleanupOrphanTables();
    }
    await runMigrations();
    logger.info('Database schema and migrations synchronized');
    await ensureBootstrapAdmin();
    await ensureSystemControls();
    await ensureRiskSettings();
    await initFirebaseAdmin();

    tradingEngine.register(new BinanceAdapter());
    tradingEngine.register(new MT5Adapter());
    tradingEngine.register(new BybitAdapter());
    registerDefaultIntegrations();

    const server = app.listen(PORT, () => {
      logger.info(`Server running on port ${PORT}`);
      setupMarketWs(server);

      if (process.env.WORKER_STANDALONE === 'true') {
        logger.info('[TradingWorker] Modo autónomo activado (WORKER_STANDALONE=true). Activando watchdog cross-process desde orion-api.');
        monitoringService.startExternalWorkerWatchdog(workerCycleSeconds * 1000);
      } else if (process.env.WORKER_ENABLED !== 'false') {
        void tryAcquireAdvisoryLock(WORKER_ADVISORY_LOCK_KEY).then((locked) => {
          if (!locked) {
            logger.warn('[TradingWorker] Ya existe otro worker líder en PostgreSQL; se omite arranque embebido para evitar duplicados.');
            monitoringService.startExternalWorkerWatchdog(workerCycleSeconds * 1000);
            return;
          }
          tradingWorker.start();
          void isModuleEnabled('worker').then((flagOn) => {
            if (!flagOn || isPausedByRiskSync()) {
              logger.info('[TradingWorker] Puente 24/7 en vigilancia (módulo worker deshabilitado o pausado por riesgo; retomará automáticamente al reactivarse)');
            }
          });
        });
      } else {
        logger.info('[TradingWorker] Deshabilitado por WORKER_ENABLED=false');
      }

      if (process.env.MT_ENABLED === 'true') {
        void metatraderService.connect();
      } else {
        logger.info('[MetaTrader] Deshabilitado (MT_ENABLED=false)');
      }
    });

    const gracefulShutdown = (signal: string) => {
      logger.info(`[Server] Recibida señal ${signal}. Cerrando servicios ordenadamente...`);
      try {
        monitoringService.stopWatchdog();
        if (tradingWorker) {
          tradingWorker.stop();
        }
        void releaseAdvisoryLock(WORKER_ADVISORY_LOCK_KEY);
        if (process.env.MT_ENABLED === 'true') {
          metatraderService.disconnect();
        }
        mt5NativeService.stopSidecar();
      } catch (err: any) {
        logger.warn(`[Server] Error al detener worker/MT5: ${err?.message}`);
      }

      server.close(async () => {
        logger.info('[Server] Servidor HTTP detenido.');
        try {
          await sequelize.close();
          logger.info('[Database] Conexiones de base de datos liberadas.');
        } catch (dbErr: any) {
          logger.error(`[Database] Error al cerrar pool de Sequelize: ${dbErr?.message}`);
        }
        process.exit(0);
      });

      setTimeout(() => {
        logger.warn('[Server] Forzando cierre del proceso tras timeout de shutdown.');
        process.exit(1);
      }, 10000).unref();
    };

    process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.once('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('unhandledRejection', (reason) => {
      logger.error(`[Server 24/7] UnhandledRejection capturado: ${reason}`);
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        logger.error(`[Server] El puerto ${PORT} ya está en uso. Cierra la otra instancia del backend (pnpm run start:dev) y vuelve a intentar.`);
      } else {
        logger.error(`[Server] ${err.message}`);
      }
      process.exit(1);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Unable to connect to database: ${message}`);
    if (process.env.DATABASE_URL?.includes('neon.tech')) {
      logger.error(
        '[Database] Si Neon falla por red, verifica que el compute no esté suspendido en el dashboard de Neon.'
      );
    }
    if (process.env.DATABASE_URL?.includes('render.com') || process.env.DATABASE_URL?.includes('dpg-')) {
      logger.error(
        '[Database] Usa Internal Database URL en orion-backend → Environment. El Postgres de Render exige SSL (ya va activado).'
      );
    }
    process.exit(1);
  }
};

start();

export default app;
