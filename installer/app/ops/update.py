from __future__ import annotations

import logging
import time
import urllib.parse

from app import releases
from app.jobs import Fail, Job
from app.master import MINION_PORT, UPDATE_MASTER_PORT, Master, MasterError
from app.ops import package
from app.ssh import Board, BoardError

logger = logging.getLogger(__name__)

STEPS = ["Подключение к мастеру", "Выбор файла", "Передача файла мастеру", "Проверки перед запуском", "Установка на платы"]
FULL_STEPS = ["Подключение к плате", "Передача выпуска", "Служба обновления", "Установка ролей"]
FINAL = {"done", "failed", "cancelled", "rolled_back", "rollback_failed"}
ROLLOUT_TIMEOUT = 40 * 60


def choose(ctx, versions: list) -> releases.ReleaseFile | None:
    return releases.pick(ctx.usb.releases(), versions)


def run(job: Job, ctx, request: dict) -> dict:
    job.step(0)
    board = Board(request["master"], ctx.password())
    try:
        try:
            board.connect()
        except BoardError as e:
            raise Fail(f"Мастер {board.ip} не подключается по SSH", str(e)) from None
        master = Master(board)
        state = _state(master)
        if state.get("busy"):
            raise Fail("На мастере уже идёт обновление")
        boards = [b for b in state.get("boards") or [] if b.get("online") and b.get("updater")]
        versions = [b.get("version") for b in boards]

        job.step(1)
        release = choose(ctx, versions)
        if release is None:
            raise Fail("На флешке нет подходящего файла: нужен полный файл последней версии")
        current = (state.get("system") or {}).get("version")
        if current and releases.release_key(release.tag) <= releases.release_key(current):
            raise Fail(f"Изделие уже на {releases.release_label(current, (state.get('system') or {}).get('number'))}")
        job.detail(1, f"{release.label} · {'полный' if release.full else 'разница от ' + releases.release_label(release.base)}")

        job.step(2)
        uploaded = state.get("file") or {}
        if uploaded.get("tag") == release.tag and uploaded.get("size") == release.size:
            job.detail(2, "файл уже на мастере")
        else:
            if uploaded:
                master.update_call("DELETE", "/file")
            with open(release.path, "rb") as source:
                status, data = board.http_stream(
                    UPDATE_MASTER_PORT, "PUT", "/file", source, release.size,
                    {"X-File-Name": urllib.parse.quote(release.path.name)},
                    progress=lambda done: job.set_progress(done / release.size, f"Передача {release.path.name}"))
            if status != 200:
                error = data.get("error") if isinstance(data, dict) else data
                raise Fail("Мастер не принял файл обновления", f"PUT /file -> {status}: {error}")

        job.step(3)
        state = _state(master)
        errors = [c for c in state.get("checks") or [] if c.get("level") == "err"]
        if errors:
            raise Fail("Проверки не пройдены: " + "; ".join(c.get("title", "") for c in errors),
                       "; ".join(f"{c.get('title')}: {c.get('detail')}" for c in errors))

        job.step(4)
        job.cancellable = False
        try:
            master.update_call("POST", "/start", {"confirm": True, "sha256": (state.get("file") or {}).get("sha256")})
        except MasterError as e:
            raise Fail("Мастер не запустил обновление", str(e)) from None
        rollout = _follow(job, master)
        phase = rollout.get("phase")
        if phase != "done":
            last = state_error(master)
            raise Fail({"rolled_back": "Обновление не прошло, изделие возвращено на прежнюю версию",
                        "rollback_failed": "Обновление не прошло, и откат не удался на части плат",
                        "cancelled": "Обновление отменено"}.get(phase, "Обновление не прошло"), last)
        ctx.scanner.refresh()
        return {"version": release.label, "boards": [{"name": r.get("name"), "ip": r.get("ip")} for r in rollout.get("boards") or []]}
    finally:
        board.close()


def _state(master: Master) -> dict:
    try:
        return master.update_state()
    except (MasterError, BoardError) as e:
        raise Fail("Служба обновления мастера не отвечает", str(e)) from None


def state_error(master: Master) -> str:
    try:
        error = master.update_state().get("last_error") or {}
    except (MasterError, BoardError):
        return ""
    board = (error.get("board") or {}).get("name")
    return f"{board + ': ' if board else ''}{error.get('text') or ''}"


def _follow(job: Job, master: Master) -> dict:
    # Ход раскатки: связь с мастером может пропадать, пока он перезапускает свои службы
    deadline = time.time() + ROLLOUT_TIMEOUT
    rollout: dict = {}
    while time.time() < deadline:
        try:
            rollout = master.update_state().get("rollout") or {}
        except (MasterError, BoardError):
            time.sleep(5)
            try:
                master.board.close()
                master.board.connect()
            except BoardError:
                pass
            continue
        rows = rollout.get("boards") or []
        job.result = {"boards": [{"name": r.get("name"), "ip": r.get("ip"), "steps": r.get("steps"), "error": r.get("error"),
                                  "skipped": r.get("skipped")} for r in rows]}
        job.set_progress(None, {"delivery": "Доставка на платы", "install": "Установка", "master": "Мастер перезапускает службы",
                                "rollback": "Откат"}.get(rollout.get("phase"), rollout.get("phase") or ""))
        if rollout.get("phase") in FINAL:
            return rollout
        time.sleep(3)
    raise Fail("Обновление не закончилось за 40 минут")


def run_full(job: Job, ctx, request: dict) -> dict:
    # Плата старше 1.0.0: полный выпуск ставится прямо по SSH на её роли
    job.step(0)
    board = Board(request["ip"], ctx.password())
    try:
        try:
            board.connect()
        except BoardError as e:
            raise Fail(f"Плата {board.ip} не подключается по SSH", str(e)) from None
        code, status = board.http(MINION_PORT, "GET", "/status", timeout=10)
        roles = (status or {}).get("roles") or [] if code == 200 else []
        if not roles:
            raise Fail("На плате нет ролей: соберите из неё изделие")
        full = next((f for f in ctx.usb.releases() if f.full), None)
        newest = releases.latest(ctx.usb.releases())
        if full is None or (newest and full.tag != newest.tag):
            raise Fail(f"На флешке нет полного файла {newest.label if newest else 'последней версии'}")
        job.step(1)
        target = package.send(job, board, full, roles, f"Плата {board.ip}")
        job.step(2)
        package.install_updater(board, target)
        job.step(3)
        job.cancellable = False
        for role in ("master", "minion"):
            if role in roles:
                package.install_role(job, board, target, role)
        package.cleanup(board, target)
        ctx.scanner.refresh()
        return {"version": full.label}
    finally:
        board.close()
