# Файлы выпуска: у тега несколько файлов — полный, дельта от постоянной базы, дельта от предыдущего выпуска. Машине
# достаётся файл по её версии; встанет ли дельта, окончательно проверяет служба обновлений машины по слоям образов
import re
from typing import Optional

from monitor.db import Database


def release_key(tag: Optional[str]) -> tuple:
    # Тег выпуска: ГГГГ-ММ-ДД-ЧЧММ-sha, у старых выпусков ГГГГ-ММ-ДД-sha (копия updater/app/common.py)
    parts = (tag or "").split("-")
    if len(parts) < 4 or not all(p.isdigit() for p in parts[:3]):
        return ("", "", "", "", tag or "")
    clock = parts[3] if len(parts) >= 5 and len(parts[3]) == 4 and parts[3].isdigit() else ""
    return (parts[0], parts[1], parts[2], clock, tag)


# Номер выпуска из файла VERSION репозитория; у сборки из незакоммиченного дерева — с -dirty
VERSION_RE = re.compile(r"^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-dirty)?$")


def version_key(version: str, tag: str) -> tuple:
    # Порядок номеров: 1.0.0-dirty < 1.0.0 < 1.0.1-dirty < 1.0.1; отладочные сборки одного номера — по тегу
    found = VERSION_RE.match(version or "")
    if not found:
        return ()
    numbers = tuple(int(x) for x in found.groups()[:3])
    return (numbers, 0, release_key(tag)) if found.group(4) else (numbers, 1, ())


def current_files(db: Database) -> list[dict]:
    # Текущий выпуск — загруженный последним из неотозванных; ещё один файл прежнего выпуска его не меняет
    row = db.one("SELECT tag FROM releases WHERE tag NOT IN (SELECT tag FROM recalls) GROUP BY tag ORDER BY MIN(id) DESC LIMIT 1")
    return [dict(r) for r in db.query("SELECT * FROM releases WHERE tag=? ORDER BY id", (row["tag"],))] if row else []


def versions(db: Database) -> dict:
    # Для карточек: номер выпуска по тегу и отозванные выпуски с причиной
    return {"numbers": {r["tag"]: r["version"] for r in db.query("SELECT DISTINCT tag, version FROM releases WHERE version != ''")},
            "recalled": {r["tag"]: r["reason"] for r in db.query("SELECT tag, reason FROM recalls")}}


def choose(files: list[dict], version: Optional[str], delivered: Optional[dict]) -> Optional[dict]:
    # Файл выпуска для машины на версии version; None — подходящего нет (машина слишком старая или версия неизвестна)
    if not files:
        return None
    by_sha = {f["sha256"]: f for f in files}
    # Доставленный файл этого выпуска остаётся за машиной: замена на меньший заставила бы скачивать заново
    if isinstance(delivered, dict) and delivered.get("state") in ("delivered", "installing") and delivered.get("sha256") in by_sha:
        return by_sha[delivered["sha256"]]
    full = next((f for f in files if not f["base"]), None)
    if not version:
        return full
    if release_key(version) >= release_key(files[0]["tag"]):
        # Выпуск уже стоит или машина новее: агент ничего не скачает, файл нужен только для хода доставки
        return min(files, key=lambda f: f["size"])
    # Дельта ровно от версии машины — самая маленькая; иначе от более старой базы (постоянной), иначе полный файл
    exact = next((f for f in files if f["base"] == version), None)
    if exact:
        return exact
    older = [f for f in files if f["base"] and release_key(f["base"]) < release_key(version)]
    return min(older, key=lambda f: release_key(f["base"])) if older else full


def offer_view(files: list[dict], version: Optional[str], delivered: Optional[dict]) -> Optional[dict]:
    # Для портала: какой файл текущего выпуска достаётся машине; missing — подходящего файла нет
    if not files:
        return None
    found = choose(files, version, delivered)
    if not found:
        return {"tag": files[0]["tag"], "missing": True}
    return {"tag": found["tag"], "version": found.get("version") or "", "base": found["base"], "sha256": found["sha256"],
            "size": found["size"], "missing": False}
