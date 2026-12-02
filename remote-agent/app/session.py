# Сессия протокола туннеля на агенте: hello/auth/welcome, сигнал «на связи», сведения и снимки, сообщения сервера
import asyncio
import base64
import hashlib
import ipaddress
import json
import logging
import time
from typing import Optional

from app import entrance, frames, ice, journal, report, tunnel
from app.settings import signature, split_server

logger = logging.getLogger(__name__)

AGENT_VERSION = "1"
SIGN_LABEL = b"rjd-remote-v1"
NONCE_SIZE = 32
HANDSHAKE_S = 10
HEARTBEAT_S = 15
REPORT_S = 20
# Снимок уходит раз в минуту и сразу при изменении; сведения — при изменении
SNAPSHOT_EVERY_S = 60
SETTINGS_POLL_S = 2
# Сообщения сервера ждут обработки по порядку; столько не успеть обработать — сервер неисправен
INBOX_MAX = 256
# Мастер не принял адреса сервера: повтор, пока не примет
SERVERS_RETRY_S = (5, 15, 30, 60)
SERVER_ROWS_MAX = 20


def now_ms() -> int:
    return int(time.time() * 1000)


def stable(value) -> str:
    # Сравнение без меняющегося возраста положения
    def strip(item):
        if isinstance(item, dict):
            return {k: strip(v) for k, v in item.items() if k != "age_ms"}
        if isinstance(item, list):
            return [strip(v) for v in item]
        return item
    return json.dumps(strip(value), sort_keys=True, ensure_ascii=False)


def server_key(address: str) -> Optional[tuple[str, int]]:
    # Один адрес в разных написаниях: регистр имени, порт по умолчанию, формы IPv6
    found = split_server(address)
    if not found:
        return None
    host, port = found
    try:
        host = str(ipaddress.ip_address(host))
    except ValueError:
        host = host.lower()
    return host, port


def clean_card(value) -> Optional[dict]:
    # Карточка на сервере для раздела мастера: только строки, адрес — только https
    if not isinstance(value, dict):
        return None

    def text(key: str, limit: int) -> str:
        item = value.get(key)
        return item.strip()[:limit] if isinstance(item, str) else ""

    url = value.get("url")
    return {"name": text("name", 120), "host": text("host", 63), "org": text("org", 200),
            "url": url if isinstance(url, str) and url.startswith("https://") and len(url) <= 300 else None}


def parse_card(message: dict) -> Optional[dict]:
    # machine_card: вид, номер и IMEI строками, номер правки, необязательный ответ на запрос машины
    card, rev, resolved = message.get("card"), message.get("rev"), message.get("resolved")
    if not isinstance(card, dict) or not all(isinstance(card.get(key, ""), str) for key in ("series", "serial", "imei")):
        return None
    if not isinstance(rev, int) or isinstance(rev, bool) or rev < 1:
        return None
    if resolved is not None and not (isinstance(resolved, dict) and resolved.get("outcome") in ("accepted", "rejected")
                                     and isinstance(resolved.get("at"), int) and not isinstance(resolved.get("at"), bool)):
        return None
    return {"card": {key: card.get(key, "") for key in ("series", "serial", "imei")}, "rev": rev, "resolved": resolved}


class Session:
    def __init__(self, link, socket, target):
        self.link = link
        self.socket = socket
        self.target = target
        self.sources = report.Sources(link.data)
        loop = asyncio.get_running_loop()
        self._hello: asyncio.Future = loop.create_future()
        self._welcome: asyncio.Future = loop.create_future()
        self._ended: asyncio.Future = loop.create_future()
        # После рукопожатия сообщения сервера обрабатываются по одному в порядке прихода, не задерживая чтение туннеля
        self._inbox: asyncio.Queue = asyncio.Queue()
        self._report_wake = asyncio.Event()
        self._servers: Optional[list[str]] = None
        self._servers_new = asyncio.Event()
        # Последняя карточка с сервера, ещё не записанная в паспорт
        self._card: Optional[dict] = None
        self._card_new = asyncio.Event()
        # Досылка журнала парка (C3): ждёт курсора от сервера
        self.journal = journal.JournalSync(self)
        # Картинки журнала (C6): после курсора журнала, с паузой на удалённый доступ и обновления
        self.frames = frames.FrameSync(self)
        # Фаза: hello → auth (подпись отправлена) → open (welcome принят) → ended (сервер завершил сеанс)
        self.phase = "hello"
        self.state = "connecting"
        # Состояние карточки в порядке кадров туннеля (welcome, затем state): открытие потока сверяется с ним, а не с
        # self.state, который очередь сообщений обновляет позже
        self._wire_state = ""
        # Решение по welcome принято (сеанс открыт или завершён): ждут потоки, допущенные до него
        self._settled = asyncio.Event()
        self.rtt_ms: Optional[int] = None
        self.mux: Optional[tunnel.Mux] = None

    def server_fp(self) -> str:
        ssl_object = self.socket.transport.get_extra_info("ssl_object")
        der = ssl_object.getpeercert(binary_form=True) if ssl_object else b""
        return hashlib.sha256(der or b"").hexdigest()

    async def on_ctl(self, message: dict) -> None:
        # Читатель туннеля только раскладывает: рукопожатие — в свои ожидания, остальное — в очередь
        kind = message.get("t")
        if self.phase == "ended":
            return
        if not self._hello.done():
            if kind != "hello":
                raise tunnel.ProtocolError("hello expected")
            self._hello.set_result(message)
            return
        if not self._welcome.done():
            if self.phase != "auth":
                raise tunnel.ProtocolError("answer before the agent signed in")
            if kind not in ("welcome", "reject"):
                raise tunnel.ProtocolError("welcome expected")
            self._wire_state = message.get("state") if kind == "welcome" else ""
            self._welcome.set_result(message)
            return
        if self._inbox.qsize() >= INBOX_MAX:
            raise tunnel.ProtocolError("server sends control messages faster than the agent handles them")
        if kind == "state":
            self._wire_state = message.get("state")
        self._inbox.put_nowait(message)

    async def _dispatch(self) -> None:
        # Включается только после принятого welcome: до этого команды сервера не выполняются.
        # Сообщение, завершающее сеанс, останавливает разбор: накопленное после него не выполняется
        while self.phase == "open":
            message = await self._inbox.get()
            await self._handle(message)

    async def _handle(self, message: dict) -> None:
        kind = message.get("t")
        if kind == "pong":
            at = message.get("at")
            if isinstance(at, int) and not isinstance(at, bool):
                self.rtt_ms = max(0, now_ms() - at)
                self.link.update_session(rtt_ms=self.rtt_ms)
        elif kind == "state":
            if message.get("state") == "on":
                if self.state != "on":
                    self._report_wake.set()
                self.state = "on"
                self.link.update_session(state="on", card=clean_card(message.get("card")))
            elif not self._ended.done():
                self.phase = "ended"
                self._ended.set_result("disabled" if message.get("state") == "disabled" else "closed")
        elif kind == "servers":
            # Полное объявление: пустое убирает строки сервера; непустое без единого годного адреса — неисправность сервера,
            # рабочий список не трогается. Повторы убираются до предела
            addresses = message.get("addresses")
            if not isinstance(addresses, list) or not all(isinstance(a, str) for a in addresses):
                logger.warning("Server sent a malformed address list, skipped")
                return
            valid, seen = [], set()
            for address in (a.strip() for a in addresses):
                key = server_key(address)
                if key and key not in seen:
                    seen.add(key)
                    valid.append(address)
            if addresses and not valid:
                logger.warning("Server sent no usable address, the address list is kept")
                return
            self._servers = valid[:SERVER_ROWS_MAX]
            self._servers_new.set()
        elif kind == "machine_card":
            # Карточка машины с сервера (ADR 0009): записывается в паспорт мастера, номер правки подтверждается серверу
            parsed = parse_card(message)
            if self.state != "on":
                logger.info("Machine card before the card is accepted, skipped")
            elif parsed is None:
                logger.warning("Server sent a malformed machine card, skipped")
            else:
                self._card = parsed
                self._card_new.set()
        elif kind == "journal":
            # Курсор журнала парка (C3) — только принятой машине
            if self.state == "on":
                self.journal.on_start(message)
        elif kind == "detections_ack":
            self.journal.on_ack(message)
        elif kind == "frames_want":
            self.frames.on_want(message)
        elif kind == "frame_ack":
            self.frames.on_ack(message)
        elif kind == "ice":
            # Учётные данные coturn сервера для плат — только принятой машине
            parsed = ice.parse(message)
            if self.state != "on":
                logger.info("ICE servers before the card is accepted, skipped")
            elif parsed is None:
                logger.warning("Server sent a malformed ICE server list, the previous one is kept")
            else:
                self.link.ice.set_servers(*parsed)
        elif self.link.on_ctl:
            await self.link.on_ctl(self, message)
        else:
            logger.info(f"Unknown server message {kind!r} skipped")

    def admit(self, stream: tunnel.Stream) -> str:
        # Решение при разборе кадра OPEN, по порядку кадров: карточка «on» по welcome или state, пришедшим раньше этого OPEN.
        # Заявка в ожидании (wait) локальных служб не получает
        if self.phase == "ended" or self._wire_state != "on" or not self.link.on_stream:
            return "not available"
        return ""

    async def on_open(self, stream: tunnel.Stream) -> None:
        # Поток, допущенный по welcome(on), может прийти, пока welcome ещё проверяется: обработка ждёт решения по welcome.
        # Потоки — только в принятом сеансе
        if self.phase in ("hello", "auth"):
            try:
                await asyncio.wait_for(self._settled.wait(), HANDSHAKE_S)
            except asyncio.TimeoutError:
                pass
        if self.phase != "open":
            stream.close("not available")
            return
        await self.link.on_stream(self, stream)

    def _send(self, message: dict, key: Optional[str] = None) -> bool:
        try:
            self.mux.send_ctl(message, key)
            return True
        except ValueError as error:
            logger.error(f"Message {message.get('t')!r} is not sent: {error}")
            return False

    async def run(self) -> Optional[str]:
        # None — закрыто сменой настроек; closed — связь была и оборвалась; handshake, version, cert — сбой до welcome;
        # disabled, rejected, auth — отказ сервера
        self.mux = tunnel.Mux(self.socket, server_side=False, on_ctl=self.on_ctl, on_open=self.on_open, admit=self.admit)
        reader = asyncio.create_task(self.mux.run())
        tasks: list[asyncio.Task] = []
        try:
            done, _ = await asyncio.wait({reader, self._hello}, timeout=HANDSHAKE_S, return_when=asyncio.FIRST_COMPLETED)
            if self._hello not in done:
                logger.warning(f"Server {self.target.server} sent no hello")
                return "handshake"
            hello = self._hello.result()
            # Версия — именно целое число: JSON true в Python равно 1
            if type(hello.get("v")) is not int or hello.get("v") != tunnel.VERSION:
                logger.warning(f"Server {self.target.server} speaks protocol {hello.get('v')!r}, the agent speaks {tunnel.VERSION}")
                self._send({"t": "reject", "reason": "version"})
                return "version"
            seen = self.server_fp()
            if hello.get("server_fp") != seen:
                logger.warning(f"Server {self.target.server} names another certificate in hello")
                return "cert"
            try:
                nonce = base64.b64decode(str(hello.get("nonce", "")), validate=True)
            except ValueError:
                nonce = b""
            if len(nonce) != NONCE_SIZE:
                logger.warning(f"Server {self.target.server} sent a bad nonce")
                return "handshake"
            signed = self.link.key.sign(nonce + seen.encode("ascii") + SIGN_LABEL)
            self.phase = "auth"
            self._send({"t": "auth", "v": tunnel.VERSION, "key": base64.b64encode(self.link.key.public_raw).decode("ascii"),
                        "sig": base64.b64encode(signed).decode("ascii"), "agent": {"version": AGENT_VERSION, "tag": ""}})
            done, _ = await asyncio.wait({reader, self._welcome}, timeout=HANDSHAKE_S, return_when=asyncio.FIRST_COMPLETED)
            if self._welcome not in done:
                logger.warning(f"Server {self.target.server} did not answer the key")
                return "handshake"
            welcome = self._welcome.result()
            if welcome.get("t") == "reject":
                reason = welcome.get("reason") if isinstance(welcome.get("reason"), str) else ""
                logger.warning(f"Server {self.target.server} rejected the agent: {reason!r}")
                return {"duplicate": "rejected", "version": "version"}.get(reason, "auth")
            # Долгая пауза — только на явное «отключена»; непонятный ответ — сбой рукопожатия, следующий адрес
            if welcome.get("state") == "disabled":
                return "disabled"
            if welcome.get("state") not in ("wait", "on"):
                logger.warning(f"Server {self.target.server} sent welcome with state {welcome.get('state')!r}")
                return "handshake"
            self.state = welcome["state"]
            self.phase = "open"
            self._settled.set()
            self.link.established(self.target, self.state, clean_card(welcome.get("card")))
            tasks = [asyncio.create_task(self._dispatch()), asyncio.create_task(self._heartbeat()),
                     asyncio.create_task(self._report()), asyncio.create_task(self._watch_settings()),
                     asyncio.create_task(self._apply_servers()), asyncio.create_task(self._apply_card()),
                     asyncio.create_task(self.journal.run()), asyncio.create_task(self.frames.run())]
            if self.state == "wait":
                # Ключ машины не привязан ни к одной карточке сервера: карточка снова правится на месте
                tasks.append(asyncio.create_task(self._forget_card()))
            done, _ = await asyncio.wait({reader, self._ended, *tasks}, return_when=asyncio.FIRST_COMPLETED)
            if self._ended.done():
                return self._ended.result()
            for task in tasks:
                if task in done:
                    if task.exception() is None:
                        return task.result()
                    logger.error(f"Session task failed: {task.exception()!r}")
            return "closed"
        finally:
            self.phase = "ended"
            self._settled.set()
            for task in tasks:
                task.cancel()
            # Последнее сообщение (например, отказ по версии) уходит до остановки чтения: иначе туннель закроется раньше
            if self.mux and not self.mux.closed:
                await self.mux.flush(1)
            # Нарушение протокола сервером завершает читателя ошибкой: она уходит в журнал, а не в «never retrieved»
            if reader.done() and not reader.cancelled() and reader.exception() is not None:
                logger.warning(f"Server {self.target.server} broke the tunnel protocol: {reader.exception()}")
            reader.cancel()
            if self.mux:
                self.mux.shutdown()

    async def _heartbeat(self) -> None:
        while True:
            self._send({"t": "heartbeat", "at": now_ms(), "rtt_ms": self.rtt_ms}, "heartbeat")
            await asyncio.sleep(HEARTBEAT_S)

    async def collect(self, full: bool) -> tuple[dict, set, dict]:
        # Ответы источников, имена не ответивших и давность их последних удачных ответов (мс).
        # На месте не ответивших — последний удачный ответ; он хранится в Link и переживает переподключение.
        # Пулы хранилища не подменяются старыми: без ответа пула заполнение берётся из свежей телеметрии
        known, known_at = self.link.known, self.link.known_at
        card = known.get("card")
        found = await self.sources.gather(full, card.get("tz_offset_min") if isinstance(card, dict) else None)
        now = time.monotonic()
        failed = {name for name, value in found.items() if value is None and name != "pools"}
        for name, value in found.items():
            if value is not None and name != "pools":
                known[name], known_at[name] = value, now
        merged = {name: known.get(name) for name in found if name != "pools"}
        if "pools" in found:
            merged["pools"] = found["pools"]
        ages = {name: int((now - known_at[name]) * 1000) for name in failed if name in known_at}
        return merged, failed, ages

    async def _report(self) -> None:
        # В ожидании подтверждения собираются только сведения для заявки; полный снимок — после state=on
        sent_identity, sent_snapshot, sent_at = None, None, 0.0
        while True:
            self._report_wake.clear()
            full = self.state == "on"
            found, failed, ages = await self.collect(full)
            identity, snapshot = report.build(found, report.install_allowed(self.link.data), failed, ages)
            # SSH через сервер возможен, только пока SSH-туннель машины включён
            snapshot["ssh"] = entrance.ssh_enabled(self.link.data)
            if stable(identity) != sent_identity and self._send({"t": "identity", **identity}, "identity"):
                sent_identity = stable(identity)
                self.link.update_session(sent=identity)
            if full and (stable(snapshot) != sent_snapshot or time.monotonic() - sent_at >= SNAPSHOT_EVERY_S):
                if self._send({"t": "snapshot", "at": now_ms(), **snapshot}, "snapshot"):
                    sent_snapshot, sent_at = stable(snapshot), time.monotonic()
            try:
                await asyncio.wait_for(self._report_wake.wait(), REPORT_S)
            except asyncio.TimeoutError:
                pass

    async def _apply_servers(self) -> None:
        # Объявление сервера — полный список его адресов; мастер получает последнее объявление, пока не примет
        failures = 0
        while True:
            await self._servers_new.wait()
            self._servers_new.clear()
            addresses = self._servers
            answer = await self.sources.call("PUT", f"{report.FASTAPI}/api/remote/server-rows", {"addresses": addresses}, admin=True)
            if answer is not None:
                failures = 0
                continue
            delay = SERVERS_RETRY_S[min(failures, len(SERVERS_RETRY_S) - 1)]
            failures += 1
            logger.warning(f"Master did not take the server addresses, retry in {delay} s")
            try:
                await asyncio.wait_for(self._servers_new.wait(), delay)
            except asyncio.TimeoutError:
                self._servers_new.set()

    async def _apply_card(self) -> None:
        # Мастер получает последнюю карточку сервера, пока не примет; принятая подтверждается номером правки
        failures = 0
        while True:
            await self._card_new.wait()
            self._card_new.clear()
            card = self._card
            answer = await self.sources.call("PUT", f"{report.FASTAPI}/api/remote/machine-card", card, admin=True)
            if answer is not None:
                failures = 0
                self._send({"t": "card_applied", "rev": card["rev"]})
                # Сведения уходят сразу: в паспорте новая карточка, запрос машины мог быть снят
                self._report_wake.set()
                continue
            delay = SERVERS_RETRY_S[min(failures, len(SERVERS_RETRY_S) - 1)]
            failures += 1
            logger.warning(f"Master did not take the machine card, retry in {delay} s")
            try:
                await asyncio.wait_for(self._card_new.wait(), delay)
            except asyncio.TimeoutError:
                self._card_new.set()

    async def _forget_card(self) -> None:
        # Одна попытка на сеанс: при сбое мастер останется с прежней привязкой до следующего подключения
        if await self.sources.call("DELETE", f"{report.FASTAPI}/api/remote/machine-card", admin=True) is None:
            logger.warning("Master did not drop the server machine card")
        await asyncio.Event().wait()

    async def _watch_settings(self) -> None:
        # Правка настроек: перестановка строк и правка других адресов связь не рвут; иное — закрыть
        while True:
            await asyncio.sleep(SETTINGS_POLL_S)
            if self.link.wake_pending() or signature(self.link.data) != self.link.loaded_signature():
                before = self.link.current_settings()
                self.link.reload()
                after = self.link.current_settings()
                keeps = (after.enabled and not after.problem and after.ca_pem == before.ca_pem
                         and any(t.server == self.target.server for t in after.targets))
                if not keeps or self.link.restart_pending():
                    logger.info("Machine key or remote access settings changed, closing the server connection")
                    return None
