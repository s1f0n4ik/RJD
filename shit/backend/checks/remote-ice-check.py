import json
import logging
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# Список ICE от мастера (A2): режимы remote.json, часть webrtc пакета платы, GET /api/remote/ice на двух входах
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
from app.services.config_store import get_store
from app.services.config_sync import build_packages

logging.disable(logging.ERROR)

SETTINGS = TMP / "remote.json"
SERVER = TMP / "remote-ice.json"
STUN = {"urls": ["stun:stun.example:3478"]}
TURN = {"urls": "turn:turn.example:3478?transport=udp", "username": "1700000000:viewer", "credential": "secret", "path": "relay"}
EXPECTED = [{"urls": "stun:stun.example:3478"},
            {"urls": "turn:turn.example:3478?transport=udp", "username": "1700000000:viewer", "credential": "secret"}]


def write(path: Path, value) -> None:
    path.write_text(value if isinstance(value, str) else json.dumps(value), encoding="utf-8")


def ice(mode: str, manual: list) -> dict:
    return {"ice": {"mode": mode, "manual": manual}}


def main() -> None:
    # Режимы и проверка списка
    assert remote_settings.ice_servers() is None, "no file"
    write(SETTINGS, ice("default", [TURN]))
    assert remote_settings.ice_servers() is None, "default ignores manual"
    write(SETTINGS, ice("manual", [STUN, TURN]))
    assert remote_settings.ice_servers() == EXPECTED, remote_settings.ice_servers()
    for broken in ([], [{"urls": "turn:t"}], [{"urls": "http://t"}], [{"urls": []}], ["stun:t"], [{"urls": "stun:t", "username": 1}]):
        write(SETTINGS, ice("manual", broken))
        assert remote_settings.ice_servers() is None, broken
    write(SETTINGS, "{broken")
    assert remote_settings.ice_servers() is None, "broken json"
    write(SETTINGS, ice("sideways", [TURN]))
    assert remote_settings.ice_servers() is None, "unknown mode"
    write(SETTINGS, ice("server", [TURN]))
    assert remote_settings.ice_servers() is None, "server mode without agent file"
    write(SERVER, {"ice_servers": [STUN, TURN]})
    assert remote_settings.ice_servers() == EXPECTED, "server mode"

    # Пакет платы: в режиме default части webrtc нет и ревизия та же, что без файла настроек
    store = get_store()
    store.create_version("stand", "stand", {("place", "board-1"): {"modules": []}, ("camera", "camera_1"): {"place": "board-1"}})
    store.put("stand", "binding", "board-1", {"device_id": "board"})
    store.set_active("stand")
    SETTINGS.unlink()
    baseline = build_packages(store)["board"]["package"]
    assert "webrtc" not in baseline["parts"]
    write(SETTINGS, ice("default", [TURN]))
    assert build_packages(store)["board"]["package"]["revision"] == baseline["revision"]
    write(SETTINGS, ice("manual", [STUN, TURN]))
    manual = build_packages(store)["board"]["package"]
    assert manual["parts"]["webrtc"] == {"ice_servers": EXPECTED} and manual["revision"] != baseline["revision"]
    write(SETTINGS, ice("default", []))
    assert build_packages(store)["board"]["package"]["revision"] == baseline["revision"]

    # Браузер: пустой список — свой по умолчанию; удалённый вход — только ретранслятор
    app = FastAPI()
    app.include_router(remote.router, prefix="/api")
    client = TestClient(app)
    viewer = {"Cookie": f"{SESSION_COOKIE}={create_access_token({'sub': 'user', 'role': 'viewer'})}"}
    assert client.get("/api/remote/ice").json() == {"ice_servers": [], "relay_only": False}
    write(SETTINGS, ice("manual", [STUN, TURN]))
    assert client.get("/api/remote/ice").json() == {"ice_servers": EXPECTED, "relay_only": False}
    assert client.get("/api/remote/ice", headers={"X-RJD-Entrance": "remote"}).status_code == 401
    remote_answer = client.get("/api/remote/ice", headers={"X-RJD-Entrance": "remote", **viewer}).json()
    assert remote_answer == {"ice_servers": EXPECTED, "relay_only": True}, remote_answer
    print("remote-ice-check: OK")


main()
