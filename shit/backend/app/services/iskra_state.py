import asyncio
import math
from datetime import date

from app.services.config_store import get_store
from app.services.config_sync import slot_enabled
from app.services.devices import registry
from app.services.model_package import package_of
from app.services.runtime_state import STREAM_FAULTS, STREAM_RUNNING, _read

# Состояние Искры для регистров АС КРСПС: устройства по местам, камеры по битам — из таблицы правил iskra
ISKRA = "iskra"
DEVICES = 2
CAMERAS = 4

# Общий флаг
OVERALL_OK, OVERALL_PROBLEMS = 1, 2
# Устройство: 0 — не было опроса
DEVICE_TEXT = {
    1: "норма", 2: "не в сети", 3: "нет модуля техзрения", 4: "нет слотов", 5: "слот остановлен", 6: "не закреплено в профиле",
}
# Камера: 0 — не было опроса (плата камеры не в сети)
CAMERA_TEXT = {
    0: "плата камеры не в сети", 1: "норма", 2: "нет в сети", 3: "нет связи", 4: "ошибка пароля",
    5: "нет в техзрении", 6: "кадры не идут в техзрение", 7: "не закреплена в профиле",
}
# Код потока платы → состояние камеры; прочие сбои потока — нет связи
STREAM_STATE = {"rtsp_auth": 4, "rtsp_unreachable": 2, "rtsp_not_found": 2}
# Из нескольких сбоев потоков камеры — по старшинству
STREAM_RANK = (4, 2, 3)
# Версия модели в регистре — дней с этой даты
MODEL_EPOCH = date(2000, 1, 1)


def _bodies(effective: dict) -> dict[str, dict]:
    return {kind: {key: item["body"] for key, item in items.items()} for kind, items in effective["entities"].items()}


def _table(bodies: dict) -> tuple[list[str], list[dict]]:
    # Места устройств 1–2 и строки камер битов 1–4; без таблицы — ничего не закреплено
    table = (bodies.get("rules", {}).get(ISKRA) or {}).get("table") or {}
    devices = [p if isinstance(p, str) else "" for p in (table.get("devices") or [])]
    by_bit = {row.get("bit"): row for row in table.get("cameras") or [] if isinstance(row, dict)}
    return (devices + [""] * DEVICES)[:DEVICES], [by_bit.get(bit) or {} for bit in range(1, CAMERAS + 1)]


def _temperature(info: dict) -> int:
    zones = ((info or {}).get("telemetry") or {}).get("temperature") or []
    values = [z.get("celsius") for z in zones if isinstance(z.get("celsius"), (int, float))]
    return max(-32768, min(32767, round(max(values)))) if values else 0


def _disk(info: dict) -> int:
    # Диск с наибольшим объёмом — на нём архив; занято в процентах вниз
    disks = [d for d in ((info or {}).get("telemetry") or {}).get("disks") or [] if d.get("available") and d.get("total_bytes")]
    if not disks:
        return 0
    disk = max(disks, key=lambda d: d["total_bytes"])
    used = max(0, disk["total_bytes"] - (disk.get("free_bytes") or 0))
    return min(100, math.floor(used * 100 / disk["total_bytes"]))


def _online(info: dict | None) -> bool:
    return bool(info) and info.get("status") == "online"


def _ok(board: dict | None, key: str):
    # Ответ платы; исключение — плата не ответила
    value = (board or {}).get(key)
    return None if isinstance(value, Exception) else value


def device_state(place: str, bodies: dict, info: dict | None, board: dict | None) -> tuple[int, str]:
    if not place or place not in bodies.get("place", {}):
        return 6, "unassigned"
    if not _online(info) or board is None or isinstance(board.get("neural"), Exception):
        return 2, "offline"
    modules = (bodies["place"][place] or {}).get("modules") or []
    neural = board.get("neural")
    if "neural" not in modules or neural is None:
        return 3, "no_module"
    expected = [f"{s.get('stream_id')}|{s.get('config_id')}" for s in bodies.get("neural_slot", {}).values()
                if s.get("place") == place and slot_enabled(s)]
    if not expected:
        return 4, "no_slots"
    by_id = {f"{s.get('stream_id')}|{s.get('config_id')}": s for s in neural}
    if any(not (by_id.get(slot) or {}).get("running") for slot in expected):
        return 5, "slot_stopped"
    return 1, "ok"


def camera_state(camera_id: str, bodies: dict, infos: dict, boards: dict) -> tuple[int, str]:
    camera = bodies.get("camera", {}).get(camera_id) if camera_id else None
    if not camera:
        return 7, "unassigned"
    place = camera.get("place") or ""
    board = boards.get(place)
    cameras = _ok(board, "camera")
    if not _online(infos.get(place)) or cameras is None:
        return 0, "board_offline"
    streams = [key for key, s in (camera.get("streams") or {}).items() if s.get("purposes")]
    on_board = ((cameras.get("cameras") or {}).get(camera_id) or {}).get("streams")
    if on_board is None or any(key not in on_board for key in streams):
        return 2, "missing"
    faults = []
    for key in streams:
        stream = on_board[key]
        if stream.get("status") != STREAM_RUNNING:
            code = STREAM_FAULTS.get((stream.get("error") or {}).get("code"), ("not_running", ""))[0]
            faults.append((STREAM_STATE.get(code, 3), code))
    if faults:
        return min(faults, key=lambda f: STREAM_RANK.index(f[0]))
    # Плитки камеры в запущенных слотах любой платы
    tiles = [tile for b in boards.values() for slot in (_ok(b, "neural") or []) if slot.get("running")
             for tile in slot.get("tiles") or [] if tile.get("camera") == camera_id]
    if not tiles:
        return 5, "no_tiles"
    bad = next((tile.get("state") for tile in tiles if tile.get("state") != "ok"), None)
    return (6, str(bad)) if bad else (1, "ok")


def model_version(place: str, bodies: dict, assets: dict) -> tuple[int, str]:
    # Версия моделей включённых слотов места по профилю: дней с 01.01.2000 по дате из .rjdm и текст. Из нескольких — самая
    # старая; .rjdm без version_date — день сборки из created_at; модель без даты (голый .rknn, нет ни того, ни другого) — 0
    if not place or place not in bodies.get("place", {}):
        return 0, "не закреплено в профиле"
    dates = []
    for slot in bodies.get("neural_slot", {}).values():
        if slot.get("place") != place or not slot_enabled(slot):
            continue
        cfg = bodies.get("neural_config", {}).get(slot.get("config_id")) or {}
        sha = (cfg.get("_assets") or {}).get(cfg.get("model_file"))
        stamp = (package_of((assets.get(sha) or {}).get("info")) or {}).get("version_date")
        try:
            dates.append(date.fromisoformat(stamp))
        except (TypeError, ValueError):
            return 0, f"нет даты у модели {cfg['model_file']}" if cfg.get("model_file") else "у слота нет модели"
    if not dates:
        return 0, "нет слотов"
    oldest = min(dates)
    return max(0, min(65535, (oldest - MODEL_EPOCH).days)), f"модель от {oldest:%d.%m.%Y}"


def evaluate(bodies: dict, infos: dict, boards: dict, assets: dict | None = None) -> dict:
    places, rows = _table(bodies)
    devices = []
    for i, place in enumerate(places):
        state, code = device_state(place, bodies, infos.get(place), boards.get(place))
        info = infos.get(place) if state != 6 else None
        online = _online(info)
        name = str((bodies.get("place", {}).get(place) or {}).get("name") or (info or {}).get("name") or place)
        model_days, model_text = model_version(place, bodies, assets or {})
        devices.append({"index": i + 1, "place": place, "name": name, "state": state, "code": code, "text": DEVICE_TEXT[state],
                        "temperature": _temperature(info) if online else 0, "disk": _disk(info) if online else 0,
                        "model_days": model_days, "model_text": model_text})
    cameras = []
    for i, row in enumerate(rows):
        camera_id = str(row.get("camera_id") or "")
        state, code = camera_state(camera_id, bodies, infos, boards)
        cameras.append({"bit": i + 1, "name": str(row.get("name") or ""), "camera_id": camera_id, "state": state, "code": code,
                        "text": CAMERA_TEXT[state]})
    ok = all(d["state"] == 1 for d in devices) and all(c["state"] == 1 for c in cameras)
    return {"overall": OVERALL_OK if ok else OVERALL_PROBLEMS, "devices": devices, "cameras": cameras}


async def _board(place: str) -> dict | None:
    device = registry.get(place)
    if not device or not _online(registry.snapshot_one(place)):
        return None
    camera, neural = await asyncio.gather(_read(device, "/camera"), _read(device, "/neural/status"), return_exceptions=True)
    return {"camera": camera, "neural": neural}


async def collect() -> dict:
    bodies = _bodies(get_store().effective())
    places, rows = _table(bodies)
    # Платы устройств Искры и мест её камер
    wanted = {p for p in places if p} | {(bodies.get("camera", {}).get(row.get("camera_id")) or {}).get("place") for row in rows if row.get("camera_id")}
    wanted.discard(None)
    wanted = sorted(wanted)
    boards = dict(zip(wanted, await asyncio.gather(*(_board(p) for p in wanted))))
    infos = {p: registry.snapshot_one(p) for p in wanted}
    return evaluate(bodies, infos, boards, get_store().assets())
