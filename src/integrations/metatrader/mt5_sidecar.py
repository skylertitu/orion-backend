"""
MetaTrader 5 Native Desktop Sidecar for Orion
Se conecta directamente a la terminal MT5 de Windows usando la librería oficial MetaTrader5 de MetaQuotes.
Permite autenticación directa con Login, Contraseña y Servidor (sin EAs en gráficos).
"""

import os
import sys
import json
import hmac
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs
import MetaTrader5 as mt5

PORT = int(os.environ.get("ORION_MT5_SIDECAR_PORT", "5558"))
SIDECAR_TOKEN = os.environ.get("ORION_MT5_SIDECAR_TOKEN", "").strip()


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
        raw = symbol.strip().upper()
        if mt5.symbol_select(raw, True) and mt5.symbol_info(raw) is not None:
            return raw
        # Auto-resolver sufijos comunes de brokers (ej. EURUSDm, EURUSD.a, XAUUSD.i)
        matches = mt5.symbols_get(f"{raw}*")
        if matches:
            for m in matches:
                if mt5.symbol_select(m.name, True):
                    return m.name
        return raw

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

    def execute_order(self, symbol: str, side: str, volume: float, sl: float = 0.0, tp: float = 0.0, comment: str = "Orion", magic: int = 20261029):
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

        order_type = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
        price = tick.ask if side == "buy" else tick.bid

        # Normalizar volumen
        sym_info = mt5.symbol_info(symbol)
        if sym_info:
            step = sym_info.volume_step or 0.01
            volume = round(round(volume / step) * step, 2)
            if volume < sym_info.volume_min:
                volume = sym_info.volume_min

        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "symbol": symbol,
            "volume": float(volume),
            "type": order_type,
            "price": price,
            "deviation": 20,
            "magic": int(magic),
            "comment": comment[:31],
            "type_time": mt5.ORDER_TIME_GTC,
            "type_filling": mt5.ORDER_FILLING_IOC,
        }

        if sl > 0:
            request["sl"] = float(sl)
        if tp > 0:
            request["tp"] = float(tp)

        result = self._send_with_filling_fallback(request)
        if result is None:
            return False, f"Error al enviar orden: {mt5.last_error()}"

        if result.retcode != mt5.TRADE_RETCODE_DONE:
            return False, f"MT5 rechazó la orden (retcode {result.retcode}): {result.comment}"

        return True, {
            "ticket": result.order or result.deal,
            "symbol": symbol,
            "side": side,
            "volume": result.volume,
            "price": result.price,
            "comment": result.comment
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

    def close_position(self, ticket: int):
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

        price = tick.bid if side == "sell" else tick.ask
        close_type = mt5.ORDER_TYPE_SELL if side == "sell" else mt5.ORDER_TYPE_BUY

        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "position": pos.ticket,
            "symbol": sym,
            "volume": pos.volume,
            "type": close_type,
            "price": price,
            "deviation": 20,
            "magic": pos.magic,
            "comment": "Orion Close",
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

            if not symbol or not side:
                self._send(400, {"success": False, "error": "symbol y side requeridos"})
                return

            ok, res = manager.execute_order(symbol, side, volume, sl, tp, comment, magic)
            if ok:
                self._send(200, {"success": True, "data": res})
            else:
                self._send(400, {"success": False, "error": res})
        else:
            self._send(404, {"success": False, "error": "Ruta no encontrada"})

    def do_DELETE(self):
        if not self._authorize():
            return
        parsed = urlparse(self.path)
        parts = parsed.path.strip("/").split("/")
        # /positions/:ticket
        if len(parts) == 2 and parts[0] == "positions":
            try:
                ticket = int(parts[1])
                ok, res = manager.close_position(ticket)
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

