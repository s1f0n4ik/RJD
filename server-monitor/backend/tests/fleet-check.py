# Парк без сети: отозванное соединение не пишет в карточку, номера заявок и карточек не повторяются, устаревшая форма
# не решает чужую или решённую заявку, испорченная телеметрия не ломает список, события не теряются и не переживают
# выход, последний сигнал переживает сбой сервера, порядок списка, отпечаток сертификата по поколению соединения

import asyncio
import datetime
import hashlib
import json
import os
import ssl
import sys
import tempfile
import time
from pathlib import Path

import httpx
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

from monitor import app as app_module, auth, config, fleet as fleet_module, server as server_module  # noqa: E402
from monitor.fleet import Listener  # noqa: E402
from monitor.db import Database, now_ms  # noqa: E402
from monitor.fleet import Conn, Fleet, FleetError  # noqa: E402

ADMIN = {"id": 1, "login": "admin"}


class FakeMux:
    def __init__(self):
        self.sent: list[dict] = []

    def send_ctl(self, message: dict, key=None) -> None:
        self.sent.append(message)


def conn(fp: str) -> Conn:
    closed = []
    item = Conn(fp=fp, ip="10.0.0.1", mux=FakeMux(), close=lambda: closed.append(fp), connected_at=now_ms())
    item.closed = closed
    return item


def identity(serial: str) -> dict:
    return {"machine": {"series": "РСМ-2000", "serial": serial, "imei": ""}, "position": {"lat": 57.1, "lon": 34.2, "valid": True},
            "profile": {"name": "базовый", "version": 3, "changed": False}, "host": "orangepi5", "tag": "v1", "boards": 1, "cameras": 2}


def snapshot(**extra) -> dict:
    body = {"position": {"lat": 57.1, "lon": 34.2, "valid": True, "age_ms": 0}, "boards": [{"id": "b", "name": "Плата", "role": "", "online": True}],
            "cameras": [{"name": "Передняя", "stream": True}], "services": [], "disks": [{"board": "Плата", "volume": "архив", "used_pct": 40}],
            "profile": {"name": "базовый", "version": 3, "changed": False}, "version": "v1",
            "update": {"phase": None, "target": None, "last_error": None}, "detections": {"day": 5, "last": []}, "install_allowed": False}
    body.update(extra)
    return body


def expect(status: int, fn, *args) -> None:
    try:
        fn(*args)
    except FleetError as error:
        assert error.status == status, (status, error.status, str(error))
        return
    raise AssertionError(f"{fn.__name__} did not fail with {status}")


def new_machine(fleet: Fleet, fp: str, serial: str, host: str) -> tuple[Conn, int]:
    item = conn(fp)
    assert fleet.connected(item, "a2V5")["state"] == "wait"
    fleet.identity(item, identity(serial))
    request = next(r for r in fleet.requests() if r["key_fp"] == fp)
    machine = fleet.accept(request["id"], ADMIN, fp, "", "", host)
    return item, machine["id"]


def expiry_case(root: Path) -> None:
    from unittest.mock import patch

    db = Database(root / "expiry.db")
    db.migrate()
    fleet = Fleet(db, [])
    start = now_ms()
    with patch.object(fleet_module, "now_ms", return_value=start) as clock:
        live = conn("live")
        fleet.connected(live, "key")
        for fp in ("wait", "rejected", "back"):
            item = conn(fp)
            item.last_beat_ms = start
            fleet.connected(item, "key")
            if fp != "wait":
                fleet.reject(item.request_id, ADMIN, fp)
            else:
                fleet.disconnected(item)
        rows = fleet.requests()
        assert rows[0]["online"] and rows[0]["expires_at"] is None
        deadline = start + 72 * 3_600_000
        assert rows[1]["expires_at"] == deadline
        clock.return_value = deadline
        fleet.expire()
        assert len(fleet.requests()) == 4
        clock.return_value += 1
        expect(404, fleet.accept, rows[-1]["id"], ADMIN, "wait", "", "", "stale")
        fresh = conn("back")
        fresh.last_beat_ms = clock.return_value
        assert fleet.connected(fresh, "key")["state"] == "wait" and fresh.request_id != item.request_id
        fleet.expire()
        assert {r["key_fp"] for r in db.query("SELECT key_fp FROM requests")} == {"live", "back"}
        fleet.reject(fresh.request_id, ADMIN, "back")
        clock.return_value += 600_000
        assert fleet.connected(conn("back"), "key")["state"] == "disabled"
        denied = next(row for row in fleet.requests() if row["key_fp"] == "back")
        assert not denied["online"] and denied["expires_at"] == clock.return_value + 72 * 3_600_000
        fleet.delete_request(fresh.request_id, ADMIN, "back", "rejected")
        assert fleet.connected(conn("back"), "key")["state"] == "wait"
    db.close()


def fleet_cases(root: Path) -> None:
    db = Database(root / "fleet.db")
    db.migrate()
    fleet = Fleet(db, [])
    # B2R1-02: номера заявок и карточек не повторяются после удаления последней строки
    first = conn("SHA256:a")
    fleet.connected(first, "a2V5")
    request_a = fleet.requests()[0]["id"]
    fleet.delete_request(request_a, ADMIN, "SHA256:a")
    second = conn("SHA256:b")
    fleet.connected(second, "a2V5")
    request_b = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:b")["id"]
    assert request_b != request_a, (request_a, request_b)
    # Устаревшая форма: тот же номер с другим ключом — конфликт
    expect(409, fleet.accept, request_b, ADMIN, "SHA256:a", "", "", "x1")
    expect(409, fleet.bind, request_b, ADMIN, "SHA256:a", 1)
    machine_b = fleet.accept(request_b, ADMIN, "SHA256:b", "", "", "x1")["id"]
    fleet.delete(machine_b, ADMIN)
    _, machine_c = new_machine(fleet, "SHA256:c", "0003", "x1")
    assert machine_c != machine_b, (machine_b, machine_c)
    # Решённая заявка из старой формы: её больше нет
    expect(404, fleet.accept, request_b, ADMIN, "SHA256:b", "", "", "x2")
    # B2R1-04: отклонённую заявку нельзя принять или привязать; вернуть можно только отклонённую
    rejected = conn("SHA256:d")
    fleet.connected(rejected, "a2V5")
    request_d = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:d")["id"]
    expect(409, fleet.reject, request_d, ADMIN, "SHA256:d", True)
    # B2R2-02: отклонение, возврат и удаление из устаревшей формы с другим ключом — конфликт
    expect(409, fleet.reject, request_d, ADMIN, "SHA256:x")
    expect(409, fleet.delete_request, request_d, ADMIN, "SHA256:x")
    fleet.reject(request_d, ADMIN, "SHA256:d")
    expect(409, fleet.accept, request_d, ADMIN, "SHA256:d", "", "", "x3")
    expect(409, fleet.bind, request_d, ADMIN, "SHA256:d", machine_c)
    expect(409, fleet.reject, request_d, ADMIN, "SHA256:d")
    expect(409, fleet.reject, request_d, ADMIN, "SHA256:x", True)
    assert db.one("SELECT key_fp FROM machines WHERE id=?", (machine_c,))["key_fp"] == "SHA256:c"
    fleet.reject(request_d, ADMIN, "SHA256:d", True)

    # B2R1-01: после привязки нового ключа прежнее соединение не пишет ни сведения, ни снимок
    old, machine = new_machine(fleet, "SHA256:old", "0100", "m100")
    fleet.snapshot(old, snapshot())
    newer = conn("SHA256:new")
    fleet.connected(newer, "a2V5")
    fleet.identity(newer, identity("0100"))
    request_new = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:new")["id"]
    with db.tx() as tx:
        tx.execute("UPDATE machines SET last_seen_at=1000 WHERE id=?", (machine,))
    fleet.bind(request_new, ADMIN, "SHA256:new", machine)
    assert old.closed and not fleet.current(old) and fleet.current(newer)
    assert db.one("SELECT last_seen_at FROM machines WHERE id=?", (machine,))["last_seen_at"] >= newer.connected_at
    fleet.identity(old, identity("9999"))
    fleet.snapshot(old, snapshot(version="from-old"))
    view = fleet.machine(machine)
    assert view["identity"]["machine"]["serial"] == "0100" and view["snapshot"] is None, view
    assert not fleet.heartbeat(old, 5)
    fleet.snapshot(newer, snapshot(version="from-new"))
    assert fleet.machine(machine)["snapshot"]["version"] == "from-new"
    # Отключённая карточка: соединение отозвано сразу, его поздний снимок не записывается
    fleet.set_state(machine, ADMIN, False)
    assert not fleet.current(newer)
    fleet.snapshot(newer, snapshot(version="after-disable"))
    assert fleet.machine(machine)["snapshot"]["version"] == "from-new"
    fleet.set_state(machine, ADMIN, True)

    # B2R1-03: телеметрия неверных типов и неконечные числа не ломают список; испорченная запись изолирована
    live, broken_id = new_machine(fleet, "SHA256:broken", "0200", "m200")
    fleet.identity(live, {**identity("0200"), "position": {"lat": float("inf"), "lon": 34.0, "valid": True}, "boards": True})
    # Структура верна, значения нет: элементы не того типа, NaN и бесконечность — отбрасываются поштучно
    fleet.snapshot(live, {"boards": ["x", 5], "cameras": [{"a": 1}], "services": [5], "disks": [{"used_pct": float("nan")}, {"used_pct": 1e400}],
                          "position": {"lat": float("nan"), "lon": 1, "age_ms": "x"}, "profile": None, "detections": {"day": True, "last": "x"},
                          "update": {"last_error": "x"}})
    listed = fleet.machines()
    json.dumps(listed, allow_nan=False)
    broken = next(m for m in listed if m["id"] == broken_id)
    assert broken["identity"]["position"] is None and broken["identity"]["boards"] is None, broken["identity"]
    assert broken["snapshot"]["boards"] == [] and broken["snapshot"]["disks"] == [] and "нет координат" in [p["t"] for p in broken["problems"]]
    with db.tx() as tx:
        tx.execute("UPDATE snapshots SET body_json='{not json' WHERE machine_id=?", (broken_id,))
    listed = fleet.machines()
    broken = next(m for m in listed if m["id"] == broken_id)
    assert broken["snapshot"] is None and broken["problems"] == [{"t": "снимок состояния не читается", "tone": "warn"}], broken
    with db.tx() as tx:
        tx.execute("UPDATE snapshots SET body_json=? WHERE machine_id=?",
                   (json.dumps(snapshot(disks=[{"board": "Плата", "volume": "архив", "used_pct": 10 ** 400}], position={"lat": 10 ** 400, "lon": 1})), broken_id))
    assert fleet.machine(broken_id)["snapshot"]["disks"] == [] and len(fleet.machines()) >= 2
    stranger = conn("SHA256:stranger")
    fleet.connected(stranger, "a2V5")
    with db.tx() as tx:
        tx.execute("UPDATE requests SET identity_json='{broken' WHERE key_fp='SHA256:stranger'")
    assert any(r["key_fp"] == "SHA256:stranger" for r in fleet.requests())
    fleet.snapshot(live, snapshot(version="good"))
    fleet.snapshot(live, {**snapshot(), "boards": "x", "version": "bad"})
    assert fleet.machine(broken_id)["snapshot"]["version"] == "good"
    # B2R2-12: карточка машины null — источник ещё не прочитан: известные вид, номер и IMEI сохраняются
    fleet.identity(live, {**identity("0200"), "machine": None, "host": "renamed"})
    kept = fleet.machine(broken_id)["identity"]
    assert kept["machine"]["serial"] == "0200" and kept["host"] == "renamed", kept
    fleet.identity(live, {**identity("0200"), "machine": {"series": "", "serial": "", "imei": ""}})
    # Присланное машиной — копия в её паспорте; карточка на портале остаётся серверной (ADR 0009)
    assert fleet.machine(broken_id)["card"]["passport"]["serial"] == "", "explicit clearing must apply"
    fleet.identity(live, identity("0200"))
    # Кеш камеры отключившейся платы: поток неизвестен, неполадкой «нет видеопотока» не считается
    fleet.snapshot(live, snapshot(cameras=[{"name": "Передняя", "stream": None}, {"name": "Задняя", "stream": False}]))
    assert [p["t"] for p in fleet.machine(broken_id)["problems"]] == ["нет видеопотока: «Задняя»"]

    # B2R1-07: последний сигнал пишется в базу по ходу сеанса; после сбоя сервера время связи не откатывается к подключению
    fleet_module.SEEN_SAVE_MS = 0
    live.last_beat_ms = 0
    assert fleet.heartbeat(live, 3)
    beat = db.one("SELECT last_seen_at FROM machines WHERE id=?", (broken_id,))["last_seen_at"]
    assert beat == live.last_beat_ms and beat >= live.connected_at
    restarted = Fleet(db, [])
    assert restarted.machine(broken_id)["last_seen_at"] == beat
    # Тишина: при отключении по сроку записывается время последнего сигнала, а не обнаружения тишины
    live.last_beat_ms = beat - 30_000
    live.last_beat = time.monotonic() - 100
    fleet.expire()
    assert db.one("SELECT last_seen_at FROM machines WHERE id=?", (broken_id,))["last_seen_at"] == beat - 30_000

    # B2R1-08: порядок — критичные, прочие, на связи без неполадок, нет связи, отключённые; внутри — по названию
    order_db = Database(root / "order.db")
    order_db.migrate()
    ordered = Fleet(order_db, [])
    live_conns = {}
    for serial, fp in (("0005", "e"), ("0004", "d"), ("0003", "c"), ("0002", "b"), ("0001", "a")):
        live_conns[serial], _ = new_machine(ordered, f"SHA256:{fp}", serial, f"o{serial}")
    ids = {m["identity"]["machine"]["serial"]: m["id"] for m in ordered.machines()}
    ordered.snapshot(live_conns["0004"], snapshot(boards=[{"id": "b", "name": "Плата", "online": False}]))
    ordered.snapshot(live_conns["0003"], snapshot(disks=[{"board": "Плата", "volume": "архив", "used_pct": 95}]))
    ordered.snapshot(live_conns["0005"], snapshot())
    ordered.set_state(ids["0001"], ADMIN, False)
    ordered.disconnected(live_conns["0002"])
    names = [m["identity"]["machine"]["serial"] for m in ordered.machines()]
    assert names == ["0004", "0003", "0005", "0002", "0001"], names

    # B2R1-06: медленный подписчик получает оба вида изменений
    listener = fleet.subscribe()
    for _ in range(200):
        fleet.publish("machines")
    fleet.publish("requests")
    assert asyncio.run(listener.wait(0.1)) == {"machines", "requests"}
    fleet.unsubscribe(listener)
    db.close()
    order_db.close()


async def stream_case() -> None:
    app_module.EVENTS_PING_S = 0.2
    listener = Listener()
    alive = {"ok": True}

    async def connected():
        return False
    stream = app_module.event_stream(listener, connected, lambda: alive["ok"])
    assert await stream.__anext__() == "event: hello\ndata: {}\n\n"
    listener.push("machines")
    listener.push("requests")
    assert "machines" in await stream.__anext__()
    # Читатель задержался между двумя событиями пачки; за это время сессию отозвали
    await asyncio.sleep(0.3)
    alive["ok"] = False
    try:
        await stream.__anext__()
        raise AssertionError("event sent after the session was revoked")
    except StopAsyncIteration:
        pass


async def events_case(root: Path) -> None:
    # B2R1-05: при частых событиях отозванная сессия всё равно закрывает поток по своему сроку
    os.environ.update({"MONITOR_DATA": str(root / "events"), "MONITOR_STATIC": str(root)})
    settings = config.load()
    db = Database(root / "events.db")
    db.migrate()
    auth.add_admin(db, "admin", "", "events-pass-123")
    session = auth.login(db, "admin", "events-pass-123", "127.0.0.1")
    fleet = Fleet(db, [])
    app_module.EVENTS_PING_S = 0.5
    app = app_module.create_app(settings, db, fleet)
    stop = asyncio.Event()

    async def publisher():
        while not stop.is_set():
            fleet.publish("machines")
            await asyncio.sleep(0.05)

    async def revoke():
        await asyncio.sleep(0.3)
        auth.logout(db, session.token, auth.session_admin(db, session.token))
    tasks = [asyncio.create_task(publisher()), asyncio.create_task(revoke())]
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="https://monitor.test") as client:
        started = time.monotonic()
        response = await asyncio.wait_for(client.get("/_monitor/api/events", cookies={config.SESSION_COOKIE: session.token}), 5)
        assert response.status_code == 200 and "event: changed" in response.text, response.text[:200]
        assert time.monotonic() - started < 2.5, time.monotonic() - started
    stop.set()
    await asyncio.gather(*tasks)
    assert not fleet._listeners, "listener left after the stream closed"
    db.close()


def make_pair(folder: Path, name: str) -> tuple[Path, Path, str]:
    key = ec.generate_private_key(ec.SECP256R1())
    now = datetime.datetime.now(datetime.timezone.utc)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=30)).sign(key, hashes.SHA256()))
    cert_path, key_path = folder / f"{name}.pem", folder / f"{name}.key"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    return cert_path, key_path, hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest()


async def rotation_case(root: Path) -> None:
    # B2R1-09: отпечаток в hello — от поколения сертификата, которое отдало рукопожатие именно этого соединения
    cert1, key1, fp1 = make_pair(root, "gen1")
    cert2, key2, fp2 = make_pair(root, "gen2")
    context = server_module.RotatingContext(server_module.tls_context(cert1, key1))
    seen = []

    class Shim:
        def __init__(self, writer):
            self.transport = writer.transport

    async def handle(reader, writer):
        seen.append(server_module.connection_fp(Shim(writer)))
        await reader.read(1)
        writer.close()

    server = await asyncio.start_server(handle, "127.0.0.1", 0, ssl=context)
    port = server.sockets[0].getsockname()[1]
    client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    client.check_hostname = False
    client.verify_mode = ssl.CERT_NONE

    async def peer_fp() -> tuple[str, asyncio.StreamWriter]:
        _, writer = await asyncio.open_connection("127.0.0.1", port, ssl=client)
        der = writer.get_extra_info("ssl_object").getpeercert(binary_form=True)
        return hashlib.sha256(der).hexdigest(), writer

    reads = {"n": 0}
    real = Path.read_bytes

    def flaky(self):
        data = real(self)
        if self.name == "gen1.pem":
            reads["n"] += 1
            if reads["n"] == 2:
                return data + b"\n"
        return data
    Path.read_bytes = flaky
    try:
        retried = server_module.tls_context(cert1, key1)
    finally:
        Path.read_bytes = real
    assert reads["n"] >= 3 and retried.monitor_fp == fp1, reads
    Path.read_bytes = lambda self: real(self) + (os.urandom(4) if self.name == "gen1.pem" else b"")
    try:
        server_module.tls_context(cert1, key1)
        raise AssertionError("ever-changing certificate accepted")
    except ValueError:
        pass
    finally:
        Path.read_bytes = real
    got1, writer1 = await peer_fp()
    context.current = server_module.tls_context(cert2, key2)
    got2, writer2 = await peer_fp()
    await asyncio.sleep(0.1)
    assert (got1, got2) == (fp1, fp2) and seen == [fp1, fp2], (got1, got2, seen, fp1, fp2)
    for writer in (writer1, writer2):
        writer.close()
    server.close()
    await server.wait_closed()


def b3_cases(root: Path) -> None:
    from monitor import audit as audit_module, auth as auth_module
    db = Database(root / "b3.db")
    db.migrate()
    fleet = Fleet(db, [])
    # B3R1-02: привязка с ключом карточки, который видел администратор; сменённый с тех пор — конфликт, ключ не отозван
    first, machine = new_machine(fleet, "SHA256:k1", "0301", "b3m")
    assert fleet.machine(machine)["key_by"] == "admin" and fleet.machine(machine)["key_at"]
    for fp in ("SHA256:k2", "SHA256:k3"):
        fleet.connected(conn(fp), "a2V5")
    req2 = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:k2")["id"]
    req3 = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:k3")["id"]
    fleet.bind(req2, {"id": 2, "login": "other"}, "SHA256:k2", machine, "SHA256:k1", True)
    expect(409, fleet.bind, req3, ADMIN, "SHA256:k3", machine, "SHA256:k1", True)
    view = fleet.machine(machine)
    assert view["key_fp"] == "SHA256:k2" and view["key_by"] == "other", view
    # B3R1-13: повторное отключение — без второй записи в журнале
    fleet.set_state(machine, ADMIN, False)
    fleet.set_state(machine, ADMIN, False)
    disables = [i for i in audit_module.read(db, machine) if i["action"] == "machine_disable"]
    assert len(disables) == 1, disables
    # B3R1-10: удаление из раздела «Отклонённые» — только отклонённой заявки
    fleet.reject(req3, ADMIN, "SHA256:k3")
    fleet.reject(req3, ADMIN, "SHA256:k3", True)
    expect(409, fleet.delete_request, req3, ADMIN, "SHA256:k3", "rejected")
    fleet.delete_request(req3, ADMIN, "SHA256:k3", "wait")
    # B3R1-11: отбор журнала по действию и времени
    audit_module.write(db, "key_duplicate", None, machine, ip="10.0.0.9")
    found = audit_module.read(db, None, 20, None, "key_duplicate", now_ms() - 60_000)
    assert [i["action"] for i in found] == ["key_duplicate"], found
    assert not audit_module.read(db, None, 20, None, "key_duplicate", now_ms() + 60_000)
    # B3R1-03: форма администратора сверяет время создания учётной записи
    auth_module.add_admin(db, "keeper", "", "keeper-password-1")
    created = auth_module.add_admin(db, "temp", "", "temp-password-1")
    try:
        auth_module.update_admin(db, created["id"], name="x", created_at=created["created_at"] + 1)
        raise AssertionError("stale admin form accepted")
    except auth_module.AdminError as error:
        assert error.missing
    try:
        auth_module.delete_admin(db, created["id"], created_at=created["created_at"] + 1)
        raise AssertionError("stale admin delete accepted")
    except auth_module.AdminError as error:
        assert error.missing
    auth_module.delete_admin(db, created["id"], created_at=created["created_at"])
    # Номер удалённой записи переходит к новой (INTEGER PRIMARY KEY): форма, открытая для старой, отвергается
    time.sleep(0.01)
    reused = auth_module.add_admin(db, "reused", "", "reused-password-1")
    if reused["id"] == created["id"]:
        try:
            auth_module.update_admin(db, reused["id"], disabled=True, created_at=created["created_at"])
            raise AssertionError("form of a deleted admin applied to the new one")
        except auth_module.AdminError as error:
            assert error.missing
    # B3R2-02: правка карточки сверяет значения, которые видела форма
    fleet.patch(machine, ADMIN, "org-a", None, None)
    expect(409, fleet.patch, machine, ADMIN, "org-b", None, None, {"org": "старое"})
    fleet.patch(machine, ADMIN, "org-b", None, None, {"org": "org-a"})
    assert fleet.machine(machine)["org"] == "org-b"
    # B3R2-14: давность точки растёт от времени снимка — после часа без нового снимка положение устарело
    live = conn("SHA256:k2")
    live.machine_id = machine
    fleet.set_state(machine, ADMIN, True)
    fleet.live["SHA256:k2"] = live
    fleet.snapshot(live, snapshot(position={"lat": 1, "lon": 2, "valid": True, "age_ms": 59 * 60_000}))
    assert "положение устарело" not in [p["t"] for p in fleet.machine(machine)["problems"]]
    with db.tx() as tx:
        tx.execute("UPDATE snapshots SET at=at-120000 WHERE machine_id=?", (machine,))
    assert "положение устарело" in [p["t"] for p in fleet.machine(machine)["problems"]]
    db.close()


def migration_case(root: Path) -> None:
    from monitor import db as db_module
    path = root / "v3.db"
    old = Database(path)
    saved = db_module.MIGRATIONS
    db_module.MIGRATIONS = saved[:3]
    try:
        old.migrate()
    finally:
        db_module.MIGRATIONS = saved
    with old.tx() as tx:
        tx.execute("INSERT INTO keys(fingerprint, public_key, first_seen_at) VALUES('SHA256:k', 'a2V5', 1)")
        tx.execute("INSERT INTO machines(id, key_fp, identity_json, host_name, created_by, created_at) VALUES(2, 'SHA256:k', '{}', 'm2', 'admin', 1)")
        tx.execute("INSERT INTO snapshots(machine_id, at, body_json) VALUES(2, 5, ?)", (json.dumps(snapshot(version="v3")),))
        # Карточка 7 удалена ещё на v3: её номер остался только в журнале
        tx.execute("INSERT INTO audit(at, actor, action, machine_id) VALUES(1, 'admin', 'machine_delete', 7)")
        tx.execute("INSERT INTO audit(at, actor, action, machine_id, details_json) VALUES(3, 'binder', 'machine_bind', 2, '{\"key\": \"SHA256:k\"}')")
        tx.execute("INSERT INTO audit(at, actor, action, machine_id, details_json) VALUES(4, 'stranger', 'machine_bind', 2, '{\"key\": \"SHA256:other\"}')")
        tx.execute("INSERT INTO machines(id, key_fp, identity_json, host_name, created_by, created_at) VALUES(3, NULL, '{}', 'm3', 'creator', 1)")
        tx.execute("INSERT INTO requests(id, key_fp, first_seen_at, last_seen_at) VALUES(4, 'SHA256:k', 1, 1)")
    old.close()
    migrated = Database(path)
    assert migrated.migrate() == len(db_module.MIGRATIONS)
    assert json.loads(migrated.one("SELECT body_json FROM snapshots WHERE machine_id=2")[0])["version"] == "v3"
    assert not migrated.query("PRAGMA foreign_key_check") and migrated.one("PRAGMA integrity_check")[0] == "ok"
    assert tuple(migrated.one("SELECT key_by, key_at FROM machines WHERE id=2")) == ("binder", 3)
    assert tuple(migrated.one("SELECT key_by, key_at FROM machines WHERE id=3")) == ("", None)
    with migrated.tx() as tx:
        tx.execute("DELETE FROM requests")
        new_id = tx.execute("INSERT INTO machines(key_fp, identity_json, host_name, created_by, created_at) VALUES(NULL, '{}', 'm8', 'admin', 2)").lastrowid
        tx.execute("DELETE FROM machines WHERE id IN (2, 3)")
    assert new_id == 8, new_id
    assert migrated.one("SELECT COUNT(*) FROM snapshots")[0] == 0, "snapshot of a deleted card must cascade"
    migrated.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="fleet-check-", ignore_cleanup_errors=True) as folder:
        root = Path(folder)
        expiry_case(root)
        fleet_cases(root)
        b3_cases(root)
        migration_case(root)
        asyncio.run(stream_case())
        asyncio.run(events_case(root))
        asyncio.run(rotation_case(root))
    print("fleet-check: OK")


if __name__ == "__main__":
    main()
