import datetime
import io
import importlib.util
import json
import logging
import os
import stat
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# Раздел «Удалённый доступ» (A3, A6): адреса сервера, корневой сертификат, список ICE, SSH-туннель, маршруты к агенту
temporary = tempfile.TemporaryDirectory(prefix="remote-settings-check-", ignore_cleanup_errors=True)
TMP = Path(temporary.name)
os.environ.update({
    "DEBUG": "false", "AUTH_SECRET_FILE": str(TMP / "auth-secret"),
    "REMOTE_SETTINGS_FILE": str(TMP / "remote.json"), "REMOTE_ICE_FILE": str(TMP / "remote-ice.json"),
    "REMOTE_CA_FILE": str(TMP / "remote-ca.pem"), "REMOTE_AGENT_URL": "http://127.0.0.1:9",
    "SSH_TUNNEL_FILE": str(TMP / "ssh-tunnel.json"), "SSH_TUNNEL_SECRET_FILE": str(TMP / "ssh-tunnel-secret"),
    "SSH_TUNNEL_STATE_FILE": str(TMP / "ssh-tunnel-state.json"),
})

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.config import settings
from app.routers import remote
from app.services import remote_settings, ssh_tunnel
from app.services.auth import create_access_token

logging.disable(logging.CRITICAL)

SETTINGS = TMP / "remote.json"
CA = TMP / "remote-ca.pem"
SSH_STATE = TMP / "ssh-tunnel-state.json"
TURN = {"source": "manual", "urls": "turn:monitor.example:3478?transport=udp", "username": "u", "credential": "c", "path": "relay", "enabled": True}
OLD_TURN = {"urls": TURN["urls"], "username": "u", "credential": "c", "path": "relay"}
DEFAULTS = [{"source": "default", "urls": row["urls"], "path": "direct", "enabled": True} for row in remote_settings.DEFAULT_ICE]


def certificate(ca: bool) -> str:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "RJD monitor CA" if ca else "leaf")])
    now = datetime.datetime.now(datetime.timezone.utc)
    builder = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
               .serial_number(1).not_valid_before(now).not_valid_after(now + datetime.timedelta(days=365)))
    if ca:
        builder = builder.add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
    return builder.sign(key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM).decode()


def manual(address: str, enabled: bool = True) -> dict:
    return {"address": address, "source": "manual", "enabled": enabled}


# Ручные строки ICE перед строками по умолчанию, как их показывает раздел
def manual_ice(url: str) -> list[dict]:
    return [{**TURN, "urls": url}, *DEFAULTS]


def values(**changes) -> dict:
    base = {"enabled": False, "servers": [], "install_allowed": False, "relay_port": 3478, "ice": DEFAULTS,
            "frames": {"enabled": True, "size": "original", "boxes": False}}
    return {**base, **changes}


def body(**changes) -> dict:
    return {"ssh_enabled": False, **values(**changes)}


def files() -> tuple:
    return tuple(path.read_bytes() if path.exists() else None for path in (SETTINGS, CA))


def rejected(change: dict, ca_pem=None, ca_remove: bool = False) -> None:
    before = files()
    try:
        remote_settings.save_settings(values(**change), ca_pem, ca_remove)
    except ValueError:
        assert files() == before, change
        return
    raise AssertionError(f"accepted: {change}")


def mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode) if os.name == "posix" else 0o600


class FakeAgent(BaseHTTPRequestHandler):
    calls: list[str] = []

    def _answer(self) -> None:
        FakeAgent.calls.append(f"{self.command} {self.path}")
        body = json.dumps({"state": "noconn", "error": "unreachable", "server": "monitor.example:443", "ca": False,
                           "attempts": {"monitor.example": {"at": 1, "result": "unreachable", "since": 1}},
                           "key": {"fingerprint": "SHA256:" + "ab" * 32, "created_at": 1}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = _answer

    def log_message(self, *args) -> None:
        pass


def main() -> None:
    # Без файла — всё выключено, адресов нет, ICE только по умолчанию, установка с сервера запрещена
    assert remote_settings.load_settings() == values() and remote_settings.ca_info() is None
    assert remote_settings.ice_servers() is None

    # Перенос файла A3: адрес server и блок ice {mode, manual} дают тот же действующий список; неизвестные поля остаются
    SETTINGS.write_text(json.dumps({"future": 1, "enabled": True, "server": "monitor.example:443", "install_allowed": True,
                                    "relay_port": 3479, "ice": {"mode": "manual", "manual": [OLD_TURN, {"urls": ["stun:monitor.example"]}]}}),
                        encoding="utf-8")
    loaded = remote_settings.load_settings()
    stun = {"source": "manual", "urls": "stun:monitor.example", "path": "direct", "enabled": True}
    assert loaded["servers"] == [manual("monitor.example:443")] and loaded["enabled"] and loaded["relay_port"] == 3479
    assert loaded["ice"] == [TURN, stun, *[{**row, "enabled": False} for row in DEFAULTS]], loaded["ice"]
    expected = [{"urls": TURN["urls"], "username": "u", "credential": "c"}, {"urls": "stun:monitor.example"}]
    assert remote_settings.ice_servers() == expected
    remote_settings.save_settings(loaded, None)
    saved = json.loads(SETTINGS.read_text(encoding="utf-8"))
    assert "server" not in saved and saved["future"] == 1 and saved["servers"] == [manual("monitor.example:443")]
    assert remote_settings.load_settings() == loaded and remote_settings.ice_servers() == expected
    assert mode(SETTINGS) == 0o600
    # Старый режим default: ручные строки выключены, части webrtc нет; server без списка от сервера — тоже
    SETTINGS.write_text(json.dumps({"ice": {"mode": "default", "manual": [OLD_TURN]}}), encoding="utf-8")
    assert remote_settings.ice_servers() is None and remote_settings.load_settings()["ice"][0]["enabled"] is False
    SETTINGS.write_text(json.dumps({"ice": {"mode": "server", "manual": [OLD_TURN]}}), encoding="utf-8")
    assert remote_settings.ice_servers() is None
    SETTINGS.unlink()

    # Отказы не трогают файлы
    ca_pem = certificate(ca=True)
    for change in ({"servers": [manual("a b")]}, {"servers": [manual("host:0")]}, {"enabled": True},
                   {"enabled": True, "servers": [manual("monitor.example", enabled=False)]},
                   {"servers": [manual("m.example"), manual("M.example")]},
                   {"servers": [{"address": "x.example", "source": "server", "enabled": True}]},
                   {"servers": [{"address": "x.example", "source": "manual", "enabled": "yes"}]},
                   {"relay_port": 0}, {"ice": [{**row, "enabled": False} for row in DEFAULTS]},
                   {"ice": [{**TURN, "path": "sideways"}, *DEFAULTS]},
                   {"ice": [{**TURN, "username": ""}, *DEFAULTS]}, {"ice": [{"source": "sideways", "urls": "stun:x", "enabled": True}]}):
        rejected(change)
    rejected({}, "not a certificate")
    rejected({}, certificate(ca=False))
    rejected({}, ca_pem, ca_remove=True)
    rejected({"servers": [manual("[1:2]")]})
    rejected({"servers": [manual("[fe80::1%eth0]:443")]})

    # ICE-адреса в грамматике media-center (ice-servers.cpp): отвергнутое ядром не сохраняется
    for url in ("stun:host:70000", "stun:host:0", "turn:host:", "turn:host:3478?transport=sctp", "stun:host:3478?transport=udp",
                "turn:host:3478?foo=1", "turn:ho_st:3478", "turn:[1:2]:3478", "turn:[2001:db8::1]x", "turn:user@host:3478",
                "ftp:host", "turn:", "turn:host:12345678"):
        rejected({"ice": manual_ice(url)})
    for url in ("turn:[2001:db8::1]:3478?transport=tcp", "turns:host.example", "stun://host-1.example:3478", "turn:10.0.0.1"):
        remote_settings.save_settings(values(ice=manual_ice(url)), None)
        assert remote_settings.ice_servers()[0]["urls"] == url, url
    # С ручной строкой уходит весь список: ручные, затем включённые строки по умолчанию; первый STUN — STUN media-center
    assert remote_settings.ice_servers()[1:] == remote_settings.DEFAULT_ICE

    # Строка по умолчанию выключена — часть webrtc из остальных; все по умолчанию включены — части нет
    remote_settings.save_settings(values(ice=[{**DEFAULTS[0], "enabled": False}, *DEFAULTS[1:]]), None)
    assert remote_settings.ice_servers() == remote_settings.DEFAULT_ICE[1:]
    remote_settings.save_settings(values(), None)
    assert remote_settings.ice_servers() is None

    # Включение без сертификата: проверка по публичным УЦ; порядок адресов — приоритет
    servers = [manual("b.example:8443"), manual("a.example")]
    remote_settings.save_settings(values(enabled=True, servers=servers), None)
    assert remote_settings.load_settings()["servers"] == servers and not CA.exists()

    # Строки сервера и по умолчанию раздел переставляет и выключает, но не правит и не удаляет
    data = json.loads(SETTINGS.read_text(encoding="utf-8"))
    data["servers"] = [{"address": "fleet.example", "source": "server", "enabled": True}, *data["servers"],
                       {"address": "image.example", "source": "default", "enabled": True}]
    SETTINGS.write_text(json.dumps(data), encoding="utf-8")
    current = remote_settings.load_settings()["servers"]
    reordered = [{**current[3], "enabled": False}, current[1], current[0], current[2]]
    remote_settings.save_settings(values(enabled=True, servers=reordered), None)
    assert remote_settings.load_settings()["servers"] == reordered
    rejected({"enabled": True, "servers": reordered[1:]})
    rejected({"enabled": True, "servers": [{**reordered[0], "address": "other.example"}, *reordered[1:]]})

    # Корневой сертификат: загрузка, прежний без нового, «Убрать»
    remote_settings.save_settings(values(enabled=True, servers=reordered), ca_pem)
    info = remote_settings.ca_info()
    fingerprint = x509.load_pem_x509_certificate(ca_pem.encode()).fingerprint(hashes.SHA256()).hex().upper()
    assert info["fingerprint"].replace(":", "") == fingerprint and info["subject"] == "CN=RJD monitor CA"
    remote_settings.save_settings(values(enabled=True, servers=reordered), None)
    assert CA.exists()
    remote_settings.save_settings(values(enabled=True, servers=reordered), None, ca_remove=True)
    assert not CA.exists() and remote_settings.ca_info() is None

    # SSH-туннель: ключ при первом включении (43 знака base64url, 0600), выключение ключ не трогает
    assert ssh_tunnel.load() == {"enabled": False, "key": None}
    ssh_tunnel.save(False)
    assert ssh_tunnel.load()["key"] is None
    ssh_tunnel.save(True)
    first = ssh_tunnel.load()["key"]
    assert first and len(first) == 43 and mode(TMP / "ssh-tunnel-secret") == 0o600
    ssh_tunnel.save(False)
    assert ssh_tunnel.load() == {"enabled": False, "key": first}
    assert ssh_tunnel.regenerate() != first

    # Маршруты: администратор, без агента — agent_down, новый ключ машины — 503; состояние туннеля из файла сторожа
    app = FastAPI()
    app.include_router(remote.router, prefix="/api")
    client = TestClient(app)
    admin = {"Authorization": "Bearer " + create_access_token({"sub": "admin", "role": "admin"})}
    viewer = {"Authorization": "Bearer " + create_access_token({"sub": "user", "role": "viewer"})}
    assert client.get("/api/remote/settings").status_code == 401
    assert client.get("/api/remote/settings", headers=viewer).status_code == 403
    assert client.post("/api/remote/ssh/key/regenerate", headers=viewer).status_code == 403
    view = client.get("/api/remote/settings", headers=admin).json()
    assert view["enabled"] is True and view["ca"] is None and view["servers"] == reordered and view["ssh"]["enabled"] is False
    assert all("credential" not in row for row in view["ice"] if row["source"] != "manual")
    status = client.get("/api/remote/status", headers=admin).json()
    assert status["state"] == "agent_down" and status["enabled"] is True and status["ssh"] == {"state": "down"}
    SSH_STATE.write_text(json.dumps({"at": int(time.time() * 1000), "state": "on", "listen": "0.0.0.0:1668", "connections": []}))
    assert client.get("/api/remote/status", headers=admin).json()["ssh"]["state"] == "on"
    SSH_STATE.write_text(json.dumps({"at": int(time.time() * 1000) - 60000, "state": "on"}))
    assert client.get("/api/remote/status", headers=admin).json()["ssh"] == {"state": "down"}
    assert client.post("/api/remote/key/regenerate", headers=admin).status_code == 503
    bad = client.put("/api/remote/settings", headers=admin, json=body(servers=[manual("a b")]))
    assert bad.status_code == 400 and "host" in bad.json()["detail"]
    key = client.post("/api/remote/ssh/key/regenerate", headers=admin).json()["key"]
    assert key and key == ssh_tunnel.load()["key"]

    # С агентом: состояние из агента, сохранение будит агента и включает туннель
    agent = ThreadingHTTPServer(("127.0.0.1", 0), FakeAgent)
    threading.Thread(target=agent.serve_forever, daemon=True).start()
    settings.REMOTE_AGENT_URL = f"http://127.0.0.1:{agent.server_port}"
    status = client.get("/api/remote/status", headers=admin).json()
    assert status["state"] == "noconn" and status["key"]["fingerprint"].startswith("SHA256:") and status["enabled"] is True
    assert status["attempts"]["monitor.example"]["result"] == "unreachable" and status["ssh"] == {"state": "down"}
    servers = [reordered[0], reordered[2], manual("monitor.example:8443")]
    saved = client.put("/api/remote/settings", headers=admin, json=body(servers=servers, ssh_enabled=True))
    assert saved.status_code == 200, saved.text
    assert saved.json()["servers"] == servers and saved.json()["enabled"] is False
    assert saved.json()["ssh"] == {"enabled": True, "key": key}
    assert client.post("/api/remote/key/regenerate", headers=admin).status_code == 200
    assert FakeAgent.calls == ["GET /status", "POST /check", "POST /key/regenerate"], FakeAgent.calls
    agent.shutdown()

    # Ревью A6, раунд 1
    SETTINGS.unlink(missing_ok=True)
    CA.unlink(missing_ok=True)
    # A6R1-01: битый сертификат — не «нет сертификата»: раздел видит его и может убрать
    CA.write_text("garbage")
    assert remote_settings.ca_info()["broken"] is True
    remote_settings.save_settings(values(), None, ca_remove=True)
    assert not CA.exists() and remote_settings.ca_info() is None
    # A6R1-02: remote.json не записался — сертификат возвращается к прежнему
    CA.write_text(ca_pem)
    real_write = remote_settings.write_file

    def failing_write(path, data, mode):
        if path == settings.REMOTE_SETTINGS_FILE:
            raise OSError("disk full")
        real_write(path, data, mode)

    remote_settings.write_file = failing_write
    before = SETTINGS.read_bytes()
    for new_pem, remove in ((None, True), (certificate(ca=True), False)):
        try:
            remote_settings.save_settings(values(enabled=True, servers=[manual("a.example")]), new_pem, remove)
            raise AssertionError("save must fail")
        except OSError:
            pass
        assert CA.read_text() == ca_pem and SETTINGS.read_bytes() == before
    remote_settings.write_file = real_write
    # A6R1-04: порт из цифр вне ASCII отвергается, а записанный в файл не ломает чтение настроек и пакета
    assert remote_settings.split_server("host:²") is None and remote_settings.split_server("host:" + "1" * 6) is None
    rejected({"servers": [manual("host:²")]})
    SETTINGS.write_text(json.dumps({"servers": [manual("host:²"), manual("ok.example")]}), encoding="utf-8")
    assert remote_settings.load_settings()["servers"] == [manual("ok.example")] and remote_settings.ice_servers() is None
    # A6R1-05: битая ручная строка в журнале — номер и источник, без пароля
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    logging.disable(logging.NOTSET)
    remote_settings.logger.addHandler(handler)
    SETTINGS.write_text(json.dumps({"ice": [{**TURN, "credential": "SECRET-MARKER", "path": "sideways"}]}), encoding="utf-8")
    remote_settings.load_settings()
    remote_settings.logger.removeHandler(handler)
    logging.disable(logging.CRITICAL)
    assert "invalid ICE row #0" in stream.getvalue() and "SECRET-MARKER" not in stream.getvalue(), stream.getvalue()
    # A6R1-06: у ручной строки STUN логин и пароль не сохраняются и не раздаются
    SETTINGS.unlink()
    remote_settings.save_settings(values(ice=[{**TURN, "urls": "stun:own.example:3478", "credential": "SECRET-MARKER"}, *DEFAULTS]), None)
    assert remote_settings.ice_servers()[0] == {"urls": "stun:own.example:3478"}
    assert "SECRET-MARKER" not in SETTINGS.read_text(encoding="utf-8")

    # Ревью A6, раунд 2
    # A6R2-03: «Убрать» вместе с выключением — между записями агент не видит прежние настройки без своего УЦ
    SETTINGS.write_text(json.dumps({"enabled": True, "servers": [manual("a.example")]}), encoding="utf-8")
    CA.write_text(ca_pem)
    seen = {}

    def watching_write(path, data, mode):
        if path == settings.REMOTE_SETTINGS_FILE:
            seen["ca"] = CA.exists()
        real_write(path, data, mode)

    remote_settings.write_file = watching_write
    remote_settings.save_settings(values(servers=[manual("a.example")]), None, ca_remove=True)
    remote_settings.write_file = real_write
    assert seen["ca"] and not CA.exists(), seen
    # A6R2-15: monitor.example и monitor.example:443 — один адрес
    rejected({"servers": [manual("monitor.example"), manual("MONITOR.example:443")]})
    # A6R2-14: путь строки сервера сохраняется для раздела, но не уходит платам
    ICE_FILE = TMP / "remote-ice.json"
    ICE_FILE.write_text(json.dumps({"ice_servers": [{"urls": "turn:relay.example:3478?transport=tcp", "username": "u", "credential": "c",
                                                     "path": "relay"}]}), encoding="utf-8")
    assert remote_settings.load_settings()["ice"][0]["path"] == "relay"
    assert "path" not in remote_settings.ice_servers()[0]
    # A6R2-07: общие учётные данные записи сервера [STUN, TURN] — только у TURN
    ICE_FILE.write_text(json.dumps({"ice_servers": [{"urls": ["stun:fleet.example:3478", "turn:fleet.example:3478"], "username": "u",
                                                     "credential": "SECRET-MARKER"}]}), encoding="utf-8")
    SETTINGS.write_text(json.dumps({"servers": [], "ice": [{"source": "server", "urls": "turn:fleet.example:3478", "enabled": False}]}),
                        encoding="utf-8")
    assert "SECRET-MARKER" not in json.dumps(remote_settings.ice_servers())
    # A6R2-06: файл A3 без блока ice — прежний режим default: список сервера остаётся выключенным
    SETTINGS.write_text(json.dumps({"enabled": False, "server": "monitor.example:443"}), encoding="utf-8")
    assert remote_settings.ice_servers() is None
    ICE_FILE.unlink()
    # B2: адреса от сервера по туннелю — строки сервера на прежних местах, новые после последней строки сервера,
    # пропавшие удаляются, выключенная остаётся выключенной; без строк сервера новые встают в начало
    def server_rows(*rows):
        data = json.loads(SETTINGS.read_text(encoding="utf-8"))
        data["servers"] = [{"address": a, "source": s, "enabled": e} for a, s, e in rows]
        SETTINGS.write_text(json.dumps(data), encoding="utf-8")

    def addresses():
        return [(r["address"], r["source"], r["enabled"]) for r in remote_settings.load_settings()["servers"]]

    server_rows(("m.example", "manual", True), ("s1.example", "server", False), ("d.example", "default", True), ("s2.example", "server", True))
    remote_settings.set_server_rows(["s2.example", "s1.example", "s3.example", "bad address!", "s3.example"])
    assert addresses() == [("m.example", "manual", True), ("s1.example", "server", False), ("d.example", "default", True),
                           ("s2.example", "server", True), ("s3.example", "server", True)], addresses()
    remote_settings.set_server_rows(["s3.example"])
    assert addresses() == [("m.example", "manual", True), ("d.example", "default", True), ("s3.example", "server", True)], addresses()
    server_rows(("m.example", "manual", True), ("d.example", "default", True))
    remote_settings.set_server_rows(["n1.example:10443", "n2.example"])
    assert addresses()[:2] == [("n1.example:10443", "server", True), ("n2.example", "server", True)], addresses()
    # Адрес сервера, уже записанный вручную (тот же хост и порт), не дублируется — раздел потом сохраняется без ошибки
    server_rows(("M.example:443", "manual", True))
    remote_settings.set_server_rows(["m.example", "n1.example:10443", "n2.example"])
    assert addresses() == [("n1.example:10443", "server", True), ("n2.example", "server", True), ("M.example:443", "manual", True)], addresses()
    remote_settings.save_settings(values(enabled=True, servers=remote_settings.load_settings()["servers"]), None)
    before = SETTINGS.stat().st_mtime_ns
    remote_settings.set_server_rows(["n1.example:10443", "n2.example"])
    assert SETTINGS.stat().st_mtime_ns == before, "same list must not rewrite the file"
    # B2R1-25: другое написание того же адреса (регистр, явный порт 443) — та же строка: выключенная остаётся выключенной на месте
    server_rows(("m.example", "manual", True), ("monitor.example", "server", False), ("d.example", "default", True))
    remote_settings.set_server_rows(["MONITOR.example:443", "D.example"])
    assert addresses() == [("m.example", "manual", True), ("monitor.example", "server", False), ("d.example", "default", True)], addresses()
    # B2R1-24: вместе с ручными и заводскими строками — не больше, чем принимает раздел; ручные и заводские не теряются,
    # и раздел после такого слияния сохраняется с одним изменённым переключателем
    server_rows(("m.example", "manual", True), ("d.example", "default", True))
    remote_settings.set_server_rows([f"s{n}.example" for n in range(25)])
    rows = remote_settings.load_settings()["servers"]
    assert len(rows) == remote_settings.SERVER_ROWS_MAX and ("m.example", "manual", True) in addresses() and ("d.example", "default", True) in addresses(), addresses()
    assert [r["address"] for r in rows if r["source"] == "server"] == [f"s{n}.example" for n in range(18)], addresses()
    saved = client.put("/api/remote/settings", json=body(enabled=True, servers=rows, install_allowed=True), headers=admin)
    assert saved.status_code == 200, saved.text
    # B2R2-19: тот же IPv6 в другой записи — та же строка, выключенная остаётся выключенной на месте
    server_rows(("m.example", "manual", True), ("[2001:db8::1]", "server", False))
    remote_settings.set_server_rows(["[2001:0db8:0:0::1]:443"])
    assert addresses() == [("m.example", "manual", True), ("[2001:db8::1]", "server", False)], addresses()
    # B2R2-20: непустое объявление без единого годного адреса — отказ, рабочий список не трогается
    bad = client.put("/api/remote/server-rows", json={"addresses": ["bad address!"]}, headers=admin)
    assert bad.status_code == 400 and addresses() == [("m.example", "manual", True), ("[2001:db8::1]", "server", False)], (bad.text, addresses())
    assert client.put("/api/remote/server-rows", json={"addresses": []}, headers=admin).status_code == 200
    assert addresses() == [("m.example", "manual", True)], addresses()
    # Токен, который выпускает агент удалённого доступа на секрете машины, мастер принимает как администратора
    spec = importlib.util.spec_from_file_location("agent_report", Path(__file__).resolve().parents[3] / "remote-agent" / "app" / "report.py")
    agent_report = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(agent_report)
    from app.services.auth import load_secret, user_from_token
    load_secret()
    agent_token = agent_report.backend_token(Path(os.environ["AUTH_SECRET_FILE"]))
    assert (user_from_token(agent_token) or {}).get("role") == "admin", "agent token is not accepted by the master"
    assert client.put("/api/remote/server-rows", json={"addresses": ["x.example"]}, headers={"Authorization": "Bearer " + agent_token}).status_code == 200
    assert client.put("/api/remote/server-rows", json={"addresses": ["x.example"]}, headers=viewer).status_code == 403
    put = client.put("/api/remote/server-rows", json={"addresses": ["x.example"]}, headers=admin)
    assert put.status_code == 200 and [r["address"] for r in put.json()["servers"] if r["source"] == "server"] == ["x.example"], put.text

    # Картинки журнала на сервер: сохраняются как заданы; раздел прежней версии без блока оставляет записанный;
    # значения не по контракту — отказ, файл не меняется
    current = remote_settings.load_settings()
    frames = {"enabled": False, "size": "720", "boxes": True}
    remote_settings.save_settings({**current, "frames": frames}, None)
    assert remote_settings.load_settings()["frames"] == frames
    remote_settings.save_settings({key: value for key, value in current.items() if key != "frames"}, None)
    assert remote_settings.load_settings()["frames"] == frames
    for bad in ({**frames, "size": "4k"}, {**frames, "enabled": "yes"}, {"enabled": True, "size": "720"}):
        before = files()
        try:
            remote_settings.save_settings({**current, "frames": bad}, None)
            raise AssertionError(f"accepted frames {bad}")
        except ValueError:
            assert files() == before
    assert client.put("/api/remote/settings", json={**body(servers=current["servers"], ice=current["ice"]), "frames": {**frames, "size": "4k"}},
                      headers=admin).status_code == 422
    put = client.put("/api/remote/settings", json={**body(servers=current["servers"], ice=current["ice"]),
                                                   "frames": {"enabled": True, "size": "480", "boxes": False}}, headers=admin)
    assert put.status_code == 200 and put.json()["frames"] == {"enabled": True, "size": "480", "boxes": False}, put.text

    print("remote-settings-check: OK")


main()
