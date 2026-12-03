import asyncio
import copy
import logging
import time
import uuid
from typing import Callable

import httpx

from app.config import settings
from app.services.config_store import ConfigError, ConfigStore, get_store
from app.services.config_sync import board_reason as _reason, build_packages, build_service_packages, describe_error as _describe, executor_error, sync
from app.services.devices import MASTER_HEADERS, OWNED_ELSEWHERE, registry

logger = logging.getLogger(__name__)
BOARD_MODULES = {"cameras": "/camera", "neural": "/neural", "surround": "/linker"}
# Части конфигурации платы без своего модуля: известны мастеру, в остановке не участвуют
BOARD_CONFIG_PARTS = {"webrtc"}
# Сколько раз подряд повторять загрузку, которую исполнитель отверг
MAX_LOAD_REJECTIONS = 3


class LoadRejected(RuntimeError):
    pass


# Плата под другим мастером: переход её не останавливает, не загружает и не запускает
class ForeignSkip(Exception):
    pass


def _check_foreign(response: httpx.Response) -> None:
    if response.status_code == 403 and OWNED_ELSEWHERE in executor_error(response):
        raise ForeignSkip(executor_error(response))


# Тексты перехода видит оператор: участники, шаги и отказы исполнителей — по-русски, без кодов HTTP
SERVICE_NAMES = {"gateway": "Шлюз", "detection": "Детекция"}
MODULE_NAMES = {"cameras": "камеры", "neural": "техзрение", "surround": "система 360"}
STEP_NAMES = {"stop": "остановка", "load": "загрузка", "start": "запуск"}


def _participant(item: dict) -> str:
    if item["id"] in SERVICE_NAMES:
        return SERVICE_NAMES[item["id"]]
    return f"Плата {item.get('name') or (registry.get(item['id']) or {}).get('name') or item['id']}"


class ProfileLifecycle:
    def __init__(self, store: Callable[[], ConfigStore] = get_store):
        self._store = store
        self._lock = asyncio.Lock()
        self._task: asyncio.Task | None = None
        self._wake = asyncio.Event()
        self._client: httpx.AsyncClient | None = None

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(180, connect=3), headers=MASTER_HEADERS)
        return self._client

    def status(self) -> dict | None:
        state = self._store().profile_transition()
        if not state:
            return None
        return {key: state.get(key) for key in ("id", "profile_id", "previous_profile_id", "previous_profile_name", "phase", "mode", "error", "updated")} | {
            "participants": [{key: item.get(key) for key in ("id", "stopped", "loaded", "started", "error")} for item in state["participants"]],
        }

    def _save(self, state: dict) -> None:
        state["updated"] = time.time()
        self._store().save_profile_transition(state)

    def _participants(self, profile_id: str, previous: dict, known: dict[str, dict]) -> list[dict]:
        store = self._store()
        target = build_packages(store, profile_id)
        result = []
        for device_id in sorted(previous.keys() | target.keys()):
            # Устройство, убранное правкой перехода, останавливается по прежнему адресу
            device = registry.get(device_id) or known.get(device_id)
            if not device:
                raise ConfigError(f"Устройство {device_id} не зарегистрировано")
            entry = target.get(device_id)
            package = entry["package"] if entry else None
            modules = ["cameras"] if entry else []
            base = f"http://{device['ip']}:{settings.DEVICE_MC_PORT}"
            # Чужую плату переход пропускает: её пакет не проверяется и свои платы не держит
            if registry.is_foreign(device_id):
                result.append({"id": device_id, "name": device.get("name"), "base": base, "package": package,
                               "modules": modules, "foreign": True})
                continue
            for key, projection in ((package or {}).get("parts", {}).get("surround") or {}).get("projections", {}).items():
                if not projection.get("preset"):
                    raise ConfigError(f"У проекции {key} нет пресета: плата не примет такой пакет 360, экспортируйте проекцию заново или уберите её")
            if package:
                modules += [name for name in ("neural", "surround") if name in package["parts"]]
            result.append({"id": device_id, "name": device.get("name"), "base": base, "package": package, "modules": modules})
        for name, package in build_service_packages(store, profile_id).items():
            if package["active"] and package["active"] not in store.effective(profile_id)["entities"].get("integration", {}):
                raise ConfigError(f"Активной интеграции {package['active']} нет в профиле")
            base = settings.GATEWAY_URL if name == "gateway" else settings.DETECTION_URL
            result.append({"id": name, "base": base.rstrip("/"), "package": package,
                           "modules": [name] if package["active"] else []})
        return result

    async def switch(self, profile_id: str, integration_id: str | None = None, edit: Callable[[], None] | None = None,
                     expected_transition_id: str | None = None) -> dict:
        async with self._lock:
            store = self._store()
            current = store.profile_transition()
            recovering = bool(current and current["phase"] != "complete" and (current["phase"] == "repairing" or current.get("error")))
            if expected_transition_id and (not current or current["id"] != expected_transition_id or not recovering):
                raise ConfigError("Сбойный переход профиля уже сменился, обновите страницу")
            if current and current["phase"] != "complete" and not recovering:
                if current["profile_id"] != profile_id or edit or integration_id is not None:
                    raise ConfigError("Уже идёт другой переход профиля")
                return self.status()
            # Правка после сбоя — только явным перезапуском сбойного перехода (откат изменений, удаление устройства) или при исправлении
            if recovering and (edit or integration_id is not None) and not store.is_repairing(profile_id) and not expected_transition_id:
                raise ConfigError("Профиль не загрузился: перезагрузите его или откатите изменения")
            if sync._inflight:
                raise ConfigError("Ещё идёт доставка конфигурации на устройства")
            store.profile(profile_id)
            with store.transaction():
                previous = build_packages(store) if store.active_profile() and not recovering else {}
                known = {device_id: registry.get(device_id) for device_id in previous if registry.get(device_id)}
                previous_profile_id = current.get("previous_profile_id") if recovering else store.active_profile()
                previous_profile_name = current.get("previous_profile_name") if recovering else (
                    store.profile(previous_profile_id)["name"] if previous_profile_id else None)
                if edit and recovering:
                    with store.unlocked(profile_id):
                        edit()
                elif edit:
                    edit()
                if integration_id is not None:
                    entities = store.effective(profile_id)["entities"]
                    if integration_id not in entities.get("integration", {}):
                        raise ConfigError(f"Неизвестная интеграция {integration_id}")
                    machine = copy.deepcopy(entities.get("machine", {}).get("settings", {}).get("body") or {})
                    machine["active_integration"] = integration_id
                    store.put(profile_id, "machine", "settings", machine)
                try:
                    participants = self._participants(profile_id, previous, known)
                except (AttributeError, KeyError, TypeError, ValueError) as error:
                    raise ConfigError(f"Не удалось собрать пакеты конфигурации: {error}") from error
                if recovering:
                    included = {item["id"] for item in participants}
                    participants.extend({"id": item["id"], "name": item.get("name"), "base": item["base"], "package": None, "modules": []}
                                        for item in current["participants"] if item["id"] not in included)
                state = {"id": uuid.uuid4().hex, "profile_id": profile_id, "phase": "stopping", "mode": "switch", "error": None,
                         "previous_profile_id": previous_profile_id, "previous_profile_name": previous_profile_name,
                         "participants": [{**item, "stopped": False, "loaded": False, "started": False, "error": None}
                                          for item in participants]}
                self._save(state)
        self._wake.set()
        return self.status()

    async def repair(self, transition_id: str) -> dict:
        async with self._lock:
            current = self._store().profile_transition()
            if not current or current["id"] != transition_id or current["phase"] == "complete":
                raise ConfigError("Сбойный переход профиля уже сменился, обновите страницу")
            if current.get("mode") == "repair":
                return self.status()
            if not current.get("error"):
                raise ConfigError("Переход профиля не завершился сбоем")
            state = copy.deepcopy(current)
            state.update(id=uuid.uuid4().hex, phase="stopping", mode="repair", error=None, rejections=0)
            for item in state["participants"]:
                item.update(stopped=False, loaded=False, started=False, error=None)
                # Вернувшаяся своему мастеру плата снова проходит все шаги
                item.pop("foreign", None)
            self._save(state)
        self._wake.set()
        return self.status()

    # «Откатить изменения»: несохранённые правки цели сбойного перехода отбрасываются, профиль загружается с выбранной версии;
    # платы, которые ушли из профиля вместе с правками, останавливаются тем же переходом
    async def discard(self, transition_id: str) -> dict:
        current = self._store().profile_transition()
        if not current or current["id"] != transition_id:
            raise ConfigError("Сбойный переход профиля уже сменился, обновите страницу")
        store, target = self._store(), current["profile_id"]
        return await self.switch(target, edit=lambda: store.rollback(target, store.profile(target)["version_id"]),
                                 expected_transition_id=transition_id)

    async def retry(self, transition_id: str, profile_id: str | None = None) -> dict:
        current = self._store().profile_transition()
        if not current:
            raise ConfigError("Нет перехода профиля для восстановления")
        return await self.switch(profile_id or current["profile_id"], expected_transition_id=transition_id)

    # Плата, которую профиль не использует, стоит в удержании: остановка только её, остальные платы и службы не трогаются
    async def stop_board(self, device_id: str) -> None:
        device = registry.get(device_id)
        if not device:
            raise ConfigError(f"Устройство {device_id} не зарегистрировано")
        async with self._lock:
            current = self._store().profile_transition()
            if current and current["phase"] != "complete":
                raise ConfigError("Уже идёт другой переход профиля")
            item = {"id": device_id, "name": device.get("name"), "base": f"http://{device['ip']}:{settings.DEVICE_MC_PORT}",
                    "package": None, "modules": []}
            await self._step(item, "stop", self._board_command({"id": uuid.uuid4().hex}, item, "stop"))

    # Ошибка шага называет участника и шаг; отказ загрузки остаётся LoadRejected для счёта повторов
    async def _step(self, item: dict, action: str, step) -> None:
        try:
            if item.get("foreign") or (item["id"] not in SERVICE_NAMES and registry.is_foreign(item["id"])):
                step.close()
                raise ForeignSkip(OWNED_ELSEWHERE)
            await step
        except ForeignSkip as error:
            # Отметка в участнике: загрузка и запуск этой платы тоже пропускаются
            item["foreign"] = True
            logger.warning("Board %s belongs to another master, skipped in %s: %s", item["id"], action, error)
        except Exception as error:
            kind = LoadRejected if isinstance(error, LoadRejected) else RuntimeError
            raise kind(f"{_participant(item)}, {STEP_NAMES[action]}: {_describe(error)}") from error

    async def _command(self, state: dict, item: dict, action: str) -> None:
        if item["id"] not in ("gateway", "detection"):
            await self._board_command(state, item, action)
            return
        body = {"transition_id": state["id"], "action": action, "modules": item["modules"],
                "revision": (item["package"] or {}).get("revision", "")}
        if action == "stop":
            current = await self.client.get(item["base"] + "/runtime")
            current.raise_for_status()
            current = current.json().get("data", current.json())
            body["previous_transition_id"] = current.get("transition_id", "")
        response = await self.client.put(item["base"] + "/runtime", json=body)
        if response.is_error:
            raise RuntimeError(_reason(response))
        result = response.json().get("data", response.json())
        expected = "stopped" if action == "stop" else "running"
        if result.get("transition_id") != state["id"] or result.get("state") != expected:
            raise RuntimeError("нет подтверждения")
        if action == "start" and item["package"] and result.get("revision") != item["package"]["revision"]:
            raise RuntimeError("запущена другая ревизия конфигурации")

    async def _board_command(self, state: dict, item: dict, action: str) -> None:
        response = await self.client.get(item["base"] + "/config/hold")
        response.raise_for_status()
        current = response.json()["data"]
        revision = (item["package"] or {}).get("revision", "")
        body = {"transition_id": state["id"], "revision": revision}
        errors = []
        if action == "stop":
            try:
                response = await self.client.put(item["base"] + "/config/hold", json={
                    **body, "held": True, "previous_transition_id": current["transition_id"]})
                _check_foreign(response)
                if response.is_error:
                    raise RuntimeError(_reason(response))
                if response.json()["data"].get("transition_id") != state["id"] or response.json()["data"].get("held") is not True:
                    raise RuntimeError("нет подтверждения")
            except ForeignSkip:
                raise
            except Exception as error:
                errors.append(f"удержание конфигурации: {_describe(error)}")
            unknown = [module for module in current["available"] if module not in BOARD_MODULES and module not in BOARD_CONFIG_PARTS]
            if unknown:
                logger.warning("Board %s reports modules the master does not know, ignored in transition %s: %s",
                               item["id"], state["id"], ", ".join(unknown))
            modules = [module for module in current["available"] if module in BOARD_MODULES]
            if "cameras" not in modules:
                errors.append("на плате нет модуля камер")
        else:
            if current["transition_id"] != state["id"] or current["revision"] != revision:
                raise RuntimeError("на плате конфигурация другого перехода")
            if not current["held"]:
                if current["modules"] != item["modules"]:
                    raise RuntimeError("запущены не те модули")
                return
            modules = item["modules"]
        order = list(BOARD_MODULES) if action == "start" else list(reversed(BOARD_MODULES))
        for module in order:
            if module not in modules:
                continue
            try:
                response = await self.client.post(item["base"] + BOARD_MODULES[module] + "/" + action, json=body)
                _check_foreign(response)
                if response.is_error:
                    raise RuntimeError(_reason(response))
                result = response.json()["data"]
                expected = "running" if action == "start" else "stopped"
                if result.get("transition_id") != state["id"] or result.get("state") != expected:
                    raise RuntimeError("нет подтверждения")
                if action == "start" and result.get("revision") != revision:
                    raise RuntimeError("запущена другая ревизия конфигурации")
            except ForeignSkip:
                raise
            except Exception as error:
                errors.append(f"{MODULE_NAMES[module]}: {_describe(error)}")
                if action == "start":
                    break
        if errors:
            raise RuntimeError("; ".join(errors))
        if action == "start":
            response = await self.client.put(item["base"] + "/config/hold", json={**body, "held": False, "modules": modules})
            _check_foreign(response)
            if response.is_error:
                raise RuntimeError(f"снятие удержания: {_reason(response)}")
            result = response.json()["data"]
            if result.get("transition_id") != state["id"] or result.get("held") is not False or result.get("revision") != revision:
                raise RuntimeError("снятие удержания: нет подтверждения")

    async def _load(self, state: dict, item: dict) -> None:
        if not item["package"]:
            return
        body = {**item["package"], "transition_id": state["id"]}
        response = await self.client.put(item["base"] + "/config", json=body)
        if response.status_code == 409:
            for sha in response.json().get("missing_assets", []):
                with self._store().asset_path(sha).open("rb") as source:
                    uploaded = await self.client.put(item["base"] + "/config/assets", params={"sha256": sha}, content=source.read())
                uploaded.raise_for_status()
            response = await self.client.put(item["base"] + "/config", json=body)
        _check_foreign(response)
        if response.is_error:
            raise LoadRejected(_reason(response))
        service = item["id"] in ("gateway", "detection")
        confirmed = await self.client.get(item["base"] + ("/runtime" if service else "/config/hold"))
        confirmed.raise_for_status()
        result = confirmed.json().get("data", confirmed.json())
        stopped = result.get("state") == "stopped" if service else result.get("held") is True
        if not stopped or result.get("transition_id") != state["id"] or result.get("revision") != body["revision"]:
            raise RuntimeError("нет подтверждения, что конфигурация загружена при остановленных модулях")

    async def advance(self) -> None:
        async with self._lock:
            state = self._store().profile_transition()
            if not state or state["phase"] in ("complete", "repairing") or state.get("rejections", 0) >= MAX_LOAD_REJECTIONS:
                return
            try:
                if state["phase"] == "stopping":
                    async def stop(item):
                        if item["stopped"]:
                            return
                        try:
                            await self._step(item, "stop", self._command(state, item, "stop"))
                            item.update(stopped=True, error=None)
                        except Exception as error:
                            item["error"] = str(error)
                    await asyncio.gather(*(stop(item) for item in state["participants"]))
                    if not all(item["stopped"] for item in state["participants"]):
                        raise RuntimeError("Не все участники остановились — " + "; ".join(
                            item["error"] for item in state["participants"] if not item["stopped"] and item["error"]))
                    if state.get("mode") == "repair":
                        with self._store().transaction():
                            self._store().set_active(state["profile_id"])
                            state.update(phase="repairing", error=None)
                            self._save(state)
                        return
                    state["phase"] = "loading"
                    self._save(state)
                if state["phase"] == "loading":
                    self._store().set_active(state["profile_id"])
                    for item in state["participants"]:
                        if not item["loaded"]:
                            await self._step(item, "load", self._load(state, item))
                            item.update(loaded=True, error=None)
                            self._save(state)
                    state["phase"] = "starting"
                    self._save(state)
                if state["phase"] == "starting":
                    order = {"gateway": 0, "detection": 1}
                    for item in sorted(state["participants"], key=lambda item: order.get(item["id"], 2)):
                        if not item["started"]:
                            if item["modules"]:
                                await self._step(item, "start", self._command(state, item, "start"))
                            item.update(started=True, error=None)
                            self._save(state)
                    state["phase"] = "complete"
                state["error"] = None
            except Exception as error:
                state["error"] = _describe(error)
                if isinstance(error, LoadRejected):
                    state["rejections"] = state.get("rejections", 0) + 1
                    if state["rejections"] >= MAX_LOAD_REJECTIONS:
                        state["error"] += f" (повторы остановлены после {state['rejections']} отказов)"
                logger.error("Profile transition %s failed in %s: %s", state["id"], state["phase"], error)
            self._save(state)

    def start(self) -> None:
        self._task = asyncio.create_task(self._run())

    async def _run(self) -> None:
        while True:
            try:
                await self.advance()
            except Exception:
                logger.exception("Profile transition recovery failed")
            try:
                await asyncio.wait_for(self._wake.wait(), 5)
            except asyncio.TimeoutError:
                pass
            self._wake.clear()

    async def close(self) -> None:
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        if self._client:
            await self._client.aclose()


lifecycle = ProfileLifecycle()
