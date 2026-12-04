# B4: открытие машины через сервер — HTTP, загрузка потоком, WebSocket, cookie и Authorization, журнал открытий (после ответа
# машины, раз на сессию и после перезапуска, сбой журнала), 401 с адресом входа портала, машина без связи; SSH через сервер —
# пропуск по паролю, туннель машины выключен и включён, чужой и неверный пропуск, не-WebSocket, отзыв пропуска, срок
# у открытого потока; агент — потоки только у принятой машины. Сервер, настоящий агент, подставные приложение машины
# и wstunnel — в одном процессе. Каждое ожидание ограничено сроком

import asyncio
import base64
import datetime
import hashlib
import importlib.util
import json
import os
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import h11
import httpx
import websockets
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

BACKEND = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("b2check", BACKEND / "tests" / "b2-check.py")
b2 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b2)

from monitor import agents as agents_module, config, fleet as fleet_module, front as front_module, server as server_module  # noqa: E402
from monitor import audit as audit_module, ssh as ssh_module  # noqa: E402
from monitor.db import now_ms  # noqa: E402
from app import entrance, link as link_module, report, session as session_module, tunnel  # noqa: E402

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
SSH_KEY = "tunnel-key-123"
STEP_S = 15
SCENARIO_S = 300
seen = {"headers": [], "ssh_requests": []}


async def read_until(reader, done, what: str, limit: float = STEP_S) -> bytes:
    # Чтение до условия; конец потока или срок — сразу ошибка с тем, что успело прийти
    data = b""

    async def loop():
        nonlocal data
        while not done(data):
            chunk = await reader.read(65536)
            if not chunk:
                raise AssertionError(f"{what}: stream ended after {data[:200]!r}")
            data += chunk
    try:
        await asyncio.wait_for(loop(), limit)
    except asyncio.TimeoutError:
        raise AssertionError(f"{what}: timed out after {data[:200]!r}")
    return data


async def ws_echo(reader, writer, trailing: bytes) -> None:
    # Минимальный WebSocket: один текстовый кадр клиента (с маской) — обратно без маски
    data = trailing
    try:
        if len(data) < 2:
            data += await read_until(reader, lambda d: len(data + d) >= 2, "ws frame head")
        length = data[1] & 0x7F
        if len(data) < 6 + length:
            data += await read_until(reader, lambda d: len(data + d) >= 6 + length, "ws frame")
    except AssertionError:
        return
    mask, payload = data[2:6], data[6:6 + length]
    text = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    writer.write(bytes([0x81, len(text)]) + text)
    await writer.drain()
    await asyncio.sleep(30)


async def app(reader, writer) -> None:
    # Подставное приложение машины (удалённый вход 127.0.0.1:8090)
    conn = h11.Connection(h11.SERVER)
    try:
        while True:
            event = conn.next_event()
            if event is h11.NEED_DATA:
                data = await reader.read(65536)
                if not data:
                    return
                conn.receive_data(data)
                continue
            if isinstance(event, h11.Request):
                headers = dict((k.decode(), v.decode()) for k, v in event.headers)
                seen["headers"].append(headers)
                if headers.get("upgrade", "").lower() == "websocket":
                    accept = base64.b64encode(hashlib.sha1((headers["sec-websocket-key"] + GUID).encode()).digest()).decode()
                    writer.write(conn.send(h11.InformationalResponse(status_code=101, headers=[
                        ("upgrade", "websocket"), ("connection", "Upgrade"), ("sec-websocket-accept", accept)])))
                    await writer.drain()
                    await ws_echo(reader, writer, conn.trailing_data[0])
                    return
                digest, size = hashlib.sha256(), 0
                while True:
                    part = conn.next_event()
                    if part is h11.NEED_DATA:
                        conn.receive_data(await reader.read(65536))
                        continue
                    if isinstance(part, h11.Data):
                        digest.update(part.data)
                        size += len(part.data)
                        continue
                    break
                body = json.dumps({"path": event.target.decode(), "size": size, "sha256": digest.hexdigest(), "host": headers.get("host")}).encode()
                writer.write(conn.send(h11.Response(status_code=200, headers=[
                    ("content-type", "application/json"), ("content-length", str(len(body))), ("x-monitor-portal", "https://evil.test/"), ("x-monitor-machine", "999"),
                    ("set-cookie", "app=1; Path=/"), ("set-cookie", "evil=1; Domain=monitor.test; Path=/"), ("set-cookie", "monitor_session=forged; Path=/")])))
                writer.write(conn.send(h11.Data(data=body)) + conn.send(h11.EndOfMessage()))
                await writer.drain()
                conn.start_next_cycle()
    except (ConnectionError, h11.ProtocolError):
        pass
    finally:
        writer.close()


def tls_pair(folder: Path) -> ssl.SSLContext:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "wstunnel")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=3)).sign(key, hashes.SHA256()))
    (folder / "ws.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (folder / "ws.key").write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(folder / "ws.pem", folder / "ws.key")
    return context


async def wstunnel(reader, writer) -> None:
    # Подставной wstunnel машины: проверяет ключ в начале пути, отвечает 101 и возвращает байты
    try:
        head = await read_until(reader, lambda d: b"\r\n\r\n" in d, "wstunnel request")
    except AssertionError:
        writer.close()
        return
    request, _, rest = head.partition(b"\r\n\r\n")
    lines = request.decode("latin-1").split("\r\n")
    seen["ssh_requests"].append(lines)
    if not lines[0].split(" ")[1].startswith(f"/{SSH_KEY}/"):
        writer.write(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n")
        await writer.drain()
        writer.close()
        return
    if lines[0].split(" ")[1].startswith(f"/{SSH_KEY}/slow"):
        # Рукопожатие, ответ на которое приходит позже срока пропуска
        await asyncio.sleep(2)
    writer.write(b"HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n" + b"SSH-2.0-fake\r\n" + rest)
    await writer.drain()
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (ConnectionError, OSError):
        pass


def client_tls() -> ssl.SSLContext:
    context = ssl.create_default_context()
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    return context


async def ssh_open(port: int, host_name: str, token: str, method: str = "GET", upgrade: str = "websocket", connection: str = "Upgrade",
                   key: str = SSH_KEY, extra: tuple = ()) -> tuple[int, bytes, asyncio.StreamReader, asyncio.StreamWriter]:
    reader, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port, ssl=client_tls()), STEP_S)
    lines = [f"{method} /_monitor/ssh/{host_name}/{key}/events?x=1 HTTP/1.1", f"Host: monitor.test:{port}", f"X-Monitor-Pass: {token}",
             "Sec-WebSocket-Key: x", "Sec-WebSocket-Version: 13", "Content-Length: 0", *extra]
    if upgrade:
        lines.append(f"Upgrade: {upgrade}")
    if connection:
        lines.append(f"Connection: {connection}")
    writer.write(("\r\n".join(lines) + "\r\n\r\n").encode())
    await writer.drain()
    head = await read_until(reader, lambda d: b"\r\n\r\n" in d, "ssh answer")
    return int(head.split(b" ")[1]), head.partition(b"\r\n\r\n")[2], reader, writer


async def raw_ssh(port: int, host_name: str, token: str, **kwargs) -> tuple[int, bytes]:
    status, body, reader, writer = await ssh_open(port, host_name, token, **kwargs)
    try:
        if status == 101:
            writer.write(b"ping-through-tunnel")
            await writer.drain()
            body += await read_until(reader, lambda d: b"ping-through-tunnel" in body + d, "ssh echo")
    finally:
        writer.close()
    return status, body


def check_agent_gate() -> None:
    # B4R1-05, B4R2-04: поток к локальной службе — только у принятой машины, по состоянию карточки на момент кадра OPEN
    # (кадры идут через настоящий Mux агента), и только вида tcp
    served = []

    async def on_stream(session, stream):
        served.append(stream.id)

    class Socket:
        async def send(self, frame):
            pass

        async def close(self):
            pass

    async def run():
        session = session_module.Session.__new__(session_module.Session)
        session.link = type("L", (), {"on_stream": staticmethod(on_stream), "data": Path("."), "on_ctl": None})()
        loop = asyncio.get_running_loop()
        session._hello, session._welcome, session._ended = loop.create_future(), loop.create_future(), loop.create_future()
        session._hello.set_result({})
        session._inbox, session._settled = asyncio.Queue(), asyncio.Event()
        session.phase, session._wire_state = "auth", ""
        mux = tunnel.Mux(Socket(), server_side=False, on_ctl=session.on_ctl, on_open=session.on_open, admit=session.admit)
        open_frame = lambda stream_id: json.dumps({"kind": "tcp", "target": "entrance"}).encode()  # noqa: E731
        ctl = lambda message: json.dumps(message).encode()  # noqa: E731
        # Заявка в ожидании: OPEN, затем сразу state=on — поток по OPEN уже отклонён
        await mux._dispatch(0, tunnel.CTL, 0, memoryview(ctl({"t": "welcome", "state": "wait"})))
        session.phase = "open"
        session._settled.set()
        await mux._dispatch(1, tunnel.OPEN, 0, memoryview(open_frame(1)))
        await mux._dispatch(0, tunnel.CTL, 0, memoryview(ctl({"t": "state", "state": "on"})))
        await mux._dispatch(3, tunnel.OPEN, 0, memoryview(open_frame(3)))
        await asyncio.sleep(0.1)
        assert served == [3], served
        # Поток сразу после welcome(on), пока welcome ещё проверяется, ждёт решения и проходит
        session2 = session_module.Session.__new__(session_module.Session)
        session2.__dict__.update({k: v for k, v in session.__dict__.items()})
        session2._welcome, session2._settled = loop.create_future(), asyncio.Event()
        session2.phase, session2._wire_state = "auth", ""
        mux2 = tunnel.Mux(Socket(), server_side=False, on_ctl=session2.on_ctl, on_open=session2.on_open, admit=session2.admit)
        await mux2._dispatch(0, tunnel.CTL, 0, memoryview(ctl({"t": "welcome", "state": "on"})))
        await mux2._dispatch(5, tunnel.OPEN, 0, memoryview(open_frame(5)))
        await asyncio.sleep(0.05)
        assert 5 not in served
        session2.phase = "open"
        session2._settled.set()
        await asyncio.sleep(0.05)
        assert 5 in served, served
    asyncio.run(run())

    class FakeStream:
        def __init__(self, meta):
            self.meta, self.closed = meta, ""

        def close(self, reason=""):
            self.closed = reason or "closed"
    connected = []
    real = asyncio.open_connection
    asyncio.open_connection = lambda *a, **k: connected.append(a) or real(*a, **k)
    try:
        stream = FakeStream({"kind": "udp", "target": "entrance"})
        asyncio.run(entrance.serve(None, stream))
        assert stream.closed == "unknown kind" and not connected, (stream.closed, connected)
    finally:
        asyncio.open_connection = real


def check_migration(root: Path) -> None:
    # Переход с наполненной схемы 5 на 6: сессии, карточки и журнал сохраняются; отметки открытий уходят вместе с сессией
    # и машиной (каскад)
    from monitor import db as db_module
    full = db_module.MIGRATIONS
    path = root / "migrate.db"
    db_module.MIGRATIONS = full[:5]
    try:
        old = db_module.Database(path)
        old.migrate()
        with old.tx() as tx:
            tx.execute("INSERT INTO admins(id, login, password_hash, created_at) VALUES(1, 'a', 'x', 1)")
            tx.execute("INSERT INTO sessions(id, admin_id, created_at, expires_at) VALUES('s1', 1, 1, 9999999999999)")
            tx.execute("INSERT INTO sessions(id, admin_id, created_at, expires_at) VALUES('s2', 1, 1, 9999999999999)")
            tx.execute("INSERT INTO keys(fingerprint, public_key, first_seen_at) VALUES('SHA256:k', 'x', 1)")
            tx.execute("INSERT INTO machines(key_fp, identity_json, host_name, created_by, created_at) VALUES('SHA256:k', '{}', 'm1', 'a', 1)")
            tx.execute("INSERT INTO audit(at, admin_id, actor, action, details_json) VALUES(1, 1, 'a', 'login', '{}')")
        old.close()
    finally:
        db_module.MIGRATIONS = full
    new = db_module.Database(path)
    assert new.migrate() == len(full)
    assert new.one("SELECT COUNT(*) FROM sessions")[0] == 2 and new.one("SELECT COUNT(*) FROM machines")[0] == 1
    assert new.one("SELECT COUNT(*) FROM audit")[0] == 1
    machine = new.one("SELECT id FROM machines")["id"]
    with new.tx() as tx:
        tx.execute("INSERT INTO machine_opens(session_id, machine_id, at) VALUES('s1', ?, 1)", (machine,))
        tx.execute("INSERT INTO machine_opens(session_id, machine_id, at) VALUES('s2', ?, 1)", (machine,))
        tx.execute("DELETE FROM sessions WHERE id='s1'")
    assert [r[0] for r in new.query("SELECT session_id FROM machine_opens")] == ["s2"]
    with new.tx() as tx:
        tx.execute("DELETE FROM machines WHERE id=?", (machine,))
    assert new.one("SELECT COUNT(*) FROM machine_opens")[0] == 0
    new.close()


def check_pass_identity(root: Path) -> None:
    # B4R2-03: пока проверяется пароль, учётную запись удалили и создали заново с тем же логином — номер записи и версия
    # входа у новой те же; пропуск не выдаётся (сессия запроса ушла вместе с прежней записью)
    from monitor import auth as auth_module
    from monitor.db import Database
    db = Database(root / "identity.db")
    db.migrate()
    auth_module.add_admin(db, "keeper", "", b2.PASSWORD)
    victim = auth_module.add_admin(db, "victim", "", "victim-password-1")
    session = auth_module.login(db, "victim", "victim-password-1", "127.0.0.1")
    with db.tx() as tx:
        tx.execute("INSERT INTO keys(fingerprint, public_key, first_seen_at) VALUES('SHA256:k', 'x', 1)")
        machine = tx.execute("INSERT INTO machines(key_fp, identity_json, host_name, created_by, created_at) "
                             "VALUES('SHA256:k', '{}', 'm1', 'keeper', 1)").lastrowid
    real = auth_module.check_password
    replaced = []

    def replace_meanwhile(password, stored):
        good = real(password, stored)
        if not replaced:
            auth_module.delete_admin(db, victim["id"])
            replaced.append(auth_module.add_admin(db, "victim", "", "victim-password-1"))
        return good
    auth_module.check_password = replace_meanwhile
    try:
        ssh_module.create_pass(db, session.admin, machine, "victim-password-1", "127.0.0.1", session.token)
        raise AssertionError("pass issued for a replaced admin account")
    except fleet_module.FleetError as error:
        assert error.status == 409, error.status
    finally:
        auth_module.check_password = real
    fresh = db.one("SELECT id, auth_version FROM admins WHERE login='victim'")
    assert (fresh["id"], fresh["auth_version"]) == (victim["id"], 0), dict(fresh)
    assert db.one("SELECT COUNT(*) FROM ssh_passes")[0] == 0
    db.close()


def check_pipe_close() -> None:
    # B4R1-12: служба не читает и молчит — закрытие потока туннеля сервером всё равно завершает передачу и закрывает сокет
    async def run():
        stuck = asyncio.Event()

        class Reader:
            async def read(self, n):
                await stuck.wait()
                return b""

        class Writer:
            closed = False
            transport = type("T", (), {"abort": lambda self: None})()

            def write(self, data):
                pass

            async def drain(self):
                await stuck.wait()

            def close(self):
                Writer.closed = True

            async def wait_closed(self):
                pass

        mux = type("M", (), {"close_stream": lambda self, *a: None, "credit": lambda self, *a: None, "_room": asyncio.Event()})()
        stream = tunnel.Stream(mux, 1, {"kind": "tcp"})
        stream.feed(b"x" * 1024)
        task = asyncio.create_task(tunnel.pipe(stream, Reader(), Writer()))
        await asyncio.sleep(0.2)
        assert not task.done()
        stream.remote_closed("server closed")
        await asyncio.wait_for(task, 5)
        assert Writer.closed

        # B4R2-07: закрытие сокета ждёт непрочитанный буфер, и тут туннель закрывается целиком (обработчик отменён) —
        # сокет обрывается
        aborted = []

        class Stuck(Writer):
            transport = type("T", (), {"abort": lambda self: aborted.append(True)})()

            async def wait_closed(self):
                await stuck.wait()
        stream = tunnel.Stream(mux, 3, {"kind": "tcp"})
        task = asyncio.create_task(tunnel.pipe(stream, Reader(), Stuck()))
        await asyncio.sleep(0.1)
        stream.remote_closed("server closed")
        await asyncio.sleep(0.1)
        assert not task.done()
        task.cancel()
        try:
            await asyncio.wait_for(task, 5)
        except asyncio.CancelledError:
            pass
        assert aborted == [True], aborted
    asyncio.run(run())


async def audit_count(portal, machine_id: int, action: str) -> int:
    items = (await portal.get(f"/_monitor/api/audit?machine={machine_id}&limit=500")).json()["items"]
    return sum(1 for i in items if i["action"] == action)


async def scenario(root: Path, env: dict, ports: dict) -> None:
    data = Path(env["MONITOR_DATA"])
    ca_pem = (data / "ca.pem").read_bytes()
    app_server = await asyncio.start_server(app, "127.0.0.1", 0)
    ssh_server = await asyncio.start_server(wstunnel, "127.0.0.1", 0, ssl=tls_pair(root))
    entrance.ENTRANCE = ("127.0.0.1", app_server.sockets[0].getsockname()[1])
    entrance.SSH = ("127.0.0.1", ssh_server.sockets[0].getsockname()[1])
    monitor = server_module.Monitor(config.load())
    server_task = asyncio.create_task(monitor.run())
    await b2.until(lambda: __import__("socket").socket().connect_ex(("127.0.0.1", ports["portal"])) == 0, what="portal port")
    portal_host = f"monitor.test:{ports['portal']}"
    portal = httpx.AsyncClient(base_url=f"https://127.0.0.1:{ports['portal']}", verify=str(data / "ca.pem"),
                               headers={"origin": f"https://{portal_host}", "host": portal_host}, timeout=20)

    async def sign_in(login="admin", password=b2.PASSWORD) -> str:
        answer = await portal.post("/_monitor/api/login", json={"login": login, "password": password})
        assert answer.status_code == 200, answer.text
        return answer.headers["set-cookie"].split(";", 1)[0]
    session_cookie = await sign_in()
    portal.headers["cookie"] = session_cookie
    agent_dir = b2.agent_dir(root, "agent", ports["agents"], ca_pem)
    link, task = b2.start_agent(agent_dir)
    link.on_stream = entrance.serve

    async def waiting():
        return (await portal.get("/_monitor/api/requests")).json()["requests"]
    request = await b2.until(waiting, timeout=20, what="request")
    accepted = await portal.post(f"/_monitor/api/requests/{request[0]['id']}/accept",
                                 json={"key_fp": request[0]["key_fp"], "org": "", "note": "", "host_name": "m1"})
    machine_id = accepted.json()["machine"]["id"]
    await b2.until(lambda: link.status["state"] == "on", what="agent on")

    machine_host = f"m1.monitor.test:{ports['portal']}"
    machine = httpx.AsyncClient(base_url=f"https://127.0.0.1:{ports['portal']}", verify=False, timeout=30,
                                headers={"host": machine_host, "origin": f"https://{machine_host}", "cookie": f"{session_cookie}; app=0"})
    # Страница машины: cookie сервера и Authorization к машине не уходят; Set-Cookie с Domain и с именем cookie сервера
    # и заголовок адреса входа портала от машины не проходят
    page = await machine.get("/index.html", headers={"authorization": "Bearer token-of-machine-a"})
    assert page.status_code == 200 and page.json()["host"] == "127.0.0.1:8090", page.text
    assert seen["headers"][-1].get("cookie") == "app=0" and "authorization" not in seen["headers"][-1], seen["headers"][-1]
    assert page.headers.get_list("set-cookie") == ["app=1; Path=/"], page.headers.get_list("set-cookie")
    # Номер карточки ставит только прокси (подставной от машины отброшен); заголовок адреса портала от машины не проходит
    assert "x-monitor-portal" not in page.headers and page.headers.get_list("x-monitor-machine") == [str(machine_id)], page.headers
    # B4R2-01: вкладка, открытая для другой машины, получает 409 с номером выбранной; до машины запрос не доходит
    reached = len(seen["headers"])
    other_tab = await machine.post("/api/devices", headers={"x-monitor-machine": str(machine_id + 100)}, json={})
    assert other_tab.status_code == 409 and other_tab.headers.get("x-monitor-machine") == str(machine_id), other_tab.headers
    assert len(seen["headers"]) == reached
    same_tab = await machine.get("/index.html", headers={"x-monitor-machine": str(machine_id)})
    assert same_tab.status_code == 200 and "x-monitor-machine" not in seen["headers"][-1], seen["headers"][-1]
    # Загрузка 6 МБ потоком (chunked) доходит целиком
    blob = os.urandom(6 * 1024 * 1024)

    async def chunks():
        for i in range(0, len(blob), 256 * 1024):
            yield blob[i:i + 256 * 1024]
    upload = await machine.post("/upload", content=chunks())
    assert upload.json()["size"] == len(blob) and upload.json()["sha256"] == hashlib.sha256(blob).hexdigest(), upload.text
    # WebSocket к машине
    context = ssl.create_default_context(cafile=str(data / "ca.pem"))
    context.check_hostname = False
    sock = await asyncio.wait_for(websockets.connect(f"wss://{machine_host}/ws", host="127.0.0.1", port=ports["portal"], ssl=context,
                                                     origin=f"https://{machine_host}", extra_headers={"cookie": session_cookie}), STEP_S)
    await sock.send("hello")
    assert await asyncio.wait_for(sock.recv(), 10) == "hello"
    # Журнал: «открыта машина» — один раз на сессию, сколько бы запросов ни было; и после перезапуска сервера (B4R1-11)
    assert await audit_count(portal, machine_id, "machine_open") == 1
    token = session_cookie.split("=", 1)[1]
    restarted = server_module.Entrances(monitor.db, None)
    restarted.on_open({"id": 1, "login": "admin"}, {"id": machine_id, "name": "m1"}, "entrance", token)
    assert await audit_count(portal, machine_id, "machine_open") == 1

    # B4R1-09: машина не ответила (локальный вход недоступен) — не открытие; ответила — открытие
    second = await sign_in()
    port_ok = entrance.ENTRANCE
    entrance.ENTRANCE = ("127.0.0.1", b2.free_port())
    failed = await machine.get("/", headers={"cookie": second})
    assert failed.status_code == 502 and await audit_count(portal, machine_id, "machine_open") == 1, failed.status_code
    # B4R2-08: поток выделен, машина закрыла его до ответа — переход по ссылке ведёт на карточку, а не на текст 502
    failed = await machine.get("/", headers={"cookie": second, "accept": "text/html"})
    card_url = f"https://monitor.test:{ports['portal']}/machines/{machine_id}?open=failed"
    assert failed.status_code == 302 and failed.headers["location"] == card_url, failed.headers
    entrance.ENTRANCE = port_ok
    assert (await machine.get("/", headers={"cookie": second})).status_code == 200
    assert await audit_count(portal, machine_id, "machine_open") == 2
    # Плашка удалённого режима: имя машины из карточки и адрес списка машин портала отвечает сам прокси; без входа — 401
    pill = await machine.get("/api/remote/entrance", headers={"cookie": second})
    body = pill.json()
    assert pill.status_code == 200 and body["machine"]["id"] == machine_id and body["machine"]["name"], body
    assert body["portal"] == f"https://monitor.test:{ports['portal']}/machines", body
    assert pill.headers["x-monitor-machine"] == str(machine_id), pill.headers
    assert (await machine.get("/api/remote/entrance", headers={"cookie": ""})).status_code == 401
    assert await audit_count(portal, machine_id, "machine_open") == 2
    # B4R1-10: журнал недоступен — ответ машины не уходит, открытие не отмечено; журнал вернулся — запись есть
    third = await sign_in()
    real_insert = audit_module.insert

    def broken(tx, action, *args, **kwargs):
        if action == "machine_open":
            raise OSError("disk full")
        return real_insert(tx, action, *args, **kwargs)
    audit_module.insert = broken
    try:
        assert (await machine.get("/", headers={"cookie": third})).status_code == 503
    finally:
        audit_module.insert = real_insert
    assert (await machine.get("/", headers={"cookie": third})).status_code == 200
    assert await audit_count(portal, machine_id, "machine_open") == 3

    # Без сессии: переход по ссылке — на вход портала, запрос API — 401 с адресом входа портала (B4R1-15, B4R1-17)
    bare = await machine.get("/", headers={"cookie": "", "accept": "text/html"})
    assert bare.status_code == 302 and bare.headers["location"].startswith(f"https://monitor.test:{ports['portal']}/login?next="), bare.headers
    bare = await machine.get("/api/devices", headers={"cookie": ""})
    assert bare.status_code == 401 and bare.headers.get("x-monitor-portal") == f"https://monitor.test:{ports['portal']}/login", bare.headers

    # SSH: пропуск только по паролю (B4R1-03)
    assert (await portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={})).status_code == 422
    wrong = await portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": "not-the-password"})
    assert wrong.status_code == 403 and wrong.json()["detail"] == "wrong", wrong.text
    issued = (await portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": b2.PASSWORD})).json()
    assert issued["path"] == "_monitor/ssh/m1" and issued["pass"] and issued["own_ca"] is True, issued
    ca_file = await portal.get("/_monitor/api/ca.pem")
    assert ca_file.status_code == 200 and ca_file.content == ca_pem
    # B4R2-13: свой УЦ или нет — по сертификату, который сейчас отдаёт слушатель портала, а не по выбранному на диске файлу
    monitor.portal_own_ca = False
    try:
        again = await portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": b2.PASSWORD})
        assert again.json()["own_ca"] is False, again.text
    finally:
        monitor.portal_own_ca = True
    # Туннель машины выключен — отказ машины, не открытие SSH; включён — 101, данные в обе стороны, открытие в журнале
    status, body = await raw_ssh(ports["portal"], "m1", issued["pass"])
    assert status == 502 and await audit_count(portal, machine_id, "ssh_open") == 0, (status, body)
    (agent_dir / "ssh-tunnel.json").write_text(json.dumps({"enabled": True}), encoding="utf-8")
    status, body = await raw_ssh(ports["portal"], "m1", issued["pass"],
                                 extra=(f"Cookie: {session_cookie}; m1.app=1; app=2", "Authorization: Bearer x"))
    assert status == 101 and b"SSH-2.0-fake" in body and b"ping-through-tunnel" in body, (status, body)
    request_line, *headers = seen["ssh_requests"][-1]
    assert request_line.startswith(f"GET /{SSH_KEY}/events?x=1 "), request_line
    lowered = [h.lower() for h in headers]
    assert "host: 127.0.0.1:1668" in lowered and not any(h.startswith(("x-monitor-pass", "cookie", "authorization")) for h in lowered), headers
    assert await audit_count(portal, machine_id, "ssh_open") == 1
    # Неверный ключ туннеля: wstunnel машины отказал — не открытие
    assert (await raw_ssh(ports["portal"], "m1", issued["pass"], key="bad-key"))[0] == 403
    assert await audit_count(portal, machine_id, "ssh_open") == 1
    # Чужой и неверный пропуск, не рукопожатие WebSocket (B4R1-08) — до машины не доходят
    reached = len(seen["ssh_requests"])
    assert (await raw_ssh(ports["portal"], "m1", "wrong"))[0] == 403
    assert (await raw_ssh(ports["portal"], "other", issued["pass"]))[0] == 403
    for kwargs in ({"upgrade": ""}, {"method": "POST"}, {"upgrade": "h2c"}, {"connection": "keep-alive"}, {"connection": ""}):
        assert (await raw_ssh(ports["portal"], "m1", issued["pass"], **kwargs))[0] == 426, kwargs
    assert len(seen["ssh_requests"]) == reached, seen["ssh_requests"][reached:]
    # B4R2-06: пропуск истёк, пока wstunnel машины отвечал на рукопожатие, — ни 101, ни байтов машины, ни записи открытия
    opens = await audit_count(portal, machine_id, "ssh_open")
    late = (await portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": b2.PASSWORD})).json()["pass"]
    with monitor.db.tx() as tx:
        tx.execute("UPDATE ssh_passes SET expires_at=? WHERE token_hash=?", (now_ms() + 1000, ssh_module._digest(late)))
    status, body = await raw_ssh(ports["portal"], "m1", late, key=f"{SSH_KEY}/slow")
    assert status == 403 and b"SSH-2.0" not in body and await audit_count(portal, machine_id, "ssh_open") == opens, (status, body)
    # Журнал недоступен перед 101 — 503, соединение с машиной закрыто, открытия нет
    real_insert = audit_module.insert

    def no_ssh_audit(tx, action, *args, **kwargs):
        if action == "ssh_open":
            raise OSError("disk full")
        return real_insert(tx, action, *args, **kwargs)
    audit_module.insert = no_ssh_audit
    try:
        status, body = await raw_ssh(ports["portal"], "m1", issued["pass"])
    finally:
        audit_module.insert = real_insert
    assert status == 503 and b"SSH-2.0" not in body and await audit_count(portal, machine_id, "ssh_open") == opens, (status, body)

    # B4R1-07: открытый поток SSH закрывается в срок пропуска, а не на следующей плановой проверке. Плановая проверка
    # на это время — 30 с; уже открытый WebSocket её подхватил бы, поэтому он закрывается и для выхода открывается заново
    await sock.close()
    front_module.SESSION_CHECK_S = 30
    with monitor.db.tx() as tx:
        tx.execute("UPDATE ssh_passes SET expires_at=? WHERE token_hash=?", (now_ms() + 1500, ssh_module._digest(issued["pass"])))
    status, _, reader, writer = await ssh_open(ports["portal"], "m1", issued["pass"])
    assert status == 101, status
    started = time.monotonic()
    try:
        await read_until(reader, lambda d: False, "expired ssh stream", limit=6)
    except AssertionError as error:
        assert "stream ended" in str(error), error
    writer.close()
    assert time.monotonic() - started < 3, time.monotonic() - started
    front_module.SESSION_CHECK_S = 0.5

    # Выход администратора закрывает уже открытый WebSocket к машине
    sock = await asyncio.wait_for(websockets.connect(f"wss://{machine_host}/ws", host="127.0.0.1", port=ports["portal"], ssl=context,
                                                     origin=f"https://{machine_host}", extra_headers={"cookie": session_cookie}), STEP_S)
    await sock.send("again")
    assert await asyncio.wait_for(sock.recv(), 10) == "again"
    assert (await portal.post("/_monitor/api/logout")).status_code == 200
    try:
        await asyncio.wait_for(sock.recv(), 8)
        raise AssertionError("socket survived the logout")
    except websockets.ConnectionClosed:
        pass
    session_cookie = await sign_in()
    portal.headers["cookie"] = session_cookie

    # B4R1-04: смена пароля администратора, цикл отключения карточки и другой ключ машины отзывают пропуск
    # B4R2-02: новая учётная запись и новый пароль — только с паролем того, кто действует
    ops_body = {"login": "ops", "name": "", "password": "ops-password-12"}
    assert (await portal.post("/_monitor/api/admins", json=ops_body)).status_code == 422
    assert (await portal.post("/_monitor/api/admins", json={**ops_body, "confirm": "not-the-password"})).status_code == 403
    ops = (await portal.post("/_monitor/api/admins", json={**ops_body, "confirm": b2.PASSWORD})).json()["admin"]
    ops_portal = httpx.AsyncClient(base_url=portal.base_url, verify=str(data / "ca.pem"), timeout=20,
                                   headers={"origin": f"https://{portal_host}", "host": portal_host, "cookie": await sign_in("ops", "ops-password-12")})
    ops_pass = (await ops_portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": "ops-password-12"})).json()["pass"]
    assert (await raw_ssh(ports["portal"], "m1", ops_pass))[0] == 101
    no_confirm = await portal.patch(f"/_monitor/api/admins/{ops['id']}", json={"created_at": ops["created_at"], "password": "ops-password-13"})
    assert no_confirm.status_code == 403 and (await raw_ssh(ports["portal"], "m1", ops_pass))[0] == 101, no_confirm.text
    changed = await portal.patch(f"/_monitor/api/admins/{ops['id']}", json={"created_at": ops["created_at"], "password": "ops-password-13",
                                                                              "confirm": b2.PASSWORD})
    assert changed.status_code == 200, changed.text
    assert (await raw_ssh(ports["portal"], "m1", ops_pass))[0] == 403
    # Подтверждение паролем и вход — один порог неудач: четыре неверных подтверждения и неверный вход блокируют и выдачу
    ops_portal.headers["cookie"] = await sign_in("ops", "ops-password-13")
    for _ in range(4):
        assert (await ops_portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": "wrong-password-x"})).status_code == 403
    assert (await portal.post("/_monitor/api/login", json={"login": "ops", "password": "wrong-password-x"})).status_code == 429
    locked = await ops_portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": "ops-password-13"})
    assert locked.status_code == 429 and int(locked.headers["retry-after"]) > 0, locked.text
    await ops_portal.aclose()
    cycle = (await portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": b2.PASSWORD})).json()["pass"]
    assert (await portal.post(f"/_monitor/api/machines/{machine_id}/disable")).status_code == 200
    assert (await portal.post(f"/_monitor/api/machines/{machine_id}/enable")).status_code == 200
    assert (await raw_ssh(ports["portal"], "m1", cycle))[0] == 403
    rebound = (await portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": b2.PASSWORD})).json()["pass"]
    assert ssh_module.check_pass(monitor.db, rebound, "m1") is not None
    key_fp = monitor.db.one("SELECT key_fp FROM machines WHERE id=?", (machine_id,))["key_fp"]
    with monitor.db.tx() as tx:
        tx.execute("INSERT INTO keys(fingerprint, public_key, first_seen_at) VALUES('SHA256:other', 'x', 0)")
        tx.execute("UPDATE machines SET key_fp='SHA256:other' WHERE id=?", (machine_id,))
    assert ssh_module.check_pass(monitor.db, rebound, "m1") is None
    with monitor.db.tx() as tx:
        tx.execute("UPDATE machines SET key_fp=? WHERE id=?", (key_fp, machine_id))
    # B4R1-14: испорченная cookie выбора машины — как невыбранная, без исключения
    fleet = fleet_module.Fleet(monitor.db, [])
    for value in ("１", "0", "-1", "99999999999999999999", "1" * 40, "1e3"):
        assert fleet.find(None, value) is None, value

    # Штатная привязка другого ключа (Fleet.bind) отзывает пропуска машины
    link2, task2 = b2.start_agent(b2.agent_dir(root, "agent2", ports["agents"], ca_pem))

    async def second_request():
        return [r for r in (await portal.get("/_monitor/api/requests")).json()["requests"] if r["state"] == "wait" and r["key_fp"] != key_fp]
    request2 = (await b2.until(second_request, timeout=20, what="second request"))[0]
    before_bind = (await portal.post(f"/_monitor/api/machines/{machine_id}/ssh-pass", json={"password": b2.PASSWORD})).json()["pass"]
    assert ssh_module.check_pass(monitor.db, before_bind, "m1") is not None
    bound = await portal.post(f"/_monitor/api/requests/{request2['id']}/bind",
                              json={"key_fp": request2["key_fp"], "machine_id": machine_id, "machine_key_fp": key_fp})
    assert bound.status_code == 200, bound.text
    assert ssh_module.check_pass(monitor.db, before_bind, "m1") is None

    # Машина без связи (B4R1-13): переход по ссылке — карточка на портале, запрос API — 502
    await b2.stop_agent(task2)
    await b2.stop_agent(task)
    await asyncio.sleep(fleet_module.ONLINE_MS / 1000 + 1)
    offline = await machine.get("/", headers={"cookie": session_cookie, "accept": "text/html"})
    assert offline.status_code == 302 and offline.headers["location"] == card_url, offline.headers
    offline = await machine.get("/api/devices", headers={"cookie": session_cookie})
    assert offline.status_code == 502, offline.status_code
    await machine.aclose()
    await portal.aclose()
    server_task.cancel()
    await asyncio.gather(server_task, return_exceptions=True)
    app_server.close()
    ssh_server.close()


def main() -> None:
    session_module.HEARTBEAT_S = 0.5
    session_module.REPORT_S = 0.3
    fleet_module.ONLINE_MS = 3000
    agents_module.EXPIRE_CHECK_S = 0.5
    front_module.SESSION_CHECK_S = 0.5
    report.Sources = b2.FakeSources
    session_module.report.Sources = b2.FakeSources
    check_agent_gate()
    check_pipe_close()
    with tempfile.TemporaryDirectory(prefix="b4-check-", ignore_cleanup_errors=True) as folder:
        root = Path(folder)
        check_migration(root)
        check_pass_identity(root)
        ports = {"agents": b2.free_port(), "portal": b2.free_port(), "internal": b2.free_port()}
        static = root / "static"
        static.mkdir()
        (static / "index.html").write_text("portal", encoding="utf-8")
        env = {"MONITOR_DATA": str(root / "data"), "MONITOR_STATIC": str(static), "MONITOR_BIND": "127.0.0.1",
               "MONITOR_AGENTS_PORT": str(ports["agents"]), "MONITOR_PORTAL_PORT": str(ports["portal"]),
               "MONITOR_INTERNAL_PORT": str(ports["internal"]), "MONITOR_LOG": "WARNING"}
        os.environ.update(env)
        done = subprocess.run([sys.executable, "-m", "monitor", "init", "--domain", "monitor.test", "--ip", "127.0.0.1",
                               "--admin", "admin", "--password-stdin"], cwd=BACKEND, env={**os.environ, "PYTHONPATH": str(BACKEND)},
                              input=b2.PASSWORD + "\n", capture_output=True, text=True, timeout=60)
        assert done.returncode == 0, done.stderr
        started = time.monotonic()
        asyncio.run(asyncio.wait_for(scenario(root, env, ports), SCENARIO_S))
    print(f"b4-check: OK ({time.monotonic() - started:.0f} s)")


if __name__ == "__main__":
    main()
