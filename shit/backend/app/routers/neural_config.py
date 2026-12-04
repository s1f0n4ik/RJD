import asyncio
import json
import logging
import tempfile
from pathlib import Path
from typing import Any, Optional

import httpx
from fastapi import APIRouter, HTTPException, Request

from app.config import settings
from app.services.config_neural import config_entry, model_name, slot_entries, stream_entry
from app.services.config_store import get_store
from app.services.config_sync import slot_enabled, sync as config_sync
from app.services.devices import registry
from app.services.model_package import asset_info, package_of, read_package
from app.services.access import ADMIN

router = APIRouter(dependencies=ADMIN)
logger = logging.getLogger(__name__)


# Профиль и тела действующей конфигурации
def _bodies() -> tuple[str, dict[str, dict[str, Any]]]:
    eff = get_store().effective()
    if not eff["profile"]:
        raise HTTPException(status_code=409, detail="No active configuration profile")
    return eff["profile"]["id"], {kind: {key: e["body"] for key, e in items.items()} for kind, items in eff["entities"].items()}


# Место с модулем neural: ключ места — id устройства
def _neural_place(bodies: dict[str, dict[str, Any]], place: str) -> str:
    if place not in bodies.get("place", {}):
        raise HTTPException(status_code=409, detail="Device is not a place of the active profile")
    if "neural" not in ((bodies.get("place", {}).get(place) or {}).get("modules") or []):
        raise HTTPException(status_code=409, detail=f"Place {place} has no neural module")
    return place


# Профиль, место устройства и тела действующей конфигурации
def _context(device: str) -> tuple[str, str, dict[str, dict[str, Any]]]:
    profile_id, bodies = _bodies()
    return profile_id, _neural_place(bodies, device), bodies


MODEL_SUFFIXES = (".rknn", ".rjdm")


# Модели библиотеки по имени файла; при совпадении имён — самая свежая
def _models() -> dict[str, str]:
    return {a["name"]: sha for sha, a in get_store().assets().items() if a["name"].endswith(MODEL_SUFFIXES)}


def _size_of(bodies: dict[str, dict[str, Any]]):
    infos = get_store().assets()

    def size_of(config_id: Optional[str]) -> Optional[tuple[int, int]]:
        cfg = bodies.get("neural_config", {}).get(config_id) if config_id else None
        if not cfg:
            return None
        sha = (cfg.get("_assets") or {}).get(cfg.get("model_file"))
        info = (infos.get(sha) or {}).get("info") or {}
        width, height = info.get("input_width"), info.get("input_height")
        if isinstance(width, int) and isinstance(height, int) and width > 0 and height > 0:
            return width, height
        return None

    return size_of


# Описание модели конфигурации: у .rjdm — из манифеста, у .rknn — прочитанное платой; не знаем — None
def _model_desc(cfg: dict, infos: dict[str, dict]) -> Optional[dict]:
    name = cfg.get("model_file") or ""
    info = (infos.get((cfg.get("_assets") or {}).get(name)) or {}).get("info") or {}
    width, height = info.get("input_width"), info.get("input_height")
    if not (isinstance(width, int) and isinstance(height, int) and width > 0 and height > 0):
        return None
    package = package_of(info)
    desc = {
        "file": name, "input_width": width, "input_height": height,
        "class_count": info.get("class_count") or 0, "quantized": bool(info.get("quantized")),
        "weight_bytes": info.get("weight_bytes") or 0,
        "layout": info.get("layout") or str((package or {}).get("output_layout") or "").upper(),
        "source": "package" if package else "board",
    }
    if (package or {}).get("version_date"):
        desc["version_date"] = package["version_date"]
    if info.get("board"):
        desc["board"] = info["board"]
    return desc


def _neural_devices(online: bool = True) -> list[dict]:
    return [d for d in registry.snapshot() if "neural" in (d.get("modules") or []) and (not online or d.get("status") == "online")]


# .rknn не описывает себя: описание берётся у платы, которая уже прочла модель, и запоминается в библиотеке
async def _learn_models(bodies: dict[str, dict[str, Any]]) -> None:
    store = get_store()
    infos = store.assets()
    unknown: dict[str, str] = {}
    for cfg in bodies.get("neural_config", {}).values():
        sha = (cfg.get("_assets") or {}).get(cfg.get("model_file"))
        if sha in infos and _model_desc(cfg, infos) is None:
            unknown[cfg["model_file"]] = sha
    if not unknown:
        return

    async def ask(device: dict) -> tuple[dict, list]:
        try:
            response = await registry.client.get(f"http://{device['ip']}:{settings.DEVICE_MC_PORT}/neural/configurations", timeout=3.0)
            response.raise_for_status()
            return device, (response.json().get("data") or {}).get("configurations") or []
        except (httpx.HTTPError, ValueError) as e:
            logger.debug(f"Model descriptions from {device['id']} unavailable: {e}")
            return device, []

    for device, items in await asyncio.gather(*(ask(d) for d in _neural_devices())):
        for item in items:
            model = item.get("model") if isinstance(item, dict) else None
            sha = unknown.get((model or {}).get("file"))
            if not sha or not isinstance(model.get("input_width"), int) or model["input_width"] <= 0:
                continue
            fields = ("input_width", "input_height", "class_count", "quantized", "weight_bytes", "layout")
            store.set_asset_info(sha, {**{k: model.get(k) for k in fields}, "board": device.get("name") or device["id"]})
            unknown.pop(model["file"])
            logger.info(f"Model {model['file']} described by {device['id']}")


# Конфигурация для интерфейса — как её отдавала плата: model_path — имя файла модели, model — описание
def _config_view(cfg: dict, infos: dict[str, dict]) -> dict:
    body = {k: v for k, v in cfg.items() if k not in ("model_file", "_assets")}
    body["model_path"] = cfg.get("model_file") or ""
    if model := _model_desc(cfg, infos):
        body["model"] = model
    return body


def _config(bodies: dict[str, dict[str, Any]], config_id: str) -> dict:
    cfg = bodies.get("neural_config", {}).get(config_id)
    if not cfg:
        raise HTTPException(status_code=404, detail=f"configuration '{config_id}' not found")
    return cfg


# Каталог моделей на устройстве: корень varan из его /system/info
def _models_dir(device: str) -> str:
    disks = ((registry.snapshot_one(device) or {}).get("telemetry") or {}).get("disks") or []
    root = next((d.get("path") for d in disks if d.get("label") == "varan_root"), "/var/lib/varan")
    return f"{root}/neural/models"


# Путь модели для интерфейса: без устройства — имя файла, как model_path конфигурации
def _model_path(name: str, device: Optional[str]) -> str:
    return f"{_models_dir(device)}/{name}" if device else name


async def _json(request: Request) -> Any:
    try:
        return json.loads(await request.body())
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid JSON body")


async def _apply(data: Any) -> dict:
    if error := await config_sync.push_checked():
        raise HTTPException(status_code=502, detail=f"Saved in the profile, but the device did not apply it: {error}")
    return {"data": data}


@router.get("/neural/models")
def list_models(device: Optional[str] = None):
    assets = get_store().assets()
    return {"data": sorted(
        ({"filename": name, "size": assets[sha]["size"], "path": _model_path(name, device), **_package_field(assets[sha])} for name, sha in _models().items()),
        key=lambda m: m["filename"],
    )}


# Описание из манифеста .rjdm; у голого .rknn поля нет
def _package_field(asset: dict) -> dict:
    package = package_of(asset.get("info"))
    return {"package": package} if package else {}


@router.post("/neural/models")
async def upload_model(request: Request, filename: str, device: Optional[str] = None):
    name = model_name(filename)
    if not name.endswith(MODEL_SUFFIXES):
        raise HTTPException(status_code=400, detail="model file must be *.rknn or *.rjdm")
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / name
        with open(path, "wb") as f:
            async for chunk in request.stream():
                f.write(chunk)
        info = None
        if name.endswith(".rjdm"):
            try:
                info = asset_info(read_package(path))
            except ValueError as e:
                raise HTTPException(status_code=400, detail=f"invalid .rjdm: {e}")
        sha = get_store().put_asset_file(path, name, info)
    logger.info(f"Model {name} stored as {sha}")
    asset = get_store().assets([sha])[sha]
    return {"data": {"filename": name, "size": asset["size"], "path": _model_path(name, device), **_package_field(asset)}}


# Конфигурации общие для профиля: список с описанием модели или одна целиком
@router.get("/neural/configurations")
async def get_configurations(id: Optional[str] = None):
    _, bodies = _bodies()
    await _learn_models(bodies)
    infos = get_store().assets()
    if id is not None:
        return {"data": _config_view(_config(bodies, id), infos)}
    return {"data": {"configurations": [
        {"id": key, "name": cfg.get("name") or key, "model": _model_desc(cfg, infos)}
        for key, cfg in sorted(bodies.get("neural_config", {}).items())
    ]}}


@router.get("/neural/classes")
def get_classes(config_id: str):
    _, bodies = _bodies()
    classes = _config(bodies, config_id).get("classes") or {}
    return {"data": {"config_id": config_id, "classes": [{**value, "id": key} for key, value in classes.items()]}}


@router.get("/neural/superclasses")
def get_superclasses(config_id: str):
    _, bodies = _bodies()
    supers = _config(bodies, config_id).get("superclasses") or {}
    return {"data": {"config_id": config_id, "superclasses": [{**value, "key": key} for key, value in supers.items()]}}


@router.post("/neural/configurations")
async def import_configurations(request: Request, device: Optional[str] = None):
    # device — от прежнего интерфейса: конфигурации общие, место только проверяется
    profile_id, bodies = _bodies()
    if device:
        _neural_place(bodies, device)
    payload = await _json(request)
    mode = payload.get("mode", "merge") if isinstance(payload, dict) else None
    data = payload.get("data") if isinstance(payload, dict) else None
    if mode not in ("merge", "replace") or not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="body must be {mode: merge|replace, data: {<id>: config}}")
    models = _models()
    try:
        entries = {config_id: config_entry(config_id, cfg, models) for config_id, cfg in data.items()}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    store = get_store()
    with store.transaction():
        if mode == "replace":
            for config_id in bodies.get("neural_config", {}):
                if config_id not in entries:
                    store.remove(profile_id, "neural_config", config_id)
        for config_id, body in entries.items():
            store.put(profile_id, "neural_config", config_id, body)
    return await _apply({"ok": True})


@router.delete("/neural/configurations")
async def delete_configuration(id: str, device: Optional[str] = None):
    profile_id, bodies = _bodies()
    if device:
        _neural_place(bodies, device)
    _config(bodies, id)
    if any(slot.get("config_id") == id for slot in bodies.get("neural_slot", {}).values()):
        raise HTTPException(status_code=409, detail=f"configuration '{id}' is used by a slot")
    if any(id in (stream.get("zones") or {}) for stream in bodies.get("video_stream", {}).values()):
        raise HTTPException(status_code=409, detail=f"configuration '{id}' is used by zones of a stream")
    get_store().remove(profile_id, "neural_config", id)
    return await _apply({"ok": True})


# Видеопотоки всех мест; место — устройство потока
@router.get("/neural/streams")
def get_streams():
    _, bodies = _bodies()
    blank = {"rows": 1, "cols": 1, "row_fr": [], "col_fr": [], "tiles": [], "zones": {}}
    return {"data": {"streams": [{**blank, **body, "id": key} for key, body in sorted(bodies.get("video_stream", {}).items())]}}


@router.post("/neural/streams")
async def save_stream(request: Request, device: str):
    profile_id, place, bodies = _context(device)
    size_of = _size_of(bodies)
    try:
        body = stream_entry(await _json(request), place, bodies.get("neural_config", {}), size_of)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    existing = bodies.get("video_stream", {}).get(body["id"])
    if existing and existing.get("place") != place:
        raise HTTPException(status_code=409, detail=f"stream id '{body['id']}' is taken by another place")
    for slot in bodies.get("neural_slot", {}).values():
        size = size_of(slot.get("config_id")) if slot.get("stream_id") == body["id"] else None
        if size and size != (body["width"], body["height"]):
            raise HTTPException(status_code=409, detail=f"stream is used by a slot of '{slot.get('config_id')}' with model input {size[0]}x{size[1]}")
    get_store().put(profile_id, "video_stream", body["id"], body)
    return await _apply({k: v for k, v in body.items() if k != "place"})


@router.delete("/neural/streams")
async def delete_stream(id: str, device: str):
    profile_id, place, bodies = _context(device)
    stream = bodies.get("video_stream", {}).get(id)
    if not stream or stream.get("place") != place:
        raise HTTPException(status_code=404, detail=f"stream '{id}' not found")
    if any(slot.get("stream_id") == id for slot in bodies.get("neural_slot", {}).values()):
        raise HTTPException(status_code=409, detail=f"stream '{id}' is used by a slot")
    get_store().remove(profile_id, "video_stream", id)
    return await _apply({"ok": True})


# Весь список слотов места разом — прежний «Применить»; слоты других мест не трогаются
@router.post("/neural/state")
async def set_state(request: Request, device: str):
    profile_id, place, bodies = _context(device)
    try:
        entries = slot_entries(
            await _json(request), place, bodies.get("video_stream", {}), bodies.get("neural_config", {}), _size_of(bodies),
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    store = get_store()
    with store.transaction():
        for key, slot in bodies.get("neural_slot", {}).items():
            if slot.get("place") == place and key not in entries:
                store.remove(profile_id, "neural_slot", key)
        for key, body in entries.items():
            store.put(profile_id, "neural_slot", key, body)
    return await _apply({"ok": True})


# ── Слоты по одному. Ключ — «поток|конфигурация»; enabled — желаемое состояние: работает или остановлен ──

def _slot_view(key: str, body: dict) -> dict:
    return {**{k: v for k, v in body.items() if k != "enabled"}, "key": key, "enabled": slot_enabled(body)}


def _slot(bodies: dict[str, dict[str, Any]], key: str) -> dict:
    slot = bodies.get("neural_slot", {}).get(key)
    if not slot:
        raise HTTPException(status_code=404, detail=f"slot '{key}' not found")
    return slot


# Работающий слот не правится и не удаляется; плата не в сети — слот и так не работает, правка уходит в профиль
def _running(slot: dict) -> bool:
    return slot_enabled(slot) and (registry.snapshot_one(slot.get("place")) or {}).get("status", "offline") != "offline"


def _slot_entry(desc: dict, place: str, bodies: dict[str, dict[str, Any]]) -> tuple[str, dict]:
    fields = {k: v for k, v in desc.items() if k not in ("place", "key", "enabled")}
    try:
        entries = slot_entries([fields], place, bodies.get("video_stream", {}), bodies.get("neural_config", {}), _size_of(bodies))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    (key, body), = entries.items()
    # Помечается только остановленный слот: запущенный снова совпадает с версией профиля, правка исчезает
    if desc.get("enabled", True) is False:
        body["enabled"] = False
    return key, body


@router.get("/neural/slots")
def get_slots():
    _, bodies = _bodies()
    return {"data": {"slots": [_slot_view(key, body) for key, body in sorted(bodies.get("neural_slot", {}).items())]}}


@router.post("/neural/slots")
async def create_slot(request: Request):
    profile_id, bodies = _bodies()
    desc = await _json(request)
    if not isinstance(desc, dict):
        raise HTTPException(status_code=400, detail="slot must be an object")
    key, body = _slot_entry(desc, _neural_place(bodies, str(desc.get("place") or "")), bodies)
    if key in bodies.get("neural_slot", {}):
        raise HTTPException(status_code=409, detail="a slot with this stream and configuration already exists")
    get_store().put(profile_id, "neural_slot", key, body)
    return await _apply(_slot_view(key, body))


@router.patch("/neural/slots/{key}")
async def patch_slot(key: str, request: Request):
    profile_id, bodies = _bodies()
    slot = _slot(bodies, key)
    patch = await _json(request)
    if not isinstance(patch, dict):
        raise HTTPException(status_code=400, detail="patch must be an object")
    fields = {k: v for k, v in patch.items() if k not in ("key", "place", "enabled")}
    if fields and _running(slot):
        raise HTTPException(status_code=409, detail="slot is running: stop it before editing")
    desc = {**slot, **fields, "enabled": patch.get("enabled", slot_enabled(slot))}
    new_key, body = _slot_entry(desc, slot["place"], bodies)
    # Ключ меняется только со сменой пары; у слотов, перенесённых с плат, ключ бывает старого вида
    if (body["stream_id"], body["config_id"]) == (slot.get("stream_id"), slot.get("config_id")):
        new_key = key
    if new_key != key and new_key in bodies.get("neural_slot", {}):
        raise HTTPException(status_code=409, detail="a slot with this stream and configuration already exists")
    store = get_store()
    with store.transaction():
        if new_key != key:
            store.remove(profile_id, "neural_slot", key)
        store.put(profile_id, "neural_slot", new_key, body)
    return await _apply(_slot_view(new_key, body))


@router.delete("/neural/slots/{key}")
async def delete_slot(key: str):
    profile_id, bodies = _bodies()
    if _running(_slot(bodies, key)):
        raise HTTPException(status_code=409, detail="slot is running: stop it before deleting")
    get_store().remove(profile_id, "neural_slot", key)
    return await _apply({"ok": True})


# Типы трекеров с устройства, умолчания — из профиля поверх кода; без устройства — любое техзрение в сети
@router.get("/neural/tracker-types")
async def tracker_types(device: Optional[str] = None):
    target = registry.get(device) if device else next(iter(_neural_devices()), None)
    if not target:
        raise HTTPException(status_code=404 if device else 503, detail="Device not found" if device else "No neural device online")
    try:
        response = await registry.client.get(f"http://{target['ip']}:{settings.DEVICE_MC_PORT}/neural/tracker-types")
        response.raise_for_status()
        types = (response.json().get("data") or {}).get("types") or []
    except (httpx.HTTPError, ValueError) as e:
        raise HTTPException(status_code=502, detail=f"Device unreachable: {e}")
    eff = get_store().effective()
    defaults = {key: e["body"] for key, e in eff["entities"].get("tracker_defaults", {}).items()}
    for item in types:
        if isinstance(defaults.get(item.get("type")), dict):
            item["defaults"] = {**(item.get("defaults") or {}), **defaults[item["type"]]}
    return {"data": {"types": types}}
