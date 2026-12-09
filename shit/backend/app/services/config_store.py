import hashlib
import json
import os
import shutil
import sqlite3
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

from app.config import settings

# Виды сущностей конфигурации машины
KINDS = (
    "place", "camera",
    "neural_config", "video_stream", "neural_slot", "tracker_defaults",
    "calibration", "correction_link", "preset", "projection", "surround_output",
    "integration", "rules", "layout", "machine", "camera_layout",
)
OPS = ("replace", "add", "remove")
# Модули места, которые профиль может выключить у устройства
PLACE_MODULES = ("neural", "birdview")
# Виды с полем place: место — id устройства
PLACED_KINDS = ("camera", "video_stream", "neural_slot", "calibration", "correction_link", "preset", "projection")
# Карточка машины: одна на машину, вместе с часовым поясом
CARD_FIELDS = ("series", "serial", "imei")
DEFAULT_CARD = {"series": "", "serial": "", "imei": "", "tz_offset_min": 180}

SCHEMA = """
CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version_id INTEGER,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    hash TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    created REAL NOT NULL,
    UNIQUE(profile_id, number)
);
CREATE TABLE IF NOT EXISTS entities (
    version_id INTEGER NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY(version_id, kind, key)
);
CREATE TABLE IF NOT EXISTS changes (
    profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    op TEXT NOT NULL,
    body TEXT,
    base_hash TEXT,
    updated REAL NOT NULL,
    PRIMARY KEY(profile_id, kind, key)
);
CREATE TABLE IF NOT EXISTS assets (
    sha256 TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    info TEXT,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS machine (
    key TEXT PRIMARY KEY,
    value TEXT
);
"""


class ConfigError(Exception):
    pass


def canon(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(obj: Any) -> str:
    return hashlib.sha256(canon(obj).encode("utf-8")).hexdigest()[:16]


def nest(flat: dict[tuple[str, str], Any]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for (kind, key), body in flat.items():
        out.setdefault(kind, {})[key] = body
    return out


def version_hash(entities: dict[tuple[str, str], Any]) -> str:
    return digest(sorted([k, key, body] for (k, key), body in entities.items()))


# Место в профиле хранит только выключенные модули; старое {name, modules} переводится
def place_body(body: Any) -> Any:
    if isinstance(body, dict) and "off" not in body and isinstance(body.get("modules"), list):
        return {"off": [module for module in PLACE_MODULES if module not in body["modules"]]}
    return body


# Устройства профиля: запись места либо хоть одна сущность на нём (так читаются и профили до явных мест)
def used_places(bodies: dict[str, dict[str, Any]], stored: Iterable[str] = ()) -> set[str]:
    places = set(stored) | set(bodies.get("place", {})) | set(bodies.get("surround_output", {}))
    for kind in PLACED_KINDS:
        places |= {body["place"] for body in bodies.get(kind, {}).values() if isinstance(body, dict) and isinstance(body.get("place"), str) and body["place"]}
    return places


# Места переводятся на устройства: ключ места, вывод 360 места и поле place сущностей
def rename_places(entities: dict[tuple[str, str], Any], mapping: dict[str, str]) -> dict[tuple[str, str], Any]:
    out: dict[tuple[str, str], Any] = {}
    for (kind, key), body in entities.items():
        if kind in ("place", "surround_output"):
            key = mapping.get(key, key)
        if kind == "place":
            body = place_body(body)
        elif kind in PLACED_KINDS and isinstance(body, dict) and body.get("place") in mapping:
            body = {**body, "place": mapping[body["place"]]}
        elif kind == "rules" and isinstance(body, dict) and isinstance((body.get("table") or {}).get("devices"), list):
            # Места устройств Искры
            body = {**body, "table": {**body["table"], "devices": [mapping.get(p, p) for p in body["table"]["devices"]]}}
        out[(kind, key)] = body
    return out


# Сущности прежней модели и старых файлов: без привязок и карточки, места — устройства, пояс — у машины
def profile_entities(entities: dict[tuple[str, str], Any], mapping: dict[str, str]) -> dict[tuple[str, str], Any]:
    result = rename_places({ref: body for ref, body in entities.items() if ref[0] != "binding" and ref != ("machine", "identity")}, mapping)
    if isinstance(result.get(("machine", "settings")), dict):
        result[("machine", "settings")] = {k: v for k, v in result[("machine", "settings")].items() if k != "tz_offset_min"}
    return result


class ConfigStore:
    def __init__(self, db_path: str, assets_dir: str, devices: Callable[[], Iterable[dict]] = lambda: ()):
        self._assets = Path(assets_dir)
        self._assets.mkdir(parents=True, exist_ok=True)
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        # Устройства машины: по ним места профиля получают имя и модули
        self._devices = devices
        # Одно соединение на процесс: чтения и записи из любых потоков идут под этой блокировкой
        self._lock = threading.RLock()
        self._depth = 0
        # Профиль, который правит перезапуск сбойного перехода (под блокировкой хранилища)
        self._unlocked: Optional[str] = None
        self._db = sqlite3.connect(db_path, check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        # Борт штатно теряет питание: каждая транзакция доходит до диска
        self._db.execute("PRAGMA synchronous=FULL")
        self._db.execute("PRAGMA foreign_keys=ON")
        if self._db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='passport'").fetchone():
            self._migrate()
        self._db.executescript(SCHEMA)

    # Паспорт уходит: привязки — места-устройства, карточка и пояс активного профиля — машине, прочие отличия — новой версией
    def _migrate(self) -> None:
        db = self._db
        with self._tx():
            db.execute("ALTER TABLE passport RENAME TO changes")
            row = db.execute("SELECT value FROM machine WHERE key='active_profile'").fetchone()
            active = row["value"] if row else None
            card = dict(DEFAULT_CARD)
            for profile in db.execute("SELECT id, name, version_id FROM profiles").fetchall():
                changes = {(r["kind"], r["key"]): r for r in db.execute("SELECT * FROM changes WHERE profile_id=?", (profile["id"],)).fetchall()}
                mapping: dict[str, str] = {}
                for (kind, key), change in changes.items():
                    device = (json.loads(change["body"]) or {}).get("device_id") if kind == "binding" and change["body"] else None
                    if device and device not in mapping.values():
                        mapping[key] = device
                base = self.version_entities(profile["version_id"])
                overlay = dict(base)
                for ref, change in changes.items():
                    if change["op"] == "remove":
                        overlay.pop(ref, None)
                    else:
                        overlay[ref] = json.loads(change["body"])
                if profile["id"] == active:
                    identity = overlay.get(("machine", "identity")) or {}
                    card.update({key: str(identity[key]) for key in CARD_FIELDS if isinstance(identity, dict) and identity.get(key)})
                    tz = (overlay.get(("machine", "settings")) or {}).get("tz_offset_min")
                    if type(tz) is int and -720 <= tz <= 840:
                        card["tz_offset_min"] = tz
                for version in db.execute("SELECT id FROM versions WHERE profile_id=?", (profile["id"],)).fetchall():
                    entities = profile_entities(self.version_entities(version["id"]), mapping)
                    db.execute("DELETE FROM entities WHERE version_id=?", (version["id"],))
                    db.executemany("INSERT INTO entities(version_id, kind, key, body) VALUES (?,?,?,?)",
                                   [(version["id"], kind, key, canon(body)) for (kind, key), body in entities.items()])
                    db.execute("UPDATE versions SET hash=? WHERE id=?", (version_hash(entities), version["id"]))
                db.execute("DELETE FROM changes WHERE profile_id=?", (profile["id"],))
                folded = profile_entities(overlay, mapping)
                if version_hash(folded) != version_hash(profile_entities(base, mapping)):
                    self._write_version(db, profile["id"], profile["name"], folded, "перенос паспорта", True)
            db.execute("INSERT INTO machine(key, value) VALUES ('card', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (canon(card),))

    def close(self) -> None:
        self._db.close()

    def _tx(self):
        return _Transaction(self)

    def transaction(self):
        return self._tx()

    # ── Файлы ──

    def asset_path(self, sha: str) -> Path:
        return self._assets / sha

    def put_asset_file(self, src: Path, name: str, info: Optional[dict] = None) -> str:
        h = hashlib.sha256()
        with open(src, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        sha = h.hexdigest()
        dst = self.asset_path(sha)
        if not dst.exists():
            fd, tmp = tempfile.mkstemp(dir=self._assets, prefix=".in-")
            with os.fdopen(fd, "wb") as out, open(src, "rb") as f:
                shutil.copyfileobj(f, out, 1 << 20)
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp, dst)
        with self._tx() as db:
            db.execute(
                "INSERT OR IGNORE INTO assets(sha256, name, size, info, created) VALUES (?,?,?,?,?)",
                (sha, name, dst.stat().st_size, canon(info) if info else None, time.time()),
            )
            if info:
                db.execute("UPDATE assets SET info=? WHERE sha256=? AND info IS NULL", (canon(info), sha))
        return sha

    def set_asset_info(self, sha: str, info: dict) -> None:
        with self._tx() as db:
            db.execute("UPDATE assets SET info=? WHERE sha256=?", (canon(info), sha))

    def assets(self, shas: Optional[Iterable[str]] = None) -> dict[str, dict]:
        with self._lock:
            rows = self._db.execute("SELECT sha256, name, size, info, created FROM assets ORDER BY created").fetchall()
        wanted = set(shas) if shas is not None else None
        return {
            r["sha256"]: {
                "name": r["name"], "size": r["size"], "created": r["created"],
                "info": json.loads(r["info"]) if r["info"] else None,
            }
            for r in rows if wanted is None or r["sha256"] in wanted
        }

    # ── Профили и версии ──

    def _summary(self, p: sqlite3.Row, active: Optional[str]) -> dict:
        versions = [
            {"id": v["id"], "number": v["number"], "hash": v["hash"], "label": v["label"], "created": v["created"]}
            for v in self._db.execute(
                "SELECT * FROM versions WHERE profile_id=? ORDER BY number", (p["id"],)
            ).fetchall()
        ]
        changes = self._db.execute("SELECT COUNT(*) FROM changes WHERE profile_id=?", (p["id"],)).fetchone()[0]
        # Ядро профиля — интеграция рабочего состояния: по ней интерфейс узнаёт тип машины
        settings = self._db.execute(
            "SELECT body FROM changes WHERE profile_id=? AND kind='machine' AND key='settings' AND op!='remove'", (p["id"],)
        ).fetchone() or self._db.execute(
            "SELECT body FROM entities WHERE version_id=? AND kind='machine' AND key='settings'", (p["version_id"],)
        ).fetchone()
        integration = (json.loads(settings["body"]) or {}).get("active_integration") or "" if settings else ""
        return {
            "id": p["id"], "name": p["name"], "version_id": p["version_id"],
            "active": p["id"] == active, "versions": versions, "changes": changes,
            "integration": integration,
        }

    def profiles(self) -> list[dict]:
        with self._lock:
            active = self.active_profile()
            return [self._summary(p, active) for p in self._db.execute("SELECT * FROM profiles ORDER BY created").fetchall()]

    # Строка списка профилей для одного профиля: общее состояние читает её каждый такт, перебирать все незачем
    def profile_summary(self, profile_id: str) -> Optional[dict]:
        with self._lock:
            row = self._db.execute("SELECT * FROM profiles WHERE id=?", (profile_id,)).fetchone()
            return self._summary(row, self.active_profile()) if row else None

    def profile(self, profile_id: str) -> dict:
        with self._lock:
            row = self._db.execute("SELECT * FROM profiles WHERE id=?", (profile_id,)).fetchone()
        if not row:
            raise ConfigError(f"profile {profile_id!r} not found")
        return dict(row)

    def create_version(
        self, profile_id: str, name: str, entities: dict[tuple[str, str], Any], label: str = "", select: bool = True
    ) -> dict:
        self._assert_editable(profile_id)
        for kind, _ in entities:
            if kind not in KINDS:
                raise ConfigError(f"kind {kind!r} is not allowed in a profile")
        with self._tx() as db:
            self._assert_editable(profile_id)
            return self._write_version(db, profile_id, name, entities, label, select)

    def _write_version(
        self, db: sqlite3.Connection, profile_id: str, name: str, entities: dict[tuple[str, str], Any], label: str, select: bool
    ) -> dict:
        vhash = version_hash(entities)
        if not db.execute("SELECT 1 FROM profiles WHERE id=?", (profile_id,)).fetchone():
            db.execute(
                "INSERT INTO profiles(id, name, version_id, created) VALUES (?,?,NULL,?)",
                (profile_id, name, time.time()),
            )
        same = db.execute(
            "SELECT * FROM versions WHERE profile_id=? AND hash=?", (profile_id, vhash)
        ).fetchone()
        if same:
            if select:
                db.execute("UPDATE profiles SET version_id=? WHERE id=?", (same["id"], profile_id))
            return {"id": same["id"], "number": same["number"], "hash": vhash, "created": False}
        number = db.execute(
            "SELECT COALESCE(MAX(number), 0) + 1 FROM versions WHERE profile_id=?", (profile_id,)
        ).fetchone()[0]
        cur = db.execute(
            "INSERT INTO versions(profile_id, number, hash, label, created) VALUES (?,?,?,?,?)",
            (profile_id, number, vhash, label, time.time()),
        )
        version_id = cur.lastrowid
        db.executemany(
            "INSERT INTO entities(version_id, kind, key, body) VALUES (?,?,?,?)",
            [(version_id, kind, key, canon(body)) for (kind, key), body in entities.items()],
        )
        db.execute("UPDATE profiles SET version_id=? WHERE id=? AND (? OR version_id IS NULL)", (version_id, profile_id, select))
        return {"id": version_id, "number": number, "hash": vhash, "created": True}

    def select_version(self, profile_id: str, version_id: int) -> None:
        self._assert_editable(profile_id)
        with self._tx() as db:
            self._assert_editable(profile_id)
            row = db.execute(
                "SELECT 1 FROM versions WHERE id=? AND profile_id=?", (version_id, profile_id)
            ).fetchone()
            if not row:
                raise ConfigError(f"version {version_id} of {profile_id!r} not found")
            db.execute("UPDATE profiles SET version_id=? WHERE id=?", (version_id, profile_id))

    def delete_version(self, profile_id: str, version_id: int) -> None:
        self._assert_editable()
        if self.profile(profile_id)["version_id"] == version_id:
            raise ConfigError("selected version cannot be deleted")
        with self._tx() as db:
            self._assert_editable()
            db.execute("DELETE FROM versions WHERE id=? AND profile_id=?", (version_id, profile_id))

    def delete_profile(self, profile_id: str) -> None:
        self._assert_editable()
        if self.active_profile() == profile_id:
            raise ConfigError("active profile cannot be deleted")
        with self._tx() as db:
            self._assert_editable()
            db.execute("DELETE FROM profiles WHERE id=?", (profile_id,))

    def active_profile(self) -> Optional[str]:
        with self._lock:
            row = self._db.execute("SELECT value FROM machine WHERE key='active_profile'").fetchone()
        return row["value"] if row else None

    def profile_transition(self) -> Optional[dict]:
        with self._lock:
            row = self._db.execute("SELECT value FROM machine WHERE key='profile_transition'").fetchone()
        return json.loads(row["value"]) if row and row["value"] else None

    def context(self) -> str:
        with self._lock:
            profile = self.active_profile() or ""
            version = self.profile(profile)["version_id"] if profile else ""
            return f"{profile}:{version}:{(self.profile_transition() or {}).get('id', '')}"

    # Перезапуск сбойного перехода правит его цель: новый переход записывается в той же транзакции
    @contextmanager
    def unlocked(self, profile_id: str):
        with self._tx():
            self._unlocked = profile_id
            try:
                yield
            finally:
                self._unlocked = None

    def is_repairing(self, profile_id: str) -> bool:
        transition = self.profile_transition()
        return bool(transition and transition["phase"] == "repairing" and transition["profile_id"] == profile_id)

    # Цель сорванного перехода правится во время исправления и внутри его перезапуска; остальное ждёт конца перехода
    def _assert_editable(self, profile_id: Optional[str] = None) -> None:
        if profile_id and profile_id == self._unlocked:
            return
        transition = self.profile_transition()
        if transition and transition["phase"] != "complete":
            if profile_id and self.is_repairing(profile_id):
                return
            raise ConfigError("A profile transition is in progress")

    def machine_card(self) -> dict:
        with self._lock:
            row = self._db.execute("SELECT value FROM machine WHERE key='card'").fetchone()
        return {**DEFAULT_CARD, **(json.loads(row["value"]) if row and row["value"] else {})}

    def set_machine_card(self, card: dict) -> None:
        with self._tx() as db:
            db.execute(
                "INSERT INTO machine(key, value) VALUES ('card', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (canon({**DEFAULT_CARD, **card}),),
            )

    def save_profile_transition(self, state: dict) -> None:
        with self._tx() as db:
            db.execute(
                "INSERT INTO machine(key, value) VALUES ('profile_transition', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (canon(state),),
            )

    def set_active(self, profile_id: str) -> None:
        self.profile(profile_id)
        with self._tx() as db:
            db.execute(
                "INSERT INTO machine(key, value) VALUES ('active_profile', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (profile_id,),
            )

    def version_entities(self, version_id: Optional[int]) -> dict[tuple[str, str], Any]:
        if version_id is None:
            return {}
        with self._lock:
            rows = self._db.execute(
                "SELECT kind, key, body FROM entities WHERE version_id=?", (version_id,)
            ).fetchall()
        return {(r["kind"], r["key"]): json.loads(r["body"]) for r in rows}

    def version(self, version_id: int) -> dict:
        with self._lock:
            row = self._db.execute("SELECT * FROM versions WHERE id=?", (version_id,)).fetchone()
        if not row:
            raise ConfigError(f"version {version_id} not found")
        return dict(row)

    # ── Рабочее состояние: изменения профиля после выбранной версии ──

    def changes(self, profile_id: str) -> dict[tuple[str, str], dict]:
        with self._lock:
            rows = self._db.execute("SELECT * FROM changes WHERE profile_id=?", (profile_id,)).fetchall()
        return {
            (r["kind"], r["key"]): {
                "op": r["op"], "body": json.loads(r["body"]) if r["body"] is not None else None,
                "updated": r["updated"],
            }
            for r in rows
        }

    def _profile_body(self, profile_id: str, kind: str, key: str) -> Optional[Any]:
        with self._lock:
            version_id = self.profile(profile_id)["version_id"]
            row = self._db.execute(
                "SELECT body FROM entities WHERE version_id=? AND kind=? AND key=?", (version_id, kind, key)
            ).fetchone()
        return json.loads(row["body"]) if row else None

    def put(self, profile_id: str, kind: str, key: str, body: Any) -> str:
        self._assert_editable(profile_id)
        if kind not in KINDS:
            raise ConfigError(f"unknown kind {kind!r}")
        base = self._profile_body(profile_id, kind, key)
        if base is not None and canon(base) == canon(body):
            self.reset(profile_id, kind, key)
            return "profile"
        op = "replace" if base is not None else "add"
        with self._tx() as db:
            self._assert_editable(profile_id)
            db.execute(
                "INSERT INTO changes(profile_id, kind, key, op, body, base_hash, updated) VALUES (?,?,?,?,?,?,?) "
                "ON CONFLICT(profile_id, kind, key) DO UPDATE SET op=excluded.op, body=excluded.body, "
                "base_hash=excluded.base_hash, updated=excluded.updated",
                (profile_id, kind, key, op, canon(body), digest(base) if base is not None else None, time.time()),
            )
        return op

    def remove(self, profile_id: str, kind: str, key: str) -> str:
        self._assert_editable(profile_id)
        base = self._profile_body(profile_id, kind, key)
        if base is None:
            self.reset(profile_id, kind, key)
            return "gone"
        with self._tx() as db:
            self._assert_editable(profile_id)
            db.execute(
                "INSERT INTO changes(profile_id, kind, key, op, body, base_hash, updated) VALUES (?,?,?,?,NULL,?,?) "
                "ON CONFLICT(profile_id, kind, key) DO UPDATE SET op=excluded.op, body=NULL, "
                "base_hash=excluded.base_hash, updated=excluded.updated",
                (profile_id, kind, key, "remove", digest(base), time.time()),
            )
        return "remove"

    def reset(self, profile_id: str, kind: str, key: str) -> None:
        self._assert_editable(profile_id)
        with self._tx() as db:
            self._assert_editable(profile_id)
            db.execute(
                "DELETE FROM changes WHERE profile_id=? AND kind=? AND key=?", (profile_id, kind, key)
            )

    # Рабочее состояние становится новой выбранной версией; изменений после неё нет
    def save_version(self, profile_id: str, label: str = "") -> dict:
        with self._tx() as db:
            prof = self.profile(profile_id)
            version = self.create_version(profile_id, prof["name"], self._overlay(profile_id), label=label)
            db.execute("DELETE FROM changes WHERE profile_id=?", (profile_id,))
            return version

    # Откат: рабочее состояние заменяется версией, несохранённые изменения отбрасываются
    def rollback(self, profile_id: str, version_id: int) -> None:
        with self._tx() as db:
            self.select_version(profile_id, version_id)
            db.execute("DELETE FROM changes WHERE profile_id=?", (profile_id,))

    # Рабочее состояние профиля без мест из устройств: им пишутся версии и файлы
    def working(self, profile_id: str) -> dict[tuple[str, str], Any]:
        return self._overlay(profile_id)

    # ── Действующая конфигурация ──

    def _overlay(self, profile_id: str) -> dict[tuple[str, str], Any]:
        flat = self.version_entities(self.profile(profile_id)["version_id"])
        for (kind, key), ov in self.changes(profile_id).items():
            if ov["op"] == "remove":
                flat.pop((kind, key), None)
            else:
                flat[(kind, key)] = ov["body"]
        return flat

    def effective(self, profile_id: Optional[str] = None) -> dict:
        profile_id = profile_id or self.active_profile()
        if not profile_id:
            return {"profile": None, "entities": {}, "removed": [], "broken": []}
        prof = self.profile(profile_id)
        base = self.version_entities(prof["version_id"])

        entities: dict[str, dict[str, dict]] = {}
        for (kind, key), body in base.items():
            entities.setdefault(kind, {})[key] = {"body": body, "state": "profile"}
        removed = []
        for (kind, key), ov in self.changes(profile_id).items():
            in_profile = (kind, key) in base
            if ov["op"] == "remove":
                entities.get(kind, {}).pop(key, None)
                removed.append({"kind": kind, "key": key, "in_profile": in_profile})
                continue
            entities.setdefault(kind, {})[key] = {"body": ov["body"], "state": "replaced" if in_profile else "added"}

        # Места — устройства, которые профиль использует: модули по отчёту устройства без выключенных в профиле.
        # Устройства нет в машине — место отсутствующее, без модулей
        stored = entities.pop("place", {})
        devices = {device["id"]: device for device in self._devices()}
        places = {}
        for key in sorted(used_places({kind: {k: e["body"] for k, e in items.items()} for kind, items in entities.items()}, stored)):
            entry = stored.get(key)
            body = (entry or {}).get("body") or {}
            device = devices.get(key)
            if device:
                available = [module for module in PLACE_MODULES if module in (device.get("modules") or [])]
                off = set(body.get("off") or [])
                place = {"name": device.get("name") or key, "available": available, "modules": [m for m in available if m not in off]}
            else:
                place = {"name": body.get("name") or key, "available": [], "modules": [], "missing": True}
            places[key] = {"body": place, "state": entry["state"] if entry else "profile"}
        if places:
            entities["place"] = places

        bodies = {kind: {key: e["body"] for key, e in items.items()} for kind, items in entities.items()}
        broken = check_refs(bodies) + self._missing_assets(bodies)
        return {
            "profile": {"id": prof["id"], "name": prof["name"], "version_id": prof["version_id"]},
            "entities": entities, "removed": removed, "broken": broken,
        }

    def _missing_assets(self, bodies: dict[str, dict[str, Any]]) -> list[dict]:
        known = set(self.assets().keys())
        out = []
        for kind, items in bodies.items():
            for key, body in items.items():
                for name, sha in (body.get("_assets") or {}).items() if isinstance(body, dict) else ():
                    if sha not in known:
                        out.append({"kind": kind, "key": key, "ref": f"asset/{name}", "field": "_assets"})
        return out


# Вложенные транзакции сливаются во внешнюю: BEGIN и COMMIT/ROLLBACK только на первом уровне
class _Transaction:
    def __init__(self, store: ConfigStore):
        self._store = store

    def __enter__(self) -> sqlite3.Connection:
        s = self._store
        s._lock.acquire()
        if s._depth == 0:
            s._db.execute("BEGIN IMMEDIATE")
        s._depth += 1
        return s._db

    def __exit__(self, exc_type, exc, tb) -> None:
        s = self._store
        s._depth -= 1
        try:
            if s._depth == 0:
                s._db.execute("ROLLBACK" if exc_type else "COMMIT")
        finally:
            s._lock.release()


# Что показывает раскладка: камеры и виртуальные камеры отображений — выводы слотов и вывод 360
def viewable(bodies: dict[str, dict[str, Any]]) -> set[str]:
    outputs = {cfg["stream_id"] for body in bodies.get("surround_output", {}).values() if isinstance(body, dict)
               for cfg in (body.get("configs") or {}).values() if isinstance(cfg, dict) and cfg.get("stream_id")}
    outputs |= {f"stream_{body.get('config_id')}_{body.get('stream_id')}" for body in bodies.get("neural_slot", {}).values()}
    return set(bodies.get("camera", {})) | outputs


def check_refs(bodies: dict[str, dict[str, Any]]) -> list[dict]:
    broken: list[dict] = []

    def has(kind: str, key: Any) -> bool:
        return isinstance(key, str) and key in bodies.get(kind, {})

    def need(kind: str, key: str, ref_kind: str, ref_key: Any, field: str) -> None:
        if not has(ref_kind, ref_key):
            broken.append({"kind": kind, "key": key, "ref": f"{ref_kind}/{ref_key}", "field": field})

    def items(kind: str):
        return bodies.get(kind, {}).items()

    for kind in PLACED_KINDS:
        for key, body in items(kind):
            if body.get("place") is not None:
                need(kind, key, "place", body["place"], "place")
    for key, _ in items("surround_output"):
        need("surround_output", key, "place", key, "key")

    for key, body in items("video_stream"):
        for tile in body.get("tiles") or []:
            need("video_stream", key, "camera", tile.get("camera"), "tiles.camera")
        for config_id, per_camera in (body.get("zones") or {}).items():
            need("video_stream", key, "neural_config", config_id, "zones")
            catalog = {z.get("id") for z in (bodies.get("neural_config", {}).get(config_id) or {}).get("zones") or []}
            for camera_id, polygons in (per_camera or {}).items():
                need("video_stream", key, "camera", camera_id, f"zones.{config_id}")
                for polygon in polygons or []:
                    if has("neural_config", config_id) and polygon.get("zone") not in catalog:
                        broken.append({
                            "kind": "video_stream", "key": key,
                            "ref": f"neural_config/{config_id}/zone/{polygon.get('zone')}",
                            "field": f"zones.{config_id}.{camera_id}",
                        })

    for key, body in items("neural_slot"):
        need("neural_slot", key, "video_stream", body.get("stream_id"), "stream_id")
        need("neural_slot", key, "neural_config", body.get("config_id"), "config_id")

    for key, body in items("correction_link"):
        need("correction_link", key, "camera", key, "key")
        need("correction_link", key, "calibration", body.get("config"), "config")

    for key, body in items("preset"):
        for place, cam in (body.get("cameras") or {}).items():
            if cam.get("camera_id"):
                need("preset", key, "camera", cam["camera_id"], f"cameras.{place}.camera_id")
            if cam.get("calibration"):
                need("preset", key, "calibration", cam["calibration"], f"cameras.{place}.calibration")

    for key, body in items("projection"):
        if body.get("preset"):
            need("projection", key, "preset", body["preset"], "preset")
        else:
            # плата отвергает весь пакет 360, если у проекции пуст preset
            broken.append({"kind": "projection", "key": key, "ref": "preset/—", "field": "preset"})
        for place, cam in (body.get("cameras") or {}).items():
            if cam.get("camera_id"):
                need("projection", key, "camera", cam["camera_id"], f"cameras.{place}.camera_id")
        surround = body.get("surround") or {}
        if surround.get("preset"):
            need("projection", key, "preset", surround["preset"], "surround.preset")
        for camera_id, calib in (surround.get("calibration") or {}).items():
            need("projection", key, "calibration", calib, f"surround.calibration.{camera_id}")

    for key, body in items("surround_output"):
        for export_id, cfg in (body.get("configs") or {}).items():
            need("surround_output", key, "projection", export_id, "configs")
            for place, camera_id in (cfg.get("cameras") or {}).items():
                if camera_id:
                    need("surround_output", key, "camera", camera_id, f"configs.{export_id}.cameras.{place}")

    shown = viewable(bodies)
    for key, body in items("layout"):
        for cell, camera_id in (body.get("activeCells") or {}).items():
            if camera_id and camera_id not in shown:
                broken.append({"kind": "layout", "key": key, "ref": f"camera/{camera_id}", "field": f"activeCells.{cell}"})
        for field in ("detections", "streams", "corrections"):
            for camera_id in (body.get(field) or {}):
                if camera_id not in shown:
                    broken.append({"kind": "layout", "key": key, "ref": f"camera/{camera_id}", "field": field})

    for key, body in items("machine"):
        if body.get("active_integration"):
            need("machine", key, "integration", body["active_integration"], "active_integration")
    for key, body in items("rules"):
        need("rules", key, "integration", key, "key")
        table = body.get("table") or {}
        for field in ("models", "danger_override"):
            for config_id in table.get(field) or {}:
                need("rules", key, "neural_config", config_id, f"table.{field}")
        cameras = table.get("cameras") or {}
        camera_ids = cameras if isinstance(cameras, dict) else [row.get("camera_id") for row in cameras]
        for camera_id in camera_ids:
            if camera_id:
                need("rules", key, "camera", camera_id, "table.cameras")
        # Камера КЖТ
        if isinstance(table.get("camera_id"), str) and table["camera_id"]:
            need("rules", key, "camera", table["camera_id"], "table.camera_id")
        # Места устройств Искры
        for place in table.get("devices") or []:
            if place:
                need("rules", key, "place", place, "table.devices")

    return broken


_store: Optional[ConfigStore] = None


def get_store() -> ConfigStore:
    global _store
    if _store is None:
        from app.services.devices import registry

        _store = ConfigStore(settings.CONFIG_DB, settings.CONFIG_ASSETS_DIR, registry.devices)
    return _store
