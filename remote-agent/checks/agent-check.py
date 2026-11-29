import asyncio
import base64
import datetime
import hashlib
import json
import logging
import os
import socket
import stat
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import websockets
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from app import tunnel
from app.api import serve
from app.keys import MachineKey
from app.link import Link
from app.settings import split_server

import ipaddress
import ssl

# Агент удалённого доступа (A3, A6): ключ, пул адресов сервера, проверка сертификата своим и публичными УЦ, локальный HTTP
logging.disable(logging.CRITICAL)
TMP = Path(tempfile.mkdtemp(prefix="agent-check-"))
DATA = TMP / "data"
DATA.mkdir()


def make_ca(name: str):
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=30))
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    return key, cert


def make_server(ca, names: list[str], folder: Path) -> ssl.SSLContext:
    ca_key, ca_cert = ca
    key = ec.generate_private_key(ec.SECP256R1())
    now = datetime.datetime.now(datetime.timezone.utc)
    alt = [x509.IPAddress(ipaddress.ip_address(n)) if n[0].isdigit() else x509.DNSName(n) for n in names]
    cert = (x509.CertificateBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, names[0])]))
            .issuer_name(ca_cert.subject).public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=30))
            .add_extension(x509.SubjectAlternativeName(alt), critical=False).sign(ca_key, hashes.SHA256()))
    folder.mkdir()
    (folder / "cert.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (folder / "key.pem").write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(folder / "cert.pem", folder / "key.pem")
    # Отпечаток сертификата для hello поддельного сервера
    context.rjd_fp = hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest()
    return context


class FakeServer:
    def __init__(self):
        self.opened = 0
        self.closed = 0
        self.paths: list[str] = []
        self.sockets: set = set()
        self.port = 0

    async def handler(self, socket, path=None):
        self.opened += 1
        self.paths.append(socket.path)
        self.sockets.add(socket)
        try:
            # Минимум протокола туннеля (этап B2): hello с отпечатком своего сертификата, на подпись — «ждёт подтверждения»
            await socket.send(tunnel.pack(0, tunnel.CTL, json.dumps({"t": "hello", "v": 1, "nonce": base64.b64encode(os.urandom(32)).decode(), "server_fp": self.fp}).encode()))
            auth = json.loads(tunnel.unpack(await socket.recv())[3])
            if auth.get("t") == "auth":
                await socket.send(tunnel.pack(0, tunnel.CTL, json.dumps({"t": "welcome", "state": "wait"}).encode()))
            async for _ in socket:
                pass
        except websockets.ConnectionClosed:
            pass
        try:
            await socket.wait_closed()
        finally:
            self.sockets.discard(socket)
            self.closed += 1

    async def drop(self) -> None:
        # Сервер сам закрывает соединения агента
        for open_socket in list(self.sockets):
            await open_socket.close()

    async def start(self, context: ssl.SSLContext):
        self.fp = getattr(context, "rjd_fp", "")
        server = await websockets.serve(self.handler, "127.0.0.1", 0, ssl=context)
        self.port = server.sockets[0].getsockname()[1]
        return server


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def settings(**values) -> None:
    path = DATA / "remote.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(values), encoding="utf-8")
    os.replace(tmp, path)


def row(server, enabled: bool = True) -> dict:
    address = f"localhost:{server.port}" if isinstance(server, FakeServer) else server
    return {"address": address, "source": "manual", "enabled": enabled}


async def until(condition, timeout: float = 10.0, what: str = "") -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not condition():
        assert asyncio.get_running_loop().time() < deadline, f"timeout: {what}"
        await asyncio.sleep(0.05)


async def http(port: int, method: str, path: str) -> tuple[int, dict]:
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(f"{method} {path} HTTP/1.1\r\nHost: agent\r\nContent-Length: 2\r\n\r\n{{}}".encode())
    await writer.drain()
    raw = await reader.read()
    writer.close()
    head, _, body = raw.partition(b"\r\n\r\n")
    return int(head.split()[1]), json.loads(body)


async def main() -> None:
    assert split_server("monitor.example") == ("monitor.example", 443)
    assert split_server("10.0.0.5:8443") == ("10.0.0.5", 8443)
    assert split_server("[2001:db8::1]:443") == ("2001:db8::1", 443)
    assert split_server("[::1]:8443") == ("::1", 8443)
    for bad in ("a b", "host:0", "host:70000", "host:x", "user@host", "[::1", "a:1:2", "https://host", "[1:2]", "[fe80::1%eth0]"):
        assert split_server(bad) is None, bad

    # Ключ: создаётся с правами 0600, переживает перезапуск, повреждённый заменяется новым
    key = MachineKey(DATA / "remote-key.pem")
    key.load_or_create()
    first = key.fingerprint
    assert first.startswith("SHA256:") and len(first) == 71
    if os.name == "posix":
        assert stat.S_IMODE((DATA / "remote-key.pem").stat().st_mode) == 0o600
    again = MachineKey(DATA / "remote-key.pem")
    again.load_or_create()
    assert again.fingerprint == first
    broken = TMP / "broken"
    broken.mkdir()
    (broken / "remote-key.pem").write_text("garbage")
    repaired = MachineKey(broken / "remote-key.pem")
    repaired.load_or_create()
    assert repaired.fingerprint.startswith("SHA256:") and len(list(broken.glob("remote-key.pem.broken-*"))) == 1

    ours, foreign = make_ca("RJD monitor CA"), make_ca("Other CA")
    good, second, alien, misnamed = FakeServer(), FakeServer(), FakeServer(), FakeServer()
    servers = [await good.start(make_server(ours, ["localhost", "127.0.0.1"], TMP / "good")),
               await second.start(make_server(ours, ["localhost", "127.0.0.1"], TMP / "second")),
               await alien.start(make_server(foreign, ["localhost", "127.0.0.1"], TMP / "alien")),
               await misnamed.start(make_server(ours, ["other.example"], TMP / "misnamed"))]
    ours_pem = ours[1].public_bytes(serialization.Encoding.PEM)
    (DATA / "remote-ca.pem").write_bytes(ours_pem)
    dead = f"127.0.0.1:{free_port()}"

    # Файл состояния от прошлого запуска: после старта с выключенным доступом в нём «off», время последней связи сохраняется
    (DATA / "remote-state.json").write_text(json.dumps({"state": "connecting", "error": None, "last_ok_at": 123}))
    link = Link(DATA, key)
    api = await serve(link, key, "127.0.0.1", 0)
    api_port = api.sockets[0].getsockname()[1]
    runner = asyncio.create_task(link.run())
    connected = lambda: link.status["connected_at"] is not None

    # Выключен: ни одной попытки
    await until(lambda: link.status["state"] == "off", what="off without settings")
    await until(lambda: json.loads((DATA / "remote-state.json").read_text())["state"] == "off", what="stale state file rewritten")
    assert json.loads((DATA / "remote-state.json").read_text())["last_ok_at"] == 123
    settings(enabled=False, servers=[row(good)])
    await asyncio.sleep(3)
    assert good.opened == 0 and link.status["state"] == "off"

    # Файл этапа A3 (одно поле server) тоже читается; соединение на /agent держится
    settings(enabled=True, server=f"localhost:{good.port}")
    await until(connected, what="connected by A3 file")
    await until(lambda: link.status["state"] == "wait", what="agent waits for the card")
    assert good.opened == 1 and good.paths == ["/agent"]
    assert link.status["last_ok_at"]
    # Тот же адрес в новом виде файла связь не рвёт
    settings(enabled=True, servers=[row(good)])
    await asyncio.sleep(3)
    assert good.opened == 1 and good.closed == 0

    # Новый ключ закрывает соединение, следующее идёт с ним
    code, body = await http(api_port, "POST", "/key/regenerate")
    assert code == 200 and body["key"]["fingerprint"] != first
    await until(lambda: good.closed == 1 and good.opened == 2, what="reconnect after new key")

    # Выключение закрывает соединение и прекращает попытки
    settings(enabled=False, servers=[row(good)])
    await until(lambda: good.closed == 2 and link.status["state"] == "off", what="closed when disabled")
    await asyncio.sleep(3)
    assert good.opened == 2

    # Пул: неответивший первый адрес пропускается, подключение ко второму; последняя попытка по каждой строке
    settings(enabled=True, servers=[row(dead), row(good)])
    await until(lambda: good.opened == 3 and connected(), what="second address of the pool")
    attempts = (await http(api_port, "GET", "/status"))[1]["attempts"]
    assert attempts[dead]["result"] == "unreachable" and attempts[f"localhost:{good.port}"]["result"] == "ok", attempts

    # Держится подключённого: новый адрес выше по списку и перестановка связь не рвут
    settings(enabled=True, servers=[row(second), row(dead), row(good)])
    await asyncio.sleep(3)
    assert second.opened == 0 and good.closed == 2 and connected()

    # Адрес выключен — связь закрывается, попытки снова с первого
    settings(enabled=True, servers=[row(second), row(dead), row(good, enabled=False)])
    await until(lambda: good.closed == 3 and second.opened == 1 and connected(), what="moved to the first address")
    assert link.status["server"] == f"localhost:{second.port}"

    # Обрыв со стороны сервера — снова с первого адреса
    settings(enabled=True, servers=[row(dead), row(good), row(second)])
    await asyncio.sleep(3)
    assert second.closed == 0
    await second.drop()
    await until(lambda: good.opened == 4 and connected(), what="from the top after a drop")
    assert (await http(api_port, "GET", "/status"))[1]["attempts"][f"localhost:{second.port}"]["result"] == "closed"
    settings(enabled=False, servers=[row(good)])
    await until(lambda: good.closed == 4 and link.status["state"] == "off", what="closed when disabled again")

    # Свой УЦ: чужой УЦ и чужое имя — «Сертификат не совпал»; повтор назначен
    settings(enabled=True, servers=[row(alien)])
    await until(lambda: link.status["state"] == "cert", what="foreign CA")
    assert link.status["error"] == "cert" and link.status["next_attempt_at"] and alien.opened == 0
    assert (await http(api_port, "GET", "/status"))[1]["ca"] is True
    settings(enabled=True, servers=[row(misnamed)])
    await until(lambda: link.status["state"] == "cert" and link.status["server"].endswith(str(misnamed.port)), what="wrong name")
    # Новый список — повторы с начала: первая пауза около 2 с
    assert link.status["next_attempt_at"] - time.time() * 1000 < 3000
    # Чужой сертификат первого адреса не мешает подключиться ко второму
    settings(enabled=True, servers=[row(alien), row(good)])
    await until(lambda: good.opened == 5 and connected(), what="past a foreign certificate")
    assert link.attempts[f"localhost:{alien.port}"]["result"] == "cert"
    settings(enabled=False, servers=[row(good)])
    await until(lambda: good.closed == 5 and link.status["state"] == "off", what="closed before public CA")

    # Без своего УЦ — публичные УЦ образа (здесь вместо них SSL_CERT_FILE): подписанный ими сервер принят, чужой самоподписанный — нет
    public = TMP / "public-ca.pem"
    public.write_bytes(ours_pem)
    os.environ["SSL_CERT_FILE"] = str(public)
    (DATA / "remote-ca.pem").unlink()
    settings(enabled=True, servers=[row(good)])
    await until(lambda: good.opened == 6 and connected(), what="public CA")
    assert (await http(api_port, "GET", "/status"))[1]["ca"] is False
    # A6R2-01: связь по публичным УЦ, затем появился нечитаемый (не UTF-8) файл УЦ — связь закрывается, причина bad_ca
    (DATA / "remote-ca.pem").write_bytes(b"\xff\xfe garbage")
    await until(lambda: good.closed == 6 and link.status["error"] == "bad_ca", what="held connection dropped on a bad CA")
    (DATA / "remote-ca.pem").unlink()
    await until(lambda: good.opened == 7 and connected(), what="public CA again")
    # A6R2-02: не-ASCII текст в файле УЦ — bad_ca, агент и его API живы
    (DATA / "remote-ca.pem").write_text("-----BEGIN CERTIFICATE-----\nповреждён\n-----END CERTIFICATE-----\n", encoding="utf-8")
    await until(lambda: good.closed == 7 and link.status["error"] == "bad_ca", what="non-ascii CA")
    assert not runner.done() and (await http(api_port, "GET", "/status"))[1]["error"] == "bad_ca"
    (DATA / "remote-ca.pem").unlink()
    settings(enabled=True, servers=[row(alien)])
    await until(lambda: link.status["state"] == "cert" and alien.opened == 0, what="self-signed rejected by public CAs")

    # Никто не слушает — «Нет связи»; правка настроек не ждёт конца паузы
    settings(enabled=True, servers=[row(dead)])
    await until(lambda: link.status["state"] == "noconn" and link.status["error"] == "unreachable", what="unreachable")
    state_file = json.loads((DATA / "remote-state.json").read_text())
    assert state_file["state"] == "noconn" and state_file["last_ok_at"]

    # Неполные настройки: попыток нет, причина в состоянии
    settings(enabled=True, servers=[])
    await until(lambda: link.status["error"] == "no_server", what="no server")
    settings(enabled=True, servers=[row(good, enabled=False)])
    await asyncio.sleep(2.5)
    assert link.status["error"] == "no_server"
    settings(enabled=True, servers=[row("a b")])
    await until(lambda: link.status["error"] == "bad_server", what="bad server")
    (DATA / "remote-ca.pem").write_text("garbage")
    settings(enabled=True, servers=[row(good)])
    await until(lambda: link.status["error"] == "bad_ca", what="unusable root certificate")
    # A6R1-01: пустой и не-UTF-8 файл УЦ — тоже bad_ca, а не проверка по публичным УЦ
    opened = good.opened
    for content in (b"  \n", b"\xff\xfe garbage"):
        settings(enabled=True, servers=[])
        await until(lambda: link.status["error"] == "no_server", what="reset before bad ca")
        (DATA / "remote-ca.pem").write_bytes(content)
        settings(enabled=True, servers=[row(good)])
        await until(lambda: link.status["error"] == "bad_ca", what=f"bad ca {content!r}")
    assert good.opened == opened
    # A6R1-04: порт из цифр вне ASCII — неверный адрес, а не падение чтения настроек
    assert split_server("host:²") is None and split_server("host:123456") is None
    settings(enabled=True, servers=[row("host:²")])
    await until(lambda: link.status["error"] == "bad_server", what="non-ascii port")

    # Локальный HTTP: маршруты и методы
    assert (await http(api_port, "GET", "/status"))[0] == 200
    assert (await http(api_port, "POST", "/check"))[0] == 200
    assert (await http(api_port, "GET", "/nope"))[0] == 404
    assert (await http(api_port, "POST", "/status"))[0] == 405

    runner.cancel()
    api.close()
    for server in servers:
        server.close()
    print("agent-check: OK")


asyncio.run(main())
