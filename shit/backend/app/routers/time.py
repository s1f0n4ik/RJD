# Единое время изделия и часовой пояс машины.

from __future__ import annotations

import logging
from typing import Optional

import httpx
from fastapi import APIRouter, HTTPException, status

from app.config import settings
from app.services.config_store import get_store
from app.services.config_sync import build_service_packages, sync
from app.services.access import ADMIN, PUBLIC
from pydantic import BaseModel, Field, StrictInt

router = APIRouter()
logger = logging.getLogger(__name__)


class TimeZone(BaseModel):
    tz_offset_min: StrictInt = Field(ge=-720, le=840)
    # Старый клиент присылает профиль; пояс теперь один на машину
    profile_id: Optional[str] = None


@router.put("/time/config", dependencies=ADMIN)
async def set_time_zone(body: TimeZone) -> dict:
    store = get_store()
    store.set_machine_card({**store.machine_card(), "tz_offset_min": body.tz_offset_min})
    if not store.active_profile():
        return {"saved": True, "applied": False, "tz_offset_min": body.tz_offset_min}
    expected = build_service_packages(store)["gateway"]["revision"]
    try:
        error = await sync.push_checked()
    except RuntimeError:
        # Идёт переход: шлюз получит пояс после него
        return {"saved": True, "applied": False, "tz_offset_min": body.tz_offset_min}
    if error:
        raise HTTPException(502, f"Source saved; application failed: {error}")
    gateway = next((entry for entry in sync.status() if entry["device_id"] == "gateway"), {})
    applied = ((store.profile_transition() or {}).get("phase", "complete") == "complete"
               and gateway.get("state") == "ok" and gateway.get("applied") == expected
               and build_service_packages(store)["gateway"]["revision"] == expected)
    return {"saved": True, "applied": applied, "tz_offset_min": body.tz_offset_min}


@router.get("/time", dependencies=PUBLIC)
async def get_time() -> dict:
    """Снимок шлюза: unix_ms (в поясе), tz_offset_min, gps, source."""
    url = f"{settings.GATEWAY_URL.rstrip('/')}/time"
    try:
        async with httpx.AsyncClient(timeout=settings.GATEWAY_TIMEOUT) as client:
            response = await client.get(url)
            response.raise_for_status()
            snapshot = response.json()
            store = get_store()
            return {**snapshot, "profile_id": store.active_profile(),
                    "profile_phase": (store.profile_transition() or {}).get("phase", "complete"),
                    "configured_tz_offset_min": store.machine_card()["tz_offset_min"]}
    except (httpx.HTTPError, ValueError) as e:
        # Своё время не подставляем: пусть интерфейс покажет прочерк,
        # а не выдумает время состава
        logger.warning(f"time: gateway {url} unavailable: {e}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Time gateway is unavailable",
        )
