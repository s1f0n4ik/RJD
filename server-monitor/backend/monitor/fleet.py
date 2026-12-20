# Парк машин: живые соединения агентов по ключу, заявки, карточки, снимки состояния и неполадки, события для портала

import asyncio
import base64
import binascii
import json
import logging
import math
import re
import time
from dataclasses import dataclass, field
from typing import Optional

from monitor import audit
from monitor.db import Database, now_ms
from monitor.frames import FRAME_MAX, LEGACY_FRAME_MAX, THUMB_MAX, Frames
from monitor.release_files import current_files, offer_view, release_key, versions

logger = logging.getLogger(__name__)

# Машина на связи, пока сигнал приходил за последние 45 с
ONLINE_MS = 45_000
REQUEST_TTL_MS = 3 * 86_400_000
# Время последнего сигнала пишется в базу не чаще раза в минуту: после сбоя сервера «нет связи» считается от него
SEEN_SAVE_MS = 60_000
HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
# Номер карточки из cookie выбора: десятичная ASCII-запись в пределах целого SQLite
ID_RE = re.compile(r"[1-9][0-9]{0,18}")
ID_MAX = 2 ** 63 - 1
TEXT_MAX = 300
SNAPSHOT_MAX = 256 * 1024
# Тревога второго соединения ключа пишется в журнал не чаще раза в 10 минут на ключ
ALARM_EVERY_MS = 10 * 60_000
# Положение старше часа — устаревшее
POSITION_STALE_MS = 3600_000
# Предельные размеры списков снимка
LIMITS = {"boards": 32, "cameras": 64, "services": 32, "disks": 32, "last": 10}
TIME_MAX = 10 ** 13
# Идентификатор профиля машины (shit/backend/app/routers/machine_config.py, PROFILE_ID_RE)
PROFILE_ID_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
# Предложение релиза или профиля этому соединению ещё не отправлялось (None — отправлено «предложения нет»)
UNSENT = object()
TRANSLIT = dict(zip("абвгдеёжзийклмнопрстуфхцчшщъыьэюя",
                    ["a", "b", "v", "g", "d", "e", "e", "zh", "z", "i", "i", "k", "l", "m", "n", "o", "p", "r", "s", "t",
                     "u", "f", "h", "c", "ch", "sh", "sch", "", "y", "", "e", "yu", "ya"]))


class FleetError(ValueError):
    def __init__(self, text: str, status: int = 400):
        super().__init__(text)
        self.status = status


@dataclass
class Conn:
    fp: str
    ip: str
    mux: object
    close: object
    connected_at: int
    machine_id: Optional[int] = None
    request_id: Optional[int] = None
    last_beat: float = field(default_factory=time.monotonic)
    # Время последнего принятого сигнала и последней записи его в базу
    last_beat_ms: int = 0
    saved_ms: int = 0
    rtt_ms: Optional[int] = None
    agent: dict = field(default_factory=dict)
    # Список ICE (B5): для какой карточки выдан и когда выдать новый (unix, с); открытые потоки ретранслятора
    ice_machine: Optional[int] = None
    ice_renew_at: float = 0.0
    turn_streams: int = 0
    # Картинки журнала: открытый поток картинки (по одному на соединение)
    frame_streams: int = 0
    # Обновления (B6): последние отправленные предложения релиза и профиля, открытые потоки файлов по виду
    offered_release: object = UNSENT
    offered_profile: object = UNSENT
    files: dict = field(default_factory=dict)
    # Карточка (C1): номер правки, уже отправленной в этом соединении
    card_sent: int = 0
    # Автообновление (C2): sha256 релиза, установка которого уже запрошена в этом соединении
    auto_sent: Optional[str] = None
    # «Доставлять и применять» (C4): ревизия профиля, применение которой уже запрошено в этом соединении
    auto_profile: Optional[str] = None
    # Отозванный выпуск: версия, откат с которой уже запрошен в этом соединении
    auto_revert: Optional[str] = None

    def __post_init__(self):
        self.last_beat_ms = self.saved_ms = self.connected_at

    def send(self, message: dict, key: Optional[str] = None) -> bool:
        # False — туннель закрыт или переполнен: сообщение не ушло
        return self.mux.send_ctl(message, key) is not False


class Listener:
    # Подписчик событий портала: виды изменений копятся множеством, одно пробуждение — медленное чтение ничего не теряет
    def __init__(self):
        self.kinds: set[str] = set()
        self.event = asyncio.Event()

    def push(self, kind: str) -> None:
        self.kinds.add(kind)
        self.event.set()

    async def wait(self, timeout: float) -> set[str]:
        try:
            await asyncio.wait_for(self.event.wait(), timeout)
        except asyncio.TimeoutError:
            pass
        self.event.clear()
        kinds, self.kinds = self.kinds, set()
        return kinds


# ── Схема сведений и снимка: типы, конечные числа и диапазоны проверяются до записи и при чтении ──

def _text(value, limit: int = TEXT_MAX) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def _num(value, low: float, high: float) -> Optional[float]:
    # Целое из JSON может не помещаться во float: диапазон проверяется до преобразования
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return float(value) if low <= value <= high else None


def _int(value, low: int, high: int) -> Optional[int]:
    return value if isinstance(value, int) and not isinstance(value, bool) and low <= value <= high else None


def _dict(value) -> dict:
    return value if isinstance(value, dict) else {}


def _items(value, limit: int) -> list[dict]:
    return [item for item in value[:limit] if isinstance(item, dict)] if isinstance(value, list) else []


def clean_position(value) -> Optional[dict]:
    value = _dict(value)
    lat, lon = _num(value.get("lat"), -90, 90), _num(value.get("lon"), -180, 180)
    if lat is None or lon is None:
        return None
    return {"lat": lat, "lon": lon, "valid": value.get("valid") is True, "age_ms": _int(value.get("age_ms"), 0, TIME_MAX)}


def clean_profile(value) -> Optional[dict]:
    if not isinstance(value, dict):
        return None
    key = value.get("id")
    return {"id": key if isinstance(key, str) and PROFILE_ID_RE.fullmatch(key) else None, "name": _text(value.get("name"), 120),
            "version": _int(value.get("version"), 1, 10 ** 9), "changed": value.get("changed") is True}


CARD_FIELDS = ("series", "serial", "imei")
# Пределы полей карточки — как у паспорта мастера (shit/backend/app/routers/machine_config.py, MachineCard)
CARD_LIMITS = {"series": 64, "serial": 32, "imei": 15}


def clean_card(value) -> dict:
    value = _dict(value)
    return {key: _text(value.get(key), CARD_LIMITS[key]) for key in CARD_FIELDS}


def clean_request(value) -> Optional[dict]:
    # Запрос на смену карточки с машины: поля карточки и время правки на машине (оно же номер запроса)
    if not isinstance(value, dict):
        return None
    at = _int(value.get("at"), 1, TIME_MAX)
    return {**clean_card(value), "at": at} if at else None


JOURNAL_BATCH_MAX = 500
# Картинки журнала (C6): сколько записей выдаётся агенту за раз; base64 картинки агента C6 не больше её предела.
# Поток картинки: молчание дольше FRAME_IDLE_S — обрыв
FRAMES_BATCH = 20
FRAME_B64_MAX = (LEGACY_FRAME_MAX + 2) // 3 * 4
FRAME_IDLE_S = 60
FRAME_SIZES = ("original", "1080", "720", "480", "360")
COLOR_RE = re.compile(r"#[0-9a-fA-F]{3,8}")


def clean_detection(item) -> Optional[tuple]:
    # Запись журнала парка от агента (remote-agent/app/journal.py); без номера или начала — не запись
    item = _dict(item)
    det_id, started = _int(item.get("id"), 0, 2 ** 62), _int(item.get("started_at"), 0, TIME_MAX)
    if det_id is None or started is None:
        return None
    zone = _dict(item.get("zone"))
    zone_id = _int(zone.get("id"), 1, 2 ** 31)
    place = clean_position({"lat": item.get("lat"), "lon": item.get("lon")})

    def color(value) -> str:
        return value if isinstance(value, str) and COLOR_RE.fullmatch(value) else ""
    return (det_id, started, _int(item.get("ended_at"), 0, TIME_MAX), _text(item.get("class"), 80), _text(item.get("superclass"), 64),
            color(item.get("color")), _text(item.get("camera"), 80), zone_id, _text(zone.get("name"), 80) if zone_id else "",
            _int(zone.get("priority"), 0, 2 ** 31) if zone_id else None, color(zone.get("color")) if zone_id else "",
            place["lat"] if place else None, place["lon"] if place else None, _text(item.get("verdict"), 20),
            _text(item.get("verdict_note"), 500), _int(item.get("verdict_at"), 0, TIME_MAX),
            # C6: у машины есть кадр обнаружения — сервер попросит картинку
            "wait" if item.get("frame") is True else "")


def frame_box(meta: dict) -> str:
    # Рамка картинки для портала: [x, y, ширина, высота] в долях кадра и уверенность; '' — рамки нет, она не по контракту
    # или машина нарисовала её на картинке сама
    box = meta.get("box")
    if meta.get("drawn") is True or not isinstance(box, list) or len(box) != 4:
        return ""
    if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in box):
        return ""
    x, y, w, h = box
    if not (0 <= x < 1 and 0 <= y < 1 and 0 < w <= 1 and 0 < h <= 1 and x + w <= 1.001 and y + h <= 1.001):
        return ""
    confidence = meta.get("confidence")
    if not (isinstance(confidence, (int, float)) and not isinstance(confidence, bool) and 0 <= confidence <= 1):
        confidence = None
    return dumps({"box": [round(v, 5) for v in box], "confidence": confidence})


def load_object(text) -> Optional[dict]:
    try:
        value = json.loads(text) if text else None
    except (ValueError, TypeError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def server_card(row) -> dict:
    # Главный экземпляр карточки (ADR 0009); карточка без него (испорченная запись) — то, что прислала машина
    card = load_object(row["card_json"])
    return clean_card(card) if card is not None else load_identity(row["identity_json"])["machine"]


def machine_identity(row) -> dict:
    # Сведения машины с видом, номером и IMEI из карточки сервера: по ним машина называется на портале
    return {**load_identity(row["identity_json"]), "machine": server_card(row)}


def journal_item(row, names: dict) -> dict:
    # Запись журнала парка для портала из строки fleet_detections с полями машины; names — имена машин, уже посчитанные
    if row["machine_id"] not in names:
        names[row["machine_id"]] = display_name(machine_identity(row), row["host_name"])
    return {
        "machine_id": row["machine_id"], "machine": names[row["machine_id"]], "id": row["det_id"],
        "started_at": row["started_at"], "ended_at": row["ended_at"], "class": row["class"], "superclass": row["superclass"],
        "color": row["color"], "camera": row["camera"],
        "zone": {"id": row["zone_id"], "name": row["zone_name"], "priority": row["zone_priority"], "color": row["zone_color"] or None}
        if row["zone_id"] else None,
        "lat": row["lat"], "lon": row["lon"], "verdict": row["verdict"], "verdict_note": row["verdict_note"],
        "verdict_at": row["verdict_at"], "frame": row["frame"] == "have",
        # Рамку рисует портал: картинка пришла без неё
        "box": load_object(row["frame_box"]) if row["frame"] == "have" else None,
    }


def clean_identity(message) -> dict:
    # Сведения машины о себе: карточка машины (вид, номер, IMEI), положение, профиль, состав, имя хоста, версия
    message = _dict(message)
    machine = _dict(message.get("machine"))
    return {
        "machine": {key: _text(machine.get(key), 64) for key in ("series", "serial", "imei")},
        "position": clean_position(message.get("position")), "position_note": _text(message.get("position_note")),
        "profile": clean_profile(message.get("profile")), "host": _text(message.get("host"), 128), "tag": _text(message.get("tag"), 64),
        "boards": _int(message.get("boards"), 0, 1000), "cameras": _int(message.get("cameras"), 0, 1000),
    }


# Поля снимка и их типы: поле может отсутствовать или быть null, но не другого типа — иначе сообщение испорчено
SNAPSHOT_SHAPE = {"position": dict, "boards": list, "cameras": list, "services": list, "disks": list, "profile": dict,
                  "update": dict, "detections": dict}


def shape_errors(message: dict, shape: dict) -> list[str]:
    return [key for key, kind in shape.items() if message.get(key) is not None and not isinstance(message.get(key), kind)]


def load_identity(text) -> dict:
    # Сохранённые сведения: испорченная строка базы не ломает выдачу — читается как пустая
    try:
        return clean_identity(json.loads(text or "{}"))
    except (ValueError, TypeError, RecursionError):
        return clean_identity({})


def clean_snapshot(message) -> dict:
    message = _dict(message)
    update, detections = _dict(message.get("update")), _dict(message.get("detections"))
    error = update.get("last_error")
    disks = []
    for disk in _items(message.get("disks"), LIMITS["disks"]):
        used = _num(disk.get("used_pct"), 0, 100)
        if used is not None:
            disks.append({"board": _text(disk.get("board"), 80), "volume": _text(disk.get("volume"), 80), "used_pct": round(used, 1),
                          "writing": disk.get("writing") is True})
    last = []
    for item in _items(detections.get("last"), LIMITS["last"]):
        entry = {"at": _int(item.get("at"), 0, TIME_MAX), "class": _text(item.get("class"), 80), "camera": _text(item.get("camera"), 80)}
        place = clean_position({**item, "valid": True})
        if place:
            entry.update(lat=place["lat"], lon=place["lon"])
        last.append(entry)
    return {
        "position": clean_position(message.get("position")), "position_note": _text(message.get("position_note")),
        "boards": [{"id": _text(b.get("id"), 80), "name": _text(b.get("name"), 80), "role": _text(b.get("role"), 120), "online": b.get("online") is True}
                   for b in _items(message.get("boards"), LIMITS["boards"])],
        # Поток: True идёт, False нет, None неизвестно (плата не отвечает, данные из кеша)
        "cameras": [{"name": _text(c.get("name"), 80), "stream": c.get("stream") if isinstance(c.get("stream"), bool) else None}
                    for c in _items(message.get("cameras"), LIMITS["cameras"])],
        "services": [{"name": _text(s.get("name"), 60), "ok": s.get("ok") is not False, "text": _text(s.get("text"))}
                     for s in _items(message.get("services"), LIMITS["services"])],
        "disks": disks,
        "profile": clean_profile(message.get("profile")),
        "version": _text(message.get("version"), 64),
        # Предыдущая версия машины — куда откатит служба обновлений; пусто — отката нет или агент прежней версии
        "prev_version": _text(message.get("prev_version"), 64),
        "update": {"phase": _text(update.get("phase"), 40) or None, "target": _text(update.get("target"), 64) or None,
                   "last_error": {"phase": _text(error.get("phase"), 40), "board": _text(_dict(error.get("board")).get("id") or error.get("board"), 80),
                                  "text": _text(error.get("text"))} if isinstance(error, dict) else None},
        "detections": {"day": _int(detections.get("day"), 0, 10 ** 9), "last": last},
        "install_allowed": message.get("install_allowed") is True,
        # SSH-туннель машины: включён, выключен или неизвестно (агент прежней версии, снимок B3)
        "ssh": message.get("ssh") if isinstance(message.get("ssh"), bool) else None,
        # Картинки журнала на сервер: включены, разрешение, рамка на картинке; None — агент прежней версии
        "frames": clean_frames(message.get("frames")),
    }


def clean_frames(value) -> Optional[dict]:
    if not isinstance(value, dict) or not isinstance(value.get("enabled"), bool) or value.get("size") not in FRAME_SIZES:
        return None
    return {"enabled": value["enabled"], "size": value["size"], "boxes": value.get("boxes") is True}


def dumps(value) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def display_name(identity: dict, fallback: str = "") -> str:
    machine = identity.get("machine") or {}
    series, serial = machine.get("series") or "", machine.get("serial") or ""
    if series and serial:
        return f"{series} №{serial}"
    return series or serial or identity.get("host") or fallback or "Машина без карточки"


def suggest_host(identity: dict) -> str:
    machine = identity.get("machine") or {}
    raw = f"{machine.get('series', '')}-{machine.get('serial', '')}".lower()
    slug = re.sub(r"[^a-z0-9]+", "-", "".join(TRANSLIT.get(c, c) for c in raw)).strip("-")
    slug = re.sub(r"(?<=[a-z])-(?=\d)", "", slug, count=1) if "-" in slug else slug
    return slug[:63].strip("-") or "machine"


def problems(snapshot: Optional[dict], online: bool, snapshot_at: Optional[int] = None) -> list[dict]:
    # Критичные (err) мешают работе машины, прочие (warn) требуют внимания; без связи неполадок не считаем.
    # Снимок уже прошёл clean_snapshot; давность точки — на момент выдачи (растёт от времени снимка)
    if not online or not snapshot:
        return []
    result = []
    for board in snapshot["boards"]:
        if not board["online"]:
            result.append({"t": f"плата «{board['name'] or board['id']}» не на связи", "tone": "err"})
    lost = [c for c in snapshot["cameras"] if c["stream"] is False]
    if len(lost) == 1:
        result.append({"t": f"нет видеопотока: «{lost[0]['name']}»", "tone": "err"})
    elif lost:
        result.append({"t": f"нет видеопотоков: {len(lost)}", "tone": "err"})
    for service in snapshot["services"]:
        if not service["ok"]:
            result.append({"t": service["text"] or f"служба {service['name']} не работает", "tone": "err"})
    used = [d["used_pct"] for d in snapshot["disks"]]
    if used and max(used) >= 90:
        result.append({"t": f"диск {round(max(used))} %", "tone": "warn"})
    profile = snapshot["profile"] or {}
    if profile.get("changed"):
        version = profile.get("version")
        result.append({"t": f"профиль изменён после v{version}" if version else "профиль изменён после версии", "tone": "warn"})
    position = snapshot["position"]
    age = None
    if position is not None and position["age_ms"] is not None:
        age = position["age_ms"] + (max(0, now_ms() - snapshot_at) if snapshot_at else 0)
    if position is None:
        result.append({"t": "нет координат", "tone": "warn"})
    elif not position["valid"] or (age or 0) > POSITION_STALE_MS:
        result.append({"t": "положение устарело", "tone": "warn", "age_ms": age})
    return result


def view_rank(view: dict) -> int:
    # Порядок списка: критичные, прочие, на связи без неполадок, нет связи, отключённые
    if view["state"] == "disabled":
        return 4
    if view["state"] == "off":
        return 3
    if any(p["tone"] == "err" for p in view["problems"]):
        return 0
    return 1 if view["problems"] else 2


class Fleet:
    def __init__(self, db: Database, advertised: list[str], machine_url: str = "", journal_days: int = 365,
                 frames: Optional[Frames] = None):
        self.db = db
        # Журнал парка (C3): срок хранения обнаружений и время последней чистки
        self.journal_days = journal_days
        self._journal_cleaned = 0
        # Картинки журнала (C6); без своих настроек — папка frames рядом с базой
        self.frames = frames or Frames(db, db.path.parent)
        # Адрес машины на портале с подстановкой {host}; пусто — без домена
        self.machine_url = machine_url
        # Адреса сервера для пула агентов: «host:port» по домену и IP
        self.advertised = advertised
        self.live: dict[str, Conn] = {}
        self._listeners: set[Listener] = set()
        self._alarms: dict[str, int] = {}
        self._unreadable: set[tuple] = set()

    # ── События для портала ──

    def subscribe(self) -> Listener:
        listener = Listener()
        self._listeners.add(listener)
        return listener

    def unsubscribe(self, listener: Listener) -> None:
        self._listeners.discard(listener)

    def publish(self, kind: str) -> None:
        for listener in list(self._listeners):
            listener.push(kind)

    # ── Соединения ──

    def current(self, conn: Conn) -> bool:
        # Соединение ещё действует: его не вытеснили, ключ не отозван, карточку не отключили
        return self.live.get(conn.fp) is conn

    def online(self, machine_id: int) -> Optional[Conn]:
        for conn in self.live.values():
            if conn.machine_id == machine_id and time.monotonic() - conn.last_beat < ONLINE_MS / 1000:
                return conn
        return None

    def connected(self, conn: Conn, public_key_b64: str) -> dict:
        # Решение по ключу после проверки подписи: welcome для агента
        now = now_ms()
        existing = self.live.get(conn.fp)
        if existing is not None:
            if time.monotonic() - existing.last_beat < ONLINE_MS / 1000:
                self._alarm(conn.fp, conn.ip)
                return {"t": "reject", "reason": "duplicate"}
            existing.close()
            self.disconnected(existing)
        request = None
        with self.db.tx() as tx:
            tx.execute("INSERT OR IGNORE INTO keys(fingerprint, public_key, first_seen_at) VALUES(?, ?, ?)", (conn.fp, public_key_b64, now))
            machine = tx.execute("SELECT * FROM machines WHERE key_fp=?", (conn.fp,)).fetchone()
            if machine is None:
                # Машина могла вернуться до очередного обхода или сразу после перезапуска сервера.
                tx.execute("DELETE FROM requests WHERE key_fp=? AND last_seen_at<?", (conn.fp, now - REQUEST_TTL_MS))
                request = tx.execute("SELECT * FROM requests WHERE key_fp=?", (conn.fp,)).fetchone()
                if request is None:
                    conn.request_id = tx.execute(
                        "INSERT INTO requests(key_fp, ip, first_seen_at, last_seen_at) VALUES(?, ?, ?, ?)", (conn.fp, conn.ip, now, now)).lastrowid
                    audit.insert(tx, "request_new", None, key=conn.fp, ip=conn.ip)
                else:
                    conn.request_id = request["id"]
                    tx.execute("UPDATE requests SET ip=?, last_seen_at=? WHERE id=?", (conn.ip, now, request["id"]))
            elif machine["state"] != "active":
                return {"t": "welcome", "state": "disabled"}
            else:
                conn.machine_id = machine["id"]
                tx.execute("UPDATE machines SET last_seen_at=?, last_ip=? WHERE id=?", (now, conn.ip, machine["id"]))
        if machine is None and request is not None and request["state"] == "rejected":
            # Отказ остаётся в силе, а обратный отсчёт в портале начинается заново.
            self.publish("requests")
            return {"t": "welcome", "state": "disabled"}
        self.live[conn.fp] = conn
        self.publish("machines" if conn.machine_id else "requests")
        if conn.machine_id:
            return {"t": "welcome", "state": "on", "card": self.card_of(conn.machine_id)}
        return {"t": "welcome", "state": "wait"}

    def _alarm(self, fp: str, ip: str) -> None:
        now = now_ms()
        if now - self._alarms.get(fp, 0) < ALARM_EVERY_MS:
            return
        self._alarms[fp] = now
        row = self.db.one("SELECT id, identity_json, card_json FROM machines WHERE key_fp=?", (fp,))
        audit.write(self.db, "key_duplicate", None, row["id"] if row else None, key=fp, ip=ip,
                    name=display_name(machine_identity(row)) if row else "")
        self.publish("machines")

    def announce(self, addresses: list[str]) -> None:
        # Новый пул адресов сервера (экран «Сеть»): машинам на связи — сразу, остальным — при подключении
        self.advertised = list(addresses)
        for conn in list(self.live.values()):
            conn.send({"t": "servers", "addresses": list(self.advertised)}, key="servers")

    def reissue_ice(self) -> None:
        # Новые адреса coturn: список ICE машинам на связи уйдёт на ближайшей плановой проверке
        for conn in self.live.values():
            conn.ice_machine = None

    def _save_seen(self, tx, conn: Conn, at: int) -> None:
        if conn.machine_id:
            tx.execute("UPDATE machines SET last_seen_at=? WHERE id=? AND key_fp=?", (at, conn.machine_id, conn.fp))
        if conn.request_id:
            tx.execute("UPDATE requests SET last_seen_at=? WHERE id=? AND key_fp=?", (at, conn.request_id, conn.fp))

    def disconnected(self, conn: Conn) -> None:
        # Последний раз на связи — время последнего принятого сигнала, а не обнаружения тишины
        if self.live.get(conn.fp) is conn:
            self.live.pop(conn.fp)
            with self.db.tx() as tx:
                self._save_seen(tx, conn, conn.last_beat_ms)
            self.publish("machines" if conn.machine_id else "requests")

    def heartbeat(self, conn: Conn, rtt_ms) -> bool:
        if not self.current(conn):
            return False
        conn.last_beat = time.monotonic()
        conn.last_beat_ms = now_ms()
        if _int(rtt_ms, 0, 600_000) is not None:
            conn.rtt_ms = rtt_ms
        if conn.last_beat_ms - conn.saved_ms >= SEEN_SAVE_MS:
            conn.saved_ms = conn.last_beat_ms
            with self.db.tx() as tx:
                self._save_seen(tx, conn, conn.last_beat_ms)
        return True

    def identity(self, conn: Conn, message: dict) -> None:
        if not self.current(conn):
            return
        broken = shape_errors(message, {"machine": dict, "position": dict, "profile": dict})
        if broken:
            self._skip(conn, "identity", broken)
            return
        identity = clean_identity(message)
        with self.db.tx() as tx:
            if message.get("machine") is None:
                table, key = ("machines", conn.machine_id) if conn.machine_id else ("requests", conn.request_id)
                row = tx.execute(f"SELECT identity_json FROM {table} WHERE id=?", (key,)).fetchone()
                identity["machine"] = load_identity(row["identity_json"])["machine"] if row else identity["machine"]
            body = dumps(identity)
            # Запись только под действующим ключом карточки: поздние сообщения отозванного соединения отбрасываются
            if conn.machine_id:
                tx.execute("UPDATE machines SET identity_json=? WHERE id=? AND key_fp=? AND state='active'", (body, conn.machine_id, conn.fp))
                # Агент прежней версии запрос не передаёт (поля нет): известный запрос остаётся
                if "card_request" in message:
                    self._take_request(tx, conn, clean_request(message.get("card_request")))
            elif conn.request_id:
                tx.execute("UPDATE requests SET identity_json=?, host=?, tag=?, last_seen_at=? WHERE id=? AND key_fp=?",
                           (body, identity["host"], identity["tag"], now_ms(), conn.request_id, conn.fp))
        self.publish("machines" if conn.machine_id else "requests")

    def _skip(self, conn: Conn, kind: str, fields: list[str]) -> None:
        # Последний исправный снимок или сведения остаются; в журнал — раз на соединение и вид
        if (conn.fp, kind) not in self._unreadable:
            self._unreadable.add((conn.fp, kind))
            logger.warning("Agent %s sent malformed %s (fields %s), kept the previous one", conn.fp, kind, ", ".join(fields))

    def snapshot(self, conn: Conn, message: dict) -> None:
        if not conn.machine_id or not self.current(conn):
            return
        broken = shape_errors(message, SNAPSHOT_SHAPE)
        if broken:
            self._skip(conn, "snapshot", broken)
            return
        text = dumps(clean_snapshot(message))
        if len(text) > SNAPSHOT_MAX:
            logger.warning("Snapshot of machine %s is too large (%s bytes), skipped", conn.machine_id, len(text))
            return
        with self.db.tx() as tx:
            tx.execute("INSERT INTO snapshots(machine_id, at, body_json) "
                       "SELECT ?, ?, ? WHERE EXISTS(SELECT 1 FROM machines WHERE id=? AND key_fp=? AND state='active') "
                       "ON CONFLICT(machine_id) DO UPDATE SET at=excluded.at, body_json=excluded.body_json",
                       (conn.machine_id, now_ms(), text, conn.machine_id, conn.fp))
        self.publish("machines")

    def expire(self) -> None:
        # Соединение без сигнала дольше 45 с закрывается: машина «нет связи»
        for conn in list(self.live.values()):
            if time.monotonic() - conn.last_beat >= ONLINE_MS / 1000:
                logger.info("Agent %s is silent for %s s, closing", conn.fp, ONLINE_MS // 1000)
                conn.close()
                self.disconnected(conn)

        cutoff = now_ms() - REQUEST_TTL_MS
        # Последний сигнал пишется в базу с интервалом. Живое соединение важнее метки на диске.
        expired = [(r['id'], cutoff) for r in self.db.query(
            "SELECT id, key_fp FROM requests WHERE last_seen_at<?", (cutoff,)) if r['key_fp'] not in self.live]
        if expired:
            with self.db.tx() as tx:
                tx.executemany("DELETE FROM requests WHERE id=? AND last_seen_at<?", expired)
            self.publish("requests")

    # ── Карточка машины на сервере (C1, ADR 0009) ──

    def _take_request(self, tx, conn: Conn, request: Optional[dict]) -> None:
        # Запрос, на который сервер уже ответил, а машина ответа ещё не получила, — не новый запрос
        row = tx.execute("SELECT card_request_json, card_resolved_json FROM machines WHERE id=? AND key_fp=?",
                         (conn.machine_id, conn.fp)).fetchone()
        if not row:
            return
        resolved = load_object(row["card_resolved_json"])
        if request and resolved and request["at"] <= (_int(resolved.get("at"), 0, TIME_MAX) or 0):
            return
        text = dumps(request) if request else None
        if text != row["card_request_json"]:
            tx.execute("UPDATE machines SET card_request_json=? WHERE id=?", (text, conn.machine_id))
            if request:
                audit.insert(tx, "card_request_new", None, conn.machine_id, card=request)

    def push_card(self, conn: Conn) -> None:
        # Правка, которую машина ещё не подтвердила, уходит один раз на соединение: агент сам повторяет запись в паспорт,
        # после переподключения — отправка заново
        if not conn.machine_id or not self.current(conn):
            return
        row = self.db.one("SELECT * FROM machines WHERE id=? AND key_fp=? AND state='active'", (conn.machine_id, conn.fp))
        if not row or row["card_rev"] <= row["card_applied_rev"] or conn.card_sent == row["card_rev"]:
            return
        message = {"t": "machine_card", "card": server_card(row), "rev": row["card_rev"]}
        resolved = load_object(row["card_resolved_json"])
        if resolved and resolved.get("outcome") in ("accepted", "rejected") and _int(resolved.get("at"), 1, TIME_MAX):
            message["resolved"] = {"at": resolved["at"], "outcome": resolved["outcome"]}
        if conn.send(message, key="machine_card"):
            conn.card_sent = row["card_rev"]

    def push_cards(self) -> None:
        for conn in list(self.live.values()):
            self.push_card(conn)

    def card_applied(self, conn: Conn, message: dict) -> None:
        rev = _int(message.get("rev"), 1, 2 ** 62)
        if not conn.machine_id or rev is None or not self.current(conn):
            return
        with self.db.tx() as tx:
            row = tx.execute("SELECT card_rev, card_applied_rev, card_resolved_json FROM machines WHERE id=? AND key_fp=?",
                             (conn.machine_id, conn.fp)).fetchone()
            if not row or rev > row["card_rev"] or rev <= row["card_applied_rev"]:
                return
            resolved = load_object(row["card_resolved_json"])
            # Ответ на запрос машина получила вместе с этой правкой или раньше
            keep = row["card_resolved_json"] if resolved and (_int(resolved.get("rev"), 1, 2 ** 62) or 0) > rev else None
            tx.execute("UPDATE machines SET card_applied_rev=?, card_resolved_json=? WHERE id=?", (rev, keep, conn.machine_id))
        self.publish("machines")

    def _card_changed(self, machine_id: int) -> None:
        conn = self.online(machine_id)
        if conn:
            self.push_card(conn)
            conn.send({"t": "state", "state": "on", "card": self.card_of(machine_id)})
        self.publish("machines")

    def edit_card(self, machine_id: int, admin: dict, card: dict, expected: Optional[dict] = None) -> dict:
        card = {key: card.get(key, "").strip() if isinstance(card.get(key, ""), str) else None for key in CARD_FIELDS}
        if any(value is None for value in card.values()):
            raise FleetError("Card fields must be strings")
        for key, limit in CARD_LIMITS.items():
            if len(card[key]) > limit:
                raise FleetError(f"Card field {key} is longer than {limit} characters")
        if card["imei"] and not re.fullmatch(r"[0-9]{15}", card["imei"]):
            raise FleetError("IMEI must be 15 digits")
        with self.db.tx() as tx:
            row = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
            if not row:
                raise FleetError("Machine not found", 404)
            current = server_card(row)
            # Форма передаёт карточку, которую видела: изменённая с тех пор — конфликт, а не перезапись
            if expected is not None and clean_card(expected) != current:
                raise FleetError("Card changed meanwhile", 409)
            if card == current:
                return self.machine(machine_id)
            tx.execute("UPDATE machines SET card_json=?, card_rev=card_rev+1 WHERE id=?", (dumps(card), machine_id))
            audit.insert(tx, "machine_card_change", admin, machine_id, fields=[key for key in CARD_FIELDS if card[key] != current[key]],
                         name=display_name(machine_identity(row), row["host_name"]))
        self._card_changed(machine_id)
        return self.machine(machine_id)

    def resolve_request(self, machine_id: int, admin: dict, at: int, accept: bool) -> dict:
        with self.db.tx() as tx:
            row = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
            if not row:
                raise FleetError("Machine not found", 404)
            request = clean_request(load_object(row["card_request_json"]))
            # Машина могла прислать новую правку, пока администратор смотрел прежнюю
            if not request or request["at"] != at:
                raise FleetError("Card request changed meanwhile", 409)
            card = clean_card(request) if accept else server_card(row)
            rev = row["card_rev"] + 1
            tx.execute("UPDATE machines SET card_json=?, card_rev=?, card_request_json=NULL, card_resolved_json=? WHERE id=?",
                       (dumps(card), rev, dumps({"at": at, "outcome": "accepted" if accept else "rejected", "rev": rev}), machine_id))
            audit.insert(tx, "card_request_accept" if accept else "card_request_reject", admin, machine_id, card=clean_card(request),
                         name=display_name(machine_identity(row), row["host_name"]))
        self._card_changed(machine_id)
        return self.machine(machine_id)

    # ── Журнал парка (C3, ADR 0010) ──

    def journal_start(self, conn: Conn) -> None:
        # Курсор досылки агенту: после подключения принятой машины и после заведения карточки
        if not conn.machine_id or not self.current(conn):
            return
        row = self.db.one("SELECT journal_seq, journal_since FROM machines WHERE id=? AND key_fp=?", (conn.machine_id, conn.fp))
        if row:
            conn.send({"t": "journal", "after": row["journal_seq"], "since": row["journal_since"]}, key="journal")

    def detections(self, conn: Conn, message: dict) -> None:
        # Пачка закрытых обнаружений: запись поверх прежней (поздняя оценка оператора), курсор — номер пачки, ответ агенту.
        # Испорченная запись пропускается, пачка принимается
        seq = _int(message.get("seq"), 0, 2 ** 62)
        if not conn.machine_id or seq is None or not self.current(conn):
            return
        items = message.get("items") if isinstance(message.get("items"), list) else []
        now = now_ms()
        rows = []
        for item in items[:JOURNAL_BATCH_MAX]:
            row = clean_detection(item)
            if row:
                rows.append((conn.machine_id, *row, now))
        with self.db.tx() as tx:
            if not tx.execute("SELECT 1 FROM machines WHERE id=? AND key_fp=? AND state='active'", (conn.machine_id, conn.fp)).fetchone():
                return
            tx.executemany(
                "INSERT INTO fleet_detections(machine_id, det_id, started_at, ended_at, class, superclass, color, camera, zone_id, "
                "zone_name, zone_priority, zone_color, lat, lon, verdict, verdict_note, verdict_at, frame, received_at) "
                "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(machine_id, det_id, started_at) DO UPDATE SET "
                "ended_at=excluded.ended_at, class=excluded.class, superclass=excluded.superclass, color=excluded.color, "
                "camera=excluded.camera, zone_id=excluded.zone_id, zone_name=excluded.zone_name, zone_priority=excluded.zone_priority, "
                "zone_color=excluded.zone_color, lat=excluded.lat, lon=excluded.lon, verdict=excluded.verdict, "
                "verdict_note=excluded.verdict_note, verdict_at=excluded.verdict_at, received_at=excluded.received_at, "
                # Поздняя оценка не трогает уже решённую судьбу картинки
                "frame=CASE WHEN fleet_detections.frame IN ('have', 'gone', 'dropped') THEN fleet_detections.frame ELSE excluded.frame END",
                rows)
            tx.execute("UPDATE machines SET journal_seq=? WHERE id=?", (seq, conn.machine_id))
        conn.send({"t": "detections_ack", "seq": seq})
        if rows:
            self.publish("detections")

    # ── Картинки журнала (C6): агент просит очередь, когда ему не мешают обновления и удалённый доступ; сервер выдаёт
    # записи этой машины без картинки, новые первыми, пока папка доступна ──

    def frames_next(self, conn: Conn) -> None:
        if not conn.machine_id or not self.current(conn):
            return
        trouble = self.frames.problem()
        rows = [] if trouble else self.db.query(
            "SELECT det_id, started_at FROM fleet_detections WHERE machine_id=? AND frame='wait' ORDER BY started_at DESC LIMIT ?",
            (conn.machine_id, FRAMES_BATCH))
        # stream — предел картинки потоком: агент, не увидевший его, картинок не шлёт
        conn.send({"t": "frames_want", "items": [{"id": r["det_id"], "started_at": r["started_at"]} for r in rows],
                   "stream": FRAME_MAX, **({"reason": trouble} if trouble else {})}, key="frames_want")

    def frame(self, conn: Conn, message: dict) -> None:
        # Управляющим сообщением: «у машины кадра больше нет» или картинка агента C6 (с рамкой, до 640 px); ответ агенту —
        # принята ли, чтобы он не слал её снова
        det_id, started = _int(message.get("id"), 0, 2 ** 62), _int(message.get("started_at"), 0, TIME_MAX)
        if not conn.machine_id or det_id is None or started is None or not self.current(conn):
            return
        key = (conn.machine_id, det_id, started)
        row = self.db.one("SELECT frame FROM fleet_detections WHERE machine_id=? AND det_id=? AND started_at=?", key)
        ok = False
        if row is None or row["frame"] != "wait":
            ok = True
        elif message.get("gone") is True:
            with self.db.tx() as tx:
                tx.execute("UPDATE fleet_detections SET frame='gone' WHERE machine_id=? AND det_id=? AND started_at=? AND frame='wait'", key)
            ok = True
        elif isinstance(message.get("jpeg"), str) and len(message["jpeg"]) <= FRAME_B64_MAX:
            try:
                jpeg = base64.b64decode(message["jpeg"], validate=True)
            except (ValueError, binascii.Error) as error:
                logger.warning("Frame %s of machine %s is not stored: %s", det_id, conn.machine_id, error)
            else:
                ok = self._store_frame(conn, key, jpeg, "")
        conn.send({"t": "frame_ack", "id": det_id, "started_at": started, "ok": ok})

    def _store_frame(self, conn: Conn, key: tuple[int, int, int], jpeg: bytes, box: str, thumb: bytes = b"") -> bool:
        # Файлы картинки и миниатюры, пометка записи, ждущей кадр
        try:
            path, size = self.frames.store(*key, jpeg, thumb)
        except (ValueError, OSError) as error:
            logger.warning("Frame %s of machine %s is not stored: %s", key[1], conn.machine_id, error)
            return False
        with self.db.tx() as tx:
            stored = tx.execute("UPDATE fleet_detections SET frame='have', frame_path=?, frame_bytes=?, frame_box=? "
                                "WHERE machine_id=? AND det_id=? AND started_at=? AND frame='wait'", (path, size, box, *key)).rowcount
        if stored:
            self.frames.added(size)
            self.frames.enforce()
            self.publish("detections")
        return True

    def admit_frame(self, conn: Conn, meta: dict) -> str:
        # Поток картинки: принятая машина в текущем соединении, по одному, размер в пределе; пустая строка — принят
        if not conn.machine_id or not self.current(conn):
            return "not available"
        size, thumb = _int(meta.get("size"), 1, FRAME_MAX), _int(meta.get("thumb", 0), 0, THUMB_MAX)
        if _int(meta.get("id"), 0, 2 ** 62) is None or _int(meta.get("started_at"), 0, TIME_MAX) is None or None in (size, thumb):
            return "bad frame"
        if conn.frame_streams:
            return "frame already in progress"
        conn.frame_streams += 1
        return ""

    async def receive_frame(self, conn: Conn, stream) -> None:
        # Картинка и миниатюра целиком (поток закрыт без причины, байтов ровно size + thumb) — в папку; рамка — для
        # портала, если машина не нарисовала её сама. Ответ агенту — frame_ack, как на управляющее сообщение
        meta = stream.meta
        det_id, started, size = meta["id"], meta["started_at"], meta["size"]
        total = size + meta.get("thumb", 0)
        data = bytearray()
        try:
            while len(data) <= total:
                chunk = await asyncio.wait_for(stream.read(65536), FRAME_IDLE_S)
                if not chunk:
                    break
                data += chunk
        except asyncio.TimeoutError:
            stream.close("timeout")
            return
        finally:
            conn.frame_streams -= 1
        if not self.current(conn):
            return
        ok = False
        if not stream.reason and len(data) == total:
            key = (conn.machine_id, det_id, started)
            row = self.db.one("SELECT frame FROM fleet_detections WHERE machine_id=? AND det_id=? AND started_at=?", key)
            ok = (row is None or row["frame"] != "wait"
                  or self._store_frame(conn, key, bytes(data[:size]), frame_box(meta), bytes(data[size:])))
        conn.send({"t": "frame_ack", "id": det_id, "started_at": started, "ok": ok})

    def frame_path(self, machine_id: int, det_id: int, started_at: int) -> Optional[str]:
        row = self.db.one("SELECT frame_path FROM fleet_detections WHERE machine_id=? AND det_id=? AND started_at=? AND frame='have'",
                          (machine_id, det_id, started_at))
        return row["frame_path"] if row else None

    def clean_journal(self) -> None:
        # Раз в час: обнаружения старше срока хранения удаляются вместе с картинками; объём картинок пересчитывается
        if time.monotonic() - self._journal_cleaned < 3600 and self._journal_cleaned:
            return
        self._journal_cleaned = time.monotonic()
        edge = now_ms() - self.journal_days * 86_400_000
        with self.db.tx() as tx:
            files = tx.execute("SELECT frame_path, frame_bytes FROM fleet_detections WHERE started_at < ? AND frame='have'", (edge,)).fetchall()
            gone = tx.execute("DELETE FROM fleet_detections WHERE started_at < ?", (edge,)).rowcount
        self.frames.remove(files)
        self.frames.recount()
        self.frames.enforce()
        if gone:
            logger.info("Fleet journal: %s detections older than %s days removed", gone, self.journal_days)

    def journal(self, machine_id: Optional[int] = None, start: Optional[int] = None, end: Optional[int] = None,
                cls: Optional[str] = None, zone: Optional[str] = None, before: Optional[tuple[int, int, int]] = None,
                limit: int = 100) -> dict:
        # Обнаружения парка, новые сверху; before — (начало, машина, номер) последней показанной записи для следующей страницы
        where, args = [], []
        for clause, value in (("d.machine_id=?", machine_id), ("d.started_at>=?", start), ("d.started_at<?", end),
                              ("d.class=?", cls), ("d.zone_name=?", zone)):
            if value is not None:
                where.append(clause)
                args.append(value)
        filters = list(where)
        if before:
            where.append("(d.started_at, d.machine_id, d.det_id) < (?, ?, ?)")
            args.extend(before)
        text = f"WHERE {' AND '.join(where)}" if where else ""
        rows = self.db.query(
            f"SELECT d.*, m.identity_json, m.card_json, m.host_name FROM fleet_detections d JOIN machines m ON m.id = d.machine_id "
            f"{text} ORDER BY d.started_at DESC, d.machine_id DESC, d.det_id DESC LIMIT ?", (*args, max(1, min(limit, 500))))
        names: dict = {}
        items = [journal_item(row, names) for row in rows]
        base = f"WHERE {' AND '.join(filters)}" if filters else ""
        filter_args = args[:len(filters)]
        total = self.db.one(f"SELECT COUNT(*) AS n FROM fleet_detections d {base}", tuple(filter_args))["n"]
        classes = [r["class"] for r in self.db.query("SELECT DISTINCT class FROM fleet_detections WHERE class != '' ORDER BY class")]
        zones = [r["zone_name"] for r in self.db.query("SELECT DISTINCT zone_name FROM fleet_detections WHERE zone_name != '' ORDER BY zone_name")]
        return {"items": items, "total": total, "classes": classes, "zones": zones, "days": self.journal_days}

    # ── Карточки ──

    def card_of(self, machine_id: int) -> dict:
        row = self.db.one("SELECT * FROM machines WHERE id=?", (machine_id,))
        identity = machine_identity(row)
        return {"name": display_name(identity, row["host_name"]), "host": row["host_name"], "org": row["org"],
                "url": self.machine_url.format(host=row["host_name"]) if self.machine_url else None}

    @staticmethod
    def _delivery(rows) -> dict:
        # Последний ход доставки релиза и профиля от агента (B6); испорченная запись — как отсутствующая
        found = {"release": None, "profile": None, "applied": None}
        for row in rows:
            try:
                body = json.loads(row["body_json"])
            except ValueError:
                continue
            if row["what"] in found and isinstance(body, dict):
                found[row["what"]] = {**body, "updated_at": row["updated_at"]}
        return found

    def machine_view(self, row, snapshot_row=None, delivery_rows=(), files: Optional[list] = None, known: Optional[dict] = None) -> dict:
        conn = self.online(row["id"]) if row["state"] == "active" else None
        state = "disabled" if row["state"] != "active" else "on" if conn else "off"
        # Сведения с видом, номером и IMEI из карточки сервера; что лежит в паспорте машины — passport
        passport = load_identity(row["identity_json"])["machine"]
        identity = machine_identity(row)
        # Испорченная запись снимка не ломает список: карточка показывается без снимка и с пометкой
        broken = False
        try:
            snapshot = clean_snapshot(json.loads(snapshot_row["body_json"])) if snapshot_row else None
            found = problems(snapshot, conn is not None, snapshot_row["at"] if snapshot_row else None)
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError) as error:
            # Список запрашивается часто: в журнал — один раз на испорченную запись
            if (row["id"], snapshot_row["at"]) not in self._unreadable:
                self._unreadable.add((row["id"], snapshot_row["at"]))
                logger.warning("Snapshot of machine %s is unreadable: %s", row["id"], error)
            snapshot, broken = None, True
            found = [{"t": "снимок состояния не читается", "tone": "warn"}] if conn else []
        delivery = self._delivery(delivery_rows)
        version = snapshot.get("version") if snapshot and isinstance(snapshot.get("version"), str) else None
        release = offer_view(current_files(self.db) if files is None else files, version, delivery["release"])
        # Залитое прямо на машину из карточки идёт раньше каталога, пока не установлено
        direct = self.db.one("SELECT * FROM direct_releases WHERE machine_id=?", (row["id"],))
        if direct and not (version and release_key(version) >= release_key(direct["tag"])):
            release = {"tag": direct["tag"], "version": direct["version"], "base": direct["base"], "sha256": direct["sha256"],
                       "size": direct["size"], "missing": False, "direct": True}
        # Номера выпусков (VERSION) по тегам, известным серверу; отозванный выпуск, на котором стоит машина
        known = versions(self.db) if known is None else known
        prev = snapshot.get("prev_version") if snapshot else ""
        numbers = {"number": known["numbers"].get(version or ""), "prev": prev or None, "prev_number": known["numbers"].get(prev or ""),
                   "recalled": known["recalled"].get(version or "") if version in known["recalled"] else None}
        return {
            "id": row["id"], "name": display_name(identity, row["host_name"]), "identity": identity,
            "org": row["org"], "note": row["note"], "host_name": row["host_name"], "state": state,
            "key_fp": row["key_fp"], "key_by": row["key_by"], "key_at": row["key_at"],
            "created_by": row["created_by"], "created_at": row["created_at"],
            "connected_at": conn.connected_at if conn else None, "last_seen_at": row["last_seen_at"],
            "ip": conn.ip if conn else row["last_ip"], "rtt_ms": conn.rtt_ms if conn else None,
            "agent": conn.agent if conn else None,
            "snapshot": snapshot, "snapshot_at": snapshot_row["at"] if snapshot_row and not broken else None,
            "problems": found,
            # Профиль, назначенный на карточке (None — действующий на машине), и ход доставки с машины
            "profile_key": row["profile_key"], "delivery": delivery,
            # Файл текущего выпуска, который достаётся машине по её версии; missing — подходящего файла нет
            "release": release,
            # Номер версии машины и предыдущей (куда откатит служба обновлений); recalled — причина отзыва её выпуска
            "version": numbers,
            # Карточка (C1): правка ждёт машину, пока та не подтвердит номер правки; запрос на смену с машины
            "card": {"rev": row["card_rev"], "pending": row["card_rev"] > row["card_applied_rev"], "passport": passport,
                     "request": clean_request(load_object(row["card_request_json"]))},
            "auto_update": bool(row["auto_update"]),
            # Профили с сервера (C4): режим и закреплённая ревизия назначенного профиля
            "profile_mode": row["profile_mode"], "profile_revision": row["profile_revision"],
        }

    def machines(self) -> list[dict]:
        snapshots = {row["machine_id"]: row for row in self.db.query("SELECT * FROM snapshots")}
        deliveries: dict[int, list] = {}
        for row in self.db.query("SELECT machine_id, what, body_json, updated_at FROM deliveries"):
            deliveries.setdefault(row["machine_id"], []).append(row)
        files, known = current_files(self.db), versions(self.db)
        views = [self.machine_view(row, snapshots.get(row["id"]), deliveries.get(row["id"], ()), files, known)
                 for row in self.db.query("SELECT * FROM machines")]
        return sorted(views, key=lambda v: (view_rank(v), v["name"].casefold(), v["id"]))

    def machine(self, machine_id: int) -> dict:
        row = self.db.one("SELECT * FROM machines WHERE id=?", (machine_id,))
        if not row:
            raise FleetError("Machine not found", 404)
        return self.machine_view(row, self.db.one("SELECT * FROM snapshots WHERE machine_id=?", (machine_id,)),
                                 self.db.query("SELECT what, body_json, updated_at FROM deliveries WHERE machine_id=?", (machine_id,)))

    def find(self, host_name: Optional[str], machine_id: Optional[str]) -> Optional[dict]:
        # Машина для входного прокси: активная карточка на связи
        if host_name:
            row = self.db.one("SELECT * FROM machines WHERE host_name=?", (host_name,))
        elif machine_id and ID_RE.fullmatch(machine_id) and int(machine_id) <= ID_MAX:
            row = self.db.one("SELECT * FROM machines WHERE id=?", (int(machine_id),))
        else:
            # Испорченная cookie выбора — как невыбранная машина
            row = None
        if not row or row["state"] != "active":
            return None
        conn = self.online(row["id"])
        return {"id": row["id"], "host_name": row["host_name"], "name": self.card_of(row["id"])["name"], "conn": conn}

    def _check_host(self, tx, host_name: str, own_id: Optional[int] = None) -> str:
        host_name = host_name.strip().lower()
        if not HOST_RE.match(host_name):
            raise FleetError("Address name: 1-63 latin letters, digits and dashes, no dash at the ends")
        clash = tx.execute("SELECT id FROM machines WHERE host_name=?", (host_name,)).fetchone()
        if clash and clash["id"] != own_id:
            raise FleetError("Address name is taken", 409)
        return host_name

    def _drop(self, fp: Optional[str]) -> None:
        # Соединение ключа отзывается сразу: его сообщения больше не обрабатываются, WebSocket закрывается следом
        conn = self.live.get(fp) if fp else None
        if conn:
            conn.close()
            self.disconnected(conn)

    def _push_state(self, fp: Optional[str], state: str, machine_id: Optional[int] = None) -> None:
        conn = self.live.get(fp) if fp else None
        if not conn:
            return
        if state == "on" and machine_id:
            conn.machine_id, conn.request_id = machine_id, None
            conn.send({"t": "state", "state": "on", "card": self.card_of(machine_id)})
            self.journal_start(conn)
        else:
            conn.send({"t": "state", "state": state})
            self._drop(fp)

    def patch(self, machine_id: int, admin: dict, org: Optional[str], note: Optional[str], host_name: Optional[str],
              expected: Optional[dict] = None) -> dict:
        with self.db.tx() as tx:
            row = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
            if not row:
                raise FleetError("Machine not found", 404)
            # Форма передаёт значения, которые видела: изменённое с тех пор другим администратором — конфликт, а не перезапись
            for key, value in (expected or {}).items():
                if key in ("org", "note", "host_name") and row[key] != value:
                    raise FleetError("Card changed meanwhile", 409)
            fields = {}
            if org is not None:
                fields["org"] = _text(org, 200)
            if note is not None:
                fields["note"] = _text(note, 2000)
            if host_name is not None:
                fields["host_name"] = self._check_host(tx, host_name, machine_id)
            for key, value in fields.items():
                tx.execute(f"UPDATE machines SET {key}=? WHERE id=?", (value, machine_id))
            audit.insert(tx, "machine_change", admin, machine_id, fields=sorted(fields),
                         name=display_name(machine_identity(row), row["host_name"]))
        conn = self.online(machine_id)
        if conn:
            conn.send({"t": "state", "state": "on", "card": self.card_of(machine_id)})
        self.publish("machines")
        return self.machine(machine_id)

    def set_auto_update(self, machine_id: int, admin: dict, on: bool) -> dict:
        # Автообновление (C2): установку отправляет плановая проверка сервера, как только релиз доставлен
        with self.db.tx() as tx:
            row = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
            if not row:
                raise FleetError("Machine not found", 404)
            if bool(row["auto_update"]) == on:
                return self.machine(machine_id)
            tx.execute("UPDATE machines SET auto_update=? WHERE id=?", (1 if on else 0, machine_id))
            audit.insert(tx, "auto_update_on" if on else "auto_update_off", admin, machine_id,
                         name=display_name(machine_identity(row), row["host_name"]))
        self.publish("machines")
        return self.machine(machine_id)

    # Автообновление всего парка (решение 04.12.2026): одной операцией на всех карточках, одна запись в журнале.
    # Выключенное — выпуск только доставляется, ставят кнопкой. Новым карточкам — по настройке сервера (meta auto_update_new)
    def auto_update_new(self) -> bool:
        row = self.db.one("SELECT value FROM meta WHERE key='auto_update_new'")
        return bool(row and row["value"] == "1")

    def set_fleet_auto_update(self, admin: dict, on: bool) -> int:
        flag = 1 if on else 0
        with self.db.tx() as tx:
            changed = tx.execute("UPDATE machines SET auto_update=? WHERE auto_update<>?", (flag, flag)).rowcount
            if changed:
                audit.insert(tx, "auto_update_all_on" if on else "auto_update_all_off", admin, None, count=changed)
        if changed:
            self.publish("machines")
        return changed

    def set_auto_update_new(self, admin: dict, on: bool) -> bool:
        with self.db.tx() as tx:
            row = tx.execute("SELECT value FROM meta WHERE key='auto_update_new'").fetchone()
            if bool(row and row["value"] == "1") != on:
                tx.execute("INSERT INTO meta(key, value) VALUES('auto_update_new', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                           ("1" if on else "0",))
                audit.insert(tx, "auto_update_new_on" if on else "auto_update_new_off", admin, None)
        return on

    def set_state(self, machine_id: int, admin: dict, active: bool) -> dict:
        with self.db.tx() as tx:
            row = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
            if not row:
                raise FleetError("Machine not found", 404)
            if row["state"] == ("active" if active else "disabled"):
                return self.machine(machine_id)
            tx.execute("UPDATE machines SET state=? WHERE id=?", ("active" if active else "disabled", machine_id))
            if not active:
                # Пропуска SSH отключённой карточки не оживают при повторном включении
                tx.execute("DELETE FROM ssh_passes WHERE machine_id=?", (machine_id,))
            audit.insert(tx, "machine_enable" if active else "machine_disable", admin, machine_id,
                         name=display_name(machine_identity(row), row["host_name"]))
        if not active:
            self._push_state(row["key_fp"], "disabled")
        self.publish("machines")
        return self.machine(machine_id)

    def delete(self, machine_id: int, admin: dict) -> None:
        with self.db.tx() as tx:
            row = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
            if not row:
                raise FleetError("Machine not found", 404)
            # Журнал карточки уходит каскадом, картинки — файлами после записи
            files = tx.execute("SELECT frame_path, frame_bytes FROM fleet_detections WHERE machine_id=? AND frame='have'", (machine_id,)).fetchall()
            tx.execute("DELETE FROM machines WHERE id=?", (machine_id,))
            audit.insert(tx, "machine_delete", admin, machine_id, name=display_name(machine_identity(row), row["host_name"]),
                         host_name=row["host_name"])
        self.frames.remove(files)
        # Ключ удалённой карточки при следующем подключении станет новой заявкой
        self._drop(row["key_fp"])
        self.publish("machines")

    # ── Заявки ──

    def requests(self, include_rejected: bool = True) -> list[dict]:
        cards = {}
        for row in self.db.query("SELECT id, identity_json, card_json, host_name FROM machines"):
            identity = machine_identity(row)
            machine = identity["machine"]
            if machine["series"] and machine["serial"]:
                cards[(machine["series"].lower(), machine["serial"].lower())] = {"id": row["id"], "name": display_name(identity, row["host_name"])}
        result = []
        now = now_ms()
        for row in self.db.query("SELECT * FROM requests ORDER BY last_seen_at DESC, id DESC"):
            if row["key_fp"] not in self.live and row["last_seen_at"] + REQUEST_TTL_MS < now:
                continue
            if row["state"] == "rejected" and not include_rejected:
                continue
            identity = load_identity(row["identity_json"])
            machine = identity["machine"]
            conn = self.live.get(row["key_fp"])
            result.append({
                "id": row["id"], "key_fp": row["key_fp"], "identity": identity, "name": display_name(identity, row["host"]),
                "host": row["host"], "tag": row["tag"], "ip": row["ip"], "first_seen_at": row["first_seen_at"],
                "last_seen_at": row["last_seen_at"], "state": row["state"], "online": conn is not None,
                "expires_at": None if conn else row["last_seen_at"] + REQUEST_TTL_MS,
                "suggested_host": suggest_host(identity),
                "match": cards.get((machine["series"].lower(), machine["serial"].lower())),
            })
        result.sort(key=lambda r: not r["online"])
        return result

    def _request(self, tx, request_id: int, key_fp: Optional[str] = None, state: Optional[str] = None):
        # Форма портала могла устареть: заявка решена другим администратором или под тем же номером уже другой ключ
        row = tx.execute("SELECT * FROM requests WHERE id=?", (request_id,)).fetchone()
        if not row or (row["key_fp"] not in self.live and row["last_seen_at"] + REQUEST_TTL_MS < now_ms()):
            raise FleetError("Request not found", 404)
        if key_fp is not None and row["key_fp"] != key_fp:
            raise FleetError("Request belongs to another key", 409)
        if state is not None and row["state"] != state:
            raise FleetError("Request is waiting" if row["state"] == "wait" else "Request is rejected", 409)
        return row

    def accept(self, request_id: int, admin: dict, key_fp: str, org: str, note: str, host_name: str, journal_days: int = 7) -> dict:
        with self.db.tx() as tx:
            row = self._request(tx, request_id, key_fp, "wait")
            if tx.execute("SELECT 1 FROM machines WHERE key_fp=?", (row["key_fp"],)).fetchone():
                raise FleetError("Key is already bound to a card", 409)
            host_name = self._check_host(tx, host_name)
            # Автообновление новой карточки — по настройке парка «Новым карточкам — включать сразу»
            auto = tx.execute("SELECT value FROM meta WHERE key='auto_update_new'").fetchone()
            machine_id = tx.execute(
                "INSERT INTO machines(key_fp, identity_json, org, note, host_name, created_by, created_at, last_seen_at, last_ip, key_by, key_at, "
                "card_json, journal_since, auto_update) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (row["key_fp"], row["identity_json"], _text(org, 200), _text(note, 2000), host_name, admin["login"], now_ms(),
                 row["last_seen_at"], row["ip"], admin["login"], now_ms(),
                 # Карточка начинается с того, что машина прислала: это уже в её паспорте, отправлять нечего
                 dumps(clean_card(load_identity(row["identity_json"])["machine"])),
                 # Журнал парка: прошлый журнал машины — на заданное число дней до заведения карточки
                 max(0, now_ms() - max(0, min(journal_days, 365)) * 86_400_000), 1 if auto and auto["value"] == "1" else 0)).lastrowid
            tx.execute("DELETE FROM requests WHERE id=?", (request_id,))
            audit.insert(tx, "machine_create", admin, machine_id, name=display_name(load_identity(row["identity_json"]), host_name),
                         key=row["key_fp"], host_name=host_name)
        self._push_state(row["key_fp"], "on", machine_id)
        self.publish("machines")
        self.publish("requests")
        return self.machine(machine_id)

    def bind(self, request_id: int, admin: dict, key_fp: str, machine_id: int, machine_key_fp: Optional[str] = None,
             check_machine_key: bool = False) -> dict:
        # Новый ключ у существующей карточки: старый ключ отзывается, его соединение рвётся.
        # Отзывается только тот ключ карточки, который видел администратор: сменённый с тех пор — конфликт
        with self.db.tx() as tx:
            row = self._request(tx, request_id, key_fp, "wait")
            machine = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
            if not machine:
                raise FleetError("Machine not found", 404)
            if check_machine_key and machine["key_fp"] != machine_key_fp:
                raise FleetError("Card key changed", 409)
            old_fp = machine["key_fp"]
            fresh = self.live.get(row["key_fp"])
            seen = max(row["last_seen_at"], fresh.last_beat_ms) if fresh else row["last_seen_at"]
            # Карточка остаётся серверной (ADR 0009): машина с новым ключом получит её в паспорт; запросы прежней машины
            # снимаются
            # Журнал парка: у машины с новым ключом свой журнал — курсор с начала, обнаружения с момента привязки
            tx.execute("UPDATE machines SET key_fp=?, identity_json=?, last_ip=?, last_seen_at=?, key_by=?, key_at=?, card_applied_rev=0, "
                       "card_request_json=NULL, card_resolved_json=NULL, journal_seq=0, journal_since=? WHERE id=?",
                       (row["key_fp"], row["identity_json"], row["ip"], seen, admin["login"], now_ms(), now_ms(), machine_id))
            tx.execute("DELETE FROM snapshots WHERE machine_id=?", (machine_id,))
            # Ход доставки присылала прежняя машина
            tx.execute("DELETE FROM deliveries WHERE machine_id=?", (machine_id,))
            # Пропуска SSH выданы для прежнего ключа машины
            tx.execute("DELETE FROM ssh_passes WHERE machine_id=?", (machine_id,))
            tx.execute("DELETE FROM requests WHERE id=?", (request_id,))
            audit.insert(tx, "machine_bind", admin, machine_id, name=display_name(machine_identity(machine), machine["host_name"]),
                         key=row["key_fp"], old_key=old_fp)
        if old_fp and old_fp != row["key_fp"]:
            self._drop(old_fp)
        if machine["state"] == "active":
            self._push_state(row["key_fp"], "on", machine_id)
        else:
            self._push_state(row["key_fp"], "disabled")
        self.publish("machines")
        self.publish("requests")
        return self.machine(machine_id)

    def reject(self, request_id: int, admin: dict, key_fp: str, restore: bool = False) -> None:
        with self.db.tx() as tx:
            row = self._request(tx, request_id, key_fp, "rejected" if restore else "wait")
            tx.execute("UPDATE requests SET state=? WHERE id=?", ("wait" if restore else "rejected", request_id))
            audit.insert(tx, "request_restore" if restore else "request_reject", admin, None,
                         name=display_name(load_identity(row["identity_json"]), row["host"]), key=row["key_fp"])
        if not restore:
            self._push_state(row["key_fp"], "disabled")
        self.publish("requests")

    def delete_request(self, request_id: int, admin: dict, key_fp: str, state: Optional[str] = None) -> None:
        with self.db.tx() as tx:
            row = self._request(tx, request_id, key_fp, state)
            tx.execute("DELETE FROM requests WHERE id=?", (request_id,))
            audit.insert(tx, "request_delete", admin, None, name=display_name(load_identity(row["identity_json"]), row["host"]),
                         key=row["key_fp"])
        self._drop(row["key_fp"])
        self.publish("requests")
