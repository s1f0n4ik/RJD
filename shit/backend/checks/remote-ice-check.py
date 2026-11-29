import json
import logging
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# Список ICE от мастера (A2, A6): строки remote.json и сервера, часть webrtc пакета платы, GET /api/remote/ice на двух входах
temporary = tempfile.TemporaryDirectory(prefix="remote-ice-check-", ignore_cleanup_errors=True)
TMP = Path(temporary.name)
os.environ.update({
    "DEBUG": "false", "AUTH_SECRET_FILE": str(TMP / "auth-secret"),
    "CONFIG_DB": str(TMP / "config.db"), "CONFIG_ASSETS_DIR": str(TMP / "assets"),
    "REMOTE_SETTINGS_FILE": str(TMP / "remote.json"), "REMOTE_ICE_FILE": str(TMP / "remote-ice.json"),
})

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routers import remote
from app.services import remote_settings
from app.services.auth import SESSION_COOKIE, create_access_token
from app.services.config_store import ConfigStore
from app.services.config_sync import build_packages

logging.disable(logging.ERROR)

SETTINGS = TMP / "remote.json"
SERVER = TMP / "remote-ice.json"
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

    # Браузер: пустой список — свой по умолчанию; удалённый вход — только ретранслятор
    app = FastAPI()
    app.include_router(remote.router, prefix="/api")
    client = TestClient(app)
    viewer = {"Cookie": f"{SESSION_COOKIE}={create_access_token({'sub': 'user', 'role': 'viewer'})}"}
    assert client.get("/api/remote/ice").json() == {"ice_servers": [], "relay_only": False}
    write(SETTINGS, ice(manual(OWN), *DEFAULTS_OFF))
    assert client.get("/api/remote/ice").json() == {"ice_servers": [{"urls": OWN}], "relay_only": False}
    assert client.get("/api/remote/ice", headers={"X-RJD-Entrance": "remote"}).status_code == 401
    remote_answer = client.get("/api/remote/ice", headers={"X-RJD-Entrance": "remote", **viewer}).json()
    assert remote_answer == {"ice_servers": [{"urls": OWN}], "relay_only": True}, remote_answer
    print("remote-ice-check: OK")


main()
