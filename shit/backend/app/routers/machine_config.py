import asyncio
import json
import logging
import ipaddress
import math
import re
import shutil
import tempfile
import zipfile
from pathlib import Path
from typing import Any, Literal, Optional

import httpx
from fastapi import APIRouter, Body, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field, StrictInt
from starlette.background import BackgroundTask

from app.config import settings
from app.services import system_update
from app.services.config_bundle import export_profile, inspect_profile, load_profile, model_info
from app.services.config_cameras import v4l2_entry
from app.services.config_import import import_backups
from app.services.config_merge import merge, only_weights
from app.services.config_neural import model_name, zones_error
from app.services.config_pull import board_diff
from app.services.config_store import KINDS, PLACE_MODULES, PLACED_KINDS, ConfigError, digest, get_store, nest, used_places
from app.services.config_sync import sync
from app.services.devices import registry
from app.services import remote_card
from app.services.lifecycle import lifecycle
from app.services.runtime_state import runtime_state
from app.routers.configurations import _master
from app.services.access import ADMIN, ADMIN_OR_SERVICE

router = APIRouter()
logger = logging.getLogger(__name__)

PROFILE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
# Ядра профиля: интеграция АС КРСПС шлюза; пусто — свободная, без АС КРСПС
CORES = ("rsm-2000", "kzt", "iskra", "")
# Что копия переносит в профиль другого ядра; правила, интеграция и машина берутся по новому ядру
CORE_FREE_KINDS = (
    "place", "camera", "neural_config", "video_stream", "neural_slot", "tracker_defaults",
    "calibration", "correction_link", "preset", "projection", "surround_output", "layout", "camera_layout",
)
LABEL_MAX = 120
TRANSLIT = dict(zip(
    "абвгдеёжзийклмнопрстуфхцчшщъыьэюя",
    ["a", "b", "v", "g", "d", "e", "e", "zh", "z", "i", "y", "k", "l", "m", "n", "o", "p", "r", "s", "t", "u",
     "f", "h", "ts", "ch", "sh", "sch", "", "y", "", "e", "yu", "ya"],
))


class EntityRef(BaseModel):
    kind: str
    key: str


class Guard(BaseModel):
    context: str
    revision: str


class SelectVersion(BaseModel):
    version_id: int
    # Несохранённые изменения перед откатом: сохранить версией или отбросить
    unsaved: Optional[Literal["save", "discard"]] = None
    label: str = ""


class SetActive(BaseModel):
    profile_id: str


class MergeVersion(BaseModel):
    # Версия ревизии сервера и версия ревизии, на которой основан профиль; без базы — замена, как прежде
    version_id: int
    base_version_id: Optional[int] = None
    label: str = ""
    unsaved_label: str = ""
    dry_run: bool = False


class Weights(BaseModel):
    file: str
    sha256: str


class DeriveWeights(BaseModel):
    base_version_id: int
    weights: dict[str, Weights]
    label: str = ""


class RecoverTransition(BaseModel):
    transition_id: str
    profile_id: Optional[str] = None


class Change(EntityRef):
    body: Optional[dict] = None
    reset: bool = False


class SaveChanges(Guard):
    changes: list[Change]


class SaveVersion(Guard):
    label: str = ""


class NewProfile(BaseModel):
    name: str
    core: str
    # Профиль, рабочее состояние которого копируется; пусто — пустой профиль
    copy_from: Optional[str] = None


class MachineCard(BaseModel):
    series: str = Field("", max_length=64)
    serial: str = Field("", max_length=32)
    imei: str = ""
    tz_offset_min: StrictInt = Field(180, ge=-720, le=840)


def _library_snapshot(profile_id: str) -> dict:
    store = get_store()
    with store.transaction():
        effective = store.effective(profile_id)
        profile = store.profile(profile_id)
        base = nest(store.version_entities(profile["version_id"]))
        return {
            **effective, "base": base, "version": store.version(profile["version_id"]),
            "context": store.context(), "revision": digest({"base": base, "effective": effective}),
            "assets": store.assets(),
        }


def _guard(request: Guard, snapshot: dict) -> None:
    if request.context != snapshot["context"] or request.revision != snapshot["revision"]:
        raise HTTPException(409, "Profile changed; reload before saving")


def _fail(e: Exception) -> HTTPException:
    message = str(e)
    return HTTPException(status_code=404 if "not found" in message else 409, detail=message)


def _profile_or_active(profile_id: Optional[str]) -> str:
    profile_id = profile_id or get_store().active_profile()
    if not profile_id:
        raise HTTPException(status_code=409, detail="no active profile")
    return profile_id


def _check_kind(kind: str) -> None:
    if kind not in KINDS:
        raise HTTPException(status_code=400, detail=f"unknown kind {kind!r}")


def _spool(upload: UploadFile, folder: str) -> Path:
    path = Path(folder) / Path(upload.filename or "upload").name
    with open(path, "wb") as dst:
        shutil.copyfileobj(upload.file, dst, 1 << 20)
    return path


def _label(text: str) -> str:
    return text.strip()[:LABEL_MAX]


@router.get("/config/profiles", dependencies=ADMIN)
def list_profiles():
    return {"active": get_store().active_profile(), "profiles": get_store().profiles()}


@router.get("/config/profiles/{profile_id}/workspace", dependencies=ADMIN)
async def profile_workspace(profile_id: str):
    try:
        result = _library_snapshot(profile_id)
    except ConfigError as error:
        raise _fail(error)
    integrations = {
        result["entities"].get("machine", {}).get("settings", {}).get("body", {}).get("active_integration"),
        result["base"].get("machine", {}).get("settings", {}).get("active_integration"),
    } - {None, ""}

    async def defaults(integration):
        try:
            return integration, (await _master("GET", f"/rules/{integration}"))["defaults"]
        except HTTPException:
            return integration, None

    result["rules_defaults"] = {key: value for key, value in await asyncio.gather(*(defaults(key) for key in integrations)) if value is not None}
    result["machine_card"] = {**get_store().machine_card(), "remote": remote_card.view()}
    return result


def _validate_change(change: Change, current: dict, snapshot: dict) -> None:
    body = change.body
    if change.reset:
        return
    if body is None:
        raise HTTPException(422, "Entity body must be an object")
    # Правка не заводит в профиль новое устройство: сущность стоит на устройстве профиля
    if change.kind in PLACED_KINDS and body.get("place") is not None and body["place"] not in snapshot["entities"].get("place", {}):
        raise HTTPException(422, "Entity must stay on a device of the profile")

    def number(value, low, high, integer=False):
        return type(value) in (int, float) and math.isfinite(value) and low <= value <= high and (not integer or type(value) is int)

    def object_field(source, key):
        value = source.get(key, {})
        if not isinstance(value, dict):
            raise HTTPException(422, f"{key} must be an object")
        return value

    if change.kind == "machine":
        if change.key != "settings":
            raise HTTPException(422, "Unknown machine entity")
        if body.get("active_integration") != current.get("active_integration"):
            raise HTTPException(409, "Use the profile lifecycle to change integration")
    elif change.kind == "camera":
        camera = object_field(body, "camera")
        object_field(body, "streams")
        if camera.get("source") == "v4l2":
            try:
                v4l2_entry(camera.get("v4l2"))
            except ValueError as error:
                raise HTTPException(422, str(error))
        else:
            try:
                ipaddress.IPv4Address(camera.get("ip_adress", ""))
            except ipaddress.AddressValueError:
                raise HTTPException(422, "Camera address must be IPv4")
            port = camera.get("port")
            if isinstance(port, str) and port.isascii() and port.isdigit():
                port = int(port)
            if not number(port, 1, 65535, True):
                raise HTTPException(422, "Camera port must be an integer in 1..65535")
    elif change.kind in ("video_stream", "neural_slot"):
        for key in ("width", "height") if change.kind == "video_stream" else ("fps",):
            if not number(body.get(key), 1, 16384 if key != "fps" else 240, key != "fps"):
                raise HTTPException(422, f"Invalid {change.kind}.{key}")
    elif change.kind == "neural_config":
        for key, value in object_field(body, "thresholds").items():
            if key in ("confidence", "nms") and not number(value, 0, 1):
                raise HTTPException(422, f"Invalid threshold {key}")
        tracker = body.get("tracker")
        current_tracker = current.get("tracker")
        supported = {"iou", "kalman_iou", current_tracker.get("type") if isinstance(current_tracker, dict) else None}
        if tracker is not None and (not isinstance(tracker, dict) or tracker.get("type") not in supported):
            raise HTTPException(422, "Unknown tracker type")
        if error := zones_error(body):
            raise HTTPException(422, error)
    elif change.kind == "surround_output":
        for config in object_field(body, "configs").values():
            if not isinstance(config, dict):
                raise HTTPException(422, "Output configuration must be an object")
            for key in ("fps", "width", "height"):
                if key in config and not number(config[key], 1, 240 if key == "fps" else 16384, key != "fps"):
                    raise HTTPException(422, f"Invalid surround output {key}")
    elif change.kind == "projection":
        for mode in ("top", "surround"):
            resolution = object_field(object_field(body, mode), "resolution")
            if any(not number(value, 1, 16384, True) for key, value in resolution.items() if key in ("width", "height")):
                raise HTTPException(422, "Invalid render resolution")
    elif change.kind == "place":
        # Место — устройство профиля; профиль выключает модули, которые устройство умеет, и помнит имя устройства
        if change.key not in snapshot["entities"].get("place", {}):
            raise HTTPException(422, "Place must be a device of the profile")
        off = body.get("off")
        if not {"off"} <= set(body) <= {"off", "name"} or not isinstance(body.get("name", ""), str) or not isinstance(off, list) \
                or len(set(map(str, off))) != len(off) or any(module not in PLACE_MODULES for module in off):
            raise HTTPException(422, "Place body must be {off: [modules of neural and birdview], name?}")
    elif change.kind == "camera_layout":
        # Раскладка в профиле одна; склейки проверяет мастер обнаружений при применении
        if change.key != "main":
            raise HTTPException(422, "Camera layout key must be main")
        object_field(body, "screens")
        if not isinstance(body.get("links", []), list):
            raise HTTPException(422, "links must be a list")
    elif change.kind != "rules":
        raise HTTPException(422, "Entity is edited in its module")


# Модули мест решают, что запускается на платах: их смена у загруженного профиля — переход
def _places_moved(changes: list[Change], snapshot: dict) -> bool:
    for change in changes:
        if change.kind != "place":
            continue
        place = snapshot["entities"].get("place", {}).get(change.key, {}).get("body", {})
        off = (snapshot["base"].get("place", {}).get(change.key) or {} if change.reset else change.body or {}).get("off") or []
        if [module for module in place.get("available", []) if module not in off] != place.get("modules"):
            return True
    return False


@router.put("/config/profiles/{profile_id}/changes", dependencies=ADMIN)
async def save_changes(profile_id: str, request: SaveChanges):
    store = get_store()
    try:
        snapshot = _library_snapshot(profile_id)
        _guard(request, snapshot)
        seen = set()
        for change in request.changes:
            _check_kind(change.kind)
            ref = (change.kind, change.key)
            if ref in seen:
                raise HTTPException(422, "Duplicate entity change")
            seen.add(ref)
            current = snapshot["entities"].get(change.kind, {}).get(change.key, {}).get("body", {})
            _validate_change(change, current, snapshot)
            if change.kind == "rules" and not change.reset:
                if change.key not in snapshot["entities"].get("integration", {}):
                    raise HTTPException(422, "Unknown integration")
                change.body = await _master("POST", f"/rules/{change.key}/validate", change.body)

        def apply() -> None:
            latest = _library_snapshot(profile_id)
            if request.context != latest["context"] or request.revision != latest["revision"]:
                raise HTTPException(409, "Profile changed during validation; reload before saving")
            before = {(item["kind"], item["key"], item.get("field"), item.get("ref")) for item in latest["broken"]}
            for change in request.changes:
                if change.reset:
                    if change.kind == "machine" and change.key == "settings":
                        target = latest["base"].get("machine", {}).get("settings", {})
                        current = latest["entities"].get("machine", {}).get("settings", {}).get("body", {})
                        if target.get("active_integration") != current.get("active_integration"):
                            raise HTTPException(409, "Use the profile lifecycle to reset integration")
                    store.reset(profile_id, change.kind, change.key)
                elif change.kind == "place":
                    working = store.working(profile_id)
                    held = used_places(nest({ref: body for ref, body in working.items() if ref != ("place", change.key)}))
                    if not change.body["off"] and change.key not in latest["base"].get("place", {}) and change.key in held:
                        # Все модули включены, а устройство в профиле по своим сущностям: отдельной записи не нужно
                        store.reset(profile_id, change.kind, change.key)
                    else:
                        # Запись места держит устройство в профиле и помнит его имя
                        name = (working.get(("place", change.key)) or {}).get("name")
                        store.put(profile_id, change.kind, change.key, {**({"name": name} if name else {}), **change.body})
                else:
                    store.put(profile_id, change.kind, change.key, change.body)
            result = _library_snapshot(profile_id)
            for item in result["broken"]:
                ref = (item["kind"], item["key"], item.get("field"), item.get("ref"))
                if ref not in before:
                    raise HTTPException(422, f"New broken reference: {item}")

        active = profile_id == store.active_profile()
        if active and _places_moved(request.changes, snapshot):
            await lifecycle.switch(profile_id, edit=apply)
            return {"snapshot": _library_snapshot(profile_id), "application_error": None}
        with store.transaction():
            apply()
        error = await sync.push_checked() if active and request.changes else None
        return {"snapshot": _library_snapshot(profile_id), "application_error": error}
    except ConfigError as error:
        raise _fail(error)


@router.get("/config/profiles/{profile_id}/board-diff", dependencies=ADMIN)
async def profile_board_diff(profile_id: str):
    """Differences between the configuration applied on the boards and the working state of the profile."""
    store = get_store()
    try:
        snapshot = _library_snapshot(profile_id)
    except ConfigError as error:
        raise _fail(error)
    if profile_id != store.active_profile() or (store.profile_transition() or {}).get("phase", "complete") != "complete":
        raise HTTPException(409, "Only the loaded profile can be compared with its boards")
    result = await board_diff(snapshot, sync.client)
    return {**result, "context": snapshot["context"], "revision": snapshot["revision"]}


@router.post("/config/profiles/{profile_id}/pull", dependencies=ADMIN)
async def pull_profile(profile_id: str, request: SaveVersion):
    """Writes the configuration of the boards into the working state and saves it as a new version."""
    store = get_store()
    try:
        snapshot = _library_snapshot(profile_id)
        _guard(request, snapshot)
        if profile_id != store.active_profile() or (store.profile_transition() or {}).get("phase", "complete") != "complete":
            raise HTTPException(409, "Only the loaded profile can be updated from its boards")
        diff = await board_diff(snapshot, sync.client)
        failed = [device for device in diff["devices"] if device["state"] == "error"]
        if diff["devices"] and len(failed) == len(diff["devices"]):
            raise HTTPException(502, f"Devices did not answer: {failed[0]['device_id']}: {failed[0]['error']}")
        changes: dict[tuple[str, str], Change] = {}
        for item in diff["items"]:
            change = Change(kind=item["kind"], key=item["key"], body=item["body"])
            _validate_change(change, snapshot["entities"].get(item["kind"], {}).get(item["key"], {}).get("body", {}), snapshot)
            changes.setdefault((item["kind"], item["key"]), change)
        with store.transaction():
            _guard(request, _library_snapshot(profile_id))
            for change in changes.values():
                store.put(profile_id, change.kind, change.key, change.body)
            if not store.changes(profile_id):
                raise HTTPException(409, "Profile already matches its boards")
            version = store.save_version(profile_id, _label(request.label) or "с устройств")
        error = await sync.push_checked()
        return {"version": version, "pulled": len(changes), "snapshot": _library_snapshot(profile_id), "application_error": error}
    except ConfigError as error:
        raise _fail(error)


@router.post("/config/profiles/{profile_id}/versions", dependencies=ADMIN)
def save_profile_version(profile_id: str, request: SaveVersion):
    """Saves the working state of the profile as a new selected version."""
    store = get_store()
    try:
        with store.transaction():
            _guard(request, _library_snapshot(profile_id))
            if not store.changes(profile_id):
                raise HTTPException(409, "Profile has no changes after its version")
            version = store.save_version(profile_id, _label(request.label))
        return {"version": version, "snapshot": _library_snapshot(profile_id)}
    except ConfigError as error:
        raise _fail(error)


async def _integration_defaults(core: str) -> dict:
    package = {"revision": "defaults", "active": core, "integrations": {}}
    try:
        async with httpx.AsyncClient(timeout=settings.GATEWAY_TIMEOUT) as client:
            response = await client.post(settings.GATEWAY_URL.rstrip("/") + "/config/validate", json=package)
            response.raise_for_status()
            return response.json()["integrations"][core]
    except (httpx.HTTPError, KeyError, ValueError) as error:
        logger.warning(f"Integration defaults of {core} unavailable: {error}")
        raise HTTPException(503, "Gateway is unavailable: integration defaults cannot be taken")


def _new_profile_id(name: str, taken: set[str]) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", "".join(TRANSLIT.get(char, char) for char in name.lower())).strip("-")[:56] or "profile"
    profile_id, number = slug, 2
    while profile_id in taken:
        profile_id, number = f"{slug}-{number}", number + 1
    return profile_id


@router.post("/config/profiles", dependencies=ADMIN)
async def create_profile(body: NewProfile):
    """New profile on a fixed core: empty or a copy of another profile; loaded right after creation."""
    name = body.name.strip()
    if not name or len(name) > 64:
        raise HTTPException(422, "Profile name must be a non-empty string up to 64 characters")
    if body.core not in CORES:
        raise HTTPException(422, "Unknown profile core")
    store = get_store()
    try:
        source = store.working(body.copy_from) if body.copy_from else {}
        source_name = store.profile(body.copy_from)["name"] if body.copy_from else ""
    except ConfigError as error:
        raise _fail(error)
    if body.copy_from and (source.get(("machine", "settings")) or {}).get("active_integration", "") == body.core:
        entities = dict(source)
    else:
        entities = {ref: value for ref, value in source.items() if ref[0] in CORE_FREE_KINDS}
        entities[("machine", "settings")] = {"active_integration": body.core}
        if body.core:
            entities[("integration", body.core)] = await _integration_defaults(body.core)
    if not body.copy_from:
        # Пустой профиль использует все устройства машины, кроме плат под другим мастером
        for device in registry.snapshot():
            entities[("place", device["id"])] = {"off": [], "name": device.get("name") or device["id"]}
    profile_id = _new_profile_id(name, {profile["id"] for profile in store.profiles()})
    try:
        store.create_version(profile_id, name, entities, label=f"копия «{source_name}»" if body.copy_from else "новый профиль")
    except ConfigError as error:
        raise _fail(error)
    try:
        return {"profile_id": profile_id, "transition": await lifecycle.switch(profile_id), "error": None}
    except ConfigError as error:
        return {"profile_id": profile_id, "transition": None, "error": str(error)}


@router.get("/config/machine-card", dependencies=ADMIN)
def machine_card():
    # remote — карточка под сервером парка (ADR 0009): агент передаёт запрос на смену карточки серверу
    return {**get_store().machine_card(), "remote": remote_card.view()}


@router.put("/config/machine-card", dependencies=ADMIN)
async def save_machine_card(body: MachineCard):
    """Machine card is one per machine and shared by all profiles; the time zone goes to the gateway.
    On a machine bound to the fleet server the type, number and IMEI change only through the server: the edit is kept as a
    request and the previous values stay in force until the server accepts it."""
    if body.imei and not re.fullmatch(r"\d{15}", body.imei):
        raise HTTPException(422, "Machine IMEI must be 15 digits")
    store = get_store()
    before = store.machine_card()
    wanted = {"series": body.series.strip(), "serial": body.serial.strip(), "imei": body.imei}
    if remote_card.managed():
        if any(wanted[key] != before[key] for key in remote_card.FIELDS):
            remote_card.save_request(wanted)
        else:
            remote_card.cancel_request()
        wanted = {key: before[key] for key in remote_card.FIELDS}
    store.set_machine_card({**wanted, "tz_offset_min": body.tz_offset_min})
    error = None
    if store.active_profile() and before["tz_offset_min"] != body.tz_offset_min:
        try:
            error = await sync.push_checked()
        except RuntimeError:
            # Идёт переход: шлюз получит пояс после него
            error = None
    return {"card": {**store.machine_card(), "remote": remote_card.view()}, "application_error": error}


@router.post("/config/import", dependencies=ADMIN)
async def import_backup(
    files: list[UploadFile] = File(...),
    profile_id: str = Form(...),
    name: str = Form(...),
    activate: bool = Form(False),
):
    if not PROFILE_ID_RE.match(profile_id):
        raise HTTPException(status_code=400, detail="profile_id must match [a-z0-9][a-z0-9_-]{0,63}")
    store = get_store()
    with tempfile.TemporaryDirectory() as tmp:
        try:
            result = import_backups(store, [_spool(f, tmp) for f in files])
        except (ValueError, OSError) as e:
            raise HTTPException(status_code=400, detail=f"backup import failed: {e}")
    try:
        # Новый профиль сразу на этой версии; у существующего она добавляется в версии
        version = store.create_version(profile_id, name, result["entities"], label="резервная копия", select=False)
        if activate or not store.active_profile():
            await lifecycle.switch(profile_id)
    except ConfigError as e:
        raise _fail(e)
    logger.info(f"Imported {len(result['entities'])} entities into {profile_id} v{version['number']}")
    return {
        "profile_id": profile_id, "version": version, "places": result["places"],
        "collisions": result["collisions"], "warnings": result["warnings"],
        "broken": store.effective(profile_id)["broken"],
    }


@router.get("/config/profiles/{profile_id}/export", dependencies=ADMIN)
async def export(profile_id: str, version_id: Optional[int] = Query(None)):
    # Версия системы этой машины — наименьшая, на которой профиль работает (C4, «Допустимые версии профиля»)
    system = await system_update.system_version()
    try:
        path, filename = await asyncio.to_thread(export_profile, get_store(), profile_id, version_id, system)
    except ConfigError as e:
        raise _fail(e)
    return FileResponse(
        path, filename=filename, media_type="application/zip",
        background=BackgroundTask(path.unlink, missing_ok=True),
    )


@router.post("/config/load/inspect", dependencies=ADMIN)
async def inspect_load(file: UploadFile = File(...)):
    """Profile file before loading: its profile, version, core and places to map onto this machine's devices."""
    with tempfile.TemporaryDirectory() as tmp:
        try:
            return inspect_profile(get_store(), _spool(file, tmp))
        except (ConfigError, ValueError, KeyError, OSError, zipfile.BadZipFile) as e:
            raise HTTPException(status_code=400, detail=f"profile file is unreadable: {e}")


@router.post("/config/load", dependencies=ADMIN)
async def load(file: UploadFile = File(...), places: str = Form("{}")):
    """Profile file becomes a version: a new profile, or a version of an existing one that is not selected."""
    try:
        mapping = json.loads(places)
    except ValueError:
        raise HTTPException(422, "places must be a JSON object")
    if not isinstance(mapping, dict) or any(not isinstance(value, str) for value in mapping.values()):
        raise HTTPException(422, "places must map file places to device ids")
    mapping = {key: value for key, value in mapping.items() if value}
    if any(not registry.get(value) or registry.is_foreign(value) for value in mapping.values()) or len(set(mapping.values())) != len(mapping):
        raise HTTPException(422, "Every file place must go to its own device of this machine")
    store = get_store()
    with tempfile.TemporaryDirectory() as tmp:
        try:
            result = load_profile(store, _spool(file, tmp), mapping, select=False)
        except (ConfigError, ValueError, KeyError, OSError, zipfile.BadZipFile) as e:
            raise HTTPException(status_code=400, detail=f"profile load failed: {e}")
    profile = store.profile(result["profile"]["id"])
    return {**result, "selected": profile["version_id"] == result["version"]["id"], "broken": store.effective(profile["id"])["broken"]}


@router.post("/config/profiles/{profile_id}/select", dependencies=ADMIN)
async def select_version(profile_id: str, body: SelectVersion):
    """Rollback: the working state becomes the version; unsaved changes are saved as a version or discarded first."""
    store = get_store()

    def edit() -> None:
        if store.changes(profile_id):
            if body.unsaved == "save":
                store.save_version(profile_id, _label(body.label))
            elif body.unsaved != "discard":
                raise ConfigError("Profile has unsaved changes: save or discard them before rollback")
        store.rollback(profile_id, body.version_id)

    try:
        if store.profile(profile_id)["version_id"] == body.version_id and not store.changes(profile_id):
            return {"ok": True}
        if store.active_profile() == profile_id:
            transition = await lifecycle.switch(profile_id, edit=edit)
            return {"ok": transition["phase"] == "complete", "transition": transition}
        with store.transaction():
            edit()
    except ConfigError as e:
        raise _fail(e)
    return {"ok": True}


@router.post("/config/profiles/{profile_id}/merge", dependencies=ADMIN)
async def merge_version(profile_id: str, body: MergeVersion):
    """Server revision onto the profile (C4): its version is merged with the working state from the base revision version.
    A conflict changes nothing (409 with the entities). Unsaved changes are saved as a version first; the result becomes the
    selected version. The loaded profile that differs only in neural weights is pushed to the boards without a transition."""
    store = get_store()
    try:
        for version_id in (body.version_id, body.base_version_id):
            if version_id is not None and store.version(version_id)["profile_id"] != profile_id:
                raise ConfigError(f"version {version_id} of {profile_id!r} not found")
        local = store.working(profile_id)
        theirs = store.version_entities(body.version_id)
        merged, conflicts = (theirs, []) if body.base_version_id is None else merge(store.version_entities(body.base_version_id), local, theirs)
        if conflicts:
            return JSONResponse(status_code=409, content={"conflicts": [{"kind": kind, "key": key} for kind, key in conflicts]})
        active = store.active_profile() == profile_id
        soft = only_weights(local, merged)
        if body.dry_run:
            return {"conflicts": [], "soft": soft}
        result: dict = {}

        def edit() -> None:
            if store.changes(profile_id):
                store.save_version(profile_id, _label(body.unsaved_label))
            version = store.create_version(profile_id, store.profile(profile_id)["name"], merged, label=_label(body.label), select=False)
            store.rollback(profile_id, version["id"])
            result["version"] = version

        if active and not soft:
            transition = await lifecycle.switch(profile_id, edit=edit)
            return {"ok": transition["phase"] == "complete", "soft": False, "version": result.get("version"), "transition": transition}
        with store.transaction():
            edit()
        error = await sync.push_checked() if active else None
        return {"ok": True, "soft": soft, "version": result["version"], "application_error": error}
    except ConfigError as e:
        raise _fail(e)


@router.post("/config/assets", dependencies=ADMIN)
async def upload_asset(file: UploadFile = File(...)):
    """Model file into the profile files by sha256 (weights of a server revision, C4); .rjdm is checked and described."""
    name = model_name(file.filename)
    if not name.endswith((".rknn", ".rjdm")):
        raise HTTPException(400, "file must be *.rknn or *.rjdm")
    with tempfile.TemporaryDirectory() as tmp:
        path = _spool(file, tmp)
        try:
            info = await asyncio.to_thread(model_info, path, name)
        except ValueError as e:
            raise HTTPException(400, f"invalid .rjdm: {e}")
        sha = await asyncio.to_thread(get_store().put_asset_file, path, name, info)
    return {"sha256": sha, "name": name, "size": get_store().assets([sha])[sha]["size"]}


@router.post("/config/profiles/{profile_id}/weights", dependencies=ADMIN)
def derive_weights(profile_id: str, body: DeriveWeights):
    """Version of a server revision that differs from its base revision only in neural weights (C4): the base version with
    the new model files; not selected."""
    store = get_store()
    try:
        if store.version(body.base_version_id)["profile_id"] != profile_id:
            raise ConfigError(f"version {body.base_version_id} of {profile_id!r} not found")
        entities = store.version_entities(body.base_version_id)
        known = store.assets([w.sha256 for w in body.weights.values()])
        for config_id, weights in body.weights.items():
            config = entities.get(("neural_config", config_id))
            if not isinstance(config, dict):
                raise HTTPException(422, f"configuration {config_id!r} is not in the base version")
            if weights.sha256 not in known or model_name(weights.file) != weights.file or not weights.file:
                raise HTTPException(422, f"model file {weights.file!r} of {config_id!r} is not loaded")
            entities[("neural_config", config_id)] = {**config, "model_file": weights.file, "_assets": {weights.file: weights.sha256}}
        version = store.create_version(profile_id, store.profile(profile_id)["name"], entities, label=_label(body.label), select=False)
    except ConfigError as e:
        raise _fail(e)
    return {"profile": {"id": profile_id}, "version": version}


@router.post("/config/active", dependencies=ADMIN)
async def set_active(body: SetActive):
    try:
        transition = await lifecycle.switch(body.profile_id)
    except ConfigError as e:
        raise _fail(e)
    return {"ok": transition["phase"] == "complete", "transition": transition}


@router.delete("/config/profiles/{profile_id}", dependencies=ADMIN)
def delete_profile(profile_id: str):
    try:
        get_store().delete_profile(profile_id)
    except ConfigError as e:
        raise _fail(e)
    return {"ok": True}


@router.delete("/config/profiles/{profile_id}/versions/{version_id}", dependencies=ADMIN)
def delete_version(profile_id: str, version_id: int):
    try:
        get_store().delete_version(profile_id, version_id)
    except ConfigError as e:
        raise _fail(e)
    return {"ok": True}


@router.get("/config/status", dependencies=ADMIN_OR_SERVICE)
def config_status():
    return {"devices": sync.status(), "transition": lifecycle.status(), "context": get_store().context()}


@router.get("/config/runtime", dependencies=ADMIN_OR_SERVICE)
async def config_runtime(boot: Optional[str] = Query(None), since: Optional[int] = Query(None), wait: float = Query(0, ge=0, le=25)):
    """Снимок состояния запуска: ответ ждёт изменения после since (при том же boot) до wait секунд."""
    return await runtime_state.wait(boot, since, wait)


@router.post("/config/transition/repair", dependencies=ADMIN)
async def repair_transition(body: RecoverTransition):
    try:
        return {"transition": await lifecycle.repair(body.transition_id)}
    except ConfigError as error:
        raise _fail(error)


@router.post("/config/transition/discard", dependencies=ADMIN)
async def discard_transition(body: RecoverTransition):
    """«Откатить изменения»: unsaved changes of the failed target are discarded and the profile is loaded from its version."""
    try:
        return {"transition": await lifecycle.discard(body.transition_id)}
    except ConfigError as error:
        raise _fail(error)


@router.post("/config/transition/retry", dependencies=ADMIN)
async def retry_transition(body: RecoverTransition):
    try:
        return {"transition": await lifecycle.retry(body.transition_id, body.profile_id)}
    except ConfigError as error:
        raise _fail(error)


@router.get("/config/effective", dependencies=ADMIN)
def effective(profile_id: Optional[str] = Query(None)):
    try:
        return get_store().effective(profile_id)
    except ConfigError as e:
        raise _fail(e)


@router.put("/config/entities/{kind}/{key:path}", dependencies=ADMIN)
async def put_entity(kind: str, key: str, body: Any = Body(...), profile_id: Optional[str] = Query(None)):
    _check_kind(kind)
    try:
        store = get_store()
        profile_id = _profile_or_active(profile_id)
        if kind == "machine" and key == "settings" and profile_id == store.active_profile() and not store.is_repairing(profile_id):
            current = store.effective()["entities"].get("machine", {}).get("settings", {}).get("body", {})
            if isinstance(body, dict) and current.get("active_integration") != body.get("active_integration"):
                transition = await lifecycle.switch(profile_id, edit=lambda: store.put(profile_id, kind, key, body))
                return {"state": "transition", "transition": transition}
        result = {"state": store.put(profile_id, kind, key, body)}
        if kind == "machine" and key == "settings" and profile_id == store.active_profile():
            error = await sync.push_checked()
            if error:
                raise HTTPException(502, f"Source saved; application failed: {error}")
        return result
    except ConfigError as e:
        raise _fail(e)


@router.delete("/config/entities/{kind}/{key:path}", dependencies=ADMIN)
async def remove_entity(kind: str, key: str, profile_id: Optional[str] = Query(None)):
    _check_kind(kind)
    try:
        store = get_store()
        profile_id = _profile_or_active(profile_id)
        machine = store.effective(profile_id)["entities"].get("machine", {}).get("settings", {}).get("body", {})
        if kind == "integration" and key == machine.get("active_integration"):
            raise ConfigError("Select another integration before removing the active integration")
        if kind == "machine" and key == "settings" and profile_id == store.active_profile() and machine.get("active_integration") and not store.is_repairing(profile_id):
            transition = await lifecycle.switch(profile_id, edit=lambda: store.remove(profile_id, kind, key))
            return {"state": "transition", "transition": transition}
        return {"state": store.remove(profile_id, kind, key)}
    except ConfigError as e:
        raise _fail(e)
