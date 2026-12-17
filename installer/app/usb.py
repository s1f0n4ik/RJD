from __future__ import annotations

import json
import logging
import os
import re
import shutil
import sys
import time
import zipfile
from pathlib import Path
from typing import Optional

from app import releases
from app.fleet import release_name

logger = logging.getLogger(__name__)

RELEASES = "Выпуски"
PROFILES_STD = "Профили/Стандартные"
PROFILES_OWN = "Профили/Свои"
PROFILES_TEST = "Профили/Проверка"
CLIPS = "Ролики"
MAPS = "Карты"
PROTOCOLS = "Протоколы"
SETTINGS = "Настройки.json"
STD_INDEX = "index.json"
PLACED_KINDS = ("camera", "video_stream", "neural_slot", "calibration", "correction_link", "preset", "projection")
# auto_places: мастер с ядром сразу встаёт на место мастера в профиле, последний исполнитель — на последнее место
# set_ip, memtest: последний выбор окна сборки — задавать ли постоянные адреса и гонять ли memtester
DEFAULT_SETTINGS = {"subnet": "", "server": "", "login": "", "auto_places": True, "set_ip": True, "memtest": True}


def default_root() -> Path:
    # Общие данные рядом с .exe или .app, вне подписанного пакета macOS.
    if getattr(sys, "frozen", False):
        folder = Path(sys.executable).resolve().parent
        if sys.platform == "darwin" and folder.parts[-2:] == ("Contents", "MacOS"):
            return folder.parents[2]
        return folder
    if os.environ.get("RJD_INSTALLER_ROOT"):
        return Path(os.environ["RJD_INSTALLER_ROOT"])
    return Path(__file__).resolve().parent.parent / "dev-root"


class Usb:
    def __init__(self, root: Optional[Path] = None):
        self.root = (root or default_root()).resolve()
        for folder in (RELEASES, PROFILES_STD, PROFILES_OWN, PROFILES_TEST, CLIPS, MAPS, PROTOCOLS):
            (self.root / folder).mkdir(parents=True, exist_ok=True)
        self._releases: Optional[tuple[tuple, list]] = None

    def path(self, folder: str) -> Path:
        return self.root / folder

    # ── Настройки ──

    def settings(self) -> dict:
        try:
            data = json.loads((self.root / SETTINGS).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
        return {**DEFAULT_SETTINGS, **{k: v for k, v in data.items() if k in DEFAULT_SETTINGS and type(v) is type(DEFAULT_SETTINGS[k])}}

    def save_settings(self, values: dict) -> dict:
        data = {**self.settings(), **{k: bool(v) if isinstance(DEFAULT_SETTINGS[k], bool) else str(v)
                                      for k, v in values.items() if k in DEFAULT_SETTINGS}}
        write_atomic(self.root / SETTINGS, json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"))
        return data

    # ── Выпуски ──

    def releases(self) -> list[releases.ReleaseFile]:
        # Чтение манифестов кэшируется по составу папки: имена, размеры, время изменения
        folder = self.path(RELEASES)
        stamp = tuple(sorted((p.name, p.stat().st_size, p.stat().st_mtime) for p in folder.glob("*.tar")))
        if not self._releases or self._releases[0] != stamp:
            self._releases = (stamp, releases.scan(folder))
        return self._releases[1]

    def add_release(self, tmp: Path) -> releases.ReleaseFile:
        # Принятый файл выпуска (временный, в папке «Выпуски»): проверка манифеста, имя как у скачанного с сервера.
        # Тот же выпуск под другим именем (скопирован руками) убирается, чтобы не было двух одинаковых строк
        manifest = releases.read_manifest(tmp)
        target = self.path(RELEASES) / release_name(manifest["tag"], manifest["base"])
        for old in self.releases():
            if old.tag == manifest["tag"] and old.base == manifest["base"] and old.path.name != target.name:
                old.path.unlink(missing_ok=True)
        os.replace(tmp, target)
        return next(f for f in self.releases() if f.path.name == target.name)

    def free(self) -> int:
        return shutil.disk_usage(self.root).free

    # ── Профили ──

    def profiles(self) -> dict:
        index = self._std_index()
        return {
            "standard": [self._profile_view(p, "standard", index.get(p.name)) for p in sorted(self.path(PROFILES_STD).glob("*.varan"))],
            "own": [self._profile_view(p, "own") for p in sorted(self.path(PROFILES_OWN).glob("*.varan"))],
        }

    def _std_index(self) -> dict:
        try:
            data = json.loads((self.path(PROFILES_STD) / STD_INDEX).read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def save_std_index(self, index: dict) -> None:
        write_atomic(self.path(PROFILES_STD) / STD_INDEX, json.dumps(index, ensure_ascii=False, indent=2).encode("utf-8"))

    def _profile_view(self, path: Path, source: str, meta: Optional[dict] = None) -> dict:
        view = {"file": path.name, "source": source, "path": str(path), "ok": False, "error": None, "server": meta}
        try:
            view.update(describe_profile(path), ok=True)
        except (OSError, ValueError, KeyError, zipfile.BadZipFile) as e:
            view["error"] = "Файл профиля не читается"
            logger.warning(f"Profile {path.name} is unreadable: {e}")
        return view

    def profile_path(self, source: str, name: str) -> Path:
        folder = {"standard": PROFILES_STD, "own": PROFILES_OWN, "test": PROFILES_TEST}[source]
        path = (self.path(folder) / Path(name).name).resolve()
        if path.parent != self.path(folder).resolve() or not path.is_file():
            raise FileNotFoundError(name)
        return path

    def add_own_profile(self, name: str, data: bytes) -> dict:
        name = Path(name).name
        if not name.lower().endswith(".varan"):
            name += ".varan"
        target = self.path(PROFILES_OWN) / name
        write_atomic(target, data)
        view = self._profile_view(target, "own")
        if not view["ok"]:
            target.unlink(missing_ok=True)
        return view

    # ── Проверка: тестовые профили и эталонные ролики ──

    def test_kits(self) -> list[dict]:
        # Набор проверки: Профили/Проверка/<имя>.varan + Ролики/<имя>/camN.mp4 + Ролики/<имя>/expect.json
        kits = []
        for path in sorted(self.path(PROFILES_TEST).glob("*.varan")):
            clips = self.path(CLIPS) / path.stem
            try:
                expect = json.loads((clips / "expect.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                expect = None
            kits.append({"name": path.stem, "profile": str(path), "clips": sorted(p.name for p in clips.glob("*.mp4")) if clips.is_dir() else [],
                         "expect": expect})
        return kits

    # ── Карты ──

    def maps(self) -> dict:
        tiles = self.path(MAPS) / "tiles" / "russia.mbtiles"
        style = self.path(MAPS) / "map"
        return {"tiles": str(tiles) if tiles.is_file() else None, "tiles_size": tiles.stat().st_size if tiles.is_file() else 0,
                "map": str(style) if style.is_dir() else None}

    # ── Протоколы ──

    def save_protocol(self, stem: str, protocol: dict, html: str) -> Path:
        folder = self.path(PROTOCOLS)
        safe = "".join(c if c.isalnum() or c in "-_." else "-" for c in stem).strip("-") or "izdelie"
        write_atomic(folder / f"{safe}.json", json.dumps(protocol, ensure_ascii=False, indent=1).encode("utf-8"))
        target = folder / f"{safe}.html"
        write_atomic(target, html.encode("utf-8"))
        return target

    def protocols(self, key: str) -> list[dict]:
        found = []
        for path in sorted(self.path(PROTOCOLS).glob("*.json"), reverse=True):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if data.get("product_key") == key:
                found.append({"file": path.with_suffix(".html").name, "passed": data.get("passed"), "at": data.get("finished"),
                              "skipped": bool(data.get("skipped"))})
        # Последний по времени — первым: пропуск и проверка в одну минуту различаются временем, а не именем файла
        found.sort(key=lambda item: item["at"] or 0, reverse=True)
        return found


def describe_profile(path: Path) -> dict:
    with zipfile.ZipFile(path) as z:
        doc = json.loads(z.read("profile.json"))
    if doc.get("format") not in (1, 2):
        raise ValueError(f"unsupported profile format {doc.get('format')}")
    entities = {(e["kind"], e["key"]): e["body"] for e in doc["entities"]}
    names = doc.get("places") or {}
    keys = set(names) | {key for kind, key in entities if kind in ("place", "surround_output")} | {
        body["place"] for (kind, _), body in entities.items() if kind in PLACED_KINDS and isinstance(body, dict) and body.get("place")
    }
    places = []
    for key in sorted(keys):
        info, place = names.get(key) or {}, entities.get(("place", key)) or {}
        cameras = sorted(k for (kind, k), body in entities.items() if kind == "camera" and isinstance(body, dict) and body.get("place") == key)
        places.append({"key": key, "name": info.get("name") or place.get("name") or key,
                       "modules": info.get("modules", place.get("modules")) or [], "cameras": cameras})
    # Место мастера: отметка в файле, иначе единственное место или единственное с «мастер» в имени
    marked = [p for p in places if (names.get(p["key"]) or {}).get("master")]
    if not marked:
        marked = places if len(places) == 1 else [p for p in places if re.search(r"мастер|master", p["name"], re.I)]
    for p in places:
        p["master"] = len(marked) == 1 and p is marked[0]
    settings = entities.get(("machine", "settings")) or {}
    neural = sorted(k for kind, k in entities if kind == "neural_config")
    version = doc.get("version") or {}
    return {"id": doc["profile"]["id"], "name": doc["profile"]["name"], "version": version.get("number"),
            "label": version.get("label") or "", "integration": settings.get("active_integration") or "",
            "places": places, "cameras": sum(1 for kind, _ in entities if kind == "camera"), "neural": neural,
            "requires": (doc.get("requires") or {}).get("system")}


def write_atomic(path: Path, data: bytes) -> None:
    tmp = path.with_name(f".{path.name}.{int(time.time() * 1000)}.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)
