from __future__ import annotations

import json
import logging
import re
import tempfile
import time
import zipfile
from pathlib import Path
from typing import Optional

from app.jobs import Fail, Job
from app.master import MC_PORT, MINION_PORT, Master, MasterError
from app.ops.assemble import load_profile
from app.ops.cleanup import delete_journal, delete_recordings
from app.ssh import Board, BoardError
from app.streamer import Streamer, laptop_address
from app.usb import describe_profile

logger = logging.getLogger(__name__)

STEPS = ["Подготовка", "Службы и связи", "Железо плат", "Тестовый профиль", "Путь видео", "Обнаружения по ролику",
         "Восстановление", "Возврат рабочего профиля и очистка"]
PLACEHOLDER = "RJD_CHECK_HOST"
CLOCK_SKEW = 2.0
TEMP_LIMIT = 85
DISK_MB = 256


class Rows:
    def __init__(self, job: Job):
        self.job = job
        self.items: list[dict] = []

    def add(self, group: str, title: str, state: str, value: str = "", why: str = "") -> None:
        self.items.append({"group": group, "title": title, "state": state, "value": value, "why": why})
        self.job.result = {"rows": self.items}
        self.job.write(f"[{state}] {group}: {title} {value} {why}".rstrip())


def run(job: Job, ctx, request: dict) -> dict:
    product = ctx.product(request["master"])
    if not product:
        raise Fail("Изделие не найдено в сети стенда")
    kit = next((k for k in ctx.usb.test_kits() if k["name"] == request.get("kit")), None) or (ctx.usb.test_kits() or [None])[0]
    rows = Rows(job)
    started_ms = int(time.time() * 1000)
    ips = [b["ip"] for b in product["boards"]]
    roles = {b["ip"]: b["roles"] for b in product["boards"]}
    boards = {ip: Board(ip, ctx.password()) for ip in ips}
    master_board = boards[product["master"]]
    streamer: Optional[Streamer] = None
    working: Optional[str] = None
    test_profile: Optional[str] = None
    test_cameras: list[str] = []
    master: Optional[Master] = None
    try:
        job.step(0)
        for ip, board in boards.items():
            try:
                board.connect()
            except BoardError as e:
                raise Fail(f"Плата {ip} не подключается по SSH", str(e)) from None
        master = Master(master_board)
        try:
            working = (master.profiles().get("active") or None)
        except MasterError as e:
            raise Fail("Мастер не отвечает", str(e)) from None

        job.step(1)
        _services(rows, boards, roles, product)

        job.step(2)
        temps = _hardware(rows, boards)

        if kit and kit["expect"]:
            job.step(3)
            streamer = Streamer(laptop_address(master_board.ip))
            clips_dir = ctx.usb.path("Ролики") / kit["name"]
            clips = {name: clips_dir / file for name, file in (kit["expect"].get("clips") or {}).items()}
            try:
                streamer.start(clips)
            except FileNotFoundError as e:
                raise Fail("Нет ffmpeg.exe или mediamtx.exe в папке tools либо роликов набора", str(e)) from None
            except RuntimeError as e:
                raise Fail("Не запустилась раздача роликов на ноутбуке", str(e)) from None
            closed = [ip for ip, board in boards.items() if not streamer.reachable_from(board)]
            if closed:
                job.result = {**job.result, "firewall": True}
                raise Fail(f"Платы {', '.join(closed)} не достают до ноутбука по порту 8554: брандмауэр Windows не пропускает видео. "
                           "Нажмите «Разрешить приём видео» и повторите проверку")
            test_path = _rewrite(Path(kit["profile"]), streamer.host)
            mapping = _test_mapping(test_path, master, ips)
            loaded = load_profile(job, master, test_path, mapping)
            test_profile = loaded["profile"]
            test_cameras = _cameras(test_path)

            job.step(4)
            wait_s = int(kit["expect"].get("wait_s") or 60)
            for left in range(wait_s, 0, -5):
                job.check()
                job.set_progress(1 - left / wait_s, f"Видео идёт · осталось {left} с")
                time.sleep(5)
            _video(rows, boards, roles, started_ms, temps)

            job.step(5)
            _detections(rows, master, kit["expect"], started_ms)
        else:
            for index in (3, 4, 5):
                job.step(index, "skip", "нет набора проверки на флешке")
            rows.add("Путь видео", "Набор проверки", "skip", "", "нет Профили/Проверка/*.varan с роликами")

        job.step(6)
        _recovery(rows, boards, roles, product)
        return _finish(job, ctx, product, rows, started_ms)
    finally:
        job.cancellable = False
        if streamer:
            streamer.stop()
        if master and test_profile:
            job.step(7)
            try:
                if working and working != test_profile:
                    master.activate(working)
                master.delete_profile(test_profile)
            except (MasterError, BoardError) as e:
                job.write(f"restoring working profile failed: {e}")
                rows.add("Очистка", "Возврат рабочего профиля", "err", "", "верните профиль на мастере вручную")
            try:
                deleted = delete_journal(master_board, started_ms, test_cameras)
                tracks = sum(delete_recordings(b, test_cameras) for b in boards.values())
                rows.add("Очистка", "Удалено созданное проверкой", "ok", f"{deleted} записей журнала, {tracks} дорожек архива")
            except (BoardError, Fail) as e:
                job.write(f"cleanup failed: {e}")
                rows.add("Очистка", "Удаление данных проверки", "err", "", "часть данных проверки осталась")
        for board in boards.values():
            board.close()


def _services(rows: Rows, boards: dict, roles: dict, product: dict) -> None:
    group = "Службы и связи"
    versions = set()
    master_owner = None
    for ip, board in boards.items():
        code, status = board.http(MINION_PORT, "GET", "/status?health=1", timeout=30)
        status = status if code == 200 and isinstance(status, dict) else {}
        health = status.get("health") or {}
        bad = [name for items in (health.get("containers") or {}).values() for name in items]
        rows.add(group, f"Контейнеры {ip}", "err" if bad else "ok", "все здоровы" if not bad else ", ".join(bad))
        if "minion" in roles[ip]:
            rows.add(group, f"Ядро {ip}", "ok" if health.get("mc") else "err", "отвечает" if health.get("mc") else "не отвечает")
        versions.update(v for v in (status.get("versions") or {}).values() if v)
        if ip == product["master"]:
            master_owner = (status.get("owner") or {}).get("id")
    for ip, board in boards.items():
        if ip == product["master"]:
            continue
        code, status = board.http(MINION_PORT, "GET", "/status", timeout=10)
        owner = ((status or {}).get("owner") or {}).get("id") if code == 200 else None
        rows.add(group, f"Привязка {ip} к мастеру", "ok" if owner and owner == master_owner else "err", "привязана" if owner == master_owner else "нет")
    rows.add(group, "Версии плат совпадают", "ok" if len(versions) == 1 else "err", ", ".join(sorted(versions)))
    worst = 0.0
    for ip, board in boards.items():
        sent = time.time()
        remote = float(board.run("date +%s.%N").strip())
        worst = max(worst, abs(remote - (sent + time.time()) / 2))
    rows.add(group, "Часы плат", "ok" if worst <= CLOCK_SKEW else "err", f"расхождение {worst:.1f} с".replace(".", ","))


def _hardware(rows: Rows, boards: dict) -> dict:
    group = "Железо плат"
    temps = {}
    for ip, board in boards.items():
        out = board.run(f"f=/storage/.rjd-check; dd if=/dev/zero of=$f bs=1M count={DISK_MB} oflag=direct 2>&1 | tail -1; "
                        f"dd if=$f of=/dev/null bs=1M iflag=direct 2>&1 | tail -1; rm -f $f", sudo=True, timeout=300, check=False)
        speeds = re.findall(r"([\d.,]+) ([GM])B/s", out)
        if len(speeds) == 2:
            mb = [float(v.replace(",", ".")) * (1024 if unit == "G" else 1) for v, unit in speeds]
            rows.add(group, f"Диск {ip}: запись / чтение", "ok" if min(mb) > 50 else "err", f"{mb[0]:.0f} / {mb[1]:.0f} МБ/с")
        else:
            rows.add(group, f"Диск {ip}: запись / чтение", "err", "", "тест диска не прошёл")
        smart = board.run("dev=$(lsblk -no pkname $(findmnt -no source /storage 2>/dev/null || findmnt -no source /) 2>/dev/null | head -1); "
                          "command -v smartctl >/dev/null && smartctl -H /dev/${dev:-nvme0n1} | tail -2 || echo no-smartctl",
                          sudo=True, check=False)
        if "no-smartctl" in smart:
            rows.add(group, f"SMART {ip}", "skip", "", "на плате нет smartctl")
        else:
            passed = "PASSED" in smart or ": OK" in smart
            rows.add(group, f"SMART {ip}", "ok" if passed else "err", "без ошибок" if passed else smart.strip()[-80:])
        temps[ip] = _temp(board)
    return temps


def _temp(board: Board) -> float:
    out = board.run("cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null", check=False)
    values = [int(x) / 1000 for x in out.split() if x.isdigit()]
    return max(values) if values else 0.0


def _rewrite(path: Path, host: str) -> Path:
    # Адрес RTSP-сервера проверки в тестовом профиле: метка RJD_CHECK_HOST — на адрес ноутбука
    target = Path(tempfile.gettempdir()) / f"rjd-check-{int(time.time())}.varan"
    with zipfile.ZipFile(path) as src, zipfile.ZipFile(target, "w") as dst:
        for item in src.infolist():
            data = src.read(item.filename)
            if item.filename == "profile.json":
                data = data.replace(PLACEHOLDER.encode(), host.encode())
            dst.writestr(item, data)
    return target


def _test_mapping(path: Path, master: Master, ips: list[str]) -> dict[str, str]:
    # Места тестового профиля — на платы изделия по порядку: первое место на мастер
    places = describe_profile(path)["places"]
    devices = {d.get("ip"): d["id"] for d in master.devices() if d.get("id")}
    order = [devices[ip] for ip in ips if ip in devices]
    if len(order) < len(places):
        raise Fail(f"В тестовом профиле {len(places)} мест, в изделии {len(order)} плат")
    return {place["key"]: order[i] for i, place in enumerate(places)}


def _cameras(path: Path) -> list[str]:
    with zipfile.ZipFile(path) as z:
        doc = json.loads(z.read("profile.json"))
    return [e["key"] for e in doc["entities"] if e["kind"] == "camera"]


def _video(rows: Rows, boards: dict, roles: dict, started_ms: int, temps: dict) -> None:
    group = "Путь видео"
    for ip, board in boards.items():
        if "minion" not in roles[ip]:
            continue
        code, data = board.http(MC_PORT, "GET", "/camera", timeout=15)
        cameras = (data or {}).get("data") if isinstance(data, dict) else None
        streams = [(cid, s) for cid, cam in (cameras or {}).items() if isinstance(cam, dict) for s in (cam.get("streams") or {}).values()]
        running = [cid for cid, s in streams if s.get("status") == 3 and not s.get("error")]
        if streams:
            rows.add(group, f"Потоки камер {ip}", "ok" if len(running) == len(streams) else "err", f"{len(running)} из {len(streams)} работают")
        code, data = board.http(MC_PORT, "GET", "/neural/status", timeout=15)
        slots = data.get("data") if isinstance(data, dict) and "data" in data else data
        slots = slots if isinstance(slots, list) else []
        if slots:
            fps = [s.get("fps") or 0 for s in slots]
            infer = [s.get("infer_ms") or 0 for s in slots if s.get("infer_ms")]
            rows.add(group, f"Нейросеть {ip}", "ok" if all(f > 0 for f in fps) else "err",
                     f"{min(fps):.1f} к/с" + (f", вывод {max(infer):.1f} мс" if infer else ""))
        count = board.run(f"find /storage/internal -type f -newermt @{started_ms // 1000} 2>/dev/null | wc -l", sudo=True, check=False).strip()
        rows.add(group, f"Запись в архив {ip}", "ok" if count.isdigit() and int(count) > 0 else "err", f"{count} файлов")
        temp = max(temps.get(ip, 0), _temp(board))
        rows.add("Железо плат", f"Температура {ip} под нагрузкой", "ok" if temp < TEMP_LIMIT else "err", f"макс. {temp:.0f} °C")
    rows.add(group, "Живой просмотр (WebRTC)", "skip", "", "проверяется в интерфейсе мастера")


def _detections(rows: Rows, master: Master, expect: dict, started_ms: int) -> None:
    group = "Обнаружения по ролику"
    status, data = master.board.http(80, "GET", f"/api/journal/detections?t_from={started_ms}&limit=5000", timeout=30)
    items = (data or {}).get("detections") or [] if status == 200 and isinstance(data, dict) else None
    if items is None:
        rows.add(group, "Журнал обнаружений", "err", "", "журнал не ответил")
        return
    for want in expect.get("detections") or []:
        found = sum(1 for d in items if d.get("camera_id") == want.get("camera") and d.get("class_name") == want.get("class"))
        need = int(want.get("min") or 1)
        rows.add(group, f"{want.get('camera')}: «{want.get('class')}»", "ok" if found >= need else "err", f"{found} (нужно ≥ {need})")


def _wait(board: Board, port: int, path: str, seconds: float) -> Optional[float]:
    started = time.time()
    while time.time() - started < seconds:
        try:
            code, _ = board.http(port, "GET", path, timeout=3)
            if code == 200:
                return time.time() - started
        except BoardError:
            try:
                board.close()
                board.connect()
            except BoardError:
                pass
        time.sleep(2)
    return None


def _recovery(rows: Rows, boards: dict, roles: dict, product: dict) -> None:
    group = "Восстановление"
    master = boards[product["master"]]
    if "minion" in roles[product["master"]]:
        master.run("systemctl restart media-center", sudo=True, timeout=60)
        took = _wait(master, MC_PORT, "/system/info", 90)
        rows.add(group, "Перезапуск ядра", "ok" if took else "err", f"вернулось за {took:.0f} с" if took else "не вернулось за 90 с")
    master.run("docker restart detection-service", sudo=True, timeout=120)
    took = _wait(master, 8000, "/api/devices", 90)
    rows.add(group, "Перезапуск detection-service", "ok" if took else "err", f"вернулось за {took:.0f} с" if took else "не вернулось за 90 с")
    minions = [ip for ip in boards if ip != product["master"]]
    if minions:
        ip = minions[-1]
        board = boards[ip]
        board.run("systemctl reboot", sudo=True, check=False, timeout=20)
        time.sleep(15)
        board.close()
        started = time.time()
        back = None
        while time.time() - started < 240:
            try:
                board.connect()
                code, _ = board.http(MC_PORT, "GET", "/system/info", timeout=3)
                if code == 200:
                    back = time.time() - started + 15
                    break
            except BoardError:
                board.close()
            time.sleep(5)
        rows.add(group, f"Перезагрузка исполнителя {ip}", "ok" if back else "err", f"вернулось за {back:.0f} с" if back else "не вернулось за 4 мин")


def _finish(job: Job, ctx, product: dict, rows: Rows, started_ms: int) -> dict:
    failed = [r for r in rows.items if r["state"] == "err"]
    protocol = {"product_key": product["key"], "master": product["master"], "name": ctx.product_name(product),
                "boards": [b["ip"] for b in product["boards"]], "started": started_ms / 1000, "finished": time.time(),
                "passed": not failed, "rows": rows.items}
    stem = f"{ctx.product_name(product)}-{time.strftime('%Y-%m-%d-%H%M')}"
    path = ctx.usb.save_protocol(stem, protocol, render(protocol))
    job.result = {"rows": rows.items, "passed": not failed, "protocol": path.name}
    if failed:
        raise Fail(f"Проверка не пройдена: {len(failed)} из {len(rows.items)}")
    return job.result


def skip(ctx, product: dict) -> dict:
    # Проверку отменили: изделие считается установленным, шаг проверки — жёлтый, очистка не нужна. Новая проверка заменит отметку
    now = time.time()
    protocol = {"product_key": product["key"], "master": product["master"], "name": ctx.product_name(product),
                "boards": [b["ip"] for b in product["boards"]], "started": now, "finished": now,
                "passed": False, "skipped": True, "rows": []}
    path = ctx.usb.save_protocol(f"{ctx.product_name(product)}-{time.strftime('%Y-%m-%d-%H%M%S')}-без-проверки", protocol, render(protocol))
    return {"protocol": path.name}


def render(protocol: dict) -> str:
    def esc(text: object) -> str:
        return str(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    marks = {"ok": "прошло", "err": "не прошло", "skip": "не проверялось"}
    body = "".join(f"<tr class='{r['state']}'><td>{esc(r['group'])}</td><td>{esc(r['title'])}</td><td>{marks[r['state']]}</td>"
                   f"<td>{esc(r['value'])}</td><td>{esc(r['why'])}</td></tr>" for r in protocol["rows"])
    when = time.strftime("%d.%m.%Y %H:%M", time.localtime(protocol["finished"]))
    verdict = "Проверка отменена: изделие сдано без комплексной проверки" if protocol.get("skipped") else "Пройдена" if protocol["passed"] else "Не пройдена"
    return (f"<!doctype html><html lang='ru'><meta charset='utf-8'><title>Протокол проверки {esc(protocol['name'])}</title>"
            "<style>body{font:14px/1.45 system-ui,sans-serif;margin:32px;color:#111}table{border-collapse:collapse;width:100%}"
            "td,th{border:1px solid #ccc;padding:6px 8px;text-align:left}tr.err td{background:#fde8ea}tr.skip td{color:#777}</style>"
            f"<h1>Протокол проверки: {esc(protocol['name'])}</h1><p>{when} · мастер {esc(protocol['master'])} · платы "
            f"{esc(', '.join(protocol['boards']))}</p><h2>{verdict}</h2><table><tr><th>Блок</th><th>Пункт</th><th>Итог</th>"
            f"<th>Значение</th><th>Причина</th></tr>{body}</table></html>")
