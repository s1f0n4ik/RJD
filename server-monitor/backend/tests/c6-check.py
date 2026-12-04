# C6, картинки журнала парка, без сети: пометка кадра в пачке, очередь новых первыми, приём картинки и «кадра больше нет»,
# испорченная картинка, поздняя оценка не сбрасывает картинку, папка и предел объёма (вытеснение старых), недоступная папка,
# чистка по сроку и удаление карточки удаляют файлы, миграция ставит прежние записи в ожидание кадра. Картинка потоком в
# разрешении машины: миниатюра рядом, рамка для портала (кроме нарисованной машиной), неполный поток, допуск потока

import asyncio
import base64
import importlib.util
import sys
import tempfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

from monitor import frames as frames_module, tunnel as server_tunnel  # noqa: E402
from monitor.db import MIGRATIONS, Database, now_ms  # noqa: E402
from monitor.fleet import Conn, Fleet  # noqa: E402
from monitor.frames import Frames, FramesError  # noqa: E402

ADMIN = {"id": 1, "login": "admin"}
DAY = 86_400_000
JPEG = b"\xff\xd8\xff\xe0" + b"x" * 1000


class FakeMux:
    def __init__(self):
        self.sent: list[dict] = []

    def send_ctl(self, message: dict, key=None) -> None:
        self.sent.append(message)


def conn(fp: str) -> Conn:
    return Conn(fp=fp, ip="10.0.0.1", mux=FakeMux(), close=lambda: None, connected_at=now_ms())


def last(item: Conn, kind: str) -> dict:
    return [m for m in item.mux.sent if m.get("t") == kind][-1]


def det(det_id: int, started: int, **extra) -> dict:
    return {"id": det_id, "seq": det_id, "started_at": started, "ended_at": started + 4000, "class": "Человек", "color": "#ff8800",
            "camera": "Передняя", "verdict": "unverified", "frame": True, **extra}


def frame(item: Conn, det_id: int, started: int, data: bytes = JPEG, **extra) -> dict:
    Fleet.frame(fleet, item, {"t": "frame", "id": det_id, "started_at": started, "jpeg": base64.b64encode(data).decode(), **extra})
    return last(item, "frame_ack")


class FakeStream:
    # Поток картинки от агента: байты кусками, затем конец; reason — причина обрыва
    def __init__(self, meta: dict, data: bytes, reason: str):
        self.meta, self.reason = meta, reason
        self.chunks = [data[i:i + 65536] for i in range(0, len(data), 65536)]

    async def read(self, n: int = -1) -> bytes:
        return self.chunks.pop(0) if self.chunks else b""

    def close(self, reason: str = "") -> None:
        self.reason = reason


def receive(item: Conn, meta: dict, data: bytes, reason: str = "") -> dict:
    assert Fleet.admit_frame(fleet, item, meta) == "", meta
    asyncio.run(Fleet.receive_frame(fleet, item, FakeStream(meta, data, reason)))
    assert item.frame_streams == 0
    return last(item, "frame_ack")


class Pipe:
    # Половина пары WebSocket в памяти, как в tunnel-compat-check
    def __init__(self):
        self.inbox: asyncio.Queue = asyncio.Queue()
        self.peer: "Pipe" = None

    async def send(self, frame: bytes) -> None:
        await self.peer.inbox.put(frame)

    async def recv(self) -> bytes:
        frame = await self.inbox.get()
        if frame is None:
            raise ConnectionError("closed")
        return frame

    async def close(self) -> None:
        await self.inbox.put(None)


async def through_tunnel(item: Conn, meta: dict, data: bytes) -> dict:
    # Картинка от Mux агента к Mux сервера с допуском и приёмом, как в agents.py; больше окна и очереди туннеля
    spec = importlib.util.spec_from_file_location("agent_tunnel", BACKEND.parent.parent / "remote-agent" / "app" / "tunnel.py")
    agent_tunnel = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(agent_tunnel)
    a, b = Pipe(), Pipe()
    a.peer, b.peer = b, a

    async def noop(_):
        return None
    server = server_tunnel.Mux(a, server_side=True, on_ctl=noop, on_open=lambda s: Fleet.receive_frame(fleet, item, s),
                               admit=lambda s: Fleet.admit_frame(fleet, item, s.meta) if s.meta.get("kind") == "frame" else "unknown target")
    agent = agent_tunnel.Mux(b, server_side=False, on_ctl=noop)
    tasks = [asyncio.create_task(server.run()), asyncio.create_task(agent.run())]
    acks = len([m for m in item.mux.sent if m.get("t") == "frame_ack"])
    stream = agent.open({"kind": "frame", **meta})
    stream.write(data)
    await stream.drain()
    stream.close("")
    for _ in range(500):
        if len([m for m in item.mux.sent if m.get("t") == "frame_ack"]) > acks:
            break
        await asyncio.sleep(0.01)
    for task in tasks:
        task.cancel()
    return last(item, "frame_ack")


def state(det_id: int) -> str:
    return db.one("SELECT frame FROM fleet_detections WHERE det_id=?", (det_id,))["frame"]


def main() -> None:
    global fleet, db
    root = Path(tempfile.mkdtemp(prefix="c6-check-"))
    db = Database(root / "monitor.db")
    db.migrate()
    disk = root / "disk"
    fleet = Fleet(db, [], journal_days=30, frames=Frames(db, root, (disk,)))

    live = conn("SHA256:a")
    fleet.connected(live, "a2V5")
    fleet.identity(live, {"machine": {"series": "РСМ-2000", "serial": "0153", "imei": ""}})
    request = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:a")
    a = fleet.accept(request["id"], ADMIN, "SHA256:a", "", "", "rsm-0153", 7)["id"]

    # Пачка: у двух записей есть кадр, у третьей нет; очередь — только с кадром, новые первыми
    t0 = now_ms() - 3 * DAY
    fleet.detections(live, {"items": [det(1, t0), det(2, t0 + 60_000), det(3, t0 + 120_000, frame=False)], "seq": 3})
    fleet.frames_next(live)
    want = last(live, "frames_want")
    assert [i["id"] for i in want["items"]] == [2, 1] and "reason" not in want, want

    # Картинка принята: файл в папке машины по месяцу, запись помечена, портал видит признак и путь
    assert frame(live, 2, t0 + 60_000) == {"t": "frame_ack", "id": 2, "started_at": t0 + 60_000, "ok": True}
    path = Path(fleet.frame_path(a, 2, t0 + 60_000))
    assert path.read_bytes() == JPEG and path.parent.parent.name == str(a) and path.is_relative_to(root / "frames"), path
    items = {i["id"]: i for i in fleet.journal()["items"]}
    assert items[2]["frame"] is True and items[1]["frame"] is False and items[3]["frame"] is False
    assert fleet.frames.view()["used"] == len(JPEG)
    # Повтор той же картинки — принят без второй записи; испорченная — не принята, запись ждёт дальше
    assert frame(live, 2, t0 + 60_000)["ok"] is True and fleet.frames.used() == len(JPEG)
    assert frame(live, 1, t0, b"not a jpeg")["ok"] is False and state(1) == "wait"
    fleet.frame(live, {"t": "frame", "id": 1, "started_at": t0, "jpeg": "!!!"})
    assert last(live, "frame_ack")["ok"] is False and state(1) == "wait"
    # «Кадра больше нет»: запись больше не просится
    fleet.frame(live, {"t": "frame", "id": 1, "started_at": t0, "gone": True})
    assert last(live, "frame_ack")["ok"] is True and state(1) == "gone"
    fleet.frames_next(live)
    assert last(live, "frames_want")["items"] == []
    # Поздняя оценка оператора не сбрасывает ни картинку, ни «кадра нет»
    fleet.detections(live, {"items": [det(2, t0 + 60_000, verdict="true"), det(1, t0, verdict="false")], "seq": 4})
    assert state(2) == "have" and state(1) == "gone"
    # Чужое соединение картинок не пишет
    stale = conn("SHA256:a")
    fleet.detections(live, {"items": [det(4, t0 + 180_000)], "seq": 5})
    fleet.frame(stale, {"t": "frame", "id": 4, "started_at": t0 + 180_000, "jpeg": base64.b64encode(JPEG).decode()})
    assert state(4) == "wait" and not stale.mux.sent

    # Картинка потоком (разрешение машины): очередь называет предел потока; картинка с миниатюрой и рамкой для портала
    fleet.frames_next(live)
    assert last(live, "frames_want")["stream"] == frames_module.FRAME_MAX
    t5 = t0 + 200_000
    fleet.detections(live, {"items": [det(5, t5), det(6, t5 + 1000), det(7, t5 + 2000)], "seq": 6})
    big, thumb = b"\xff\xd8\xff\xe1" + b"y" * 700_000, b"\xff\xd8\xff\xe0" + b"t" * 300
    meta = {"kind": "frame", "id": 5, "started_at": t5, "size": len(big), "thumb": len(thumb),
            "box": [0.5, 0.25, 0.2, 0.4], "confidence": 0.87, "drawn": False}
    assert receive(live, meta, big + thumb) == {"t": "frame_ack", "id": 5, "started_at": t5, "ok": True}
    stored = Path(fleet.frame_path(a, 5, t5))
    assert stored.read_bytes() == big and frames_module.thumb_path(stored).read_bytes() == thumb
    items = {i["id"]: i for i in fleet.journal()["items"]}
    assert items[5]["box"] == {"box": [0.5, 0.25, 0.2, 0.4], "confidence": 0.87} and items[2]["box"] is None, items[5]
    assert db.one("SELECT frame_bytes FROM fleet_detections WHERE det_id=5")["frame_bytes"] == len(big) + len(thumb)
    # Рамка, нарисованная машиной, или рамка не по контракту — портал её не рисует; без миниатюры — только картинка
    assert receive(live, {**meta, "id": 6, "started_at": t5 + 1000, "size": len(JPEG), "thumb": 0, "drawn": True}, JPEG)["ok"] is True
    assert receive(live, {**meta, "id": 7, "started_at": t5 + 2000, "size": len(JPEG), "thumb": 0, "box": [0.9, 0.1, 0.5, 0.5]}, JPEG)["ok"] is True
    items = {i["id"]: i for i in fleet.journal()["items"]}
    assert items[6]["box"] is None and items[7]["box"] is None and items[6]["frame"] is True
    assert not frames_module.thumb_path(Path(fleet.frame_path(a, 6, t5 + 1000))).exists()
    # Неполный или оборванный поток — не принят, запись ждёт кадр дальше
    fleet.detections(live, {"items": [det(8, t5 + 3000)], "seq": 7})
    meta8 = {**meta, "id": 8, "started_at": t5 + 3000, "size": len(JPEG), "thumb": 0}
    assert receive(live, meta8, JPEG[:-1])["ok"] is False and state(8) == "wait"
    assert receive(live, meta8, JPEG, reason="cancelled")["ok"] is False and state(8) == "wait"
    # Допуск потока: по одному на соединение, размер в пределе, только текущее соединение принятой машины
    assert fleet.admit_frame(live, meta8) == "" and fleet.admit_frame(live, meta8) == "frame already in progress"
    live.frame_streams = 0
    assert fleet.admit_frame(live, {**meta8, "size": frames_module.FRAME_MAX + 1}) == "bad frame"
    assert fleet.admit_frame(live, {**meta8, "thumb": frames_module.THUMB_MAX + 1}) == "bad frame"
    assert fleet.admit_frame(conn("SHA256:a"), meta8) == "not available" and live.frame_streams == 0
    # Настоящий туннель: картинка 3 МБ с миниатюрой — больше окна потока и очереди соединения
    fleet.detections(live, {"items": [det(9, t5 + 4000)], "seq": 8})
    blob = b"\xff\xd8\xff\xe1" + bytes(range(256)) * (3 * 4096)
    meta9 = {"id": 9, "started_at": t5 + 4000, "size": len(blob), "thumb": len(thumb), "box": [0.1, 0.1, 0.3, 0.3], "confidence": None}
    assert asyncio.run(through_tunnel(live, meta9, blob + thumb))["ok"] is True and live.frame_streams == 0
    assert Path(fleet.frame_path(a, 9, t5 + 4000)).read_bytes() == blob and state(9) == "have"
    # Настройка картинок машины в снимке состояния: по контракту или None (агент прежней версии)
    from monitor.fleet import clean_frames
    assert clean_frames({"enabled": False, "size": "720", "boxes": True}) == {"enabled": False, "size": "720", "boxes": True}
    assert clean_frames({"enabled": True, "size": "4k"}) is None and clean_frames(None) is None

    # Папка: только полный путь внутри каталога данных или корней дисков; смена — в журнал действий, новые картинки туда
    for bad in ("relative/dir", "/etc/frames", str(root / "x" / ".." / "y"), str(root) + "\\win"):
        try:
            fleet.frames.configure(ADMIN, bad, 5)
            raise AssertionError(f"accepted {bad}")
        except FramesError:
            pass
    try:
        fleet.frames.configure(ADMIN, str(disk / "rjd-frames"), -1)
        raise AssertionError("negative limit accepted")
    except FramesError:
        pass
    view = fleet.frames.configure(ADMIN, str(disk / "rjd-frames"), 5)
    assert view["dir"] == str(disk / "rjd-frames") and view["limit_gb"] == 5 and view["problem"] is None, view
    assert db.one("SELECT COUNT(*) AS n FROM audit WHERE action='frames_storage'")["n"] == 1
    assert frame(live, 4, t0 + 180_000)["ok"] is True
    assert Path(fleet.frame_path(a, 4, t0 + 180_000)).is_relative_to(disk / "rjd-frames")
    # Прежняя картинка осталась на старом месте
    assert path.exists() and fleet.frame_path(a, 2, t0 + 60_000) == str(path)

    # Предел объёма: сверх него старые картинки удаляются до 90 %, записи остаются с пометкой dropped
    old_gb = frames_module.GB
    frames_module.GB = 2500
    try:
        fleet.detections(live, {"items": [det(10 + i, t0 + DAY + i * 1000) for i in range(3)], "seq": 8})
        for i in range(3):
            assert frame(live, 10 + i, t0 + DAY + i * 1000)["ok"] is True
        # 5 «ГБ» по 2500 байт = 12 500; лежало 5 × 1004 = 5020 — в пределе; ещё картинки до превышения
        fleet.detections(live, {"items": [det(20 + i, t0 + 2 * DAY + i * 1000) for i in range(8)], "seq": 9})
        for i in range(8):
            frame(live, 20 + i, t0 + 2 * DAY + i * 1000)
        assert fleet.frames.used() <= 12_500 * 0.9, fleet.frames.used()
        assert state(2) == "dropped" and not path.exists(), "the oldest picture goes first"
        assert state(27) == "have"
    finally:
        frames_module.GB = old_gb

    # Недоступная папка: сервер ничего не просит и называет причину
    blocker = root / "file"
    blocker.write_bytes(b"")
    with db.tx() as tx:
        tx.execute("UPDATE meta SET value=? WHERE key='frames_dir'", (str(blocker / "sub"),))
    fleet.detections(live, {"items": [det(40, now_ms())], "seq": 10})
    fleet.frames_next(live)
    want = last(live, "frames_want")
    assert want["items"] == [] and want.get("reason"), want
    assert frame(live, 40, db.one("SELECT started_at FROM fleet_detections WHERE det_id=40")["started_at"])["ok"] is False
    with db.tx() as tx:
        tx.execute("UPDATE meta SET value=? WHERE key='frames_dir'", (str(disk / "rjd-frames"),))

    # Чистка по сроку хранения удаляет и файлы
    kept = Path(fleet.frame_path(a, 27, t0 + 2 * DAY + 7000))
    with db.tx() as tx:
        tx.execute("UPDATE fleet_detections SET started_at = started_at - 40 * ? WHERE det_id = 27", (DAY,))
    fleet.clean_journal()
    assert not kept.exists() and db.one("SELECT COUNT(*) AS n FROM fleet_detections WHERE det_id=27")["n"] == 0
    # Удаление карточки удаляет её картинки
    files = [Path(r["frame_path"]) for r in db.query("SELECT frame_path FROM fleet_detections WHERE frame='have'")]
    assert files and all(f.exists() for f in files)
    fleet.delete(a, ADMIN)
    assert not any(f.exists() for f in files) and fleet.frames.used() == 0

    # Миграция: записи журнала, принятые до картинок, ждут кадр
    old = Database(root / "old.db")
    conn_ = old._connect()
    conn_.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    for number, sql in enumerate(MIGRATIONS[:12], 1):
        with old.tx() as tx:
            for statement in sql.split(";"):
                if statement.strip():
                    tx.execute(statement)
            tx.execute("INSERT INTO meta(key, value) VALUES('schema', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(number),))
    # Карточка без ключа и заявки — только как владелец записи журнала
    conn_.execute("PRAGMA foreign_keys=OFF")
    with old.tx() as tx:
        tx.execute("INSERT INTO machines(key_fp, identity_json, host_name, created_by, created_at) VALUES('k', '{}', 'h', 'a', 1)")
        tx.execute("INSERT INTO fleet_detections(machine_id, det_id, started_at, received_at) VALUES(1, 1, 1, 1)")
    old.migrate()
    assert old.one("SELECT frame FROM fleet_detections")["frame"] == "wait"
    print("c6-check: OK")


if __name__ == "__main__":
    main()
