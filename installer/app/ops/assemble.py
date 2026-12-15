from __future__ import annotations

import logging
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable

from app import releases
from app.jobs import Fail, Job
from app.master import MINION_PORT, Master, MasterError
from app.ops import package
from app.ssh import Board, BoardError
from app.usb import describe_profile

logger = logging.getLogger(__name__)

STEPS = ["Подключение к платам", "Выбор выпуска", "Передача выпуска на платы", "Служба обновления и флаги ядра",
         "Роль мастера", "Роли исполнителей", "Реестр плат", "Профиль", "Карточка машины"]


def parallel(items: list, work: Callable) -> list:
    with ThreadPoolExecutor(max_workers=max(1, len(items))) as pool:
        return list(pool.map(work, items))


def status_of(board: Board) -> dict:
    code, data = board.http(MINION_PORT, "GET", "/status", timeout=10)
    if code != 200 or not isinstance(data, dict):
        raise Fail(f"Плата {board.ip}: служба обновления не отвечает")
    return data


def run(job: Job, ctx, request: dict) -> dict:
    ips: list[str] = request["boards"]
    master_ip: str = request["master"]
    master_only = bool(request.get("master_only"))
    profile = request.get("profile") or {}
    card = request.get("card") or {}
    if master_ip not in ips:
        raise Fail("Мастер должен быть среди выбранных плат")

    job.step(0)
    boards = {ip: Board(ip, ctx.password()) for ip in ips}
    try:
        for ip, board in boards.items():
            try:
                board.connect()
            except BoardError as e:
                raise Fail(f"Плата {ip} не подключается по SSH", str(e)) from None
            status = status_of(board)
            if status.get("roles"):
                raise Fail(f"Плата {ip} уже в изделии: на ней есть роли")
            owner = status.get("owner")
            if owner:
                raise Fail(f"Плата {ip} под мастером «{owner.get('name') or owner.get('id')}»")
        roles = {ip: (["master"] if master_only else ["master", "minion"]) if ip == master_ip else ["minion"] for ip in ips}
        empty = profile.get("source") == "empty"
        profile_path = ctx.usb.profile_path(profile["source"], profile["file"]) if profile and not empty else None
        places: dict[str, str] = profile.get("places") or {}
        modules = _modules(profile_path, places)

        job.step(1)
        loaded = {ip: package.loaded_tags(b) for ip, b in boards.items()}
        files = ctx.usb.releases()
        common = set.intersection(*loaded.values()) if loaded else set()
        release = releases.pick(files, [None] * len(ips), loaded=common)
        if release is None:
            newest = releases.latest(files)
            raise Fail("На флешке нет выпуска для новых плат" if newest is None else
                       f"Для новых плат нужен полный файл {newest.label}: на платах нет образов базы {releases.release_label(newest.base)}")
        job.detail(1, f"{release.label} · {'полный' if release.full else 'разница от ' + releases.release_label(release.base)}")

        job.step(2)
        targets = {}
        for ip, board in boards.items():
            targets[ip] = package.send(job, board, release, roles[ip], f"Плата {ip}")

        job.step(3)
        for ip, board in boards.items():
            package.install_updater(board, targets[ip])
            if "minion" in roles[ip]:
                package.write_mc_flags(board, package.mc_args(master_ip, modules.get(ip, []), ip == master_ip))

        job.step(4)
        job.cancellable = False
        package.install_role(job, boards[master_ip], targets[master_ip], "master")

        job.step(5)
        minions = [ip for ip in ips if "minion" in roles[ip]]
        parallel(minions, lambda ip: package.install_role(job, boards[ip], targets[ip], "minion"))

        job.step(6)
        master = Master(boards[master_ip])
        if not master.wait_alive(180):
            raise Fail("Мастер не поднялся после установки")
        device_ids = {}
        for ip in minions:
            try:
                passport = master.probe(ip)
                device_ids[ip] = passport["id"]
                master.add_device(passport["id"], ip, _name(ip, profile_path, places), modules.get(ip) or ["birdview", "neural"])
            except MasterError as e:
                raise Fail(f"Мастер не принял плату {ip}", str(e)) from None
            job.write(f"{ip}: device {device_ids[ip]} added")

        if empty:
            job.step(7)
            create_empty(job, master, profile.get("name") or "", profile.get("core") or "")
        elif profile_path:
            job.step(7)
            load_profile(job, master, profile_path, {key: device_ids[ip] for key, ip in places.items() if ip in device_ids})
        else:
            job.step(7, "skip", "профиль не выбран")

        job.step(8)
        if card:
            try:
                master.save_card(card.get("series", ""), card.get("serial", ""), card.get("imei", ""), int(card.get("tz_offset_min", 180)))
            except MasterError as e:
                raise Fail("Мастер не принял карточку машины", str(e)) from None
        for ip, board in boards.items():
            package.cleanup(board, targets[ip])
        ctx.scanner.refresh()
        return {"master": master_ip, "release": release.label}
    finally:
        for board in boards.values():
            board.close()


EXTEND_STEPS = ["Подключение", "Выбор выпуска", "Передача выпуска", "Роль исполнителя", "Реестр плат"]


def extend(job: Job, ctx, request: dict) -> dict:
    # Новая плата в готовое изделие: та же версия, что у изделия, роль исполнителя, запись в реестр мастера
    product = ctx.product(request["master"])
    if not product:
        raise Fail("Изделие не найдено в сети стенда")
    ip = request["ip"]
    job.step(0)
    board = Board(ip, ctx.password())
    master_board = Board(product["master"], ctx.password())
    try:
        try:
            board.connect()
            master_board.connect()
        except BoardError as e:
            raise Fail("Плата или мастер не подключаются по SSH", str(e)) from None
        status = status_of(board)
        if status.get("roles") or status.get("owner"):
            raise Fail(f"Плата {ip} уже в другом изделии")
        job.step(1)
        version = product["boards"][0]["version"]
        loaded = package.loaded_tags(board)
        same = [f for f in ctx.usb.releases() if f.tag == version]
        release = next((f for f in same if f.full or f.base in loaded), None)
        if release is None:
            raise Fail(f"На флешке нет файла версии изделия {releases.release_label(version, product['boards'][0]['number'])}: "
                       "обновите изделие до последней версии и добавьте плату снова")
        job.step(2)
        target = package.send(job, board, release, ["minion"], f"Плата {ip}")
        package.install_updater(board, target)
        package.write_mc_flags(board, package.mc_args(product["master"], ["birdview", "neural"], False))
        job.step(3)
        job.cancellable = False
        package.install_role(job, board, target, "minion")
        job.step(4)
        master = Master(master_board)
        try:
            passport = master.probe(ip)
            result = master.add_device(passport["id"], ip, f"Плата .{ip.rsplit('.', 1)[-1]}", ["birdview", "neural"])
        except MasterError as e:
            raise Fail(f"Мастер не принял плату {ip}", str(e)) from None
        if result.get("transition_error"):
            job.write(f"transition: {result['transition_error']}")
        package.cleanup(board, target)
        ctx.scanner.refresh()
        return {"ip": ip}
    finally:
        board.close()
        master_board.close()


def _modules(profile_path: Path | None, places: dict[str, str]) -> dict[str, list[str]]:
    # Модули ядра платы — по месту профиля, на которое она поставлена
    if not profile_path:
        return {}
    info = {p["key"]: p for p in describe_profile(profile_path)["places"]}
    return {ip: (info.get(key) or {}).get("modules") or ["birdview", "neural"] for key, ip in places.items()}


def _name(ip: str, profile_path: Path | None, places: dict[str, str]) -> str:
    if profile_path:
        names = {p["key"]: p["name"] for p in describe_profile(profile_path)["places"]}
        for key, target in places.items():
            if target == ip:
                return names.get(key) or key
    return f"Плата .{ip.rsplit('.', 1)[-1]}"


def load_profile(job: Job, master: Master, path: Path, mapping: dict[str, str]) -> dict:
    # Файл профиля → новая версия → выбрана → профиль активен; ждём окончания перехода
    try:
        info = master.inspect(path)
        missing = [p["name"] for p in info.get("places") or [] if p["key"] not in mapping]
        if missing:
            raise Fail(f"Не привязаны места профиля: {', '.join(missing)}")
        result = master.load(path, mapping)
        profile_id = result["profile"]["id"]
        if not result.get("selected"):
            master.select(profile_id, result["version"]["id"])
        activated = master.activate(profile_id)
    except MasterError as e:
        raise Fail("Мастер не принял профиль", str(e)) from None
    job.write(f"profile {profile_id} v{result['version'].get('number')} activated: {activated.get('ok')}")
    _wait_transition(job, master)
    if result.get("broken"):
        job.write(f"broken entities: {result['broken']}")
    return {"profile": profile_id, "version": result["version"].get("number")}


CORES = ("rsm-2000", "kzt", "iskra", "")


def create_empty(job: Job, master: Master, name: str, core: str) -> dict:
    # Пустой профиль на ядре конфигурации, как «Новый профиль → Пустой» в интерфейсе мастера: все платы реестра,
    # умолчания ядра; камеры и нейросети настраиваются потом в модулях мастера
    name = name.strip()
    if not name or len(name) > 64:
        raise Fail("Название профиля — от 1 до 64 символов")
    if core not in CORES:
        raise Fail(f"Неизвестное ядро конфигурации «{core}»")
    try:
        result = master.create_profile(name, core)
    except MasterError as e:
        raise Fail("Мастер не создал профиль", str(e)) from None
    if result.get("error"):
        raise Fail("Профиль создан, но не загрузился", str(result["error"]))
    job.write(f"empty profile {result['profile_id']} on core «{core or 'free'}» created")
    _wait_transition(job, master)
    return {"profile": result["profile_id"], "version": 1}


# Фазы перехода мастера на профиль (shit/backend/app/services/lifecycle.py)
PHASES = {"stopping": "останавливаю службы плат", "loading": "загружаю профиль на платы", "starting": "запускаю службы плат",
          "repairing": "исправляю сорванный переход", "complete": "готово"}


def _wait_transition(job: Job, master: Master) -> None:
    deadline = time.time() + 300
    while time.time() < deadline:
        transition = (master.config_status().get("transition") or {})
        if not transition or transition.get("phase") == "complete":
            return
        phase = transition.get("phase")
        job.set_progress(None, f"Смена профиля: {PHASES.get(phase, phase)}")
        time.sleep(3)
    raise Fail("Смена профиля не закончилась за 5 минут")
