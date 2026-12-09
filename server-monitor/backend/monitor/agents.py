# Слушатель туннелей агентов (10443): только wss://…/agent; проверка подлинности по ключу и сообщения агента (tunnel-protocol.md)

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

from monitor import ice, tunnel
from monitor.config import Settings
from monitor.fleet import Conn, Fleet

logger = logging.getLogger(__name__)

AGENT_PATH = "/agent"
AUTH_TIMEOUT_S = 10
# Подпись агента: nonce || server_fp || метка протокола
SIGN_LABEL = b"rjd-remote-v1"
EXPIRE_CHECK_S = 5
# Ретранслятор мастера (B5): потоки turn, которые открывает агент, — к coturn сервера по TCP
TURN_STREAMS_MAX = 32
TURN_CONNECT_S = 10
# Тот же ключ пришёл, пока прежнее соединение числится на связи: прежнее проверяется ping'ом (агент ждёт ответа на вход
# 10 с). Не ответило — плата перезагрузилась или связь оборвалась, его место занимает новое. Молчит дольше SILENT_S
# (сигнал агента — раз в 15 с) — заменяется без проверки
PROBE_S = 5
SILENT_S = 20


def fingerprint(public_raw: bytes) -> str:
    return "SHA256:" + hashlib.sha256(public_raw).hexdigest()


class Agents:
    def __init__(self, settings: Settings, fleet: Optional[Fleet] = None, server_fp: Callable[[object], str] = lambda ws: "",
                 on_ctl: Optional[Callable[[Conn, dict], None]] = None, catalog=None,
                 turn_hosts: Optional[Callable[[], list]] = None):
        self.settings = settings
        self.fleet = fleet
        # Адреса coturn с экрана «Сеть»; без них — найденные сервером
        self.turn_hosts = turn_hosts
        # Отпечаток сертификата, отданного в TLS этого соединения
        self.server_fp = server_fp
        # Релизы и профили (B6): предложения машинам, файлы, ход доставки
        self.catalog = catalog
        # Сообщения агента сверх сигнала, сведений и снимка (fetch, delivery): обработчик снаружи
        self.on_ctl = on_ctl or (catalog.on_ctl if catalog else None)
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
            elif kind == "card_applied":
                self.fleet.card_applied(conn, message)
            elif kind == "detections":
                self.fleet.detections(conn, message)
            elif kind == "frames_next":
                self.fleet.frames_next(conn)
            elif kind == "frame":
                self.fleet.frame(conn, message)
            elif self.on_ctl:
                self.on_ctl(conn, message)
            else:
                logger.info("Agent %s: unknown message %r skipped", conn.fp, kind)

        def admit(stream: tunnel.Stream) -> str:
            # Поток агента — ретранслятор мастера или картинка журнала принятой машины в текущем соединении, по порядку кадров
            if stream.meta.get("kind") == "frame":
                return self.fleet.admit_frame(conn, stream.meta) if conn is not None else "not available"
            if stream.meta.get("kind") != "tcp" or stream.meta.get("target") != "turn":
                return "unknown target"
            if conn is None or not conn.machine_id or not self.fleet.current(conn):
                return "not available"
            if conn.turn_streams >= TURN_STREAMS_MAX:
                return "too many relay streams"
            conn.turn_streams += 1
            return ""

        async def on_open(stream: tunnel.Stream) -> None:
            if stream.meta.get("kind") == "frame":
                await self.fleet.receive_frame(conn, stream)
                return
            try:
                await self.relay(stream)
            finally:
                conn.turn_streams -= 1

        mux = tunnel.Mux(ws, server_side=True, on_ctl=on_ctl, on_open=on_open, admit=admit)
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
            existing = self.fleet.live.get(fresh.fp)
            if existing is not None and not await self.answers(existing):
                if self.fleet.live.get(fresh.fp) is existing:
                    logger.info("Agent %s connected again from %s, the previous connection does not answer: replaced", fresh.fp, ip)
                    existing.close()
                    self.fleet.disconnected(existing)
            welcome = self.fleet.connected(fresh, base64.b64encode(public_raw).decode("ascii"))
            mux.send_ctl(welcome)
            if welcome["t"] != "welcome" or welcome["state"] not in ("wait", "on"):
                await self._last(mux)
                return
            conn = fresh
            # Полное объявление адресов, в том числе пустое: агент убирает из пула пропавшие адреса сервера
            mux.send_ctl({"t": "servers", "addresses": list(self.fleet.advertised)})
            if conn.machine_id:
                try:
                    # Правка карточки, которую машина ещё не получила (C1); повтор — на плановой проверке.
                    # Курсор журнала парка (C3): агент досылает закрытые обнаружения после него
                    self.fleet.push_card(conn)
                    self.fleet.journal_start(conn)
                except Exception:
                    logger.exception("Machine card for machine %s is not sent", conn.machine_id)
                try:
                    self.send_ice(conn)
                except Exception:
                    # Повтор — на плановой проверке: ice_machine не выставлен
                    logger.exception("ICE servers for machine %s are not sent", conn.machine_id)
                if self.catalog:
                    try:
                        self.catalog.offer(conn)
                    except Exception:
                        # Повтор — на плановой проверке: предложения отправляются, пока не совпадут с отправленными
                        logger.exception("Offer for machine %s is not sent", conn.machine_id)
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

    @staticmethod
    async def answers(conn: Conn) -> bool:
        # Прежнее соединение того же ключа живо: недавний сигнал и ответ на ping
        if time.monotonic() - conn.last_beat >= SILENT_S:
            return False
        ws = getattr(conn.mux, "ws", None)
        if ws is None or not hasattr(ws, "ping"):
            return True
        async def ping() -> None:
            await (await ws.ping())
        try:
            await asyncio.wait_for(ping(), PROBE_S)
            return True
        except (asyncio.TimeoutError, websockets.ConnectionClosed, RuntimeError):
            return False

    def send_ice(self, conn: Conn) -> None:
        # Учётные данные coturn для плат машины; новые — когда карточка стала другой, срок подходит к концу или
        # администратор сменил адреса coturn
        hosts = self.turn_hosts() if self.turn_hosts else None
        message, renew_at = ice.machine_message(self.settings, conn.machine_id, conn.fp, hosts=hosts)
        conn.send(message, key="ice")
        conn.ice_machine, conn.ice_renew_at = conn.machine_id, renew_at

    def renew_ice(self) -> None:
        # Сбой выдачи одной машине (секрет coturn не читается) — повтор на следующей проверке, остальные не ждут
        for conn in list(self.fleet.live.values()):
            if conn.machine_id and (conn.ice_machine != conn.machine_id or ice.due(conn.ice_renew_at)):
                try:
                    self.send_ice(conn)
                except Exception:
                    logger.exception("ICE servers for machine %s are not sent", conn.machine_id)

    async def relay(self, stream: tunnel.Stream) -> None:
        # Ретранслятор мастера: байты TURN поверх TCP как есть, от агента к coturn сервера
        try:
            reader, writer = await asyncio.wait_for(asyncio.open_connection(*self.settings.turn_upstream), TURN_CONNECT_S)
        except (OSError, asyncio.TimeoutError) as error:
            logger.warning("coturn %s:%s is unavailable for the master relay: %s", *self.settings.turn_upstream, error)
            stream.close("turn unavailable")
            return
        await tunnel.pipe(stream, reader, writer)

    def push_cards(self) -> None:
        # Правки карточек, которые машины на связи ещё не подтвердили (C1)
        self.fleet.push_cards()

    def clean_journal(self) -> None:
        # Журнал парка (C3): обнаружения старше срока хранения, не чаще раза в час
        self.fleet.clean_journal()

    async def _expire_loop(self) -> None:
        # Шаги независимы: сбой одного (база, файл секрета) не останавливает ни другой, ни следующие проверки
        while True:
            await asyncio.sleep(EXPIRE_CHECK_S)
            if not self.fleet:
                continue
            steps = (self.fleet.expire, self.renew_ice, self.push_cards, self.clean_journal) + ((self.catalog.offer_all,) if self.catalog else ())
            for step in steps:
                try:
                    step()
                except Exception:
                    logger.exception("Periodic agent check %s failed", step.__name__)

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
