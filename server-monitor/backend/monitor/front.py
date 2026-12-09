# Входной прокси: портал (8443) и, без домена, приложения машин на своём порту (8445); с доменом машина — поддомен
# на порту портала. Разбор HTTP/1.1 через h11. К машине тела и WebSocket идут потоком, к API портала — короткое тело целиком

import asyncio
import functools
import ipaddress
import json
import logging
import posixpath
import re
import ssl
import time
from dataclasses import dataclass
from typing import Awaitable, Callable, Optional
from urllib.parse import quote, unquote

import h11

from monitor import auth, ice
from monitor.config import MACHINE_COOKIE, PORTAL_PREFIX, SESSION_COOKIE, Settings
from monitor.db import Database

logger = logging.getLogger(__name__)

READ = 65536
HEADERS_MAX = 64 * 1024
# Сроки: простой между запросами и приём заголовков целиком, тишина в теле и при записи,
# ожидание ответа после отправленного тела, дочитывание отказа и тела перед закрытием
IDLE_S = 75
BODY_IDLE_S = 60
WRITE_S = 60
RESPONSE_IDLE_S = 120
DRAIN_S = 10
DRAIN_MAX = 1 << 20
LINGER_S = 2
LINGER_MAX = 16 << 20
# Ответ upstream раньше конца тела: столько тело ещё может дойти, прежде чем передача прервётся
EARLY_GRACE_S = 2
# Запросы к API портала — короткий JSON, принимается целиком до передачи порталу
PORTAL_BODY_MAX = 64 * 1024
# Кроме загрузки файлов релиза и профиля (B6): тело идёт порталу потоком, только с действующей сессией. Портал
# проверяет файл после конца тела (sha256 частей пакета до 8 ГиБ): ответ ждётся дольше обычного
UPLOAD_PATHS = (PORTAL_PREFIX + "/api/releases", PORTAL_PREFIX + "/api/profiles")
# «Заменить веса» ревизии профиля (C4) и файлы прямо на машину из карточки
WEIGHTS_UPLOAD = re.compile(re.escape(PORTAL_PREFIX) + r"/api/profiles/\d+/weights"
                            r"|" + re.escape(PORTAL_PREFIX) + r"/api/machines/\d+/direct/(release|profile|weights)")
UPLOAD_RESPONSE_S = 1800
# Как часто открытый WebSocket сверяет сессию администратора; проверка в срок пропуска SSH — на столько позже его конца
SESSION_CHECK_S = 30
EXPIRY_SLACK_S = 0.05
STOP_S = 5
# Ожидание ответа машины и тишины в теле ответа — не короче, чем у nginx машины на тех же путях (shit/frontend/nginx.conf,
# proxy_read_timeout): иначе администратор на удалённом входе получил бы 504 там, где в ЛВС операция проходит.
# Файл обновления проверяется службой обновлений до 900 с, импорт конфигурации и модели — до 600 с, записи и сигналинг
# устройств — до 3600 с
MACHINE_WAITS = (
    (re.compile(rb"^/api/update/"), 900),
    (re.compile(rb"^/api/(config/|neural/models|linker/|calibration/)"), 600),
    (re.compile(rb"^/(d/|api/journal)"), 3600),
)
MACHINE_HOST = b"127.0.0.1:8090"
SSH_HOST = b"127.0.0.1:1668"
# Список ICE для видео в приложении машины на удалённом входе отвечает сам прокси: coturn сервера, только relay
ICE_PATH = "/api/remote/ice"
# Плашка удалённого режима в приложении машины: имя машины из карточки и адрес списка машин портала — тоже отвечает прокси
ENTRANCE_PATH = "/api/remote/entrance"
TEXT = b"text/plain; charset=utf-8"
# SSH через сервер: /_monitor/ssh/<имя адреса>/<ключ туннеля машины>/… с пропуском в заголовке X-Monitor-Pass
SSH_PREFIX = PORTAL_PREFIX + "/ssh/"
PASS_HEADER = b"x-monitor-pass"
# Адрес клиента для портала: заголовок ставит только прокси, присланный клиентом отбрасывается
CLIENT_IP_HEADER = b"x-monitor-client-ip"
DROP_TO_PORTAL = (b"x-forwarded-for", b"x-forwarded-proto", b"x-forwarded-host", b"x-real-ip", b"forwarded", CLIENT_IP_HEADER)
# Отказ прокси на запрос к машине: адрес портала, куда приложению машины уйти — вход (401, сессия сервера кончилась) или
# список машин (409, машина не выбрана или недоступна). Ставит только прокси, от машины не проходит
PORTAL_HEADER = b"x-monitor-portal"
# Номер карточки машины: прокси ставит его в каждый ответ машины; приложение присылает номер машины, для которой открыто,
# и запрос к другой выбранной машине (без домена выбор общий для вкладок браузера) получает 409
MACHINE_HEADER = b"x-monitor-machine"
# К машине не уходят: заголовки адреса клиента, пропуск SSH, номер карточки и Authorization — без домена все машины
# открыты с одного адреса, и токен, сохранённый приложением одной машины, ушёл бы другой
DROP_TO_MACHINE = (b"expect", b"forwarded", b"x-real-ip", b"authorization", CLIENT_IP_HEADER, PASS_HEADER, MACHINE_HEADER)
SERVER_COOKIES = (SESSION_COOKIE, MACHINE_COOKIE)
UNSAFE = (b"POST", b"PUT", b"PATCH", b"DELETE")
LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
# Страницы портала — в корне его адреса и все отдаются одним index.html; под PORTAL_PREFIX остаются API (им пользуются и
# приложения установки), файлы сборки и SSH — в адресной строке их нет. Прежние адреса страниц /_monitor/… ведут в корень
PORTAL_INDEX = (PORTAL_PREFIX + "/").encode("latin-1")
PORTAL_FILES = (PORTAL_PREFIX + "/api/", PORTAL_PREFIX + "/assets/")


def page_target(target: str) -> str:
    # Прежний адрес страницы /_monitor/… → тот же адрес в корне
    rest = target[len(PORTAL_PREFIX):]
    return rest if rest.startswith("/") else "/" + rest

# Открывает поток к машине (entrance — приложение, ssh — wstunnel машины): (reader, writer) или исключение MachineUnavailable
MachineOpener = Callable[[dict, str], Awaitable[tuple]]
# Ищет машину по имени адреса (домен) или по id из cookie: карточка или None
MachineLookup = Callable[[Optional[str], Optional[str]], Optional[dict]]
# Пропуск SSH и имя адреса → карточка машины с администратором, выдавшим пропуск, и сроком пропуска (expires_at), или None
PassCheck = Callable[[str, str], Optional[dict]]
# Машина ответила на поток (приложение — ответом, SSH — 101): администратор, карточка, вид потока, сессия или пропуск.
# Исключение — открытие не записано в журнал, ответ клиенту не уходит
OpenHook = Callable[[dict, dict, str, str], None]


class MachineUnavailable(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class BodyTooLarge(Exception):
    pass


@dataclass
class Route:
    kind: str
    machine: Optional[dict] = None
    status: int = 0
    location: str = ""
    text: str = ""
    # Сессия портала (entrance) или пропуск (ssh)
    token: str = ""
    stream: str = "entrance"
    # Путь и Host запроса к машине; None — как у клиента и удалённый вход приложения
    target: Optional[bytes] = None
    upstream_host: bytes = MACHINE_HOST
    # Срок пропуска SSH, мс: открытый поток закрывается точно в срок
    expires_at: int = 0
    # Адрес портала для отказа (вход или список машин), карточка машины на портале (машина не ответила при переходе
    # по ссылке) и номер выбранной машины в отказе 409 другой вкладке
    portal: str = ""
    card: str = ""
    selected: int = 0
    content_type: bytes = TEXT


class Peer:
    def __init__(self, reader, writer, role):
        self.reader = reader
        self.writer = writer
        self.conn = h11.Connection(role, max_incomplete_event_size=HEADERS_MAX)

    async def _next(self, idle: Optional[float]):
        while True:
            event = self.conn.next_event()
            if event is not h11.NEED_DATA:
                return event
            data = await (asyncio.wait_for(self.reader.read(READ), idle) if idle else self.reader.read(READ))
            self.conn.receive_data(data)

    async def event(self, idle: Optional[float] = None, total: Optional[float] = None):
        # idle — тишина на одном чтении, total — срок на всё событие (заголовки запроса)
        return await (asyncio.wait_for(self._next(idle), total) if total else self._next(idle))

    async def send(self, event) -> None:
        data = self.conn.send(event)
        if data:
            self.writer.write(data)
            await asyncio.wait_for(self.writer.drain(), WRITE_S)

    def alive(self) -> bool:
        return not self.writer.is_closing() and not self.reader.at_eof()

    def close(self) -> None:
        try:
            self.writer.close()
        except Exception:
            pass


async def cancel(task: Optional[asyncio.Task]) -> None:
    # Отмена с ожиданием: чтение отменённой задачи не должно пересечься со следующим чтением того же потока
    if task is None:
        return
    if task.done():
        if not task.cancelled():
            task.exception()
        return
    task.cancel()
    try:
        await task
    except BaseException:
        pass


def header(headers, name: bytes) -> bytes:
    for key, value in headers:
        if key == name:
            return value
    return b""


def header_tokens(headers, name: bytes) -> set[str]:
    # Значения списочного заголовка (Connection, Upgrade) из всех его строк, без регистра
    return {part.strip().lower() for key, value in headers if key == name for part in value.decode("latin-1").split(",")}


def canonical_path(path: str) -> str:
    # Путь так, как его увидит маршрутизатор машины (nginx): %XX раскрыты, повторные «/», «.» и «..» убраны
    collapsed = re.sub(r"/{2,}", "/", unquote(path, errors="replace"))
    normal = posixpath.normpath(collapsed) if collapsed else "/"
    return "/" + normal.lstrip("/")


def navigation(request: h11.Request) -> bool:
    # Переход браузера на страницу, а не запрос API или загрузка
    return request.method == b"GET" and b"text/html" in header(request.headers, b"accept")


def parse_authority(value: bytes) -> Optional[tuple[str, str]]:
    # Host: имя DNS, IPv4 или [IPv6] и необязательный порт; иное — None
    text = value.decode("latin-1").strip().lower()
    port = ""
    if text.startswith("["):
        host, sep, rest = text[1:].partition("]")
        if not sep:
            return None
        sep = ""
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            return None
        if rest:
            if not rest.startswith(":"):
                return None
            port = rest[1:]
        host = f"[{host}]"
    else:
        host, sep, port = text.partition(":")
        if ":" in port:
            return None
        if not host:
            return None
        try:
            ipaddress.IPv4Address(host)
        except ValueError:
            labels = host.rstrip(".").split(".")
            if len(host) > 253 or not all(LABEL_RE.match(label) for label in labels):
                return None
            host = host.rstrip(".")
    if (sep or port) and (not port.isascii() or not port.isdigit() or not 1 <= int(port) <= 65535):
        return None
    return host, port


def cookie_pairs(headers) -> list[tuple[str, str]]:
    pairs = []
    for key, value in headers:
        if key != b"cookie":
            continue
        for part in value.decode("latin-1").split(";"):
            name, sep, rest = part.strip().partition("=")
            if name and sep:
                pairs.append((name.strip(), rest.strip()))
    return pairs


def machine_prefix(machine: dict) -> str:
    return f"m{machine['id']}."


def machine_cookies(headers, prefix: Optional[str]) -> bytes:
    # К машине не уходят cookie сервера; без домена — только cookie этой машины, без её префикса
    kept = []
    for name, value in cookie_pairs(headers):
        if name in SERVER_COOKIES:
            continue
        if prefix is not None:
            if not name.startswith(prefix):
                continue
            name = name[len(prefix):]
        kept.append(f"{name}={value}")
    return "; ".join(kept).encode("latin-1")


def machine_set_cookie(value: bytes, prefix: Optional[str]) -> Optional[bytes]:
    # Машина не ставит cookie чужим адресам и не перетирает cookie сервера; без домена имя получает префикс машины
    text = value.decode("latin-1")
    first, _, attrs = text.partition(";")
    name = first.split("=", 1)[0].strip()
    if not name or name in SERVER_COOKIES:
        return None
    if any(a.strip().lower().startswith("domain") for a in attrs.split(";")):
        return None
    if prefix is None:
        return value
    return (prefix + text.lstrip()).encode("latin-1")


class Front:
    def __init__(self, settings: Settings, db: Database, lookup: Optional[MachineLookup] = None,
                 opener: Optional[MachineOpener] = None, on_open: Optional[OpenHook] = None, ssh_check: Optional[PassCheck] = None,
                 turn_hosts: Optional[Callable[[], list]] = None):
        self.settings = settings
        self.db = db
        # Адреса coturn с экрана «Сеть» для списка ICE браузера; без них — найденные сервером
        self.turn_hosts = turn_hosts
        self.lookup = lookup
        self.opener = opener
        self.on_open = on_open
        self.ssh_check = ssh_check
        self.servers: list[asyncio.base_events.Server] = []
        self._handlers: set[asyncio.Task] = set()

    async def start(self, ssl_context: Optional[ssl.SSLContext]) -> None:
        settings = self.settings
        self.servers.append(await asyncio.start_server(self.serve, settings.bind, settings.portal_port, ssl=ssl_context, limit=READ))
        logger.info("Portal entrance listening on %s:%s", settings.bind, settings.portal_port)
        if not settings.domain:
            # Без домена машины открываются на своём порту: порт портала всегда отдаёт портал
            self.servers.append(await asyncio.start_server(functools.partial(self.serve, machines=True), settings.bind,
                                                           settings.machines_port, ssl=ssl_context, limit=READ))
            logger.info("Machines entrance listening on %s:%s", settings.bind, settings.machines_port)

    async def stop(self) -> None:
        # Новые соединения не принимаются, активные (keep-alive, WebSocket) закрываются
        for server in self.servers:
            server.close()
        handlers = list(self._handlers)
        for task in handlers:
            task.cancel()
        if handlers:
            await asyncio.wait(handlers, timeout=STOP_S)
        for server in self.servers:
            try:
                await asyncio.wait_for(server.wait_closed(), STOP_S)
            except asyncio.TimeoutError:
                pass

    def portal_url(self, hostname: str, port: str, path: str, machines: bool = False) -> str:
        # Адрес страницы портала: при домене — сам домен с тем же портом; без домена с порта машин — тот же адрес
        # на порту портала; иначе — путь на этом же адресе
        if self.settings.domain:
            return f"https://{self.settings.domain}{':' + port if port else ''}{path}"
        if machines:
            public = self.settings.public_portal_port
            return f"https://{hostname}{'' if public == 443 else f':{public}'}{path}"
        return path

    def route(self, request: h11.Request, machines: bool = False) -> Route:
        target = request.target.decode("latin-1")
        if not target.startswith("/") or target.startswith("//") or "#" in target:
            return Route("reply", status=400, text="Only origin-form request targets are accepted")
        if header(request.headers, b"content-length") and header(request.headers, b"transfer-encoding"):
            return Route("reply", status=400, text="Both Content-Length and Transfer-Encoding")
        host = header(request.headers, b"host")
        authority = parse_authority(host)
        if authority is None:
            return Route("reply", status=400, text="Bad Host header")
        hostname, port = authority
        path = target.split("?", 1)[0]
        prefixed = path == PORTAL_PREFIX or path.startswith(PORTAL_PREFIX + "/")
        # Адрес страницы портала для этого запроса: прежний /_monitor/… — в корне, файлы и API — как есть
        page = page_target(target) if prefixed and not path.startswith(PORTAL_FILES) else target
        domain = self.settings.domain
        sub = None
        if machines:
            # Порт приложений машин (только без домена): портал отсюда не отдаётся, переход ведёт на порт портала
            if prefixed:
                if navigation(request):
                    return Route("redirect", location=self.portal_url(hostname, port, page, True))
                return Route("reply", status=404, text="The fleet portal is on its own port")
        elif domain and hostname != domain:
            if not hostname.endswith("." + domain):
                # Портал только на домене: на IP браузер не примет cookie домена
                return Route("redirect", location=self.portal_url(hostname, port, page))
            sub = hostname[: -len(domain) - 1]
            if "." in sub:
                return Route("reply", status=404, text="Unknown machine address")
            if prefixed:
                # Страница машины и портал — разные сайты: портал на поддомене машины не отдаётся
                return Route("redirect", location=self.portal_url(hostname, port, page))
        else:
            # Порт портала без домена или сам домен: только портал
            if path.startswith(SSH_PREFIX):
                return self.ssh_route(request, target)
            return self.portal_route(request, path, prefixed, page)
        # Запись и WebSocket к машине — только со страниц этой же машины (соседний поддомен — тот же сайт для cookie)
        origin = header(request.headers, b"origin")
        upgrade = bool(header(request.headers, b"upgrade"))
        if origin and (request.method in UNSAFE or upgrade) and origin.decode("latin-1") != f"https://{host.decode('latin-1')}":
            return Route("reply", status=403, text="Request from another origin")
        pairs = dict(reversed(cookie_pairs(request.headers)))
        token = pairs.get(SESSION_COOKIE, "")
        admin = auth.session_admin(self.db, token)
        machine_id = pairs.get(MACHINE_COOKIE) if sub is None else None
        portal = functools.partial(self.portal_url, hostname, port, machines=machines)
        # Сначала сессия сервера, затем выбор машины: запрос API без обеих cookie получает 401 с адресом входа, а не перенаправление
        if not admin:
            if navigation(request):
                if sub is None and not machine_id:
                    return Route("redirect", location=portal("/"))
                back = f"https://{host.decode('latin-1')}{target}"
                return Route("redirect", location=portal(f"/login?next={quote(back, safe='')}"))
            # Приложение машины по этому заголовку отличает конец сессии сервера от отказа самой машины
            return Route("reply", status=401, text="Login to the fleet server required", portal=portal("/login"))
        machine = self.lookup(sub, machine_id) if self.lookup and (sub is not None or machine_id) else None
        if not machine:
            # Машина не выбрана, неизвестна или карточка отключена: переход — к списку машин, запрос API — 409 с его адресом
            listing = portal("/machines")
            if navigation(request):
                return Route("redirect", location=listing)
            return Route("reply", status=409, text="No machine is selected for this address", portal=listing)
        expected = header(request.headers, MACHINE_HEADER)
        if expected and expected.decode("latin-1").strip() != str(machine["id"]):
            # Вкладка открыта для другой машины, а в браузере уже выбрана эта: запрос не уходит не той машине
            return Route("reply", status=409, text="Another machine is selected in this browser", selected=machine["id"])
        if canonical_path(path) == ICE_PATH and request.method in (b"GET", b"HEAD"):
            # Браузер вне ЛВС машины достаёт только coturn сервера: учётные данные на 12 ч выдаёт сервер, машина не спрашивается
            answer = ice.browser_answer(self.settings, machine["id"], self.turn_hosts() if self.turn_hosts else None)
            return Route("reply", status=200, text=json.dumps(answer), content_type=b"application/json", selected=machine["id"])
        if canonical_path(path) == ENTRANCE_PATH and request.method in (b"GET", b"HEAD"):
            answer = {"machine": {"id": machine["id"], "name": machine["name"]}, "portal": portal("/machines")}
            return Route("reply", status=200, text=json.dumps(answer, ensure_ascii=False), content_type=b"application/json",
                         selected=machine["id"])
        return Route("machine", machine={**machine, "admin": admin}, token=token, card=portal(f"/machines/{machine['id']}?open=failed"))

    def portal_route(self, request: h11.Request, path: str, prefixed: bool, page: str) -> Route:
        reading = request.method in (b"GET", b"HEAD")
        if not prefixed:
            # Страница портала в корне: порталу уходит его index.html, приложение само разбирает адрес
            if not reading:
                return Route("reply", status=405, text="Method not allowed")
            return Route("portal", target=PORTAL_INDEX)
        if reading and page != request.target.decode("latin-1"):
            # Прежний адрес страницы /_monitor/… — в корень, с тем же запросом
            return Route("redirect", location=page)
        # Загрузка файла — потоком и только с действующей сессией: без входа тело не читается и до портала не доходит
        if request.method != b"POST" or (canonical_path(path) not in UPLOAD_PATHS and not WEIGHTS_UPLOAD.fullmatch(canonical_path(path))):
            return Route("portal")
        token = dict(reversed(cookie_pairs(request.headers))).get(SESSION_COOKIE, "")
        if not auth.session_admin(self.db, token):
            return Route("reply", status=401, text="Login required", stream="upload")
        if not header(request.headers, b"content-length").isdigit():
            return Route("reply", status=411, text="Content-Length is required", stream="upload")
        return Route("portal", stream="upload")

    def ssh_route(self, request: h11.Request, target: str) -> Route:
        # Только WebSocket wstunnel с действующим пропуском этой машины; путь к машине — без префикса сервера
        host_name, sep, tail = target[len(SSH_PREFIX):].partition("/")
        if not LABEL_RE.match(host_name) or not sep or not tail:
            return Route("reply", status=404, text="Unknown machine address")
        # Поток к машине открывается только на рукопожатие WebSocket: GET, Upgrade: websocket, Connection: upgrade
        if (request.method != b"GET" or header_tokens(request.headers, b"upgrade") != {"websocket"}
                or "upgrade" not in header_tokens(request.headers, b"connection")):
            return Route("reply", status=426, text="WebSocket upgrade required")
        token = header(request.headers, PASS_HEADER).decode("latin-1").strip()
        machine = self.ssh_check(token, host_name) if self.ssh_check and token else None
        if not machine:
            return Route("reply", status=403, text="SSH pass is missing, expired or issued for another machine")
        return Route("machine", machine=machine, token=token, stream="ssh", target=("/" + tail).encode("latin-1"), upstream_host=SSH_HOST,
                     expires_at=machine.get("expires_at", 0))

    async def serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, machines: bool = False) -> None:
        task = asyncio.current_task()
        self._handlers.add(task)
        client = Peer(reader, writer, h11.SERVER)
        peer = writer.get_extra_info("peername")
        ip = peer[0] if peer else ""
        upstream: Optional[Peer] = None
        upstream_key = None
        try:
            while True:
                try:
                    event = await client.event(total=IDLE_S)
                except asyncio.TimeoutError:
                    break
                if not isinstance(event, h11.Request):
                    break
                head = event.method == b"HEAD"
                route = self.route(event, machines)
                used = False
                if route.kind in ("reply", "redirect"):
                    if route.status == 400 or route.stream == "upload":
                        # Отказ загрузке файла — до чтения тела, с закрытием: тело не принимается вовсе
                        await self.reply(client, route.status, route.text, close=True, head=head)
                        break
                    if not await self.reject(client, route, head):
                        break
                else:
                    key = ("portal",) if route.kind == "portal" else (route.stream, route.machine["id"], route.token)
                    if upstream and (upstream_key != key or upstream.conn.our_state is not h11.IDLE or not upstream.alive()):
                        upstream.close()
                        upstream = None
                    if route.kind == "portal" and route.stream != "upload":
                        body = await self.read_body(client, event, head)
                        if body is None:
                            break
                    if upstream is None:
                        try:
                            upstream = await self.connect(route)
                        except MachineUnavailable as error:
                            failed = Route("reply", status=502, text=f"Machine unavailable: {error.reason}")
                            if route.card and navigation(event):
                                # Страница машины по ссылке или закладке: карточка портала с состоянием и последним снимком
                                failed = Route("redirect", location=route.card)
                            if route.kind == "portal":
                                await self.reply(client, 502, failed.text, head=head)
                            elif not await self.reject(client, failed, head):
                                break
                            if not self.next_cycle(client):
                                break
                            continue
                        upstream_key = key
                    used = True
                    if route.kind == "portal" and route.stream == "upload":
                        outcome = await self.exchange_upload(client, upstream, event, ip)
                    elif route.kind == "portal":
                        outcome = await self.exchange_portal(client, upstream, event, body, ip, route.target)
                    else:
                        outcome = await self.exchange_machine(client, upstream, event, route)
                    if outcome == "switched":
                        return
                    if outcome == "close" or upstream.conn.our_state is h11.MUST_CLOSE or upstream.conn.their_state is h11.MUST_CLOSE:
                        upstream.close()
                        upstream = None
                if not self.next_cycle(client):
                    break
                if upstream and used:
                    upstream.conn.start_next_cycle()
        except h11.RemoteProtocolError as error:
            logger.debug("Bad request from %s: %s", ip, error)
            if client.conn.our_state in (h11.IDLE, h11.SEND_RESPONSE):
                try:
                    await self.reply(client, error.error_status_hint, "Bad request", close=True)
                except Exception:
                    pass
        except (ConnectionError, asyncio.IncompleteReadError, asyncio.TimeoutError, ssl.SSLError, h11.LocalProtocolError, OSError) as error:
            logger.debug("Connection from %s closed: %s", ip, error)
        finally:
            try:
                if upstream:
                    upstream.close()
                if client.conn.their_state is h11.SEND_BODY and client.conn.our_state in (h11.DONE, h11.MUST_CLOSE):
                    await self.linger(client)
            finally:
                client.close()
                self._handlers.discard(task)

    async def linger(self, client: Peer) -> None:
        # Отказ ушёл, а тело клиента не дочитано: закрытие с непрочитанными данными шлёт RST и стирает уже отправленный ответ
        deadline = time.monotonic() + LINGER_S
        received = 0
        try:
            while received < LINGER_MAX:
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                data = await asyncio.wait_for(client.reader.read(READ), left)
                if not data:
                    break
                received += len(data)
        except (asyncio.TimeoutError, ConnectionError, OSError, ssl.SSLError):
            pass

    def next_cycle(self, client: Peer) -> bool:
        if client.conn.our_state is not h11.DONE or client.conn.their_state is not h11.DONE:
            return False
        client.conn.start_next_cycle()
        return True

    async def connect(self, route: Route) -> Peer:
        if route.kind == "portal":
            try:
                reader, writer = await asyncio.open_connection("127.0.0.1", self.settings.internal_port, limit=READ)
            except OSError as error:
                raise MachineUnavailable(f"portal is not running ({error})")
        else:
            if not self.opener:
                raise MachineUnavailable("tunnels are not available")
            reader, writer = await self.opener(route.machine, route.stream)
        return Peer(reader, writer, h11.CLIENT)

    def opened(self, route: Route) -> bool:
        # Журнал открытия — после ответа машины. Журнал недоступен — ответ машины клиенту не уходит
        if not self.on_open:
            return True
        try:
            self.on_open(route.machine["admin"], route.machine, route.stream, route.token)
            return True
        except Exception:
            logger.exception("Opening of machine %s is not written to the audit log", route.machine.get("id"))
            return False

    def cookie_prefix(self, route: Route) -> Optional[str]:
        return None if self.settings.domain else machine_prefix(route.machine)

    def machine_headers(self, request: h11.Request, route: Route) -> list[tuple[bytes, bytes]]:
        result = []
        cookie_done = False
        for key, value in request.headers:
            if key.startswith(b"x-forwarded-") or key in DROP_TO_MACHINE:
                continue
            if key == b"host":
                value = route.upstream_host
            elif key == b"cookie":
                if route.stream == "ssh":
                    continue
                if cookie_done:
                    continue
                cookie_done = True
                value = machine_cookies(request.headers, self.cookie_prefix(route))
                if not value:
                    continue
            result.append((key, value))
        return result

    def response_headers(self, headers, route: Route) -> list[tuple[bytes, bytes]]:
        if route.kind == "portal":
            return list(headers)
        result = []
        for key, value in headers:
            if key in (PORTAL_HEADER, MACHINE_HEADER):
                continue
            if key == b"set-cookie":
                value = machine_set_cookie(value, self.cookie_prefix(route))
                if value is None:
                    continue
            result.append((key, value))
        if route.stream == "entrance":
            result.append((MACHINE_HEADER, str(route.machine["id"]).encode("ascii")))
        return result

    async def read_body(self, client: Peer, request: h11.Request, head: bool) -> Optional[bytes]:
        # Тело запроса к API портала целиком, не больше PORTAL_BODY_MAX; иначе 413 и закрытие
        length = header(request.headers, b"content-length")
        if length.isdigit() and int(length) > PORTAL_BODY_MAX:
            await self.reply(client, 413, "Request body too large", close=True, head=head)
            return None
        if client.conn.they_are_waiting_for_100_continue:
            await client.send(h11.InformationalResponse(status_code=100, headers=[]))
        chunks, size = [], 0
        while True:
            event = await client.event(idle=BODY_IDLE_S)
            if isinstance(event, h11.Data):
                size += len(event.data)
                if size > PORTAL_BODY_MAX:
                    await self.reply(client, 413, "Request body too large", close=True, head=head)
                    return None
                chunks.append(bytes(event.data))
            elif isinstance(event, h11.EndOfMessage):
                return b"".join(chunks)
            else:
                return None

    async def exchange_portal(self, client: Peer, upstream: Peer, request: h11.Request, body: bytes, ip: str,
                              target: Optional[bytes] = None) -> str:
        headers = [(k, v) for k, v in request.headers if k not in DROP_TO_PORTAL and k not in (b"content-length", b"transfer-encoding", b"expect")]
        headers.append((CLIENT_IP_HEADER, ip.encode("latin-1")))
        if body or request.method in UNSAFE:
            headers.append((b"content-length", str(len(body)).encode()))
        try:
            await upstream.send(h11.Request(method=request.method, target=target or request.target, headers=headers))
            if body:
                await upstream.send(h11.Data(data=body))
            await upstream.send(h11.EndOfMessage())
            event = await upstream.event(idle=RESPONSE_IDLE_S)
        except (ConnectionError, OSError, asyncio.TimeoutError, h11.RemoteProtocolError, h11.LocalProtocolError) as error:
            logger.warning("Portal did not answer: %s", error)
            await self.reply(client, 502, "Portal did not answer", close=True, head=request.method == b"HEAD")
            return "close"
        while isinstance(event, h11.InformationalResponse):
            event = await upstream.event(idle=RESPONSE_IDLE_S)
        if not isinstance(event, h11.Response):
            raise ConnectionError("portal closed before response")
        await client.send(h11.Response(status_code=event.status_code, reason=event.reason, headers=list(event.headers)))
        return await self.forward_body(client, upstream, False)

    async def exchange_upload(self, client: Peer, upstream: Peer, request: h11.Request, ip: str) -> str:
        # Файл релиза или профиля: тело порталу потоком с Content-Length клиента. Портал проверяет файл после конца тела —
        # ответ ждётся до RESPONSE_IDLE_S; ответ раньше конца тела (отказ) уходит клиенту, соединение закрывается
        headers = [(k, v) for k, v in request.headers if k not in DROP_TO_PORTAL and k not in (b"transfer-encoding", b"expect")]
        headers.append((CLIENT_IP_HEADER, ip.encode("latin-1")))
        if client.conn.they_are_waiting_for_100_continue:
            await client.send(h11.InformationalResponse(status_code=100, headers=[]))
        try:
            await upstream.send(h11.Request(method=request.method, target=request.target, headers=headers))
        except (ConnectionError, OSError, asyncio.TimeoutError, h11.LocalProtocolError) as error:
            logger.warning("Portal did not take the upload: %s", error)
            return await self.fail(client, 502, "Portal did not answer", False)
        pump = asyncio.create_task(self.pump(client, upstream))
        answer = asyncio.create_task(upstream.event())
        try:
            await asyncio.wait({pump, answer}, return_when=asyncio.FIRST_COMPLETED)
            if not answer.done():
                await asyncio.wait({answer}, timeout=EARLY_GRACE_S if pump.exception() is not None else UPLOAD_RESPONSE_S)
                if not answer.done():
                    return await self.fail(client, 502 if pump.exception() is not None else 504, "Portal did not answer", False)
            try:
                event = answer.result()
                while isinstance(event, h11.InformationalResponse):
                    event = await upstream.event(idle=RESPONSE_IDLE_S)
            except (ConnectionError, OSError, asyncio.TimeoutError, h11.RemoteProtocolError) as error:
                logger.warning("Portal failed during the upload: %s", error)
                return await self.fail(client, 502, "Portal closed the connection", False)
            if not isinstance(event, h11.Response):
                return await self.fail(client, 502, "Portal closed the connection", False)
            if not pump.done():
                await asyncio.wait({pump}, timeout=EARLY_GRACE_S)
            early = not pump.done() or pump.exception() is not None
            await cancel(pump)
            headers = list(event.headers)
            if early:
                headers = [(k, v) for k, v in headers if k != b"connection"] + [(b"connection", b"close")]
            await client.send(h11.Response(status_code=event.status_code, reason=event.reason, headers=headers))
            return await self.forward_body(client, upstream, early)
        finally:
            await cancel(pump)
            await cancel(answer)

    @staticmethod
    def machine_wait(target: bytes) -> float:
        path = target.split(b"?", 1)[0]
        return next((wait for pattern, wait in MACHINE_WAITS if pattern.match(path)), RESPONSE_IDLE_S)

    async def forward_body(self, client: Peer, upstream: Peer, early: bool, idle: float = RESPONSE_IDLE_S) -> str:
        while True:
            event = await upstream.event(idle=idle)
            if isinstance(event, h11.Data):
                await client.send(event)
            elif isinstance(event, h11.EndOfMessage):
                await client.send(h11.EndOfMessage())
                return "close" if early else "ok"
            else:
                raise ConnectionError("upstream closed during response body")

    async def pump(self, client: Peer, upstream: Peer) -> None:
        while True:
            event = await client.event(idle=BODY_IDLE_S)
            if isinstance(event, h11.Data):
                await upstream.send(event)
            elif isinstance(event, h11.EndOfMessage):
                await upstream.send(h11.EndOfMessage())
                return
            else:
                raise ConnectionError("client closed during request body")

    async def fail(self, client: Peer, status: int, text: str, head: bool, card: str = "") -> str:
        # card — переход по ссылке на машину, которая не ответила (502, 504): карточка портала вместо текста ошибки
        if client.conn.our_state is h11.SEND_RESPONSE:
            if card and status in (502, 504):
                await self.reply(client, 302, "", location=card, close=True, head=head)
            else:
                await self.reply(client, status, text, close=True, head=head)
        return "close"

    def still_valid(self, route: Route) -> bool:
        # Допуск открытого потока: для SSH — пропуск, для приложения — сессия администратора
        if route.stream == "ssh":
            return bool(self.ssh_check and self.ssh_check(route.token, route.machine["host_name"]))
        return route.kind != "machine" or auth.session_admin(self.db, route.token) is not None

    async def exchange_machine(self, client: Peer, upstream: Peer, request: h11.Request, route: Route) -> str:
        # Один запрос к машине: "ok", "close" (соединение к машине больше не годится) или "switched" (WebSocket обслужен)
        head = request.method == b"HEAD"
        # Переход по ссылке на машину, которая не ответила, ведёт на её карточку портала
        card = route.card if navigation(request) else ""
        # Долгие операции машины ждутся столько же, сколько их ждёт её nginx; SSH — по-прежнему
        wait = self.machine_wait(request.target) if route.stream == "entrance" else RESPONSE_IDLE_S
        if client.conn.they_are_waiting_for_100_continue:
            await client.send(h11.InformationalResponse(status_code=100, headers=[]))
        try:
            await upstream.send(h11.Request(method=request.method, target=route.target or request.target, headers=self.machine_headers(request, route)))
        except (ConnectionError, OSError, asyncio.TimeoutError, h11.LocalProtocolError) as error:
            logger.debug("Machine request failed before sending: %s", error)
            return await self.fail(client, 502, "Machine connection failed", head, card)
        pump = asyncio.create_task(self.pump(client, upstream))
        # Пока тело идёт, машина молчит сколько угодно; срок ответа отсчитывается от конца тела.
        # Рукопожатие SSH ждётся не дольше срока пропуска
        answer = asyncio.create_task(upstream.event())
        try:
            while True:
                await asyncio.wait({pump, answer}, return_when=asyncio.FIRST_COMPLETED)
                if not answer.done():
                    if pump.exception() is not None:
                        # Тело не передать (машина закрылась, клиент ушёл): готовый ответ машины ещё может прийти
                        await asyncio.wait({answer}, timeout=EARLY_GRACE_S)
                        if not answer.done():
                            return await self.fail(client, 502, "Machine closed the connection", head, card)
                    else:
                        # Ожидание без исключений: обрыв машины разбирается ниже как 502, а не уходит наружу как 400
                        limit = wait
                        if route.expires_at:
                            limit = min(limit, max(0.0, route.expires_at / 1000 - time.time()) + EXPIRY_SLACK_S)
                        await asyncio.wait({answer}, timeout=limit)
                        if not answer.done():
                            if not self.still_valid(route):
                                return await self.fail(client, 403, "SSH pass expired or revoked", head)
                            return await self.fail(client, 504, "Machine did not answer", head, card)
                try:
                    event = answer.result()
                except (ConnectionError, OSError, asyncio.TimeoutError, h11.RemoteProtocolError) as error:
                    logger.debug("Machine failed before response: %s", error)
                    return await self.fail(client, 502, "Machine closed the connection", head, card)
                if isinstance(event, h11.InformationalResponse):
                    if event.status_code == 101 and client.conn.their_state is h11.MIGHT_SWITCH_PROTOCOL:
                        await pump
                        # Пропуск мог истечь или быть отозван, пока шло рукопожатие: ни 101, ни записи открытия
                        if route.stream == "ssh" and not self.still_valid(route):
                            return await self.fail(client, 403, "SSH pass expired or revoked", head)
                        if not self.opened(route):
                            return await self.fail(client, 503, "Server audit log is unavailable", head)
                        await client.send(h11.InformationalResponse(status_code=101, reason=event.reason,
                                                                    headers=self.response_headers(event.headers, route)))
                        await self.splice(client, upstream, route)
                        return "switched"
                    answer = asyncio.create_task(upstream.event())
                    continue
                if not isinstance(event, h11.Response):
                    return await self.fail(client, 502, "Machine closed the connection", head, card)
                # SSH открыт только принятым рукопожатием (101); отказ wstunnel машины — не открытие
                if route.stream == "entrance" and not self.opened(route):
                    return await self.fail(client, 503, "Server audit log is unavailable", head)
                if not pump.done():
                    # Ответ раньше конца тела: короткое тело успевает дойти, иначе (например, 413 машины на большой загрузке)
                    # тело дальше не передаётся и соединение с клиентом закрывается
                    await asyncio.wait({pump}, timeout=EARLY_GRACE_S)
                early = not pump.done() or pump.exception() is not None
                await cancel(pump)
                headers = self.response_headers(event.headers, route)
                if early:
                    headers = [(k, v) for k, v in headers if k != b"connection"] + [(b"connection", b"close")]
                await client.send(h11.Response(status_code=event.status_code, reason=event.reason, headers=headers))
                return await self.forward_body(client, upstream, early, wait)
        finally:
            await cancel(pump)
            await cancel(answer)

    async def splice(self, client: Peer, upstream: Peer, route: Route) -> None:
        async def pipe(src: Peer, dst: Peer, first: bytes) -> None:
            try:
                if first:
                    dst.writer.write(first)
                    await asyncio.wait_for(dst.writer.drain(), WRITE_S)
                while True:
                    data = await src.reader.read(READ)
                    if not data:
                        break
                    dst.writer.write(data)
                    await asyncio.wait_for(dst.writer.drain(), WRITE_S)
            except (ConnectionError, ssl.SSLError, OSError, asyncio.TimeoutError):
                pass

        async def watch() -> None:
            # Выход, отключение или истёкшая сессия (для SSH — пропуск) закрывают и уже открытый поток к машине;
            # срок пропуска SSH известен — проверка и в этот момент
            while self.still_valid(route):
                pause = SESSION_CHECK_S
                if route.expires_at:
                    pause = min(pause, max(0.0, route.expires_at / 1000 - time.time()) + EXPIRY_SLACK_S)
                await asyncio.sleep(pause)

        tasks = [asyncio.create_task(pipe(client, upstream, client.conn.trailing_data[0])),
                 asyncio.create_task(pipe(upstream, client, upstream.conn.trailing_data[0])),
                 asyncio.create_task(watch())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                await cancel(task)
            client.close()
            upstream.close()

    async def reject(self, client: Peer, route: Route, head: bool = False) -> bool:
        # Ответ без проксирования; False — соединение надо закрыть (тело не дочитано)
        status = 302 if route.kind == "redirect" else route.status
        extra = self.reject_headers(route)
        kind = route.content_type
        if client.conn.they_are_waiting_for_100_continue:
            # Клиент ждёт разрешения на тело: отказ сразу, тело не принимается
            await self.reply(client, status, route.text, route.location, close=True, head=head, extra=extra, content_type=kind)
            return False
        deadline = time.monotonic() + DRAIN_S
        drained = 0
        try:
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    raise asyncio.TimeoutError()
                event = await client.event(idle=left, total=left)
                if isinstance(event, h11.Data):
                    drained += len(event.data)
                    if drained > DRAIN_MAX:
                        raise BodyTooLarge()
                elif isinstance(event, h11.EndOfMessage):
                    break
                else:
                    return False
        except (BodyTooLarge, asyncio.TimeoutError):
            await self.reply(client, status, route.text, route.location, close=True, head=head, extra=extra, content_type=kind)
            return False
        await self.reply(client, status, route.text, route.location, head=head, extra=extra, content_type=kind)
        return True

    @staticmethod
    def reject_headers(route: Route) -> list[tuple[bytes, bytes]]:
        extra = []
        if route.portal:
            extra.append((PORTAL_HEADER, route.portal.encode("utf-8")))
        if route.selected:
            extra.append((MACHINE_HEADER, str(route.selected).encode("ascii")))
        return extra

    async def reply(self, client: Peer, status: int, text: str, location: str = "", close: bool = False, head: bool = False,
                    extra: Optional[list] = None, content_type: bytes = TEXT) -> None:
        body = text.encode("utf-8")
        headers = [(b"content-type", content_type), (b"content-length", str(len(body)).encode()),
                   (b"cache-control", b"no-store")]
        if location:
            headers.append((b"location", location.encode("utf-8")))
        headers.extend(extra or [])
        if close:
            headers.append((b"connection", b"close"))
        await client.send(h11.Response(status_code=status, headers=headers))
        if body and not head:
            await client.send(h11.Data(data=body))
        await client.send(h11.EndOfMessage())
