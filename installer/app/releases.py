from __future__ import annotations

import json
import logging
import tarfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

# Самая ранняя версия с привязкой плат и агентом сервера: платы старше ставятся только полным файлом
FIRST_BOUND = "1.0.0"
MONTHS = ["янв.", "февр.", "марта", "апр.", "мая", "июня", "июля", "авг.", "сент.", "окт.", "нояб.", "дек."]


class ReleaseError(Exception):
    pass


def release_key(tag: Optional[str]) -> tuple:
    # Тег выпуска: ГГГГ-ММ-ДД-ЧЧММ-sha, у старых выпусков ГГГГ-ММ-ДД-sha; порядок как у службы обновления
    parts = (tag or "").split("-")
    if len(parts) < 4 or not all(p.isdigit() for p in parts[:3]):
        return ("", "", "", "", tag or "")
    clock = parts[3] if len(parts) >= 5 and len(parts[3]) == 4 and parts[3].isdigit() else ""
    return (parts[0], parts[1], parts[2], clock, tag)


def number_key(number: Optional[str]) -> tuple:
    try:
        return tuple(int(x) for x in (number or "").split("-")[0].split("."))
    except ValueError:
        return ()


def release_label(tag: Optional[str], number: Optional[str] = None) -> str:
    if number:
        return number.split("-")[0] if number.endswith("-dirty") else number
    if not tag:
        return "нет версии"
    year, month, day, clock, _ = release_key(tag)
    if not year or not 1 <= int(month) <= 12:
        return tag
    label = f"{int(day)} {MONTHS[int(month) - 1]} {year}"
    return f"{label}, {clock[:2]}:{clock[2:]}" if clock else label


def read_manifest(path: Path) -> dict:
    # Манифест — первая запись файла выпуска
    try:
        with tarfile.open(path, "r:") as tar:
            first = tar.next()
            if first is None or first.name != "manifest.json":
                raise ReleaseError("manifest.json must be the first entry")
            data = tar.extractfile(first)
            manifest = json.loads(data.read() if data else b"")
    except (OSError, tarfile.TarError, ValueError) as e:
        raise ReleaseError(f"Not a valid update file: {e}") from None
    if not isinstance(manifest, dict) or not isinstance(manifest.get("tag"), str) or not isinstance(manifest.get("parts"), list):
        raise ReleaseError("Manifest has no tag or parts")
    manifest["base"] = manifest.get("base") or ""
    return manifest


@dataclass
class ReleaseFile:
    path: Path
    tag: str
    base: str
    number: str
    size: int
    manifest: dict = field(repr=False)

    @property
    def full(self) -> bool:
        return not self.base

    @property
    def label(self) -> str:
        return release_label(self.tag, self.number)

    def view(self) -> dict:
        return {"name": self.path.name, "tag": self.tag, "base": self.base, "number": self.number, "label": self.label,
                "base_label": release_label(self.base) if self.base else None, "kind": "full" if self.full else "delta",
                "size": self.size}


def scan(folder: Path) -> list[ReleaseFile]:
    # Файлы выпусков на флешке, новые сверху; нечитаемые пропускаются с записью в журнал
    files = []
    for path in sorted(folder.glob("*.tar")) if folder.is_dir() else []:
        try:
            manifest = read_manifest(path)
        except ReleaseError as e:
            logger.warning(f"Skipping {path.name}: {e}")
            continue
        files.append(ReleaseFile(path, manifest["tag"], manifest["base"], manifest.get("version") or "", path.stat().st_size, manifest))
    files.sort(key=lambda f: (release_key(f.tag), f.full), reverse=True)
    return files


def latest(files: list[ReleaseFile]) -> Optional[ReleaseFile]:
    return files[0] if files else None


def is_bound(tag: Optional[str], number: Optional[str]) -> bool:
    # Версия с привязкой плат: номер 1.0.0 и новее; у выпусков до нумерации номера нет
    return bool(number) and number_key(number) >= number_key(FIRST_BOUND)


def pick(files: list[ReleaseFile], versions: list[Optional[str]], loaded: Optional[set[str]] = None) -> Optional[ReleaseFile]:
    # Файл последнего выпуска для плат с этими версиями: дельта, если все платы на её базе или новее (или на плате загружены
    # образы базы), иначе полный файл этого выпуска; None — подходящего файла нет
    newest = latest(files)
    if newest is None:
        return None
    same = [f for f in files if f.tag == newest.tag]
    known = [v for v in versions if v]
    for f in sorted(same, key=lambda f: f.full):
        if f.full:
            return f
        # Образы базы или самого выпуска уже на плате (чистый образ несёт образы последнего выпуска)
        if loaded is not None and (f.base in loaded or f.tag in loaded):
            return f
        if known and len(known) == len(versions) and all(release_key(v) >= release_key(f.base) for v in known):
            return f
    return None
