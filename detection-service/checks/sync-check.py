# Журнал парка (C3): номер изменения выдаётся при закрытии, закрытии открытых прошлого запуска и оценке оператора;
# закрытые до обновления нумеруются при открытии; выборка досылки идёт по номеру, с границей since и продолжением next.
# Запуск: cd detection-service && python checks/sync-check.py
import sqlite3
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.journal import Journal, now_ms, sync_page  # noqa: E402


def packet(ts: int, camera: str = "front"):
    gps = SimpleNamespace(valid=True, lat=57.5, lon=34.1)
    return SimpleNamespace(device_id="board-1", camera_id=camera, config_id="rail", ts=ts, gps=gps)


def track(zone: int = 0):
    return SimpleNamespace(class_id=1, class_name="Человек", superclass="people", zone_id=zone, zone_name="Опасная близость" if zone else "",
                           zone_priority=1 if zone else 0)


def page(journal: Journal, after: int, since: int = 0, limit: int = 100) -> dict:
    conn = sqlite3.connect(journal.db_path)
    conn.row_factory = sqlite3.Row
    try:
        return sync_page(conn, after, since, limit)
    finally:
        conn.close()


def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="sync-check-"))
    journal = Journal(root)
    journal.open()
    t0 = now_ms() - 3_600_000
    ids = [journal.add_detection(packet(t0 + i * 1000), track(zone=2 if i == 0 else 0), False) for i in range(4)]
    journal.commit()
    assert page(journal, 0) == {"items": [], "next": 0, "max": 0}, "open detections are not sent"
    # Закрываются не по порядку номеров: номер изменения — порядок закрытия
    journal.close_detection(ids[2], t0 + 5000, "timeout")
    journal.close_detection(ids[0], t0 + 6000, "timeout")
    journal.commit()
    first = page(journal, 0)
    assert [i["id"] for i in first["items"]] == [ids[2], ids[0]] and first["next"] == first["max"] == 2, first
    assert first["items"][1]["zone"] == {"id": 2, "name": "Опасная близость", "priority": 1} and first["items"][1]["gps"] == {"lat": 57.5, "lon": 34.1}
    # Повторное закрытие номер не меняет; оценка оператора — новый номер
    journal.close_detection(ids[2], t0 + 9000, "timeout")
    journal.set_verdict(ids[2], "true", "проверено", now_ms())
    second = page(journal, 2)
    assert [(i["id"], i["seq"], i["verdict"]) for i in second["items"]] == [(ids[2], 3, "true")], second
    # Открытые прошлого запуска закрываются с разными номерами после выданных
    journal.close_all_open("restart")
    third = page(journal, 3)
    assert sorted(i["id"] for i in third["items"]) == [ids[1], ids[3]] and len({i["seq"] for i in third["items"]}) == 2
    assert min(i["seq"] for i in third["items"]) > 3 and third["next"] == third["max"]
    # Пачка ограничена: продолжение — с последнего номера пачки; граница since отсекает раньше начавшиеся
    limited = page(journal, 0, limit=2)
    assert len(limited["items"]) == 2 and limited["next"] == limited["items"][-1]["seq"]
    late = page(journal, 0, since=t0 + 2000)
    assert sorted(i["id"] for i in late["items"]) == [ids[2], ids[3]] and late["next"] == late["max"], late
    # Картинки журнала парка (C6): у записи с главным кадром — признак кадра
    assert all(i["frame"] is False for i in late["items"])
    journal.conn.execute("UPDATE detections SET image_id = 1 WHERE id = ?", [ids[3]])
    journal.commit()
    assert {i["id"]: i["frame"] for i in page(journal, 0, since=t0 + 2000)["items"]} == {ids[2]: False, ids[3]: True}
    journal.close()

    # Закрытые до появления номера изменения нумеруются при открытии, после выданных, по порядку id
    old = Path(tempfile.mkdtemp(prefix="sync-check-old-"))
    legacy = Journal(old)
    legacy.open()
    a = legacy.add_detection(packet(t0), track(), False)
    b = legacy.add_detection(packet(t0 + 1000), track(), False)
    legacy.conn.execute("UPDATE detections SET ended_at = started_at + 1, sync_seq = NULL")
    legacy.commit()
    legacy.close()
    legacy = Journal(old)
    legacy.open()
    numbered = page(legacy, 0)
    assert [i["id"] for i in numbered["items"]] == [a, b] and numbered["items"][0]["seq"] < numbered["items"][1]["seq"], numbered
    legacy.close()
    print("sync-check: OK")


if __name__ == "__main__":
    main()
