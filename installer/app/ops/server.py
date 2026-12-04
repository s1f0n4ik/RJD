from __future__ import annotations

import logging
import shlex
import time
from pathlib import Path

from app.fleet import FleetError, release_name, split_address
from app.jobs import Fail, Job
from app.master import Master, MasterError
from app.releases import release_key
from app.ssh import Board, BoardError
from app.usb import PROFILES_STD, RELEASES

logger = logging.getLogger(__name__)

LINK_STEPS = ["Подключение к мастеру", "Сертификат сервера", "Настройки удалённого доступа", "Связь с сервером"]
MAP_STEPS = ["Подключение к мастеру", "Копирование карты", "Перезапуск журнала"]
SYNC_STEPS = ["Каталог сервера", "Выпуски", "Профили"]
TILES_DIR = "/storage/journal/tiles"
MAP_DIR = "/storage/journal/map"
UPLOAD_DIR = "/storage/.rjd-upload"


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
        host, port = split_address(ctx.fleet.address)
        address = host if port == 443 else f"{host}:{port}"
        rows = [r for r in current.get("servers") or [] if r.get("source") != "manual" or r.get("address") != address]
        rows.insert(0, {"address": address, "source": "manual", "enabled": True})
        body = {"enabled": True, "servers": [{k: r[k] for k in ("address", "source", "enabled")} for r in rows],
                "install_allowed": bool(request.get("install_allowed", True)), "relay_port": current.get("relay_port") or 3479,
                "ice": current.get("ice") or [], "ssh_enabled": bool((current.get("ssh") or {}).get("enabled")), "ca_pem": ca}
        try:
            master.save_remote(body)
        except MasterError as e:
            raise Fail("Мастер не принял настройки сервера", str(e)) from None
        job.step(3)
        state = {}
        for _ in range(20):
            try:
                state = master.api("POST", "/api/remote/check") or {}
            except MasterError:
                state = {}
            if state.get("state") not in (None, "off", "connecting", "agent_down") or state.get("error"):
                break
            time.sleep(3)
        job.write(f"agent state: {state.get('state')} {state.get('error') or ''}")
        return {"state": state.get("state"), "address": address}
    finally:
        board.close()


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
            with open(tiles, "rb") as source:
                board.put_stream(source, size, f"{UPLOAD_DIR}/russia.mbtiles",
                                 lambda done: job.set_progress(done / size, f"{done / 2**30:.1f} из {size / 2**30:.1f} ГБ"))
            board.run(f"mv {UPLOAD_DIR}/russia.mbtiles {TILES_DIR}/russia.mbtiles", sudo=True)
        if maps["map"]:
            root = Path(maps["map"])
            for path in sorted(p for p in root.rglob("*") if p.is_file()):
                job.check()
                relative = path.relative_to(root).as_posix()
                remote = f"{UPLOAD_DIR}/map/{relative}"
                board.run(f"mkdir -p {shlex.quote(str(Path(remote).parent.as_posix()))}")
                with open(path, "rb") as source:
                    board.put_stream(source, path.stat().st_size, remote)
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
