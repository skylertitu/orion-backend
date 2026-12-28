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
 * Intenta recuperar una orden existente por clientOrderId en el exchange.
 * Usado tanto para idempotencia preventiva (antes de reenviar) como para recuperación tras timeout/red.
 * Binance y Bybit no aceptan clientOrderId como ID en fetchOrder — se usa fetchOrders
 * con filtro de clientOrderId en los campos raw de la respuesta.
 */
export async function recoverByClientOrderId(
  exchange: Exchange,
  symbol: string,
  side: 'buy' | 'sell',
  qty: number,
  clientOrderId: string,
  brokerId: BrokerId,
  flag: 'recoveredAmbiguous' | 'deduplicatedByClientOrderId' = 'recoveredAmbiguous'
): Promise<OrderResult | null> {
  // Intento 1: fetchOrder con clientOrderId (solo si el exchange lo soporta sin exigir numeric orderId)
  if (brokerId !== 'binance' && exchange.has && exchange.has['fetchOrder']) {
    try {
      const existing = await exchange.fetchOrder(clientOrderId, symbol);
      if (existing && existing.status !== 'canceled' && existing.status !== 'rejected') {
        const res = mapOrderResult(brokerId, existing, side, qty);
        res.raw = { ...(res.raw || {}), [flag]: true };
        return res;
      }
    } catch {
      // fetchOrder con clientOrderId no funciona en este exchange — continuar
    }
  }

  // Intento 2: fetchOrders recientes y buscar por clientOrderId en campo clientOrderId o info.clientOrderId
  if (exchange.has && exchange.has['fetchOrders']) {
    try {
      const orders = await exchange.fetchOrders(symbol, undefined, 50);
      const match = orders.find(
        (o) =>
          o.clientOrderId === clientOrderId ||
          (o.info as any)?.clientOrderId === clientOrderId ||
          (o.info as any)?.origClientOrderId === clientOrderId
      );
      if (match && match.status !== 'canceled' && match.status !== 'rejected') {
        const res = mapOrderResult(brokerId, match, side, qty);
        res.raw = { ...(res.raw || {}), [flag]: true };
        return res;
      }
    } catch {
      // fetchOrders falló también — no se puede recuperar
    }
  }

  return null;
}

function toPricePrecision(exchange: Exchange, symbol: string, value: number): number {
  if (typeof exchange.priceToPrecision === 'function') {
    try {
      const formatted = Number(exchange.priceToPrecision(symbol, value));
      if (Number.isFinite(formatted) && formatted > 0) return formatted;
    } catch {
      /* fallback */
    }
  }
  return Number(value.toFixed(8));
}

function toAmountPrecision(exchange: Exchange, symbol: string, value: number): number {
  if (typeof exchange.amountToPrecision === 'function') {
    try {
      const formatted = Number(exchange.amountToPrecision(symbol, value));
      if (Number.isFinite(formatted) && formatted > 0) return formatted;
    } catch {
      /* fallback */
    }
  }
  return value;
}

export interface ProtectiveOrderStatus {
  placed: boolean;
  ticket?: string;
  orderListId?: string;
  type?: string;
  verifiedOnExchange?: boolean;
  error?: string;
}

async function placeSpotProtectiveOrders(
  exchange: Exchange,
  brokerId: BrokerId,
  symbol: string,
  closeSide: 'buy' | 'sell',
  qty: number,
  sl?: number,
  tp?: number
): Promise<Record<string, ProtectiveOrderStatus>> {
  const hasSl = sl != null && Number.isFinite(sl) && sl > 0;
  const hasTp = tp != null && Number.isFinite(tp) && tp > 0;
  const protectiveOrders: Record<string, ProtectiveOrderStatus> = {};
  if (!hasSl && !hasTp) return protectiveOrders;

  const preciseQty = toAmountPrecision(exchange, symbol, qty);
  const marketId = exchange.markets?.[symbol]?.id || compactFromCcxt(symbol);

  // F4-BUG-02: En Binance Spot, cuando existen SL y TP simultáneos sobre el mismo saldo,
  // se debe usar orden OCO (POST /api/v3/orderList/oco) para no bloquear el balance con la primera pata.
  if (
    brokerId === 'binance' &&
    hasSl &&
    hasTp &&
    typeof (exchange as any).privatePostOrderListOco === 'function'
  ) {
    try {
      const slStop = toPricePrecision(exchange, symbol, sl!);
      const tpPrice = toPricePrecision(exchange, symbol, tp!);
      const ocoParams: Record<string, unknown> =
        closeSide === 'sell'
          ? {
              symbol: marketId,
              side: 'SELL',
              quantity: String(preciseQty),
              aboveType: 'LIMIT_MAKER',
              abovePrice: String(tpPrice),
              belowType: 'STOP_LOSS_LIMIT',
              belowStopPrice: String(slStop),
              belowPrice: String(toPricePrecision(exchange, symbol, sl! * 0.998)),
              belowTimeInForce: 'GTC',
            }
          : {
              symbol: marketId,
              side: 'BUY',
              quantity: String(preciseQty),
              aboveType: 'STOP_LOSS_LIMIT',
              aboveStopPrice: String(slStop),
              abovePrice: String(toPricePrecision(exchange, symbol, sl! * 1.002)),
              aboveTimeInForce: 'GTC',
              belowType: 'LIMIT_MAKER',
              belowPrice: String(tpPrice),
            };

      const ocoRes = await (exchange as any).privatePostOrderListOco(ocoParams);
      const orderListId = ocoRes?.orderListId != null ? String(ocoRes.orderListId) : undefined;
      const reports = Array.isArray(ocoRes?.orderReports) ? ocoRes.orderReports : [];
      const slReport = reports.find((r: any) => String(r?.type || '').toUpperCase().includes('STOP_LOSS'));
      const tpReport = reports.find((r: any) => String(r?.type || '').toUpperCase().includes('LIMIT_MAKER'));

      // Confirmar en el exchange que ambas patas OCO siguen abiertas
      let verifiedSl = false;
      let verifiedTp = false;
      if (exchange.has?.['fetchOpenOrders']) {
        try {
          const openOrders = await exchange.fetchOpenOrders(symbol);
          const openIds = new Set(openOrders.map((o) => String(o.id)));
          verifiedSl = slReport?.orderId ? openIds.has(String(slReport.orderId)) : false;
          verifiedTp = tpReport?.orderId ? openIds.has(String(tpReport.orderId)) : false;
        } catch {
          /* best effort verification */
        }
      }

      protectiveOrders.oco = {
        placed: true,
        orderListId,
        type: 'OCO',
        verifiedOnExchange: verifiedSl && verifiedTp,
      };
      protectiveOrders.sl = {
        placed: true,
        ticket: slReport?.orderId ? String(slReport.orderId) : undefined,
        orderListId,
        type: 'STOP_LOSS_LIMIT',
        verifiedOnExchange: verifiedSl,
      };
      protectiveOrders.tp = {
        placed: true,
        ticket: tpReport?.orderId ? String(tpReport.orderId) : undefined,
        orderListId,
        type: 'LIMIT_MAKER',
        verifiedOnExchange: verifiedTp,
      };
      return protectiveOrders;
    } catch (ocoErr: any) {
      protectiveOrders.oco = {
        placed: false,
        type: 'OCO',
        verifiedOnExchange: false,
        error: ocoErr?.message || 'Error al colocar orden OCO en Binance Spot',
      };
      // Si OCO falló, intentar al menos proteger con SL individual (prioridad riesgo)
    }
  }

  if (hasSl) {
    try {
      const slStop = toPricePrecision(exchange, symbol, sl!);
      const slLimit = toPricePrecision(
        exchange,
        symbol,
        closeSide === 'sell' ? sl! * 0.998 : sl! * 1.002
      );
      const slOrder = await exchange.createOrder(
        symbol,
        brokerId === 'binance' ? 'STOP_LOSS_LIMIT' : 'limit',
        closeSide,
        preciseQty,
        slLimit,
        {
          stopPrice: slStop,
          timeInForce: 'GTC',
        }
      );
      let verified = false;
      if (slOrder?.id && exchange.has?.['fetchOpenOrders']) {
        try {
          const openOrders = await exchange.fetchOpenOrders(symbol);
          verified = openOrders.some((o) => String(o.id) === String(slOrder.id));
        } catch {
          /* best effort */
        }
      }
      protectiveOrders.sl = {
        placed: true,
        ticket: slOrder?.id ? String(slOrder.id) : undefined,
        type: 'STOP_LOSS_LIMIT',
        verifiedOnExchange: verified,
      };
    } catch (slErr: any) {
      protectiveOrders.sl = {
        placed: false,
        verifiedOnExchange: false,
        error: slErr?.message || 'SL nativo no soportado',
      };
    }
  }

  if (hasTp && !protectiveOrders.sl?.placed) {
    // TP individual en Spot: usar TAKE_PROFIT_LIMIT (evita "Stop price would trigger immediately")
    try {
      const tpStop = toPricePrecision(exchange, symbol, tp!);
      const tpLimit = toPricePrecision(exchange, symbol, tp!);
      const tpOrder = await exchange.createOrder(
        symbol,
        brokerId === 'binance' ? 'TAKE_PROFIT_LIMIT' : 'limit',
        closeSide,
        preciseQty,
        tpLimit,
        {
          stopPrice: tpStop,
          timeInForce: 'GTC',
        }
      );
      let verified = false;
      if (tpOrder?.id && exchange.has?.['fetchOpenOrders']) {
        try {
          const openOrders = await exchange.fetchOpenOrders(symbol);
          verified = openOrders.some((o) => String(o.id) === String(tpOrder.id));
        } catch {
          /* best effort */
        }
      }
      protectiveOrders.tp = {
        placed: true,
        ticket: tpOrder?.id ? String(tpOrder.id) : undefined,
        type: 'TAKE_PROFIT_LIMIT',
        verifiedOnExchange: verified,
      };
    } catch (tpErr: any) {
      protectiveOrders.tp = {
        placed: false,
        verifiedOnExchange: false,
        error: tpErr?.message || 'TP nativo no soportado',
      };
    }
  } else if (hasTp && protectiveOrders.sl?.placed && !protectiveOrders.tp) {
    protectiveOrders.tp = {
      placed: false,
      verifiedOnExchange: false,
      error: 'OCO falló y el balance Spot quedó reservado por la orden SL protectora.',
    };
  }

  return protectiveOrders;
}

export async function ccxtMarketOrder(
  exchange: Exchange,
  brokerId: BrokerId,
  order: UnifiedOrder
): Promise<OrderResult> {
  let qty = order.quantity ?? order.lot ?? 0;
  const symbol = toCcxtSymbol(order.symbol, marketTypeOf(exchange));
  const side = sideOf(order.side);
  const orderType: 'market' | 'limit' = order.orderType === 'limit' ? 'limit' : 'market';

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
    qty = toAmountPrecision(exchange, symbol, qty);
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

  if (orderType === 'limit' && (!order.limitPrice || !Number.isFinite(order.limitPrice) || order.limitPrice <= 0)) {
    return {
      success: false,
      broker: brokerId,
      symbol: order.symbol,
      side,
      error: 'limitPrice válido requerido para órdenes limit.',
    };
  }

  // F4-BUG-03: Idempotencia preventiva a nivel de adaptador.
  // Binance Spot permite reutilizar clientOrderId tras FILLED; consultar antes de reenviar.
  if (order.clientOrderId) {
    const existing = await recoverByClientOrderId(
      exchange,
      symbol,
      side,
      qty,
      order.clientOrderId,
      brokerId,
      'deduplicatedByClientOrderId'
    );
    if (existing) {
      return existing;
    }
  }

  const params: Record<string, unknown> = {};
  if (order.clientOrderId) {
    params.clientOrderId = order.clientOrderId;
    if (brokerId === 'binance') {
      params.newClientOrderId = order.clientOrderId;
    }
  }
  if (orderType === 'limit') {
    params.timeInForce = 'GTC';
  }

  const limitPriceFormatted =
    orderType === 'limit' ? toPricePrecision(exchange, symbol, order.limitPrice!) : undefined;

  try {
    const created = await exchange.createOrder(
      symbol,
      orderType,
      side,
      qty,
      limitPriceFormatted,
      params
    );
    const mapped = mapOrderResult(brokerId, created, side, qty);

    // VAL-06 / F4-BUG-02: Colocar órdenes protectoras SL/TP nativas solo tras entradas market
    const hasSl = order.sl != null && Number.isFinite(order.sl) && order.sl > 0;
    const hasTp = order.tp != null && Number.isFinite(order.tp) && order.tp > 0;
    if (orderType === 'market' && (hasSl || hasTp)) {
      const closeSide: 'buy' | 'sell' = side === 'buy' ? 'sell' : 'buy';
      const isSwap = marketTypeOf(exchange) === 'swap';
      const filledQty = mapped.quantity || qty;

      if (isSwap) {
        const protectiveOrders: Record<string, ProtectiveOrderStatus> = {};
        if (hasSl) {
          try {
            const slOrder = await exchange.createOrder(symbol, 'market', closeSide, filledQty, undefined, {
              stopPrice: order.sl,
              stopLossPrice: order.sl,
              reduceOnly: true,
            });
            protectiveOrders.sl = {
              placed: true,
              ticket: slOrder?.id ? String(slOrder.id) : undefined,
              verifiedOnExchange: true,
            };
          } catch (slErr: any) {
            protectiveOrders.sl = {
              placed: false,
              verifiedOnExchange: false,
              error: slErr?.message || 'SL nativo no soportado',
            };
          }
        }
        if (hasTp) {
          try {
            const tpOrder = await exchange.createOrder(symbol, 'market', closeSide, filledQty, undefined, {
              stopPrice: order.tp,
              takeProfitPrice: order.tp,
              reduceOnly: true,
            });
            protectiveOrders.tp = {
              placed: true,
              ticket: tpOrder?.id ? String(tpOrder.id) : undefined,
              verifiedOnExchange: true,
            };
          } catch (tpErr: any) {
            protectiveOrders.tp = {
              placed: false,
              verifiedOnExchange: false,
              error: tpErr?.message || 'TP nativo no soportado',
            };
          }
        }
        mapped.raw = { ...(mapped.raw || {}), protectiveOrders };
      } else {
        const protectiveOrders = await placeSpotProtectiveOrders(
          exchange,
          brokerId,
          symbol,
          closeSide,
          filledQty,
          order.sl,
          order.tp
        );
        mapped.raw = { ...(mapped.raw || {}), protectiveOrders };
      }
    }

    return mapped;
  } catch (err: any) {
    // Si la llamada falló por timeout/red ambiguo y tenemos clientOrderId, intentar recuperar
    // antes de declarar error (nunca reenviar a ciegas).
    if (order.clientOrderId && isAmbiguousNetworkError(err)) {
      try {
        const recovered = await recoverByClientOrderId(
          exchange,
          symbol,
          side,
          qty,
          order.clientOrderId,
          brokerId,
          'recoveredAmbiguous'
        );
        if (recovered) return recovered;
      } catch {
        // No se pudo recuperar — devolver error incierto
      }
    }

    const ambiguous = isAmbiguousNetworkError(err);
    return {
      success: false,
      uncertain: ambiguous || undefined,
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

export async function ccxtCancelOpenOrdersForSymbol(
  exchange: Exchange,
  compactSymbol: string
): Promise<{ cancelledIds: string[]; remainingOpen: number }> {
  const symbol = toCcxtSymbol(compactSymbol, marketTypeOf(exchange));
  const cancelledIds: string[] = [];
  if (!exchange.has?.['fetchOpenOrders'] || !exchange.has?.['cancelOrder']) {
    return { cancelledIds, remainingOpen: 0 };
  }
  const open = await exchange.fetchOpenOrders(symbol);
  for (const o of open) {
    try {
      await exchange.cancelOrder(String(o.id), symbol);
      cancelledIds.push(String(o.id));
    } catch {
      // Puede haber sido cancelada en cascada por OCO cuando se canceló la otra pata
    }
  }
  const remaining = await exchange.fetchOpenOrders(symbol).catch(() => []);
  return { cancelledIds, remainingOpen: remaining.length };
}

export async function ccxtClosePosition(
  exchange: Exchange,
  brokerId: BrokerId,
  ticket: string | number,
  symbolHint?: string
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

  // F4-BUG-01: Resolver el símbolo y verificar pertenencia a la cuenta antes de cancelar
  let resolvedSymbol = symbolHint ? toCcxtSymbol(symbolHint, 'spot') : '';
  let matchedOrder: Order | undefined;
  if (exchange.has?.['fetchOpenOrders']) {
    try {
      const openOrders = resolvedSymbol
        ? await exchange.fetchOpenOrders(resolvedSymbol)
        : await exchange.fetchOpenOrders();
      matchedOrder = openOrders.find((o) => String(o.id) === id);
      if (matchedOrder?.symbol) {
        resolvedSymbol = String(matchedOrder.symbol);
      } else if (!resolvedSymbol) {
        return {
          success: false,
          broker: brokerId,
          ticket,
          symbol: '',
          side: 'sell',
          error: `Orden #${id} no encontrada entre las órdenes abiertas de esta cuenta.`,
        };
      }
    } catch (err: any) {
      if (!resolvedSymbol) {
        return {
          success: false,
          broker: brokerId,
          ticket,
          symbol: '',
          side: 'sell',
          error: `No se pudo resolver el símbolo de la orden #${id}: ${err?.message || err}`,
        };
      }
    }
  }

  const cancelled = (await exchange.cancelOrder(id, resolvedSymbol || undefined)) as Order;

  // Confirmar estado final consultando al exchange
  let confirmedStatus = String(cancelled?.status || '').toLowerCase();
  let verifiedOnExchange = confirmedStatus === 'canceled' || confirmedStatus === 'cancelled';
  if (exchange.has?.['fetchOrder'] && resolvedSymbol) {
    try {
      const latest = await exchange.fetchOrder(id, resolvedSymbol);
      confirmedStatus = String(latest?.status || confirmedStatus).toLowerCase();
      verifiedOnExchange = confirmedStatus === 'canceled' || confirmedStatus === 'cancelled';
    } catch {
      /* mantener estado devuelto por cancelOrder */
    }
  }

  const mapped = mapOrderResult(
    brokerId,
    cancelled,
    sideOf(String(cancelled?.side || matchedOrder?.side || 'sell')),
    Number(cancelled?.amount || matchedOrder?.amount || 0)
  );
  if (!mapped.symbol && resolvedSymbol) {
    mapped.symbol = compactFromCcxt(resolvedSymbol);
  }
  mapped.raw = {
    ...(mapped.raw || {}),
    confirmedStatus,
    verifiedOnExchange,
  };
  return mapped;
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
