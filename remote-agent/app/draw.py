# Картинка журнала парка (C6): на главный кадр обнаружения рисуется рамка цвета класса с подписью «класс уверенность»,
# затем кадр уменьшается до 640 px по длинной стороне. Толщина рамки и размер подписи заданы в пикселях итоговой картинки
import io
from pathlib import Path
from typing import Optional

from PIL import Image, ImageDraw, ImageFont

FONT = Path(__file__).resolve().parents[1] / "fonts" / "JetBrainsMono-SemiBold.ttf"
SIDE = 640
QUALITY = 80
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


def render(jpeg: bytes, box: Optional[list], frame_w, frame_h, text: str, color) -> bytes:
    with Image.open(io.BytesIO(jpeg)) as im:
        # Большой кадр JPEG декодируется сразу уменьшенным, но не меньше удвоенного итога
        if max(im.size) > SIDE * 2:
            im.draft("RGB", (SIDE * 2 * im.width // max(im.size), SIDE * 2 * im.height // max(im.size)))
        img = im.convert("RGB")
    # Сколько пикселей кадра приходится на пиксель итоговой картинки
    k = max(img.size) / SIDE if max(img.size) > SIDE else 1.0
    if box and len(box) == 4 and all(isinstance(v, (int, float)) for v in box) and frame_w and frame_h:
        sx, sy = img.width / frame_w, img.height / frame_h
        x0, y0 = max(0, box[0] * sx), max(0, box[1] * sy)
        x1, y1 = min(img.width - 1, (box[0] + box[2]) * sx), min(img.height - 1, (box[1] + box[3]) * sy)
        if x1 > x0 and y1 > y0:
            fill = rgb(color)
            d = ImageDraw.Draw(img)
            d.rectangle([x0, y0, x1, y1], outline=fill, width=max(1, round(STROKE * k)))
            if text:
                font = ImageFont.truetype(str(FONT), max(8, round(TEXT * k)))
                pad_x, pad_y = round(4 * k), round(2 * k)
                width = d.textlength(text, font=font) + pad_x * 2
                height = font.size + pad_y * 2
                # Подпись над рамкой, у верхнего края кадра — под ней; не выходит за правый край
                ty = y0 - height if y0 - height >= 0 else min(y1, img.height - height)
                lx = min(x0, max(0, img.width - width))
                d.rectangle([lx, ty, lx + width, ty + height], fill=fill)
                d.text((lx + pad_x, ty + pad_y), text, font=font, fill=LABEL_TEXT)
    if k > 1:
        img = img.resize((max(1, round(img.width / k)), max(1, round(img.height / k))), Image.LANCZOS)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=QUALITY, optimize=True)
    return out.getvalue()
