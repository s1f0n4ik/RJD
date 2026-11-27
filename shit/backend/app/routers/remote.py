# Удалённый доступ машины: список ICE-серверов для видео в браузере

from fastapi import APIRouter, Request

from app.services import access, remote_settings
from app.services.access import PUBLIC

router = APIRouter()


@router.get("/remote/ice", dependencies=PUBLIC)
async def get_ice(request: Request) -> dict:
    """Список для RTCPeerConnection; пустой — у браузера свой по умолчанию. На удалённом входе — только через ретранслятор."""
    return {"ice_servers": remote_settings.ice_servers() or [], "relay_only": access.entrance(request) == "remote"}
