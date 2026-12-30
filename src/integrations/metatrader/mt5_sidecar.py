"""
MetaTrader 5 Native Desktop Sidecar for Orion
Se conecta directamente a la terminal MT5 de Windows usando la librería oficial MetaTrader5 de MetaQuotes.
Permite autenticación directa con Login, Contraseña y Servidor (sin EAs en gráficos).
"""

import os
import sys
import json
import hmac
import time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs
import MetaTrader5 as mt5

PORT = int(os.environ.get("ORION_MT5_SIDECAR_PORT", "5558"))
SIDECAR_TOKEN = os.environ.get("ORION_MT5_SIDECAR_TOKEN", "").strip()

# Mapa de alias multi-broker (Exness, Vantage, Deriv, FundedNext, FTMO)
ALIAS_SIMBOLOS = {
    "XAUUSD": ["XAUUSDm", "XAUUSD", "GOLD", "GOLDm", "XAUUSD.r", "XAUUSD.cash", "XAUUSD.a"],
    "XAGUSD": ["XAGUSDm", "XAGUSD", "SILVER", "XAGUSD.r"],
    "US30": ["US30m", "US30", "DJ30.r", "DJ30", "US30.cash", "Wall Street 30", "WS30", "US30Roll"],
    "SPX500": ["US500m", "SPX500", "SP500.r", "US500.cash", "US500", "SP500", "S&P 500"],
    "US500": ["US500m", "SPX500", "SP500.r", "US500.cash", "US500", "SP500"],
    "NAS100": ["USTECm", "USTEC", "NAS100.r", "NAS100", "US100.cash", "NDX100", "US100", "US Tech 100"],
    "US100": ["USTECm", "USTEC", "NAS100.r", "NAS100", "US100.cash", "NDX100", "US100", "US Tech 100"],
    "GER40": ["DE40m", "GER40", "DE40", "GER40.cash", "DAX40"],
    "BOOM1000": ["Boom 1000 Index", "BOOM1000"],
    "BOOM500": ["Boom 500 Index", "BOOM500"],
    "BOOM300": ["Boom 300 Index", "BOOM300"],
    "CRASH1000": ["Crash 1000 Index", "CRASH1000"],
    "CRASH500": ["Crash 500 Index", "CRASH500"],
    "CRASH300": ["Crash 300 Index", "CRASH300"],
}

JUNK_SYMBOL_TOKENS = ("MICRO", "247", "BASKET", ".FT", "_FT")

TIMEFRAME_MAP = {
    "1m": mt5.TIMEFRAME_M1,
    "5m": mt5.TIMEFRAME_M5,
    "15m": mt5.TIMEFRAME_M15,
    "30m": mt5.TIMEFRAME_M30,
    "1h": mt5.TIMEFRAME_H1,
    "4h": mt5.TIMEFRAME_H4,
    "1d": mt5.TIMEFRAME_D1,
}


def _trade_mode_label(mode_code) -> str:
    if mode_code == mt5.ACCOUNT_TRADE_MODE_DEMO:
        return "demo"
    if mode_code == mt5.ACCOUNT_TRADE_MODE_CONTEST:
        return "contest"
    return "real"


def _is_staging_or_paper() -> bool:
    stage = os.environ.get("ORION_ENV", "").strip().lower()
    paper = os.environ.get("PAPER_TRADING", "").strip().lower() == "true"
    return stage == "staging" or paper

class MT5Manager:
    _instance = None

    def __init__(self):
        self.connected_login = None
        self.connected_server = None
        self.is_connected = False

    def initialize_terminal(self):
        if not mt5.initialize():
            return False, f"Fallo al inicializar terminal MT5: {mt5.last_error()}"
        return True, "Terminal MT5 inicializada"

    def attach_local(self):
        """
        Se conecta directamente a la aplicación de MetaTrader 5 ya abierta e iniciada en el PC,
        sin solicitar ni almacenar contraseña ni credenciales en Orion.
        """
        if not mt5.initialize():
            err_code, err_msg = mt5.last_error()
            if err_code == -6:
                return False, (
                    "MetaTrader 5 está abierto en tu PC, pero no tiene una cuenta válida con sesión iniciada "
                    "(la cuenta actual falló autorización o expiró). Inicia sesión en tu broker dentro de MetaTrader 5 y vuelve a conectar."
                )
            if err_code == -10004:
                return False, (
                    "No se pudo enlazar con el proceso de MetaTrader 5 (IPC). "
                    "Verifica que MetaTrader 5 esté abierto y no ejecutado como Administrador distinto a Orion."
                )
            return False, f"No se detectó MetaTrader 5 abierto o autorizado en tu PC ({err_code}: {err_msg})."

        term = mt5.terminal_info()
        acc = mt5.account_info()
        if not acc:
            return False, (
                "MetaTrader 5 está abierto, pero no detectamos una cuenta activa. "
                "Inicia sesión en tu cuenta dentro de la app de MetaTrader 5 e intenta de nuevo."
            )

        self.connected_login = acc.login
        self.connected_server = acc.server
        self.is_connected = True

        return True, {
            "login": acc.login,
            "server": acc.server,
            "balance": acc.balance,
            "equity": acc.equity,
            "profit": acc.profit,
            "currency": acc.currency,
            "leverage": acc.leverage,
            "name": acc.name,
            "company": acc.company,
            "trade_mode": _trade_mode_label(acc.trade_mode),
            "trade_mode_code": int(acc.trade_mode),
            "trade_allowed": bool(term.trade_allowed) if term else False,
            "terminal_connected": bool(term.connected) if term else False,
            "terminal_path": term.path if term else "",
        }

    def login(self, login: int, password: str = "", server: str = ""):
        # Inicializar MT5 si no lo está
        init_ok = mt5.initialize()
        if not init_ok:
            # Intentar con parámetros directos
            if not mt5.initialize(login=int(login), password=password, server=server):
                err = mt5.last_error()
                return False, f"No se pudo iniciar MetaTrader 5: {err}"

        # Realizar login en la cuenta
        if password and server:
            authorized = mt5.login(login=int(login), password=password, server=server)
        else:
            authorized = mt5.login(login=int(login))

        if not authorized:
            err = mt5.last_error()
            self.is_connected = False
            return False, f"Credenciales incorrectas o error de conexión MT5: {err}"

        info = mt5.account_info()
        self.connected_login = login
        self.connected_server = server
        self.is_connected = True

        acc_data = {}
        if info is not None:
            acc_data = {
                "login": info.login,
                "server": info.server,
                "balance": info.balance,
                "equity": info.equity,
                "profit": info.profit,
                "currency": info.currency,
                "leverage": info.leverage,
                "name": info.name,
                "company": info.company,
                "trade_mode": _trade_mode_label(info.trade_mode),
                "trade_mode_code": int(info.trade_mode),
            }

        return True, acc_data

    def get_status(self):
        term = mt5.terminal_info()
        if term is None:
            mt5.initialize()
            term = mt5.terminal_info()
        acc = mt5.account_info()
        connected = bool(term and term.connected and acc)
        return {
            "connected": connected,
            "terminal": {
                "connected": bool(term.connected) if term else False,
                "trade_allowed": bool(term.trade_allowed) if term else False,
                "name": term.name if term else "",
                "path": term.path if term else ""
            } if term else None,
            "account": {
                "login": acc.login,
                "server": acc.server,
                "balance": acc.balance,
                "equity": acc.equity,
                "currency": acc.currency,
                "trade_mode": _trade_mode_label(acc.trade_mode),
                "trade_mode_code": int(acc.trade_mode),
            } if acc else None
        }

    def resolve_symbol(self, symbol: str) -> str:
        raw = symbol.strip()
        upper = raw.upper()
        # 1. Exact match
        if mt5.symbol_select(raw, True) and mt5.symbol_info(raw) is not None:
            return raw
        if upper != raw and mt5.symbol_select(upper, True) and mt5.symbol_info(upper) is not None:
            return upper

        # 2. Tabla de alias multi-broker (Exness, Vantage, Deriv, FundedNext, FTMO)
        clean_key = upper.replace("/", "").replace("-", "")
        if clean_key.endswith("M") and clean_key[:-1] in ALIAS_SIMBOLOS:
            clean_key = clean_key[:-1]
        for alias in ALIAS_SIMBOLOS.get(clean_key, []):
            if mt5.symbol_select(alias, True) and mt5.symbol_info(alias) is not None:
                return alias

        # 3. Auto-resolver sufijos comunes descartando símbolos basura (MICRO, 247, BASKET, FT)
        matches = mt5.symbols_get(f"{clean_key}*") or mt5.symbols_get(f"*{clean_key}*")
        if matches:
            candidates = [
                m for m in matches
                if not any(tok in m.name.upper() for tok in JUNK_SYMBOL_TOKENS)
            ] or list(matches)
            candidates.sort(key=lambda m: (len(m.name), m.name))
            for m in candidates:
                if mt5.symbol_select(m.name, True):
                    return m.name
        return upper

    def _broker_utc_offset_sec(self, resolved_symbol: str) -> int:
        """
        Estima el desfase en horas enteras entre la hora del servidor MT5 y UTC real
        comparando la última vela M1 (idéntico a alinear_reloj_ecuador de BOTJCACAD2026).
        """
        try:
            rates = mt5.copy_rates_from_pos(resolved_symbol, mt5.TIMEFRAME_M1, 0, 2)
            if rates is None or len(rates) == 0:
                return 0
            last_bar_sec = int(rates[-1]["time"])
            now_utc_sec = int(time.time())
            diff_hours = (last_bar_sec - now_utc_sec) / 3600.0
            # Solo alinear si el mercado parece abierto / reciente (dentro de [-12h, +14h])
            if -12.5 <= diff_hours <= 14.5:
                rounded_hours = round(diff_hours)
                return int(rounded_hours * 3600)
        except Exception:
            pass
        return 0

    def get_klines(self, symbol: str, interval: str = "5m", limit: int = 300):
        term = mt5.terminal_info()
        if term is None:
            mt5.initialize()
        resolved = self.resolve_symbol(symbol)
        tf = TIMEFRAME_MAP.get(interval.lower().strip(), mt5.TIMEFRAME_M5)
        count = max(10, min(5000, int(limit or 300)))
        rates = mt5.copy_rates_from_pos(resolved, tf, 0, count)
        if rates is None or len(rates) == 0:
            return None, f"No se pudieron obtener velas {interval} de {resolved} en MT5: {mt5.last_error()}"

        offset_sec = self._broker_utc_offset_sec(resolved)
        rows = []
        for r in rates:
            utc_ms = int((int(r["time"]) - offset_sec) * 1000)
            rows.append({
                "symbol": symbol.upper(),
                "resolvedSymbol": resolved,
                "interval": interval,
                "openTime": utc_ms,
                "closeTime": utc_ms,
                "open": float(r["open"]),
                "high": float(r["high"]),
                "low": float(r["low"]),
                "close": float(r["close"]),
                "volume": float(r["tick_volume"]),
                "isFinal": True,
            })
        return rows, None

    def get_price(self, symbol: str):
        resolved = self.resolve_symbol(symbol)
        tick = mt5.symbol_info_tick(resolved)
        if not tick:
            return None, f"Símbolo {symbol.upper()} no disponible en el broker"
        return {
            "symbol": resolved,
            "bid": tick.bid,
            "ask": tick.ask,
            "price": (tick.bid + tick.ask) / 2
        }, None

    def _send_with_filling_fallback(self, request: dict):
        for filling in (mt5.ORDER_FILLING_IOC, mt5.ORDER_FILLING_FOK, mt5.ORDER_FILLING_RETURN):
            req = dict(request)
            req["type_filling"] = filling
            result = mt5.order_send(req)
            if result is None:
                return None
            if result.retcode == mt5.TRADE_RETCODE_DONE or result.retcode != 10030:
                return result
        return result

    def execute_order(
        self,
        symbol: str,
        side: str,
        volume: float,
        sl: float = 0.0,
        tp: float = 0.0,
        comment: str = "Orion",
        magic: int = 20261029,
        order_type: str = "market",
        entry_price: float = 0.0,
    ):
        term = mt5.terminal_info()
        if term is None:
            mt5.initialize()
            term = mt5.terminal_info()
        if term and not term.trade_allowed:
            return False, "Trading algorítmico desactivado en MetaTrader 5. Activa el botón 'Algo Trading' en la barra superior de MT5."

        if _is_staging_or_paper():
            acc = mt5.account_info()
            if acc is None or acc.trade_mode != mt5.ACCOUNT_TRADE_MODE_DEMO:
                mode_lbl = _trade_mode_label(acc.trade_mode) if acc is not None else "unknown"
                return False, f"Bloqueo de seguridad staging/paper en sidecar MT5: trade_mode={mode_lbl} no es DEMO."

        symbol = self.resolve_symbol(symbol)
        side = side.lower()
        tick = mt5.symbol_info_tick(symbol)
        if not tick:
            return False, f"No se pudo obtener precio para {symbol}"

        sym_info = mt5.symbol_info(symbol)
        digits = int(sym_info.digits) if sym_info else 5
        if sym_info:
            step = sym_info.volume_step or 0.01
            volume = round(round(volume / step) * step, 2)
            if volume < sym_info.volume_min:
                volume = sym_info.volume_min
            if sym_info.volume_max and volume > sym_info.volume_max:
                volume = sym_info.volume_max

        is_limit = str(order_type or "market").lower() == "limit" and float(entry_price or 0.0) > 0
        if is_limit:
            mt_order_type = mt5.ORDER_TYPE_BUY_LIMIT if side == "buy" else mt5.ORDER_TYPE_SELL_LIMIT
            price = round(float(entry_price), digits)
            request = {
                "action": mt5.TRADE_ACTION_PENDING,
                "symbol": symbol,
                "volume": float(volume),
                "type": mt_order_type,
                "price": price,
                "magic": int(magic),
                "comment": comment[:31],
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": mt5.ORDER_FILLING_RETURN,
            }
        else:
            mt_order_type = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
            price = tick.ask if side == "buy" else tick.bid
            request = {
                "action": mt5.TRADE_ACTION_DEAL,
                "symbol": symbol,
                "volume": float(volume),
                "type": mt_order_type,
                "price": price,
                "deviation": 20,
                "magic": int(magic),
                "comment": comment[:31],
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": mt5.ORDER_FILLING_IOC,
            }

        if sl > 0:
            request["sl"] = round(float(sl), digits)
        if tp > 0:
            request["tp"] = round(float(tp), digits)

        result = mt5.order_send(request) if is_limit else self._send_with_filling_fallback(request)
        if result is None:
            return False, f"Error al enviar orden: {mt5.last_error()}"

        ok_codes = {mt5.TRADE_RETCODE_DONE, mt5.TRADE_RETCODE_PLACED}
        if result.retcode not in ok_codes:
            return False, f"MT5 rechazó la orden (retcode {result.retcode}): {result.comment}"

        return True, {
            "ticket": result.order or result.deal,
            "symbol": symbol,
            "side": side,
            "volume": result.volume or float(volume),
            "price": result.price or price,
            "order_type": "limit" if is_limit else "market",
            "comment": result.comment
        }

    def modify_position(self, ticket: int, sl=None, tp=None):
        """
        Modifica el SL y/o TP real dentro de MetaTrader 5 (TRADE_ACTION_SLTP)
        para candado escalonado de Oro, piso SL US30 y Break Even.
        """
        if _is_staging_or_paper():
            acc = mt5.account_info()
            if acc is None or acc.trade_mode != mt5.ACCOUNT_TRADE_MODE_DEMO:
                mode_lbl = _trade_mode_label(acc.trade_mode) if acc is not None else "unknown"
                return False, f"Bloqueo de seguridad staging/paper en sidecar MT5 (modify): trade_mode={mode_lbl} no es DEMO."

        positions = mt5.positions_get(ticket=int(ticket))
        if not positions:
            return False, f"Posición #{ticket} no encontrada en MT5"

        pos = positions[0]
        sym_info = mt5.symbol_info(pos.symbol)
        digits = int(sym_info.digits) if sym_info else 5
        next_sl = round(float(sl), digits) if sl is not None and float(sl) > 0 else pos.sl
        next_tp = round(float(tp), digits) if tp is not None and float(tp) > 0 else pos.tp

        request = {
            "action": mt5.TRADE_ACTION_SLTP,
            "position": pos.ticket,
            "symbol": pos.symbol,
            "sl": float(next_sl),
            "tp": float(next_tp),
            "magic": pos.magic,
        }
        result = mt5.order_send(request)
        if result is None:
            return False, f"Error al modificar SL/TP: {mt5.last_error()}"

        # TRADE_RETCODE_NO_CHANGES (10025) significa que ya está en ese nivel exacto
        if result.retcode not in (mt5.TRADE_RETCODE_DONE, 10025):
            return False, f"MT5 rechazó modificación SL/TP (retcode {result.retcode}): {result.comment}"

        return True, {
            "ticket": pos.ticket,
            "symbol": pos.symbol,
            "sl": next_sl,
            "tp": next_tp,
            "retcode": result.retcode,
        }

    def get_positions(self, magic: int = None):
        positions = mt5.positions_get()
        if positions is None:
            return []

        res = []
        for p in positions:
            if magic and p.magic != magic:
                continue
            res.append({
                "ticket": p.ticket,
                "symbol": p.symbol,
                "side": "buy" if p.type == mt5.ORDER_TYPE_BUY else "sell",
                "lot": p.volume,
                "openPrice": p.price_open,
                "currentPrice": p.price_current,
                "profit": p.profit,
                "sl": p.sl,
                "tp": p.tp,
                "magic": p.magic,
                "comment": p.comment,
                "time": p.time
            })
        return res

    def close_position(self, ticket: int, volume=None):
        if _is_staging_or_paper():
            acc = mt5.account_info()
            if acc is None or acc.trade_mode != mt5.ACCOUNT_TRADE_MODE_DEMO:
                mode_lbl = _trade_mode_label(acc.trade_mode) if acc is not None else "unknown"
                return False, f"Bloqueo de seguridad staging/paper en sidecar MT5 (cierre): trade_mode={mode_lbl} no es DEMO."

        positions = mt5.positions_get(ticket=ticket)
        if not positions:
            return False, f"Posición #{ticket} no encontrada en MT5"

        pos = positions[0]
        sym = pos.symbol
        side = "sell" if pos.type == mt5.ORDER_TYPE_BUY else "buy"
        tick = mt5.symbol_info_tick(sym)
        if not tick:
            return False, f"No se pudo obtener precio para cerrar {sym}"

        close_vol = float(pos.volume)
        if volume is not None and float(volume) > 0:
            sym_info = mt5.symbol_info(sym)
            step = (sym_info.volume_step if sym_info else None) or 0.01
            vol_min = (sym_info.volume_min if sym_info else None) or 0.01
            req_vol = round(round(float(volume) / step) * step, 2)
            close_vol = max(vol_min, min(float(pos.volume), req_vol))

        price = tick.bid if side == "sell" else tick.ask
        close_type = mt5.ORDER_TYPE_SELL if side == "sell" else mt5.ORDER_TYPE_BUY

        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "position": pos.ticket,
            "symbol": sym,
            "volume": close_vol,
            "type": close_type,
            "price": price,
            "deviation": 20,
            "magic": pos.magic,
            "comment": "Orion Partial" if close_vol < pos.volume else "Orion Close",
            "type_time": mt5.ORDER_TIME_GTC,
            "type_filling": mt5.ORDER_FILLING_IOC,
        }

        result = self._send_with_filling_fallback(request)
        if result is None:
            return False, f"Error al cerrar posición: {mt5.last_error()}"

        if result.retcode != mt5.TRADE_RETCODE_DONE:
            return False, f"MT5 rechazó el cierre (retcode {result.retcode}): {result.comment}"

        return True, {
            "ticket": result.order or result.deal,
            "closed_ticket": ticket,
            "volume": close_vol,
            "partial": close_vol < pos.volume,
            "price": result.price
        }

manager = MT5Manager()

class MT5Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, data: dict):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(json.dumps(data).encode("utf-8"))

    def _authorize(self) -> bool:
        # VAL-03: Bloquear cualquier petición proveniente de un navegador web (anti-CSRF/DNS rebinding)
        if self.headers.get("Origin"):
            self._send(403, {"success": False, "error": "Acceso directo desde navegador prohibido"})
            return False
        if not SIDECAR_TOKEN:
            self._send(503, {"success": False, "error": "ORION_MT5_SIDECAR_TOKEN no configurado"})
            return False
        provided = (self.headers.get("X-Orion-Sidecar-Token") or "").strip()
        if not provided or not hmac.compare_digest(provided, SIDECAR_TOKEN):
            self._send(401, {"success": False, "error": "Token de sidecar inválido o ausente"})
            return False
        return True

    def do_OPTIONS(self):
        # No se permite CORS desde navegadores
        self._send(403, {"success": False, "error": "CORS deshabilitado en sidecar MT5"})

    def do_GET(self):
        if not self._authorize():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path == "/status":
            status = manager.get_status()
            self._send(200, {"success": True, "data": status})
        elif path == "/price":
            sym = query.get("symbol", [""])[0]
            if not sym:
                self._send(400, {"success": False, "error": "symbol requerido"})
                return
            price_data, err = manager.get_price(sym)
            if err:
                self._send(400, {"success": False, "error": err})
            else:
                self._send(200, {"success": True, "data": price_data})
        elif path == "/positions":
            magic = int(query.get("magic", [0])[0]) or None
            positions = manager.get_positions(magic)
            self._send(200, {"success": True, "data": positions})
        elif path == "/klines":
            sym = query.get("symbol", [""])[0]
            interval = query.get("interval", ["5m"])[0]
            limit = int(query.get("limit", ["300"])[0] or 300)
            if not sym:
                self._send(400, {"success": False, "error": "symbol requerido"})
                return
            rows, err = manager.get_klines(sym, interval, limit)
            if err:
                self._send(400, {"success": False, "error": err})
            else:
                self._send(200, {"success": True, "data": rows})
        else:
            self._send(404, {"success": False, "error": "Ruta no encontrada"})

    def do_POST(self):
        if not self._authorize():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        length = int(self.headers.get("Content-Length", 0))
        body = {}
        if length > 0:
            try:
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception as e:
                self._send(400, {"success": False, "error": f"JSON inválido: {e}"})
                return

        if path == "/attach":
            ok, res = manager.attach_local()
            if ok:
                self._send(200, {"success": True, "data": res, "message": "Enlazado directo con la app MetaTrader 5"})
            else:
                self._send(400, {"success": False, "error": res})

        elif path == "/connect":
            login = body.get("login")
            password = body.get("password", "")
            server = body.get("server", "")
            if not login:
                ok, res = manager.attach_local()
                if ok:
                    self._send(200, {"success": True, "data": res, "message": "Enlazado directo con la app MetaTrader 5"})
                else:
                    self._send(400, {"success": False, "error": res})
                return

            ok, res = manager.login(int(login), password, server)
            if ok:
                self._send(200, {"success": True, "data": res, "message": "Conectado a MetaTrader 5"})
            else:
                self._send(400, {"success": False, "error": res})

        elif path == "/order":
            symbol = body.get("symbol")
            side = body.get("side")
            volume = float(body.get("lot") or body.get("volume") or 0.01)
            sl = float(body.get("sl") or 0.0)
            tp = float(body.get("tp") or 0.0)
            comment = str(body.get("comment") or "Orion")
            magic = int(body.get("magic") or 20261029)
            order_type = str(body.get("orderType") or body.get("order_type") or "market")
            entry_price = float(body.get("price") or 0.0)

            if not symbol or not side:
                self._send(400, {"success": False, "error": "symbol y side requeridos"})
                return

            ok, res = manager.execute_order(
                symbol, side, volume, sl, tp, comment, magic, order_type, entry_price
            )
            if ok:
                self._send(200, {"success": True, "data": res})
            else:
                self._send(400, {"success": False, "error": res})
        else:
            self._send(404, {"success": False, "error": "Ruta no encontrada"})

    def do_PATCH(self):
        if not self._authorize():
            return
        parsed = urlparse(self.path)
        parts = parsed.path.strip("/").split("/")
        length = int(self.headers.get("Content-Length", 0))
        body = {}
        if length > 0:
            try:
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception as e:
                self._send(400, {"success": False, "error": f"JSON inválido: {e}"})
                return

        if len(parts) == 2 and parts[0] == "positions":
            try:
                ticket = int(parts[1])
                ok, res = manager.modify_position(ticket, body.get("sl"), body.get("tp"))
                if ok:
                    self._send(200, {"success": True, "data": res})
                else:
                    self._send(400, {"success": False, "error": res})
            except Exception as e:
                self._send(400, {"success": False, "error": str(e)})
        else:
            self._send(404, {"success": False, "error": "Ruta no encontrada"})

    def do_DELETE(self):
        if not self._authorize():
            return
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        parts = parsed.path.strip("/").split("/")
        # /positions/:ticket (?volume=0.05 para cierre parcial)
        if len(parts) == 2 and parts[0] == "positions":
            try:
                ticket = int(parts[1])
                vol_param = query.get("volume", [None])[0]
                vol = float(vol_param) if vol_param else None
                ok, res = manager.close_position(ticket, vol)
                if ok:
                    self._send(200, {"success": True, "data": res})
                else:
                    self._send(400, {"success": False, "error": res})
            except Exception as e:
                self._send(400, {"success": False, "error": str(e)})
        else:
            self._send(404, {"success": False, "error": "Ruta no encontrada"})

def run():
    manager.initialize_terminal()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), MT5Handler)
    print(f"[MT5-Sidecar] Servidor nativo de MetaTrader 5 iniciado en http://127.0.0.1:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        mt5.shutdown()
        server.server_close()

if __name__ == "__main__":
    run()

