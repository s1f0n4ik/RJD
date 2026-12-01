import asyncio
import base64
import datetime
import hashlib
import ipaddress
import json
import logging
import os
import socket
import ssl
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

from app import report, session as session_module, tunnel
from app.keys import MachineKey
from app.link import Link

# Сессия агента (B2, ревью B2R1): рукопожатие по порядку, проверка версии и nonce, сбой до welcome ведёт к следующему адресу;
# сбор сведений: последние удачные ответы, кеш камер, тома пула, отказы компонентов, координаты обнаружений, имя хоста
logging.disable(logging.CRITICAL)
TMP = Path(tempfile.mkdtemp(prefix="session-check-"))


def make_ca():
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "check CA")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=30))
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True).sign(key, hashes.SHA256()))
    return key, cert


def make_server(ca, folder: Path) -> ssl.SSLContext:
    ca_key, ca_cert = ca
    key = ec.generate_private_key(ec.SECP256R1())
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")]))
            .issuer_name(ca_cert.subject).public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=30))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
            .sign(ca_key, hashes.SHA256()))
    folder.mkdir()
    (folder / "cert.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (folder / "key.pem").write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(folder / "cert.pem", folder / "key.pem")
    context.rjd_fp = hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest()
    return context


def ctl(message: dict) -> bytes:
    return tunnel.pack(0, tunnel.CTL, json.dumps(message).encode())


class Server:
    # Подставной сервер протокола: mode задаёт, что он делает после подключения
    def __init__(self, mode: str):
        self.mode = mode
        self.opened = 0
        self.received: list[dict] = []
        self.port = 0
        self.fp = ""

    async def handler(self, ws, path=None):
        self.opened += 1
        try:
            if self.mode == "mute":
                await asyncio.sleep(30)
                return
            nonce = os.urandom(16 if self.mode == "short-nonce" else 32)
            version = 2 if self.mode == "version" else True if self.mode == "v-true" else 1
            await ws.send(ctl({"t": "hello", "v": version, "nonce": base64.b64encode(nonce).decode(), "server_fp": self.fp}))
            if self.mode == "welcome-early":
                await ws.send(ctl({"t": "welcome", "state": "wait"}))
            while True:
                message = json.loads(tunnel.unpack(await ws.recv())[3])
                self.received.append(message)
                if message.get("t") != "auth":
                    continue
                if self.mode == "early":
                    await ws.send(ctl({"t": "servers", "addresses": ["early.example"]}))
                    await ws.send(ctl({"t": "welcome", "state": "wait"}))
                elif self.mode == "reject":
                    await ws.send(ctl({"t": "reject", "reason": "auth"}))
                    await ws.send(ctl({"t": "servers", "addresses": ["after-reject.example"]}))
                elif self.mode == "reason-dict":
                    await ws.send(ctl({"t": "reject", "reason": {"x": 1}}))
                elif self.mode == "state-odd":
                    await ws.send(ctl({"t": "welcome", "state": "maybe"}))
                elif self.mode == "open-early":
                    # Поток до welcome: агент его не принимает
                    await ws.send(tunnel.pack(1, tunnel.OPEN, json.dumps({"kind": "tcp"}).encode()))
                    await ws.send(ctl({"t": "welcome", "state": "wait"}))
                elif self.mode == "terminal":
                    await ws.send(ctl({"t": "welcome", "state": "wait"}))
                    await ws.send(ctl({"t": "state", "state": "disabled"}))
                    await ws.send(ctl({"t": "servers", "addresses": ["after-end.example"]}))
                elif self.mode == "quick":
                    # welcome и сразу смена состояния: последним должно остаться «на связи»
                    await ws.send(ctl({"t": "welcome", "state": "wait"}))
                    await ws.send(ctl({"t": "state", "state": "on", "card": {"name": "РСМ-2000 №0187", "url": 5, "host": ["x"]}}))
                    await ws.send(ctl({"t": "servers", "addresses": ["quick.example:443"]}))
                else:
                    await ws.send(ctl({"t": "welcome", "state": "wait"}))
        except websockets.ConnectionClosed:
            pass

    async def start(self, context: ssl.SSLContext):
        self.fp = context.rjd_fp
        server = await websockets.serve(self.handler, "127.0.0.1", 0, ssl=context)
        self.port = server.sockets[0].getsockname()[1]
        return server


async def until(condition, timeout: float = 10.0, what: str = "") -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while not condition():
        assert asyncio.get_running_loop().time() < deadline, f"timeout: {what}"
        await asyncio.sleep(0.05)


PUTS: list = []
# Настоящий опрос: проверки рукопожатия подменяют его у класса
REAL_GATHER = report.Sources.gather
PUT_ANSWERS: list = []


async def fake_call(self, method, url, body=None, admin=False):
    PUTS.append((method, url, body))
    return PUT_ANSWERS.pop(0) if PUT_ANSWERS else {}


def commands() -> list:
    # Вызовы мастера по сообщениям сервера: без отвязки карточки, которую агент делает сам при welcome «ждёт» (C1)
    return [call for call in PUTS if call[1] != f"{report.FASTAPI}/api/remote/machine-card" or call[0] != "DELETE"]


async def fake_gather(self, full=True, tz_offset_min=None):
    return {}


def agent(name: str, servers: list) -> tuple[Link, Path]:
    data = TMP / name
    data.mkdir()
    (data / "remote-ca.pem").write_bytes(CA[1].public_bytes(serialization.Encoding.PEM))
    (data / "remote.json").write_text(json.dumps({"enabled": True, "servers": [
        {"address": f"localhost:{s.port}", "source": "manual", "enabled": True} for s in servers]}), encoding="utf-8")
    key = MachineKey(data / "remote-key.pem")
    key.load_or_create()
    return Link(data, key), data


CA = make_ca()


async def handshake_cases() -> None:
    session_module.HANDSHAKE_S = 1
    report.Sources.call = fake_call
    report.Sources.gather = fake_gather
    modes = ["mute", "good", "short-nonce", "version", "early", "reject", "quick", "v-true", "welcome-early", "reason-dict", "state-odd",
             "open-early", "terminal"]
    servers = {mode: Server(mode) for mode in modes}
    listeners = [await servers[mode].start(make_server(CA, TMP / f"srv-{mode}")) for mode in modes]
    mute, good = servers["mute"], servers["good"]
    # B2R1-16: первый адрес принял WebSocket, но рукопожатие не идёт — второй адрес в том же круге
    link, _ = agent("fallback", [mute, good])
    runner = asyncio.create_task(link.run())
    await until(lambda: link.status["state"] == "wait", what="second address after a mute first")
    mute_attempt = link.attempts[f"localhost:{mute.port}"]
    assert mute_attempt["result"] == "handshake" and link.status["server"] == f"localhost:{good.port}", link.attempts
    assert link.attempts[f"localhost:{good.port}"]["result"] == "ok" and link.status["last_ok_at"] >= mute_attempt["at"]
    runner.cancel()
    # B2R1-11: короткий nonce и чужая версия — подписи нет; на чужую версию — отказ с причиной
    for mode, code in (("short-nonce", "handshake"), ("version", "version")):
        link, _ = agent(f"bad-{mode}", [servers[mode]])
        runner = asyncio.create_task(link.run())
        await until(lambda: link.attempts.get(f"localhost:{servers[mode].port}", {}).get("result") == code, what=mode)
        runner.cancel()
        sent = [m.get("t") for m in servers[mode].received]
        assert "auth" not in sent, (mode, servers[mode].received)
    assert {"t": "reject", "reason": "version"} in servers["version"].received
    # B2R1-10: до принятого welcome сообщения сервера не выполняются; при отказе — тоже
    PUTS.clear()
    for mode in ("early", "reject"):
        link, _ = agent(f"order-{mode}", [servers[mode]])
        runner = asyncio.create_task(link.run())
        await until(lambda: servers[mode].opened >= 1 and link.status["state"] in ("noconn", "rejected"), what=mode)
        await asyncio.sleep(0.3)
        runner.cancel()
    assert not PUTS, PUTS
    # Быстрая смена состояния после welcome: остаётся «на связи»; карточка с полями не тех типов — без них
    link, _ = agent("order-quick", [servers["quick"]])
    runner = asyncio.create_task(link.run())
    await until(lambda: link.status["state"] == "on", what="state on after welcome")
    await asyncio.sleep(0.5)
    assert link.status["state"] == "on" and link.status["card"] == {"name": "РСМ-2000 №0187", "host": "", "org": "", "url": None}, link.status
    await until(lambda: commands(), what="server rows after the handshake")
    assert commands() == [("PUT", f"{report.FASTAPI}/api/remote/server-rows", {"addresses": ["quick.example:443"]})], PUTS
    # C1: welcome «ждёт» — ключ не привязан к карточке сервера, мастер снимает её привязку
    assert ("DELETE", f"{report.FASTAPI}/api/remote/machine-card", None) in PUTS, PUTS
    runner.cancel()
    # B2R2-11: версия true, причина отказа не строкой, непонятное состояние welcome — без падения агента, к следующему адресу
    for mode, code in (("v-true", "version"), ("welcome-early", "handshake"), ("reason-dict", "auth"), ("state-odd", "handshake")):
        link, _ = agent(f"odd-{mode}", [servers[mode], good])
        runner = asyncio.create_task(link.run())
        await until(lambda: link.attempts.get(f"localhost:{servers[mode].port}", {}).get("result") in (code, "ok"), what=mode)
        if code in ("version", "handshake"):
            await until(lambda: link.status["state"] == "wait" and link.status["server"] == f"localhost:{good.port}", what=f"{mode}: next address")
        assert not runner.done(), f"{mode} stopped the agent"
        runner.cancel()
    assert "auth" not in [m.get("t") for m in servers["v-true"].received] and "auth" not in [m.get("t") for m in servers["welcome-early"].received]
    # B2R2-10: поток до welcome не принимается; после «отключена» накопленные сообщения не выполняются
    streams = []

    async def on_stream(session, stream):
        streams.append(stream)
    PUTS.clear()
    for mode in ("open-early", "terminal"):
        link, _ = agent(f"phase-{mode}", [servers[mode]])
        link.on_stream = on_stream
        runner = asyncio.create_task(link.run())
        await until(lambda: servers[mode].opened >= 1 and link.status["state"] in ("wait", "disabled"), what=mode)
        await asyncio.sleep(0.3)
        runner.cancel()
    assert not streams and not commands(), (streams, PUTS)
    for listener in listeners:
        listener.close()


class Dummy:
    def __init__(self, data: Path):
        self.data = data
        self.updates = []
        self.known = {}
        self.known_at = {}

    def update_session(self, **fields):
        self.updates.append(fields)


class FakeMux:
    def __init__(self):
        self.sent = []

    def send_ctl(self, message, key=None):
        if len(json.dumps(message)) > tunnel.CTL_MAX:
            raise ValueError("too large")
        self.sent.append(message)


def answers(card=None) -> dict:
    devices = {"devices": [
        {"id": "minion", "name": "Ведомая", "status": "online", "telemetry": {"hostname": "minion-board"}},
        {"id": "master", "name": "Главное устройство", "status": "online", "telemetry": {"hostname": "master-board"}},
    ]}
    return {
        "devices": devices,
        "cameras": {"data": {"cameras": {
            "c1": {"display_name": "Передняя", "streams": {"s": {"status": 3}}},
            "c2": {"display_name": "С ведомой", "offline": True, "streams": {"s": {"status": 3}}},
            "c3": {"display_name": "Задняя", "streams": {"s": {"status": 1}}}}}},
        "card": {"series": "РСМ-2000", "serial": "0187", "imei": "86"} if card is None else card,
        "profiles": {"active": None, "profiles": []}, "time": {"gps": {}, "source": {}}, "update": {"system": {"version": "v1"}},
        "status": {"devices": []},
        "runtime": {"summary": {"problems": [
            {"device": "master", "kind": "slot", "id": "s|c", "state": "failed", "code": "not_running"},
            {"device": "master", "kind": "camera", "id": "c3", "state": "failed", "code": "rtsp_timeout"},
            {"device": "minion", "kind": "slot", "id": "s|d", "state": "starting", "code": "not_running"}]}},
        "summary": {"total": 3},
        "last": {"detections": [
            {"started_at": 10, "class_name": "Человек", "camera_id": "c1", "gps": {"lat": 57.5, "lon": 34.1}},
            {"started_at": 11, "class_name": "Машина", "camera_id": "c1", "gps": {"lat": 0, "lon": 0}},
            {"started_at": 12, "class_name": "Знак", "camera_id": "c3"}]},
        "pools": {
            "master": {"volumes": [
                {"id": "int", "internal": True, "name": "Внутренний", "enabled": True, "state": "online", "total_bytes": 100, "used_bytes": 40},
                {"id": "usb", "internal": False, "name": "USB", "enabled": True, "state": "online", "writing": True, "total_bytes": 100, "used_bytes": 95},
                {"id": "old", "internal": False, "name": "Снятый", "enabled": True, "state": "offline", "total_bytes": 100, "used_bytes": 99}],
                "summary": {"state": "ok"}},
            "minion": {"volumes": [], "summary": {"state": "stuck"}}},
    }


async def report_cases() -> None:
    data = TMP / "report"
    data.mkdir()
    link = Dummy(data)
    sess = session_module.Session(link, None, None)

    class Sources:
        def __init__(self):
            self.queue = []
            self.calls = []

        async def gather(self, full=True, tz_offset_min=None):
            self.calls.append(full)
            return self.queue.pop(0)

    sess.sources = Sources()
    # B2R1-17: источник не ответил — последнее известное остаётся, недоступность видна отдельно; пустой успешный ответ применяется
    sess.sources.queue = [answers(), {**answers(), "card": None}, {**answers(), "card": {}}]
    found, failed, ages = await sess.collect(True)
    identity, snapshot = report.build(found, {}, failed, ages)
    assert identity["machine"] == {"series": "РСМ-2000", "serial": "0187", "imei": "86"} and not failed
    found, failed, ages = await sess.collect(True)
    identity, snapshot = report.build(found, {}, failed, ages)
    assert failed == {"card"} and identity["machine"]["serial"] == "0187", (failed, identity)
    assert "служба fastapi: API администратора не отвечает" in [s["text"] for s in snapshot["services"]], snapshot["services"]
    found, failed, ages = await sess.collect(True)
    identity, _ = report.build(found, {}, failed, ages)
    assert identity["machine"] == {"series": "", "serial": "", "imei": ""}, identity
    # Камеры: сбой списка — поток неизвестен у всех; кеш отключившейся платы (B2R1-18) — неизвестен у её камер
    assert [c["stream"] for c in snapshot["cameras"]] == [True, None, False], snapshot["cameras"]
    _, unknown = report.build({**answers()}, {}, {"cameras"})
    assert [c["stream"] for c in unknown["cameras"]] == [None, None, None]
    # B2R1-19: тома пула каждой платы, включая цель записи на внешнем диске; снятый том не считается
    assert [(d["volume"], d["used_pct"], d["writing"]) for d in snapshot["disks"]] == [("Внутренний", 40.0, False), ("USB", 95.0, True)], snapshot["disks"]
    # B2R1-20: отказ обязательного компонента профиля и архив, которому некуда писать, — неисправности
    texts = [s["text"] for s in snapshot["services"]]
    assert "нейросеть не запущена: Главное устройство" in texts and "архиву некуда писать: Ведомая" in texts, texts
    assert not any("rtsp" in t or "Ведомая" in t and "нейросеть" in t for t in texts), texts
    # B2R2-15: отказ обязательного потока по профилю — камера без потока, хотя вспомогательный поток идёт
    assert [c["stream"] for c in snapshot["cameras"]][2] is False
    # B2R1-22: координаты обнаружений — настоящие, без вымышленных нулей
    last = snapshot["detections"]["last"]
    # B2R2-17: достоверная точка (0, 0) остаётся; без gps — без координат
    assert (last[0]["lat"], last[0]["lon"]) == (57.5, 34.1) and (last[1]["lat"], last[1]["lon"]) == (0, 0) and "lat" not in last[2], last
    # B2R1-23: имя хоста — самого мастера, не первой платы реестра
    assert identity["host"] == socket.gethostname()[:80], identity["host"]
    # B2R1-21: в ожидании подтверждения — только опрос сведений; переход «на связи» сразу будит полный опрос
    session_module.REPORT_S = 5
    sess.mux = FakeMux()
    sess.state = "wait"
    sess.sources.calls.clear()
    sess.sources.queue = [answers() for _ in range(3)]
    task = asyncio.create_task(sess._report())
    await asyncio.sleep(0.2)
    assert sess.sources.calls == [False], sess.sources.calls
    await sess._handle({"t": "state", "state": "on", "card": {"name": "x"}})
    await asyncio.sleep(0.2)
    assert sess.sources.calls == [False, True], sess.sources.calls
    assert [m["t"] for m in sess.mux.sent] == ["identity", "snapshot"], sess.mux.sent
    task.cancel()
    # B2R1-12: сообщение больше предела не роняет сессию
    assert sess._send({"t": "snapshot", "x": "a" * tunnel.CTL_MAX}) is False
    # B2R1-26: мастер не принял адреса — повтор того же объявления до успеха; пустое объявление тоже передаётся
    session_module.SERVERS_RETRY_S = (0.1,)
    PUTS.clear()
    PUT_ANSWERS[:] = [None, {}, {}]
    sess.sources = report.Sources(data)
    applier = asyncio.create_task(sess._apply_servers())
    await sess._handle({"t": "servers", "addresses": ["a.example", 5]})
    await sess._handle({"t": "servers"})
    await asyncio.sleep(0.05)
    assert not PUTS, "malformed declarations must be skipped"
    await sess._handle({"t": "servers", "addresses": ["a.example", "b.example:443"]})
    await until(lambda: len(PUTS) == 2, timeout=3, what="retry of the server rows")
    assert PUTS[0][2] == PUTS[1][2] == {"addresses": ["a.example", "b.example:443"]}, PUTS
    await sess._handle({"t": "servers", "addresses": []})
    await until(lambda: len(PUTS) == 3, timeout=3, what="empty declaration")
    assert PUTS[2][2] == {"addresses": []}
    applier.cancel()
    # C1: карточка машины от сервера — только принятой машине; испорченная пропускается; мастер не принял — повтор
    # последней карточки, принятая подтверждается номером правки
    PUTS.clear()
    PUT_ANSWERS[:] = [None, {}]
    sess.mux = FakeMux()
    card_task = asyncio.create_task(sess._apply_card())
    card = {"t": "machine_card", "card": {"series": "РСМ-2000", "serial": "0135", "imei": ""}, "rev": 3,
            "resolved": {"at": 1700000000000, "outcome": "accepted"}}
    for broken in ({**card, "rev": True}, {**card, "card": {"serial": 5}}, {**card, "resolved": {"at": 1, "outcome": "maybe"}}):
        await sess._handle(broken)
    await asyncio.sleep(0.05)
    assert not PUTS, "malformed machine cards must be skipped"
    sess.state = "wait"
    await sess._handle(card)
    await asyncio.sleep(0.05)
    assert not PUTS, "a card before the machine is accepted must be skipped"
    sess.state = "on"
    await sess._handle(card)
    await until(lambda: len(PUTS) == 2, timeout=3, what="retry of the machine card")
    body = {"card": card["card"], "rev": 3, "resolved": card["resolved"]}
    assert PUTS == [("PUT", f"{report.FASTAPI}/api/remote/machine-card", body)] * 2, PUTS
    await until(lambda: any(m.get("t") == "card_applied" for m in sess.mux.sent), timeout=3, what="card_applied")
    assert [m for m in sess.mux.sent if m.get("t") == "card_applied"] == [{"t": "card_applied", "rev": 3}], sess.mux.sent
    card_task.cancel()
    # Запрос на смену карточки идёт в сведениях; мастер прежней версии (без remote) — поля нет
    identity, _ = report.build({"card": {"series": "A", "serial": "1", "imei": "", "remote": {"request": {"card": {"serial": "2"}, "at": 5}}}}, {})
    assert identity["card_request"] == {"series": "", "serial": "2", "imei": "", "at": 5}, identity
    identity, _ = report.build({"card": {"series": "A", "serial": "1", "imei": "", "remote": {"request": None}}}, {})
    assert identity["card_request"] is None
    identity, _ = report.build({"card": {"series": "A", "serial": "1", "imei": ""}}, {})
    assert "card_request" not in identity
    # B2R1-27: карточка от сервера нормализуется
    assert session_module.clean_card({"name": 1, "url": "javascript:x"}) == {"name": "", "host": "", "org": "", "url": None}
    assert session_module.clean_card("x") is None


async def round2_cases() -> None:
    data = TMP / "round2"
    data.mkdir()
    link = Dummy(data)

    class Sources:
        def __init__(self, queue):
            self.queue = queue

        async def gather(self, full=True, tz_offset_min=None):
            return self.queue.pop(0)

    # B2R2-12: кеш источников переживает переподключение; карточка, ни разу не прочитанная, — null
    first = session_module.Session(link, None, None)
    first.sources = Sources([answers()])
    await first.collect(True)
    second = session_module.Session(link, None, None)
    second.sources = Sources([{**answers(), "card": None}])
    found, failed, ages = await second.collect(True)
    identity, _ = report.build(found, {}, failed, ages)
    assert identity["machine"]["serial"] == "0187", identity
    fresh = session_module.Session(Dummy(data), None, None)
    fresh.sources = Sources([{**answers(), "card": None}])
    found, failed, ages = await fresh.collect(True)
    assert report.build(found, {}, failed, ages)[0]["machine"] is None
    # B2R2-13: точка из прошлого ответа шлюза стареет; отказ списка последних обнаружений виден
    timed = session_module.Session(Dummy(data), None, None)
    timed.sources = Sources([{**answers(), "time": {"gps": {"lat": 57.0, "lon": 34.0, "valid": True, "age_ms": 1000}, "source": {"gps": "can"}}},
                             {**answers(), "time": None, "last": None}])
    await timed.collect(True)
    timed.link.known_at["time"] -= 600
    found, failed, ages = await timed.collect(True)
    _, snap = report.build(found, {}, failed, ages)
    assert snap["position"]["age_ms"] >= 600_000 + 1000, snap["position"]
    assert "служба detection-service: последние обнаружения не читаются" in [s["text"] for s in snap["services"]]
    # B2R2-14: пул не ответил — заполнение из свежей телеметрии, не из старого пула; «некуда писать» не повторяется
    stale = session_module.Session(Dummy(data), None, None)
    base = answers()
    base["devices"]["devices"][1]["telemetry"]["disks"] = [{"label": "storage", "total_bytes": 100, "free_bytes": 30}]
    stale.sources = Sources([base, {**base, "pools": {"master": None, "minion": None}}])
    await stale.collect(True)
    found, failed, ages = await stale.collect(True)
    _, snap = report.build(found, {}, failed, ages)
    assert [(d["volume"], d["used_pct"]) for d in snap["disks"]] == [("архив", 70.0)], snap["disks"]
    assert not any("некуда писать" in s["text"] for s in snap["services"])
    # Сверх предела дисков остаётся цель записи и самые заполненные тома
    many = {"master": {"volumes": [{"id": f"v{n}", "name": f"Том {n}", "enabled": True, "state": "online", "total_bytes": 100, "used_bytes": 10}
                                   for n in range(40)] + [{"id": "w", "name": "Запись", "enabled": True, "state": "online", "writing": True,
                                                            "total_bytes": 100, "used_bytes": 97}], "summary": {"state": "ok"}}}
    disks = report.disks({**base, "pools": many})
    assert len(disks) == report.LIMITS["disks"] and disks[-1]["volume"] == "Запись", disks[-1]
    # B2R2-16: число камер в сведениях — полное; в снимке — не больше предела, камера без потока не теряется
    lots = {f"c{n:02}": {"display_name": f"Камера {n}", "streams": {"s": {"status": 3}}} for n in range(65)}
    lots["c64"]["streams"]["s"]["status"] = 1
    identity, snap = report.build({**base, "cameras": {"data": {"cameras": lots}}, "runtime": None}, {}, set(), {})
    assert identity["cameras"] == 65 and len(snap["cameras"]) == 64 and snap["cameras"][-1] == {"name": "Камера 64", "stream": False}
    # Камера есть только в runtime (агрегатор её не видит) — тоже «нет потока»
    only = report.cameras({"data": {"cameras": {}}}, failed=["c9"])
    assert only == [{"id": "c9", "name": "c9", "stream": False}], only
    # B2R2-18: «за сутки» — в шкале журнала: настенное время машины по поясу из карточки
    seen = []

    class Recording(report.Sources):
        gather = REAL_GATHER

        async def get(self, url, admin=False):
            seen.append(url)
            return {"tz_offset_min": 180} if url.endswith("machine-card") else None

        async def pools(self, devices):
            return {}
    await Recording(data).gather(True)
    since = int(next(u for u in seen if "t_from=" in u).split("t_from=")[1])
    assert abs(since - (time.time() + 180 * 60 - 86400) * 1000) < 10_000, since
    # B2R2-20: объявление без годных адресов не трогает список; повторы убираются до предела
    sess = session_module.Session(Dummy(data), None, None)
    await sess._handle({"t": "servers", "addresses": ["bad address!", "user@host"]})
    assert sess._servers is None and not sess._servers_new.is_set()
    await sess._handle({"t": "servers", "addresses": ["a.example"] + ["A.EXAMPLE:443"] * 25 + ["[::1]:443", "[0:0::1]", "b.example"]})
    assert sess._servers == ["a.example", "[::1]:443", "b.example"], sess._servers


async def main() -> None:
    await handshake_cases()
    await report_cases()
    await round2_cases()
    print("session-check: OK")


asyncio.run(main())
