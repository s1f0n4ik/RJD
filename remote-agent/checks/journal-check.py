# Журнал парка (C3) на агенте: без курсора сервера ничего не шлётся; пачка с цветами классов и зон и именами камер;
# повтор пачки без подтверждения; сдвиг курсора без записей; журнал машины начат заново — с нуля; испорченные записи
# и курсор пропускаются. Запуск: cd remote-agent && python checks/journal-check.py
import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import journal, report  # noqa: E402

CONFIG = {"data": {"classes": {"1": {"name": "Человек", "superclass": "people"}, "2": {"name": "Шпала", "color": "#00ff00"}},
                   "superclasses": {"people": {"name": "Люди", "color": "#ff8800"}},
                   "zones": [{"id": 2, "color": "#ff0000"}, {"id": "x", "color": "#000"}]}}


def item(det_id: int, seq: int, **extra) -> dict:
    return {"id": det_id, "seq": seq, "device_id": "board-1", "camera_id": "front", "config_id": "rail", "class_id": 1,
            "class_name": "Человек", "superclass": "people", "zone": {"id": 2, "name": "Опасная близость", "priority": 1},
            "started_at": 1_765_000_000_000 + det_id, "ended_at": 1_765_000_004_000 + det_id, "gps": {"lat": 57.5, "lon": 34.1},
            "verdict": "unverified", "verdict_note": None, "verdict_at": None, **extra}


class Sources:
    def __init__(self, pages):
        self.pages = pages
        self.urls = []

    async def get(self, url, admin=False):
        self.urls.append(url)
        if "/neural/configurations" in url:
            return CONFIG
        return self.pages.pop(0) if self.pages else {"items": [], "next": 9, "max": 9}


class Session:
    def __init__(self, pages):
        self.sources = Sources(pages)
        self.link = SimpleNamespace(known={"cameras": {"data": {"cameras": {"front": {"display_name": "Передняя"}}}}})
        self.sent = []

    def _send(self, message):
        self.sent.append(message)
        return True


async def until(check, timeout=3.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not check():
        assert asyncio.get_running_loop().time() < deadline, "timeout"
        await asyncio.sleep(0.01)


async def main() -> None:
    journal.IDLE_S = 0.02
    journal.ACK_S = 0.2
    # Разбор цветов и записи
    classes, zones = journal.colors(CONFIG)
    assert classes == {"1": "#ff8800", "2": "#00ff00"} and zones == {2: "#ff0000"}, (classes, zones)
    palette = {("board-1", "rail"): (classes, zones)}
    entry = journal.entry(item(1, 1), {"front": "Передняя"}, palette)
    assert entry["color"] == "#ff8800" and entry["camera"] == "Передняя" and entry["zone"]["color"] == "#ff0000" and entry["lat"] == 57.5
    assert journal.entry({"id": 1}, {}, {}) is None and journal.entry(item(2, 2, gps={"lat": 500, "lon": 1}), {}, {})["lat"] is None
    assert journal.parse_start({"after": -1, "since": 0}) is None and journal.parse_start({"after": 3, "since": True}) is None

    pages = [{"items": [item(1, 1), item(2, 2), "junk", {"id": "x"}], "next": 2, "max": 2},
             {"items": [item(1, 1), item(2, 2)], "next": 2, "max": 2},
             {"items": [], "next": 5, "max": 5},
             {"items": [], "next": 5, "max": 1},
             {"items": [item(1, 1)], "next": 1, "max": 1}]
    session = Session(pages)
    sync = journal.JournalSync(session)
    task = asyncio.create_task(sync.run())
    await asyncio.sleep(0.05)
    assert not session.sent and not session.sources.urls, "no cursor from the server — nothing is read or sent"
    sync.on_start({"after": 0, "since": 1_700_000_000_000})
    await until(lambda: session.sent)
    batch = session.sent[0]
    assert batch["seq"] == 2 and [d["id"] for d in batch["items"]] == [1, 2] and batch["items"][0]["color"] == "#ff8800", batch
    assert "since=1700000000000" in session.sources.urls[0] and "after=0" in session.sources.urls[0]
    # Без подтверждения — та же пачка ещё раз
    await until(lambda: len(session.sent) == 2)
    assert session.sent[1]["seq"] == 2
    sync.on_ack({"seq": 2})
    # Сдвиг курсора без записей тоже подтверждается
    await until(lambda: len(session.sent) == 3)
    assert session.sent[2] == {"t": "detections", "items": [], "seq": 5}, session.sent[2]
    sync.on_ack({"seq": 5})
    # Журнал машины начат заново (наибольший номер меньше курсора) — с нуля
    await until(lambda: len(session.sent) == 4)
    assert session.sent[3]["seq"] == 1 and [d["id"] for d in session.sent[3]["items"]] == [1]
    assert any("after=0" in url for url in session.sources.urls[-3:]), session.sources.urls
    task.cancel()
    print("journal-check: OK")


if __name__ == "__main__":
    asyncio.run(main())
