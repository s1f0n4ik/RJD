# Слушатель туннелей агентов (443): только wss://…/agent; проверка подлинности по ключу и сообщения агента (tunnel-protocol.md)

import asyncio
import base64
import binascii
import hashlib
import logging
import os
import ssl
import time
from http import HTTPStatus
from typing import Callable, Optional

import websockets
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from websockets.server import WebSocketServerProtocol

from monitor import tunnel
from monitor.config import Settings
from monitor.fleet import Conn, Fleet

logger = logging.getLogger(__name__)

AGENT_PATH = "/agent"
AUTH_TIMEOUT_S = 10
# Подпись агента: nonce || server_fp || метка протокола
SIGN_LABEL = b"rjd-remote-v1"
EXPIRE_CHECK_S = 5


def fingerprint(public_raw: bytes) -> str:
    return "SHA256:" + hashlib.sha256(public_raw).hexdigest()


class Agents:
    def __init__(self, settings: Settings, fleet: Optional[Fleet] = None, server_fp: Callable[[object], str] = lambda ws: "",
                 on_ctl: Optional[Callable[[Conn, dict], None]] = None):
        self.settings = settings
        self.fleet = fleet
        # Отпечаток сертификата, отданного в TLS этого соединения
        self.server_fp = server_fp
        # Сообщения следующих этапов (ice, release, …): обработчик снаружи
        self.on_ctl = on_ctl
        self.server = None
        self._expire: Optional[asyncio.Task] = None

    async def _process_request(self, path: str, headers):
        if path.split("?", 1)[0] != AGENT_PATH:
            return HTTPStatus.NOT_FOUND, [("Content-Type", "text/plain")], b"Not found\n"
        return None

    async def _serve(self, ws: WebSocketServerProtocol) -> None:
        try:
            if self.fleet is None:
                await ws.close(1013, "tunnel protocol is not enabled")
                return
            await self.session(ws)
        except websockets.ConnectionClosed:
            pass
        except Exception:
            logger.exception("Agent connection from %s failed", ws.remote_address)

    async def session(self, ws: WebSocketServerProtocol) -> None:
        ip = ws.remote_address[0] if ws.remote_address else ""
        nonce = os.urandom(32)
        server_fp = self.server_fp(ws)
        authed = asyncio.get_running_loop().create_future()
        conn: Optional[Conn] = None

        async def on_ctl(message: dict) -> None:
            nonlocal conn
            kind = message.get("t")
            if conn is None:
                if kind != "auth" or authed.done():
                    raise tunnel.ProtocolError("auth expected")
                authed.set_result(message)
                return
            # Соединение вытеснено, ключ отозван или карточка отключена: уже принятые сообщения не трогают карточку
            if not self.fleet.current(conn):
                return
            if kind == "heartbeat":
                self.fleet.heartbeat(conn, message.get("rtt_ms"))
                at = message.get("at")
                conn.send({"t": "pong", "at": at if isinstance(at, int) and not isinstance(at, bool) else None}, key="pong")
            elif kind == "identity":
                self.fleet.identity(conn, message)
            elif kind == "snapshot":
                self.fleet.snapshot(conn, message)
            elif self.on_ctl:
                self.on_ctl(conn, message)
            else:
                logger.info("Agent %s: unknown message %r skipped", conn.fp, kind)

        mux = tunnel.Mux(ws, server_side=True, on_ctl=on_ctl)
        reader = asyncio.create_task(mux.run())
        try:
            mux.send_ctl({"t": "hello", "v": tunnel.VERSION, "nonce": base64.b64encode(nonce).decode("ascii"), "server_fp": server_fp})
            done, _ = await asyncio.wait({reader, authed}, timeout=AUTH_TIMEOUT_S, return_when=asyncio.FIRST_COMPLETED)
            if authed not in done:
                logger.info("Agent %s did not authenticate in %s s", ip, AUTH_TIMEOUT_S)
                return
            auth = authed.result()
            public_raw = self.verify(auth, nonce, server_fp)
            if public_raw is None:
                mux.send_ctl({"t": "reject", "reason": "auth"})
                await self._last(mux)
                return
            agent = auth.get("agent") if isinstance(auth.get("agent"), dict) else {}
            if auth.get("v", tunnel.VERSION) != tunnel.VERSION:
                mux.send_ctl({"t": "reject", "reason": "version"})
                await self._last(mux)
                return
            fresh = Conn(fp=fingerprint(public_raw), ip=ip, mux=mux, close=lambda: asyncio.ensure_future(self._close(mux, ws)),
                         connected_at=int(time.time() * 1000),
                         agent={"version": str(agent.get("version", ""))[:64], "tag": str(agent.get("tag", ""))[:64]})
            welcome = self.fleet.connected(fresh, base64.b64encode(public_raw).decode("ascii"))
            mux.send_ctl(welcome)
            if welcome["t"] != "welcome" or welcome["state"] not in ("wait", "on"):
                await self._last(mux)
                return
            conn = fresh
            # Полное объявление адресов, в том числе пустое: агент убирает из пула пропавшие адреса сервера
            mux.send_ctl({"t": "servers", "addresses": list(self.fleet.advertised)})
            await reader
        except (websockets.ConnectionClosed, tunnel.ProtocolError) as error:
            logger.info("Agent %s closed: %s", conn.fp if conn else ip, error)
        finally:
            if conn is not None:
                self.fleet.disconnected(conn)
            reader.cancel()
            mux.shutdown()
            await ws.close()

    @staticmethod
    async def _last(mux: tunnel.Mux) -> None:
        # Последнее сообщение (отказ, «карточка отключена») уходит до закрытия; недоставленное — в журнал
        if not await mux.flush():
            logger.warning("Agent connection closed before its last message was sent: %s", mux.close_reason or "send queue timeout")

    async def _close(self, mux: tunnel.Mux, ws: WebSocketServerProtocol) -> None:
        await self._last(mux)
        await ws.close()

    @staticmethod
    def verify(auth: dict, nonce: bytes, server_fp: str) -> Optional[bytes]:
        try:
            public_raw = base64.b64decode(str(auth.get("key", "")), validate=True)
            signature = base64.b64decode(str(auth.get("sig", "")), validate=True)
            if len(public_raw) != 32:
                return None
            Ed25519PublicKey.from_public_bytes(public_raw).verify(signature, nonce + server_fp.encode("ascii") + SIGN_LABEL)
            return public_raw
        except (binascii.Error, ValueError, InvalidSignature):
            return None

    async def _expire_loop(self) -> None:
        while True:
            await asyncio.sleep(EXPIRE_CHECK_S)
            if self.fleet:
                self.fleet.expire()

    async def start(self, ssl_context: ssl.SSLContext) -> None:
        self.server = await websockets.serve(
            self._serve, self.settings.bind, self.settings.agents_port, ssl=ssl_context,
            process_request=self._process_request, max_size=tunnel.MAX_FRAME, ping_interval=None,
            compression=None, server_header=None,
        )
        self._expire = asyncio.create_task(self._expire_loop())
        logger.info("Agent tunnels listening on %s:%s", self.settings.bind, self.settings.agents_port)

    async def stop(self) -> None:
        if self._expire:
            self._expire.cancel()
        if self.server:
            self.server.close()
            await self.server.wait_closed()
