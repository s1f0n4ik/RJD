# Один процесс, общий цикл asyncio: внутренний портал (uvicorn), входной прокси и слушатель агентов

import asyncio
import hashlib
import logging
import ssl
from pathlib import Path

import uvicorn
from cryptography import x509
from cryptography.hazmat.primitives import serialization

from monitor import audit, auth, ca, ssh, turn
from monitor import front as front_module
from monitor.agents import Agents
from monitor.app import create_app
from monitor.config import Settings
from monitor.db import Database, now_ms
from monitor.fleet import Fleet
from monitor.frames import Frames
from monitor.front import Front, MachineUnavailable
from monitor.network import Network
from monitor.releases import Catalog

logger = logging.getLogger(__name__)
CERT_CHECK_S = 3600


def tls_context(cert, key) -> ssl.SSLContext:
    # Отпечаток сертификата этого поколения сервер называет агенту в hello. Пара загружается и отпечаток считается
    # по одному и тому же содержимому файлов: если файлы сменились посередине, загрузка повторяется
    for _ in range(3):
        before = (Path(cert).read_bytes(), Path(key).read_bytes())
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(cert, key)
        if (Path(cert).read_bytes(), Path(key).read_bytes()) == before:
            der = x509.load_pem_x509_certificate(before[0]).public_bytes(serialization.Encoding.DER)
            context.monitor_fp = hashlib.sha256(der).hexdigest()
            return context
    raise ValueError(f"Certificate files {cert} keep changing while loading")


class RotatingContext(ssl.SSLContext):
    # Контекст слушателя с поколениями сертификата: каждое новое соединение создаётся текущим поколением,
    # и ssl_object.context соединения — то поколение, которое отдало сертификат в его рукопожатии
    def __new__(cls, current: ssl.SSLContext):
        return super().__new__(cls, ssl.PROTOCOL_TLS_SERVER)

    def __init__(self, current: ssl.SSLContext):
        self.current = current

    def wrap_bio(self, incoming, outgoing, server_side=False, server_hostname=None, session=None):
        return self.current.wrap_bio(incoming, outgoing, server_side=server_side, server_hostname=server_hostname, session=session)


def connection_fp(ws) -> str:
    # Отпечаток сертификата, который увидел агент в этом соединении
    ssl_object = ws.transport.get_extra_info("ssl_object") if ws.transport else None
    return getattr(ssl_object.context, "monitor_fp", "") if ssl_object else ""


class Entrances:
    # Входной прокси ↔ парк: поиск машины, поток к ней по туннелю, пропуск SSH, журнал открытий
    def __init__(self, db: Database, fleet: Fleet):
        self.db = db
        self.fleet = fleet
        # Открытие машины пишется в журнал раз на сессию администратора и машину; отметка — в базе (machine_opens),
        # здесь — уже записанные этим процессом, чтобы каждый запрос страницы не шёл в базу
        self._opened: dict[tuple[str, int], int] = {}

    def lookup(self, host_name, machine_id):
        return self.fleet.find(host_name, machine_id)

    async def opener(self, machine: dict, kind: str):
        conn = machine.get("conn")
        if conn is None or not self.fleet.current(conn):
            raise MachineUnavailable("machine is offline")
        try:
            stream = conn.mux.open({"kind": "tcp", "target": kind})
        except (ConnectionResetError, ValueError) as error:
            raise MachineUnavailable(str(error))
        return stream, stream

    def ssh_check(self, token: str, host_name: str):
        found = ssh.check_pass(self.db, token, host_name)
        if not found:
            return None
        admin, machine_id, expires_at = found
        machine = self.fleet.find(host_name, None)
        return {**machine, "admin": admin, "expires_at": expires_at} if machine and machine["id"] == machine_id else None

    def on_open(self, admin: dict, machine: dict, kind: str, token: str) -> None:
        # Машина ответила: SSH — каждое подключение, приложение — раз на сессию и машину. Отметка ставится в одной
        # транзакции с записью журнала: при сбое журнала открытие не считается записанным
        if kind == "ssh":
            ssh.opened(self.db, admin, machine["id"], machine["name"])
            return
        now = now_ms()
        key = (auth.token_id(token), machine["id"])
        if now - self._opened.get(key, now - auth.SESSION_TTL_MS) < auth.SESSION_TTL_MS:
            return
        with self.db.tx() as tx:
            added = tx.execute("INSERT OR IGNORE INTO machine_opens(session_id, machine_id, at) VALUES(?, ?, ?)", (key[0], key[1], now)).rowcount
            if added:
                audit.insert(tx, "machine_open", admin, machine["id"], name=machine["name"])
        self._opened = {k: at for k, at in self._opened.items() if now - at < auth.SESSION_TTL_MS}
        self._opened[key] = now


class Monitor:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.db = Database(settings.db_path)
        self.contexts: dict[str, RotatingContext] = {}
        # Пара сертификата, которую сейчас отдаёт каждый слушатель; портал — с сертификатом собственного УЦ
        self.loaded: dict[str, str] = {}
        self.portal_own_ca = True

    def load_certs(self) -> None:
        # Новые рукопожатия идут уже с обновлённым сертификатом, открытые соединения не рвутся;
        # слушатель, который не перечитал файл, попробует снова на следующей проверке
        for role in ("portal", "agents"):
            cert, key = ca.pair(self.settings.data_dir, role)
            current = ca.pair_digest(cert, key)
            if self.loaded.get(role) == current:
                continue
            try:
                generation = tls_context(cert, key)
            except (OSError, ssl.SSLError, ValueError):
                if role not in self.contexts:
                    raise
                logger.exception("Certificate reload for %s failed", role)
                continue
            if role in self.contexts:
                self.contexts[role].current = generation
            else:
                self.contexts[role] = RotatingContext(generation)
            self.loaded[role] = current
            if role == "portal":
                self.portal_own_ca = Path(cert).name == ca.SERVER_PEM

    async def cert_loop(self) -> None:
        while True:
            await asyncio.sleep(CERT_CHECK_S)
            try:
                ca.renew_if_needed(self.settings.data_dir, self.settings.domain, self.settings.ips)
            except Exception:
                logger.exception("Certificate renewal failed")
            self.load_certs()

    async def run(self) -> None:
        settings = self.settings
        if not (settings.data_dir / "server.json").exists():
            raise SystemExit(f"Server is not initialised: run `python -m monitor init` (data: {settings.data_dir})")
        self.db.migrate()
        ca.renew_if_needed(settings.data_dir, settings.domain, settings.ips)
        turn.render(settings)
        self.load_certs()
        # Адреса, которые сервер раздаёт агентам и для coturn, — по экрану «Сеть»
        network = Network(settings, self.db)
        fleet = Fleet(self.db, network.addresses(), settings.machine_url, settings.journal_days,
                      Frames(self.db, settings.data_dir, settings.frames_roots))
        catalog = Catalog(settings, self.db, fleet)
        app = create_app(settings, self.db, fleet, own_ca=lambda: self.portal_own_ca, catalog=catalog, network=network)
        server = uvicorn.Server(uvicorn.Config(
            app, host="127.0.0.1", port=settings.internal_port, http="h11", lifespan="off", access_log=False,
            proxy_headers=False, server_header=False, log_config=None,
            # Простой внутреннего соединения дольше, чем у входного прокси: прокси не берёт уже закрытое
            timeout_keep_alive=front_module.IDLE_S + 45,
        ))
        entrances = Entrances(self.db, fleet)
        front = Front(settings, self.db, lookup=entrances.lookup, opener=entrances.opener, on_open=entrances.on_open,
                      ssh_check=entrances.ssh_check, turn_hosts=network.turn_hosts)
        # Отпечаток сертификата, который агент видит в TLS своего соединения: его агент сверяет с hello
        agents = Agents(settings, fleet, server_fp=connection_fp, catalog=catalog, turn_hosts=network.turn_hosts)
        await front.start(self.contexts["portal"])
        await agents.start(self.contexts["agents"])
        certs = asyncio.create_task(self.cert_loop())
        try:
            await server.serve()
        finally:
            certs.cancel()
            await front.stop()
            await agents.stop()
