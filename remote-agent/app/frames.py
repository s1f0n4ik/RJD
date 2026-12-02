# Картинки журнала парка (C6): агент присылает серверу главный кадр обнаружения с рамкой, до 640 px. Какие записи нужны,
# решает сервер (frames_next → frames_want, новые первыми): агент шлёт по одной и ждёт ответа. Пока идёт удалённый доступ
# (вход в машину, SSH, видео через ретранслятор), доставка файлов с сервера или установка обновления, и ещё 2 минуты
# после — пауза
import asyncio
import base64
import json
import logging
import time
import urllib.error
import urllib.request
from typing import Optional

from app import report

logger = logging.getLogger(__name__)

# Предел картинки — как у сервера (monitor/frames.py)
FRAME_MAX = 512 * 1024
GRACE_S = 120
CHECK_S = 5
UPDATER_EVERY_S = 10
# Сервер не просит ничего — следующий запрос через столько; не ответил на запрос (сервер без картинок) — через столько
IDLE_S = 30
OLD_SERVER_S = 600
ANSWER_S = 30
HTTP_S = 10


def _int(value) -> Optional[int]:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def fetch(url: str) -> tuple[int, bytes]:
    # Код ответа и тело; 0 — служба не ответила
    try:
        with urllib.request.urlopen(url, timeout=HTTP_S) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, b""
    except (urllib.error.URLError, OSError, TimeoutError):
        return 0, b""


class FrameSync:
    def __init__(self, session):
        self.session = session
        self.want: Optional[asyncio.Future] = None
        self.acks: dict[tuple[int, int], asyncio.Future] = {}
        # До какого момента (monotonic) пауза: каждый признак занятости продлевает её на GRACE_S
        self.busy_until = 0.0
        self._updater_at = 0.0
        self._updater_busy = False

    def on_want(self, message: dict) -> None:
        items = message.get("items")
        if self.want and not self.want.done():
            self.want.set_result([i for i in items if isinstance(i, dict)] if isinstance(items, list) else [])

    def on_ack(self, message: dict) -> None:
        waiter = self.acks.get((_int(message.get("id")), _int(message.get("started_at"))))
        if waiter and not waiter.done():
            waiter.set_result(message.get("ok") is True)

    async def busy(self) -> bool:
        # Открытый поток туннеля — вход в машину, SSH, ретранслятор видео или файл доставки. Служба обновлений занята,
        # принимает файл или не отвечает (её перезапускает установка) — тоже пауза
        now = time.monotonic()
        if now - self._updater_at >= UPDATER_EVERY_S:
            state = await self.session.sources.get(f"{report.UPDATER}/state")
            self._updater_busy = not isinstance(state, dict) or state.get("busy") is True or bool(state.get("uploading"))
            self._updater_at = time.monotonic()
        if (self.session.mux and self.session.mux.streams) or self._updater_busy:
            self.busy_until = time.monotonic() + GRACE_S
        return time.monotonic() < self.busy_until

    async def run(self) -> None:
        # Только серверу с журналом парка (C3) и принятой машине
        await self.session.journal.started.wait()
        while True:
            if await self.busy():
                await asyncio.sleep(CHECK_S)
                continue
            items = await self._ask()
            if items is None:
                await asyncio.sleep(OLD_SERVER_S)
                continue
            if not items:
                await asyncio.sleep(IDLE_S)
                continue
            for item in items:
                if await self.busy():
                    break
                try:
                    message = await self.message(item)
                except Exception:
                    # Сбой одной картинки не завершает сеанс с сервером
                    logger.exception("Journal picture is not prepared")
                    message = None
                if message is None:
                    # Журнал машины не ответил: повтор позже, с начала очереди сервера
                    await asyncio.sleep(IDLE_S)
                    break
                if not await self._send(message):
                    await asyncio.sleep(IDLE_S)
                    break

    async def _ask(self) -> Optional[list]:
        self.want = asyncio.get_running_loop().create_future()
        if not self.session._send({"t": "frames_next"}, "frames_next"):
            return None
        try:
            return await asyncio.wait_for(self.want, ANSWER_S)
        except asyncio.TimeoutError:
            logger.info("Server did not answer frames_next: it does not take journal pictures")
            return None

    async def _send(self, message: dict) -> bool:
        key = (message["id"], message["started_at"])
        waiter = self.acks[key] = asyncio.get_running_loop().create_future()
        try:
            if not self.session._send(message):
                return False
            return await asyncio.wait_for(waiter, ANSWER_S)
        except asyncio.TimeoutError:
            logger.warning(f"Server did not confirm the picture of detection {key[0]}")
            return False
        finally:
            self.acks.pop(key, None)

    async def message(self, item: dict) -> Optional[dict]:
        # Картинка записи или «кадра больше нет» (запись или кадр удалены, номер занят записью нового журнала);
        # None — журнал машины не ответил
        det_id, started = _int(item.get("id")), _int(item.get("started_at"))
        if det_id is None or started is None:
            return None
        head = {"t": "frame", "id": det_id, "started_at": started}
        status, body = await asyncio.to_thread(fetch, f"{report.DETECTION}/api/journal/detections/{det_id}")
        if status == 404:
            return {**head, "gone": True}
        try:
            detail = json.loads(body) if status == 200 else None
        except ValueError:
            detail = None
        if not isinstance(detail, dict):
            return None
        preview = report._dict(detail.get("preview"))
        if detail.get("started_at") != started or not detail.get("frame_url"):
            return {**head, "gone": True}
        status, raw = await asyncio.to_thread(fetch, f"{report.DETECTION}/api/journal/frame/{det_id}.jpg")
        if status == 404:
            return {**head, "gone": True}
        if status != 200:
            return None
        # Pillow — только для отрисовки: проверки сервера грузят агента в образе без него
        from app import draw
        palette = await self.session.journal.palette([detail])
        classes, _ = palette.get((detail.get("device_id"), detail.get("config_id")), ({}, {}))
        class_id = _int(detail.get("class_id"))
        name = detail.get("class_name") or detail.get("superclass") or ""
        try:
            jpeg = await asyncio.to_thread(draw.render, raw, preview.get("box"), preview.get("frame_w"), preview.get("frame_h"),
                                           draw.label(str(name)[:80], preview.get("confidence")),
                                           classes.get(str(class_id)) if class_id is not None else None)
        except (OSError, ValueError, SyntaxError) as error:
            logger.warning(f"Picture of detection {det_id} is not drawn: {error}")
            return {**head, "gone": True}
        if len(jpeg) > FRAME_MAX:
            logger.warning(f"Picture of detection {det_id} is {len(jpeg)} bytes, over the limit")
            return {**head, "gone": True}
        return {**head, "jpeg": base64.b64encode(jpeg).decode("ascii")}
