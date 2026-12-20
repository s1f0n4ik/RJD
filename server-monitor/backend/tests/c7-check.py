# C7, выгрузка журнала парка, без сети: отбор по фильтрам окна (несколько машин и классов, камера, зона, оценка, координаты,
# уверенность только у картинок с рамкой портала), предпросмотр, таблица CSV для Excel, архив потоком с разметкой на кадрах,
# пропавшая картинка не роняет выгрузку

import asyncio
import base64
import csv
import io
import sys
import tempfile
import zipfile
from pathlib import Path

from PIL import Image

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

from monitor import export  # noqa: E402
from monitor.db import Database, now_ms  # noqa: E402
from monitor.fleet import Conn, Fleet  # noqa: E402
from monitor.frames import Frames  # noqa: E402

ADMIN = {"id": 1, "login": "admin"}
DAY = 86_400_000
UTC = export.zone_of(0)


class FakeMux:
    def __init__(self):
        self.sent: list[dict] = []

    def send_ctl(self, message: dict, key=None) -> None:
        self.sent.append(message)


class FakeStream:
    def __init__(self, meta: dict, data: bytes):
        self.meta, self.reason, self.chunks = meta, "", [data]

    async def read(self, n: int = -1) -> bytes:
        return self.chunks.pop(0) if self.chunks else b""

    def close(self, reason: str = "") -> None:
        self.reason = reason


def jpeg(color=(90, 110, 90), size=(832, 310)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, format="JPEG", quality=95)
    return out.getvalue()


def machine(fleet: Fleet, fp: str, serial: str) -> tuple[Conn, int]:
    item = Conn(fp=fp, ip="10.0.0.1", mux=FakeMux(), close=lambda: None, connected_at=now_ms())
    fleet.connected(item, "a2V5")
    fleet.identity(item, {"machine": {"series": "РСМ-2000", "serial": serial, "imei": ""}})
    request = next(r for r in fleet.requests() if r["key_fp"] == fp)
    return item, fleet.accept(request["id"], ADMIN, fp, "", "", "rsm-" + serial, 7)["id"]


def det(det_id: int, started: int, **extra) -> dict:
    return {"id": det_id, "started_at": started, "ended_at": started + 4500, "class": "Человек", "superclass": "people",
            "color": "#ff8800", "camera": "Передняя", "zone": {"id": 2, "name": "Опасная близость", "priority": 1, "color": "#ff0000"},
            "lat": 57.5, "lon": 34.1, "verdict": "unverified", "verdict_note": "", "verdict_at": None, "frame": True, **extra}


def streamed(fleet: Fleet, item: Conn, det_id: int, started: int, data: bytes, **meta) -> None:
    # Картинка потоком с рамкой для портала, как у агента C6
    full = {"id": det_id, "started_at": started, "size": len(data), "thumb": 0, **meta}
    assert fleet.admit_frame(item, full) == ""
    asyncio.run(fleet.receive_frame(item, FakeStream(full, data)))
    assert [m for m in item.mux.sent if m.get("t") == "frame_ack"][-1]["ok"] is True


def ids(rows: list[dict]) -> list[tuple[int, int]]:
    return [(r["machine_id"], r["id"]) for r in rows]


def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="c7-check-"))
    db = Database(root / "monitor.db")
    db.migrate()
    fleet = Fleet(db, [], journal_days=30, frames=Frames(db, root, (root / "disk",)))
    live_a, a = machine(fleet, "SHA256:a", "0153")
    live_b, b = machine(fleet, "SHA256:b", "0217")
    t0 = now_ms() - 2 * DAY

    # Машина A: человек с рамкой портала 82 %, вагон с рамкой 40 %, запись без кадра и без координат с формулой в комментарии.
    # Машина B: грузовик, рамку нарисовала машина (уверенность неизвестна), ложное
    fleet.detections(live_a, {"seq": 3, "items": [
        det(1, t0), det(2, t0 + 60_000, **{"class": "Вагон", "camera": "Задняя", "verdict": "true"}),
        det(3, t0 + 120_000, frame=False, lat=None, lon=None, verdict_note="=HYPERLINK(1)", zone=None)]})
    fleet.detections(live_b, {"seq": 1, "items": [det(1, t0 + 30_000, **{"class": "Грузовик", "verdict": "false"})]})
    plain = jpeg()
    streamed(fleet, live_a, 1, t0, plain, box=[0.4, 0.3, 0.1, 0.5], confidence=0.82)
    streamed(fleet, live_a, 2, t0 + 60_000, plain, box=[0.0, 0.0, 0.5, 0.5], confidence=0.4)
    fleet.frame(live_b, {"t": "frame", "id": 1, "started_at": t0 + 30_000, "jpeg": base64.b64encode(plain).decode()})

    # Отбор: всё, новые сверху; несколько машин и классов; камера, зона, оценка, координаты, время
    every = export.select(db, export.Filter())
    assert ids(every) == [(a, 3), (a, 2), (b, 1), (a, 1)], ids(every)
    assert ids(export.select(db, export.Filter(machines=[b]))) == [(b, 1)]
    assert ids(export.select(db, export.Filter(classes=["Вагон", "Грузовик"]))) == [(a, 2), (b, 1)]
    assert ids(export.select(db, export.Filter(camera="Задняя"))) == [(a, 2)]
    assert ids(export.select(db, export.Filter(zone="Опасная близость", verdict="unverified"))) == [(a, 1)]
    assert ids(export.select(db, export.Filter(verdict="false"))) == [(b, 1)]
    assert ids(export.select(db, export.Filter(gps=True))) == [(a, 2), (b, 1), (a, 1)]
    assert ids(export.select(db, export.Filter(start=t0 + 30_000, end=t0 + 120_000))) == [(a, 2), (b, 1)]
    assert ids(export.select(db, export.Filter(), frames_only=True)) == [(a, 2), (b, 1), (a, 1)]
    # Уверенность: полный диапазон — все записи; суженный — только картинки с известной уверенностью
    assert ids(export.select(db, export.Filter(cmin=50, cmax=100))) == [(a, 1)]
    assert ids(export.select(db, export.Filter(cmin=0, cmax=40))) == [(a, 2)]

    # Предпросмотр: счётчики и объём картинок, кадры только с картинкой, путь картинки не уходит в браузер
    view = export.preview(db, export.Filter())
    assert (view["rows"], view["frames"], view["bytes"]) == (4, 3, 3 * len(plain)), view
    assert [i["id"] for i in view["items"]] == [2, 1, 1] and all("frame_path" not in i for i in view["items"] + view["sample"])
    assert view["first"] == t0 and view["last"] == t0 + 120_000 and view["cameras"] == ["Задняя", "Передняя"]
    assert export.preview(db, export.Filter(classes=["Нет такого"])) == {**view, "rows": 0, "frames": 0, "bytes": 0, "first": None,
                                                                          "last": None, "items": [], "sample": []}

    # Имя файла: период выгрузки; имя картинки: время, машина без «№», номер записи
    assert export.file_name(every, "both", UTC).startswith("обнаружения_") and export.file_name(every, "csv", UTC).endswith(".csv")
    assert export.file_name([], "jpg", UTC) == "обнаружения.zip"
    name = export.frame_name(every[-1], UTC)
    assert name.startswith("кадры/") and name.endswith("_РСМ-2000-0153_1.jpg") and "№" not in name, name

    # Таблица: UTF-8 с меткой, «;», десятичная запятая, формула из комментария обезврежена, без архива — есть ли кадр
    data = export.table(every, UTC)
    assert data.startswith("\ufeff".encode())
    rows = list(csv.reader(io.StringIO(data.decode("utf-8-sig")), delimiter=";"))
    assert rows[0] == list(export.COLUMNS) and len(rows) == 5
    head = {c: i for i, c in enumerate(rows[0])}
    no_frame, wagon, truck, person = rows[1:]
    assert no_frame[head["Комментарий проверки"]] == "'=HYPERLINK(1)" and no_frame[head["Широта"]] == "" and no_frame[head["Кадр"]] == ""
    assert wagon[head["Проверка"]] == "подтверждено" and wagon[head["Уверенность, %"]] == "40" and wagon[head["Кадр"]] == "есть"
    assert truck[head["Проверка"]] == "ложное" and truck[head["Уверенность, %"]] == ""
    assert person[head["Длительность, с"]] == "4,5" and person[head["Широта"]] == "57,50000" and person[head["Зона"]] == "Опасная близость"

    # Архив «кадры и таблица»: картинки и таблица со ссылками на них; рамка портала и подписи нанесены
    blob = b"".join(export.archive(every, "both", set(export.MARKS), UTC))
    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        names = zf.namelist()
        assert names[-1] == export.TABLE and len(names) == 4 and zf.testzip() is None, names
        table_rows = list(csv.reader(io.StringIO(zf.read(export.TABLE).decode("utf-8-sig")), delimiter=";"))
        assert [r[head["Кадр"]] for r in table_rows[1:]] == ["", names[0], names[1], names[2]]
        person_jpg = Image.open(io.BytesIO(zf.read(names[2]))).convert("RGB")
        # Рамка цвета класса у левого края рамки, подпись даты внизу слева — тёмная плашка
        assert person_jpg.getpixel((round(0.4 * 832), 200))[0] > 200, person_jpg.getpixel((round(0.4 * 832), 200))
        assert sum(person_jpg.getpixel((15, 287))) < 150
        # Без разметки картинка уходит как есть
    with zipfile.ZipFile(io.BytesIO(b"".join(export.archive(every, "jpg", set(), UTC)))) as zf:
        assert export.TABLE not in zf.namelist() and all(zf.read(n) == plain for n in zf.namelist())
    # Рамку машины портал не рисует: у картинки без рамки портала остаются только подписи
    truck_row = next(r for r in every if r["machine_id"] == b)
    assert export.marked(truck_row, plain, {"box"}, UTC) == plain and export.marked(truck_row, plain, {"time"}, UTC) != plain

    # Пропавшая с диска картинка: в архиве её нет, в таблице у записи пусто
    Path(every[1]["frame_path"]).unlink()
    with zipfile.ZipFile(io.BytesIO(b"".join(export.archive(every, "both", set(), UTC)))) as zf:
        assert len(zf.namelist()) == 3
        assert list(csv.reader(io.StringIO(zf.read(export.TABLE).decode("utf-8-sig")), delimiter=";"))[2][head["Кадр"]] == ""
    # Испорченная картинка уходит как есть
    assert export.marked(every[-1], b"not a jpeg", set(export.MARKS), UTC) == b"not a jpeg"
    print("c7-check: OK")


if __name__ == "__main__":
    main()
