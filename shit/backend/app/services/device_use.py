import asyncio
import copy
import logging
from typing import Any, Optional

from app.config import settings
from app.services.config_pull import package_entities
from app.services.config_store import PLACE_MODULES, PLACED_KINDS, ConfigError, ConfigStore, get_store, nest, used_places, viewable
from app.services.config_sync import place_package
from app.services.devices import owned_text, registry
from app.services.lifecycle import lifecycle

logger = logging.getLogger(__name__)

# Сколько секунд ждём ответ платы при чтении её конфигурации
BOARD_TIMEOUT_S = 10.0
PROBE_PREFIX = "__probe_"
# Попытки остановить плату и пауза между ними
STOP_ATTEMPTS = 2
STOP_RETRY_S = 2.0


def _bodies(effective: dict) -> dict[str, dict[str, Any]]:
    return {kind: {key: entry["body"] for key, entry in items.items()} for kind, items in effective["entities"].items()}


# Устройства активного профиля для списка устройств: имя и отсутствие в машине; None — профиль не загружен
def profile_devices(store: Optional[ConfigStore] = None) -> Optional[dict[str, dict]]:
    store = store or get_store()
    effective = store.effective()
    if not effective["profile"]:
        return None
    return {key: {"name": body.get("name") or key, "missing": bool(body.get("missing"))} for key, body in _bodies(effective).get("place", {}).items()}


def _online(device_id: str) -> bool:
    return (registry.snapshot_one(device_id) or {}).get("status") == "online"


# Применённая конфигурация платы и её удержание
async def read_board(device: dict) -> dict:
    base = f"http://{device['ip']}:{settings.DEVICE_MC_PORT}"
    try:
        config = await registry.client.get(f"{base}/config", timeout=BOARD_TIMEOUT_S)
        config.raise_for_status()
        hold = await registry.client.get(f"{base}/config/hold", timeout=BOARD_TIMEOUT_S)
        hold.raise_for_status()
        applied = config.json().get("data") or {}
        held = (hold.json().get("data") or {}).get("held")
    except Exception as error:
        logger.warning(f"Board configuration read from {device['id']} failed: {error}")
        raise ConfigError("Плата не отдала свою конфигурацию")
    parts = applied.get("parts") if isinstance(applied.get("parts"), dict) else {}
    return {"revision": applied.get("revision") or "", "parts": parts, "held": bool(held)}


# Сущности профиля с платы: камеры с их настройками и система 360 (калибровки, связи коррекции, пресеты, проекции, вывод).
# Техзрение, отображения и мастер обнаружений задаёт профиль: с платы они не берутся
def board_entities(parts: dict, place: str) -> dict[tuple[str, str], Any]:
    found, _ = package_entities({name: part for name, part in parts.items() if name in ("cameras", "surround")}, place, {})
    surround = parts.get("surround") if isinstance(parts.get("surround"), dict) else {}
    for kind, field in (("calibration", "calibrations"), ("correction_link", "links"), ("preset", "presets")):
        for key, body in (surround.get(field) or {}).items():
            found[(kind, key)] = {**body, "place": place}
    return found


# Строка-значение или ключ, равные old, становятся new на любой глубине
def _swap(value: Any, old: str, new: str) -> Any:
    if isinstance(value, dict):
        return {(new if key == old else key): _swap(item, old, new) for key, item in value.items()}
    if isinstance(value, list):
        return [_swap(item, old, new) for item in value]
    return new if value == old else value


# Id камеры уникален и узнаваем: меняется везде в сущностях платы; ключ — у камеры и её связи коррекции
def _rename_camera(found: dict, old: str, new: str) -> dict:
    return {(kind, new if kind in ("camera", "correction_link") and key == old else key): _swap(body, old, new)
            for (kind, key), body in found.items()}


# Ключи остальных видов короткие и могут совпасть с чужими строками: правятся только поля, которые на них ссылаются
def _rename(found: dict, kind: str, old: str, new: str) -> dict:
    out = {}
    for (k, key), body in found.items():
        body = copy.deepcopy(body)
        if k == kind and key == old:
            key = new
        if kind == "preset" and k == "projection":
            if body.get("preset") == old:
                body["preset"] = new
            if (body.get("surround") or {}).get("preset") == old:
                body["surround"]["preset"] = new
        if kind == "calibration":
            if k == "correction_link" and body.get("config") == old:
                body["config"] = new
            for camera in ((body.get("cameras") or {}).values() if k == "preset" else ()):
                if camera.get("calibration") == old:
                    camera["calibration"] = new
            calibrations = (body.get("surround") or {}).get("calibration") or {} if k == "projection" else {}
            for camera_id, value in calibrations.items():
                if value == old:
                    calibrations[camera_id] = new
        if kind == "projection":
            if k == "calibration" and body.get("projection_id") == old:
                body["projection_id"] = new
            if k == "surround_output":
                configs = body.get("configs") or {}
                if old in configs:
                    configs[new] = configs.pop(old)
                if body.get("active") == old:
                    body["active"] = new
        out[(k, key)] = body
    return out


def _free(key: str, taken: set[str], camera: bool = False) -> str:
    number = 1 if camera else 2
    while (candidate := f"camera_{number}" if camera else f"{key}-{number}") in taken:
        number += 1
    return candidate


# Камеры и 360 платы для профиля: занятые id камер и ключи сущностей 360 получают свободные, ссылки правятся
def adopt(bodies: dict[str, dict[str, Any]], place: str, parts: dict, taken_cameras: set[str]) -> tuple[dict, list[dict]]:
    found = board_entities(parts, place)
    renamed = []
    cameras = sorted(key for kind, key in found if kind == "camera")
    taken = set(bodies.get("camera", {})) | set(taken_cameras)
    keep = taken | set(cameras)
    for camera_id in cameras:
        if camera_id in taken:
            new = _free(camera_id, keep, camera=True)
            keep.add(new)
            found = _rename_camera(found, camera_id, new)
            renamed.append({"kind": "camera", "from": camera_id, "to": new})
    for kind in ("calibration", "preset", "projection"):
        for key in sorted(k for found_kind, k in found if found_kind == kind):
            existing = bodies.get(kind, {})
            if key not in existing:
                continue
            new = _free(key, set(existing) | {k for found_kind, k in found if found_kind == kind})
            found = _rename(found, kind, key, new)
            renamed.append({"kind": kind, "from": key, "to": new})
    return found, renamed


def _active(store: ConfigStore) -> str:
    profile_id = store.active_profile()
    if not profile_id:
        raise ConfigError("Нет загруженного профиля")
    return profile_id


def _usable(device_id: str) -> dict:
    device = registry.get(device_id)
    if not device:
        raise ConfigError("Устройство не найдено")
    if registry.is_foreign(device_id):
        raise ConfigError(owned_text(registry.owner(device_id)))
    return device


# Устройство входит в активный профиль. Новое — камеры и 360 платы забираются в профиль: если пакет профиля совпадает с
# применённым и плата не в удержании, плата работает дальше без перехода. Вместо отсутствующего — сущности отсутствующего
# во всех профилях переходят на это устройство, а профиль навязывается плате переходом
async def use(device_id: str, replace: Optional[str] = None) -> dict:
    store = get_store()
    profile_id = _active(store)
    device = _usable(device_id)
    bodies = _bodies(store.effective(profile_id))
    if device_id in bodies.get("place", {}):
        raise ConfigError("Устройство уже используется профилем")
    if replace:
        if not (bodies.get("place", {}).get(replace) or {}).get("missing"):
            raise ConfigError("В профиле нет такого отсутствующего устройства")
        return {"transition": await lifecycle.switch(profile_id, edit=lambda: _move_place(store, replace, device_id)), "renamed": []}
    if not _online(device_id):
        raise ConfigError("Устройство не на связи: его конфигурацию не прочитать")
    board = await read_board(device)
    taken = {camera_id for other in registry.devices() if other["id"] != device_id
             for camera_id in (registry.cached_camera_data(other["id"]).get("cameras") or {}) if not camera_id.startswith(PROBE_PREFIX)}
    found, renamed = adopt(bodies, device_id, board["parts"], taken)
    available = [module for module in PLACE_MODULES if module in (device.get("modules") or [])]
    # Техзрение устройства настраивается в профиле; 360 включён, только если плата принесла его настройки
    off = [module for module in available if module == "birdview" and "surround" not in board["parts"]]
    merged = copy.deepcopy(bodies)
    for (kind, key), body in found.items():
        merged.setdefault(kind, {})[key] = body
    merged.setdefault("place", {})[device_id] = {"name": device.get("name") or device_id, "available": available,
                                                 "modules": [module for module in available if module not in off]}
    same = place_package(merged, device_id)["revision"] == board["revision"] and not board["held"]

    def apply() -> None:
        for (kind, key), body in found.items():
            store.put(profile_id, kind, key, body)
        store.put(profile_id, "place", device_id, {"off": off, "name": device.get("name") or device_id})

    if same:
        with store.transaction():
            apply()
        return {"transition": None, "renamed": renamed}
    return {"transition": await lifecycle.switch(profile_id, edit=apply), "renamed": renamed}


# Сущности места old во всех профилях переходят на устройство new; профиль, где new уже есть, не трогается
def _move_place(store: ConfigStore, old: str, new: str) -> None:
    for profile in store.profiles():
        working = store.working(profile["id"])
        if new in used_places(nest(working)):
            continue
        for (kind, key), body in working.items():
            if kind in ("place", "surround_output") and key == old:
                store.remove(profile["id"], kind, key)
                if kind == "place" and isinstance(body, dict):
                    body = {name: value for name, value in body.items() if name != "name"}
                store.put(profile["id"], kind, new, body)
            elif kind in PLACED_KINDS and isinstance(body, dict) and body.get("place") == old:
                store.put(profile["id"], kind, key, {**body, "place": new})


# Раскладка без ушедших камер и выводов: ячейки пустеют, отметки показа снимаются
def _clean_layout(body: Any, gone: set[str]) -> Any:
    if not isinstance(body, dict):
        return body
    body = copy.deepcopy(body)
    if isinstance(body.get("activeCells"), dict):
        body["activeCells"] = {cell: camera_id for cell, camera_id in body["activeCells"].items() if camera_id not in gone}
    for field in ("detections", "streams", "corrections"):
        if isinstance(body.get(field), dict):
            body[field] = {camera_id: value for camera_id, value in body[field].items() if camera_id not in gone}
    return body


# Словари мастера обнаружений без ушедших камер: строка РСМ уходит, строка Искры и камера КЖТ остаются неназначенными
def _clean_rules(body: Any, gone: set[str]) -> Any:
    if not isinstance(body, dict) or not isinstance(body.get("table"), dict):
        return body
    body = copy.deepcopy(body)
    table = body["table"]
    cameras = table.get("cameras")
    if isinstance(cameras, dict):
        table["cameras"] = {camera_id: number for camera_id, number in cameras.items() if camera_id not in gone}
    elif isinstance(cameras, list):
        for row in cameras:
            if isinstance(row, dict) and row.get("camera_id") in gone:
                row["camera_id"] = ""
    if table.get("camera_id") in gone:
        table["camera_id"] = ""
    return body


# Устройство и всё, что с ним связано, уходят из профиля несохранённой правкой: его сущности, а из раскладок и словарей
# мастера обнаружений — его камеры и выводы
def _drop_place(store: ConfigStore, profile_id: str, device_id: str) -> None:
    working = store.working(profile_id)
    shown = viewable(nest(working))
    for (kind, key), body in working.items():
        if (kind in ("place", "surround_output") and key == device_id) or (
                kind in PLACED_KINDS and isinstance(body, dict) and body.get("place") == device_id):
            store.remove(profile_id, kind, key)
    working = store.working(profile_id)
    gone = shown - viewable(nest(working))
    for (kind, key), body in working.items():
        cleaned = _clean_layout(body, gone) if kind == "layout" else _clean_rules(body, gone) if kind == "rules" else body
        if cleaned != body:
            store.put(profile_id, kind, key, cleaned)


def is_used(device_id: str) -> bool:
    store = get_store()
    effective = store.effective()
    return bool(effective["profile"]) and device_id in effective["entities"].get("place", {})


# Устройство помнит другой профиль (не активный): тогда оно остаётся в машине
def used_elsewhere(store: ConfigStore, device_id: str) -> bool:
    active = store.active_profile()
    return any(device_id in used_places(nest(store.working(profile["id"]))) for profile in store.profiles() if profile["id"] != active)


# «Удалить»: устройство и всё, что на нём, уходят из активного профиля, плата останавливается; другие профили не меняются.
# Устройство, которое не помнит ни один другой профиль, уходит из машины и отпускается. Сбойный переход перезапускается
# без устройства: его плату останавливает этот же переход. Ответ — предупреждение об остановке или None
async def remove(device_id: str) -> Optional[str]:
    store = get_store()
    active = store.active_profile()
    transition = store.profile_transition() or {}
    failed = transition.get("phase", "complete") != "complete" and (transition.get("error") or transition.get("phase") == "repairing")
    if transition.get("phase", "complete") != "complete" and not failed:
        raise ConfigError("Идёт смена профиля: удалите устройство после её окончания")
    warning = None
    if active and device_id in store.effective(active)["entities"].get("place", {}):
        if failed and transition.get("profile_id") == active:
            await lifecycle.switch(active, edit=lambda: _drop_place(store, active, device_id), expected_transition_id=transition["id"])
        else:
            with store.transaction():
                _drop_place(store, active, device_id)
            warning = await stop(device_id)
    else:
        warning = await stop(device_id)
    device = registry.snapshot_one(device_id)
    if device and not (active and used_elsewhere(store, device_id)):
        await registry.remove(device_id)
        # Остановленная плата снова ничья: её может забрать другой мастер
        if device.get("status") == "online":
            await registry.release_at(device["ip"], device_id)
    return warning


# Плата на связи останавливается; не вышло штатно — ещё попытка (камеры media-center останавливает принудительно).
# Ответ — ошибка остановки или None: остановка ничего не блокирует
async def stop(device_id: str) -> Optional[str]:
    if not registry.get(device_id) or registry.is_foreign(device_id) or not _online(device_id):
        return None
    # Исправление профиля уже держит остановленными все платы перехода
    if (get_store().profile_transition() or {}).get("phase") == "repairing":
        return None
    error: Optional[Exception] = None
    for attempt in range(STOP_ATTEMPTS):
        if attempt:
            await asyncio.sleep(STOP_RETRY_S)
        try:
            await lifecycle.stop_board(device_id)
            return None
        except Exception as failure:
            error = failure
            logger.error(f"Stop of board {device_id} failed (attempt {attempt + 1}): {failure}")
    return str(error)
