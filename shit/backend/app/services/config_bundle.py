import json
import os
import re
import shutil
import tempfile
import time
import zipfile
from pathlib import Path

from app.services.config_store import PLACED_KINDS, ConfigError, ConfigStore, profile_entities, version_hash
from app.services.model_package import asset_info, read_package

# 2 — места это устройства машины; файлы формата 1 с местами-ключами тоже читаются
FORMAT = 2
FORMATS = (1, 2)
SHA_RE = re.compile(r"^[0-9a-f]{64}$")


def _asset_shas(entities: dict) -> set[str]:
    return {
        sha
        for body in entities.values() if isinstance(body, dict)
        for sha in (body.get("_assets") or {}).values() if sha
    }


def model_info(path: Path, name: str) -> dict | None:
    # Описание файла модели: у .rjdm — из его манифеста (ValueError, если файл не годится), у голого .rknn нет
    return asset_info(read_package(path)) if name.endswith(".rjdm") else None


# Без версии в файл идёт рабочее состояние профиля, с несохранёнными изменениями. system — версия системы машины:
# наименьшая, на которой профиль работает (C4)
def export_profile(store: ConfigStore, profile_id: str, version_id: int | None = None, system: str | None = None) -> tuple[Path, str]:
    prof = store.profile(profile_id)
    version = store.version(version_id or prof["version_id"])
    if version["profile_id"] != profile_id:
        raise ConfigError(f"version {version['id']} does not belong to {profile_id!r}")
    working = version_id is None and bool(store.changes(profile_id))
    entities = store.working(profile_id) if working else store.version_entities(version["id"])
    shas = _asset_shas(entities)
    assets = store.assets(shas)
    if shas - assets.keys():
        raise ConfigError(f"profile references missing files: {sorted(shas - assets.keys())}")

    meta = {k: version[k] for k in ("number", "hash", "label", "created")}
    if working:
        meta.update(hash=version_hash(entities), label=f"изменения после v{version['number']}", created=time.time())
    card = store.machine_card()
    doc = {
        "format": FORMAT,
        "profile": {"id": prof["id"], "name": prof["name"]},
        "version": meta,
        # Места машины, с которой сделан файл: имена устройств для сопоставления на другой машине
        "places": {key: {"name": entry["body"]["name"], "modules": entry["body"]["modules"]}
                   for key, entry in store.effective(profile_id)["entities"].get("place", {}).items()},
        "machine": {"series": card["series"], "serial": card["serial"]},
        "entities": [
            {"kind": kind, "key": key, "body": body}
            for (kind, key), body in sorted(entities.items())
        ],
        "assets": assets,
    }
    if system:
        doc["requires"] = {"system": system}
    fd, tmp = tempfile.mkstemp(suffix=".varan")
    os.close(fd)
    with zipfile.ZipFile(tmp, "w") as z:
        z.writestr("profile.json", json.dumps(doc, ensure_ascii=False, indent=1), zipfile.ZIP_DEFLATED)
        # Модели и картинки уже сжаты: кладутся как есть
        for sha in sorted(shas):
            z.write(store.asset_path(sha), f"assets/{sha}", zipfile.ZIP_STORED)
    return Path(tmp), f"{profile_id}-v{version['number']}{'+' if working else ''}.varan"


def read_profile(path: Path) -> dict:
    with zipfile.ZipFile(path) as z:
        doc = json.loads(z.read("profile.json"))
    if doc.get("format") not in FORMATS:
        raise ConfigError(f"unsupported profile format {doc.get('format')!r}")
    return doc


# Места файла: устройства машины-источника и места, на которые ссылаются сущности
def file_places(doc: dict) -> list[dict]:
    entities = {(e["kind"], e["key"]): e["body"] for e in doc["entities"]}
    names = doc.get("places") or {}
    keys = set(names) | {key for kind, key in entities if kind in ("place", "surround_output")} | {
        body["place"] for (kind, _), body in entities.items() if kind in PLACED_KINDS and isinstance(body, dict) and body.get("place")
    }
    result = []
    for key in sorted(keys):
        info, place = names.get(key) or {}, entities.get(("place", key)) or {}
        result.append({"key": key, "name": info.get("name") or place.get("name") or key,
                       "modules": info.get("modules", place.get("modules")) or []})
    return result


def inspect_profile(store: ConfigStore, path: Path) -> dict:
    doc = read_profile(path)
    profile = doc["profile"]
    settings = next((e["body"] for e in doc["entities"] if e["kind"] == "machine" and e["key"] == "settings"), None) or {}
    existing = next((item for item in store.profiles() if item["id"] == profile["id"]), None)
    return {
        "profile": profile, "version": doc["version"], "integration": settings.get("active_integration") or "",
        "machine": doc.get("machine"), "places": file_places(doc),
        "exists": existing is not None,
        "next": max((version["number"] for version in existing["versions"]), default=0) + 1 if existing else 1,
    }


# Места файла переводятся на устройства этой машины; файл становится версией профиля
def load_profile(store: ConfigStore, path: Path, mapping: dict[str, str] | None = None, select: bool = True) -> dict:
    doc = read_profile(path)
    with zipfile.ZipFile(path) as z:
        known = store.assets().keys()
        with tempfile.TemporaryDirectory() as tmp:
            for sha, meta in (doc.get("assets") or {}).items():
                if not SHA_RE.match(sha):
                    raise ConfigError(f"bad asset id {sha!r}")
                if sha in known:
                    continue
                part = Path(tmp) / sha
                with z.open(f"assets/{sha}") as src, open(part, "wb") as dst:
                    shutil.copyfileobj(src, dst, 1 << 20)
                name, info = meta.get("name") or sha, meta.get("info")
                if not info:
                    # Веса, заменённые на сервере, приходят без описания: .rjdm читается здесь
                    try:
                        info = model_info(part, name)
                    except ValueError as error:
                        raise ConfigError(f"asset {name} is not a valid model: {error}")
                if store.put_asset_file(part, name, info) != sha:
                    raise ConfigError(f"asset {sha} is corrupted")
                part.unlink()

    profile = doc["profile"]
    entities = profile_entities({(e["kind"], e["key"]): e["body"] for e in doc["entities"]}, mapping or {})
    missing = _asset_shas(entities) - store.assets().keys()
    if missing:
        raise ConfigError(f"profile file lacks referenced files: {sorted(missing)}")
    # Метка версии — из файла («базовая» у эталонных профилей); без метки — имя файла
    label = str((doc.get("version") or {}).get("label") or "").strip() or f"файл {path.name}"
    version = store.create_version(profile["id"], profile["name"], entities, label=label, select=select)
    return {"profile": profile, "version": version, "source": doc["version"]}
