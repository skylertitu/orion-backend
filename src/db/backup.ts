import fs from 'fs';
import path from 'path';
import '../config/loadEnv';
import sequelize from '../config/database';
import { logger } from '../utils/logger';

const BACKUP_DIR = path.resolve(__dirname, '../../backups');

export const TABLES_TO_BACKUP = [
  'users',
  'broker_accounts',
  'strategies',
  'signals',
  'trades',
  'indicators',
  'indicator_blocks',
  'wallets',
  'wallet_nonces',
  'wallet_transfers',
  'plan_requests',
  'risk_settings',
  'system_controls',
  'integration_secrets',
  'SequelizeMeta',
] as const;

const TABLE_PK_MAP: Record<string, string> = {
  indicator_blocks: 'sourceHash',
  SequelizeMeta: 'name',
};

export function primaryKeyForTable(table: string): string {
  return TABLE_PK_MAP[table] || 'id';
}

export async function createDatabaseBackup(): Promise<string> {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `backup_${timestamp}.json`;
  const filepath = path.join(BACKUP_DIR, filename);

  const backupData: Record<string, unknown[]> = {};

  for (const table of TABLES_TO_BACKUP) {
    try {
      const [rows] = await sequelize.query(`SELECT * FROM "${table}"`);
      backupData[table] = rows as unknown[];
      logger.info(`[db:backup] Tabla "${table}": ${(rows as unknown[]).length} registros respaldados.`);
    } catch (err: any) {
      logger.warn(`[db:backup] No se pudo respaldar tabla "${table}" (quizás no existe aún): ${err.message}`);
    }
  }

  const payload = {
    createdAt: new Date().toISOString(),
    databaseUrl: process.env.DATABASE_URL ? '[REDACTED]' : undefined,
    tables: backupData,
  };

  fs.writeFileSync(filepath, JSON.stringify(payload, null, 2), 'utf-8');
  logger.info(`[db:backup] Respaldo completado exitosamente en: ${filepath}`);
  return filepath;
}

export async function restoreDatabaseBackup(filepath: string): Promise<void> {
  if (!fs.existsSync(filepath)) {
    throw new Error(`Archivo de respaldo no encontrado: ${filepath}`);
  }

  const content = fs.readFileSync(filepath, 'utf-8');
  const backup = JSON.parse(content);
  const tables = backup.tables || {};

  logger.info(`[db:restore] Restaurando datos desde: ${filepath}`);

  for (const [table, rows] of Object.entries(tables)) {
    if (!Array.isArray(rows) || rows.length === 0) continue;

    logger.info(`[db:restore] Restaurando ${rows.length} registros en "${table}"...`);
    const pkCol = primaryKeyForTable(table);
    for (const row of rows as Record<string, unknown>[]) {
      const keys = Object.keys(row);
      const values = Object.values(row);
      const cols = keys.map((k) => `"${k}"`).join(', ');
      const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
      const updateSet = keys.filter((k) => k !== pkCol).map((k) => `"${k}" = EXCLUDED."${k}"`).join(', ');

      const query = updateSet
        ? `INSERT INTO "${table}" (${cols}) VALUES (${placeholders}) ON CONFLICT ("${pkCol}") DO UPDATE SET ${updateSet}`
        : `INSERT INTO "${table}" (${cols}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

      try {
        await sequelize.query(query, { bind: values });
      } catch (err: any) {
        logger.warn(`[db:restore] Error insertando fila en "${table}": ${err.message}`);
      }
    }

    // VAL-05: Sincronizar secuencia SERIAL tras restaurar IDs explícitos (evita colisión duplicate key)
    if (pkCol === 'id' && !['risk_settings', 'system_controls', 'integration_secrets'].includes(table)) {
      try {
        await sequelize.query(
          `SELECT setval(pg_get_serial_sequence('"${table}"', 'id'), COALESCE((SELECT MAX("id") FROM "${table}"), 1), true)`
        );
      } catch (seqErr: any) {
        logger.warn(`[db:restore] No se pudo sincronizar secuencia en "${table}": ${seqErr.message}`);
      }
    }
  }

  logger.info('[db:restore] Restauración finalizada.');
}

async function main() {
  const action = process.argv[2] || 'create';
  try {
    await sequelize.authenticate();
    logger.info('[db:backup] Conectado a la base de datos.');

    if (action === 'restore') {
      const target = process.argv[3];
      if (!target) {
        throw new Error('Debes indicar la ruta del archivo de respaldo: npm run db:restore <ruta_archivo>');
      }
      await restoreDatabaseBackup(target);
    } else {
      await createDatabaseBackup();
    }
  } catch (err: any) {
    logger.error(`[db:backup] Error en operación: ${err.message}`);
    process.exit(1);
  } finally {
    await sequelize.close();
  }
}

if (require.main === module) {
  void main();
}
