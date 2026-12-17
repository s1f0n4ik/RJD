from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import time
import uuid
from pathlib import Path
from typing import Optional

from app.ssh import Board, BoardError

logger = logging.getLogger(__name__)

FASTAPI_PORT = 8000
UPDATE_MASTER_PORT = 8005
MINION_PORT = 8004
MC_PORT = 7777
STORAGE_PORT = 8001
MASTER_ENV = "/opt/varan-master/.env"
DEFAULT_ROOT = "/var/lib/varan"


class MasterError(Exception):
    def __init__(self, message: str, status: int = 0, detail: object = None):
        super().__init__(message)
        self.status = status
        self.detail = detail


def mint_token(secret: bytes, ttl: float = 1800) -> str:
    # Токен администратора FastAPI мастера: JWT HS256 на секрете машины, как у службы обновления
    def part(raw: bytes) -> str:
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

    header = part(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    claims = part(json.dumps({"sub": "admin", "role": "admin", "exp": int(time.time() + ttl)}).encode())
    signed = f"{header}.{claims}"
    return f"{signed}.{part(hmac.new(secret, signed.encode('ascii'), hashlib.sha256).digest())}"


def multipart(fields: dict[str, str], files: dict[str, tuple[str, bytes]]) -> tuple[bytes, str]:
    boundary = uuid.uuid4().hex
    out = bytearray()
    for name, value in fields.items():
        out += f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n".encode() + value.encode("utf-8") + b"\r\n"
    for name, (filename, data) in files.items():
        out += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n"
                f"Content-Type: application/octet-stream\r\n\r\n").encode() + data + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return bytes(out), f"multipart/form-data; boundary={boundary}"


class Master:
    def __init__(self, board: Board):
        self.board = board
        self._token: Optional[tuple[float, str]] = None
        self._root: Optional[str] = None

    @property
    def ip(self) -> str:
        return self.board.ip

    def varan_root(self) -> str:
        if self._root is None:
            out = self.board.run(f"sed -n 's/^VARAN_ROOT=//p' {MASTER_ENV} 2>/dev/null | tail -1", check=False).strip()
            self._root = out or DEFAULT_ROOT
        return self._root

    def token(self) -> str:
        if self._token and self._token[0] > time.time() + 60:
            return self._token[1]
        secret = self.board.read_file(f"{self.varan_root()}/settings/auth-secret")
        if len(secret) != 32:
            raise MasterError("Master auth secret is missing")
        self._token = (time.time() + 1800, mint_token(secret))
        return self._token[1]

    def api(self, method: str, path: str, body: object = None, timeout: float = 60, ok: tuple = (200,)) -> object:
        status, data = self.board.http(FASTAPI_PORT, method, path, body=body, timeout=timeout,
                                       headers={"Authorization": f"Bearer {self.token()}"})
        if status not in ok:
            detail = data.get("detail") if isinstance(data, dict) else data
            raise MasterError(f"{method} {path} -> {status}: {detail}", status, detail)
        return data

    def upload(self, path: str, fields: dict[str, str], files: dict[str, tuple[str, bytes]], timeout: float = 600) -> object:
        raw, content_type = multipart(fields, files)
        status, data = self.board.http(FASTAPI_PORT, "POST", path, raw=raw, timeout=timeout,
                                       headers={"Authorization": f"Bearer {self.token()}", "Content-Type": content_type})
        if status != 200:
            detail = data.get("detail") if isinstance(data, dict) else data
            raise MasterError(f"POST {path} -> {status}: {detail}", status, detail)
        return data

    def alive(self) -> bool:
        try:
            status, _ = self.board.http(FASTAPI_PORT, "GET", "/api/devices", timeout=5)
            return status == 200
        except BoardError:
            return False

    def wait_alive(self, seconds: float = 180) -> bool:
        deadline = time.time() + seconds
        while time.time() < deadline:
            if self.alive():
                return True
            time.sleep(3)
        return False

    # ── Реестр плат ──

    def devices(self) -> list[dict]:
        return (self.api("GET", "/api/devices") or {}).get("devices") or []

    def probe(self, ip: str) -> dict:
        return self.api("POST", "/api/devices/probe", {"ip": ip})["device"]

    def add_device(self, device_id: str, ip: str, name: str, modules: list[str]) -> dict:
        return self.api("POST", "/api/devices", {"id": device_id, "ip": ip, "name": name, "modules": modules}, timeout=180)

    # ── Профили ──

    def profiles(self) -> dict:
        return self.api("GET", "/api/config/profiles") or {}

    def config_status(self) -> dict:
        return self.api("GET", "/api/config/status") or {}

    def inspect(self, path: Path) -> dict:
        return self.upload("/api/config/load/inspect", {}, {"file": (path.name, path.read_bytes())})

    def load(self, path: Path, places: dict[str, str]) -> dict:
        return self.upload("/api/config/load", {"places": json.dumps(places)}, {"file": (path.name, path.read_bytes())})

    def select(self, profile_id: str, version_id: int) -> dict:
        return self.api("POST", f"/api/config/profiles/{profile_id}/select", {"version_id": version_id, "unsaved": "save",
                                                                               "label": "до загрузки с флешки"}, timeout=600)

    def activate(self, profile_id: str) -> dict:
        return self.api("POST", "/api/config/active", {"profile_id": profile_id}, timeout=600)

    def create_profile(self, name: str, core: str) -> dict:
        # Пустой профиль на ядре конфигурации: все платы реестра и умолчания ядра; мастер сразу его загружает
        return self.api("POST", "/api/config/profiles", {"name": name, "core": core, "copy_from": None}, timeout=600)

    def delete_profile(self, profile_id: str) -> None:
        self.api("DELETE", f"/api/config/profiles/{profile_id}")

    # ── Карточка и сервер парка ──

    def card(self) -> dict:
        return self.api("GET", "/api/config/machine-card") or {}

    def save_card(self, series: str, serial: str, imei: str, tz_offset_min: int) -> dict:
        return self.api("PUT", "/api/config/machine-card", {"series": series, "serial": serial, "imei": imei, "tz_offset_min": tz_offset_min})

    def remote_settings(self) -> dict:
        return self.api("GET", "/api/remote/settings") or {}

    def save_remote(self, settings: dict) -> dict:
        return self.api("PUT", "/api/remote/settings", settings, timeout=20)

    def remote_status(self, timeout: float = 5) -> dict:
        return self.api("GET", "/api/remote/status", timeout=timeout) or {}

    @staticmethod
    def connected(status: dict, address: str) -> bool:
        return (status.get("state") in ("on", "connected") and not status.get("error")
                and (not status.get("server") or status["server"] == address))

    # ── Служба обновления мастера ──

    def update_state(self) -> dict:
        status, data = self.board.http(UPDATE_MASTER_PORT, "GET", "/state", timeout=60)
        if status != 200:
            raise MasterError(f"GET /state -> {status}: {data}", status, data)
        return data

    def update_call(self, method: str, path: str, body: Optional[dict] = None) -> dict:
        status, data = self.board.http(UPDATE_MASTER_PORT, method, path, body=body, timeout=120)
        if status != 200:
            error = data.get("error") if isinstance(data, dict) else data
            raise MasterError(f"{method} {path} -> {status}: {error}", status, error)
        return data
