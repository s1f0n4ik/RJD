import json
import logging
import os
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# Список ICE от мастера (A2, A6, B5): строки remote.json и сервера (срок, ретранслятор мастера), часть webrtc пакета платы,
# GET /api/remote/ice на двух входах
temporary = tempfile.TemporaryDirectory(prefix="remote-ice-check-", ignore_cleanup_errors=True)
TMP = Path(temporary.name)
os.environ.update({
    "DEBUG": "false", "AUTH_SECRET_FILE": str(TMP / "auth-secret"),
    "CONFIG_DB": str(TMP / "config.db"), "CONFIG_ASSETS_DIR": str(TMP / "assets"),
    "REMOTE_SETTINGS_FILE": str(TMP / "remote.json"), "REMOTE_ICE_FILE": str(TMP / "remote-ice.json"),
    "REMOTE_STATE_FILE": str(TMP / "remote-state.json"), "REMOTE_CA_FILE": str(TMP / "remote-ca.pem"),
})

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routers import remote
from app.services import config_sync, remote_settings
from app.services.auth import SESSION_COOKIE, create_access_token
from app.services.config_store import ConfigStore
from app.services.config_sync import build_packages

logging.disable(logging.ERROR)

SETTINGS = TMP / "remote.json"
SERVER = TMP / "remote-ice.json"
STATE = TMP / "remote-state.json"
DEFAULT = remote_settings.DEFAULT_ICE
STUN = {"urls": ["stun:stun.example:3478"]}
TURN = {"urls": "turn:turn.example:3478?transport=udp", "username": "1700000000:viewer", "credential": "secret"}
FROM_SERVER = [{"urls": "stun:stun.example:3478"}, TURN]
OWN = "stun:own.example:3478"


def write(path: Path, value) -> None:
    path.write_text(value if isinstance(value, str) else json.dumps(value), encoding="utf-8")


def ice(*rows) -> dict:
    return {"ice": list(rows)}


def toggle(source: str, urls: str, enabled: bool) -> dict:
    return {"source": source, "urls": urls, "enabled": enabled}


def manual(urls: str, enabled: bool = True, **extra) -> dict:
    return {"source": "manual", "urls": urls, "path": "direct", "enabled": enabled, **extra}


DEFAULTS_OFF = [toggle("default", row["urls"], False) for row in DEFAULT]


def main() -> None:
    # Строки по умолчанию без изменений — части нет; любая правка — весь список включённых строк
    assert remote_settings.ice_servers() is None, "no file"
    write(SETTINGS, ice())
    assert remote_settings.ice_servers() is None, "defaults only"
    write(SETTINGS, ice(manual(OWN)))
    assert remote_settings.ice_servers() == [{"urls": OWN}, *DEFAULT]
    write(SETTINGS, ice(manual(OWN, enabled=False)))
    assert remote_settings.ice_servers() is None, "disabled manual row"
    write(SETTINGS, ice(toggle("default", DEFAULT[0]["urls"], False)))
    assert remote_settings.ice_servers() == DEFAULT[1:]
    write(SETTINGS, ice(*DEFAULTS_OFF))
    assert remote_settings.ice_servers() is None, "nothing enabled"
    write(SETTINGS, "{broken")
    assert remote_settings.ice_servers() is None, "broken json"

    # Строки сервера идут первыми; выключенная строка сервера не уходит, неверная пропускается
    write(SERVER, {"ice_servers": [STUN, TURN]})
    write(SETTINGS, ice(*DEFAULTS_OFF))
    assert remote_settings.ice_servers() == FROM_SERVER
    write(SETTINGS, ice(toggle("server", "stun:stun.example:3478", False), manual(OWN), *DEFAULTS_OFF))
    assert remote_settings.ice_servers() == [TURN, {"urls": OWN}]
    write(SERVER, {"ice_servers": [{"urls": "http://t"}, {"urls": "turn:t"}, TURN]})
    write(SETTINGS, ice(*DEFAULTS_OFF))
    assert remote_settings.ice_servers() == [TURN]

    # Блок ice прежних этапов {mode, manual} читается как тот же действующий список
    SERVER.unlink()
    write(SETTINGS, {"ice": {"mode": "manual", "manual": [STUN, {**TURN, "path": "relay"}]}})
    assert remote_settings.ice_servers() == FROM_SERVER
    write(SETTINGS, {"ice": {"mode": "default", "manual": [TURN]}})
    assert remote_settings.ice_servers() is None, "old default ignores manual"
    write(SETTINGS, {"ice": {"mode": "server", "manual": []}})
    assert remote_settings.ice_servers() is None, "old server mode without agent file"
    write(SERVER, {"ice_servers": [STUN, TURN]})
    assert remote_settings.ice_servers() == FROM_SERVER, "old server mode"
    # A6R1-03: в старых режимах default и manual список сервера не использовался и после переноса остаётся выключенным
    write(SETTINGS, {"ice": {"mode": "default", "manual": [TURN]}})
    assert remote_settings.ice_servers() is None, "old default with a server list"
    write(SETTINGS, {"ice": {"mode": "manual", "manual": [{"urls": OWN}]}})
    assert remote_settings.ice_servers() == [{"urls": OWN}], "old manual with a server list"
    SERVER.unlink()

    # B5: строки сервера после срока не уходят (coturn их не примет); ретранслятор мастера — плате с адресом мастера в её сети
    # и портом, на котором агент действительно слушает; плате вне реестра и браузеру ЛВС — нет. В разделе это строка сервера
    # с ключом без порта: выключенная остаётся выключенной и после смены порта
    later = int(time.time()) + 3600
    write(SETTINGS, ice(*DEFAULTS_OFF))
    write(SERVER, {"ice_servers": [TURN], "expires": int(time.time()) - 1, "relay_port": 3479})
    assert remote_settings.ice_servers("10.0.0.1") is None, "expired server rows"
    write(SERVER, {"ice_servers": [TURN], "expires": later, "relay_port": 3479})
    relay = {"urls": "turn:10.0.0.1:3479?transport=tcp", "username": TURN["username"], "credential": TURN["credential"]}
    assert remote_settings.ice_servers("10.0.0.1") == [TURN, relay], remote_settings.ice_servers("10.0.0.1")
    assert remote_settings.ice_servers() == [TURN], "relay row without the master address"
    assert remote_settings.ice_servers("fd00::1")[1]["urls"] == "turn:[fd00::1]:3479?transport=tcp"
    shown = [row for row in remote_settings.load_settings()["ice"] if row["source"] == "server"]
    assert shown[1] == {"source": "server", "urls": "turn:master?transport=tcp", "path": "relay", "enabled": True}, shown
    write(SETTINGS, ice(toggle("server", shown[1]["urls"], False), *DEFAULTS_OFF))
    assert remote_settings.ice_servers("10.0.0.1") == [TURN], "relay row is switched off"
    write(SERVER, {"ice_servers": [TURN], "expires": later, "relay_port": 3480})
    assert remote_settings.ice_servers("10.0.0.1") == [TURN], "another relay port switched the relay row back on"
    write(SETTINGS, ice(*DEFAULTS_OFF))
    write(SERVER, {"ice_servers": [TURN], "expires": later})
    assert remote_settings.ice_servers("10.0.0.1") == [TURN], "relay row while the agent does not listen"
    write(SERVER, {"ice_servers": [TURN], "expires": later, "relay_port": 3479})
    # Браузеру ЛВС — ни учётных данных машины, ни ретранслятора
    assert remote_settings.ice_servers(browser=True) == [], remote_settings.ice_servers(browser=True)
    write(SETTINGS, ice())
    assert remote_settings.ice_servers(browser=True) is None, "browser list with the server rows"
    write(SETTINGS, ice(*DEFAULTS_OFF))
    assert remote_settings.local_address("127.0.0.1") == "127.0.0.1"
    # B5R2-02: выключенный ретранслятор остаётся выключенным — с ключом первой редакции (с портом) и после сохранения формы,
    # пока агент не занял порт и строки в форме нет
    write(SETTINGS, ice(toggle("server", "turn:master:3479?transport=tcp", False), *DEFAULTS_OFF))
    assert remote_settings.ice_servers("10.0.0.1") == [TURN], "old relay key lost its switch"
    write(SERVER, {"ice_servers": [TURN], "expires": later})
    form = remote_settings.load_settings()
    assert all(row["urls"] != remote_settings.RELAY_KEY for row in form["ice"])
    remote_settings.save_settings({**{key: form[key] for key in ("enabled", "servers", "install_allowed")}, "relay_port": 3478,
                                   "ice": [{**row, "enabled": row["source"] != "default"} for row in form["ice"]]}, None)
    write(SERVER, {"ice_servers": [TURN], "expires": later, "relay_port": 3479})
    assert remote_settings.ice_servers("10.0.0.1") == [TURN], "saved form switched the relay row back on"
    write(SETTINGS, ice(*DEFAULTS_OFF))
    # B5R2-03: строка прежнего формата с path=relay — как есть, сборка пакета не падает
    legacy = {**TURN, "urls": "turn:legacy.example:3478?transport=tcp", "path": "relay"}
    write(SERVER, {"ice_servers": [TURN, legacy], "expires": later})
    assert remote_settings.ice_servers("10.0.0.1") == [TURN, {key: legacy[key] for key in ("urls", "username", "credential")}]
    # Агент сообщил, что доступ выключен, карточка отключена или ждёт, а файл не удалился: строки сервера не раздаются
    write(SERVER, {"ice_servers": [TURN], "expires": later, "relay_port": 3479})
    for state in ("off", "disabled", "wait"):
        write(STATE, {"state": state})
        assert remote_settings.ice_servers("10.0.0.1") is None, state
    write(STATE, {"state": "noconn"})
    assert remote_settings.ice_servers("10.0.0.1") == [TURN, relay], "temporary loss of the server keeps the rows"
    STATE.unlink()
    server_rows = json.loads(SERVER.read_text(encoding="utf-8"))
    SERVER.unlink()

    # Пакет платы: без правок части webrtc нет и ревизия та же, что без файла настроек
    # Место — устройство системы: плата «board» из реестра, камера на ней
    devices = [{"id": "board", "name": "Плата", "ip": "127.0.0.1", "modules": ["neural"]}]
    store = ConfigStore(str(TMP / "config.db"), str(TMP / "assets"), lambda: devices)
    store.create_version("stand", "stand", {("place", "board"): {"off": []}, ("camera", "camera_1"): {"place": "board"}})
    store.set_active("stand")
    SETTINGS.unlink()
    baseline = build_packages(store)["board"]["package"]
    assert "webrtc" not in baseline["parts"]
    write(SETTINGS, ice(manual(OWN, enabled=False)))
    assert build_packages(store)["board"]["package"]["revision"] == baseline["revision"]
    write(SETTINGS, ice(manual(OWN)))
    edited = build_packages(store)["board"]["package"]
    assert edited["parts"]["webrtc"] == {"ice_servers": [{"urls": OWN}, *DEFAULT]} and edited["revision"] != baseline["revision"]
    write(SETTINGS, ice())
    assert build_packages(store)["board"]["package"]["revision"] == baseline["revision"]
    # B5: плате из реестра — строка ретранслятора с адресом мастера, с которого он видит её IP (здесь loopback)
    write(SERVER, server_rows)
    write(SETTINGS, ice(*DEFAULTS_OFF))
    assert build_packages(store)["board"]["package"]["parts"]["webrtc"] == {"ice_servers": [TURN]}, "board outside the registry"
    config_sync.registry._devices["board"] = devices[0]
    try:
        relayed = build_packages(store)["board"]["package"]["parts"]["webrtc"]["ice_servers"]
    finally:
        config_sync.registry._devices.pop("board")
    assert relayed[1]["urls"] == "turn:127.0.0.1:3479?transport=tcp", relayed
    SERVER.unlink()
    write(SETTINGS, ice())

    # Браузер: null — свой по умолчанию, список — как есть (B5R2-08: только строки сервера — явный пустой); удалённый вход —
    # только ретранслятор
    app = FastAPI()
    app.include_router(remote.router, prefix="/api")
    client = TestClient(app)
    viewer = {"Cookie": f"{SESSION_COOKIE}={create_access_token({'sub': 'user', 'role': 'viewer'})}"}
    assert client.get("/api/remote/ice").json() == {"ice_servers": None, "relay_only": False}
    write(SERVER, {"ice_servers": [TURN], "expires": int(time.time()) + 3600})
    write(SETTINGS, ice(*DEFAULTS_OFF))
    assert client.get("/api/remote/ice").json() == {"ice_servers": [], "relay_only": False}
    SERVER.unlink()
    write(SETTINGS, ice(manual(OWN), *DEFAULTS_OFF))
    assert client.get("/api/remote/ice").json() == {"ice_servers": [{"urls": OWN}], "relay_only": False}
    assert client.get("/api/remote/ice", headers={"X-RJD-Entrance": "remote"}).status_code == 401
    remote_answer = client.get("/api/remote/ice", headers={"X-RJD-Entrance": "remote", **viewer}).json()
    assert remote_answer == {"ice_servers": [{"urls": OWN}], "relay_only": True}, remote_answer
    print("remote-ice-check: OK")


main()
