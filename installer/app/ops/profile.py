from __future__ import annotations

from app.jobs import Fail, Job
from app.master import Master, MasterError
from app.ops.assemble import create_empty, load_profile
from app.ssh import Board, BoardError

STEPS = ["Подключение к мастеру", "Загрузка профиля"]


def run(job: Job, ctx, request: dict) -> dict:
    job.step(0)
    board = Board(request["master"], ctx.password())
    try:
        try:
            board.connect()
            master = Master(board)
            devices = {d.get("ip"): d["id"] for d in master.devices() if d.get("id")}
        except (BoardError, MasterError) as e:
            raise Fail("Мастер не отвечает", str(e)) from None
        if request.get("source") == "empty":
            job.step(1)
            return create_empty(job, master, request.get("name") or "", request.get("core") or "")
        path = ctx.usb.profile_path(request["source"], request["file"])
        mapping = {}
        for key, ip in (request.get("places") or {}).items():
            if ip not in devices:
                raise Fail(f"Плата {ip} не в реестре мастера")
            mapping[key] = devices[ip]
        job.step(1)
        return load_profile(job, master, path, mapping)
    finally:
        board.close()
