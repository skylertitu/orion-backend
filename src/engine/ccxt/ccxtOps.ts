import type { Exchange, Order } from 'ccxt';
import { BrokerId, BrokerPosition, OrderResult, UnifiedOrder } from '../engine.types';
import { marketTypeOf, toCcxtSymbol } from './ccxtFactory';

function sideOf(side: string): 'buy' | 'sell' {
  return side.toLowerCase() === 'sell' ? 'sell' : 'buy';
}

export async function ccxtFetchPrice(exchange: Exchange, compactSymbol: string): Promise<number> {
  const symbol = toCcxtSymbol(compactSymbol, marketTypeOf(exchange));
  const ticker = await exchange.fetchTicker(symbol);
  const price = Number(ticker.last ?? ticker.close ?? ticker.bid ?? 0);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Precio CCXT no disponible para ${symbol}`);
  }
  return price;
}

export async function ccxtPing(exchange: Exchange, hasCredentials: boolean): Promise<boolean> {
  await ccxtFetchPrice(exchange, 'BTCUSDT');
  if (!hasCredentials) return true;
  await exchange.fetchBalance();
  return true;
}

export function isAmbiguousNetworkError(err: any): boolean {
  if (!err) return false;
  const msg = (err.message || '').toLowerCase();
  const name = (err.name || err.constructor?.name || '').toLowerCase();
  return (
    name.includes('network') ||
    name.includes('timeout') ||
    name.includes('requesttimeout') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset') ||
    msg.includes('socket hang up') ||
    msg.includes('504') ||
    msg.includes('gateway timeout')
  );
}

export function formatCcxtError(err: any): string {
  if (!err) return 'Error desconocido del exchange';
  const name = err.constructor?.name || err.name || '';
  const msg = err.message || '';

  if (name.includes('RateLimitExceeded') || msg.toLowerCase().includes('rate limit') || msg.includes('429')) {
    return `[RateLimit] Límite de solicitudes del exchange alcanzado. Se requiere pausar operaciones momentáneamente. (${msg})`;
  }
  if (name.includes('InsufficientFunds') || msg.toLowerCase().includes('insufficient balance')) {
    return `[Saldo insuficiente] Fondos insuficientes en la cuenta del broker para ejecutar la orden. (${msg})`;
  }
  if (name.includes('AuthenticationError') || msg.toLowerCase().includes('api-key') || msg.includes('-2014') || msg.includes('-2015')) {
    return `[Autenticación inválida] API Key o Secret inválidos en el broker. (${msg})`;
  }
  if (name.includes('PermissionDenied')) {
    return `[Permisos insuficientes] La API Key no tiene permisos para operar en este mercado. (${msg})`;
  }
  if (name.includes('InvalidOrder') || msg.toLowerCase().includes('filter failure') || msg.includes('-1013')) {
    return `[Orden inválida] Filtros del exchange no superados (tamaño mínimo, precisión de lote o precio). (${msg})`;
  }
  if (isAmbiguousNetworkError(err)) {
    return `[Error de red / Timeout] Desconexión o tiempo de espera agotado con el exchange. (${msg})`;
  }
  return msg || 'Error en la operación del broker';
}

/**
 * Intenta recuperar una orden que pudo haberse ejecutado antes del timeout.
 * Binance y Bybit no aceptan clientOrderId como ID en fetchOrder — se usa fetchOrders
 * con filtro de clientOrderId en los campos raw de la respuesta.
 */
async function recoverByClientOrderId(
  exchange: Exchange,
  symbol: string,
  side: 'buy' | 'sell',
  qty: number,
  clientOrderId: string,
  brokerId: BrokerId
): Promise<OrderResult | null> {
  // Intento 1: fetchOrder con clientOrderId (algunos exchanges lo soportan directamente)
  if (exchange.has && exchange.has['fetchOrder']) {
    try {
      const existing = await exchange.fetchOrder(clientOrderId, symbol);
      if (existing && existing.status !== 'canceled' && existing.status !== 'rejected') {
        const res = mapOrderResult(brokerId, existing, side, qty);
        res.raw = { ...(res.raw || {}), recoveredAmbiguous: true };
        return res;
      }
    } catch {
      // fetchOrder con clientOrderId no funciona en este exchange — continuar
    }
  }

  // Intento 2: fetchOrders recientes y buscar por clientOrderId en campo clientOrderId o info.clientOrderId
  if (exchange.has && exchange.has['fetchOrders']) {
    try {
      const orders = await exchange.fetchOrders(symbol, undefined, 20);
      const match = orders.find(
        (o) =>
          o.clientOrderId === clientOrderId ||
          (o.info as any)?.clientOrderId === clientOrderId ||
          (o.info as any)?.origClientOrderId === clientOrderId
      );
      if (match && match.status !== 'canceled' && match.status !== 'rejected') {
        const res = mapOrderResult(brokerId, match, side, qty);
        res.raw = { ...(res.raw || {}), recoveredAmbiguous: true };
        return res;
      }
    } catch {
      // fetchOrders falló también — no se puede recuperar
    }
  }

  return null;
}

export async function ccxtMarketOrder(
  exchange: Exchange,
  brokerId: BrokerId,
  order: UnifiedOrder
): Promise<OrderResult> {
  let qty = order.quantity ?? order.lot ?? 0;
  const symbol = toCcxtSymbol(order.symbol, marketTypeOf(exchange));
  const side = sideOf(order.side);

  // Cargar mercados si no están disponibles para acceder a filtros de precisión y mínimos
  if (!exchange.markets || Object.keys(exchange.markets).length === 0) {
    try {
      await exchange.loadMarkets();
    } catch {
      /* continuar con fallback */
    }
  }

  // Ajustar cantidad a la precisión soportada por el exchange (evita errores LOT_SIZE / stepSize)
  if (exchange.markets && exchange.markets[symbol]) {
    const market = exchange.markets[symbol];
    if (typeof exchange.amountToPrecision === 'function') {
      try {
        const precisionQty = Number(exchange.amountToPrecision(symbol, qty));
        if (Number.isFinite(precisionQty) && precisionQty > 0) {
          qty = precisionQty;
        }
      } catch {
        /* fallback al qty original */
      }
    }
    // Validar cantidad mínima
    if (market.limits?.amount?.min != null && qty < market.limits.amount.min) {
      return {
        success: false,
        broker: brokerId,
        symbol: order.symbol,
        side,
        error: `Cantidad ${qty} inferior al mínimo permitido por el broker (${market.limits.amount.min} para ${order.symbol})`,
      };
    }
  }

  const params: Record<string, unknown> = {};
  if (order.clientOrderId) {
    params.clientOrderId = order.clientOrderId;
    if (brokerId === 'binance') {
      params.newClientOrderId = order.clientOrderId;
    }
  }

  try {
    const created = await exchange.createOrder(symbol, 'market', side, qty, undefined, params);
    const mapped = mapOrderResult(brokerId, created, side, qty);

    // VAL-06: Intentar colocar órdenes protectoras SL/TP nativas en Binance/Bybit (best-effort sin romper la entrada)
    const hasSl = order.sl != null && Number.isFinite(order.sl) && order.sl > 0;
    const hasTp = order.tp != null && Number.isFinite(order.tp) && order.tp > 0;
    if (hasSl || hasTp) {
      const closeSide: 'buy' | 'sell' = side === 'buy' ? 'sell' : 'buy';
      const isSwap = marketTypeOf(exchange) === 'swap';
      const filledQty = mapped.quantity || qty;
      const protectiveOrders: Record<string, { placed: boolean; ticket?: string; error?: string }> = {};

      if (hasSl) {
        try {
          const slOrder = await exchange.createOrder(
            symbol,
            isSwap ? 'market' : 'limit',
            closeSide,
            filledQty,
            isSwap ? undefined : order.sl,
            {
              stopPrice: order.sl,
              stopLossPrice: order.sl,
              ...(isSwap ? { reduceOnly: true } : {}),
            }
          );
          protectiveOrders.sl = { placed: true, ticket: slOrder?.id ? String(slOrder.id) : undefined };
        } catch (slErr: any) {
          protectiveOrders.sl = { placed: false, error: slErr?.message || 'SL nativo no soportado' };
        }
      }

      if (hasTp) {
        try {
          const tpOrder = await exchange.createOrder(
            symbol,
            isSwap ? 'market' : 'limit',
            closeSide,
            filledQty,
            isSwap ? undefined : order.tp,
            {
              stopPrice: order.tp,
              takeProfitPrice: order.tp,
              ...(isSwap ? { reduceOnly: true } : {}),
            }
          );
          protectiveOrders.tp = { placed: true, ticket: tpOrder?.id ? String(tpOrder.id) : undefined };
        } catch (tpErr: any) {
          protectiveOrders.tp = { placed: false, error: tpErr?.message || 'TP nativo no soportado' };
        }
      }

      mapped.raw = { ...(mapped.raw || {}), protectiveOrders };
    }

    return mapped;
  } catch (err: any) {
    // Si la llamada falló por timeout/red ambiguo y tenemos clientOrderId, intentar recuperar
    // usando fetchOrders con filtro (fetchOrder(clientOrderId) no funciona en Binance/Bybit
    // porque esperan orderId numérico, no clientOrderId).
    if (order.clientOrderId && isAmbiguousNetworkError(err)) {
      try {
        const recovered = await recoverByClientOrderId(exchange, symbol, side, qty, order.clientOrderId, brokerId);
        if (recovered) return recovered;
      } catch {
        // No se pudo recuperar — devolver el error original
      }
    }

    return {
      success: false,
      broker: brokerId,
      symbol: order.symbol,
      side,
      error: formatCcxtError(err),
      raw: { error: err.message, name: err.name },
    };
  }
}

export async function ccxtListPositions(
  exchange: Exchange,
  brokerId: BrokerId
): Promise<BrokerPosition[]> {
  const type = marketTypeOf(exchange);

  if (type === 'swap' && exchange.has['fetchPositions']) {
    const positions = await exchange.fetchPositions();
    return positions
      .filter((p) => Math.abs(Number(p.contracts ?? p.contractSize ?? 0)) > 0 || Math.abs(Number(p.notional ?? 0)) > 0)
      .map((p) => {
        const contracts = Math.abs(Number(p.contracts ?? 0));
        const side = (p.side === 'short' ? 'sell' : 'buy') as 'buy' | 'sell';
        return {
          broker: brokerId,
          ticket: String(p.id || p.symbol || ''),
          symbol: compactFromCcxt(String(p.symbol || '')),
          side,
          quantity: contracts || Math.abs(Number(p.notional ?? 0)),
          openPrice: Number(p.entryPrice ?? 0),
          currentPrice: Number(p.markPrice ?? p.entryPrice ?? 0),
          profit: Number(p.unrealizedPnl ?? 0),
          comment: `CCXT ${p.symbol}`,
        } satisfies BrokerPosition;
      });
  }

  if (!exchange.has['fetchOpenOrders']) return [];
  const orders = await exchange.fetchOpenOrders();
  return orders.map((o) => ({
    broker: brokerId,
    ticket: o.id,
    symbol: compactFromCcxt(String(o.symbol || '')),
    side: sideOf(String(o.side || 'buy')),
    quantity: Number(o.amount ?? 0),
    openPrice: Number(o.price ?? o.average ?? 0),
    currentPrice: Number(o.price ?? o.average ?? 0),
    profit: 0,
    openTime: o.timestamp ? new Date(o.timestamp).toISOString() : undefined,
    comment: `CCXT Order #${o.id}`,
  }));
}

export async function ccxtClosePosition(
  exchange: Exchange,
  brokerId: BrokerId,
  ticket: string | number
): Promise<OrderResult> {
  const type = marketTypeOf(exchange);
  const id = String(ticket);

  if (type === 'swap') {
    const positions = await ccxtListPositions(exchange, brokerId);
    const position = positions.find((p) => String(p.ticket) === id || p.symbol === id);
    if (!position) {
      return {
        success: false,
        broker: brokerId,
        ticket,
        symbol: '',
        side: 'sell',
        error: 'Posición no encontrada (CCXT)',
      };
    }
    const closeSide = position.side === 'buy' ? 'sell' : 'buy';
    const symbol = toCcxtSymbol(position.symbol, 'swap');
    const created = await exchange.createOrder(symbol, 'market', closeSide, position.quantity || 0, undefined, {
      reduceOnly: true,
    });
    return mapOrderResult(brokerId, created, closeSide, position.quantity || 0);
  }

  if (!exchange.has['cancelOrder']) {
    return {
      success: false,
      broker: brokerId,
      ticket,
      symbol: '',
      side: 'sell',
      error: 'CCXT no soporta cancelar en este mercado',
    };
  }

  const cancelled = (await exchange.cancelOrder(id)) as Order;
  return mapOrderResult(brokerId, cancelled, sideOf(String(cancelled.side || 'sell')), Number(cancelled.amount || 0));
}

export async function ccxtFetchOhlcv(
  exchange: Exchange,
  compactSymbol: string,
  timeframe: string,
  limit: number
): Promise<Array<[number, number, number, number, number, number]>> {
  const symbol = toCcxtSymbol(compactSymbol, marketTypeOf(exchange));
  const rows = await exchange.fetchOHLCV(symbol, timeframe, undefined, limit);
  return rows.map((r) => [
    Number(r[0]),
    Number(r[1]),
    Number(r[2]),
    Number(r[3]),
    Number(r[4]),
    Number(r[5] ?? 0),
  ]);
}

function compactFromCcxt(symbol: string): string {
  return symbol.replace(/[:/]/g, '').toUpperCase().replace(/USDTUSDT$/, 'USDT');
}

function mapOrderResult(
  brokerId: BrokerId,
  order: Order,
  side: 'buy' | 'sell',
  fallbackQty: number
): OrderResult {
  return {
    success: true,
    broker: brokerId,
    ticket: order.id,
    symbol: compactFromCcxt(String(order.symbol || '')),
    side,
    quantity: Number(order.filled ?? order.amount ?? fallbackQty) || fallbackQty,
    executedPrice: Number(order.average ?? order.price ?? 0) || undefined,
    raw: { ...order, via: 'ccxt' },
  };
}
