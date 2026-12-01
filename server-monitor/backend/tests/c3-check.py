# C3, журнал парка (ADR 0010), без сети: курсор агенту после подключения и заведения карточки, глубина досылки,
# приём пачки с подтверждением, поздняя оценка поверх прежней записи, испорченные записи и чужое соединение,
# новый ключ — журнал заново, фильтры и страницы, чистка по сроку хранения, миграция существующих карточек

import json
import sys
import tempfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

from monitor.db import Database, now_ms  # noqa: E402
from monitor.fleet import Conn, Fleet  # noqa: E402

ADMIN = {"id": 1, "login": "admin"}
DAY = 86_400_000


class FakeMux:
    def __init__(self):
        self.sent: list[dict] = []

    def send_ctl(self, message: dict, key=None) -> None:
        self.sent.append(message)


def conn(fp: str) -> Conn:
    return Conn(fp=fp, ip="10.0.0.1", mux=FakeMux(), close=lambda: None, connected_at=now_ms())


def sent(item: Conn, kind: str) -> list[dict]:
    return [m for m in item.mux.sent if m.get("t") == kind]


def det(det_id: int, started: int, **extra) -> dict:
    return {"id": det_id, "seq": det_id, "started_at": started, "ended_at": started + 4000, "class": "Человек", "superclass": "people",
            "color": "#ff8800", "camera": "Передняя", "zone": {"id": 2, "name": "Опасная близость", "priority": 1, "color": "#ff0000"},
            "lat": 57.5, "lon": 34.1, "verdict": "unverified", "verdict_note": "", "verdict_at": None, **extra}


def machine(fleet: Fleet, fp: str, serial: str, host: str, days: int) -> tuple[Conn, int]:
    item = conn(fp)
    fleet.connected(item, "a2V5")
    fleet.identity(item, {"machine": {"series": "РСМ-2000", "serial": serial, "imei": ""}})
    request = next(r for r in fleet.requests() if r["key_fp"] == fp)
    return item, fleet.accept(request["id"], ADMIN, fp, "", "", host, days)["id"]


def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="c3-check-"))
    db = Database(root / "monitor.db")
    db.migrate()
    fleet = Fleet(db, [], journal_days=30)

    # Заведение карточки с глубиной 7 дней: агент сразу получает курсор с начала и границу
    before = now_ms()
    live, a = machine(fleet, "SHA256:a", "0153", "rsm-0153", 7)
    start = sent(live, "journal")
    assert start and start[-1]["after"] == 0 and before - 7 * DAY - 1000 <= start[-1]["since"] <= now_ms() - 7 * DAY + 1000, start
    _, b = machine(fleet, "SHA256:b", "0154", "rsm-0154", 0)
    assert db.one("SELECT journal_since FROM machines WHERE id=?", (b,))["journal_since"] >= before

    # Пачка: записи с цветом и зоной, курсор и подтверждение; испорченные пропускаются
    t0 = now_ms() - 3 * DAY
    batch = [det(1, t0), det(2, t0 + 60_000, zone=None, lat=None, lon=None, color="red;"), {"id": "x"}, "junk",
             det(3, t0 + 120_000, lat=500, lon=1)]
    fleet.detections(live, {"t": "detections", "items": batch, "seq": 3})
    assert sent(live, "detections_ack")[-1] == {"t": "detections_ack", "seq": 3}
    assert db.one("SELECT journal_seq FROM machines WHERE id=?", (a,))["journal_seq"] == 3
    page = fleet.journal()
    assert [i["id"] for i in page["items"]] == [3, 2, 1] and page["total"] == 3, page["items"]
    first = page["items"][2]
    assert first["color"] == "#ff8800" and first["zone"] == {"id": 2, "name": "Опасная близость", "priority": 1, "color": "#ff0000"}
    assert first["machine"] == "РСМ-2000 №0153" and first["lat"] == 57.5
    assert page["items"][1]["color"] == "" and page["items"][1]["zone"] is None and page["items"][0]["lat"] is None
    # Поздняя оценка оператора — та же запись поверх прежней
    fleet.detections(live, {"items": [det(1, t0, verdict="true", verdict_note="проверено", verdict_at=now_ms())], "seq": 4})
    row = fleet.journal(machine_id=a, cls="Человек", zone="Опасная близость")
    assert row["total"] == 2 and [i for i in row["items"] if i["id"] == 1][0]["verdict"] == "true", row
    # Сдвиг курсора без записей и сообщение без номера
    fleet.detections(live, {"items": [], "seq": 9})
    fleet.detections(live, {"items": [det(5, t0)], "seq": "x"})
    assert db.one("SELECT journal_seq FROM machines WHERE id=?", (a,))["journal_seq"] == 9 and fleet.journal()["total"] == 3
    # Чужое (вытесненное) соединение журнал не пишет
    stale = conn("SHA256:a")
    fleet.detections(stale, {"items": [det(6, t0)], "seq": 10})
    assert fleet.journal()["total"] == 3
    # После переподключения курсор продолжается с подтверждённого
    fleet.disconnected(live)
    live = conn("SHA256:a")
    fleet.connected(live, "a2V5")
    fleet.journal_start(live)
    assert sent(live, "journal")[-1]["after"] == 9

    # Фильтры и страницы: новые сверху, следующая страница после последней показанной
    fleet.detections(live, {"items": [det(10 + i, t0 + DAY + i * 1000) for i in range(5)], "seq": 20})
    first_page = fleet.journal(limit=3)
    last = first_page["items"][-1]
    rest = fleet.journal(limit=10, before=(last["started_at"], last["machine_id"], last["id"]))
    ids = [i["id"] for i in first_page["items"] + rest["items"]]
    assert ids == [14, 13, 12, 11, 10, 3, 2, 1] and len(set(ids)) == 8, ids
    assert fleet.journal(start=t0 + DAY)["total"] == 5 and fleet.journal(end=t0 + DAY)["total"] == 3
    assert fleet.journal(machine_id=b)["total"] == 0
    assert "Человек" in fleet.journal()["classes"] and "Опасная близость" in fleet.journal()["zones"]

    # Новый ключ у карточки: журнал новой машины с начала и с момента привязки
    fresh = conn("SHA256:c")
    fleet.connected(fresh, "a2V5")
    fleet.identity(fresh, {"machine": {"series": "РСМ-2000", "serial": "0153", "imei": ""}})
    request = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:c")
    bind_at = now_ms()
    fleet.bind(request["id"], ADMIN, "SHA256:c", a)
    start = sent(fresh, "journal")[-1]
    assert start["after"] == 0 and start["since"] >= bind_at - 1000, start
    # Прежние записи карточки остаются; номера новой машины не затирают их (другое начало)
    fleet.detections(fresh, {"items": [det(1, now_ms())], "seq": 1})
    assert fleet.journal(machine_id=a)["total"] == 9

    # Чистка по сроку хранения (30 дней) — не чаще раза в час
    with db.tx() as tx:
        tx.execute("UPDATE fleet_detections SET started_at = started_at - 40 * ? WHERE det_id IN (10, 11)", (DAY,))
    fleet.clean_journal()
    assert fleet.journal(machine_id=a)["total"] == 7
    with db.tx() as tx:
        tx.execute("UPDATE fleet_detections SET started_at = started_at - 40 * ? WHERE det_id = 12", (DAY,))
    fleet.clean_journal()
    assert fleet.journal(machine_id=a)["total"] == 7, "cleaning runs at most once an hour"

    # Удаление карточки удаляет её журнал
    fleet.delete(b, ADMIN)
    fleet.delete(a, ADMIN)
    assert db.one("SELECT COUNT(*) AS n FROM fleet_detections")["n"] == 0
    print("c3-check: OK")


if __name__ == "__main__":
    main()
