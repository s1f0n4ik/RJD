# Картинки журнала парка (C6) на агенте: рамка цвета класса и подпись на кадре, уменьшение до 640 px; без курсора журнала
# ничего не просится; пауза, пока открыт поток туннеля или занята служба обновлений, и ещё GRACE_S после; картинка,
# «кадра нет» (записи нет, номер занят новой записью, кадр удалён) и повтор позже, если журнал машины не ответил.
# Запуск: cd remote-agent && python checks/frames-check.py (нужен Pillow, как в образе агента)
import asyncio
import base64
import io
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PIL import Image  # noqa: E402

from app import draw, frames  # noqa: E402

STARTED = 1_765_000_000_000
CONFIG = {"data": {"classes": {"1": {"name": "Человек", "color": "#ff0000"}}, "zones": []}}


def picture(size=(1920, 1080)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, (40, 40, 40)).save(out, format="JPEG", quality=90)
    return out.getvalue()


def detail(det_id: int, started: int = STARTED, frame: bool = True) -> dict:
    return {"id": det_id, "started_at": started, "device_id": "board-1", "config_id": "rail", "class_id": 1, "class_name": "Человек",
            "frame_url": f"/api/journal/frame/{det_id}.jpg" if frame else None,
            "preview": {"box": [960, 300, 400, 500], "frame_w": 1920, "frame_h": 1080, "confidence": 0.87}}


class Sources:
    def __init__(self):
        self.update = {"busy": False, "uploading": None}

    async def get(self, url, admin=False):
        if url.endswith("/state"):
            return self.update
        if "/neural/configurations" in url:
            return CONFIG
        return None


class Journal:
    def __init__(self):
        self.started = asyncio.Event()

    async def palette(self, items):
        from app.journal import colors
        return {("board-1", "rail"): colors(CONFIG)}


class Session:
    def __init__(self):
        self.sources = Sources()
        self.journal = Journal()
        self.mux = SimpleNamespace(streams={})
        self.sent = []

    def _send(self, message, key=None):
        self.sent.append(message)
        return True


async def until(check, timeout=3.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not check():
        assert asyncio.get_running_loop().time() < deadline, "timeout"
        await asyncio.sleep(0.01)


def check_draw() -> None:
    assert draw.rgb("#f00") == (255, 0, 0) and draw.rgb("#00ff0080") == (0, 255, 0) and draw.rgb("red") == draw.COLOR_DEFAULT
    assert draw.label("Человек", 0.874) == "Человек 87%" and draw.label("Человек", None) == "Человек"
    # Кадр 1920×1080 → 640×360; рамка цвета класса на месте пересчитанной рамки, подпись над ней
    out = Image.open(io.BytesIO(draw.render(picture(), [960, 300, 400, 500], 1920, 1080, "Человек 87%", "#ff0000")))
    assert out.format == "JPEG" and out.size == (640, 360), out.size
    r, g, b = out.convert("RGB").getpixel((320, 230))
    assert r > 150 and g < 90 and b < 90, (r, g, b)
    r, g, b = out.convert("RGB").getpixel((321, 88))
    assert r > 150, ("label above the box", r, g, b)
    # Рамка в другом масштабе (кадр детектора 960×540) и малый кадр не увеличивается
    small = Image.open(io.BytesIO(draw.render(picture((320, 180)), [10, 10, 50, 50], 960, 540, "", "#ff0000")))
    assert small.size == (320, 180)
    # Без рамки — просто уменьшенный кадр
    assert Image.open(io.BytesIO(draw.render(picture((3840, 2160)), None, None, None, "", None))).size == (640, 360)


async def check_sync() -> None:
    frames.GRACE_S = 0.2
    frames.CHECK_S = 0.02
    frames.UPDATER_EVERY_S = 0
    frames.IDLE_S = 0.05
    frames.ANSWER_S = 0.3
    frames.OLD_SERVER_S = 0.1
    raw = picture()
    pages = {"/api/journal/detections/5": (200, json.dumps(detail(5)).encode()), "/api/journal/frame/5.jpg": (200, raw),
             "/api/journal/detections/6": (404, b""),
             "/api/journal/detections/7": (200, json.dumps(detail(7, STARTED + 1)).encode()),
             "/api/journal/detections/8": (200, json.dumps(detail(8)).encode()), "/api/journal/frame/8.jpg": (404, b""),
             "/api/journal/detections/9": (0, b"")}
    frames.fetch = lambda url: pages.get(url.split("8003", 1)[1], (0, b""))

    session = Session()
    sync = frames.FrameSync(session)
    task = asyncio.create_task(sync.run())
    await asyncio.sleep(0.1)
    assert not session.sent, "no journal cursor from the server — nothing is asked"

    # Открыт поток туннеля (вход в машину, SSH, видео, файл) — пауза, и ещё GRACE_S после закрытия
    session.mux.streams[1] = object()
    session.journal.started.set()
    await asyncio.sleep(0.15)
    assert not session.sent, "remote access pauses the pictures"
    del session.mux.streams[1]
    await asyncio.sleep(0.1)
    assert not session.sent, "the pause lasts GRACE_S after the stream closes"
    await until(lambda: session.sent)
    assert session.sent[0] == {"t": "frames_next"}, session.sent

    # Сервер просит пять записей: картинка, нет записи, номер занят новой записью, кадр удалён, журнал не ответил
    sync.on_want({"t": "frames_want", "items": [{"id": i, "started_at": STARTED} for i in (5, 6, 7, 8, 9)]})
    await until(lambda: len(session.sent) == 2)
    first = session.sent[1]
    assert first["t"] == "frame" and first["id"] == 5 and first["started_at"] == STARTED and "gone" not in first, first
    image = Image.open(io.BytesIO(base64.b64decode(first["jpeg"])))
    assert image.size == (640, 360) and image.format == "JPEG"
    sync.on_ack({"t": "frame_ack", "id": 5, "started_at": STARTED, "ok": True})
    for det_id in (6, 7, 8):
        await until(lambda: session.sent[-1].get("id") == det_id)
        assert session.sent[-1] == {"t": "frame", "id": det_id, "started_at": STARTED, "gone": True}, session.sent[-1]
        sync.on_ack({"t": "frame_ack", "id": det_id, "started_at": STARTED, "ok": True})
    # Журнал машины не ответил по записи 9 — она не отвечается «нет», очередь спрашивается снова позже
    await until(lambda: session.sent[-1] == {"t": "frames_next"})
    assert not any(m.get("id") == 9 for m in session.sent)

    # Служба обновлений занята — пауза; освободилась — снова спрашивает после GRACE_S
    session.sources.update = {"busy": True}
    sync.on_want({"t": "frames_want", "items": []})
    count = len(session.sent)
    await asyncio.sleep(0.3)
    assert len(session.sent) == count, "update in progress pauses the pictures"
    session.sources.update = None
    await asyncio.sleep(0.3)
    assert len(session.sent) == count, "updater not answering (restarting) is a pause too"
    session.sources.update = {"busy": False}
    await until(lambda: len(session.sent) > count)
    # Сервер без картинок (нет ответа) — запрос повторяется после OLD_SERVER_S, а не сразу
    await asyncio.sleep(frames.ANSWER_S + 0.05)
    assert session.sent[-1] == {"t": "frames_next"}
    task.cancel()


async def main() -> None:
    check_draw()
    await check_sync()
    print("frames-check: OK")


if __name__ == "__main__":
    asyncio.run(main())
