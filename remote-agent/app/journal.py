# Журнал парка (C3, ADR 0010): закрытые обнаружения машины уходят серверу пачками. Курсор (номер изменения журнала)
# хранит сервер: он присылает его сообщением journal после подключения и подтверждает каждую пачку. Цвет класса и зоны —
# из конфигурации нейросети платы на момент отправки, имя камеры — из списка камер мастера
import asyncio
import logging
import urllib.parse
from typing import Optional

from app import report

logger = logging.getLogger(__name__)

BATCH = 100
# Новых закрытых нет — следующий опрос журнала через столько; ответа сервера на пачку ждём столько
IDLE_S = 10
ACK_S = 30
TEXT = {"class_name": 80, "superclass": 64, "camera": 80, "zone_name": 80, "verdict": 20, "verdict_note": 500}
COLOR_DEFAULT = "#68a5ff"


def _text(value, limit: int) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def _int(value) -> Optional[int]:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def parse_start(message: dict) -> Optional[tuple[int, int]]:
    # journal: с какого номера продолжать и с какого начала обнаружения брать (глубина досылки при заведении карточки)
    after, since = _int(message.get("after")), _int(message.get("since"))
    if after is None or since is None or after < 0 or since < 0:
        return None
    return after, since


def colors(config) -> tuple[dict, dict]:
    # Цвета классов по номеру и зон по номеру; у класса без своего цвета — цвет суперкласса
    config = report._dict(config)
    config = report._dict(config.get("data")) or config
    supers = report._dict(config.get("superclasses"))
    classes = {}
    for key, item in report._dict(config.get("classes")).items():
        item = report._dict(item)
        color = item.get("color") or report._dict(supers.get(item.get("superclass"))).get("color")
        if isinstance(color, str) and color:
            classes[str(key)] = color[:16]
    zones = {}
    for item in report._list(config.get("zones")):
        item = report._dict(item)
        if _int(item.get("id")) is not None and isinstance(item.get("color"), str):
            zones[item["id"]] = item["color"][:16]
    return classes, zones


def entry(item: dict, cameras: dict, palette: dict) -> Optional[dict]:
    # Запись журнала парка из записи журнала машины; без номера, номера изменения или начала — пропускается
    det_id, seq, started = _int(item.get("id")), _int(item.get("seq")), _int(item.get("started_at"))
    if det_id is None or seq is None or started is None:
        return None
    classes, zones = palette.get((item.get("device_id"), item.get("config_id")), ({}, {}))
    zone = report._dict(item.get("zone"))
    gps = report._dict(item.get("gps"))
    lat, lon = report._coord(gps.get("lat"), 90), report._coord(gps.get("lon"), 180)
    class_id = _int(item.get("class_id"))
    zone_id = _int(zone.get("id"))
    camera_id = _text(item.get("camera_id"), 60)
    return {
        "id": det_id, "seq": seq, "started_at": started, "ended_at": _int(item.get("ended_at")),
        "class": _text(item.get("class_name"), TEXT["class_name"]), "superclass": _text(item.get("superclass"), TEXT["superclass"]),
        "color": classes.get(str(class_id), COLOR_DEFAULT) if class_id is not None else COLOR_DEFAULT,
        "camera": _text(cameras.get(camera_id), TEXT["camera"]) or camera_id,
        "zone": {"id": zone_id, "name": _text(zone.get("name"), TEXT["zone_name"]), "priority": _int(zone.get("priority")),
                 "color": zones.get(zone_id)} if zone_id else None,
        "lat": lat if lat is not None and lon is not None else None, "lon": lon if lat is not None and lon is not None else None,
        "verdict": _text(item.get("verdict"), TEXT["verdict"]), "verdict_note": _text(item.get("verdict_note"), TEXT["verdict_note"]),
        "verdict_at": _int(item.get("verdict_at")),
        "frame": item.get("frame") is True,
    }


class JournalSync:
    def __init__(self, session):
        self.session = session
        self.start: Optional[tuple[int, int]] = None
        self.started = asyncio.Event()
        self.acked: Optional[int] = None
        self.ack = asyncio.Event()

    def on_start(self, message: dict) -> None:
        parsed = parse_start(message)
        if parsed is None:
            logger.warning("Server sent a malformed journal cursor, skipped")
            return
        self.start = parsed
        self.started.set()

    def on_ack(self, message: dict) -> None:
        seq = _int(message.get("seq"))
        if seq is not None:
            self.acked = seq
            self.ack.set()

    async def palette(self, items: list) -> dict:
        # Цвета классов и зон конфигураций, на которых сделаны записи; нужны и картинкам (C6)
        found = {}
        for device, config in {(i.get("device_id"), i.get("config_id")) for i in items}:
            if not isinstance(device, str) or not isinstance(config, str) or not device or not config:
                continue
            url = (f"{report.FASTAPI}/d/{urllib.parse.quote(device, safe='')}/mc/neural/configurations"
                   f"?id={urllib.parse.quote(config, safe='')}")
            found[(device, config)] = colors(await self.session.sources.get(url))
        return found

    def _cameras(self) -> dict:
        items = report._dict(report._dict(report._dict(self.session.link.known.get("cameras")).get("data")).get("cameras"))
        return {key: report._dict(value).get("display_name") for key, value in items.items()}

    async def run(self) -> None:
        # Без курсора от сервера (сервер прежней версии) журнал не шлётся
        await self.started.wait()
        after, since = self.start
        while True:
            answer = await self.session.sources.get(f"{report.DETECTION}/api/journal/sync?after={after}&since={since}&limit={BATCH}")
            answer = report._dict(answer)
            top, nxt = _int(answer.get("max")), _int(answer.get("next"))
            if top is None or nxt is None:
                await asyncio.sleep(IDLE_S)
                continue
            if top < after:
                # Журнал машины начат заново: его номера снова с начала
                logger.warning(f"Machine journal restarted (max {top} < {after}), sending it again from the start")
                after = 0
                continue
            raw = [i for i in report._list(answer.get("items")) if isinstance(i, dict)]
            items = []
            if raw:
                palette, cameras = await self.palette(raw), self._cameras()
                items = [e for e in (entry(i, cameras, palette) for i in raw) if e]
            if not items and nxt == after:
                await asyncio.sleep(IDLE_S)
                continue
            # Пачка (или только сдвиг курсора) уходит, пока сервер её не подтвердит
            self.ack.clear()
            if not self.session._send({"t": "detections", "items": items, "seq": nxt}):
                await asyncio.sleep(IDLE_S)
                continue
            try:
                await asyncio.wait_for(self.ack.wait(), ACK_S)
            except asyncio.TimeoutError:
                logger.warning("Server did not confirm the detections batch, sending it again")
                continue
            if self.acked == nxt:
                after = nxt
