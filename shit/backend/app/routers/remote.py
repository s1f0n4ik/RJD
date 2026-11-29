# Удалённый доступ машины: настройки, состояние агента и SSH-туннеля, список ICE-серверов для видео в браузере

import logging
import time
from typing import Optional

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, StrictBool, StrictInt

from app.config import settings
from app.services import access, remote_settings, ssh_tunnel
from app.services.access import ADMIN, PUBLIC

router = APIRouter()
logger = logging.getLogger(__name__)

AGENT_TIMEOUT_S = 3.0
# Сторож SSH-туннеля переписывает состояние каждые 2 с; старше — контейнер не работает
SSH_STATE_STALE_S = 15


class ServerRowsBody(BaseModel):
    addresses: list[str] = Field(max_length=remote_settings.SERVER_ROWS_MAX)


class SettingsBody(BaseModel):
    enabled: StrictBool
    servers: list[dict] = Field(max_length=20)
    install_allowed: StrictBool
    relay_port: StrictInt
    ice: list[dict] = Field(max_length=40)
    ssh_enabled: StrictBool
    # Новый корневой сертификат УЦ сервера; не передан — остаётся прежний
    ca_pem: Optional[str] = Field(default=None, max_length=65536)
    # Убрать корневой сертификат: сервер проверяется по публичным УЦ
    ca_remove: StrictBool = False


def _view() -> dict:
    return {**remote_settings.load_settings(), "ca": remote_settings.ca_info(), "ssh": ssh_tunnel.load()}


async def _agent(method: str, path: str) -> Optional[dict]:
    try:
        async with httpx.AsyncClient(timeout=AGENT_TIMEOUT_S, trust_env=False) as client:
            response = await client.request(method, settings.REMOTE_AGENT_URL + path)
            response.raise_for_status()
            return response.json()
    except (httpx.HTTPError, ValueError) as error:
        logger.warning(f"Remote agent {method} {path} failed: {error}")
        return None


def _ssh_state() -> dict:
    state = ssh_tunnel.state()
    if not state or not isinstance(state.get("at"), int) or time.time() * 1000 - state["at"] > SSH_STATE_STALE_S * 1000:
        return {"state": "down"}
    return state


def _status(agent: Optional[dict]) -> dict:
    enabled = remote_settings.load_settings()["enabled"]
    base = {**agent, "enabled": enabled} if agent else {"enabled": enabled, "state": "agent_down", "error": None, "key": None}
    return {**base, "ssh": _ssh_state()}


@router.get("/remote/ice", dependencies=PUBLIC)
async def get_ice(request: Request) -> dict:
    """Список для RTCPeerConnection; null — у браузера свой по умолчанию, [] — без серверов. На удалённом входе — только
    через ретранслятор."""
    return {"ice_servers": remote_settings.ice_servers(browser=True), "relay_only": access.entrance(request) == "remote"}


@router.put("/remote/server-rows", dependencies=ADMIN)
async def put_server_rows(body: ServerRowsBody) -> dict:
    """Адреса сервера парка, присланные им агенту по туннелю: строки «от сервера» в списке адресов."""
    try:
        return {"servers": remote_settings.set_server_rows(body.addresses)}
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))


@router.get("/remote/settings", dependencies=ADMIN)
async def get_settings() -> dict:
    return _view()


@router.put("/remote/settings", dependencies=ADMIN)
async def put_settings(body: SettingsBody) -> dict:
    try:
        remote_settings.save_settings(body.model_dump(exclude={"ca_pem", "ca_remove", "ssh_enabled"}), body.ca_pem, body.ca_remove)
    except ValueError as error:
        raise HTTPException(400, str(error))
    ssh_tunnel.save(body.ssh_enabled)
    # Агент перечитывает настройки сразу, не дожидаясь своей проверки файла
    await _agent("POST", "/check")
    return _view()


@router.get("/remote/status", dependencies=ADMIN)
async def get_status() -> dict:
    return _status(await _agent("GET", "/status"))


@router.post("/remote/check", dependencies=ADMIN)
async def check_now() -> dict:
    return _status(await _agent("POST", "/check"))


@router.post("/remote/key/regenerate", dependencies=ADMIN)
async def regenerate_key() -> dict:
    agent = await _agent("POST", "/key/regenerate")
    if agent is None:
        raise HTTPException(503, "Remote access agent is not running")
    return _status(agent)


@router.post("/remote/ssh/key/regenerate", dependencies=ADMIN)
async def regenerate_ssh_key() -> dict:
    """Новый ключ туннеля: сторож перезапускает wstunnel, подключения со старым ключом обрываются."""
    ssh_tunnel.regenerate()
    return ssh_tunnel.load()
