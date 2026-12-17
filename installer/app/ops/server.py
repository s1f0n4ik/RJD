from __future__ import annotations

import logging
import shlex
import threading
import time
from collections import deque
from pathlib import Path

from app.fleet import FleetError, board_address, release_name, split_address
from app.jobs import Fail, Job
from app.master import Master, MasterError
from app.releases import release_key
from app.ssh import Board, BoardError
from app.usb import PROFILES_STD, RELEASES

logger = logging.getLogger(__name__)

LINK_TIMEOUT = 20
LINK_STEPS = ["Подключение к мастеру", "Сертификат сервера", "Настройки удалённого доступа", "Связь с сервером"]
MAP_STEPS = ["Подключение к мастеру", "Копирование карты", "Перезапуск журнала"]
SYNC_STEPS = ["Каталог сервера", "Выпуски", "Профили"]
TILES_DIR = "/storage/journal/tiles"
MAP_DIR = "/storage/journal/map"
UPLOAD_DIR = "/storage/.rjd-upload"


def _host(address: str) -> str:
    try:
        return split_address(address)[0]
    except FleetError:
        return ""


def _duration(seconds: float) -> str:
    seconds = int(seconds)
    if seconds < 60:
        return f"{max(seconds, 1)} с"
    minutes, seconds = divmod(seconds, 60)
    return f"{minutes} мин {seconds:02d} с" if minutes < 60 else f"{minutes // 60} ч {minutes % 60:02d} мин"


class Rate:
    # Передача большого файла: сделано, скорость по последним WINDOW секундам и сколько ещё ждать
    WINDOW = 10

    def __init__(self, total: int):
        self.total = total
        self.points: deque[tuple[float, int]] = deque()

    def note(self, done: int) -> str:
        now = time.monotonic()
        self.points.append((now, done))
        while len(self.points) > 2 and now - self.points[0][0] > self.WINDOW:
            self.points.popleft()
        text = f"{done / 2**30:.1f} из {self.total / 2**30:.1f} ГБ".replace(".", ",")
        start, sent = self.points[0]
        if now - start < 2 or done <= sent:
            return f"{text} · оцениваю скорость"
        speed = (done - sent) / (now - start)
        return f"{text} · {speed / 2**20:.0f} МБ/с · осталось ~{_duration((self.total - done) / speed)}"


def link(job: Job, ctx, request: dict) -> dict:
    if not ctx.fleet.signed_in:
        raise Fail("Сначала войдите на сервер парка")
    job.step(0)
    board = Board(request["master"], ctx.password())
    try:
        try:
            board.connect()
            master = Master(board)
            current = master.remote_settings()
        except (BoardError, MasterError) as e:
            raise Fail("Мастер не отвечает", str(e)) from None
        job.step(1)
        try:
            ca = ctx.fleet.ca_pem().decode("ascii")
        except FleetError as e:
            raise Fail(e.text, e.detail) from None
        job.step(2)
        address = board_address(ctx.fleet.address)
        host = address.rsplit(":", 1)[0]
        # Прежние ручные записи этого сервера (другой порт, тот же адрес) заменяются одной верной
        rows = [r for r in current.get("servers") or [] if r.get("source") != "manual" or _host(r.get("address") or "") != host]
        rows.insert(0, {"address": address, "source": "manual", "enabled": True})
        body = {"enabled": True, "servers": [{k: r[k] for k in ("address", "source", "enabled")} for r in rows],
                "install_allowed": bool(request.get("install_allowed", True)), "relay_port": current.get("relay_port") or 3479,
                "ice": current.get("ice") or [], "ssh_enabled": bool((current.get("ssh") or {}).get("enabled")), "ca_pem": ca}
        job.check()
    except BaseException:
        board.close()
        raise

    deadline = time.monotonic() + LINK_TIMEOUT
    stop = threading.Event()
    saved = False
    failure = ""
    status = {}

    def poll() -> None:
        nonlocal status, saved, failure
        try:
            master.save_remote(body)
            if stop.is_set() or time.monotonic() >= deadline:
                return
            saved = True
            # PUT уже запускает проверку агента. GET не перезапускает подключение.
            while not stop.is_set() and (left := deadline - time.monotonic()) > 0:
                try:
                    response = master.remote_status(timeout=min(4, left))
                except (BoardError, MasterError, OSError):
                    response = {}
                if time.monotonic() >= deadline or stop.is_set():
                    return
                status = response if isinstance(response, dict) else {}
                if Master.connected(status, address) or status.get("state") in ("wait", "cert", "disabled", "rejected"):
                    return
                stop.wait(min(1, max(0, deadline - time.monotonic())))
        except Exception as e:
            failure = str(e)
            logger.warning("Remote access setup: %s", failure)
        finally:
            stop.set()
            board.close()

    # Таймаут отдельного чтения SSH не ограничивает весь HTTP-запрос и закрытие канала.
    threading.Thread(target=poll, name="remote-status", daemon=True).start()
    remaining = None
    try:
        while (left := deadline - time.monotonic()) > 0:
            job.check()
            if saved and remaining != int(left) + 1:
                if remaining is None:
                    job.step(3)
                remaining = int(left) + 1
                job.detail(3, f"осталось до {remaining} с")
            if stop.wait(min(left, 0.25)):
                break
        job.check()
    finally:
        stop.set()
    if not saved:
        raise Fail("Мастер не подтвердил применение настроек удалённого доступа", failure or "Таймаут сохранения")
    job.write(f"agent state: {status.get('state')} {status.get('error') or ''}")
    connected = Master.connected(status, address)
    warning = ""
    if connected:
        job.step(3, "done", "подключено")
    else:
        reason = {"wait": "ожидается подтверждение на сервере", "cert": "сертификат не прошёл проверку",
                  "disabled": "доступ отключён на сервере", "rejected": "сервер отклонил подключение"}
        warning = "Удалённый доступ настроен, " + reason.get(status.get("state"), "связь с сервером не подтверждена")
        job.step(3, "warn", warning)
    return {"state": status.get("state"), "address": address, "connected": connected, "warning": warning}


UPLOAD_ATTEMPTS = 6


def _remote_size(board: Board, path: str) -> int:
    out = board.run(f"stat -c %s {shlex.quote(path)} 2>/dev/null || echo 0", check=False).strip()
    return int(out) if out.isdigit() else 0


def _upload(job: Job, board: Board, path: Path, size: int, remote: str) -> None:
    # Большой файл по SSH: обрыв (сеть, «Corrupted MAC») — переподключение и докачка с того, что уже на плате.
    # Недокачанный файл прошлой попытки тоже докачивается
    rate = Rate(size)
    offset = _remote_size(board, remote)
    if offset > size:
        offset = 0
    if offset:
        job.write(f"resuming {remote} from {offset} of {size} bytes")
    for attempt in range(1, UPLOAD_ATTEMPTS + 1):
        try:
            with open(path, "rb") as source:
                board.put_stream(source, size, remote, lambda done: job.set_progress(done / size, rate.note(done)), offset=offset)
            return
        except BoardError as e:
            job.write(f"upload attempt {attempt} broke: {e}")
            if attempt == UPLOAD_ATTEMPTS:
                raise Fail(f"Связь с мастером рвётся при копировании: {UPLOAD_ATTEMPTS} обрывов подряд. "
                           "Проверьте кабель и сеть стенда и нажмите «Скопировать» — копирование продолжится с того же места", str(e)) from None
        job.set_progress(offset / size, f"Связь оборвалась, переподключаюсь (попытка {attempt + 1} из {UPLOAD_ATTEMPTS})")
        board.close()
        for _ in range(10):
            job.check()
            time.sleep(3)
            try:
                board.connect()
                break
            except BoardError:
                continue
        else:
            raise Fail("Мастер не отвечает по SSH после обрыва копирования. Нажмите «Скопировать», когда он вернётся — копирование продолжится")
        offset = _remote_size(board, remote)
        job.write(f"reconnected, resuming from {offset} bytes")


def copy_maps(job: Job, ctx, request: dict) -> dict:
    maps = ctx.usb.maps()
    if not maps["tiles"]:
        raise Fail("На флешке нет карты: Карты/tiles/russia.mbtiles")
    job.step(0)
    board = Board(request["master"], ctx.password())
    try:
        try:
            board.connect()
        except BoardError as e:
            raise Fail("Мастер не подключается по SSH", str(e)) from None
        tiles = Path(maps["tiles"])
        size = tiles.stat().st_size
        have = board.run(f"stat -c %s {TILES_DIR}/russia.mbtiles 2>/dev/null || echo 0", sudo=True).strip()
        job.step(1)
        board.run(f"mkdir -p {UPLOAD_DIR} {TILES_DIR} {MAP_DIR} && chown {board.user}: {UPLOAD_DIR}", sudo=True)
        free = int(board.run(f"df -B1 --output=avail {UPLOAD_DIR} | tail -1", sudo=True).strip() or 0)
        if have != str(size) and free < size * 1.05:
            raise Fail(f"На мастере не хватает места под карту: нужно {size / 2**30:.1f} ГБ")
        if have == str(size):
            job.detail(1, "карта уже на мастере")
        else:
            _upload(job, board, tiles, size, f"{UPLOAD_DIR}/russia.mbtiles")
            board.run(f"mv {UPLOAD_DIR}/russia.mbtiles {TILES_DIR}/russia.mbtiles", sudo=True)
        if maps["map"]:
            root = Path(maps["map"])
            try:
                for path in sorted(p for p in root.rglob("*") if p.is_file()):
                    job.check()
                    relative = path.relative_to(root).as_posix()
                    remote = f"{UPLOAD_DIR}/map/{relative}"
                    board.run(f"mkdir -p {shlex.quote(str(Path(remote).parent.as_posix()))}")
                    with open(path, "rb") as source:
                        board.put_stream(source, path.stat().st_size, remote)
            except BoardError as e:
                raise Fail("Связь с мастером оборвалась при копировании стиля карты. Нажмите «Скопировать» ещё раз: "
                           "сама карта уже на мастере и повторно не передаётся", str(e)) from None
            board.run(f"cp -a {UPLOAD_DIR}/map/. {MAP_DIR}/ && rm -rf {UPLOAD_DIR}/map", sudo=True)
        board.run(f"rm -rf {UPLOAD_DIR}", sudo=True, check=False)
        job.step(2)
        board.run("docker restart detection-service", sudo=True, timeout=180)
        return {"size": size}
    finally:
        board.close()


def sync(job: Job, ctx, request: dict) -> dict:
    # С сервера на флешку: все файлы последнего выпуска и последние ревизии профилей
    job.step(0)
    try:
        listing = ctx.fleet.catalog()
    except FleetError as e:
        raise Fail(e.text, e.detail) from None
    job.step(1)
    live = [r for r in listing.get("releases") or [] if not r.get("recalled")]
    newest = max(live, key=lambda r: release_key(r.get("tag")), default=None)
    got = []
    if newest:
        for item in newest.get("files") or []:
            name = release_name(newest["tag"], item.get("base") or "")
            target = ctx.usb.path(RELEASES) / name
            if target.is_file() and target.stat().st_size == item.get("size"):
                continue
            try:
                ctx.fleet.download("release", item["sha256"], item.get("size") or 0, target,
                                   lambda done, n=name, s=item.get("size") or 1: job.set_progress(done / s, n))
            except FleetError as e:
                raise Fail(e.text, e.detail) from None
            got.append(name)
    job.step(2)
    index = {}
    folder = ctx.usb.path(PROFILES_STD)
    for entry in listing.get("profiles") or []:
        revision = (entry.get("revisions") or [None])[0]
        if not revision:
            continue
        name = f"{entry['key']}-r{revision['revision']}.varan"
        target = folder / name
        if not (target.is_file() and target.stat().st_size == revision.get("size")):
            try:
                ctx.fleet.download("profile", revision["sha256"], revision.get("size") or 0, target,
                                   lambda done, n=name, s=revision.get("size") or 1: job.set_progress(done / s, n))
            except FleetError as e:
                raise Fail(e.text, e.detail) from None
            got.append(name)
        for old in folder.glob(f"{entry['key']}-r*.varan"):
            if old.name != name:
                old.unlink(missing_ok=True)
        index[name] = {"key": entry["key"], "name": entry.get("name"), "series": entry.get("series"),
                       "revision": revision["revision"], "sha256": revision["sha256"]}
    ctx.usb.save_std_index(index)
    return {"downloaded": got, "release": newest.get("version") if newest else None}
