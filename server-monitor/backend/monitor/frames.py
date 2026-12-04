# Картинки журнала парка (C6): главный кадр обнаружения присылает агент — потоком туннеля в разрешении из настроек машины,
# агент C6 — управляющим сообщением с рамкой, до 640 px. Папку и предел объёма выбирает
# администратор на портале (meta: frames_dir, frames_limit_gb). Папка — под каталогом данных сервера или под корнями дисков
# хоста (MONITOR_FRAMES_ROOTS, в compose — /mnt). Путь картинки хранится в записи журнала: после смены папки прежние
# картинки остаются там, где лежали

import os
import shutil
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Optional

from monitor import audit
from monitor.db import Database

GB = 1 << 30
# Картинка потоком и картинка управляющим сообщением агента C6
FRAME_MAX = 8 * 1024 * 1024
LEGACY_FRAME_MAX = 512 * 1024
# Миниатюра для списков портала, которую агент шлёт вслед за картинкой
THUMB_MAX = 256 * 1024
# Свободного места на диске папки меньше — картинки не принимаются
FREE_MIN = GB
DEFAULT_LIMIT_GB = 20
LIMIT_MAX_GB = 100_000
# Сверх предела удаляются самые старые картинки до этой доли предела
TARGET = 0.9
JPEG_MAGIC = b"\xff\xd8\xff"


class FramesError(ValueError):
    pass


def _mounts() -> list[Path]:
    # Точки монтирования контейнера; без /proc (проверки на Windows) — пусто
    try:
        lines = Path("/proc/self/mounts").read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    found = []
    for line in lines:
        parts = line.split()
        if len(parts) > 1:
            found.append(Path(parts[1].replace("\\040", " ")))
    return found


def _usage(path: Path) -> Optional[dict]:
    try:
        usage = shutil.disk_usage(path)
    except OSError:
        return None
    return {"total": usage.total, "free": usage.free}


class Frames:
    def __init__(self, db: Database, data_dir: Path, roots: tuple[Path, ...] = ()):
        self.db = db
        self.default = data_dir / "frames"
        self.roots = (data_dir, *roots)
        # Объём сохранённых картинок, байт: считается при первом обращении и после чистки, дальше ведётся по записи и удалению
        self._used: Optional[int] = None

    # ── Настройки ──

    def _meta(self, key: str) -> Optional[str]:
        row = self.db.one("SELECT value FROM meta WHERE key=?", (key,))
        return row["value"] if row else None

    def folder(self) -> Path:
        value = self._meta("frames_dir")
        return Path(value) if value else self.default

    def limit_gb(self) -> int:
        value = self._meta("frames_limit_gb")
        return int(value) if value and value.isdigit() else DEFAULT_LIMIT_GB

    def allowed(self, path: Path) -> bool:
        return any(path == root or root in path.parents for root in self.roots)

    def used(self) -> int:
        if self._used is None:
            self._used = self.db.one("SELECT COALESCE(SUM(frame_bytes), 0) AS n FROM fleet_detections WHERE frame='have'")["n"]
        return self._used

    def problem(self) -> Optional[str]:
        # Почему картинки сейчас не принимаются; None — принимаются
        folder = self.folder()
        try:
            folder.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            return f"папка недоступна: {error.strerror or error}"
        if not os.access(folder, os.W_OK):
            return "в папку нельзя писать"
        usage = _usage(folder)
        if usage is None:
            return "диск папки не читается"
        if usage["free"] < FREE_MIN:
            return "на диске папки меньше 1 ГБ"
        return None

    def view(self) -> dict:
        folder = self.folder()
        usage = _usage(folder) if folder.exists() else None
        # Диски для выбора: каталог данных и точки монтирования под корнями дисков хоста
        places = [self.roots[0]] + sorted({m for m in _mounts() if any(m == r or r in m.parents for r in self.roots[1:])})
        disks = []
        for place in places:
            found = _usage(place)
            if found:
                disks.append({"path": str(place), **found})
        return {"dir": str(folder), "default": str(self.default), "limit_gb": self.limit_gb(), "used": self.used(),
                "total": usage["total"] if usage else None, "free": usage["free"] if usage else None, "problem": self.problem(),
                "roots": [str(r) for r in self.roots], "disks": disks}

    def configure(self, admin: dict, folder: str, limit_gb: int) -> dict:
        raw = folder.strip()
        if not raw.startswith("/") or "\\" in raw or any(part in (".", "..") for part in PurePosixPath(raw).parts):
            raise FramesError("Папка — полный путь без . и ..")
        path = Path(os.path.normpath(raw))
        if not self.allowed(path):
            raise FramesError(f"Папка должна быть внутри {' или '.join(str(r) for r in self.roots)}")
        if not 0 <= limit_gb <= LIMIT_MAX_GB:
            raise FramesError("Предел — от 0 до 100000 ГБ")
        try:
            path.mkdir(parents=True, exist_ok=True)
            probe = path / ".write-check"
            probe.write_bytes(b"")
            probe.unlink()
        except OSError as error:
            raise FramesError(f"В папку нельзя писать: {error.strerror or error}")
        with self.db.tx() as tx:
            for key, value in (("frames_dir", str(path)), ("frames_limit_gb", str(limit_gb))):
                tx.execute("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))
            audit.insert(tx, "frames_storage", admin, dir=str(path), limit_gb=limit_gb)
        self.enforce()
        return self.view()

    # ── Файлы ──

    def store(self, machine_id: int, det_id: int, started_at: int, jpeg: bytes, thumb: bytes = b"") -> tuple[str, int]:
        # Файлы картинки и миниатюры (пустая — без неё), путь картинки и размер обоих; запись журнала обновляет вызывающий
        if not jpeg.startswith(JPEG_MAGIC) or len(jpeg) > FRAME_MAX:
            raise FramesError("not a jpeg frame")
        if thumb and (not thumb.startswith(JPEG_MAGIC) or len(thumb) > THUMB_MAX):
            raise FramesError("not a jpeg thumbnail")
        trouble = self.problem()
        if trouble:
            raise FramesError(trouble)
        folder = self.folder() / str(machine_id) / time_folder(started_at)
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"{det_id}-{started_at}.jpg"
        for target, data in ((path, jpeg), (thumb_path(path), thumb)):
            if not data:
                thumb_path(path).unlink(missing_ok=True)
                continue
            tmp = target.with_name(target.name + ".tmp")
            tmp.write_bytes(data)
            os.replace(tmp, target)
        return str(path), len(jpeg) + len(thumb)

    def added(self, size: int) -> None:
        # Запись уже в базе: несчитанный объём при первом обращении включит её сам
        if self._used is not None:
            self._used += size

    def remove(self, rows) -> None:
        # Файлы удалённых или вытесненных записей (frame_path, frame_bytes); пропавший файл — не ошибка
        freed = 0
        for row in rows:
            if row["frame_path"]:
                try:
                    Path(row["frame_path"]).unlink()
                except FileNotFoundError:
                    pass
                except OSError:
                    continue
                try:
                    thumb_path(Path(row["frame_path"])).unlink(missing_ok=True)
                except OSError:
                    pass
            freed += row["frame_bytes"] or 0
        if self._used is not None:
            self._used = max(0, self._used - freed)

    def enforce(self) -> int:
        # Сверх предела — самые старые картинки удаляются, запись журнала остаётся с пометкой dropped (повторно не просится)
        limit = self.limit_gb() * GB
        if not limit or self.used() <= limit:
            return 0
        target, gone = int(limit * TARGET), 0
        while self.used() > target:
            rows = self.db.query("SELECT machine_id, det_id, started_at, frame_path, frame_bytes FROM fleet_detections "
                                 "WHERE frame='have' ORDER BY started_at LIMIT 500")
            if not rows:
                self._used = 0
                break
            # Из пачки старейших — ровно столько, чтобы опуститься до цели
            over, cut = self.used() - target, 0
            while cut < len(rows) and over > 0:
                over -= rows[cut]["frame_bytes"] or 0
                cut += 1
            rows = rows[:max(1, cut)]
            with self.db.tx() as tx:
                tx.executemany("UPDATE fleet_detections SET frame='dropped', frame_path='', frame_bytes=0 "
                               "WHERE machine_id=? AND det_id=? AND started_at=?", [(r["machine_id"], r["det_id"], r["started_at"]) for r in rows])
            self.remove(rows)
            gone += len(rows)
        return gone

    def recount(self) -> None:
        self._used = None


def thumb_path(path: Path) -> Path:
    # Миниатюра лежит рядом с картинкой: 12-1765000000000.jpg → 12-1765000000000.thumb.jpg
    return path.with_name(path.stem + ".thumb.jpg")


def time_folder(started_at: int) -> str:
    # Месяц обнаружения по UTC: по папкам видно, что и за когда лежит
    return datetime.fromtimestamp(started_at / 1000, timezone.utc).strftime("%Y-%m")
