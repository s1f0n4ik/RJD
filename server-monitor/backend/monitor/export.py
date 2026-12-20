# Выгрузка журнала парка: записи по фильтрам портала — таблицей CSV и картинками JPG, в ZIP потоком. Рамку с подписью
# (если машина не нарисовала её сама), дату со временем и координаты сервер наносит на кадр так же, как машина
# (remote-agent/app/draw.py): тот же шрифт, рамка и подпись на картинку 640 px растут вместе с картинкой

import csv
import io
import logging
import re
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from typing import Iterator, Optional

from PIL import Image, ImageDraw, ImageFont

from monitor.db import Database
from monitor.fleet import journal_item

logger = logging.getLogger(__name__)
FONT = Path(__file__).resolve().parent / "fonts" / "JetBrainsMono-SemiBold.ttf"
BASE = 640
QUALITY = 90
STROKE = 2
TEXT = 12
LABEL_TEXT = (10, 12, 17)
COLOR_DEFAULT = (104, 165, 255)
STAMP_FILL = (0, 0, 0, 168)
STAMP_TEXT = (255, 255, 255)
MARKS = ("box", "time", "gps")
FORMATS = ("both", "jpg", "csv")
PREVIEW_FRAMES = 100
SAMPLE_ROWS = 6
VERDICTS = {"true": "подтверждено", "false": "ложное"}
UNVERIFIED = "не проверено"
FRAMES_DIR = "кадры"
TABLE = "обнаружения.csv"
COLUMNS = ("Начало", "Длительность, с", "Машина", "Камера", "Класс", "Надкласс", "Уверенность, %", "Зона", "Широта", "Долгота",
           "Проверка", "Комментарий проверки", "Кадр")
# Символы, недопустимые в именах файлов Windows и macOS
UNSAFE_NAME = re.compile(r'[\\/:*?"<>|\x00-\x1f]+')


@dataclass
class Filter:
    machines: list[int] = field(default_factory=list)
    classes: list[str] = field(default_factory=list)
    zone: str = ""
    camera: str = ""
    # true, false — оценка оператора; unverified — всё остальное, как в журнале портала
    verdict: str = ""
    start: Optional[int] = None
    end: Optional[int] = None
    # Уверенность в процентах; известна только у картинок, рамку на которых рисует портал. Полный диапазон — без отбора
    cmin: int = 0
    cmax: int = 100
    gps: bool = False


def _where(f: Filter, frames_only: bool = False) -> tuple[str, list]:
    where, args = [], []
    if f.machines:
        where.append(f"d.machine_id IN ({', '.join('?' * len(f.machines))})")
        args.extend(f.machines)
    if f.classes:
        where.append(f"d.class IN ({', '.join('?' * len(f.classes))})")
        args.extend(f.classes)
    for clause, value in (("d.zone_name=?", f.zone or None), ("d.camera=?", f.camera or None),
                          ("d.started_at>=?", f.start), ("d.started_at<?", f.end)):
        if value is not None:
            where.append(clause)
            args.append(value)
    if f.verdict == "unverified":
        where.append("d.verdict NOT IN ('true', 'false')")
    elif f.verdict:
        where.append("d.verdict=?")
        args.append(f.verdict)
    if f.gps:
        where.append("d.lat IS NOT NULL AND d.lon IS NOT NULL")
    if (f.cmin, f.cmax) != (0, 100):
        where.append("ROUND(CASE WHEN json_valid(d.frame_box) THEN json_extract(d.frame_box, '$.confidence') END * 100) BETWEEN ? AND ?")
        args.extend((f.cmin, f.cmax))
    if frames_only:
        where.append("d.frame='have'")
    return (f"WHERE {' AND '.join(where)}" if where else ""), args


def select(db: Database, f: Filter, frames_only: bool = False, limit: Optional[int] = None) -> list[dict]:
    # Записи по фильтру, новые сверху, как в журнале; frame_path — путь картинки на сервере
    text, args = _where(f, frames_only)
    rows = db.query(
        f"SELECT d.*, m.identity_json, m.card_json, m.host_name FROM fleet_detections d JOIN machines m ON m.id = d.machine_id "
        f"{text} ORDER BY d.started_at DESC, d.machine_id DESC, d.det_id DESC" + (" LIMIT ?" if limit else ""),
        tuple(args) + ((limit,) if limit else ()))
    names: dict = {}
    return [{**journal_item(row, names), "frame_path": row["frame_path"] if row["frame"] == "have" else ""} for row in rows]


def preview(db: Database, f: Filter) -> dict:
    # Для окна выгрузки: сколько записей и картинок, их объём, кадры для просмотра и первые строки таблицы
    text, args = _where(f)
    total = db.one(f"SELECT COUNT(*) AS n, COALESCE(SUM(d.frame='have'), 0) AS frames, "
                   f"COALESCE(SUM(CASE WHEN d.frame='have' THEN d.frame_bytes ELSE 0 END), 0) AS bytes, "
                   f"MIN(d.started_at) AS first, MAX(d.started_at) AS last FROM fleet_detections d {text}", tuple(args))
    public = lambda items: [{k: v for k, v in item.items() if k != "frame_path"} for item in items]  # noqa: E731
    return {
        "rows": total["n"], "frames": total["frames"], "bytes": total["bytes"], "first": total["first"], "last": total["last"],
        "items": public(select(db, f, True, PREVIEW_FRAMES)) if total["frames"] else [],
        "sample": public(select(db, f, False, SAMPLE_ROWS)) if total["n"] else [],
        "cameras": [r["camera"] for r in db.query("SELECT DISTINCT camera FROM fleet_detections WHERE camera != '' ORDER BY camera")],
    }


def zone_of(offset_min: int) -> timezone:
    # Часовой пояс браузера: минуты к востоку от UTC
    return timezone(timedelta(minutes=offset_min))


def local(ms: int, tz: timezone) -> datetime:
    return datetime.fromtimestamp(ms / 1000, tz)


def file_name(rows: list[dict], fmt: str, tz: timezone) -> str:
    # обнаружения_13.12–20.12.2026.zip; за один день — обнаружения_20.12.2026.zip
    ext = "csv" if fmt == "csv" else "zip"
    if not rows:
        return f"обнаружения.{ext}"
    first, last = local(rows[-1]["started_at"], tz), local(rows[0]["started_at"], tz)
    span = last.strftime("%d.%m.%Y")
    if first.date() != last.date():
        span = first.strftime("%d.%m" if first.year == last.year else "%d.%m.%Y") + "–" + span
    return f"обнаружения_{span}.{ext}"


def frame_name(row: dict, tz: timezone) -> str:
    # кадры/2026-12-20_11-10-49_РСМ-2000-217_15.jpg — время, машина и номер записи: имена в архиве не совпадают
    machine = UNSAFE_NAME.sub("", re.sub(r"\s*№\s*", "-", row["machine"])).strip()
    machine = re.sub(r"\s+", "-", machine)[:60] or str(row["machine_id"])
    return f"{FRAMES_DIR}/{local(row['started_at'], tz).strftime('%Y-%m-%d_%H-%M-%S')}_{machine}_{row['id']}.jpg"


def _cell(value) -> str:
    # Текст из машины и от оператора: начало «= + - @» таблица приняла бы за формулу
    text = "" if value is None else str(value)
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


def _number(value: float, digits: int) -> str:
    # Десятичная запятая: таблицу открывают в русском Excel, разделитель столбцов — точка с запятой
    return f"{value:.{digits}f}".replace(".", ",")


def table(rows: list[dict], tz: timezone, frames: Optional[dict] = None) -> bytes:
    # CSV для Excel: UTF-8 с меткой, «;»; frames — имена картинок в архиве по записи; без архива — есть ли кадр
    out = io.StringIO()
    writer = csv.writer(out, delimiter=";", lineterminator="\r\n")
    writer.writerow(COLUMNS)
    for r in rows:
        key = (r["machine_id"], r["id"], r["started_at"])
        confidence = (r["box"] or {}).get("confidence")
        duration = (r["ended_at"] - r["started_at"]) / 1000 if r["ended_at"] and r["ended_at"] >= r["started_at"] else None
        writer.writerow([
            local(r["started_at"], tz).strftime("%d.%m.%Y %H:%M:%S"), _number(duration, 1) if duration is not None else "",
            _cell(r["machine"]), _cell(r["camera"]), _cell(r["class"]), _cell(r["superclass"]),
            str(round(confidence * 100)) if isinstance(confidence, (int, float)) else "",
            _cell(r["zone"]["name"]) if r["zone"] else "",
            _number(r["lat"], 5) if r["lat"] is not None else "", _number(r["lon"], 5) if r["lon"] is not None else "",
            VERDICTS.get(r["verdict"], UNVERIFIED), _cell(r["verdict_note"]),
            frames.get(key, "") if frames is not None else ("есть" if r["frame"] else ""),
        ])
    return ("\ufeff" + out.getvalue()).encode("utf-8")


def rgb(color) -> tuple[int, int, int]:
    if not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{3,8}", color):
        return COLOR_DEFAULT
    c = color[1:]
    if len(c) in (3, 4):
        c = "".join(ch * 2 for ch in c[:3])
    return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)


@lru_cache(maxsize=16)
def font(size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(str(FONT), max(8, size))


def render(jpeg: bytes, box: Optional[list], color: str = "", text: str = "", left: str = "", right: str = "") -> bytes:
    # Картинка с рамкой и подписью (box — в долях кадра), слева внизу — left, справа — right. Нечего наносить — как есть
    if box is None and not left and not right:
        return jpeg
    with Image.open(io.BytesIO(jpeg)) as im:
        img = im.convert("RGB")
    s = max(1.0, max(img.size) / BASE)
    d = ImageDraw.Draw(img, "RGBA")
    if box is not None:
        x0, y0 = box[0] * img.width, box[1] * img.height
        x1, y1 = min(img.width - 1, (box[0] + box[2]) * img.width), min(img.height - 1, (box[1] + box[3]) * img.height)
        if x1 > x0 and y1 > y0:
            fill = rgb(color)
            d.rectangle([x0, y0, x1, y1], outline=fill, width=max(1, round(STROKE * s)))
            if text:
                f = font(round(TEXT * s))
                pad_x, pad_y = round(4 * s), round(2 * s)
                text_w, text_h = d.textlength(text, font=f) + pad_x * 2, f.size + pad_y * 2
                ty = y0 - text_h if y0 - text_h >= 0 else min(y1, img.height - text_h)
                lx = min(x0, max(0, img.width - text_w))
                d.rectangle([lx, ty, lx + text_w, ty + text_h], fill=fill)
                d.text((lx + pad_x, ty + pad_y), text, font=f, fill=LABEL_TEXT)
    f = font(round(TEXT * s))
    pad_x, pad_y = round(5 * s), round(2 * s)
    bottom, edge = img.height - round(img.height * 0.04), round(img.width * 0.016)
    for stamp, at_right in ((left, False), (right, True)):
        if not stamp:
            continue
        w, h = d.textlength(stamp, font=f) + pad_x * 2, f.size + pad_y * 2
        x = img.width - edge - w if at_right else edge
        d.rounded_rectangle([x, bottom - h, x + w, bottom], radius=round(3 * s), fill=STAMP_FILL)
        d.text((x + pad_x, bottom - h + pad_y), stamp, font=f, fill=STAMP_TEXT)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=QUALITY, optimize=True)
    return out.getvalue()


def marked(row: dict, jpeg: bytes, marks: set, tz: timezone) -> bytes:
    # Картинка записи с выбранной разметкой; испорченная картинка уходит в архив как есть
    box = row["box"] if "box" in marks and row["box"] and isinstance(row["box"].get("box"), list) else None
    confidence = box.get("confidence") if box else None
    text = f"{row['class']} {round(confidence * 100)}%".strip() if isinstance(confidence, (int, float)) else row["class"]
    left = local(row["started_at"], tz).strftime("%d.%m.%Y, %H:%M:%S") if "time" in marks else ""
    right = f"{row['lat']:.5f}, {row['lon']:.5f}" if "gps" in marks and row["lat"] is not None and row["lon"] is not None else ""
    try:
        return render(jpeg, box["box"] if box else None, row["color"], text, left, right)
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        logger.warning("Export: frame %s of machine %s is exported as is: %s", row["id"], row["machine_id"], error)
        return jpeg


class _Sink:
    # Поток архива: ZipFile пишет сюда, генератор забирает готовые байты после каждого файла
    def __init__(self) -> None:
        self.parts: list[bytes] = []

    def write(self, data) -> int:
        self.parts.append(bytes(data))
        return len(data)

    def flush(self) -> None:
        pass

    def take(self) -> bytes:
        data = b"".join(self.parts)
        self.parts.clear()
        return data


def archive(rows: list[dict], fmt: str, marks: set, tz: timezone) -> Iterator[bytes]:
    # ZIP потоком: картинки без сжатия (JPEG уже сжат), затем таблица со ссылками на них. Пропавшая с диска картинка
    # не роняет выгрузку: в таблице у записи пусто
    sink = _Sink()
    frames: dict = {}
    with zipfile.ZipFile(sink, "w") as zf:
        if fmt in ("both", "jpg"):
            for row in rows:
                if not row["frame_path"]:
                    continue
                try:
                    jpeg = Path(row["frame_path"]).read_bytes()
                except OSError as error:
                    logger.warning("Export: frame %s of machine %s is missing: %s", row["id"], row["machine_id"], error)
                    continue
                name = frame_name(row, tz)
                info = zipfile.ZipInfo(name, max(local(row["started_at"], tz).timetuple()[:6], (1980, 1, 1, 0, 0, 0)))
                zf.writestr(info, marked(row, jpeg, marks, tz), compress_type=zipfile.ZIP_STORED)
                frames[(row["machine_id"], row["id"], row["started_at"])] = name
                yield sink.take()
        if fmt == "both":
            info = zipfile.ZipInfo(TABLE, datetime.now(tz).timetuple()[:6])
            zf.writestr(info, table(rows, tz, frames), compress_type=zipfile.ZIP_DEFLATED)
    yield sink.take()
