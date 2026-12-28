// ============================================================
// BinanceAdapter - Binance Spot (CCXT primary, legacy HTTP fallback)
// ============================================================
import type { Exchange } from 'ccxt';
import { IBrokerAdapter } from '../IBrokerAdapter';
import { BrokerId, BrokerPosition, OrderResult, UnifiedOrder } from '../engine.types';
import { binanceService } from '../../services/binance.service';
import { BrokerEnvironment } from '../../types';
import { isCcxtEnabled } from '../ccxt/ccxtConfig';
import { createCcxtExchange } from '../ccxt/ccxtFactory';
import { isPaperTradingForced } from '../executionMode';
import { getOrionStage } from '../../config/environmentGuard';
import {
  ccxtCancelOpenOrdersForSymbol,
  ccxtClosePosition,
  ccxtFetchPrice,
  ccxtListPositions,
  ccxtMarketOrder,
  ccxtPing,
  isAmbiguousNetworkError,
} from '../ccxt/ccxtOps';

export interface BinanceAdapterOptions {
  apiKey?: string;
  apiSecret?: string;
  environment?: BrokerEnvironment;
}

export class BinanceAdapter implements IBrokerAdapter {
  readonly brokerId: BrokerId = 'binance';
  readonly label = 'Binance Spot';

  private apiKey: string;
  private apiSecret: string;
  private readonly baseUrl: string;
  private readonly environment?: BrokerEnvironment;
  private exchange: Exchange | null = null;

  constructor(apiKeyOrOptions: string | BinanceAdapterOptions = '', apiSecret = '') {
    if (typeof apiKeyOrOptions === 'object') {
      this.apiKey = apiKeyOrOptions.apiKey || process.env.BINANCE_API_KEY || '';
      this.apiSecret = apiKeyOrOptions.apiSecret || process.env.BINANCE_API_SECRET || '';
      this.environment = apiKeyOrOptions.environment;
      this.baseUrl =
        apiKeyOrOptions.environment === 'testnet'
          ? 'https://testnet.binance.vision'
          : 'https://api.binance.com';
    } else {
      this.apiKey = apiKeyOrOptions || process.env.BINANCE_API_KEY || '';
      this.apiSecret = apiSecret || process.env.BINANCE_API_SECRET || '';
      this.baseUrl = 'https://api.binance.com';
    }
  }

  private getExchange(): Exchange {
    if (!this.exchange) {
      this.exchange = createCcxtExchange('binance', {
        apiKey: this.apiKey,
        secret: this.apiSecret,
        environment: this.environment,
      });
    }
    return this.exchange;
  }

  async isConnected(): Promise<boolean> {
    const hasCreds = Boolean(this.apiKey && this.apiSecret);
    if (isCcxtEnabled()) {
      try {
        return await ccxtPing(this.getExchange(), hasCreds);
      } catch (err: any) {
        if (hasCreds) {
          return false;
        }
        /* legacy fallback para público */
      }
    }
    try {
      if (hasCreds) {
        const timestamp = Date.now();
        const query = `timestamp=${timestamp}`;
        const signature = await this._sign(query);
        const res = await fetch(`${this.baseUrl}/api/v3/account?${query}&signature=${signature}`, {
          headers: { 'X-MBX-APIKEY': this.apiKey },
        });
        return res.ok;
      }
      await binanceService.getPrice('BTCUSDT');
      return true;
    } catch {
      return false;
    }
  }

  async getPrice(symbol: string): Promise<number> {
    if (isCcxtEnabled()) {
      try {
        return await ccxtFetchPrice(this.getExchange(), symbol);
      } catch {
        /* legacy fallback */
      }
    }
    if (this.baseUrl.includes('testnet')) {
      const normalized = symbol.toUpperCase();
      const res = await fetch(`${this.baseUrl}/api/v3/ticker/price?symbol=${normalized}`);
      if (!res.ok) throw new Error(`Par no disponible en Binance testnet: ${normalized}`);
      const data = (await res.json()) as { price: string };
      return parseFloat(data.price);
    }
    return binanceService.getPrice(symbol);
  }

  async executeOrder(order: UnifiedOrder): Promise<OrderResult> {
    const sideUpper = order.side.toUpperCase() as 'BUY' | 'SELL';
    return this._executeOrder(order, sideUpper);
  }

  async getPositions(): Promise<BrokerPosition[]> {
    if (!this.apiKey) return [];

    if (isCcxtEnabled() && this.apiSecret) {
      try {
        return await ccxtListPositions(this.getExchange(), this.brokerId);
      } catch {
        /* legacy fallback */
      }
    }

    try {
      const timestamp = Date.now();
      const query = `timestamp=${timestamp}`;
      const signature = await this._sign(query);
      const res = await fetch(
        `${this.baseUrl}/api/v3/openOrders?${query}&signature=${signature}`,
        { headers: { 'X-MBX-APIKEY': this.apiKey } }
      );
      if (!res.ok) return [];
      const orders = (await res.json()) as any[];
      return orders.map((o) => ({
        broker: this.brokerId,
        ticket: o.orderId,
        symbol: o.symbol,
        side: o.side.toLowerCase() as 'buy' | 'sell',
        quantity: parseFloat(o.origQty),
        openPrice: parseFloat(o.price),
        currentPrice: parseFloat(o.price),
        profit: 0,
        openTime: new Date(o.time).toISOString(),
        comment: `Binance Order #${o.orderId}`,
      }));
    } catch {
      return [];
    }
  }

  private assertSafeStagingExecution(): string | null {
    if (getOrionStage() === 'staging' || isPaperTradingForced()) {
      if (this.environment !== 'testnet') {
        return 'Bloqueo de seguridad staging/paper: prohibido operar en Binance Mainnet. Usa environment=testnet.';
      }
      if (process.env.ALLOW_TESTNET_EXECUTION !== 'true') {
        return 'Bloqueo de seguridad staging/paper: Binance Testnet requiere autorización explícita (ALLOW_TESTNET_EXECUTION=true).';
      }
    }
    return null;
  }

  async cancelOpenOrders(symbol: string): Promise<{
    success: boolean;
    cancelledIds: string[];
    remainingOpen: number;
    error?: string;
  }> {
    const stagingBlock = this.assertSafeStagingExecution();
    if (stagingBlock) {
      return { success: false, cancelledIds: [], remainingOpen: -1, error: stagingBlock };
    }
    if (!this.apiKey || !this.apiSecret) {
      return {
        success: false,
        cancelledIds: [],
        remainingOpen: -1,
        error: 'Sin credenciales Binance para cancelar órdenes abiertas',
      };
    }

    if (isCcxtEnabled()) {
      try {
        const res = await ccxtCancelOpenOrdersForSymbol(this.getExchange(), symbol);
        return { success: res.remainingOpen === 0, ...res };
      } catch (err: any) {
        return {
          success: false,
          cancelledIds: [],
          remainingOpen: -1,
          error: err?.message || 'Error cancelando órdenes abiertas en Binance (CCXT)',
        };
      }
    }

    try {
      const normalized = symbol.toUpperCase();
      const timestamp = Date.now();
      const query = `symbol=${normalized}&timestamp=${timestamp}`;
      const signature = await this._sign(query);
      const res = await fetch(`${this.baseUrl}/api/v3/openOrders?${query}&signature=${signature}`, {
        method: 'DELETE',
        headers: { 'X-MBX-APIKEY': this.apiKey },
      });
      const data = (await res.json()) as any;
      if (!res.ok) {
        return {
          success: false,
          cancelledIds: [],
          remainingOpen: -1,
          error: this.formatBinanceError(data, res.status),
        };
      }
      const cancelledIds = Array.isArray(data)
        ? data.map((o: any) => String(o.orderId || o.orderListId || '')).filter(Boolean)
        : [];
      return { success: true, cancelledIds, remainingOpen: 0 };
    } catch (err: any) {
      return {
        success: false,
        cancelledIds: [],
        remainingOpen: -1,
        error: err?.message || 'Error cancelando órdenes abiertas en Binance',
      };
    }
  }

  async closePosition(ticket: string | number, symbolHint?: string): Promise<OrderResult> {
    if (String(ticket).startsWith('SIMULATED-')) {
      return {
        success: true,
        broker: this.brokerId,
        ticket,
        symbol: symbolHint || '',
        side: 'sell',
        raw: { mode: 'paper_trading' },
      };
    }

    const stagingBlock = this.assertSafeStagingExecution();
    if (stagingBlock) {
      return {
        success: false,
        broker: this.brokerId,
        ticket,
        symbol: symbolHint || '',
        side: 'sell',
        error: stagingBlock,
      };
    }

    if (!this.apiKey || !this.apiSecret) {
      return {
        success: false,
        broker: this.brokerId,
        ticket,
        symbol: symbolHint || '',
        side: 'sell',
        error: 'Sin credenciales Binance para cerrar la posición',
      };
    }

    if (isCcxtEnabled()) {
      try {
        return await ccxtClosePosition(this.getExchange(), this.brokerId, ticket, symbolHint);
      } catch (err: any) {
        return {
          success: false,
          broker: this.brokerId,
          ticket,
          symbol: symbolHint || '',
          side: 'sell',
          error: err.message || 'Error al cerrar en Binance (CCXT)',
        };
      }
    }

    try {
      // F4-BUG-01: Resolver símbolo desde órdenes abiertas si no se proporcionó
      let resolvedSymbol = symbolHint ? symbolHint.toUpperCase() : '';
      if (!resolvedSymbol) {
        const open = await this.getPositions();
        const found = open.find((o) => String(o.ticket) === String(ticket));
        if (!found) {
          return {
            success: false,
            broker: this.brokerId,
            ticket,
            symbol: '',
            side: 'sell',
            error: `Orden #${ticket} no encontrada entre las órdenes abiertas de esta cuenta.`,
          };
        }
        resolvedSymbol = found.symbol.toUpperCase();
      }

      const timestamp = Date.now();
      const query = `symbol=${resolvedSymbol}&orderId=${ticket}&timestamp=${timestamp}`;
      const signature = await this._sign(query);
      const res = await fetch(`${this.baseUrl}/api/v3/order?${query}&signature=${signature}`, {
        method: 'DELETE',
        headers: { 'X-MBX-APIKEY': this.apiKey },
      });
      const data = (await res.json()) as any;
      if (res.ok) {
        return {
          success: true,
          broker: this.brokerId,
          ticket,
          symbol: data.symbol || resolvedSymbol,
          side: (data.side || 'sell').toLowerCase() as 'buy' | 'sell',
          raw: {
            ...data,
            confirmedStatus: String(data.status || '').toLowerCase(),
            verifiedOnExchange: String(data.status || '').toUpperCase() === 'CANCELED',
          },
        };
      }
      return {
        success: false,
        broker: this.brokerId,
        ticket,
        symbol: data.symbol || resolvedSymbol,
        side: 'sell',
        error: data.msg || 'Binance spot no cierra por ticket; se enviará orden de sentido contrario',
        raw: data,
      };
    } catch (err: any) {
      return {
        success: false,
        broker: this.brokerId,
        ticket,
        symbol: symbolHint || '',
        side: 'sell',
        error: err.message || 'Error al cerrar en Binance',
      };
    }
  }

  private async _executeOrder(order: UnifiedOrder, side: 'BUY' | 'SELL'): Promise<OrderResult> {
    const symbol = order.symbol.toUpperCase();
    const quantity = order.quantity ?? order.lot ?? 0;

    if (!this.apiKey || !this.apiSecret) {
      if (process.env.PAPER_TRADING === 'true') {
        const price = await this.getPrice(symbol).catch(() => 0);
        return {
          success: true,
          broker: this.brokerId,
          ticket: `SIMULATED-${Date.now()}`,
          symbol,
          side: side.toLowerCase() as 'buy' | 'sell',
          quantity,
          executedPrice: price,
          raw: {
            mode: 'paper_trading',
            message: 'PAPER_TRADING=true. Conecta una cuenta Binance para operar en real.',
          },
        };
      }
      return {
        success: false,
        broker: this.brokerId,
        symbol,
        side: side.toLowerCase() as 'buy' | 'sell',
        error: 'Sin credenciales Binance. Conecta una cuenta o activa PAPER_TRADING=true.',
      };
    }

    // Defensa en profundidad: en staging o PAPER_TRADING=true jamás enviar órdenes reales a Binance Mainnet
    // y exigir autorización explícita ALLOW_TESTNET_EXECUTION=true para Binance Testnet.
    const stagingBlock = this.assertSafeStagingExecution();
    if (stagingBlock) {
      return {
        success: false,
        broker: this.brokerId,
        symbol,
        side: side.toLowerCase() as 'buy' | 'sell',
        error: stagingBlock,
      };
    }

    if (isCcxtEnabled()) {
      return ccxtMarketOrder(this.getExchange(), this.brokerId, order);
    }

    // F4-BUG-03: Idempotencia preventiva también en la ruta HTTP legacy
    if (order.clientOrderId) {
      const existing = await this.queryOrderByClientOrderId(symbol, order.clientOrderId);
      if (existing) {
        existing.raw = { ...(existing.raw || {}), deduplicatedByClientOrderId: true };
        return existing;
      }
    }

    try {
      const timestamp = Date.now();
      const clientOrderPart = order.clientOrderId ? `&newClientOrderId=${encodeURIComponent(order.clientOrderId)}` : '';
      const isLimit = order.orderType === 'limit' && order.limitPrice != null && order.limitPrice > 0;
      const typePart = isLimit
        ? `type=LIMIT&timeInForce=GTC&price=${order.limitPrice}`
        : 'type=MARKET';
      const query = `symbol=${symbol}&side=${side}&${typePart}&quantity=${quantity}${clientOrderPart}&timestamp=${timestamp}`;
      const signature = await this._sign(query);
      const res = await fetch(`${this.baseUrl}/api/v3/order?${query}&signature=${signature}`, {
        method: 'POST',
        headers: { 'X-MBX-APIKEY': this.apiKey },
      });
      const data = (await res.json()) as any;
      if (!res.ok) {
        return {
          success: false,
          broker: this.brokerId,
          symbol,
          side: side.toLowerCase() as 'buy' | 'sell',
          error: this.formatBinanceError(data, res.status),
          raw: data,
        };
      }
      return {
        success: true,
        broker: this.brokerId,
        ticket: data.orderId,
        symbol: data.symbol,
        side: data.side.toLowerCase() as 'buy' | 'sell',
        quantity: parseFloat(data.executedQty),
        executedPrice: parseFloat(data.fills?.[0]?.price || '0'),
        raw: data,
      };
    } catch (err: any) {
      if (order.clientOrderId && isAmbiguousNetworkError(err)) {
        const recovered = await this.queryOrderByClientOrderId(symbol, order.clientOrderId);
        if (recovered) return recovered;
      }
      return {
        success: false,
        broker: this.brokerId,
        symbol,
        side: side.toLowerCase() as 'buy' | 'sell',
        error: isAmbiguousNetworkError(err)
          ? `[Error de red / Timeout] Desconexión o tiempo de espera agotado con Binance: ${err.message}`
          : err.message,
      };
    }
  }

  async queryOrderByClientOrderId(symbol: string, origClientOrderId: string): Promise<OrderResult | null> {
    try {
      const timestamp = Date.now();
      const query = `symbol=${symbol}&origClientOrderId=${encodeURIComponent(origClientOrderId)}&timestamp=${timestamp}`;
      const signature = await this._sign(query);
      const res = await fetch(`${this.baseUrl}/api/v3/order?${query}&signature=${signature}`, {
        headers: { 'X-MBX-APIKEY': this.apiKey },
      });
      if (!res.ok) return null;
      const data = (await res.json()) as any;
      if (data && data.status && data.status !== 'CANCELED' && data.status !== 'REJECTED') {
        return {
          success: true,
          broker: this.brokerId,
          ticket: data.orderId,
          symbol: data.symbol,
          side: data.side.toLowerCase() as 'buy' | 'sell',
          quantity: parseFloat(data.executedQty || data.origQty || '0'),
          executedPrice: parseFloat(data.price || data.fills?.[0]?.price || '0'),
          raw: { ...data, recoveredAmbiguous: true },
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private formatBinanceError(data: any, httpStatus: number): string {
    const code = data?.code;
    const msg = data?.msg || 'Error en Binance';
    if (httpStatus === 429 || code === -1003) {
      return `[RateLimit] Límite de peticiones de Binance alcanzado (HTTP 429 / code ${code}): ${msg}`;
    }
    if (code === -1013) {
      return `[Filtro de orden] Filtro no superado en Binance (LOT_SIZE, MIN_NOTIONAL o precisión decimal): ${msg}`;
    }
    if (code === -2010) {
      return `[Saldo insuficiente] Saldo insuficiente en la cuenta Binance para ejecutar la orden: ${msg}`;
    }
    if (code === -2014 || code === -2015) {
      return `[Credenciales inválidas] API Key o Secret inválidos o con permisos insuficientes en Binance: ${msg}`;
    }
    if (code === -1021) {
      return `[Desincronización horaria] Timestamp fuera de la ventana recvWindow de Binance: ${msg}`;
    }
    return msg;
  }

  private async _sign(query: string): Promise<string> {
    const { createHmac } = await import('crypto');
    return createHmac('sha256', this.apiSecret).update(query).digest('hex');
  }
}
