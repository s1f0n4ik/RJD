# Картинки журнала парка на агенте: вписывание в формат и рамка по настройке, исходный кадр без пережатия, миниатюра;
# без курсора журнала и при выключенной отправке ничего не просится; серверу без потока картинок ничего не шлётся; пауза,
# пока открыт чужой поток туннеля или занята служба обновлений, и ещё GRACE_S после — свой поток картинки паузы не даёт;
# картинка потоком с рамкой в долях кадра, «кадра нет» (записи нет, номер занят новой записью, кадр удалён, больше
# предела сервера) и повтор позже, если журнал машины не ответил.
# Запуск: cd remote-agent && python checks/frames-check.py (нужен Pillow, как в образе агента)
import asyncio
import io
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PIL import Image  # noqa: E402

from app import draw, frames, report  # noqa: E402

STARTED = 1_765_000_000_000
CONFIG = {"data": {"classes": {"1": {"name": "Человек", "color": "#ff0000"}}, "zones": []}}
LIMIT = 8 * 1024 * 1024


def picture(size=(1920, 1080), color=(40, 40, 40)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, format="JPEG", quality=90)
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


class FakeStream:
    def __init__(self, meta):
        self.meta = meta
        self.data = b""
        self.reason = None

    def write(self, data):
        self.data += data

    async def drain(self):
        pass

    def close(self, reason=""):
        self.reason = reason


class FakeMux:
    def __init__(self):
        self.streams = {}
        self.opened = []
        self.closed = False

    def open(self, meta):
        stream = FakeStream(meta)
        self.opened.append(stream)
        return stream


class Session:
    def __init__(self):
        self.sources = Sources()
        self.journal = Journal()
        self.mux = FakeMux()
        self.sent = []

    def _send(self, message, key=None):
        self.sent.append(message)
        return True


async def until(check, timeout=3.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not check():
        assert asyncio.get_running_loop().time() < deadline, "timeout"
        await asyncio.sleep(0.01)


def check_options() -> None:
    assert report.frame_options({}) == {"enabled": True, "size": "original", "boxes": False}
    assert report.frame_options({"frames": {"enabled": False, "size": "720", "boxes": True}}) == {"enabled": False, "size": "720", "boxes": True}
    assert report.frame_options({"frames": {"enabled": "no", "size": "4k", "boxes": 1}}) == {"enabled": True, "size": "original", "boxes": False}


def check_draw() -> None:
    assert draw.rgb("#f00") == (255, 0, 0) and draw.rgb("#00ff0080") == (0, 255, 0) and draw.rgb("red") == draw.COLOR_DEFAULT
    assert draw.label("Человек", 0.874) == "Человек 87%" and draw.label("Человек", None) == "Человек"
    assert draw.normalized([960, 300, 400, 500], 1920, 1080) == [0.5, 0.27778, 0.20833, 0.46296]
    assert draw.normalized([1800, 1000, 400, 500], 1920, 1080) == [0.9375, 0.92593, 0.0625, 0.07407], "clipped at the frame edge"
    assert draw.normalized([1, 2, 3], 1920, 1080) is None and draw.normalized([1, 2, 3, 4], 0, 1080) is None
    raw = picture((1920, 1400))
    # Исходное без рамки — те же байты, без пережатия
    assert draw.render(raw, None) == (raw, False)
    # Вписать в формат: 1920×1400 в 1920×1080 → 1481×1080; малый кадр не увеличивается
    out, drawn = draw.render(raw, report.FRAME_SIZES["1080"])
    assert Image.open(io.BytesIO(out)).size == (1481, 1080) and not drawn
    small = picture((320, 180))
    assert draw.render(small, report.FRAME_SIZES["720"]) == (small, False)
    # Вертикальный кадр вписывается в тот же формат
    assert Image.open(io.BytesIO(draw.render(picture((1080, 1920)), report.FRAME_SIZES["360"])[0])).size == (202, 360)
    # Рамка цвета класса на месте рамки в долях кадра, подпись над ней; на исходном размере рамка толще
    box = draw.normalized([960, 300, 400, 500], 1920, 1080)
    out, drawn = draw.render(picture(), report.FRAME_SIZES["360"], box, "Человек 87%", "#ff0000")
    image = Image.open(io.BytesIO(out)).convert("RGB")
    assert drawn and image.size == (640, 360), image.size
    r, g, b = image.getpixel((320, 230))
    assert r > 150 and g < 90 and b < 90, (r, g, b)
    r, g, b = image.getpixel((321, 88))
    assert r > 150, ("label above the box", r, g, b)
    full = Image.open(io.BytesIO(draw.render(picture(), None, box, "", "#ff0000")[0])).convert("RGB")
    assert full.size == (1920, 1080) and full.getpixel((964, 700))[0] > 150, "stroke scales with the picture"
    # Миниатюра вписана в 320×180
    assert Image.open(io.BytesIO(draw.thumbnail(raw))).size == (247, 180)


async def check_sync() -> None:
    frames.GRACE_S = 0.2
    frames.CHECK_S = 0.02
    frames.UPDATER_EVERY_S = 0
    frames.IDLE_S = 0.05
    frames.ANSWER_S = 0.3
    frames.OLD_SERVER_S = 0.1
    raw = picture((1920, 1400))
    huge = picture((1920, 1080), (90, 160, 30))
    pages = {"/api/journal/detections/5": (200, json.dumps(detail(5)).encode()), "/api/journal/frame/5.jpg": (200, raw),
             "/api/journal/detections/6": (404, b""),
             "/api/journal/detections/7": (200, json.dumps(detail(7, STARTED + 1)).encode()),
             "/api/journal/detections/8": (200, json.dumps(detail(8)).encode()), "/api/journal/frame/8.jpg": (404, b""),
             "/api/journal/detections/9": (0, b""),
             "/api/journal/detections/10": (200, json.dumps(detail(10)).encode()), "/api/journal/frame/10.jpg": (200, raw),
             "/api/journal/detections/11": (200, json.dumps(detail(11)).encode()), "/api/journal/frame/11.jpg": (200, huge)}
    frames.fetch = lambda url: pages.get(url.split("8003", 1)[1], (0, b""))

    session = Session()
    sync = frames.FrameSync(session)
    options = {"enabled": True, "size": "original", "boxes": False}
    sync.options = lambda: dict(options)
    task = asyncio.create_task(sync.run())
    await asyncio.sleep(0.1)
    assert not session.sent, "no journal cursor from the server — nothing is asked"

    # Отправка выключена в разделе — ничего не просится
    options["enabled"] = False
    session.journal.started.set()
    await asyncio.sleep(0.15)
    assert not session.sent, "pictures are off"
    options["enabled"] = True

    # Открыт чужой поток туннеля (вход в машину, SSH, видео, файл) — пауза, и ещё GRACE_S после закрытия
    session.mux.streams[1] = object()
    await asyncio.sleep(0.15)
    assert not session.sent, "remote access pauses the pictures"
    del session.mux.streams[1]
    await asyncio.sleep(0.1)
    assert not session.sent, "the pause lasts GRACE_S after the stream closes"
    await until(lambda: session.sent)
    assert session.sent[0] == {"t": "frames_next"}, session.sent

    # Сервер без картинок потоком: ничего не шлётся, запрос повторяется после OLD_SERVER_S
    sync.on_want({"t": "frames_want", "items": [{"id": 5, "started_at": STARTED}]})
    await asyncio.sleep(0.05)
    assert not session.mux.opened and session.sent == [{"t": "frames_next"}], session.sent
    await until(lambda: len(session.sent) == 2)

    # Сервер просит пять записей: картинка, нет записи, номер занят новой записью, кадр удалён, журнал не ответил
    sync.on_want({"t": "frames_want", "stream": LIMIT, "items": [{"id": i, "started_at": STARTED} for i in (5, 6, 7, 8, 9)]})
    await until(lambda: session.mux.opened)
    stream = session.mux.opened[0]
    meta = stream.meta
    assert meta["kind"] == "frame" and meta["id"] == 5 and meta["started_at"] == STARTED and meta["drawn"] is False, meta
    assert meta["box"] == [0.5, 0.27778, 0.20833, 0.46296] and meta["confidence"] == 0.87, meta
    # Исходный кадр — те же байты, за ним миниатюра; поток закрыт без причины
    assert meta["size"] == len(raw) and stream.data[:len(raw)] == raw and stream.reason == "", (meta["size"], len(raw))
    thumb = Image.open(io.BytesIO(stream.data[len(raw):]))
    assert meta["thumb"] == len(stream.data) - len(raw) and thumb.size == (247, 180)
    # Пока идёт свой поток картинки, пауза не начинается
    session.mux.streams[2] = stream
    assert not await sync.busy()
    del session.mux.streams[2]
    sync.on_ack({"t": "frame_ack", "id": 5, "started_at": STARTED, "ok": True})
    for det_id in (6, 7, 8):
        await until(lambda: session.sent[-1].get("id") == det_id)
        assert session.sent[-1] == {"t": "frame", "id": det_id, "started_at": STARTED, "gone": True}, session.sent[-1]
        sync.on_ack({"t": "frame_ack", "id": det_id, "started_at": STARTED, "ok": True})
    # Журнал машины не ответил по записи 9 — она не отвечается «нет», очередь спрашивается снова позже
    await until(lambda: session.sent[-1] == {"t": "frames_next"})
    assert not any(m.get("id") == 9 for m in session.sent)

    # 720p с рамкой: картинка уменьшена, рамка нарисована на машине
    options.update(size="720", boxes=True)
    sync.on_want({"t": "frames_want", "stream": LIMIT, "items": [{"id": 10, "started_at": STARTED}]})
    await until(lambda: len(session.mux.opened) == 2)
    stream = session.mux.opened[1]
    image = Image.open(io.BytesIO(stream.data[:stream.meta["size"]]))
    assert image.size == (987, 720) and stream.meta["drawn"] is True, (image.size, stream.meta)
    sync.on_ack({"t": "frame_ack", "id": 10, "started_at": STARTED, "ok": True})

    # Картинка больше предела сервера — «кадра нет», поток не открывается
    options.update(size="original", boxes=False)
    asks = sum(m == {"t": "frames_next"} for m in session.sent)
    await until(lambda: sum(m == {"t": "frames_next"} for m in session.sent) > asks)
    sync.on_want({"t": "frames_want", "stream": len(huge) - 1, "items": [{"id": 11, "started_at": STARTED}]})
    await until(lambda: session.sent[-1].get("id") == 11)
    assert session.sent[-1] == {"t": "frame", "id": 11, "started_at": STARTED, "gone": True} and len(session.mux.opened) == 2
    sync.on_ack({"t": "frame_ack", "id": 11, "started_at": STARTED, "ok": True})

    # Служба обновлений занята — пауза; освободилась — снова спрашивает после GRACE_S
    await until(lambda: session.sent[-1] == {"t": "frames_next"})
    session.sources.update = {"busy": True}
    sync.on_want({"t": "frames_want", "stream": LIMIT, "items": []})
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
    check_options()
    check_draw()
    await check_sync()
    print("frames-check: OK")


if __name__ == "__main__":
    asyncio.run(main())
