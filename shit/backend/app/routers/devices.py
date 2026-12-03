"""Устройства: discovery, реестр, таблица маршрутизации, агрегация камер."""

import asyncio
import json
import logging
from typing import Any, Literal, Optional

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from app.config import settings
from app.services import device_use
from app.services.config_cameras import camera_entry, patched_entry
from app.services.config_store import ConfigError, get_store
from app.services.config_sync import sync as config_sync
from app.services.devices import REQUIRED_CAPABILITIES, ForeignBoard, WrongBoard, owned_text, registry
from app.services.access import ADMIN, PUBLIC
from app.services.lifecycle import lifecycle

router = APIRouter()
logger = logging.getLogger(__name__)


class DeviceAddRequest(BaseModel):
    id: str
    ip: str
    name: str
    modules: list[str] = []
    # Забрать плату у другого мастера: только после подтверждения оператора
    force: bool = False
    # Активный профиль: new — забрать конфигурацию платы, replace — встать вместо отсутствующего устройства
    use: Literal["new", "replace"] = "new"
    replace: Optional[str] = None


class DeviceRenameRequest(BaseModel):
    name: str


class RoutingTable(BaseModel):
    birdview: Optional[str] = None
    neural: Optional[str] = None
    krsps: Optional[str] = None
    cameras: Optional[str] = None


class DeviceProbeRequest(BaseModel):
    ip: str


@router.get("/devices", dependencies=PUBLIC)
async def list_devices():
    """Реестр с телеметрией и статусами из кэша поллера; profile_devices — устройства активного профиля."""
    return {"devices": registry.snapshot(foreign=True), "routing": registry.get_routing(), "profile_devices": device_use.profile_devices()}


@router.post("/devices/scan", dependencies=ADMIN)
async def scan_devices():
    """Обход подсетей мастера по порту media-center."""
    found = await registry.scan()
    return {"found": found}


@router.post("/devices/probe", dependencies=ADMIN)
async def probe_device(body: DeviceProbeRequest):
    """Паспорт устройства по адресу: id, имя, версия, модули."""
    passport = await registry.probe_address(body.ip.strip())
    if not passport:
        raise HTTPException(status_code=502, detail="По этому адресу не ответил media-center")
    conflicts, duplicates = await _probe_conflicts(passport)
    return {"device": passport, "conflicts": conflicts, "duplicates": duplicates}


# Устройство в активном профиле: новое забирает конфигурацию платы, replace встаёт вместо отсутствующего; ответ — (переход, ошибка)
async def _use(device_id: str, replace: Optional[str] = None) -> tuple[Optional[dict], Optional[str], list]:
    try:
        result = await device_use.use(device_id, replace)
    except ConfigError as error:
        return None, str(error), []
    return result["transition"], None, result["renamed"]


@router.post("/devices", dependencies=ADMIN)
async def add_device(body: DeviceAddRequest):
    """Плата в машину и сразу в активный профиль: новое устройство или вместо отсутствующего. Плата машины, которую активный
    профиль не использует (её помнят другие профили), добавляется так же."""
    if body.use == "replace" and not body.replace:
        raise HTTPException(status_code=422, detail="Не выбрано отсутствующее устройство")
    # Ответившая плата без обязательных возможностей не добавляется: машина не сможет ей управлять
    capabilities = (await registry.probe_address(body.ip) or {}).get("capabilities")
    if capabilities is not None and any(name not in capabilities for name in REQUIRED_CAPABILITIES):
        raise HTTPException(status_code=409, detail="Плата устаревшей версии, обновите ее: машина не сможет ею управлять")
    try:
        device = await registry.add(body.id, body.ip, body.name, body.modules, force=body.force)
    except (ForeignBoard, WrongBoard) as error:
        raise HTTPException(status_code=409, detail=str(error))
    transition, error, renamed = None, None, []
    active = get_store().active_profile()
    online = (registry.snapshot_one(device["id"]) or {}).get("status") == "online"
    if active and device_use.is_used(device["id"]):
        # Профиль помнил это устройство отсутствующим: оно вернулось и получает профиль
        if online:
            try:
                transition = await lifecycle.switch(active)
            except ConfigError as failure:
                error = str(failure)
    elif active and not online:
        error = "Устройство не на связи: оно добавлено, но в профиль не взято"
    elif active:
        transition, error, renamed = await _use(device["id"], body.replace if body.use == "replace" else None)
    return {"device": device, "routing": registry.get_routing(), "transition": transition, "transition_error": error, "renamed": renamed}


@router.post("/devices/{device_id}/claim", dependencies=ADMIN)
async def claim_device(device_id: str):
    """«Забрать плату»: уже добавленная плата под другим мастером переходит к этому."""
    device = registry.get(device_id)
    if not device:
        raise HTTPException(status_code=404, detail="Устройство не найдено")
    # Посреди смены профиля плата пропущена как чужая: забрать её можно после окончания перехода
    transition = get_store().profile_transition()
    if transition and transition["phase"] != "complete":
        raise HTTPException(status_code=409, detail="Идёт смена профиля: заберите плату после её окончания")
    if not await registry.answers_as(device["ip"], device_id):
        raise HTTPException(status_code=409, detail=str(WrongBoard()))
    if await registry.claim(device["ip"], force=True) is None:
        raise HTTPException(status_code=502, detail="Нет связи с устройством")
    device = await registry.poll_now(device_id)
    transition, error = None, None
    active = get_store().active_profile()
    # Используемая профилем плата получает профиль переходом, неиспользуемая останавливается
    if (device or {}).get("status") == "online" and active:
        if device_use.is_used(device_id):
            try:
                transition = await lifecycle.switch(active)
            except ConfigError as failure:
                error = str(failure)
        else:
            error = await device_use.stop(device_id)
    return {"device": device, "transition": transition, "transition_error": error}


@router.patch("/devices/{device_id}", dependencies=ADMIN)
async def rename_device(device_id: str, body: DeviceRenameRequest):
    device = await registry.rename(device_id, body.name)
    if not device:
        raise HTTPException(status_code=404, detail="Устройство не найдено")
    return {"device": device}


@router.delete("/devices/{device_id}", dependencies=ADMIN)
async def remove_device(device_id: str):
    """«Удалить»: устройство и всё, что на нём, уходят из загруженного профиля, плата останавливается; другие профили не меняются."""
    if not registry.snapshot_one(device_id) and not device_use.is_used(device_id):
        raise HTTPException(status_code=404, detail="Устройство не найдено")
    try:
        error = await device_use.remove(device_id)
    except ConfigError as failure:
        raise HTTPException(status_code=409, detail=str(failure))
    return {"result": "success", "routing": registry.get_routing(), "transition": None, "transition_error": error}


@router.post("/devices/{device_id}/poll", dependencies=ADMIN)
async def poll_device(device_id: str):
    """Внеочередной опрос устройства вне цикла поллера."""
    device = await registry.poll_now(device_id)
    if not device:
        raise HTTPException(status_code=404, detail="Устройство не найдено")
    return {"device": device}


@router.get("/devices/routing", dependencies=ADMIN)
async def get_routing():
    return {"routing": registry.get_routing()}


@router.put("/devices/routing", dependencies=ADMIN)
async def put_routing(body: RoutingTable):
    # Прежнее назначение на чужую плату остаётся видимым, новое на неё не ставится
    current = registry.get_routing()
    for slot, device_id in body.model_dump().items():
        if device_id and device_id != current.get(slot) and registry.is_foreign(device_id):
            raise HTTPException(status_code=409, detail=owned_text(registry.owner(device_id)))
    routing = await registry.set_routing(body.model_dump())
    return {"routing": routing}


async def _fetch_data(device: dict, path: str) -> tuple[dict, Optional[Any]]:
    """Живой запрос к устройству, возвращает поле data; None — не ответило."""
    url = f"http://{device['ip']}:{settings.DEVICE_MC_PORT}{path}"
    try:
        response = await registry.client.get(url)
        response.raise_for_status()
        return device, response.json().get("data")
    except (httpx.HTTPError, ValueError) as e:
        logger.debug(f"Fetch {path} from {device['id']} failed: {e}")
        return device, None


def _tag(item: dict, device: dict, offline: bool = False) -> dict:
    """Запись получает устройство-владельца — фронт по нему строит /d/-пути."""
    tagged = {**item, "device_id": device["id"], "device_name": device["name"]}
    if offline:
        tagged["offline"] = True
    return tagged


@router.get("/cameras", dependencies=PUBLIC)
async def aggregate_cameras():
    """Камеры со всех устройств в форме GET /camera media-center'а.

    Offline-устройства отдаются из кэша поллера с пометкой offline.
    """
    devices = registry.snapshot()
    results = await asyncio.gather(*(_fetch_data(d, "/camera") for d in devices))

    cameras: dict[str, dict] = {}
    owners: dict[str, list[str]] = {}
    virtual_streams: list[dict] = []
    for device, data in results:
        offline = data is None
        if offline:
            data = registry.cached_camera_data(device["id"])

        device_cameras = data.get("cameras") or {}
        if isinstance(device_cameras, dict):
            for camera_id, camera in device_cameras.items():
                owners.setdefault(camera_id, []).append(device["id"])
                # При совпадении id остаётся камера устройства, которое раньше в реестре
                if camera_id in cameras:
                    logger.warning(f"Duplicate camera id={camera_id} on {device['id']}")
                    continue
                cameras[camera_id] = _tag(camera, device, offline)

        for stream in data.get("virtual") or []:
            virtual_streams.append(_tag(stream, device, offline))

    conflicts = {camera_id: ids for camera_id, ids in owners.items() if len(ids) > 1}
    return {"data": {"cameras": cameras or None, "virtual": virtual_streams, "conflicts": conflicts}}


PROBE_PREFIX = "__probe_"


# Камеры всех устройств по кэшу поллера без пробных: (устройство, id, камера)
def _cached_cameras() -> list[tuple[str, str, dict]]:
    result = []
    for device in registry.snapshot():
        for camera_id, camera in (registry.cached_camera_data(device["id"]).get("cameras") or {}).items():
            if not camera_id.startswith(PROBE_PREFIX):
                result.append((device["id"], camera_id, camera))
    return result


# Адрес камеры: IP и порт; у камеры на плате — плата (место или устройство) и узел V4L2
def _address(camera: dict, owner: str) -> tuple[str, ...]:
    if camera.get("source") == "v4l2":
        return "v4l2", owner, str((camera.get("v4l2") or {}).get("device") or "")
    return str(camera.get("ip_adress") or "").strip(), str(camera.get("port") or "").strip()


def _device_name(device_id: str) -> str:
    device = registry.get(device_id)
    return device["name"] if device else device_id


# Камеры проверяемого устройства: с занятым id и с адресом, уже добавленным на других устройствах
async def _probe_conflicts(passport: dict) -> tuple[list[str], list[str]]:
    # Камеры — из применённой конфигурации: она есть и у остановленной платы, у которой список /camera пуст
    _, applied = await _fetch_data(passport, "/config")
    parts = ((applied or {}).get("parts") or {}).get("cameras")
    if isinstance(parts, list):
        cameras = {str(item["camera"].get("id") or ""): item["camera"] for item in parts
                   if isinstance(item, dict) and isinstance(item.get("camera"), dict)}
    else:
        _, data = await _fetch_data(passport, "/camera")
        cameras = (data or {}).get("cameras") or {}
    cameras = {camera_id: camera for camera_id, camera in cameras.items() if camera_id and not camera_id.startswith(PROBE_PREFIX)}
    others = [c for c in _cached_cameras() if c[0] != passport["id"]]
    taken_ids = {camera_id for _, camera_id, _ in others}
    taken_addresses = {_address(camera, device_id) for device_id, _, camera in others}
    conflicts = sorted(camera_id for camera_id in cameras if camera_id in taken_ids)
    duplicates = sorted(camera_id for camera_id, camera in cameras.items() if _address(camera, passport["id"]) in taken_addresses)
    return conflicts, duplicates


def _error(status: int, message: str, details: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={
        "data": None,
        "meta": None,
        "error": {"code": status, "message": message, "details": details},
    })


# Действующие камеры профиля и места: место устройства — само устройство
def _config_cameras() -> tuple[str, dict[str, dict], dict[str, str]]:
    eff = get_store().effective()
    if not eff["profile"]:
        raise HTTPException(status_code=409, detail="Нет загруженного профиля конфигурации")
    cameras = {key: e["body"] for key, e in eff["entities"].get("camera", {}).items()}
    places = {key: key for key in eff["entities"].get("place", {})}
    return eff["profile"]["id"], cameras, places


def _place_name(place: str) -> str:
    entity = get_store().effective()["entities"].get("place", {}).get(place)
    return (entity or {}).get("body", {}).get("name") or place


async def _apply(saved: str) -> JSONResponse:
    if error := await config_sync.push_checked():
        return _error(502, "Сохранено в профиле, но устройство не применило изменения", error)
    return JSONResponse(content={"data": {"result": "success", "details": saved}, "meta": None, "error": None})


@router.post("/cameras", dependencies=ADMIN)
async def create_camera(request: Request, device: str, replaces: Optional[str] = None):
    """Новая камера на месте устройства; её id и адрес не должны быть заняты."""
    target = registry.get(device)
    if not target:
        raise HTTPException(status_code=404, detail="Устройство не найдено")
    if registry.is_foreign(device):
        raise HTTPException(status_code=409, detail=owned_text(registry.owner(device)))

    body = await request.body()
    try:
        camera = json.loads(body)
        camera_id = str(camera.get("id") or "")
    except (ValueError, AttributeError):
        raise HTTPException(status_code=400, detail="Неверные данные камеры")

    if not camera_id.startswith(PROBE_PREFIX):
        return await _save_camera(camera, camera_id, device, replaces)

    url = f"http://{target['ip']}:{settings.DEVICE_MC_PORT}/camera"
    try:
        upstream = await registry.client.post(
            url, content=body, headers={"Content-Type": "application/json"}, timeout=60.0
        )
    except httpx.HTTPError as e:
        logger.warning(f"Probe camera on {device} failed: {e!r}")
        timeout = isinstance(e, httpx.TimeoutException)
        raise HTTPException(status_code=502, detail="Устройство не ответило вовремя" if timeout else "Нет связи с устройством")
    return Response(
        content=upstream.content,
        status_code=upstream.status_code,
        media_type=upstream.headers.get("content-type"),
    )


async def _save_camera(camera: dict, camera_id: str, device: str, replaces: Optional[str]) -> JSONResponse:
    profile_id, cameras, places = _config_cameras()
    place = places.get(device)
    if not place:
        return _error(409, "Устройство не используется загруженным профилем", _device_name(device))
    try:
        entry = camera_entry(camera, place)
    except ValueError as e:
        return _error(400, "Неверные данные камеры", str(e))

    # Заменяемая камера (перенос или смена id) в проверках не участвует
    replaced_device, _, replaced_id = (replaces or "").partition(":")
    others = {key: body for key, body in cameras.items() if key not in (camera_id, replaced_id)}
    if camera_id in cameras and camera_id != replaced_id:
        logger.warning(f"Camera id={camera_id} rejected for {place}: already in the profile")
        return _error(409, "Камера с таким id уже есть на устройстве", _place_name(cameras[camera_id].get("place")))
    address = _address(entry["camera"], entry["place"])
    same = [key for key, body in others.items() if _address(body["camera"], body.get("place", "")) == address]
    if same:
        logger.warning(f"Camera {':'.join(address)} rejected for {place}: added as {same[0]}")
        return _error(409, "Камера уже добавлена", f"{same[0]} · {_place_name(cameras[same[0]].get('place'))}")

    store = get_store()
    store.put(profile_id, "camera", camera_id, entry)
    # Смена id убирает прежнюю камеру, только если она стояла на месте того же устройства
    if replaced_id and replaced_id != camera_id and cameras.get(replaced_id, {}).get("place") == places.get(replaced_device):
        store.remove(profile_id, "camera", replaced_id)
    return await _apply(f"Camera {camera_id} saved")


@router.patch("/cameras/{camera_id}", dependencies=ADMIN)
async def patch_camera(camera_id: str, request: Request):
    profile_id, cameras, _ = _config_cameras()
    if camera_id not in cameras:
        return _error(404, "Камера не найдена", camera_id)
    try:
        entry = patched_entry(cameras[camera_id], json.loads(await request.body()))
    except ValueError as e:
        return _error(400, "Неверные данные камеры", str(e))
    others = {key: body for key, body in cameras.items() if key != camera_id}
    address = _address(entry["camera"], entry["place"])
    same = [key for key, body in others.items() if _address(body["camera"], body.get("place", "")) == address]
    if same:
        return _error(409, "Камера уже добавлена", f"{same[0]} · {_place_name(cameras[same[0]].get('place'))}")
    get_store().put(profile_id, "camera", camera_id, entry)
    return await _apply(f"Camera {camera_id} updated")


@router.delete("/cameras/{camera_id}", dependencies=ADMIN)
async def delete_camera(camera_id: str, device: Optional[str] = None):
    profile_id, cameras, places = _config_cameras()
    if camera_id not in cameras:
        return _error(404, "Камера не найдена", camera_id)
    # Камера с тем же id на другом устройстве — не та, что в профиле
    if device and cameras[camera_id].get("place") != places.get(device):
        return _error(409, "Камера стоит на другом устройстве", _place_name(cameras[camera_id].get("place")))
    get_store().remove(profile_id, "camera", camera_id)
    return await _apply(f"Camera {camera_id} deleted")


@router.get("/recordings", dependencies=PUBLIC)
async def aggregate_recordings():
    """Записи со всех устройств; device_map говорит, чей storage у камеры."""

    async def fetch_recordings(device: dict) -> tuple[dict, dict]:
        url = f"http://{device['ip']}:{settings.DEVICE_STORAGE_PORT}/api/recordings"
        try:
            response = await registry.client.get(url)
            response.raise_for_status()
            return device, response.json().get("recordings", {})
        except (httpx.HTTPError, ValueError) as e:
            logger.debug(f"Recordings fetch from {device['id']} failed: {e}")
            return device, {}

    devices = registry.snapshot()
    results = await asyncio.gather(*(fetch_recordings(d) for d in devices))

    recordings: dict[str, list] = {}
    device_map: dict[str, str] = {}
    for device, items in results:
        for camera_name, files in items.items():
            if camera_name in recordings:
                logger.warning(f"Duplicate recordings for camera={camera_name} on {device['id']}")
                continue
            recordings[camera_name] = files
            device_map[camera_name] = device["id"]

    return {"recordings": recordings, "device_map": device_map}


@router.get("/streams", dependencies=PUBLIC)
async def aggregate_streams():
    """Виртуальные потоки (birdview, neural) со всех устройств."""
    devices = registry.snapshot()
    results = await asyncio.gather(*(_fetch_data(d, "/streams") for d in devices))

    streams: list[dict] = []
    for device, data in results:
        if isinstance(data, list):
            streams.extend(_tag(item, device) for item in data)

    return {"data": streams}


async def _neural_status(device: dict) -> dict:
    """Слоты техзрения устройства: ok — ответило, no_module — 404, offline — нет ответа."""
    entry = {"device_id": device["id"], "device_name": device["name"], "state": "offline", "slots": None}
    # Поллер уже видел устройство не в сети — тайм-аут не ждём
    if device["status"] == "offline":
        return entry
    url = f"http://{device['ip']}:{settings.DEVICE_MC_PORT}/neural/status"
    try:
        response = await registry.client.get(url)
        if response.status_code == 404:
            return {**entry, "state": "no_module"}
        response.raise_for_status()
        return {**entry, "state": "ok", "slots": response.json().get("data") or []}
    except (httpx.HTTPError, ValueError) as e:
        logger.debug(f"Fetch /neural/status from {device['id']} failed: {e}")
        return entry


@router.get("/neural/status", dependencies=PUBLIC)
async def aggregate_neural_status():
    """Статус слотов со всех устройств с модулем neural по последнему известному списку модулей."""
    devices = [d for d in registry.snapshot() if "neural" in (d.get("modules") or [])]
    return {"data": {"devices": list(await asyncio.gather(*(_neural_status(d) for d in devices)))}}


# Число слотов, работающих и с ошибкой на устройстве; state — как у _neural_status
async def _neural_summary(device: dict) -> dict:
    if device["status"] == "offline":
        return {"state": "offline"}
    url = f"http://{device['ip']}:{settings.DEVICE_MC_PORT}/neural/summary"
    try:
        response = await registry.client.get(url)
        # media-center без /neural/summary: сводка по полному статусу
        if response.status_code == 404:
            entry = await _neural_status(device)
            slots = entry["slots"] or []
            return {
                "state": entry["state"],
                "slots": len(slots),
                "running": sum(1 for s in slots if s.get("running")),
                "failed": sum(1 for s in slots if s.get("code", 0) != 0),
            }
        response.raise_for_status()
        return {"state": "ok", **(response.json().get("data") or {})}
    except (httpx.HTTPError, ValueError) as e:
        logger.debug(f"Fetch /neural/summary from {device['id']} failed: {e}")
        return {"state": "offline"}


@router.get("/neural/summary", dependencies=PUBLIC)
async def aggregate_neural_summary():
    """Сводка слотов техзрения по всем устройствам с модулем neural для плитки главной."""
    devices = [d for d in registry.snapshot() if "neural" in (d.get("modules") or [])]
    entries = await asyncio.gather(*(_neural_summary(d) for d in devices))
    ok = [e for e in entries if e["state"] == "ok"]
    return {"data": {
        "devices": len(entries),
        "ok": len(ok),
        "slots": sum(e.get("slots", 0) for e in ok),
        "running": sum(e.get("running", 0) for e in ok),
        "failed": sum(e.get("failed", 0) for e in ok),
        "offline": sum(1 for e in entries if e["state"] == "offline"),
        "missing": sum(1 for e in entries if e["state"] == "no_module"),
    }}
