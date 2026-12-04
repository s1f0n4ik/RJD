from __future__ import annotations

import json
import logging
import shlex

from app.jobs import Fail, Job
from app.master import STORAGE_PORT
from app.ssh import Board, BoardError

logger = logging.getLogger(__name__)

WIPE_STEPS = ["Подключение к платам", "Остановка служб", "Удаление данных", "Запуск служб"]
JOURNAL_DB = "/storage/journal/journal.db"
FRAMES = "/storage/journal/frames"
RECORDS = "/storage/internal"
SEGMENTS_DB = "/storage/archive/segments.db"
MC_LOGS = "/var/lib/varan/logs"
GATEWAY_VOLUME = "varan-master_message-gateway-data"
FAR = 4102444800000

_JOURNAL_SCRIPT = r"""
import json, os, sqlite3, sys
db, since, cams = sys.argv[1], int(sys.argv[2]), json.loads(sys.argv[3])
if not os.path.exists(db):
    print(0); sys.exit(0)
conn = sqlite3.connect(db)
where, params = "started_at >= ?", [since]
if cams:
    where += " AND camera_id IN (%s)" % ",".join("?" * len(cams)); params += cams
ids = [r[0] for r in conn.execute("SELECT id FROM detections WHERE " + where, params)]
if ids:
    marks = ",".join("?" * len(ids))
    images = conn.execute("SELECT DISTINCT images.id, images.path FROM events JOIN tracks ON tracks.id = events.track_id "
                          "JOIN images ON images.device_id = events.device_id AND images.session = events.session "
                          "AND images.device_image_id = events.image_ref WHERE tracks.detection_id IN (%s)" % marks, ids).fetchall()
    conn.execute("DELETE FROM events WHERE track_id IN (SELECT id FROM tracks WHERE detection_id IN (%s))" % marks, ids)
    conn.execute("DELETE FROM tracks WHERE detection_id IN (%s)" % marks, ids)
    conn.execute("DELETE FROM detections WHERE id IN (%s)" % marks, ids)
    if images:
        conn.execute("DELETE FROM images WHERE id IN (%s)" % ",".join("?" * len(images)), [r[0] for r in images])
    conn.commit()
    for _, rel in images:
        try:
            os.unlink(os.path.join(sys.argv[4], rel))
        except OSError:
            pass
print(len(ids))
"""


def delete_journal(master: Board, since_ms: int, cameras: list[str]) -> int:
    # Обнаружения камер тестового профиля: журналом владеет detection-service, на время правки он остановлен
    if not cameras:
        return 0
    script = shlex.quote(_JOURNAL_SCRIPT)
    out = master.run(f"docker stop detection-service >/dev/null; "
                     f"python3 -c {script} {JOURNAL_DB} {since_ms} {shlex.quote(json.dumps(cameras))} {FRAMES}; "
                     f"rc=$?; docker start detection-service >/dev/null; exit $rc", sudo=True, timeout=300)
    lines = [l for l in out.split() if l.isdigit()]
    return int(lines[-1]) if lines else 0


def delete_recordings(board: Board, cameras: list[str]) -> int:
    # Записи только камер тестового профиля, целиком: их ключи не встречаются в рабочих профилях
    if not cameras:
        return 0
    code, data = board.http(STORAGE_PORT, "GET", f"/api/archive/range?from_ms=0&to_ms={FAR}", timeout=60)
    tracks = [{"camera": t["camera"], "stream": t["stream"]} for t in (data or {}).get("tracks") or []
              if code == 200 and t.get("camera") in cameras]
    if not tracks:
        return 0
    code, data = board.http(STORAGE_PORT, "POST", "/api/archive/delete", {"tracks": tracks, "from_ms": 0, "to_ms": FAR}, timeout=120)
    if code != 200:
        raise Fail(f"Плата {board.ip}: архив не удалил записи проверки", f"archive/delete -> {code}: {data}")
    return len(tracks)


def measure(boards: dict[str, Board], master_ip: str) -> dict:
    # Объём данных изделия перед очисткой: журнал, архив, логи
    totals = {"journal": 0, "journal_records": 0, "archive": 0, "logs": 0}
    for ip, board in boards.items():
        out = board.run(f"du -sb {RECORDS} 2>/dev/null | cut -f1; du -sb {MC_LOGS} 2>/dev/null | cut -f1", sudo=True, check=False)
        nums = [int(x) for x in out.split() if x.isdigit()]
        totals["archive"] += nums[0] if nums else 0
        totals["logs"] += nums[1] if len(nums) > 1 else 0
        if ip == master_ip:
            out = board.run(f"du -sbc {JOURNAL_DB}* {FRAMES} 2>/dev/null | tail -1 | cut -f1; "
                            f"python3 -c \"import sqlite3;print(sqlite3.connect('file:{JOURNAL_DB}?mode=ro',uri=True).execute('SELECT COUNT(*) FROM detections').fetchone()[0])\" 2>/dev/null || echo 0",
                            sudo=True, check=False)
            nums = [int(x) for x in out.split() if x.isdigit()]
            totals["journal"] = nums[0] if nums else 0
            totals["journal_records"] = nums[1] if len(nums) > 1 else 0
    return totals


def wipe(job: Job, ctx, request: dict) -> dict:
    product = ctx.product(request["master"])
    if not product:
        raise Fail("Изделие не найдено в сети стенда")
    job.step(0)
    boards = {b["ip"]: Board(b["ip"], ctx.password()) for b in product["boards"]}
    roles = {b["ip"]: b["roles"] for b in product["boards"]}
    master_ip = product["master"]
    try:
        for ip, board in boards.items():
            try:
                board.connect()
            except BoardError as e:
                raise Fail(f"Плата {ip} не подключается по SSH", str(e)) from None
        before = measure(boards, master_ip)
        job.step(1)
        job.cancellable = False
        for ip, board in boards.items():
            commands = ["systemctl stop media-center 2>/dev/null || true", "docker stop storage-service >/dev/null 2>&1 || true"]
            if ip == master_ip:
                commands.append("docker stop detection-service message-gateway >/dev/null 2>&1 || true")
            board.run("; ".join(commands), sudo=True, timeout=180)
        job.step(2)
        for ip, board in boards.items():
            commands = [f"find {RECORDS} -mindepth 1 -delete 2>/dev/null || true", f"rm -f {SEGMENTS_DB} {SEGMENTS_DB}-wal {SEGMENTS_DB}-shm",
                        f"find {MC_LOGS} -mindepth 1 -type f -delete 2>/dev/null || true"]
            if ip == master_ip:
                commands += [f"rm -f {JOURNAL_DB} {JOURNAL_DB}-wal {JOURNAL_DB}-shm", f"find {FRAMES} -mindepth 1 -delete 2>/dev/null || true",
                             f"v=$(docker volume inspect -f '{{{{.Mountpoint}}}}' {GATEWAY_VOLUME} 2>/dev/null) && "
                             f"[ -n \"$v\" ] && find \"$v\" -maxdepth 1 -name '*queue*.bin' -delete || true"]
            board.run("; ".join(commands), sudo=True, timeout=1800)
            job.write(f"{ip}: data removed")
        job.step(3)
        for ip, board in boards.items():
            commands = ["docker start storage-service >/dev/null 2>&1 || true"]
            if ip == master_ip:
                commands.append("docker start detection-service message-gateway >/dev/null 2>&1 || true")
            if "minion" in roles[ip]:
                commands.append("systemctl start media-center || true")
            board.run("; ".join(commands), sudo=True, timeout=180)
        return {"freed": before["journal"] + before["archive"] + before["logs"], "records": before["journal_records"]}
    finally:
        for board in boards.values():
            board.close()
