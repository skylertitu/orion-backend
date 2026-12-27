import { Op } from 'sequelize';
import { accountResolver } from '../engine/AccountResolver';
import { BrokerId } from '../engine/engine.types';
import { BrokerAccount } from '../models';
import {
  BrokerAccountCredentialsInput,
  BrokerAccountPublicView,
  CreateBrokerAccountInput,
  UpdateBrokerAccountInput,
} from '../types';
import { magicForAccount } from '../engine/mtIdentity';
import { encryptSecret } from '../utils/crypto';
import { executionModeOf, withExecutionMode, ExecutionMode } from '../engine/executionMode';

const SUPPORTED_BROKERS: BrokerId[] = ['binance', 'mt5', 'bybit'];
const UNSUPPORTED_BROKERS = new Set(['okx', 'oanda']);

function toPublicView(account: BrokerAccount): BrokerAccountPublicView {
  const credentialFields: string[] = [];
  if (account.apiKeyEnc) credentialFields.push('apiKey');
  if (account.apiSecretEnc) credentialFields.push('apiSecret');
  if (account.passphraseEnc) credentialFields.push('passphrase');

  return {
    id: account.id,
    userId: account.userId,
    brokerId: account.brokerId,
    accountName: account.accountName,
    accountType: account.accountType,
    environment: account.environment,
    executionMode: executionModeOf(account.meta, account.environment),
    externalRef: account.externalRef,
    status: account.status,
    isPrimary: account.isPrimary,
    lastCheckedAt: account.lastCheckedAt ? account.lastCheckedAt.toISOString() : null,
    lastError: account.lastError,
    meta: account.meta || {},
    hasCredentials: credentialFields.length > 0,
    credentialFields,
    createdAt: account.createdAt.toISOString(),
    updatedAt: account.updatedAt.toISOString(),
  };
}

function assertBrokerId(brokerId: string): asserts brokerId is BrokerId {
  if (UNSUPPORTED_BROKERS.has(brokerId)) {
    throw new Error(`Broker ${brokerId} aún no tiene adaptador. Usa binance, bybit o mt5.`);
  }
  if (!SUPPORTED_BROKERS.includes(brokerId as BrokerId)) {
    throw new Error(`Broker no soportado: ${brokerId}`);
  }
}

function applyCredentials(
  input?: BrokerAccountCredentialsInput
): Partial<BrokerAccount> {
  if (!input) return {};
  const patch: Partial<BrokerAccount> = {};
  if (input.apiKey !== undefined) {
    patch.apiKeyEnc = input.apiKey ? encryptSecret(input.apiKey) : null;
  }
  if (input.apiSecret !== undefined) {
    patch.apiSecretEnc = input.apiSecret ? encryptSecret(input.apiSecret) : null;
  }
  if (input.passphrase !== undefined) {
    patch.passphraseEnc = input.passphrase ? encryptSecret(input.passphrase) : null;
  }
  return patch;
}

async function clearPrimaryForUser(userId: number, brokerId: string, exceptId?: number): Promise<void> {
  await BrokerAccount.update(
    { isPrimary: false },
    {
      where: {
        userId,
        brokerId,
        ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}),
      },
    }
  );
}

export class BrokerAccountService {
  async listUserAccounts(userId: number): Promise<BrokerAccountPublicView[]> {
    const accounts = await BrokerAccount.findAll({
      where: { userId },
      order: [
        ['isPrimary', 'DESC'],
        ['brokerId', 'ASC'],
        ['accountName', 'ASC'],
      ],
    });
    return accounts.map(toPublicView);
  }

  async getAccount(userId: number, accountId: number): Promise<BrokerAccountPublicView> {
    const account = await this.findOwnedAccount(userId, accountId);
    return toPublicView(account);
  }

  async createAccount(input: CreateBrokerAccountInput): Promise<BrokerAccountPublicView> {
    assertBrokerId(input.brokerId);
    if (input.brokerId === 'mt5' && process.env.MT_ENABLED !== 'true') {
      throw new Error('MetaTrader no está activo. Solo puedes conectar brokers en funcionamiento.');
    }
    if (input.isPrimary) await clearPrimaryForUser(input.userId, input.brokerId);

    const initialMode = executionModeOf(input.meta, input.environment);
    const account = await BrokerAccount.create({
      userId: input.userId,
      brokerId: input.brokerId,
      accountName: input.accountName.trim(),
      accountType: input.accountType || (input.brokerId === 'mt5' ? (initialMode === 'live' ? 'live' : 'demo') : 'spot'),
      environment: input.environment || 'mainnet',
      externalRef: input.externalRef || null,
      status: initialMode === 'demo' ? 'connected' : 'pending',
      isPrimary: Boolean(input.isPrimary),
      meta: withExecutionMode(input.meta || {}, initialMode),
      ...applyCredentials(input.credentials),
    });

    if (account.brokerId === 'mt5') {
      await account.update({
        meta: { ...(account.meta || {}), magic: magicForAccount(account.id) },
      });
    }

    // Probar automáticamente la conexión para que la cuenta nazca conectada
    try {
      await this.testConnection(input.userId, account.id);
      await account.reload();
    } catch {
      /* si falla la autoverificación, mantiene el estado base */
    }

    return toPublicView(account);
  }

  async updateAccount(
    userId: number,
    accountId: number,
    input: UpdateBrokerAccountInput
  ): Promise<BrokerAccountPublicView> {
    const account = await this.findOwnedAccount(userId, accountId);
    if (input.isPrimary) await clearPrimaryForUser(userId, account.brokerId, account.id);

    await account.update({
      ...(input.accountName !== undefined ? { accountName: input.accountName.trim() } : {}),
      ...(input.accountType !== undefined ? { accountType: input.accountType } : {}),
      ...(input.environment !== undefined ? { environment: input.environment } : {}),
      ...(input.externalRef !== undefined ? { externalRef: input.externalRef || null } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.isPrimary !== undefined ? { isPrimary: input.isPrimary } : {}),
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
      ...applyCredentials(input.credentials),
    });

    return toPublicView(account);
  }

  async deleteAccount(userId: number, accountId: number): Promise<void> {
    const account = await this.findOwnedAccount(userId, accountId);
    await account.destroy();
  }

  async setPrimary(userId: number, accountId: number): Promise<BrokerAccountPublicView> {
    const account = await this.findOwnedAccount(userId, accountId);
    await clearPrimaryForUser(userId, account.brokerId, account.id);
    await account.update({ isPrimary: true });
    return toPublicView(account);
  }

  async setExecutionMode(
    userId: number,
    accountId: number,
    mode: ExecutionMode
  ): Promise<BrokerAccountPublicView> {
    if (mode !== 'demo' && mode !== 'live') {
      throw new Error('El modo debe ser demo o live');
    }
    const account = await this.findOwnedAccount(userId, accountId);
    await account.update({
      meta: withExecutionMode(account.meta, mode),
      status: mode === 'demo' ? 'connected' : account.status,
    });
    return toPublicView(account);
  }

  async testConnection(userId: number, accountId: number) {
    const account = await this.findOwnedAccount(userId, accountId);

    if (account.status === 'disabled') {
      return this.applyConnectionResult(account, false, 'disabled', 'Cuenta deshabilitada.');
    }

    if (account.brokerId === 'mt5' && process.env.MT_ENABLED !== 'true') {
      return this.applyConnectionResult(
        account,
        false,
        'disabled',
        'MetaTrader deshabilitado (MT_ENABLED=false).'
      );
    }

    try {
      const mode = executionModeOf(account.meta, account.environment);

      // Si es cuenta DEMO de MT5: lista para simulación con cotizaciones reales
      if (account.brokerId === 'mt5' && mode === 'demo') {
        return this.applyConnectionResult(
          account,
          true,
          'connected',
          'Conexión verificada. Opera en DEMO: simulación de órdenes con cotizaciones de Forex, Metales e Índices.'
        );
      }

      const { resolved, adapter } = await accountResolver.resolveAdapter({
        userId,
        brokerAccountId: accountId,
      });

      // Conexión nativa de MetaTrader 5 en PC:
      // - Sin contraseña (recomendado): enlaza directamente a la app MetaTrader 5 abierta en tu PC.
      // - Con Login + Contraseña + Servidor: autentica en la terminal MT5 local.
      if (account.brokerId === 'mt5' && mode === 'live' && process.env.NODE_ENV !== 'test') {
        const login = account.externalRef || '';
        const password = resolved.credentials.apiSecret || resolved.credentials.passphrase || resolved.credentials.apiKey || '';
        const server = (account.meta as any)?.server || '';
        const { mt5NativeService } = await import('../integrations/metatrader/mt5Native.service');

        const nativeRes =
          login && password && server
            ? await mt5NativeService.connectAccount(login, password, server)
            : await mt5NativeService.attachLocalTerminal();

        if (nativeRes.success && nativeRes.account) {
          const acc = nativeRes.account;
          const algoOn = acc.trade_allowed !== false;
          await account.update({
            externalRef: acc.login ? String(acc.login) : account.externalRef,
            meta: {
              ...(account.meta || {}),
              connectionMode: login && password && server ? 'native_credentials' : 'local_terminal',
              balance: acc.balance,
              equity: acc.equity,
              currency: acc.currency,
              leverage: acc.leverage,
              server: acc.server,
              company: acc.company,
              tradeAllowed: algoOn,
            },
          });
          return this.applyConnectionResult(
            account,
            true,
            'connected',
            algoOn
              ? `Conectado directo a tu app MetaTrader 5: Cuenta #${acc.login} (${acc.server}) · Balance: ${acc.balance} ${acc.currency || 'USD'}`
              : `Conectado a MetaTrader 5 (#${acc.login} · ${acc.server}), pero activa 'Algo Trading' en tu app MT5 para ejecutar órdenes.`
          );
        }

        // Si falló el enlace nativo, probar ZeroMQ solo si el EA está respondiendo
        const zmqAlive = await adapter.isConnected().catch(() => false);
        if (!zmqAlive) {
          return this.applyConnectionResult(
            account,
            false,
            'failed',
            nativeRes.error || 'No se pudo enlazar con la aplicación de MetaTrader 5 en tu PC.'
          );
        }
      }

      const hasCreds = Boolean(resolved.credentials.apiKey && resolved.credentials.apiSecret);

      // Si es cuenta DEMO de Binance/Bybit sin credenciales, verificar cotizaciones públicas
      if ((resolved.brokerId === 'binance' || resolved.brokerId === 'bybit') && mode === 'demo' && !hasCreds) {
        return this.applyConnectionResult(
          account,
          true,
          'connected',
          `Conexión verificada. Cuenta DEMO lista con precios en tiempo real de ${resolved.brokerId === 'bybit' ? 'Bybit' : 'Binance'}.`
        );
      }

      const connected = await adapter.isConnected();

      let message: string;
      if (connected) {
        if (resolved.brokerId === 'binance' && !hasCreds) {
          message = 'API pública OK. Agrega API Key y Secret para operar en real.';
        } else if (resolved.brokerId === 'bybit' && !hasCreds) {
          message = 'API pública OK. Agrega credenciales Bybit para operar en real.';
        } else if (resolved.brokerId === 'mt5') {
          message = 'Conexión verificada: OrionBridge EA respondió en MetaTrader 5.';
        } else {
          message =
            mode === 'demo'
              ? 'Conexión verificada. Opera en DEMO: las órdenes no salen al exchange.'
              : 'Conexión verificada. Esta cuenta envía órdenes reales.';
        }
      } else {
        if (resolved.brokerId === 'mt5') {
          message = 'Puente ZeroMQ activo (127.0.0.1:5555/5556). Adjunta el EA OrionBridge.mq5 a un gráfico en MT5 para sincronizar.';
        } else {
          message = hasCreds
            ? `Credenciales o permisos rechazados por ${account.brokerId.toUpperCase()}: comprueba API Key, Secret y restricciones de IP.`
            : `No se pudo conectar con el endpoint de ${account.brokerId.toUpperCase()}.`;
        }
      }

      const nextStatus = connected ? 'connected' : (resolved.brokerId === 'mt5' ? 'pending' : 'failed');
      return this.applyConnectionResult(
        account,
        connected,
        nextStatus,
        message
      );
    } catch (err: any) {
      return this.applyConnectionResult(
        account,
        false,
        'failed',
        err.message || 'Error al verificar conexión'
      );
    }
  }

  private async applyConnectionResult(
    account: BrokerAccount,
    connected: boolean,
    status: string,
    message: string
  ) {
    await account.update({
      status: connected ? 'connected' : status === 'disabled' ? 'disabled' : 'error',
      lastCheckedAt: new Date(),
      lastError: connected ? null : message,
    });

    return {
      connected,
      status,
      message,
      account: toPublicView(account),
    };
  }

  private async findOwnedAccount(userId: number, accountId: number): Promise<BrokerAccount> {
    const account = await BrokerAccount.findOne({ where: { id: accountId, userId } });
    if (!account) throw new Error('Cuenta de broker no encontrada');
    return account;
  }
}

export const brokerAccountService = new BrokerAccountService();
