from __future__ import annotations

import copy
import hashlib
import logging
import shutil
import threading
import time
import urllib.parse
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Callable, Optional

from app import package
from app.common import Config, StepError, backend_token, fmt_size, read_json, release_key, release_label, write_json
from app.web import CHUNK, Cancelled, HttpError, Request, Routes, Unreachable, call, put_file

logger = logging.getLogger(__name__)
# Фазы, в которых система занята обновлением: мастер запрещает смену профиля и запись паспорта
BUSY = ("delivery", "install", "master", "rollback")
STEPS = ("delivery", "install", "master", "check")
STARTED = ("run", "ok", "fail")
OLDER = "Файл не новее установленной версии"
OP_TEXT = {"prepare": "доставки", "install": "установки", "restore": "отката", "discard": "удаления файлов"}


class BoardLost(StepError):
    pass


class Aborted(Exception):
    pass


def _check(level: str, title: str, detail: str = "") -> dict:
    return {"level": level, "title": title, "detail": detail}


def _minutes(seconds: float) -> str:
    return f"{max(1, round(seconds / 60))} мин"


# Обновление всей системы: файл, проверки, раскатка по платам, общий откат и возврат пропавших плат
class Master:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.lock = threading.RLock()
        self.upload_dir = cfg.state_dir / "upload"
        self.rollout_file = cfg.state_dir / "rollout.json"
        self.pending_file = cfg.state_dir / "pending.json"
        self.file = read_json(self.upload_dir / "file.json")
        self.rollout = read_json(self.rollout_file)
        # Платы, пропавшие во время установки: вернутся на прежнюю версию, когда появятся
        self.pending: dict = read_json(self.pending_file) or {}
        # Последняя ошибка обновления: переживает перезапуски, сбрасывается только успешной установкой
        self.error_file = cfg.state_dir / "last-error.json"
        self.last_error = read_json(self.error_file)
        self.uploading = False
        self.layer_cache: dict = {}
        # Файл, принятый прежней версией службы: манифест приводится к нынешнему виду, непригодный убирается — иначе /state
        # падал бы на каждом запросе
        if self.file:
            try:
                self.file["manifest"] = package.check_manifest(self.file.get("manifest"))
            except (package.PackageError, AttributeError, TypeError) as e:
                logger.error(f"Stored update file is unusable and removed: {e}")
                self._drop_file()
        self.upgrade_watch: Optional[threading.Thread] = None
        self.cancel = threading.Event()
        self.abort = threading.Event()
        self.restorer: Optional[threading.Thread] = None
        self.worker: Optional[threading.Thread] = None
        self._resume()

    def routes(self) -> Routes:
        return {
            ("GET", "/state"): self.state,
            ("GET", "/lock"): self.lock_state,
            ("PUT", "/file"): self.upload,
            ("DELETE", "/file"): self.remove_file,
            ("POST", "/start"): self.start,
            ("POST", "/cancel"): self.cancel_update,
            ("POST", "/revert"): self.revert,
            ("GET", "/board-log"): self.board_log,
            ("GET", "/machine"): self.machine,
            ("POST", "/machine/leds"): lambda request: self._machine_command("/hardware/leds", {"on": bool(request.json().get("on"))}),
            ("POST", "/machine/leds/test"): lambda request: self._machine_command("/hardware/leds/test", {}),
            ("POST", "/machine/leds/level"): lambda request: self._machine_command("/hardware/leds/level", {"active_low": bool(request.json().get("active_low"))}),
            ("POST", "/machine/uart6"): lambda request: self._machine_command("/hardware/uart6", {"on": bool(request.json().get("on"))}),
            ("POST", "/machine/reboot"): self.reboot_machine,
        }

    # ── Машина мастера: железо отдаёт служба на этой же машине ──

    def _local(self, method: str, path: str, body: Optional[dict] = None, timeout: float = 10) -> dict:
        try:
            return call(method, self.cfg.board_url("127.0.0.1", True) + path, body, timeout=timeout)
        except Unreachable as e:
            raise HttpError(502, f"Update service on this machine does not answer: {e}") from None

    def machine(self, request: Optional[Request] = None) -> dict:
        hardware = self._local("GET", "/hardware")
        roles = self._local("GET", "/status").get("roles") or []
        board = next((b for b in self.poll() if b["master"]), None)
        return {**hardware, "roles": roles, "name": board["name"] if board else None, "ip": board["ip"] if board else None}

    def _machine_command(self, path: str, body: dict) -> dict:
        self._local("POST", path, body, timeout=30)
        return self.machine()

    def reboot_machine(self, request: Optional[Request] = None) -> dict:
        if self.busy():
            raise HttpError(409, "System update is running, reboot later")
        return self._local("POST", "/hardware/reboot", {})

    def lock_state(self, request: Optional[Request] = None) -> dict:
        # Для блокировок мастера и плашки в верхней панели: без опроса плат
        with self.lock:
            rollout = self.rollout or {}
            return {"busy": self.busy(), "phase": rollout.get("phase"), "kind": rollout.get("kind"),
                    "target_label": rollout.get("target_label"), "remote": rollout.get("remote") is True}

    def busy(self) -> bool:
        # Поток раскатки ещё рассылает завершение платам после done: новый запуск подождёт его
        with self.lock:
            return bool(self.rollout) and self.rollout.get("phase") in BUSY or bool(self.worker and self.worker.is_alive())

    # ── Платы ──

    def registry(self) -> list[dict]:
        devices = (read_json(self.cfg.devices_file()) or {}).get("devices") or []
        return [{"id": d["id"], "ip": d.get("ip") or "", "name": d.get("name") or d["id"]}
                for d in devices if isinstance(d, dict) and d.get("id")]

    def mc_alive(self, ip: str) -> bool:
        try:
            call("GET", f"http://{ip}:{self.cfg.mc_port}/system/info", timeout=2)
            return True
        except (Unreachable, HttpError):
            return False

    def probe(self, device: dict) -> dict:
        board = {**device, "online": False, "updater": False, "roles": [], "versions": {}, "prevs": {}, "numbers": {}, "prev_numbers": {},
                 "op": None, "disk": None, "updater_version": None, "upgrade": None}
        owner = None
        try:
            status = call("GET", self.cfg.board_url(device["ip"], False) + "/status", timeout=3)
            board.update(online=True, updater=True, roles=status.get("roles") or [], versions=status.get("versions") or {},
                         prevs=status.get("prev") or {}, numbers=status.get("numbers") or {}, prev_numbers=status.get("prev_numbers") or {},
                         op=status.get("op"), disk=status.get("disk"),
                         updater_version=status.get("updater"), upgrade=status.get("upgrade"))
            owner = status.get("owner")
        except (Unreachable, HttpError):
            board["online"] = self.mc_alive(device["ip"])
        board["master"] = "master" in board["roles"]
        # Плата другого мастера в раскатку не входит, как офлайн; её роль мастера — не наша плата
        board["foreign"] = isinstance(owner, dict) and owner.get("id") != self.cfg.master_id
        if board["foreign"]:
            board.update(online=False, master=False)
        board["url"] = self.cfg.board_url(device["ip"], board["master"])
        board["version"] = board["versions"].get("minion") or board["versions"].get("master")
        board["prev"] = board["prevs"].get("minion") or board["prevs"].get("master")
        board["number"] = board["numbers"].get("minion") or board["numbers"].get("master")
        board["prev_number"] = board["prev_numbers"].get("minion") or board["prev_numbers"].get("master")
        return board

    def poll(self) -> list[dict]:
        devices = self.registry()
        if not devices:
            return []
        with ThreadPoolExecutor(max_workers=min(16, len(devices))) as pool:
            return list(pool.map(self.probe, devices))

    @staticmethod
    def system(boards: list[dict]) -> dict:
        master = next((b for b in boards if b["master"]), None) or {}
        version, prev = master.get("version"), master.get("prev")
        number, prev_number = master.get("number"), master.get("prev_number")
        return {"version": version, "number": number, "label": release_label(version, number), "prev": prev, "prev_number": prev_number,
                "prev_label": release_label(prev, prev_number) if prev else None}

    @staticmethod
    def _board_view(board: dict) -> dict:
        view = {key: board[key] for key in ("id", "name", "ip", "online", "updater", "master", "roles", "version", "prev", "number")}
        return {**view, "label": release_label(board["version"], board["number"]) if board["updater"] else None,
                "busy": (board["op"] or {}).get("state") == "running"}

    # ── Состояние для экрана ──

    def state(self, request: Optional[Request] = None) -> dict:
        boards = self.poll()
        with self.lock:
            busy = self.busy()
            info = self.file
            rollout = copy.deepcopy(self.rollout)
            for row in (rollout or {}).get("boards") or []:
                row.pop("url", None)
            pending = [{"id": key, "name": item["name"]} for key, item in self.pending.items()]
            result = {"system": self.system(boards), "boards": [self._board_view(b) for b in boards],
                      "file": self._file_view(info), "rollout": rollout, "pending": pending,
                      "busy": busy, "uploading": self.uploading, "last_error": self.last_error, "now": time.time()}
        result["checks"] = self.checks(boards) if info and not busy else []
        return result

    @staticmethod
    def _file_view(info: Optional[dict]) -> Optional[dict]:
        if not info:
            return None
        manifest = info["manifest"]
        components = manifest.get("components") or []
        base = manifest["base"] or None
        return {"name": info.get("name") or "", "size": info["size"], "size_label": fmt_size(info["size"]), "sha256": info.get("sha256"),
                "uploaded": info["uploaded"], "tag": manifest["tag"], "number": manifest.get("version") or None,
                "label": release_label(manifest["tag"], manifest.get("version")),
                "base": base, "base_label": release_label(base) if base else None, "kind": "delta" if base else "full",
                "changed": sum(1 for c in components if c.get("changed")), "total": len(components)}

    def _backend_headers(self) -> dict:
        # Служебный вызов FastAPI мимо nginx: токен администратора, без секрета — без заголовка
        token = backend_token(self.cfg.auth_secret_file())
        return {"Authorization": f"Bearer {token}"} if token else {}

    def _transition(self) -> Optional[dict]:
        try:
            status = call("GET", self.cfg.fastapi_url + "/api/config/status", timeout=3, headers=self._backend_headers())
        except (Unreachable, HttpError):
            return _check("err", "Мастер не отвечает", "Не удалось проверить, идёт ли смена профиля.")
        transition = status.get("transition") or {}
        if transition and transition.get("phase") != "complete":
            return _check("err", "Идёт смена профиля", "Обновление можно запустить, когда смена профиля закончится.")
        return None

    def _missing_layers(self, board: dict, sha: str, layers: list[str]) -> Optional[int]:
        # Сколько слоёв, от которых собрана дельта, нет на плате; None — плата не умеет сверять (служба до сверки слоёв) или
        # docker не ответил. Ответ помнится до смены файла, версий платы или её службы: экран опрашивает состояние часто
        key = (board["id"], sha, tuple(sorted(board["versions"].items())), board["updater_version"])
        with self.lock:
            if key in self.layer_cache:
                return self.layer_cache[key]
        try:
            missing: Optional[int] = len(call("POST", self.cfg.board_url(board["ip"], False) + "/layers", {"layers": layers}, timeout=60)["missing"])
        except (Unreachable, HttpError, KeyError, TypeError):
            missing = None
        with self.lock:
            self.layer_cache = {k: v for k, v in self.layer_cache.items() if k[1] == sha}
            self.layer_cache[key] = missing
        return missing

    def _base_check(self, ready: list[dict], info: dict, base: str) -> dict:
        # Дельта встаёт на плату, где есть все слои образов, которых нет в файле: от постоянной базы, от последней версии
        # или любой другой. Платы и файлы без сверки слоёв — по версии: не старее базы
        needed = package.needed_layers(info["manifest"])
        wrong, checked = [], 0
        for b in ready:
            layers = sorted({layer for role in b["roles"] for layer in (needed or {}).get(role, ())})
            missing = self._missing_layers(b, info.get("sha256") or "", layers) if needed is not None and layers else None
            if missing is None and needed is not None and not layers:
                missing = 0
            if missing is None:
                if any(release_key(b["versions"].get(role)) < release_key(base) for role in b["roles"]):
                    wrong.append(f"«{b['name']}» на более старой версии {release_label(b['version'], b['number'])}")
            else:
                checked += 1
                if missing:
                    wrong.append(f"на «{b['name']}» ({release_label(b['version'], b['number'])}) нет {missing} слоёв образов, на которых он собран")
        if wrong:
            return _check("err", "Дельта не подходит к этой системе",
                          f"Файл собран от {release_label(base)}: {'; '.join(wrong)}. Нужен файл от версии платы или полный файл.")
        detail = "Нужные слои образов есть на всех платах в сети" if checked == len(ready) else f"Все платы в сети на {release_label(base)} или новее"
        return _check("ok", "Базовая версия подходит", detail)

    def checks(self, boards: list[dict], info: Optional[dict] = None) -> list[dict]:
        manifest = (info or self.file)["manifest"]
        base = manifest["base"]
        system = self.system(boards)
        online = [b for b in boards if b["online"]]
        ready = [b for b in online if b["updater"]]
        out = []
        if system["version"] and release_key(manifest["tag"]) <= release_key(system["version"]):
            out.append(_check("warn", OLDER, "Запуск попросит подтверждения"))
        if base:
            out.append(self._base_check(ready, info or self.file, base))
        else:
            out.append(_check("ok", "Полный файл", "Подходит к любой версии плат"))
        missing = [b for b in online if not b["updater"]]
        for b in missing:
            out.append(_check("err", f"«{b['name']}» без службы обновления",
                              "Поставьте пакет на плату вручную через install.sh, после этого запуск откроется."))
        if not ready:
            out.append(_check("err", "Нет плат для обновления", "Ни одна плата не отвечает службой обновления."))
        elif not missing:
            out.append(_check("ok", "Служба обновления есть на всех платах в сети"))
        if ready and not any(b["master"] for b in ready):
            out.append(_check("err", "Плата мастера не найдена", "В реестре устройств нет платы, на которой установлена часть мастера."))
        for b in ready:
            if (b["op"] or {}).get("state") == "running":
                out.append(_check("err", f"«{b['name']}» занята", "На плате ещё идёт операция обновления или отката."))
        transition = self._transition()
        if transition:
            out.append(transition)
        # Упакованные части плюс распакованные образы — примерно вдвое больше файла
        need = {b["id"]: 2 * sum(p["size"] for p in package.parts_for(manifest, b["roles"])) for b in ready}
        short = [b for b in ready if b["disk"] and need[b["id"]] > b["disk"]["free"]]
        for b in short:
            out.append(_check("warn", f"Нужно {fmt_size(need[b['id']])} на «{b['name']}»",
                              "Архив освободит место по своим правилам: уйдут самые старые записи."))
        if ready and not short:
            out.append(_check("ok", "Места хватает", f"До {fmt_size(max(need.values()))} на плате, архив не затрагивается"))
        for b in boards:
            if not b["online"]:
                out.append(_check("skip", f"«{b['name']}» офлайн, будет пропущена", "Обновить её можно позже"))
        return out

    # ── Файл обновления ──

    def _remote_allowed(self) -> bool:
        settings = read_json(self.cfg.settings_dir() / "remote.json")
        return isinstance(settings, dict) and settings.get("install_allowed") is True

    def _expect_file(self, expected: Optional[str]) -> None:
        # Условие загрузки агента (X-If-File): заменить только тот файл, который он видел, или «none» — только если файла нет.
        # Проверяется под блокировкой перед заменой, после приёма тела: отказ доходит до клиента ответом, а не обрывом.
        # Без заголовка — как раньше (экран машины)
        if expected is None:
            return
        current = (self.file or {}).get("sha256") or "none"
        if expected.strip().lower() != current:
            raise HttpError(409, "The update file changed meanwhile")

    def upload(self, request: Request) -> dict:
        expected = request.headers.get("X-If-File")
        with self.lock:
            if self.busy():
                raise HttpError(409, "An update is running")
            if self.uploading:
                raise HttpError(409, "Another file is being uploaded")
            self.uploading = True
        incoming = self.upload_dir / "incoming"
        try:
            if request.length <= 0:
                raise HttpError(411, "Content-Length is required")
            self.upload_dir.mkdir(parents=True, exist_ok=True)
            shutil.rmtree(incoming, ignore_errors=True)
            free = shutil.disk_usage(self.upload_dir).free
            if request.length > free:
                raise HttpError(507, f"Not enough disk space: the file takes {request.length} bytes, {free} free")
            digest = hashlib.sha256()

            def read(size: int = -1) -> bytes:
                data = request.read(size)
                digest.update(data)
                return data

            try:
                manifest = package.unpack(read, incoming)
            except package.PackageError as e:
                raise HttpError(400, str(e)) from None
            # Хвост архива после последней части тоже входит в sha256 файла
            while read(CHUNK):
                pass
            info = {"name": urllib.parse.unquote(request.headers.get("X-File-Name") or ""), "size": request.length,
                    "sha256": digest.hexdigest(), "uploaded": time.time(), "manifest": manifest}
            with self.lock:
                if self.busy():
                    raise HttpError(409, "An update is running")
                self._expect_file(expected)
                shutil.rmtree(self.upload_dir / "current", ignore_errors=True)
                incoming.rename(self.upload_dir / "current")
                write_json(self.upload_dir / "file.json", info)
                self.file = info
        finally:
            shutil.rmtree(incoming, ignore_errors=True)
            with self.lock:
                self.uploading = False
        logger.info(f"Update file {manifest['tag']} accepted ({request.length} bytes)")
        return self.state()

    def _drop_file(self) -> None:
        shutil.rmtree(self.upload_dir / "current", ignore_errors=True)
        (self.upload_dir / "file.json").unlink(missing_ok=True)
        self.file = None

    def remove_file(self, request: Request) -> dict:
        with self.lock:
            if self.busy():
                raise HttpError(409, "An update is running")
            self._drop_file()
        return self.state()

    def board_log(self, request: Request) -> dict:
        device = next((d for d in self.registry() if d["id"] == request.query.get("id")), None)
        if not device:
            raise HttpError(404, "Unknown board")
        try:
            return call("GET", self.cfg.board_url(device["ip"], False) + "/log", timeout=5)
        except Unreachable as e:
            raise HttpError(502, f"Board is unreachable: {e}") from None

    # ── Запуск ──

    def start(self, request: Request) -> dict:
        body = request.json()
        boards = self.poll()
        checks_file = self.file
        checks = self.checks(boards, checks_file) if checks_file else []
        with self.lock:
            if self.busy():
                raise HttpError(409, "An update is already running")
            self._check_pending(boards)
            if not self.file:
                raise HttpError(409, "No update file")
            if self.file is not checks_file:
                raise HttpError(409, "The update file changed during the pre-start checks")
            expected = body.get("sha256")
            if expected is not None and (not isinstance(expected, str) or expected.lower() != self.file.get("sha256")):
                raise HttpError(409, "The uploaded file does not match the expected sha256")
            if any(c["level"] == "err" for c in checks):
                raise HttpError(409, "Pre-start checks failed")
            if any(c["title"] == OLDER for c in checks) and not body.get("confirm"):
                raise HttpError(409, "Confirmation required: the file is not newer than the system")
            # Команда сервера парка (агент удалённого доступа): «Разрешена» в разделе «Удалённый доступ» — в момент запуска,
            # после проверок плат; снятое за время проверок разрешение останавливает запуск
            remote = request.headers.get("X-Remote-Install") == "1"
            if remote and not self._remote_allowed():
                raise HttpError(409, "Installation from the server is not allowed on the machine")
            manifest = self.file["manifest"]
            roles = package.roles_of(manifest)
            # Запущено сервером парка (вручную или автообновлением): видно в полосе обновления на экранах машины
            self._begin("update", manifest["tag"], boards, lambda b: {role: manifest["tag"] for role in b["roles"] if role in roles}, remote)
        return self.state()

    def revert(self, request: Request) -> dict:
        boards = self.poll()
        transition = self._transition()
        with self.lock:
            if self.busy():
                raise HttpError(409, "An update is already running")
            self._check_pending(boards)
            ready = [b for b in boards if b["online"]]
            if any(not b["updater"] for b in ready):
                raise HttpError(409, "Some online boards have no update service")
            if transition:
                raise HttpError(409, "A profile transition is in progress or the master does not answer")
            if not any(b["master"] for b in ready):
                raise HttpError(409, "The master board is not found")
            missing = [b["name"] for b in ready if any(not b["prevs"].get(role) for role in b["roles"])]
            if missing:
                raise HttpError(409, f"No previous version on: {', '.join(missing)}")
            # Откат по команде сервера парка (кнопка или отозванный выпуск) — как установка: только при «Разрешена»
            remote = request.headers.get("X-Remote-Install") == "1"
            if remote and not self._remote_allowed():
                raise HttpError(409, "Installation from the server is not allowed on the machine")
            self._begin("revert", self.system(boards)["prev"], boards, lambda b: dict(b["prevs"]), remote)
        return self.state()

    def _check_pending(self, boards: list[dict]) -> None:
        # Плата на связи ещё ждёт возврата прошлой раскатки: её фоновый /restore и DELETE /package
        # иначе пришли бы посреди новой. Пропавшие платы новую раскатку не держат: в неё они не входят
        online = {b["id"] for b in boards if b["online"]}
        waiting = [item["name"] for device_id, item in self.pending.items() if device_id in online]
        if waiting:
            raise HttpError(409, f"The previous rollback is still being finished on: {', '.join(waiting)}")

    def cancel_update(self, request: Request) -> dict:
        with self.lock:
            if not self.rollout or self.rollout.get("phase") != "delivery":
                raise HttpError(409, "Cancel is possible only during delivery")
            self.cancel.set()
            self.abort.set()
        self._event("Отмена обновления по кнопке")
        return self.state()

    def _begin(self, kind: str, target: Optional[str], boards: list[dict], targets: Callable[[dict], dict], remote: bool = False) -> None:
        system = self.system(boards)
        # Номер цели: у обновления — из манифеста файла, у возврата — номер предыдущей версии системы
        number = self.file["manifest"].get("version") if kind == "update" else system["prev_number"]
        rows = []
        for b in boards:
            joined = b["online"] and b["updater"]
            steps = {"delivery": "wait" if kind == "update" else "na", "install": "wait",
                     "master": "wait" if b["master"] else "na", "check": "wait"}
            rows.append({"id": b["id"], "name": b["name"], "ip": b["ip"], "url": b["url"], "roles": b["roles"],
                         "master": b["master"], "skipped": not joined, "from": dict(b["versions"]) if joined else {},
                         "to": targets(b) if joined else {}, "updater": b["updater_version"], "steps": steps if joined else None,
                         "progress": None, "error": None, "lost": False, "restore_error": None, "foreign": b.get("foreign", False)})
        self.rollout = {"id": uuid.uuid4().hex, "kind": kind, "phase": "delivery" if kind == "update" else "install",
                        "target": target, "target_label": release_label(target, number), "from": system["version"],
                        "from_label": system["label"], "started": time.time(), "finished": None, "boards": rows, "events": [],
                        "remote": remote}
        # Платы, на которых после раскатки служба обновления переходит на версию из файла
        manifest = self.file["manifest"] if kind == "update" else {}
        version = manifest.get("updater_version")
        if version and any(part["path"] == "updater.deb" for part in manifest["parts"]):
            self.rollout["upgrade"] = {"to": version, "checked": False,
                                       "boards": [row["id"] for row in rows if not row["skipped"] and row["updater"] != version]}
        self.cancel.clear()
        self.abort.clear()
        self._save()
        self.worker = threading.Thread(target=self._run, daemon=True)
        self.worker.start()

    # ── Ход обновления ──

    def _save(self) -> None:
        write_json(self.rollout_file, self.rollout)

    def _event(self, text: str, level: str = "") -> None:
        logger.info(text)
        with self.lock:
            self.rollout["events"].append({"t": time.time(), "text": text, "level": level})
            self._save()

    def _note_error(self, text: str, row: Optional[dict] = None, phase: Optional[str] = None) -> None:
        rollout = self.rollout or {}
        error = {"t": time.time(), "phase": phase or rollout.get("phase"), "kind": rollout.get("kind"),
                 "board": {"id": row["id"], "name": row["name"]} if row else None, "tag": rollout.get("target"), "text": text}
        with self.lock:
            self.last_error = error
            write_json(self.error_file, error)

    def _clear_error(self) -> None:
        with self.lock:
            self.last_error = None
            self.error_file.unlink(missing_ok=True)

    def _step(self, row: dict, step: str, value: str) -> None:
        with self.lock:
            row["steps"][step] = value
            self._save()

    def _phase(self, phase: str, finished: bool = False) -> None:
        with self.lock:
            self.rollout["phase"] = phase
            if finished:
                self.rollout["finished"] = time.time()
            self._save()

    def _participants(self) -> list[dict]:
        return [row for row in self.rollout["boards"] if not row["skipped"]]

    def _run(self) -> None:
        try:
            if self.rollout["kind"] == "update":
                self._run_update()
            else:
                self._event(f"Возврат на предыдущую версию {self.rollout['target_label']} по кнопке", "run")
                self._skipped()
                self._install_all()
        except Exception as e:
            logger.exception("Rollout failed")
            self._note_error(f"внутренняя ошибка службы обновления: {e}")
            self._event(f"Внутренняя ошибка службы обновления: {e}", "err")
            if self.rollout["phase"] in ("install", "master"):
                self._rollback()
            elif self.rollout["phase"] in BUSY:
                self._phase("failed", True)

    def _skipped(self) -> None:
        for row in self.rollout["boards"]:
            if row["skipped"]:
                self._event(f"«{row['name']}» {'под другим мастером' if row.get('foreign') else 'офлайн'}, пропущена")

    def _run_update(self) -> None:
        rows = self._participants()
        self._event(f"Запуск обновления до {self.rollout['target_label']}", "run")
        self._skipped()
        delivered = self._parallel(self._deliver, rows)
        with self.lock:
            cancelled = self.cancel.is_set()
            if delivered and not cancelled:
                self.rollout["phase"] = "install"
                self._save()
        if cancelled or not delivered:
            self._parallel(self._discard, rows)
            if cancelled:
                self._event("Обновление отменено, доставленные файлы удалены")
                self._phase("cancelled", True)
            else:
                self._event("Доставка не удалась, на платах ничего не изменилось", "err")
                self._phase("failed", True)
            return
        if self._install_all():
            self._finish_boards()

    def _unfinished(self) -> list[dict]:
        return [row for row in self._participants() if not row.get("finished")]

    def _finish_boards(self) -> None:
        # Своя плата последней и без ожидания: самообновление перезапустит и эту службу
        for row in sorted(self._unfinished(), key=lambda r: r["master"]):
            try:
                call("POST", row["url"] + "/finish", {}, timeout=15)
                with self.lock:
                    row["finished"] = True
                    self._save()
                if not row["master"]:
                    self._wait_op(row, "finish", 120)
            except (StepError, Unreachable, HttpError) as e:
                logger.warning(f"Finish on {row['id']} failed: {e}")
        with self.lock:
            self.rollout["finish_sent"] = True
            self._save()
        self._ensure_upgrade_watch()

    def _ensure_upgrade_watch(self) -> None:
        with self.lock:
            rollout = self.rollout or {}
            upgrade = rollout.get("upgrade")
            watching = self.upgrade_watch and self.upgrade_watch.is_alive() and self.upgrade_watch.name == rollout.get("id")
            if rollout.get("phase") == "done" and upgrade and not upgrade["checked"] and not watching:
                self.upgrade_watch = threading.Thread(target=self._watch_upgrade, args=(self.rollout,), name=rollout["id"], daemon=True)
                self.upgrade_watch.start()

    def _watch_upgrade(self, rollout: dict) -> None:
        # Итог самообновления службы на платах: сбой или отсутствие новой версии к сроку — последняя ошибка
        upgrade = rollout["upgrade"]
        rows = {row["id"]: row for row in rollout["boards"] if not row["skipped"] and row["id"] in upgrade["boards"]}
        deadline = (rollout.get("finished") or time.time()) + self.cfg.upgrade_timeout

        def fail(row: dict, text: str) -> bool:
            # Новая раскатка заменила эту: её итог больше не записывается
            with self.lock:
                if self.rollout is not rollout:
                    return False
            self._note_error(text, row, "updater")
            self._event(f"«{row['name']}»: {text}", "err")
            return True

        while rows:
            for device_id, row in list(rows.items()):
                try:
                    status = call("GET", row["url"] + "/status", timeout=3)
                except (Unreachable, HttpError):
                    status = None
                outcome = (status or {}).get("upgrade") or {}
                if status and status.get("updater") == upgrade["to"] and outcome.get("state") in (None, "ok"):
                    rows.pop(device_id)
                elif outcome.get("to") == upgrade["to"] and outcome.get("state") == "failed":
                    if not fail(row, outcome.get("error") or "сбой самообновления службы обновления"):
                        return
                    rows.pop(device_id)
            if rows and time.time() > deadline:
                for row in rows.values():
                    if not fail(row, f"служба обновления не перешла на {upgrade['to']} за {_minutes(self.cfg.upgrade_timeout)}"):
                        return
                break
            if rows:
                time.sleep(self.cfg.poll_every * 3)
        with self.lock:
            upgrade["checked"] = True
            if self.rollout is rollout:
                self._save()

    def _install_all(self) -> bool:
        rows = self._participants()
        update = self.rollout["kind"] == "update"
        self._phase("install")
        self._event(f"{'Установка' if update else 'Возврат'} на платах: {len(rows)}", "run")
        if not self._parallel(lambda row: self._install(row, "minion"), rows):
            self._rollback()
            return False
        master = [row for row in rows if row["master"] and row["to"].get("master")]
        if master:
            self._phase("master")
            self._event("Часть мастера: перезапуск служб, связь пропадёт на несколько секунд", "run")
            if not self._parallel(lambda row: self._install(row, "master"), master):
                self._rollback()
                return False
        label = self.rollout["target_label"]
        with self.lock:
            self._event(f"Все платы прошли проверку, система на {label}" if update else f"Все платы в сети на {label}", "ok")
            if update:
                self._drop_file()
                self._clear_error()
            self._phase("done", True)
        return True

    def _parallel(self, fn: Callable[[dict], None], rows: list[dict]) -> bool:
        if not rows:
            return True
        with ThreadPoolExecutor(max_workers=len(rows)) as pool:
            return all(list(pool.map(lambda row: self._guarded(fn, row), rows)))

    def _guarded(self, fn: Callable[[dict], None], row: dict) -> bool:
        try:
            fn(row)
            return True
        except (Cancelled, Aborted):
            return False
        except StepError as e:
            self._fail(row, str(e), isinstance(e, BoardLost))
        except Exception as e:
            logger.exception(f"Step failed on {row['id']}")
            self._fail(row, f"внутренняя ошибка службы: {e}", False)
        return False

    def _fail(self, row: dict, reason: str, lost: bool) -> None:
        with self.lock:
            for step in STEPS:
                if row["steps"][step] == "run":
                    row["steps"][step] = "fail"
            row.update(error=reason, lost=lost)
            self._save()
        self._note_error(reason, row)
        self._event(f"«{row['name']}»: {reason}", "err")
        self.abort.set()

    def _call(self, row: dict, method: str, path: str, body: Optional[dict] = None, wait_idle: float = 0) -> dict:
        # wait_idle: сколько ждать, пока плата закончит прежнюю операцию (ответ 409)
        deadline = time.monotonic() + wait_idle
        while True:
            try:
                return call(method, row["url"] + path, body, timeout=15)
            except Unreachable as e:
                raise BoardLost(f"нет связи с платой: {e}") from None
            except HttpError as e:
                if e.status != 409 or time.monotonic() > deadline:
                    raise StepError(f"плата отказала: {e}") from None
            time.sleep(self.cfg.poll_every)

    def _wait_op(self, row: dict, name: str, timeout: float, interruptible: bool = False) -> None:
        deadline = time.monotonic() + timeout
        seen = time.monotonic()
        while True:
            if interruptible and self.cancel.is_set():
                raise Cancelled()
            if interruptible and self.abort.is_set():
                raise Aborted()
            now = time.monotonic()
            try:
                op = call("GET", row["url"] + "/status", timeout=3).get("op") or {}
                seen = now
                if op.get("op") != name:
                    raise StepError(f"плата выполняет другую операцию: {op.get('op')}")
                if op.get("state") == "ok":
                    return
                if op.get("state") == "failed":
                    raise StepError(op.get("error") or f"сбой {OP_TEXT.get(name, name)}")
            except (Unreachable, HttpError):
                if now - seen > self.cfg.lost_after:
                    raise BoardLost(f"связь пропала во время {OP_TEXT.get(name, name)}") from None
            if now > deadline:
                raise StepError(f"{OP_TEXT.get(name, name).capitalize()} не закончилась за {_minutes(timeout)}")
            time.sleep(self.cfg.poll_every)

    def _deliver(self, row: dict) -> None:
        manifest = self.file["manifest"]
        self._step(row, "delivery", "run")
        reply = self._call(row, "PUT", "/package", {"manifest": manifest}, wait_idle=60)
        sizes = {part["path"]: part["size"] for part in manifest["parts"]}
        paths = [path for path in reply.get("parts") or [] if path in sizes]
        with self.lock:
            row["progress"] = {"sent": 0, "total": sum(sizes[path] for path in paths)}

        def sent(count: int) -> None:
            if self.abort.is_set() and not self.cancel.is_set():
                raise Aborted()
            with self.lock:
                row["progress"]["sent"] += count

        for path in paths:
            url = f"{row['url']}/package/part?path={urllib.parse.quote(path, safe='')}"
            try:
                put_file(url, self.upload_dir / "current" / path, sent, self.cancel)
            except Unreachable as e:
                raise BoardLost(f"связь пропала во время доставки: {e}") from None
            except HttpError as e:
                raise StepError(f"плата отвергла {path}: {e}") from None
        self._call(row, "POST", "/package/prepare", {})
        self._wait_op(row, "prepare", 1800, interruptible=True)
        self._step(row, "delivery", "ok")
        self._event(f"«{row['name']}»: файл доставлен", "ok")

    def _install(self, row: dict, role: str) -> None:
        # Сбой установки или проверки повторяется; пропажа платы и сбой соседней платы — сразу к откату
        attempts = max(1, self.cfg.install_attempts)
        for attempt in range(1, attempts + 1):
            try:
                self._install_once(row, role, attempt == 1)
                return
            except BoardLost:
                raise
            except StepError as e:
                if attempt == attempts or self.abort.is_set():
                    raise
                self._event(f"«{row['name']}»: {e}; повтор {attempt + 1} из {attempts} через {round(self.cfg.retry_pause)} с", "err")
            with self.lock:
                if row["steps"]["check"] == "run":
                    row["steps"]["check"] = "wait"
                self._save()
            if self.abort.wait(self.cfg.retry_pause):
                raise Aborted()

    def _install_once(self, row: dict, role: str, first: bool) -> None:
        update = self.rollout["kind"] == "update"
        tag = row["to"].get(role)
        if not tag:
            return
        step = "master" if role == "master" else "install"
        self._step(row, step, "run")
        if update:
            self._call(row, "POST", "/install", {"roles": [role]})
        else:
            self._call(row, "POST", "/restore", {"to": {role: tag}, "fresh": first and role == "minion"})
        self._wait_op(row, "install" if update else "restore", 1800)
        word = "установлена" if update else "возвращена"
        if role == "master":
            self._step(row, "master", "ok")
            self._step(row, "check", "run")
            self._wait_health(row, ["minion", "master"], config=True)
            self._step(row, "check", "ok")
        elif row["master"]:
            self._wait_health(row, ["minion"])
            self._step(row, "install", "ok")
            self._event(f"«{row['name']}»: {word}")
        else:
            self._step(row, "install", "ok")
            self._step(row, "check", "run")
            self._event(f"«{row['name']}»: {word}, идёт проверка")
            self._wait_health(row, ["minion"])
            self._step(row, "check", "ok")

    def _wait_health(self, row: dict, roles: list[str], config: bool = False) -> None:
        deadline = time.monotonic() + self.cfg.health_timeout
        seen = time.monotonic()
        reason = "проверка не пройдена"
        while True:
            if self.abort.is_set():
                raise Aborted()
            now = time.monotonic()
            try:
                health = call("GET", row["url"] + "/status?health=1", timeout=10).get("health") or {}
                seen = now
                containers = health.get("containers") or {}
                pending = [name for role in roles for name in containers.get(role, [f"часть {role}"])]
                if pending:
                    reason = f"не поднялись контейнеры за {_minutes(self.cfg.health_timeout)}: {', '.join(pending)}"
                elif not health.get("mc"):
                    reason = f"ядро не ответило за {_minutes(self.cfg.health_timeout)}"
                elif not config:
                    return
                else:
                    problem = self._config_problem()
                    if not problem:
                        return
                    reason = problem
            except (Unreachable, HttpError):
                if now - seen > self.cfg.lost_after:
                    raise BoardLost("связь пропала во время проверки") from None
            if now > deadline:
                raise StepError(reason)
            time.sleep(self.cfg.poll_every)

    def _config_problem(self) -> Optional[str]:
        # Применение конфигурации мастера: снимок запуска без смены профиля и без сбоев уровня платы
        try:
            snapshot = call("GET", self.cfg.fastapi_url + "/api/config/runtime", timeout=15, headers=self._backend_headers())
        except (Unreachable, HttpError):
            return f"мастер не ответил за {_minutes(self.cfg.health_timeout)}"
        transition = snapshot.get("transition") or {}
        if transition and transition.get("phase") != "complete":
            return "конфигурация не применена: идёт смена профиля"
        names = {row["id"]: row["name"] for row in self._participants()}
        bad = sorted({names[p["device"]] for p in (snapshot.get("summary") or {}).get("problems") or []
                      if p.get("kind") == "device" and p.get("device") in names})
        return f"конфигурация не применена: {', '.join(bad)}" if bad else None

    # ── Откат ──

    def _discard(self, row: dict) -> None:
        try:
            reply = self._call(row, "DELETE", "/package", wait_idle=1800)
            if reply.get("op"):
                self._wait_op(row, "discard", 600)
        except StepError as e:
            logger.warning(f"Discard on {row['id']} failed: {e}")

    @staticmethod
    def _restore_targets(row: dict) -> dict:
        roles = [role for role, step in (("minion", "install"), ("master", "master")) if row["steps"][step] in STARTED]
        return {role: row["from"][role] for role in roles if row["from"].get(role)}

    def _restore(self, row: dict) -> None:
        targets = self._restore_targets(row)
        if targets:
            self._call(row, "POST", "/restore", {"to": targets}, wait_idle=1800)
            self._wait_op(row, "restore", 1800)
            with self.lock:
                if not row["error"]:
                    for step in ("install", "master"):
                        if row["steps"][step] in ("run", "ok"):
                            row["steps"][step] = "back"
                    if row["steps"]["check"] in ("run", "ok"):
                        row["steps"]["check"] = "wait"
                self._save()
        self._discard(row)

    def _rollback(self) -> None:
        self._phase("rollback")
        label = self.rollout["from_label"]
        self._event(f"Общий откат на {label}", "back")
        rows = self._participants()

        def restore(row: dict) -> None:
            if row["lost"]:
                return
            try:
                self._restore(row)
            except BoardLost:
                with self.lock:
                    row["lost"] = True
            except StepError as e:
                with self.lock:
                    row["restore_error"] = str(e)
                self._note_error(f"откат не удался: {e}", row, "rollback")
                self._event(f"«{row['name']}»: откат не удался: {e}", "err")

        with ThreadPoolExecutor(max_workers=max(1, len(rows))) as pool:
            list(pool.map(restore, rows))
        lost = [row for row in rows if row["lost"]]
        failed = [row for row in rows if row.get("restore_error")]
        with self.lock:
            for row in lost + failed:
                self.pending[row["id"]] = {"name": row["name"], "url": row["url"], "master": row["master"], "to": self._restore_targets(row),
                                           "label": label, "failed": bool(row.get("restore_error")), "rollout": self.rollout["id"]}
            write_json(self.pending_file, self.pending)
        if failed:
            names = ", ".join(f"«{row['name']}»" for row in failed)
            self._event(f"Откат не завершён: {names} не вернулись на {label}, служба повторяет возврат", "err")
        if lost:
            names = ", ".join(f"«{row['name']}»" for row in lost)
            self._event(f"Платы в сети возвращены на {label}, {names} вернётся сама, когда появится в сети", "back")
        elif not failed:
            self._event(f"Все платы в сети возвращены на {label}", "back")
        self._phase("rollback_failed" if failed else "rolled_back", True)
        self._ensure_restorer()

    def _ensure_restorer(self) -> None:
        with self.lock:
            if self.pending and not (self.restorer and self.restorer.is_alive()):
                self.restorer = threading.Thread(target=self._restore_pending, daemon=True)
                self.restorer.start()

    def _pending_url(self, device_id: str, item: dict) -> str:
        # Адрес платы мог смениться (DHCP): берётся текущий из реестра, а не записанный при откате.
        # В записях прежних версий признака мастера нет — для них остаётся записанный адрес
        device = next((d for d in self.registry() if d["id"] == device_id), None)
        if device and device["ip"] and "master" in item:
            return self.cfg.board_url(device["ip"], item["master"])
        return item["url"]

    def _restore_pending(self) -> None:
        while True:
            with self.lock:
                items = dict(self.pending)
            if not items:
                return
            for device_id, item in items.items():
                if item.get("retry_at", 0) > time.time():
                    continue
                url = self._pending_url(device_id, item)
                row = {"id": device_id, "url": url}
                try:
                    op = call("GET", url + "/status", timeout=3).get("op") or {}
                    if op.get("state") == "running":
                        continue
                    if item["to"]:
                        call("POST", url + "/restore", {"to": item["to"]}, timeout=15)
                        self._wait_op(row, "restore", 1800)
                    reply = call("DELETE", url + "/package", timeout=15)
                    if reply.get("op"):
                        self._wait_op(row, "discard", 600)
                except (BoardLost, Unreachable) as e:
                    logger.info(f"Pending restore of {device_id} not done yet: {e}")
                    continue
                except (StepError, HttpError) as e:
                    # Плата на связи, но возврат не прошёл: следующая попытка не раньше чем через retry_failed
                    logger.warning(f"Pending restore of {device_id} failed: {e}")
                    with self.lock:
                        item["retry_at"] = time.time() + self.cfg.retry_failed
                        write_json(self.pending_file, self.pending)
                    continue
                with self.lock:
                    self.pending.pop(device_id, None)
                    write_json(self.pending_file, self.pending)
                    # Записи прежних версий без rollout относятся к раскатке, что была текущей при их записи
                    owner = item.get("rollout") or (self.rollout or {}).get("id")
                    rollout = self.rollout if (self.rollout or {}).get("id") == owner else None
                    # Строки другой (более новой) раскатки не трогаются
                    for board in (rollout or {}).get("boards") or []:
                        if board["id"] == device_id:
                            board.update(lost=False, restore_error=None)
                            for step in ("install", "master"):
                                if item.get("failed") and board["steps"] and board["steps"][step] in ("run", "ok"):
                                    board["steps"][step] = "back"
                    left = [other for other in self.pending.values() if other.get("failed") and other.get("rollout") == item.get("rollout")]
                    word = "возвращена" if item.get("failed") else "снова в сети и возвращена"
                    # Запись в журнал — вместе со сменой фазы: экран не должен увидеть «откат завершён» без неё
                    if rollout:
                        self._event(f"«{item['name']}» {word} на {item['label']}", "back")
                    if rollout and rollout["phase"] == "rollback_failed" and not left:
                        rollout["phase"] = "rolled_back"
                    if self.rollout:
                        self._save()
                if not rollout:
                    # Раскатка уже другая: в её журнал чужой возврат не пишется
                    logger.info(f"Pending restore of {device_id} for rollout {owner} done: {word} на {item['label']}")
            time.sleep(self.cfg.poll_every * 10)

    def _resume(self) -> None:
        phase = (self.rollout or {}).get("phase")
        if phase in BUSY:
            def resume() -> None:
                if phase == "delivery":
                    self._parallel(self._discard, self._participants())
                    self._note_error("служба обновления перезапустилась во время доставки")
                    self._event("Служба обновления перезапустилась, доставка прервана, на платах ничего не изменилось", "err")
                    self._phase("failed", True)
                else:
                    if phase != "rollback":
                        self._note_error("служба обновления перезапустилась во время установки")
                    self._event("Служба обновления перезапустилась во время установки" if phase != "rollback"
                                else "Служба обновления перезапустилась во время отката, откат продолжается", "err")
                    self._rollback()

            self.worker = threading.Thread(target=resume, daemon=True)
            self.worker.start()
        elif phase == "done" and self.rollout.get("kind") == "update" and (not self.rollout.get("finish_sent") or self._unfinished()):
            self.worker = threading.Thread(target=self._finish_boards, daemon=True)
            self.worker.start()
        self._ensure_restorer()
        if not (self.worker and self.worker.is_alive()):
            self._ensure_upgrade_watch()
