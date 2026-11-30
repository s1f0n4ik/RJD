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

from app import ice, tunnel
from app.keys import MachineKey, write_private
from app.session import Session
from app.settings import Settings, Target, load, signature

logger = logging.getLogger(__name__)

STATE_FILE = "remote-state.json"
OPEN_TIMEOUT_S = 10
SETTINGS_POLL_S = 2
BACKOFF_S = (2, 4, 8, 16, 30)
# Карточка отключена или заявка отклонена на сервере: повтор раз в 10 минут
DISABLED_RETRY_S = 600
# Отказы сервера: другие адреса пула ведут к тому же серверу, круг прерывается
REFUSALS = ("disabled", "rejected", "auth")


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
                             "last_ok_at": previous.get("last_ok_at"), "next_attempt_at": None,
                             "card": None, "rtt_ms": None, "sent": None}
        # Последние удачные ответы локальных источников и время их получения: переживают переподключение к серверу
        self.known: dict = {}
        self.known_at: dict = {}
        # Сообщения и потоки следующих этапов (ice, release, entrance): обработчики снаружи
        self.on_ctl = None
        self.on_stream = None
        # Сеанс с сервером, пока он идёт: через него ретранслятор мастера открывает потоки. Список ICE от сервера для мастера
        self.session: Optional[Session] = None
        self.ice = ice.IceFile(data)
        # Доставка релиза и профиля с сервера (B6): ставит себя сама
        self.delivery = None

    def wake(self) -> None:
        self._wake.set()

    def snapshot(self) -> dict:
        own_ca = bool(self._settings and self._settings.ca_pem)
        return {**self.status, "now": now_ms(), "ca": own_ca, "attempts": self.attempts,
                "key": {"fingerprint": self.key.fingerprint, "created_at": int(self.key.created_at * 1000)},
                "delivery": self.delivery.view() if self.delivery else None}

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
            if outcome == "disabled":
                failures = 0
                self._set("disabled", server=self.status["server"], next_attempt_at=now_ms() + DISABLED_RETRY_S * 1000)
                await self._pause(DISABLED_RETRY_S)
                continue
            if outcome in ("rejected", "auth"):
                failures += 1
                delay = backoff(failures)
                self._set("rejected" if outcome == "rejected" else "noconn", None if outcome == "rejected" else "auth",
                          server=self.status["server"], next_attempt_at=now_ms() + int(delay * 1000))
                await self._pause(delay)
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
        # restart — настройки сменились (в том числе пока держали связь); dropped — сеанс был установлен и оборвался;
        # failed — ни один адрес не довёл рукопожатие до welcome. Сбой до welcome ведёт к следующему адресу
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
            if code in REFUSALS:
                self._attempt(target, "ok")
                return code, codes
            self._attempt(target, code)
            codes.append(code)
        return "failed", codes

    async def _connect(self, target: Target, context: ssl.SSLContext) -> Optional[str]:
        # None — сеанс был и закрыт сменой настроек; closed — был и оборвался; иначе код ошибки.
        # Успех связи фиксирует сессия после welcome (established)
        url = f"wss://{target.server}/agent"
        try:
            async with websockets.connect(url, ssl=context, open_timeout=OPEN_TIMEOUT_S, max_size=tunnel.MAX_FRAME) as socket:
                logger.info(f"Connected to {url}")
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
        except Exception:
            # Неожиданный ответ сервера не останавливает агента: попытка на этом адресе считается неудачной
            logger.exception(f"Session with {target.server} failed")
            return "handshake"

    async def _hold(self, socket, target: Target) -> Optional[str]:
        # Протокол туннеля: сессия до обрыва, отказа сервера или смены настроек
        self.session = Session(self, socket, target)
        try:
            outcome = await self.session.run()
        finally:
            self.session = None
        self.status.update({"card": None, "rtt_ms": None})
        if outcome is None:
            self._restart = False
            await socket.close()
            return None
        if outcome == "closed":
            logger.warning(f"Server {target.server} closed the connection")
            self._attempt(target, "closed")
        await socket.close()
        return outcome

    # ── Для сессии ──

    def established(self, target: Target, state: str, card: Optional[dict]) -> None:
        # Сервер принял ключ (welcome): адрес отвечает, связь есть
        connected = now_ms()
        self._attempt(target, "ok", connected)
        self.status["card"] = card
        self._set(state, server=target.server, connected_at=connected, last_ok_at=connected)

    def update_session(self, state: Optional[str] = None, **fields) -> None:
        # Состояние связи, карточка, задержка, отправленные сведения — для раздела и плашки
        changed = False
        for key, value in fields.items():
            if self.status.get(key) != value:
                self.status[key] = value
                changed = True
        if state and state != self.status["state"]:
            self._set(state, server=self.status["server"], connected_at=self.status["connected_at"])
        elif changed and "rtt_ms" not in fields:
            self._write_state()

    def wake_pending(self) -> bool:
        if self._wake.is_set():
            self._wake.clear()
            return True
        return False

    def restart_pending(self) -> bool:
        return self._restart

    def loaded_signature(self) -> tuple:
        return self._signature

    def current_settings(self) -> Settings:
        return self._settings

    def reload(self) -> None:
        self._reload()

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
        # Доступ выключен, карточка отключена или ключ ждёт подтверждения: учётные данные сервера не раздаются платам.
        # Обрыв связи файл не трогает: прямой путь к coturn может работать и без туннеля
        if state in ("off", "disabled", "wait"):
            self.ice.clear()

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
