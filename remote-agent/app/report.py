# Сведения машины о себе (заявка, карточка) и снимок состояния — из локальных служб мастера, без новых API.
# Источник не ответил — берётся его последний удачный ответ (Session.collect), а служба попадает в список неисправных

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import math
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

FASTAPI = "http://127.0.0.1:8000"
GATEWAY = "http://127.0.0.1:9090"
DETECTION = "http://127.0.0.1:8003"
UPDATER = "http://127.0.0.1:8005"
TIMEOUT_S = 4
# Видеопоток камеры идёт: статус потока media-center
STREAM_OK = 3
LAST_DETECTIONS = 5
# Предельные размеры списков снимка (сервер обрезает так же)
LIMITS = {"boards": 32, "cameras": 64, "services": 32, "disks": 32, "pools": 32}
# Источники для заявки; полный снимок добавляет остальные
IDENTITY_SOURCES = ("devices", "cameras", "card", "profiles", "time", "update")
# Отказ компонента по действующему профилю (/api/config/runtime): код → текст
RUNTIME_TEXT = {
    ("slot", "slot_error"): "ошибка нейросети", ("slot", "not_running"): "нейросеть не запущена",
    ("slot", "missing"): "нейросети нет на плате", ("slot", "unreadable"): "состояние нейросети не читается",
    ("surround", "not_running"): "вывод 360 не работает", ("device", "held"): "плата держит прежнюю конфигурацию",
}


def backend_token(secret_file: Path, ttl: float = 120) -> Optional[str]:
    # Токен администратора FastAPI мастера: JWT HS256 на секрете машины, как у службы обновлений;
    # sub — учётная запись admin мастера: FastAPI принимает только известных пользователей
    try:
        secret = secret_file.read_bytes()
    except OSError:
        return None

    def part(raw: bytes) -> str:
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

    header = part(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    claims = part(json.dumps({"sub": "admin", "role": "admin", "exp": int(time.time() + ttl)}).encode())
    signed = f"{header}.{claims}"
    return f"{signed}.{part(hmac.new(secret, signed.encode('ascii'), hashlib.sha256).digest())}"


class Sources:
    def __init__(self, data: Path):
        self.data = data

    def _request(self, method: str, url: str, body: Optional[dict] = None, admin: bool = False):
        headers = {"Accept": "application/json"}
        if admin:
            token = backend_token(self.data / "auth-secret")
            if token:
                headers["Authorization"] = f"Bearer {token}"
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, data=payload, method=method, headers=headers)
        with urllib.request.urlopen(request, timeout=TIMEOUT_S) as response:
            return json.loads(response.read() or b"null")

    async def call(self, method: str, url: str, body: Optional[dict] = None, admin: bool = False):
        # None — источник не ответил или ответил ошибкой; ошибка пишется в журнал агента
        try:
            return await asyncio.to_thread(self._request, method, url, body, admin)
        except (urllib.error.URLError, OSError, ValueError, TimeoutError) as error:
            logger.debug("%s %s failed: %s", method, url, error)
            return None

    async def get(self, url: str, admin: bool = False):
        return await self.call("GET", url, admin=admin)

    async def gather(self, full: bool = True, tz_offset_min: Optional[int] = None) -> dict:
        # full=False — только сведения для заявки: снимок в ожидании подтверждения не отправляется.
        # Журнал хранит настенное время машины как UTC: граница «за сутки» — в той же шкале, по поясу из карточки машины
        card_url = f"{FASTAPI}/api/config/machine-card"
        card = None
        if full and not isinstance(tz_offset_min, int):
            card = await self.get(card_url, admin=True)
            tz_offset_min = _dict(card).get("tz_offset_min")
        offset = tz_offset_min if isinstance(tz_offset_min, int) and not isinstance(tz_offset_min, bool) and -720 <= tz_offset_min <= 840 else 0
        since = int((time.time() + offset * 60 - 86400) * 1000)
        calls = {
            "devices": self.get(f"{FASTAPI}/api/devices"),
            "cameras": self.get(f"{FASTAPI}/api/cameras"),
            "profiles": self.get(f"{FASTAPI}/api/config/profiles", admin=True),
            "time": self.get(f"{GATEWAY}/time"),
            "update": self.get(f"{UPDATER}/state"),
        }
        if card is None:
            calls["card"] = self.get(card_url, admin=True)
        if full:
            calls.update({
                "status": self.get(f"{FASTAPI}/api/config/status", admin=True),
                "runtime": self.get(f"{FASTAPI}/api/config/runtime", admin=True),
                "summary": self.get(f"{DETECTION}/api/journal/summary?t_from={since}"),
                "last": self.get(f"{DETECTION}/api/journal/detections?limit={LAST_DETECTIONS}"),
            })
        found = dict(zip(calls, await asyncio.gather(*calls.values())))
        if card is not None:
            found["card"] = card
        if full:
            found["pools"] = await self.pools(found.get("devices"))
        return found

    async def pools(self, devices) -> dict:
        # Пул хранилища каждой платы на связи: тома и цель записи; плата → ответ или None
        online = [d for d in _list(_dict(devices).get("devices")) if isinstance(d, dict) and d.get("status") == "online"
                  and isinstance(d.get("id"), str) and d["id"]][:LIMITS["pools"]]
        answers = await asyncio.gather(*(self.get(f"{FASTAPI}/d/{urllib.parse.quote(d['id'], safe='')}/storage/api/storage/pool") for d in online))
        return {d["id"]: answer if isinstance(answer, dict) else None for d, answer in zip(online, answers)}


def _text(value, limit: int = 120) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def _dict(value) -> dict:
    return value if isinstance(value, dict) else {}


def _list(value) -> list:
    return value if isinstance(value, list) else []


def _coord(value, limit: float) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or abs(value) > limit:
        return None
    return round(float(value), 6)


def position(time_answer, extra_age: int = 0) -> tuple[Optional[dict], str]:
    # extra_age — давность ответа шлюза, если он взят из прошлых опросов: точка стареет и без новых ответов
    if not isinstance(time_answer, dict):
        return None, "шлюз не отвечает"
    gps = _dict(time_answer.get("gps"))
    source = _dict(time_answer.get("source")).get("gps")
    lat, lon = _coord(gps.get("lat"), 90), _coord(gps.get("lon"), 180)
    if source in (None, "none") or lat is None or lon is None:
        return None, "в шлюзе нет GPS"
    if not gps.get("valid") and lat == 0 and lon == 0:
        return None, "GPS ещё не определил положение"
    age = gps.get("age_ms")
    age = age if isinstance(age, int) and not isinstance(age, bool) and age >= 0 else (0 if gps.get("valid") else None)
    if extra_age:
        age = (age or 0) + extra_age
    return {"lat": lat, "lon": lon, "valid": gps.get("valid") is True, "age_ms": age}, ""


def active_profile(profiles) -> Optional[dict]:
    if not isinstance(profiles, dict):
        return None
    active = profiles.get("active")
    for profile in _list(profiles.get("profiles")):
        if isinstance(profile, dict) and profile.get("id") == active:
            number = next((v.get("number") for v in _list(profile.get("versions")) if isinstance(v, dict) and v.get("id") == profile.get("version_id")), None)
            changes = profile.get("changes", profile.get("overrides", 0))
            return {"id": _text(profile.get("id"), 64), "name": _text(profile.get("name")),
                    "version": number if isinstance(number, int) and not isinstance(number, bool) else None,
                    "changed": isinstance(changes, int) and changes > 0}
    return None


def _devices(found: dict) -> list[dict]:
    return [d for d in _list(_dict(found.get("devices")).get("devices")) if isinstance(d, dict)]


def boards(found: dict) -> list[dict]:
    result = []
    for device in _devices(found)[:LIMITS["boards"]]:
        modules = [m for m in _list(device.get("modules")) if isinstance(m, str)]
        result.append({"id": _text(device.get("id"), 80), "name": _text(device.get("name"), 80) or _text(device.get("id"), 80),
                       "role": ", ".join(modules), "online": device.get("status") == "online"})
    return result


def disks(found: dict) -> list[dict]:
    # Заполнение томов из пула хранилища каждой платы; плата без ответа пула — по свежей телеметрии пути архива.
    # Сверх предела списка сначала остаются цели записи и самые заполненные тома
    pools = _dict(found.get("pools"))
    result = []
    for device in _devices(found):
        board = _text(device.get("name"), 80) or _text(device.get("id"), 80)
        pool = pools.get(device.get("id"))
        if isinstance(pool, dict):
            for volume in _list(pool.get("volumes")):
                if not isinstance(volume, dict) or volume.get("state") == "offline" or not (volume.get("enabled") or volume.get("internal")):
                    continue
                total, used = volume.get("total_bytes"), volume.get("used_bytes")
                if isinstance(total, (int, float)) and total > 0 and isinstance(used, (int, float)) and used >= 0:
                    result.append({"board": board, "volume": _text(volume.get("name"), 80) or _text(volume.get("id"), 80),
                                   "used_pct": round(min(100.0, 100 * used / total), 1), "writing": volume.get("writing") is True})
            continue
        telemetry = _dict(device.get("telemetry"))
        for disk in _list(telemetry.get("disks")):
            total = disk.get("total_bytes") if isinstance(disk, dict) else None
            if not isinstance(disk, dict) or disk.get("label") != "storage" or not isinstance(total, (int, float)) or total <= 0:
                continue
            free = disk.get("free_bytes") if isinstance(disk.get("free_bytes"), (int, float)) else 0
            result.append({"board": board, "volume": "архив", "used_pct": round(max(0.0, min(100.0, 100 * (1 - free / total))), 1), "writing": True})
    if len(result) <= LIMITS["disks"]:
        return result
    keep = sorted(range(len(result)), key=lambda i: (not result[i]["writing"], -result[i]["used_pct"], i))[:LIMITS["disks"]]
    return [result[i] for i in sorted(keep)]


def runtime_failed_cameras(runtime) -> list[str]:
    # Камеры, у которых по действующему профилю отказал обязательный поток (runtime_state мастера)
    result = []
    for problem in _list(_dict(_dict(runtime).get("summary")).get("problems")):
        if isinstance(problem, dict) and problem.get("kind") == "camera" and problem.get("state") == "failed" and isinstance(problem.get("id"), str):
            if problem["id"] not in result:
                result.append(problem["id"])
    return result


def cameras(answer, unknown: bool = False, failed: Optional[list[str]] = None) -> list[dict]:
    # stream: True идёт, False нет, None неизвестно — список не прочитан сейчас или камера из кеша отключившейся платы.
    # Отказ обязательного потока по профилю — «нет потока», даже если вспомогательный поток камеры идёт
    failed = failed or []
    items = _dict(_dict(_dict(answer).get("data")).get("cameras"))
    result = []
    for camera_id, camera in items.items():
        if not isinstance(camera, dict):
            continue
        streams = [s for s in _dict(camera.get("streams")).values() if isinstance(s, dict)]
        live = None if unknown or camera.get("offline") is True else any(s.get("status") == STREAM_OK for s in streams)
        if camera_id in failed and live is not None:
            live = False
        result.append({"id": _text(camera_id, 60), "name": _text(camera.get("display_name"), 80) or _text(camera_id, 60), "stream": live})
    if not unknown:
        listed = {c["id"] for c in result}
        result += [{"id": _text(c, 60), "name": _text(c, 60), "stream": False} for c in failed if _text(c, 60) not in listed]
    return result


def limit_cameras(items: list[dict]) -> list[dict]:
    # Сверх предела списка сначала остаются камеры без потока: неполадка не теряется
    if len(items) <= LIMITS["cameras"]:
        return items
    keep = sorted(range(len(items)), key=lambda i: (items[i]["stream"] is not False, i))[:LIMITS["cameras"]]
    return [items[i] for i in sorted(keep)]


def services(found: dict, failed: set) -> list[dict]:
    # Неисправности: не ответившие службы и источники, участники конфигурации с ошибкой применения,
    # отказы компонентов действующего профиля, архив, которому некуда писать
    result = []
    for key, name in (("devices", "fastapi"), ("time", "message-gateway"), ("summary", "detection-service"), ("update", "update-master")):
        if key in failed:
            result.append({"name": name, "ok": False, "text": f"служба {name} не отвечает"})
    if "devices" not in failed:
        if failed & {"card", "profiles", "status", "runtime"}:
            result.append({"name": "fastapi", "ok": False, "text": "служба fastapi: API администратора не отвечает"})
        if "cameras" in failed:
            result.append({"name": "fastapi", "ok": False, "text": "служба fastapi: список камер не читается"})
    if "last" in failed and "summary" not in failed:
        result.append({"name": "detection-service", "ok": False, "text": "служба detection-service: последние обнаружения не читаются"})
    names = {d.get("id"): _text(d.get("name"), 60) or _text(d.get("id"), 60) for d in _devices(found)}
    for device in _list(_dict(found.get("status")).get("devices")):
        if isinstance(device, dict) and device.get("state") == "error":
            place = _text(device.get("place") or device.get("device_id"), 60)
            result.append({"name": place, "ok": False, "text": f"конфигурация не применилась: {place}"})
    seen = set()
    for problem in _list(_dict(_dict(found.get("runtime")).get("summary")).get("problems")):
        if not isinstance(problem, dict) or problem.get("state") != "failed":
            continue
        text = RUNTIME_TEXT.get((problem.get("kind"), problem.get("code")))
        device = names.get(problem.get("device")) or _text(problem.get("device"), 60)
        if text and (device, text) not in seen:
            seen.add((device, text))
            result.append({"name": device, "ok": False, "text": f"{text}: {device}"})
    for board, pool in _dict(found.get("pools")).items():
        if isinstance(pool, dict) and _dict(pool.get("summary")).get("state") == "stuck":
            result.append({"name": names.get(board) or _text(board, 60), "ok": False, "text": f"архиву некуда писать: {names.get(board) or _text(board, 60)}"})
    return result[:LIMITS["services"]]


def detections(found: dict, names: dict) -> dict:
    summary = found.get("summary")
    items = []
    for item in _list(_dict(found.get("last")).get("detections"))[:LAST_DETECTIONS]:
        if not isinstance(item, dict):
            continue
        entry = {"at": item.get("started_at") if isinstance(item.get("started_at"), int) else None, "class": _text(item.get("class_name"), 80),
                 "camera": names.get(item.get("camera_id"), _text(item.get("camera_id"), 60))}
        # Журнал отдаёт gps только для достоверной точки (иначе null): берётся любая точка в допустимом диапазоне
        gps = _dict(item.get("gps"))
        lat, lon = _coord(gps.get("lat"), 90), _coord(gps.get("lon"), 180)
        if lat is not None and lon is not None:
            entry.update(lat=lat, lon=lon)
        items.append(entry)
    total = summary.get("total") if isinstance(summary, dict) else None
    return {"day": total if isinstance(total, int) and not isinstance(total, bool) else None, "last": items}


def build(found: dict, settings: dict, failed: Optional[set] = None, ages: Optional[dict] = None) -> tuple[dict, dict]:
    # (сведения для заявки и карточки, снимок состояния); failed — источники, не ответившие в этом опросе,
    # ages — давность последних удачных ответов таких источников (мс)
    failed, ages = failed or set(), ages or {}
    card = found.get("card")
    place, note = position(found.get("time"), ages.get("time", 0))
    profile = active_profile(found.get("profiles"))
    board_list = boards(found)
    camera_list = cameras(found.get("cameras"), unknown="cameras" in failed, failed=runtime_failed_cameras(found.get("runtime")))
    update = _dict(found.get("update"))
    version = _text(_dict(update.get("system")).get("version"), 64)
    identity = {
        # Карточка машины ещё ни разу не прочитана — null: сервер оставляет известные вид, номер и IMEI
        "machine": {key: _text(card.get(key), 64) for key in ("series", "serial", "imei")} if isinstance(card, dict) else None,
        "position": place, "position_note": note, "profile": profile,
        "boards": len(_devices(found)), "cameras": len(camera_list),
        # Агент работает в сети мастера (network_mode: host): имя хоста — имя самого мастера
        "host": _text(socket.gethostname(), 80), "tag": version,
    }
    # Запрос на смену карточки (ADR 0009): правка вида, номера или IMEI на машине, ждущая ответа сервера; null — запроса нет.
    # Мастер прежней версии карточку под сервером не ведёт — поля нет, сервер не трогает известный запрос
    remote = card.get("remote") if isinstance(card, dict) else None
    if isinstance(remote, dict):
        request = remote.get("request")
        fields = _dict(_dict(request).get("card"))
        at = _dict(request).get("at")
        identity["card_request"] = ({**{key: _text(fields.get(key), 64) for key in ("series", "serial", "imei")}, "at": at}
                                    if isinstance(at, int) and not isinstance(at, bool) and at > 0 else None)
    rollout = update.get("rollout") if isinstance(update.get("rollout"), dict) else None
    error = update.get("last_error") if isinstance(update.get("last_error"), dict) else None
    snapshot = {
        "position": place, "position_note": note, "boards": board_list,
        "cameras": [{"name": c["name"], "stream": c["stream"]} for c in limit_cameras(camera_list)],
        "services": services(found, failed), "disks": disks(found), "profile": profile,
        "version": version,
        # Предыдущая версия: на неё откатывает служба обновлений (кнопка на портале, отозванный выпуск)
        "prev_version": _text(_dict(update.get("system")).get("prev"), 64),
        "update": {"phase": _text(rollout.get("phase"), 40) or None if rollout else None, "target": _text(rollout.get("target"), 64) or None if rollout else None,
                   "last_error": {"phase": _text(error.get("phase"), 40), "board": _text(_dict(error.get("board")).get("id"), 80),
                                  "text": _text(error.get("text"), 300)} if error else None},
        "detections": detections(found, {c["id"]: c["name"] for c in camera_list}),
        "install_allowed": settings.get("install_allowed") is True,
        # Картинки журнала на сервер: включены, разрешение, рамка на картинке
        "frames": frame_options(settings),
    }
    return identity, snapshot


def install_allowed(data: Path) -> dict:
    try:
        raw = json.loads((data / "remote.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


# Картинки журнала на сервер парка (блок frames в remote.json, пишет раздел «Удалённый доступ»): разрешение — исходное
# или вписать в формат; нет блока или поле не по контракту — включено, исходное, без рамки
FRAME_SIZES = {"original": None, "1080": (1920, 1080), "720": (1280, 720), "480": (854, 480), "360": (640, 360)}


def frame_options(raw: dict) -> dict:
    value = raw.get("frames") if isinstance(raw, dict) else None
    value = value if isinstance(value, dict) else {}
    return {"enabled": value.get("enabled") is not False,
            "size": value.get("size") if value.get("size") in FRAME_SIZES else "original",
            "boxes": value.get("boxes") is True}
