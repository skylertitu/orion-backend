import type { MigrationFn } from 'umzug';
import { DataTypes, type QueryInterface } from 'sequelize';

export const up: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  // 1. Permitir signals.strategyId NULL para señales externas (TradingView / manual / Lucy)
  try {
    const signalsTable = await qi.describeTable('signals');
    if (signalsTable.strategyId && signalsTable.strategyId.allowNull === false) {
      await qi.changeColumn('signals', 'strategyId', {
        type: DataTypes.INTEGER,
        allowNull: true,
      });
    }
  } catch {
    // Si la tabla aún no existe, el sync inicial la crea con allowNull: true
  }

  // 2. Asegurar columnas de bloqueo en users
  try {
    const userTable = await qi.describeTable('users');
    if (!userTable.blockedReason) {
      await qi.addColumn('users', 'blockedReason', {
        type: DataTypes.STRING(255),
        allowNull: true,
      });
    }
    if (!userTable.blockedAt) {
      await qi.addColumn('users', 'blockedAt', {
        type: DataTypes.DATE,
        allowNull: true,
      });
    }
  } catch {
    // Ignorar si users aún no existe
  }
};

export const down: MigrationFn<QueryInterface> = async () => {
  // No revertimos columnas de seguridad ni nulabilidad de signals para no perder registros externos
};
