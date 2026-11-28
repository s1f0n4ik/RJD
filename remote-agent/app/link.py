# Связь с сервером: включённые адреса сверху вниз, wss://<адрес>/agent, состояние и повторы.
# Подключившись, агент держит этот адрес, пока соединение не оборвётся или адрес не уйдёт из списка; затем снова с первого.
import asyncio
import json
import logging
import random
import ssl
import time
from pathlib import Path
from typing import Optional

import websockets

from app.keys import MachineKey, write_private
from app.settings import Settings, Target, load, signature

logger = logging.getLogger(__name__)

STATE_FILE = "remote-state.json"
OPEN_TIMEOUT_S = 10
SETTINGS_POLL_S = 2
BACKOFF_S = (2, 4, 8, 16, 30)


def now_ms() -> int:
    return int(time.time() * 1000)


def backoff(failures: int) -> float:
    base = BACKOFF_S[min(failures, len(BACKOFF_S)) - 1]
    return base * random.uniform(0.8, 1.2)


def tls_context(ca_pem: str) -> ssl.SSLContext:
    # Свой УЦ — только он; без него — публичные УЦ образа. Имя сервера проверяется всегда
    if ca_pem:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cadata=ca_pem)
    else:
        context = ssl.create_default_context()
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


class Link:
    def __init__(self, data: Path, key: MachineKey):
        self.data = data
        self.key = key
        self._wake = asyncio.Event()
        self._restart = False
        self._settings: Optional[Settings] = None
        self._signature: tuple = ()
        self._written = False
        # Последняя попытка по каждой строке списка: {"at", "result", "since"}; result — "ok" или код ошибки
        self.attempts: dict[str, dict] = {}
        previous = self._read_state()
        self.status: dict = {"state": "off", "error": None, "server": "", "since": now_ms(), "connected_at": None,
                             "last_ok_at": previous.get("last_ok_at"), "next_attempt_at": None}

    def wake(self) -> None:
        self._wake.set()

    def snapshot(self) -> dict:
        own_ca = bool(self._settings and self._settings.ca_pem)
        return {**self.status, "now": now_ms(), "ca": own_ca, "attempts": self.attempts,
                "key": {"fingerprint": self.key.fingerprint, "created_at": int(self.key.created_at * 1000)}}

    async def run(self) -> None:
        failures = 0
        target = None
        while True:
            self._reload()
            settings = self._settings
            # Новый список адресов или сертификат — повторы считаются заново
            if (settings.targets, settings.ca_pem) != target:
                target, failures = (settings.targets, settings.ca_pem), 0
            if not settings.enabled:
                failures = 0
                self._set("off", server=self._first(settings))
                await self._pause(None)
                continue
            if settings.problem:
                self._set("noconn", settings.problem, server="")
                await self._pause(None)
                continue
            try:
                context = tls_context(settings.ca_pem)
            except (ssl.SSLError, ValueError, TypeError) as error:
                logger.error(f"Root certificate {self.data / 'remote-ca.pem'} is unusable: {error}")
                self._set("noconn", "bad_ca", server=self._first(settings))
                await self._pause(None)
                continue

            outcome, codes = await self._round(settings, context)
            if outcome == "restart":
                failures = 0
                continue
            if outcome == "dropped":
                # Обрыв после связи: снова с первого адреса после короткой паузы
                failures = 0
                delay = backoff(1)
                self._set("noconn", "closed", server=self.status["server"], next_attempt_at=now_ms() + int(delay * 1000))
                await self._pause(delay)
                continue
            failures += 1
            delay = backoff(failures)
            error = "cert" if "cert" in codes else codes[0]
            self._set("cert" if error == "cert" else "noconn", error, server=self._first(settings),
                      next_attempt_at=now_ms() + int(delay * 1000))
            await self._pause(delay)

    async def _round(self, settings: Settings, context: ssl.SSLContext) -> tuple[str, list[str]]:
        # restart — настройки сменились (в том числе пока держали связь); dropped — связь была и оборвалась; failed — никто не ответил
        codes = []
        for target in settings.targets:
            if self._settings_changed():
                return "restart", codes
            self._set("connecting", server=target.server, next_attempt_at=None)
            self._restart = False
            code = await self._connect(target, context)
            if code is None:
                return "restart", codes
            if code == "closed":
                return "dropped", codes
            self._attempt(target, code)
            codes.append(code)
        return "failed", codes

    async def _connect(self, target: Target, context: ssl.SSLContext) -> Optional[str]:
        # None — соединение было и закрыто сменой настроек; closed — было и оборвалось; иначе код ошибки
        url = f"wss://{target.server}/agent"
        try:
            async with websockets.connect(url, ssl=context, open_timeout=OPEN_TIMEOUT_S, max_size=None) as socket:
                logger.info(f"Connected to {url}")
                connected = now_ms()
                self._attempt(target, "ok", connected)
                self._set("connecting", server=target.server, connected_at=connected, last_ok_at=connected)
                return await self._hold(socket, target)
        except ssl.SSLCertVerificationError as error:
            logger.warning(f"Server {target.server} certificate rejected: {error.verify_message or error}")
            return "cert"
        except (asyncio.TimeoutError, TimeoutError):
            logger.warning(f"Server {target.server} did not answer in {OPEN_TIMEOUT_S} s")
            return "timeout"
        except websockets.exceptions.InvalidStatusCode as error:
            logger.warning(f"Server {target.server} refused the agent endpoint: HTTP {error.status_code}")
            return "refused"
        except (OSError, ssl.SSLError, websockets.exceptions.WebSocketException) as error:
            logger.warning(f"Server {target.server} is unreachable: {error}")
            return "unreachable"
        except ValueError as error:
            logger.warning(f"Server address {target.server} is not usable: {error}")
            return "bad_server"

    async def _hold(self, socket, target: Target) -> Optional[str]:
        # Протокол туннеля появится вместе с сервером (этап B2); сейчас соединение держится до закрытия или смены настроек
        reader = asyncio.create_task(self._drain(socket))
        try:
            while not reader.done():
                await asyncio.wait({reader}, timeout=SETTINGS_POLL_S)
                if self._wake.is_set() or signature(self.data) != self._signature:
                    self._wake.clear()
                    before = self._settings
                    self._reload()
                    # Перестановка строк и правка других адресов связь не рвут
                    # Неполадка настроек (например, файл УЦ испорчен при связи по публичным УЦ) — тоже повод закрыть
                    keeps = (self._settings.enabled and not self._settings.problem and self._settings.ca_pem == before.ca_pem
                             and any(t.server == target.server for t in self._settings.targets))
                    if not keeps or self._restart:
                        self._restart = False
                        logger.info("Machine key or remote access settings changed, closing the server connection")
                        await socket.close()
                        return None
            logger.warning(f"Server {target.server} closed the connection")
            self._attempt(target, "closed")
            return "closed"
        finally:
            reader.cancel()

    async def _drain(self, socket) -> None:
        async for _ in socket:
            pass

    def drop(self) -> None:
        # Новый ключ: текущее соединение закрывается, следующее идёт уже с ним
        self._restart = True
        self.wake()

    async def _pause(self, seconds: Optional[float]) -> None:
        # Ждёт срок, «Проверить связь» или правку настроек
        deadline = None if seconds is None else time.monotonic() + seconds
        while deadline is None or time.monotonic() < deadline:
            left = SETTINGS_POLL_S if deadline is None else min(SETTINGS_POLL_S, max(0.0, deadline - time.monotonic()))
            try:
                await asyncio.wait_for(self._wake.wait(), left)
                self._wake.clear()
                return
            except asyncio.TimeoutError:
                if signature(self.data) != self._signature:
                    return

    def _settings_changed(self) -> bool:
        if self._wake.is_set() or signature(self.data) != self._signature:
            self._wake.clear()
            return True
        return False

    def _reload(self) -> None:
        self._signature = signature(self.data)
        self._settings = load(self.data)
        listed = {target.address for target in self._settings.targets}
        self.attempts = {address: value for address, value in self.attempts.items() if address in listed}

    @staticmethod
    def _first(settings: Settings) -> str:
        return settings.targets[0].server if settings.targets else ""

    def _attempt(self, target: Target, result: str, at: Optional[int] = None) -> None:
        at = at or now_ms()
        previous = self.attempts.get(target.address)
        since = previous["since"] if previous and previous["result"] == result else at
        self.attempts[target.address] = {"at": at, "result": result, "since": since}

    def _set(self, state: str, error: Optional[str] = None, *, server: str,
             connected_at: Optional[int] = None, last_ok_at: Optional[int] = None, next_attempt_at: Optional[int] = None) -> None:
        changed = (state, error) != (self.status["state"], self.status["error"])
        self.status.update({
            "state": state, "error": error, "server": server,
            "since": now_ms() if changed else self.status["since"],
            "connected_at": connected_at, "next_attempt_at": next_attempt_at,
            "last_ok_at": last_ok_at or self.status["last_ok_at"],
        })
        if changed:
            logger.info(f"State {state}" + (f" ({error})" if error else ""))
        if changed or last_ok_at or not self._written:
            self._write_state()

    def _read_state(self) -> dict:
        try:
            value = json.loads((self.data / STATE_FILE).read_text(encoding="utf-8"))
            return value if isinstance(value, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write_state(self) -> None:
        self._written = True
        try:
            write_private(self.data / STATE_FILE, json.dumps(self.status).encode())
        except OSError as error:
            logger.error(f"Cannot write {self.data / STATE_FILE}: {error}")
