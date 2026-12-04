# Картинки журнала парка: агент присылает серверу главный кадр обнаружения в разрешении из настроек раздела «Удалённый
# доступ» (исходное или вписанное в формат), с рамкой или без, и рамку в долях кадра — без рамки на картинке её рисует
# портал. Какие записи нужны, решает сервер (frames_next → frames_want, новые первыми): агент шлёт по одной потоком
# туннеля frame и ждёт frame_ack. Сервер, не принимающий картинки потоком (в frames_want нет stream), картинок не получает.
# Пока идёт удалённый доступ (вход в машину, SSH, видео через ретранслятор), доставка файлов с сервера или установка
# обновления, и ещё 2 минуты после — пауза. Отправка выключена в разделе — ничего не просится
import asyncio
import json
import logging
import time
import urllib.error
import urllib.request
from typing import Optional

from app import report

logger = logging.getLogger(__name__)

GRACE_S = 120
CHECK_S = 5
UPDATER_EVERY_S = 10
# Сервер не просит ничего — следующий запрос через столько; сервер без картинок потоком — через столько
IDLE_S = 30
OLD_SERVER_S = 600
ANSWER_S = 60
HTTP_S = 10
STREAM_KIND = "frame"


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
        self._old_server_told = False

    def options(self) -> dict:
        return report.frame_options(report.install_allowed(self.session.link.data))

    def on_want(self, message: dict) -> None:
        if self.want and not self.want.done():
            self.want.set_result(message)

    def on_ack(self, message: dict) -> None:
        waiter = self.acks.get((_int(message.get("id")), _int(message.get("started_at"))))
        if waiter and not waiter.done():
            waiter.set_result(message.get("ok") is True)

    async def busy(self) -> bool:
        # Открытый поток туннеля, кроме своих картинок, — вход в машину, SSH, ретранслятор видео или файл доставки.
        # Служба обновлений занята, принимает файл или не отвечает (её перезапускает установка) — тоже пауза
        now = time.monotonic()
        if now - self._updater_at >= UPDATER_EVERY_S:
            state = await self.session.sources.get(f"{report.UPDATER}/state")
            self._updater_busy = not isinstance(state, dict) or state.get("busy") is True or bool(state.get("uploading"))
            self._updater_at = time.monotonic()
        mux = self.session.mux
        streams = mux.streams.values() if mux else ()
        if any(getattr(s, "meta", {}).get("kind") != STREAM_KIND for s in streams) or self._updater_busy:
            self.busy_until = time.monotonic() + GRACE_S
        return time.monotonic() < self.busy_until

    async def run(self) -> None:
        # Только серверу с журналом парка (C3) и принятой машине
        await self.session.journal.started.wait()
        while True:
            options = self.options()
            if not options["enabled"] or await self.busy():
                await asyncio.sleep(CHECK_S)
                continue
            want = await self._ask()
            if want is None:
                await asyncio.sleep(OLD_SERVER_S)
                continue
            limit = _int(want.get("stream"))
            if not limit or limit <= 0:
                if not self._old_server_told:
                    logger.info("Server does not take journal pictures by stream, pictures are not sent")
                    self._old_server_told = True
                await asyncio.sleep(OLD_SERVER_S)
                continue
            items = [i for i in want.get("items") or () if isinstance(i, dict)] if isinstance(want.get("items"), list) else []
            if not items:
                await asyncio.sleep(IDLE_S)
                continue
            for item in items:
                options = self.options()
                if not options["enabled"] or await self.busy():
                    break
                try:
                    prepared = await self.prepare(item, options, limit)
                except Exception:
                    # Сбой одной картинки не завершает сеанс с сервером
                    logger.exception("Journal picture is not prepared")
                    prepared = None
                if prepared is None:
                    # Журнал машины не ответил: повтор позже, с начала очереди сервера
                    await asyncio.sleep(IDLE_S)
                    break
                if not await self._send(*prepared):
                    await asyncio.sleep(IDLE_S)
                    break

    async def _ask(self) -> Optional[dict]:
        self.want = asyncio.get_running_loop().create_future()
        if not self.session._send({"t": "frames_next"}, "frames_next"):
            return None
        try:
            return await asyncio.wait_for(self.want, ANSWER_S)
        except asyncio.TimeoutError:
            logger.info("Server did not answer frames_next: it does not take journal pictures")
            return None

    async def _send(self, head: dict, jpeg: Optional[bytes]) -> bool:
        # «Кадра нет» — управляющим сообщением, картинка — потоком; ответ сервера — frame_ack
        key = (head["id"], head["started_at"])
        waiter = self.acks[key] = asyncio.get_running_loop().create_future()
        try:
            if jpeg is None:
                if not self.session._send({"t": "frame", **head, "gone": True}):
                    return False
            else:
                mux = self.session.mux
                if mux is None or mux.closed:
                    return False
                # Байты потока: картинка (size), за ней миниатюра (thumb)
                stream = mux.open({"kind": STREAM_KIND, **head, "size": len(jpeg) - head.get("thumb", 0)})
                stream.write(jpeg)
                await stream.drain()
                stream.close("")
            return await asyncio.wait_for(waiter, ANSWER_S)
        except (ConnectionResetError, ValueError) as error:
            logger.warning(f"Picture of detection {key[0]} is not sent: {error}")
            return False
        except asyncio.TimeoutError:
            logger.warning(f"Server did not confirm the picture of detection {key[0]}")
            return False
        finally:
            self.acks.pop(key, None)

    async def prepare(self, item: dict, options: dict, limit: int) -> Optional[tuple[dict, Optional[bytes]]]:
        # (заголовок, картинка) или (заголовок, None) — «кадра больше нет» (запись или кадр удалены, номер занят записью
        # нового журнала, картинка больше предела сервера); None — журнал машины не ответил
        det_id, started = _int(item.get("id")), _int(item.get("started_at"))
        if det_id is None or started is None:
            return None
        head = {"id": det_id, "started_at": started}
        status, body = await asyncio.to_thread(fetch, f"{report.DETECTION}/api/journal/detections/{det_id}")
        if status == 404:
            return head, None
        try:
            detail = json.loads(body) if status == 200 else None
        except ValueError:
            detail = None
        if not isinstance(detail, dict):
            return None
        if detail.get("started_at") != started or not detail.get("frame_url"):
            return head, None
        status, raw = await asyncio.to_thread(fetch, f"{report.DETECTION}/api/journal/frame/{det_id}.jpg")
        if status == 404:
            return head, None
        if status != 200:
            return None
        # Pillow — только для подготовки: проверки сервера грузят агента в образе без него
        from app import draw
        preview = report._dict(detail.get("preview"))
        box = draw.normalized(preview.get("box"), preview.get("frame_w"), preview.get("frame_h"))
        confidence = preview.get("confidence")
        confidence = round(confidence, 4) if isinstance(confidence, (int, float)) and not isinstance(confidence, bool) and 0 <= confidence <= 1 else None
        text, color = "", None
        if options["boxes"] and box:
            palette = await self.session.journal.palette([detail])
            classes, _ = palette.get((detail.get("device_id"), detail.get("config_id")), ({}, {}))
            class_id = _int(detail.get("class_id"))
            text = draw.label(str(detail.get("class_name") or detail.get("superclass") or "")[:80], confidence)
            color = classes.get(str(class_id)) if class_id is not None else None
        try:
            jpeg, drawn = await asyncio.to_thread(draw.render, raw, report.FRAME_SIZES[options["size"]],
                                                  box if options["boxes"] else None, text, color)
        except (OSError, ValueError, SyntaxError) as error:
            logger.warning(f"Picture of detection {det_id} is not prepared: {error}")
            return head, None
        if len(jpeg) > limit:
            logger.warning(f"Picture of detection {det_id} is {len(jpeg)} bytes, over the server limit {limit}")
            return head, None
        try:
            thumb = await asyncio.to_thread(draw.thumbnail, jpeg)
        except (OSError, ValueError, SyntaxError) as error:
            logger.warning(f"Thumbnail of detection {det_id} is not made: {error}")
            thumb = b""
        return {**head, "box": box, "confidence": confidence, "drawn": drawn, "thumb": len(thumb)}, jpeg + thumb
