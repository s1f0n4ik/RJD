# Видео через сервер (B5): список ICE от сервера — в remote-ice.json для мастера (строки «от сервера», строку ретранслятора
# мастер выводит сам по relay_port), и ретранслятор мастера — TCP-порт в ЛВС машины, каждое соединение которого идёт
# потоком туннеля к coturn сервера. Ретранслятор работает, пока карточка машины принята (сеанс в состоянии on)
import asyncio
import ipaddress
import json
import logging
import re
import time
from pathlib import Path
from typing import Optional

from app import tunnel
from app.keys import write_private

logger = logging.getLogger(__name__)

ICE_FILE = "remote-ice.json"
SETTINGS_FILE = "remote.json"
ROWS_MAX = 8
FIELD_MAX = 512
# Грамматика мастера (remote_settings._valid_url): имя или IPv6 в скобках, порт, транспорт
TURN_URL = re.compile(r"turns?:(?P<host>[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\]):(?P<port>[0-9]{1,5})\?transport=(udp|tcp)")
DEFAULT_RELAY_PORT = 3478
RELAY_CONNECTIONS_MAX = 32
RELAY_CHECK_S = 2
# Порт занят: новая попытка не раньше этого, в журнал — один раз
RELAY_RETRY_S = 30


def _row(entry) -> Optional[dict]:
    if not isinstance(entry, dict) or not isinstance(entry.get("urls"), str):
        return None
    match = TURN_URL.fullmatch(entry["urls"])
    if not match or not 1 <= int(match["port"]) <= 65535:
        return None
    if match["host"].startswith("["):
        try:
            ipaddress.IPv6Address(match["host"][1:-1])
        except ValueError:
            return None
    username, credential = entry.get("username"), entry.get("credential")
    if not all(isinstance(v, str) and 0 < len(v) <= FIELD_MAX for v in (username, credential)):
        return None
    return {"urls": entry["urls"], "username": username, "credential": credential}


def parse(message: dict) -> Optional[tuple[list[dict], Optional[int]]]:
    # Сообщение ice сервера → (строки, срок); None — не по контракту
    entries, expires = message.get("ice_servers"), message.get("expires")
    if not isinstance(entries, list) or len(entries) > ROWS_MAX:
        return None
    rows = [_row(entry) for entry in entries]
    if any(row is None for row in rows) or (rows and (type(expires) is not int or expires <= time.time())):
        return None
    return rows, expires if rows else None


class IceFile:
    # Что должно лежать в remote-ice.json: строки сервера, срок и порт, на котором ретранслятор действительно слушает.
    # Запись — атомарно; сбой файловой системы не трогает сеанс, запись повторяется на следующей сверке
    def __init__(self, data: Path):
        self.path = data / ICE_FILE
        self.rows: list[dict] = []
        self.expires: Optional[int] = None
        self.relay_port: Optional[int] = None
        self._written: Optional[bytes] = None
        self._failed = False
        try:
            saved = json.loads(self.path.read_bytes())
        except FileNotFoundError:
            return
        except (OSError, ValueError):
            saved = None
        parsed = parse(saved) if isinstance(saved, dict) else None
        if parsed and parsed[0]:
            # После перезапуска агента прежний список действует до ответа сервера: ревизия пакетов плат не скачет
            self.rows, self.expires = parsed
            port = saved.get("relay_port")
            self.relay_port = port if type(port) is int and 1 <= port <= 65535 else None
            self._written = self._content()
        else:
            # Просроченный или испорченный файл убирается при первой сверке
            self._written = b"stale"

    def _content(self) -> Optional[bytes]:
        if not self.rows:
            return None
        return json.dumps({"ice_servers": self.rows, "expires": self.expires, "relay_port": self.relay_port}).encode()

    def set_servers(self, rows: list[dict], expires: Optional[int]) -> None:
        self.rows, self.expires = rows, expires
        self.sync()

    def clear(self) -> None:
        # Карточка отключена, доступ выключен, ключ ждёт подтверждения: учётные данные сервера платам не раздаются
        self.rows, self.expires = [], None
        self.sync()

    def set_relay(self, port: Optional[int]) -> None:
        self.relay_port = port
        self.sync()

    def sync(self) -> None:
        content = self._content()
        if content == self._written and not self._failed:
            return
        try:
            if content is None:
                self.path.unlink(missing_ok=True)
                logger.info("ICE servers of the fleet server removed")
            else:
                write_private(self.path, content)
        except OSError as error:
            if not self._failed:
                logger.error(f"Cannot update {self.path}: {error}")
            self._failed = True
            return
        self._written, self._failed = content, False


def relay_port(data: Path) -> int:
    try:
        port = json.loads((data / SETTINGS_FILE).read_text(encoding="utf-8")).get("relay_port")
    except (OSError, ValueError, AttributeError):
        return DEFAULT_RELAY_PORT
    return port if type(port) is int and 1 <= port <= 65535 else DEFAULT_RELAY_PORT


def from_lan(peer) -> bool:
    # Ретранслятор — для плат машины: частные сети и сама плата мастера; внешние сети мастера (модем) — нет
    try:
        address = ipaddress.ip_address(peer[0])
    except (TypeError, ValueError, IndexError):
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return address.is_loopback or (address.is_private and not address.is_unspecified)


class Relay:
    # Слушает порт, пока есть принятый сеанс; соединение — поток turn в туннеле, пока этот сеанс открыт. Заодно сверяет
    # remote-ice.json: порт в нём — только после удачного bind; доступ выключен, карточка отключена или ключ ждёт
    # подтверждения — файла нет (повторяет удаление, если прошлое не удалось)
    def __init__(self, link):
        self.link = link
        self.ice: IceFile = link.ice
        self.server: Optional[asyncio.base_events.Server] = None
        self.port: Optional[int] = None
        self.connections = 0
        self._failed: Optional[int] = None
        self._retry_at = 0.0

    def session(self):
        session = self.link.session
        if session and session.phase == "open" and session.state == "on" and session.mux and not session.mux.closed:
            return session
        return None

    async def run(self) -> None:
        try:
            while True:
                if self.link.status.get("state") in ("off", "disabled", "wait"):
                    self.ice.clear()
                port = relay_port(self.link.data) if self.session() else None
                if port != self.port:
                    await self.stop()
                    if port and (port != self._failed or time.monotonic() >= self._retry_at):
                        await self._start(port)
                self.ice.sync()
                await asyncio.sleep(RELAY_CHECK_S)
        finally:
            await self.stop()

    async def _start(self, port: int) -> None:
        try:
            # Сеть хоста: порт мастера во всех его сетях; соединения не из ЛВС закрываются сразу
            self.server = await asyncio.start_server(self._serve, None, port)
        except OSError as error:
            if self._failed != port:
                logger.error(f"Master relay port {port} is unavailable: {error}")
            self._failed, self._retry_at = port, time.monotonic() + RELAY_RETRY_S
            # Платам — без строки ретранслятора: порт занят чужой службой
            self.ice.set_relay(None)
            return
        self.port, self._failed = port, None
        self.ice.set_relay(port)
        logger.info(f"Master relay listens on TCP {port}")

    async def stop(self) -> None:
        # Обрыв связи строку ретранслятора не убирает: после переподключения порт тот же, ревизия пакетов плат не скачет
        if self.server:
            self.server.close()
            self.server = None
            logger.info(f"Master relay on TCP {self.port} stopped")
        self.port = None

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        session = self.session()
        if not from_lan(writer.get_extra_info("peername")) or session is None or self.connections >= RELAY_CONNECTIONS_MAX:
            writer.close()
            return
        try:
            stream = session.mux.open({"kind": "tcp", "target": "turn"})
        except (ConnectionResetError, ValueError) as error:
            logger.warning(f"Master relay connection is not forwarded: {error}")
            writer.close()
            return
        self.connections += 1
        try:
            await tunnel.pipe(stream, reader, writer)
        finally:
            self.connections -= 1
