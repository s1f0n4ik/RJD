# Релизы и профили (B6, ADR 0007). Файлы лежат на сервере по sha256; релиз проверяется при загрузке как в update-master
# (manifest.json первым, каждая часть по размеру и sha256), профиль — файл формата 2. Текущий релиз — последний загруженный.
# Машине сервер предлагает текущий релиз и последнюю ревизию её профиля (назначенного на карточке или действующего на
# машине), отдаёт файл потоком туннеля с докачкой, хранит ход доставки от агента и передаёт команды установки и применения

import asyncio
import errno
import functools
import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import sqlite3
import tarfile
import zipfile
from pathlib import Path
from typing import AsyncIterator, Optional

from monitor import audit
from monitor.config import Settings
from monitor.db import Database, now_ms
from monitor.fleet import PROFILE_ID_RE, Conn, Fleet, FleetError, display_name, load_identity, machine_identity

logger = logging.getLogger(__name__)

RELEASES_DIR = "releases"
PROFILES_DIR = "profiles"
EXTENSION = {"release": ".tar", "profile": ".varan"}
# Чтение файла при проверке и отдаче агенту; свободное место после загрузки
READ = 1 << 20
SPACE_RESERVE = 1 << 30
MANIFEST_MAX = 1 << 20
PROFILE_JSON_MAX = 64 << 20
PACKAGE_FORMAT = 1
PROFILE_FORMAT = 2
PART_ROLES = ("minion", "master", "all")
SEGMENT = re.compile(r"^[A-Za-z0-9_.+-]+$")
SHA_RE = re.compile(r"^[0-9a-f]{64}$")
NAME_MAX = 64
ERROR_MAX = 300
BYTES_MAX = 1 << 50
# Состояния доставки, которые присылает агент (machine-side.md, «Доставка с сервера»); conflict — правки на машине (C4)
STATES = {
    "release": ("waiting", "downloading", "transferring", "delivered", "installing", "installed", "error"),
    "profile": ("waiting", "downloading", "loading", "delivered", "conflict", "applying", "applied", "error"),
}
# Профили с сервера (C4): режим машины
PROFILE_MODES = ("off", "deliver", "apply")
# Веса конфигурации нейросети (сравниваются отдельно от её тела) и каталог файлов весов ревизий
WEIGHT_FIELDS = ("model_file", "_assets")
WEIGHTS_DIR = "weights"
# Имя файла весов уходит в форму мастеру: без кавычек, разделителей и управляющих символов
MODEL_NAME_RE = re.compile(r'^[^"\\/\x00-\x1f]{1,128}\.rjdm$')
CONFLICTS_MAX = 20
NOTE_MAX = 200


class CatalogError(ValueError):
    def __init__(self, text: str, status: int = 400):
        super().__init__(text)
        self.status = status


def release_key(tag: Optional[str]) -> tuple:
    # Тег выпуска: ГГГГ-ММ-ДД-ЧЧММ-sha, у старых выпусков ГГГГ-ММ-ДД-sha (копия updater/app/common.py)
    parts = (tag or "").split("-")
    if len(parts) < 4 or not all(p.isdigit() for p in parts[:3]):
        return ("", "", "", "", tag or "")
    clock = parts[3] if len(parts) >= 5 and len(parts[3]) == 4 and parts[3].isdigit() else ""
    return (parts[0], parts[1], parts[2], clock, tag)


# ── Проверка файлов ──

def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(READ):
            digest.update(chunk)
    return digest.hexdigest()


def check_manifest(manifest: object) -> dict:
    # Те же правила, что у update-master (updater/app/package.py): иначе машина отвергла бы доставленный файл
    if not isinstance(manifest, dict) or manifest.get("format") != PACKAGE_FORMAT:
        raise CatalogError(f"Unsupported manifest, format {PACKAGE_FORMAT} expected")
    tag, base = manifest.get("tag"), manifest.get("base")
    if not isinstance(tag, str) or not SEGMENT.match(tag) or len(tag) > NAME_MAX or not isinstance(base, str) or (base and not SEGMENT.match(base)):
        raise CatalogError("Manifest tag or base is invalid")
    # Служба обновлений прежней версии читает base и components напрямую: без них она не показала бы своё состояние
    components = manifest.get("components", [])
    if not isinstance(components, list) or not all(isinstance(c, dict) for c in components):
        raise CatalogError("Manifest components are invalid")
    parts = manifest.get("parts")
    if not isinstance(parts, list) or not parts:
        raise CatalogError("Manifest has no parts")
    seen = set()
    for part in parts:
        if not isinstance(part, dict) or part.get("role") not in PART_ROLES:
            raise CatalogError("Manifest has a bad part")
        path = part.get("path")
        segments = path.split("/") if isinstance(path, str) else []
        if not 1 <= len(segments) <= 2 or any(not SEGMENT.match(s) or s in (".", "..") for s in segments):
            raise CatalogError(f"Bad part path: {path!r}")
        if path in seen or path == "manifest.json":
            raise CatalogError(f"Duplicate part: {path}")
        seen.add(path)
        if type(part.get("size")) is not int or part["size"] < 0 or not SHA_RE.match(str(part.get("sha256"))):
            raise CatalogError(f"Part {path} has no size or sha256")
    return manifest


def check_package(path: Path) -> dict:
    # Пакет update-master: manifest.json первым, затем ровно части манифеста, каждая по размеру и sha256
    manifest, parts, got = None, {}, set()
    try:
        with tarfile.open(path, mode="r|") as archive:
            for member in archive:
                name = member.name[2:] if member.name.startswith("./") else member.name
                if member.isdir() or name in ("", "."):
                    continue
                if not member.isfile():
                    raise CatalogError(f"Unexpected entry in the file: {name}")
                source = archive.extractfile(member)
                if manifest is None:
                    if name != "manifest.json":
                        raise CatalogError("manifest.json must be the first entry")
                    try:
                        manifest = check_manifest(json.loads(source.read(MANIFEST_MAX)))
                    except ValueError as error:
                        if isinstance(error, CatalogError):
                            raise
                        raise CatalogError("manifest.json is not JSON") from None
                    parts = {part["path"]: part for part in manifest["parts"]}
                    continue
                part = parts.get(name)
                if part is None or name in got:
                    raise CatalogError(f"Entry {name} is not in the manifest")
                if member.size != part["size"]:
                    raise CatalogError(f"Part {name}: size {member.size}, manifest says {part['size']}")
                digest = hashlib.sha256()
                while chunk := source.read(READ):
                    digest.update(chunk)
                if digest.hexdigest() != part["sha256"]:
                    raise CatalogError(f"Part {name}: sha256 mismatch")
                got.add(name)
    except (tarfile.TarError, EOFError) as error:
        raise CatalogError(f"Not a valid update file: {error}") from None
    if manifest is None:
        raise CatalogError("The file has no manifest.json")
    missing = sorted(parts.keys() - got)
    if missing:
        raise CatalogError(f"Parts missing from the file: {', '.join(missing)}")
    return manifest


def _asset_refs(value) -> set:
    # sha256 файлов, на которые ссылаются сущности (поле _assets тела, как в config_bundle._asset_shas: пустые пропускаются);
    # _assets не словарь — мастер не прочтёт такую сущность, ссылка считается неразрешимой
    refs = (value.get("_assets") or {}) if isinstance(value, dict) else {}
    if not isinstance(refs, dict) or any(sha is not None and not isinstance(sha, str) for sha in refs.values()):
        return {"<malformed _assets>"}
    return {sha for sha in refs.values() if sha}


def check_profile(path: Path, size_max: int = 8 << 30) -> dict:
    # Файл профиля машины формата 2 (shit/backend/app/services/config_bundle.py): профиль, версия, сущности, места, файлы.
    # Файлы ресурсов сверяются по sha256 потоком: испорченный файл не становится ревизией, которую машины скачают сами
    try:
        with zipfile.ZipFile(path) as archive:
            infos = archive.infolist()
            if sum(item.file_size for item in infos) > size_max:
                raise CatalogError("Profile file unpacks to more than the upload limit")
            info = archive.getinfo("profile.json")
            if info.file_size > PROFILE_JSON_MAX:
                raise CatalogError("profile.json is too large")
            doc = json.loads(archive.read(info))
            if not isinstance(doc, dict):
                raise CatalogError("profile.json is not an object")
            assets = doc.get("assets") or {}
            # Импортёр мастера читает метаданные ресурса как объект и места — как объекты с именем
            if not isinstance(assets, dict) or any(not isinstance(sha, str) or not SHA_RE.match(sha) or not isinstance(meta, dict)
                                                   for sha, meta in assets.items()):
                raise CatalogError("Profile file has bad asset ids")
            places = doc.get("places") or {}
            if not isinstance(places, dict) or any(not isinstance(p, dict) or not isinstance(p.get("name", ""), str) for p in places.values()):
                raise CatalogError("Profile file has malformed places")
            for sha in assets:
                digest = hashlib.sha256()
                with archive.open(f"assets/{sha}") as source:
                    while chunk := source.read(READ):
                        digest.update(chunk)
                if digest.hexdigest() != sha:
                    raise CatalogError(f"Asset {sha} is corrupted")
    except KeyError as error:
        raise CatalogError(f"The file lacks {error}") from None
    except (zipfile.BadZipFile, OSError, ValueError, EOFError) as error:
        if isinstance(error, CatalogError):
            raise
        raise CatalogError(f"Not a valid profile file: {error}") from None
    if doc.get("format") != PROFILE_FORMAT:
        raise CatalogError(f"Profile file format {PROFILE_FORMAT} expected")
    profile, version, machine = doc.get("profile"), doc.get("version"), doc.get("machine")
    if not isinstance(profile, dict) or not isinstance(profile.get("id"), str) or not PROFILE_ID_RE.fullmatch(profile["id"]):
        raise CatalogError("Profile id is invalid")
    name = profile.get("name")
    if not isinstance(name, str) or not name.strip() or len(name) > NAME_MAX:
        raise CatalogError("Profile name is invalid")
    entities = doc.get("entities")
    if not isinstance(entities, list) or not isinstance(version, dict):
        raise CatalogError("Profile file has no entities or version")
    if any(not isinstance(e, dict) or not isinstance(e.get("kind"), str) or not isinstance(e.get("key"), str) or "body" not in e
           for e in entities):
        raise CatalogError("Profile file has a malformed entity")
    if set().union(*(_asset_refs(e["body"]) for e in entities)) - set(assets):
        raise CatalogError("Profile file lacks its referenced files")
    number = version.get("number")
    series = machine.get("series") if isinstance(machine, dict) else ""
    return {"key": profile["id"], "name": name.strip(), "series": series.strip()[:NAME_MAX] if isinstance(series, str) else "",
            "file_version": number if type(number) is int and number > 0 else None,
            "min_system": required_system(doc), "summary": profile_summary(doc, asset_sizes(infos))}


# ── Ревизии профиля (C4) ──

def required_system(doc: dict) -> str:
    # Наименьшая версия системы, на которой профиль работает: версия машины, с которой его выгрузили
    system = (doc.get("requires") or {}).get("system") if isinstance(doc.get("requires"), dict) else None
    return system if isinstance(system, str) and SEGMENT.match(system) and len(system) <= NAME_MAX else ""


def asset_sizes(infos) -> dict:
    return {item.filename[len("assets/"):]: item.file_size for item in infos if item.filename.startswith("assets/")}


def model_signature(package) -> Optional[dict]:
    # Что должно совпасть у новых весов (ADR 0011): задача, формат выхода, вход и классы с номерами. Нет описания — None
    if not isinstance(package, dict) or not isinstance(package.get("classes"), dict):
        return None
    signature = {k: package.get(k) for k in ("task", "output_layout", "input_width", "input_height")}
    if any(value is None for value in signature.values()):
        return None
    signature["classes"] = {str(k): v.get("name") if isinstance(v, dict) else None for k, v in package["classes"].items()}
    return signature


def _entity_hash(body) -> str:
    return hashlib.sha256(json.dumps(body, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()[:16]


def profile_summary(doc: dict, sizes: dict, signatures: Optional[dict] = None) -> dict:
    # Хеш каждой сущности (у конфигурации нейросети — без весов) и веса конфигураций с описанием модели: по сводкам двух
    # ревизий видно, что они отличаются только весами. signatures — описания файлов, которых нет в profile.json
    assets = doc.get("assets") if isinstance(doc.get("assets"), dict) else {}
    entities, weights = [], {}
    for entity in doc["entities"]:
        body = entity["body"]
        if entity["kind"] == "neural_config" and isinstance(body, dict):
            refs = body.get("_assets") if isinstance(body.get("_assets"), dict) else {}
            file = body.get("model_file") if isinstance(body.get("model_file"), str) else ""
            sha = refs.get(file) if isinstance(refs.get(file), str) else ""
            info = (assets.get(sha) or {}).get("info") if isinstance(assets.get(sha), dict) else None
            model = (signatures or {}).get(sha) or model_signature(info.get("package") if isinstance(info, dict) else None)
            weights[entity["key"]] = {"file": file, "sha256": sha, "size": sizes.get(sha), "model": model}
            body = {k: v for k, v in body.items() if k not in WEIGHT_FIELDS}
        entities.append([entity["kind"], entity["key"], _entity_hash(body)])
    return {"entities": sorted(entities), "weights": weights}


def read_summary(path: Path) -> dict:
    # Сводка уже проверенного файла ревизии (ревизии, загруженные до C4)
    with zipfile.ZipFile(path) as archive:
        doc = json.loads(archive.read("profile.json"))
        return profile_summary(doc, asset_sizes(archive.infolist()))


def weights_only(base: dict, target: dict) -> Optional[list]:
    # Файлы весов, которыми ревизия target отличается от base, если больше ничем (ревизия «только веса»): сущности те же,
    # у каждой изменённой конфигурации новый .rjdm того же описания, что прежний. Иначе — None
    if base["entities"] != target["entities"]:
        return None
    files = []
    for config, new in sorted(target["weights"].items()):
        old = base["weights"].get(config)
        if old is None:
            return None
        if old["sha256"] == new["sha256"]:
            continue
        if not old["model"] or old["model"] != new["model"] or not MODEL_NAME_RE.match(new["file"]) or type(new["size"]) is not int:
            return None
        files.append({"config": config, "file": new["file"], "sha256": new["sha256"], "size": new["size"]})
    return files or None


def extract_weights(path: Path, summary: dict, folder: Path) -> None:
    # Файлы .rjdm ревизии — отдельно: машина, у которой база той же линии, скачивает только их
    wanted = {w["sha256"] for w in summary["weights"].values() if w["model"] and SHA_RE.match(w["sha256"] or "") and MODEL_NAME_RE.match(w["file"])}
    with zipfile.ZipFile(path) as archive:
        for sha in sorted(wanted):
            target = folder / sha
            if target.exists():
                continue
            part = folder / f".in-{secrets.token_hex(8)}"
            try:
                with archive.open(f"assets/{sha}") as source, part.open("wb") as out:
                    shutil.copyfileobj(source, out, READ)
                os.replace(part, target)
            finally:
                part.unlink(missing_ok=True)


def read_model(path: Path) -> dict:
    # Описание модели .rjdm для сверки (ADR 0011); полную проверку файла делает мастер машины при загрузке
    try:
        with zipfile.ZipFile(path) as archive:
            names = {item.filename: item for item in archive.infolist()}
            if "manifest.json" not in names or "weights.rknn" not in names:
                raise CatalogError("Not a .rjdm model: manifest.json and weights.rknn expected")
            if names["weights.rknn"].compress_type != zipfile.ZIP_STORED or names["manifest.json"].file_size > MANIFEST_MAX:
                raise CatalogError("Not a .rjdm model: weights must be stored, manifest up to 1 MB")
            manifest = json.loads(archive.read("manifest.json"))
    except (zipfile.BadZipFile, OSError, ValueError, EOFError) as error:
        if isinstance(error, CatalogError):
            raise
        raise CatalogError(f"Not a .rjdm model: {error}") from None
    model = manifest.get("model") if isinstance(manifest, dict) else None
    classes = manifest.get("classes") if isinstance(manifest, dict) else None
    if not isinstance(model, dict) or not isinstance(classes, list) or manifest.get("format") != "rjdm":
        raise CatalogError("Model manifest is invalid")
    named = {str(c["id"]): {"name": c["name"]} for c in classes
             if isinstance(c, dict) and type(c.get("id")) is int and isinstance(c.get("name"), str)}
    signature = model_signature({**{k: model.get(k) for k in ("task", "output_layout", "input_width", "input_height")}, "classes": named})
    if signature is None or len(named) != len(classes):
        raise CatalogError("Model manifest is invalid")
    return signature


def incompatible(old: dict, new: dict) -> str:
    # Чем новые веса не совпадают с прежними: задача, формат выхода, вход, классы
    differ = [name for name, keys in (("task", ("task",)), ("output", ("output_layout",)), ("input", ("input_width", "input_height")),
                                      ("classes", ("classes",))) if any(old.get(k) != new.get(k) for k in keys)]
    return "Incompatible weights: " + ", ".join(differ)


def build_with_weights(source: Path, target: Path, config: str, name: str, model: Path, model_sha: str) -> tuple[dict, dict]:
    # Файл новой ревизии: profile.json источника, у конфигурации новые веса, ресурсы — нужные сущностям и новый файл.
    # Описания у нового файла нет: мастер прочитает .rjdm сам
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(target, "w") as out:
        doc = json.loads(src.read("profile.json"))
        for entity in doc["entities"]:
            if entity["kind"] == "neural_config" and entity["key"] == config:
                entity["body"] = {**entity["body"], "model_file": name, "_assets": {name: model_sha}}
        used = set().union(*(_asset_refs(e["body"]) for e in doc["entities"]))
        assets = {sha: meta for sha, meta in (doc.get("assets") or {}).items() if sha in used}
        assets[model_sha] = {"name": name, "size": model.stat().st_size, "info": None}
        doc["assets"] = dict(sorted(assets.items()))
        version = doc["version"] if isinstance(doc.get("version"), dict) else {}
        doc["version"] = {**version, "label": f"веса {name} (сервер)"[:NAME_MAX * 2]}
        out.writestr("profile.json", json.dumps(doc, ensure_ascii=False, indent=1), zipfile.ZIP_DEFLATED)
        for sha in doc["assets"]:
            entry = zipfile.ZipInfo(f"assets/{sha}", date_time=(2026, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_STORED
            with (model.open("rb") if sha == model_sha else src.open(f"assets/{sha}")) as data, out.open(entry, "w", force_zip64=True) as sink:
                shutil.copyfileobj(data, sink, READ)
        sizes = asset_sizes(out.infolist())
    return doc, sizes


# ── Ход доставки от агента ──

def _text(value, limit: int) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def _count(value) -> Optional[int]:
    return value if type(value) is int and 0 <= value <= BYTES_MAX else None


def clean_delivery(what: str, value) -> Optional[dict]:
    # Одна часть сообщения delivery: None — части нет (нечего доставлять) или она не по контракту
    if not isinstance(value, dict) or value.get("state") not in STATES[what]:
        return None
    sha = value.get("sha256") if isinstance(value.get("sha256"), str) and SHA_RE.match(value["sha256"]) else ""
    result = {"state": value["state"], "sha256": sha, "bytes": _count(value.get("bytes")), "size": _count(value.get("size")),
              "error": _text(value.get("error"), ERROR_MAX), "at": _count(value.get("at"))}
    if what == "release":
        tag = value.get("tag")
        result["tag"] = tag if isinstance(tag, str) and SEGMENT.match(tag) and len(tag) <= NAME_MAX else ""
    else:
        key, revision, number = value.get("key"), value.get("revision"), value.get("version")
        result["key"] = key if isinstance(key, str) and PROFILE_ID_RE.fullmatch(key) else ""
        result["revision"] = revision if type(revision) is int and 0 < revision < 10 ** 9 else None
        result["version"] = number if type(number) is int and 0 < number < 10 ** 9 else None
        conflicts = value.get("conflicts")
        result["conflicts"] = [c[:160] for c in conflicts if isinstance(c, str)][:CONFLICTS_MAX] if isinstance(conflicts, list) else []
    return result


def clean_applied(value) -> Optional[dict]:
    # Ревизия профиля сервера, на которой основан действующий профиль машины (C4), и есть ли поверх неё местные правки
    if not isinstance(value, dict):
        return None
    key, revision, number = value.get("key"), value.get("revision"), value.get("version")
    if not isinstance(key, str) or not PROFILE_ID_RE.fullmatch(key) or type(revision) is not int or not 0 < revision < 10 ** 9:
        return None
    return {"state": "applied", "key": key, "revision": revision, "version": number if type(number) is int and 0 < number < 10 ** 9 else None,
            "modified": value.get("modified") is True}


def system_allowed(row, version: Optional[str]) -> bool:
    # Допустимые версии ревизии (C4): не ниже наименьшей и не выше потолка; без границ — любая, при неизвестной версии
    # машины — только ревизия без границ
    low, high = row["min_system"], row["max_system"]
    if not low and not high:
        return True
    if not version:
        return False
    key = release_key(version)
    return (not low or key >= release_key(low)) and (not high or key <= release_key(high))


def delivery_ref(what: str, body: dict) -> str:
    return body["sha256"] if what == "release" else f"{body['key']}:{body['revision']}"


class Catalog:
    def __init__(self, settings: Settings, db: Database, fleet: Fleet):
        self.settings = settings
        self.db = db
        self.fleet = fleet
        self.dirs = {"release": settings.data_dir / RELEASES_DIR, "profile": settings.data_dir / PROFILES_DIR}
        # Публикация загруженного файла и объём загрузок, которые идут сейчас
        self._publish = asyncio.Lock()
        self._reserved = 0
        self.weights_dir = self.dirs["profile"] / WEIGHTS_DIR
        self.weights_dir.mkdir(parents=True, exist_ok=True)
        for folder in (*self.dirs.values(), self.weights_dir):
            folder.mkdir(parents=True, exist_ok=True)
            # Обрывки прерванных загрузок прошлого запуска
            for stale in folder.glob(".in-*"):
                stale.unlink(missing_ok=True)

    def path(self, what: str, sha: str) -> Path:
        return self.dirs[what] / f"{sha}{EXTENSION[what]}"

    # ── Загрузка администратором ──

    async def _receive(self, folder: Path, chunks: AsyncIterator[bytes], length: Optional[int]) -> tuple[Path, str]:
        # Тело запроса — во временный файл с sha256
        if length is None:
            raise CatalogError("Content-Length is required", 411)
        if length <= 0 or length > self.settings.upload_max:
            raise CatalogError(f"File size must be 1..{self.settings.upload_max} bytes", 413)
        # Место считается вместе с загрузками, которые идут сейчас: две параллельные не съедают запас на двоих
        free = shutil.disk_usage(folder).free - self._reserved
        if length + SPACE_RESERVE > free:
            raise CatalogError(f"Not enough disk space on the server: the file takes {length} bytes, {max(0, free)} free", 507)
        # Отложено — то, что эта загрузка ещё допишет: записанное уже видно в свободном месте диска
        reserved = length
        self._reserved += reserved
        incoming = folder / f".in-{secrets.token_hex(8)}"
        digest, received = hashlib.sha256(), 0
        try:
            try:
                with incoming.open("wb") as out:
                    async for chunk in chunks:
                        received += len(chunk)
                        if received > length:
                            raise CatalogError("Request body is longer than Content-Length")
                        digest.update(chunk)
                        await asyncio.to_thread(out.write, chunk)
                        written = min(len(chunk), reserved)
                        reserved -= written
                        self._reserved -= written
            except OSError as error:
                if error.errno == errno.ENOSPC:
                    raise CatalogError("Not enough disk space on the server", 507) from None
                raise
            if received != length:
                raise CatalogError("Request body ended early")
        except BaseException:
            self._unlink(incoming)
            raise
        finally:
            self._reserved -= reserved
        return incoming, digest.hexdigest()

    @staticmethod
    def _unlink(path: Path) -> None:
        try:
            path.unlink(missing_ok=True)
        except OSError as error:
            logger.warning("Temporary upload %s is not removed: %s", path.name, error)

    async def upload(self, what: str, chunks: AsyncIterator[bytes], length: Optional[int], name: str, admin: dict) -> dict:
        incoming, sha = await self._receive(self.dirs[what], chunks, length)
        try:
            table = "releases" if what == "release" else "profiles"
            if self.db.one(f"SELECT 1 FROM {table} WHERE sha256=?", (sha,)):
                raise CatalogError("This file is already uploaded", 409)
            check = check_package if what == "release" else functools.partial(check_profile, size_max=self.settings.upload_max)
            info = await asyncio.to_thread(check, incoming)
            item = await self._publish_file(what, incoming, sha, length, info, admin)
        finally:
            self._unlink(incoming)
        logger.info("%s %s uploaded by %s (%s bytes, file %r)", what, item.get("tag") or item.get("key"), admin["login"], length, name)
        self.fleet.publish("releases")
        return item

    async def _publish_file(self, what: str, incoming: Path, sha: str, size: int, info: dict, admin: dict) -> dict:
        # Публикация по одной: тот же файл, загруженный дважды одновременно, проходит только раз, и откат удаляет только
        # файл этой загрузки
        table = "releases" if what == "release" else "profiles"
        async with self._publish:
            if self.db.one(f"SELECT 1 FROM {table} WHERE sha256=?", (sha,)):
                raise CatalogError("This file is already uploaded", 409)
            final = self.path(what, sha)
            os.replace(incoming, final)
            try:
                item = self._insert_release(info, sha, size, admin) if what == "release" else self._insert_profile(info, sha, size, admin)
            except sqlite3.OperationalError as error:
                final.unlink(missing_ok=True)
                if "full" in str(error):
                    raise CatalogError("Not enough disk space on the server", 507) from None
                raise
            except BaseException:
                final.unlink(missing_ok=True)
                raise
        if what == "profile":
            await asyncio.to_thread(self._extract, final, info["summary"])
        return item

    def _extract(self, path: Path, summary: dict) -> None:
        # Без отдельного файла весов ревизия доставляется целиком: ошибка здесь не отменяет загрузку
        try:
            extract_weights(path, summary, self.weights_dir)
        except (OSError, KeyError, zipfile.BadZipFile) as error:
            logger.warning("Weights of %s are not extracted: %s", path.name, error)

    def summary(self, row) -> dict:
        # Сводка ревизии; у загруженных до C4 считается один раз по файлу
        if row["summary_json"]:
            return json.loads(row["summary_json"])
        try:
            summary = read_summary(self.path("profile", row["sha256"]))
        except (OSError, KeyError, ValueError, zipfile.BadZipFile) as error:
            logger.warning("Profile revision %s has no summary: %s", row["id"], error)
            return {"entities": [], "weights": {}}
        with self.db.tx() as tx:
            tx.execute("UPDATE profiles SET summary_json=? WHERE id=?", (json.dumps(summary, ensure_ascii=False), row["id"]))
        self._extract(self.path("profile", row["sha256"]), summary)
        return summary

    def _clean_weights(self) -> None:
        # Файлы весов, на которые не ссылается ни одна ревизия
        used = set()
        for row in self.db.query("SELECT summary_json FROM profiles WHERE summary_json IS NOT NULL"):
            used |= {w["sha256"] for w in json.loads(row["summary_json"])["weights"].values()}
        for path in self.weights_dir.iterdir():
            if path.is_file() and not path.name.startswith(".") and path.name not in used:
                path.unlink(missing_ok=True)

    async def replace_weights(self, item_id: int, config: str, chunks: AsyncIterator[bytes], length: Optional[int], name: str,
                              admin: dict) -> dict:
        # «Заменить веса» (C4): .rjdm в конфигурацию нейросети ревизии — сервер собирает следующую ревизию с допустимыми
        # версиями исходной. Новые веса должны совпасть с прежними по задаче, формату выхода, входу и классам
        row = self.db.one("SELECT * FROM profiles WHERE id=?", (item_id,))
        if not row:
            raise CatalogError("Not found", 404)
        if not MODEL_NAME_RE.match(name):
            raise CatalogError("Model file must be *.rjdm without quotes and slashes")
        old = self.summary(row)["weights"].get(config)
        if old is None:
            raise CatalogError("Configuration not found in the revision", 404)
        if not old["model"]:
            raise CatalogError("The configuration has a model without a description", 409)
        source = self.path("profile", row["sha256"])
        incoming, model_sha = await self._receive(self.dirs["profile"], chunks, length)
        built = self.dirs["profile"] / f".in-{secrets.token_hex(8)}"
        try:
            signature = await asyncio.to_thread(read_model, incoming)
            if signature != old["model"]:
                raise CatalogError(incompatible(old["model"], signature), 409)
            if model_sha == old["sha256"]:
                raise CatalogError("These weights are already in the revision", 409)
            if row["size"] + SPACE_RESERVE > shutil.disk_usage(self.dirs["profile"]).free - self._reserved:
                raise CatalogError("Not enough disk space on the server", 507)
            doc, sizes = await asyncio.to_thread(build_with_weights, source, built, config, name, incoming, model_sha)
            await asyncio.to_thread(check_profile, built, self.settings.upload_max)
            sha = await asyncio.to_thread(file_sha256, built)
            info = {"key": row["profile_key"], "name": row["name"], "series": row["series"], "file_version": None,
                    "min_system": row["min_system"], "max_system": row["max_system"], "note": f"веса {config}: {name}"[:NOTE_MAX],
                    "summary": profile_summary(doc, sizes, {model_sha: signature}), "from": row["revision"]}
            item = await self._publish_file("profile", built, sha, (await asyncio.to_thread(built.stat)).st_size, info, admin)
        finally:
            self._unlink(incoming)
            self._unlink(built)
        logger.info("Profile %s r%s: weights of %s replaced by %s (%s)", row["profile_key"], item["revision"], config, admin["login"], name)
        self.offer_all()
        self.fleet.publish("releases")
        return item

    def _insert_release(self, manifest: dict, sha: str, size: int, admin: dict) -> dict:
        with self.db.tx() as tx:
            if tx.execute("SELECT 1 FROM releases WHERE tag=?", (manifest["tag"],)).fetchone():
                raise CatalogError(f"Release {manifest['tag']} is already uploaded", 409)
            release_id = tx.execute("INSERT INTO releases(tag, base, sha256, size, uploaded_at, uploaded_by) VALUES(?, ?, ?, ?, ?, ?)",
                                    (manifest["tag"], manifest.get("base", ""), sha, size, now_ms(), admin["login"])).lastrowid
            audit.insert(tx, "release_upload", admin, None, tag=manifest["tag"], size=size)
        return {"id": release_id, "tag": manifest["tag"], "sha256": sha, "size": size}

    def _insert_profile(self, info: dict, sha: str, size: int, admin: dict) -> dict:
        # Ревизии одного профиля не повторяются и после удаления: машина отличает новую от уже доставленной
        counter = f"profile-revision:{info['key']}"
        with self.db.tx() as tx:
            row = tx.execute("SELECT value FROM meta WHERE key=?", (counter,)).fetchone()
            revision = int(row["value"]) + 1 if row else 1
            tx.execute("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (counter, str(revision)))
            profile_id = tx.execute(
                "INSERT INTO profiles(profile_key, name, series, revision, file_version, sha256, size, uploaded_at, uploaded_by, "
                "min_system, max_system, note, summary_json) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (info["key"], info["name"], info["series"], revision, info["file_version"], sha, size, now_ms(), admin["login"],
                 info.get("min_system", ""), info.get("max_system", ""), info.get("note", ""), json.dumps(info["summary"], ensure_ascii=False))).lastrowid
            if "from" in info:
                audit.insert(tx, "profile_weights", admin, None, key=info["key"], name=info["name"], revision=revision,
                             source=info["from"], note=info["note"])
            else:
                audit.insert(tx, "profile_upload", admin, None, key=info["key"], name=info["name"], revision=revision)
        return {"id": profile_id, "key": info["key"], "name": info["name"], "revision": revision, "sha256": sha, "size": size}

    def delete(self, what: str, item_id: int, admin: dict) -> None:
        table = "releases" if what == "release" else "profiles"
        with self.db.tx() as tx:
            row = tx.execute(f"SELECT * FROM {table} WHERE id=?", (item_id,)).fetchone()
            if not row:
                raise CatalogError("Not found", 404)
            tx.execute(f"DELETE FROM {table} WHERE id=?", (item_id,))
            if what == "release":
                audit.insert(tx, "release_delete", admin, None, tag=row["tag"])
            else:
                audit.insert(tx, "profile_delete", admin, None, key=row["profile_key"], name=row["name"], revision=row["revision"])
                # Назначение профиля, у которого не осталось ревизий, снимается: карточка снова следует действующему.
                # Закрепление удалённой ревизии снимается: машина снова получает последнюю допустимую
                if not tx.execute("SELECT 1 FROM profiles WHERE profile_key=?", (row["profile_key"],)).fetchone():
                    tx.execute("UPDATE machines SET profile_key=NULL, profile_revision=NULL WHERE profile_key=?", (row["profile_key"],))
                tx.execute("UPDATE machines SET profile_revision=NULL WHERE profile_key=? AND profile_revision=?", (row["profile_key"], row["revision"]))
        # Файл с тем же содержимым у другой записи невозможен: sha256 уникален в таблице
        self.path(what, row["sha256"]).unlink(missing_ok=True)
        if what == "profile":
            self._clean_weights()
        # Машинам — новые предложения сразу: открытая передача удалённого файла прекращается, не дожидаясь плановой сверки
        self.offer_all()
        self.fleet.publish("releases")
        self.fleet.publish("machines")

    # ── Список для портала ──

    def _deliveries(self) -> dict:
        found: dict = {}
        for row in self.db.query("SELECT machine_id, what, body_json FROM deliveries"):
            try:
                found[(row["machine_id"], row["what"])] = json.loads(row["body_json"])
            except ValueError:
                continue
        return found

    def listing(self) -> dict:
        deliveries = self._deliveries()
        snapshots = {}
        for row in self.db.query("SELECT machine_id, body_json FROM snapshots"):
            try:
                snapshots[row["machine_id"]] = json.loads(row["body_json"])
            except ValueError:
                continue
        current = self.current_release()
        releases = []
        for row in self.db.query("SELECT * FROM releases ORDER BY id DESC"):
            installed = {mid for mid, s in snapshots.items() if isinstance(s, dict) and s.get("version") == row["tag"]}
            delivered = installed | {mid for (mid, what), d in deliveries.items()
                                     if what == "release" and d.get("sha256") == row["sha256"] and d.get("state") in ("delivered", "installing", "installed")}
            releases.append({"id": row["id"], "tag": row["tag"], "base": row["base"], "sha256": row["sha256"], "size": row["size"],
                             "uploaded_at": row["uploaded_at"], "uploaded_by": row["uploaded_by"],
                             "current": bool(current and current["id"] == row["id"]), "delivered": len(delivered), "installed": len(installed)})
        profiles: dict[str, dict] = {}
        rows = self.db.query("SELECT * FROM profiles ORDER BY profile_key, revision DESC")
        summaries = {row["id"]: self.summary(row) for row in rows}
        for index, row in enumerate(rows):
            summary = summaries[row["id"]]
            # «Только веса» — относительно предыдущей ревизии того же профиля; конфигурации — для «Заменить веса»
            previous = rows[index + 1] if index + 1 < len(rows) and rows[index + 1]["profile_key"] == row["profile_key"] else None
            revision = {"id": row["id"], "revision": row["revision"], "sha256": row["sha256"], "size": row["size"],
                        "file_version": row["file_version"], "uploaded_at": row["uploaded_at"], "uploaded_by": row["uploaded_by"],
                        "min_system": row["min_system"], "max_system": row["max_system"], "note": row["note"],
                        "weights_only": bool(previous and weights_only(summaries[previous["id"]], summary)),
                        "configs": [{"key": key, "file": w["file"], "described": bool(w["model"])} for key, w in sorted(summary["weights"].items())]}
            entry = profiles.setdefault(row["profile_key"], {"key": row["profile_key"], "name": row["name"], "series": row["series"],
                                                             "revision": row["revision"], "revisions": [], "applied": 0, "delivered": 0})
            entry["revisions"].append(revision)
        # Доставлен — ход доставки последней ревизии; применён — ревизия, которая действует на машине (отдельно от того, что
        # доставляется сейчас: назначение другого профиля не отнимает машину у действующего)
        for (mid, what), d in deliveries.items():
            entry = profiles.get(d.get("key")) if what in ("profile", "applied") else None
            if not entry or d.get("revision") != entry["revision"]:
                continue
            if what == "profile":
                entry["delivered"] += d.get("state") in ("delivered", "applying", "applied")
            else:
                entry["applied"] += 1
        assigned = {}
        for row in self.db.query("SELECT profile_key, COUNT(*) AS n FROM machines WHERE profile_key IS NOT NULL GROUP BY profile_key"):
            assigned[row["profile_key"]] = row["n"]
        for entry in profiles.values():
            entry["assigned"] = assigned.get(entry["key"], 0)
        return {"releases": releases, "profiles": sorted(profiles.values(), key=lambda p: p["name"].casefold())}

    # ── Что предложить машине ──

    def current_release(self) -> Optional[dict]:
        row = self.db.one("SELECT * FROM releases ORDER BY id DESC LIMIT 1")
        return dict(row) if row else None

    def profile_for(self, machine_id: int) -> Optional[dict]:
        # Режим «Профили с сервера» (C4): выключен — предлагать нечего. Профиль — назначенный на карточке, без назначения —
        # действующий на машине (из последнего снимка или сведений). Ревизия — закреплённая на карточке или последняя из
        # допустимых для версии системы машины. Если база машины — ревизия того же профиля и новая отличается только
        # весами, предложение несёт их файлы
        row = self.db.one("SELECT m.profile_key, m.profile_revision, m.profile_mode, m.identity_json, s.body_json FROM machines m "
                          "LEFT JOIN snapshots s ON s.machine_id = m.id WHERE m.id=?", (machine_id,))
        if not row or row["profile_mode"] not in ("deliver", "apply"):
            return None
        try:
            snapshot = json.loads(row["body_json"]) if row["body_json"] else {}
        except ValueError:
            snapshot = {}
        snapshot = snapshot if isinstance(snapshot, dict) else {}
        key, assigned = row["profile_key"], bool(row["profile_key"])
        if not key:
            profile = snapshot.get("profile") or load_identity(row["identity_json"]).get("profile") or {}
            key = profile.get("id") if isinstance(profile, dict) else None
        if not key:
            return None
        version = snapshot.get("version") if isinstance(snapshot.get("version"), str) else None
        pinned = row["profile_revision"] if assigned else None
        found = next((r for r in self.db.query("SELECT * FROM profiles WHERE profile_key=? ORDER BY revision DESC", (key,))
                      if (pinned is None or r["revision"] == pinned) and system_allowed(r, version)), None)
        if not found:
            return None
        item = {"key": found["profile_key"], "name": found["name"], "revision": found["revision"], "sha256": found["sha256"],
                "size": found["size"], "assigned": assigned}
        weights = self._weights_offer(machine_id, found)
        if weights:
            item["weights"] = weights
        return item

    def _weights_offer(self, machine_id: int, found) -> Optional[dict]:
        # База — ревизия, на которой основан действующий профиль машины (сообщает агент); её сводка против сводки
        # предлагаемой. Файл весов должен лежать на сервере отдельно
        applied = self.db.one("SELECT body_json FROM deliveries WHERE machine_id=? AND what='applied'", (machine_id,))
        try:
            base_ref = json.loads(applied["body_json"]) if applied else {}
        except ValueError:
            return None
        if base_ref.get("key") != found["profile_key"] or base_ref.get("revision") == found["revision"]:
            return None
        base = self.db.one("SELECT * FROM profiles WHERE profile_key=? AND revision=?", (found["profile_key"], base_ref.get("revision")))
        files = weights_only(self.summary(base), self.summary(found)) if base else None
        if not files or not all((self.weights_dir / f["sha256"]).is_file() for f in files):
            return None
        return {"base": base["revision"], "files": files}

    def offer(self, conn: Conn) -> None:
        # Изменившееся с прошлой отправки: текущий релиз и профиль машины (null — предложения нет)
        if not conn.machine_id or not self.fleet.current(conn):
            return
        release = self.current_release()
        release_item = {"tag": release["tag"], "sha256": release["sha256"], "size": release["size"]} if release else None
        if release_item != conn.offered_release:
            self._drop_stream(conn, "release", release_item)
            conn.send({"t": "release", "item": release_item}, key="release")
            conn.offered_release = release_item
        profile_item = self.profile_for(conn.machine_id)
        if profile_item != conn.offered_profile:
            self._drop_stream(conn, "profile", profile_item)
            self._drop_weights(conn, profile_item)
            conn.send({"t": "profile", "item": profile_item}, key="profile")
            conn.offered_profile = profile_item
        self.auto_install(conn)
        self.auto_apply(conn)

    def auto_apply(self, conn: Conn) -> None:
        # «Доставлять и применять» (C4): доставленная ревизия применяется без кнопки, если на машине разрешена установка
        # с сервера; раз на соединение и ревизию. После конфликта — снова, когда машина сообщит «доставлено» (правку
        # сняли на машине). Агент проверяет разрешение ещё раз
        if not conn.machine_id or not self.fleet.current(conn) or not isinstance(conn.offered_profile, dict):
            return
        row = self.db.one("SELECT m.profile_mode, m.state, m.identity_json, m.card_json, m.host_name, s.body_json AS snapshot, "
                          "d.body_json AS delivery FROM machines m LEFT JOIN snapshots s ON s.machine_id = m.id "
                          "LEFT JOIN deliveries d ON d.machine_id = m.id AND d.what = 'profile' WHERE m.id=? AND m.key_fp=?",
                          (conn.machine_id, conn.fp))
        offer = conn.offered_profile
        ref = f"{offer['key']}:{offer['revision']}:{offer['sha256']}"
        if not row or row["profile_mode"] != "apply" or row["state"] != "active":
            return
        try:
            allowed = json.loads(row["snapshot"] or "{}").get("install_allowed") is True
            delivered = json.loads(row["delivery"] or "{}")
        except (ValueError, AttributeError):
            return
        if delivered.get("key") != offer["key"] or delivered.get("revision") != offer["revision"]:
            return
        if delivered.get("state") == "conflict" and conn.auto_profile == ref:
            conn.auto_profile = None
        if not allowed or delivered.get("state") != "delivered" or conn.auto_profile == ref:
            return
        message = {"t": "install", "what": "profile", "key": offer["key"], "revision": offer["revision"], "sha256": offer["sha256"]}
        if not conn.send(message):
            return
        conn.auto_profile = ref
        logger.info("Auto apply of profile %s r%s on machine %s is requested", offer["key"], offer["revision"], conn.machine_id)
        with self.db.tx() as tx:
            audit.insert(tx, "profile_apply", None, conn.machine_id, key=offer["key"], profile=offer["name"], revision=offer["revision"],
                         auto=True, name=display_name(machine_identity(row), row["host_name"]))

    def auto_install(self, conn: Conn) -> None:
        # Автообновление (C2): текущий релиз доставлен, на карточке включено автообновление, на машине разрешена установка
        # с сервера — установка запрашивается без кнопки, один раз на соединение и релиз. Сбой установки повтором не
        # запускается: доставка уходит из «доставлено» в «ошибка». Агент и служба обновлений проверяют разрешение ещё раз
        if not conn.machine_id or not self.fleet.current(conn):
            return
        row = self.db.one("SELECT m.auto_update, m.state, m.identity_json, m.card_json, m.host_name, s.body_json AS snapshot, "
                          "d.body_json AS delivery FROM machines m LEFT JOIN snapshots s ON s.machine_id = m.id "
                          "LEFT JOIN deliveries d ON d.machine_id = m.id AND d.what = 'release' WHERE m.id=? AND m.key_fp=?",
                          (conn.machine_id, conn.fp))
        release = self.current_release()
        if not row or not row["auto_update"] or row["state"] != "active" or not release or conn.auto_sent == release["sha256"]:
            return
        try:
            allowed = json.loads(row["snapshot"] or "{}").get("install_allowed") is True
            delivered = json.loads(row["delivery"] or "{}")
        except (ValueError, AttributeError):
            return
        if not allowed or delivered.get("sha256") != release["sha256"] or delivered.get("state") != "delivered":
            return
        if not conn.send({"t": "install", "what": "release", "tag": release["tag"], "sha256": release["sha256"]}):
            return
        conn.auto_sent = release["sha256"]
        logger.info("Auto update of machine %s to %s is requested", conn.machine_id, release["tag"])
        with self.db.tx() as tx:
            audit.insert(tx, "release_install", None, conn.machine_id, tag=release["tag"], auto=True,
                         name=display_name(machine_identity(row), row["host_name"]))

    @staticmethod
    def _drop_stream(conn: Conn, what: str, item: Optional[dict]) -> None:
        # Передача файла, который больше не предлагается этой машине, прекращается сервером, не дожидаясь агента
        stream = conn.files.get(what)
        if stream is not None and (item is None or stream.meta.get("sha256") != item["sha256"]):
            conn.files.pop(what, None)
            stream.close("replaced")

    @staticmethod
    def _drop_weights(conn: Conn, item: Optional[dict]) -> None:
        # Передача файла весов, которого нет в новом предложении профиля
        stream = conn.files.get("weights")
        offered = {f["sha256"] for f in ((item or {}).get("weights") or {}).get("files", ())}
        if stream is not None and stream.meta.get("sha256") not in offered:
            conn.files.pop("weights", None)
            stream.close("replaced")

    def offer_all(self) -> None:
        for conn in list(self.fleet.live.values()):
            try:
                self.offer(conn)
            except Exception:
                logger.exception("Offer for machine %s is not sent", conn.machine_id)

    # ── Сообщения агента ──

    def on_ctl(self, conn: Conn, message: dict) -> None:
        kind = message.get("t")
        if not conn.machine_id:
            logger.info("Agent %s: %r before the card is accepted, skipped", conn.fp, kind)
        elif kind == "fetch":
            self.fetch(conn, message)
        elif kind == "delivery":
            self.delivery(conn, message)
        else:
            logger.info("Agent %s: unknown message %r skipped", conn.fp, kind)

    def fetch(self, conn: Conn, message: dict) -> None:
        # Файл только из последнего предложения этой машине; новый запрос того же вида заменяет прежний поток
        what, sha, offset = message.get("what"), message.get("sha256"), message.get("offset")
        if what not in ("release", "profile", "weights"):
            logger.info("Agent %s asked for an unknown file kind %r", conn.fp, what)
            return
        if what == "weights":
            # Файл весов ревизии «только веса» (C4) — только из нынешнего предложения профиля
            files = ((conn.offered_profile if isinstance(conn.offered_profile, dict) else {}).get("weights") or {}).get("files", ())
            offered = next((f for f in files if f["sha256"] == sha), None)
        else:
            offered = conn.offered_release if what == "release" else conn.offered_profile
        previous = conn.files.pop(what, None)
        if previous is not None:
            previous.close("replaced")
        size = offered["size"] if isinstance(offered, dict) else 0
        meta = {"kind": "file", "what": what, "sha256": sha if isinstance(sha, str) else "", "offset": offset if type(offset) is int else 0,
                "size": size}
        try:
            stream = conn.mux.open(meta)
        except (ConnectionResetError, ValueError) as error:
            logger.warning("File stream for machine %s is not opened: %s", conn.machine_id, error)
            return
        if not isinstance(sha, str) or not SHA_RE.match(sha):
            path = None
        else:
            path = self.weights_dir / sha if what == "weights" else self.path(what, sha)
        if not isinstance(offered, dict) or offered["sha256"] != sha:
            stream.close("not offered")
        elif type(offset) is not int or not 0 <= offset <= size:
            stream.close("bad offset")
        elif path is None or not path.is_file():
            stream.close("gone")
        else:
            logger.info("Sending %s %s to machine %s from offset %s of %s", what, sha[:12], conn.machine_id, offset, size)
            conn.files[what] = stream
            conn.mux.spawn(self._send(conn, what, stream, path, offset))

    @staticmethod
    async def _send(conn: Conn, what: str, stream, path: Path, offset: int) -> None:
        # Байты файла с offset до конца; поток закрывается без причины — файл передан целиком
        try:
            with path.open("rb") as source:
                source.seek(offset)
                while data := await asyncio.to_thread(source.read, READ):
                    stream.write(data)
                    await stream.drain()
            stream.close("")
        except ConnectionResetError:
            pass
        except OSError as error:
            logger.warning("File %s for machine %s is unreadable: %s", path.name, conn.machine_id, error)
            stream.close("unreadable")
        finally:
            if conn.files.get(what) is stream:
                conn.files.pop(what, None)

    def delivery(self, conn: Conn, message: dict) -> None:
        now = now_ms()
        with self.db.tx() as tx:
            if not tx.execute("SELECT 1 FROM machines WHERE id=? AND key_fp=? AND state='active'", (conn.machine_id, conn.fp)).fetchone():
                return
            for what in ("release", "profile", "applied"):
                if what not in message:
                    continue
                body = clean_applied(message.get(what)) if what == "applied" else clean_delivery(what, message.get(what))
                if body is None:
                    tx.execute("DELETE FROM deliveries WHERE machine_id=? AND what=?", (conn.machine_id, what))
                    continue
                ref = f"{body['key']}:{body['revision']}" if what == "applied" else delivery_ref(what, body)
                tx.execute("INSERT INTO deliveries(machine_id, what, ref, state, bytes, size, error, body_json, updated_at) "
                           "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(machine_id, what) DO UPDATE SET ref=excluded.ref, "
                           "state=excluded.state, bytes=excluded.bytes, size=excluded.size, error=excluded.error, "
                           "body_json=excluded.body_json, updated_at=excluded.updated_at",
                           (conn.machine_id, what, ref, body["state"], body.get("bytes"), body.get("size"), body.get("error", ""),
                            json.dumps(body, ensure_ascii=False), now))
        self.fleet.publish("machines")
        if "release" in message:
            self.auto_install(conn)
        if "profile" in message:
            self.auto_apply(conn)
        if "applied" in message:
            # База машины сменилась: предложение могло стать ревизией «только веса» или перестать ею быть
            self.offer(conn)

    # ── Команды администратора ──

    def _machine(self, machine_id: int):
        row = self.db.one("SELECT * FROM machines WHERE id=?", (machine_id,))
        if not row:
            raise FleetError("Machine not found", 404)
        return row

    def install(self, machine_id: int, admin: dict, what: str, expected: dict) -> None:
        # Установка релиза или применение профиля — только машине на связи, с доставленным файлом и разрешённой установкой,
        # и только того файла, который подтвердил администратор (expected: sha256, у профиля ещё key и revision).
        # Агент проверяет разрешение ещё раз перед каждым изменяющим вызовом
        row = self._machine(machine_id)
        conn = self.fleet.online(machine_id) if row["state"] == "active" else None
        if conn is None:
            raise FleetError("Machine is offline", 409)
        snapshot = self.db.one("SELECT body_json FROM snapshots WHERE machine_id=?", (machine_id,))
        try:
            allowed = bool(snapshot) and json.loads(snapshot["body_json"]).get("install_allowed") is True
        except (ValueError, AttributeError):
            allowed = False
        if not allowed:
            raise FleetError("Installation from the server is not allowed on the machine", 409)
        delivered = self.db.one("SELECT body_json FROM deliveries WHERE machine_id=? AND what=?", (machine_id, what))
        body = json.loads(delivered["body_json"]) if delivered else {}
        name = display_name(machine_identity(row), row["host_name"])
        if what == "release":
            release = self.current_release()
            if not release or release["sha256"] != expected.get("sha256"):
                raise FleetError("The release changed: confirm again", 409)
            if body.get("sha256") != release["sha256"] or body.get("state") != "delivered":
                raise FleetError("The current release is not delivered to the machine", 409)
            message = {"t": "install", "what": "release", "tag": release["tag"], "sha256": release["sha256"]}
            details = {"tag": release["tag"]}
        else:
            offer = self.profile_for(machine_id)
            if not offer or any(offer[k] != expected.get(k) for k in ("key", "revision", "sha256")):
                raise FleetError("The profile changed: confirm again", 409)
            if body.get("key") == offer["key"] and body.get("revision") == offer["revision"] and body.get("state") == "conflict":
                raise FleetError("The profile conflicts with changes on the machine", 409)
            if body.get("key") != offer["key"] or body.get("revision") != offer["revision"] or body.get("state") != "delivered":
                raise FleetError("The profile is not delivered to the machine", 409)
            message = {"t": "install", "what": "profile", "key": offer["key"], "revision": offer["revision"], "sha256": offer["sha256"]}
            details = {"key": offer["key"], "profile": offer["name"], "revision": offer["revision"]}
        # Команда — запрос: принята ли она и чем кончилась, машина сообщает ходом доставки
        if not conn.send(message):
            raise FleetError("Machine connection is closed", 409)
        with self.db.tx() as tx:
            audit.insert(tx, "release_install" if what == "release" else "profile_apply", admin, machine_id, name=name, **details)

    def assign(self, machine_id: int, admin: dict, key: Optional[str], revision: Optional[int] = None) -> None:
        # Профиль карточки: профиль сервера или None — действующий на машине. revision — закреплённая ревизия назначенного
        # профиля (откат, C4); None — последняя допустимая
        if not key:
            revision = None
        with self.db.tx() as tx:
            row = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
            if not row:
                raise FleetError("Machine not found", 404)
            found = tx.execute("SELECT name FROM profiles WHERE profile_key=? ORDER BY revision DESC LIMIT 1", (key,)).fetchone() if key else None
            if key and not found:
                raise FleetError("Profile not found", 404)
            if revision is not None and not tx.execute("SELECT 1 FROM profiles WHERE profile_key=? AND revision=?", (key, revision)).fetchone():
                raise FleetError("Profile revision not found", 404)
            if row["profile_key"] == key and row["profile_revision"] == revision:
                return
            tx.execute("UPDATE machines SET profile_key=?, profile_revision=? WHERE id=?", (key, revision, machine_id))
            audit.insert(tx, "profile_assign", admin, machine_id, name=display_name(machine_identity(row), row["host_name"]),
                         key=key, profile=found["name"] if found else None, revision=revision)
        self.fleet.publish("machines")
        conn = self.fleet.online(machine_id)
        if conn:
            self.offer(conn)

    def set_profile_mode(self, machine_id: int, admin: dict, mode: str) -> None:
        # Профили с сервера (C4): «Выключено» — профиль не доставляется; «Доставлять» — применение кнопкой;
        # «Доставлять и применять» — без кнопки. Применение в любом режиме требует разрешения на машине
        if mode not in PROFILE_MODES:
            raise FleetError("Unknown profile mode", 400)
        with self.db.tx() as tx:
            row = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
            if not row:
                raise FleetError("Machine not found", 404)
            if row["profile_mode"] == mode:
                return
            tx.execute("UPDATE machines SET profile_mode=? WHERE id=?", (mode, machine_id))
            audit.insert(tx, "profile_mode", admin, machine_id, name=display_name(machine_identity(row), row["host_name"]), mode=mode)
        self.fleet.publish("machines")
        conn = self.fleet.online(machine_id)
        if conn:
            self.offer(conn)

    def set_ceiling(self, item_id: int, admin: dict, ceiling: str) -> None:
        # Потолок версии системы для ревизии (C4): выше него ревизия не доставляется и не применяется; пусто — без потолка.
        # На установку релиза не влияет
        ceiling = ceiling.strip()
        if ceiling and (not SEGMENT.match(ceiling) or len(ceiling) > NAME_MAX):
            raise CatalogError("System version is invalid")
        with self.db.tx() as tx:
            row = tx.execute("SELECT * FROM profiles WHERE id=?", (item_id,)).fetchone()
            if not row:
                raise CatalogError("Not found", 404)
            if row["min_system"] and ceiling and release_key(ceiling) < release_key(row["min_system"]):
                raise CatalogError("The ceiling is below the lowest system version of the revision")
            if row["max_system"] == ceiling:
                return
            tx.execute("UPDATE profiles SET max_system=? WHERE id=?", (ceiling, item_id))
            audit.insert(tx, "profile_ceiling", admin, None, key=row["profile_key"], name=row["name"], revision=row["revision"],
                         ceiling=ceiling or None)
        self.offer_all()
        self.fleet.publish("releases")
        self.fleet.publish("machines")
