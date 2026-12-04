# Картинка журнала парка: главный кадр обнаружения вписывается в формат из настроек (исходный размер не увеличивается),
# по настройке на него рисуется рамка цвета класса с подписью «класс уверенность». Толщина рамки и размер подписи заданы
# для картинки 640 px по длинной стороне и растут вместе с картинкой. Кадр без уменьшения и без рамки остаётся как есть
import io
from pathlib import Path
from typing import Optional

from PIL import Image, ImageDraw, ImageFont

FONT = Path(__file__).resolve().parents[1] / "fonts" / "JetBrainsMono-SemiBold.ttf"
BASE = 640
QUALITY = 85
THUMB = (320, 180)
THUMB_QUALITY = 75
STROKE = 2
TEXT = 12
LABEL_TEXT = (10, 12, 17)
COLOR_DEFAULT = (104, 165, 255)


def rgb(color) -> tuple[int, int, int]:
    # #rgb или #rrggbb[aa] из конфигурации нейросети; иное — цвет по умолчанию
    if not isinstance(color, str) or not color.startswith("#"):
        return COLOR_DEFAULT
    c = color[1:]
    if len(c) in (3, 4):
        c = "".join(ch * 2 for ch in c[:3])
    try:
        return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)
    except (ValueError, IndexError):
        return COLOR_DEFAULT


def label(name: str, confidence) -> str:
    if isinstance(confidence, (int, float)) and not isinstance(confidence, bool) and 0 <= confidence <= 1:
        return f"{name} {round(confidence * 100)}%".strip()
    return name


def fitted(size: tuple[int, int], fit: Optional[tuple[int, int]]) -> tuple[int, int]:
    # Размер картинки: кадр, вписанный в формат fit; None — исходный
    width, height = size
    if not fit:
        return width, height
    k = min(fit[0] / width, fit[1] / height, 1.0)
    return max(1, round(width * k)), max(1, round(height * k))


def normalized(box, frame_w, frame_h) -> Optional[list[float]]:
    # Рамка [x, y, ширина, высота] в долях кадра, обрезанная по его краям; None — рамки нет или она не по контракту
    if not (isinstance(box, list) and len(box) == 4 and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in box)):
        return None
    if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 for v in (frame_w, frame_h)):
        return None
    x0, y0 = max(0.0, box[0] / frame_w), max(0.0, box[1] / frame_h)
    x1, y1 = min(1.0, (box[0] + box[2]) / frame_w), min(1.0, (box[1] + box[3]) / frame_h)
    if x1 <= x0 or y1 <= y0:
        return None
    return [round(x0, 5), round(y0, 5), round(x1 - x0, 5), round(y1 - y0, 5)]


def render(jpeg: bytes, fit: Optional[tuple[int, int]], box: Optional[list[float]] = None, text: str = "",
           color=None) -> tuple[bytes, bool]:
    # (картинка, нарисована ли рамка); box — в долях кадра, None — без рамки
    with Image.open(io.BytesIO(jpeg)) as im:
        width, height = fitted(im.size, fit)
        if (width, height) == im.size and box is None:
            return jpeg, False
        # Большой кадр JPEG декодируется сразу уменьшенным, но не меньше удвоенного итога
        if im.width > width * 2:
            im.draft("RGB", (width * 2, height * 2))
        img = im.convert("RGB")
    # Пикселей кадра на пиксель картинки и масштаб рамки с подписью относительно картинки 640 px
    k = img.width / width
    s = max(1.0, max(width, height) / BASE) * k
    drawn = False
    if box is not None:
        x0, y0 = box[0] * img.width, box[1] * img.height
        x1, y1 = min(img.width - 1, (box[0] + box[2]) * img.width), min(img.height - 1, (box[1] + box[3]) * img.height)
        if x1 > x0 and y1 > y0:
            drawn = True
            fill = rgb(color)
            d = ImageDraw.Draw(img)
            d.rectangle([x0, y0, x1, y1], outline=fill, width=max(1, round(STROKE * s)))
            if text:
                font = ImageFont.truetype(str(FONT), max(8, round(TEXT * s)))
                pad_x, pad_y = round(4 * s), round(2 * s)
                text_w = d.textlength(text, font=font) + pad_x * 2
                text_h = font.size + pad_y * 2
                # Подпись над рамкой, у верхнего края кадра — под ней; не выходит за правый край
                ty = y0 - text_h if y0 - text_h >= 0 else min(y1, img.height - text_h)
                lx = min(x0, max(0, img.width - text_w))
                d.rectangle([lx, ty, lx + text_w, ty + text_h], fill=fill)
                d.text((lx + pad_x, ty + pad_y), text, font=font, fill=LABEL_TEXT)
    if img.size != (width, height):
        img = img.resize((width, height), Image.LANCZOS)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=QUALITY, optimize=True)
    return out.getvalue(), drawn


def thumbnail(jpeg: bytes) -> bytes:
    # Миниатюра картинки для списков портала: вписана в THUMB
    with Image.open(io.BytesIO(jpeg)) as im:
        width, height = fitted(im.size, THUMB)
        if im.width > width * 2:
            im.draft("RGB", (width * 2, height * 2))
        img = im.convert("RGB")
    if img.size != (width, height):
        img = img.resize((width, height), Image.LANCZOS)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=THUMB_QUALITY, optimize=True)
    return out.getvalue()
