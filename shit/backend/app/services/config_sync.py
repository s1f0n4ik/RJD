import asyncio
import logging
import time
from typing import Any, Callable, Optional

import httpx

from app.config import settings
from app.services import remote_settings
from app.services.config_store import ConfigStore, digest, get_store
from app.services.devices import MASTER_HEADERS, OWNED_ELSEWHERE, owned_text, registry

logger = logging.getLogger(__name__)


def executor_error(response: httpx.Response) -> str:
    fallback = f"HTTP {response.status_code}"
    try:
        body = response.json()
    except ValueError:
        return fallback
    if not isinstance(body, dict):
        return fallback
    detail = body.get("error") or body.get("detail")
    if isinstance(detail, str):
        return detail[:1500]
    if isinstance(detail, list):
        return "; ".join(".".join(str(part) for part in entry.get("loc", [])) + ": " + str(entry.get("msg", "Invalid value"))
                         for entry in detail if isinstance(entry, dict))[:1500] or fallback
    return fallback


# Отказы media-center словами оператора; незнакомый текст исполнителя остаётся как есть
BOARD_REASONS = {
    OWNED_ELSEWHERE: "плата под другим мастером",
    "recording fragments have not closed": "запись не успела закрыться",
    "camera teardown has not completed": "камеры не остановились",
    "archive index has not flushed": "не записался индекс архива",
    "cannot load camera configuration": "не загрузилась конфигурация камер",
    "module command belongs to another transition": "команда от другого перехода",
    "configuration belongs to another transition": "конфигурация от другого перехода",
    "obsolete configuration hold": "конфигурацию удерживает другой переход",
    "release belongs to another transition": "снятие удержания от другого перехода",
    "transition has already started": "переход уже запущен",
    "start revision does not match applied configuration": "на плате другая ревизия конфигурации",
    "release revision does not match applied configuration": "на плате другая ревизия конфигурации",
    "is not supported by this media-center": "не поддерживается версией платы",
}


def board_reason(response: httpx.Response) -> str:
    text = executor_error(response)
    if text == f"HTTP {response.status_code}":
        return "отказ без пояснения"
    for english, russian in BOARD_REASONS.items():
        text = text.replace(english, russian)
    return text


# Причина сбоя запроса к плате или службе для оператора: без кодов HTTP и адресов
def describe_error(error: Exception) -> str:
    if isinstance(error, httpx.TimeoutException):
        return "нет ответа"
    if isinstance(error, httpx.TransportError):
        return "нет связи"
    if isinstance(error, httpx.HTTPStatusError):
        return board_reason(error.response)
    return str(error)


def _cameras_part(bodies: dict[str, dict[str, Any]], place: str) -> list[dict]:
    return [
        {k: v for k, v in body.items() if k != "place"}
        for _, body in sorted(bodies.get("camera", {}).items())
        if body.get("place") == place
    ]


def _has_module(bodies: dict[str, dict[str, Any]], place: str, module: str) -> bool:
    return module in ((bodies.get("place", {}).get(place) or {}).get("modules") or [])


def _strip_place(body: dict) -> dict:
    return {k: v for k, v in body.items() if k != "place"}


# Слот без поля enabled — работающий, как до появления запуска по слоту
def slot_enabled(body: dict) -> bool:
    return body.get("enabled", True) is not False


# Видеопотоки и слоты своего места; на плату уходят только включённые слоты.
# Конфигурации — только те, что стоят в слотах места (включённых и нет) или в зонах его потоков
def _neural_part(bodies: dict[str, dict[str, Any]], place: str) -> Optional[dict]:
    if not _has_module(bodies, place, "neural"):
        return None
    streams = {key: body for key, body in sorted(bodies.get("video_stream", {}).items()) if body.get("place") == place}
    slots = [body for _, body in sorted(bodies.get("neural_slot", {}).items()) if body.get("place") == place]
    used = {slot.get("config_id") for slot in slots}
    for stream in streams.values():
        used |= set(stream.get("zones") or {}) | {stream.get("config_id")}
    return {
        "configurations": {key: body for key, body in sorted(bodies.get("neural_config", {}).items()) if key in used},
        "streams": {key: _strip_place(body) for key, body in streams.items()},
        "slots": [{k: v for k, v in body.items() if k not in ("place", "enabled")} for body in slots if slot_enabled(body)],
    }


def _surround_part(bodies: dict[str, dict[str, Any]], place: str) -> Optional[dict]:
    if not _has_module(bodies, place, "birdview"):
        return None

    def mine(kind: str) -> dict:
        return {key: _strip_place(body) for key, body in sorted(bodies.get(kind, {}).items()) if body.get("place") == place}

    return {
        "calibrations": mine("calibration"),
        "links": mine("correction_link"),
        "presets": mine("preset"),
        "projections": mine("projection"),
        "output": bodies.get("surround_output", {}).get(place) or {"active": None, "configs": {}},
    }


# Список ICE из настроек удалённого доступа; без списка части нет и ревизия прежняя. Строка ретранслятора мастера — с адресом
# мастера, с которого он видит IP этой платы (у самого мастера — его адрес в той же сети)
def _webrtc_part(bodies: dict[str, dict[str, Any]], place: str) -> Optional[dict]:
    # Старый media-center части webrtc не знает и отвергает весь пакет: ему её нет
    parts = registry.config_parts(place)
    if parts is not None and "webrtc" not in parts:
        return None
    device = registry.get(place)
    relay_host = remote_settings.local_address(device["ip"]) if device and device.get("ip") else None
    servers = remote_settings.ice_servers(relay_host)
    return {"ice_servers": servers} if servers else None


# Части пакета платы по порядку применения: имя → сборщик из тел действующей конфигурации и места
PART_BUILDERS: dict[str, Callable[[dict[str, dict[str, Any]], str], Any]] = {
    "cameras": _cameras_part,
    "neural": _neural_part,
    "surround": _surround_part,
    "webrtc": _webrtc_part,
}
# Пауза перед повтором той же ревизии после ошибки
RETRY_AFTER_S = 60.0


def _asset_shas(part: Any) -> set[str]:
    found: set[str] = set()
    if isinstance(part, dict):
        for name, sha in (part.get("_assets") or {}).items():
            if sha:
                found.add(sha)
        for value in part.values():
            found |= _asset_shas(value)
    elif isinstance(part, list):
        for value in part:
            found |= _asset_shas(value)
    return found


# Пакет платы места из тел действующей конфигурации
def place_package(bodies: dict[str, dict[str, Any]], place: str) -> dict:
    parts = {name: build(bodies, place) for name, build in PART_BUILDERS.items()}
    parts = {name: part for name, part in parts.items() if part is not None}
    assets = sorted(_asset_shas(parts))
    return {"revision": digest({"parts": parts, "assets": assets}), "parts": parts, "assets": assets}


def build_packages(store: ConfigStore, profile_id: Optional[str] = None) -> dict[str, dict]:
    eff = store.effective(profile_id)
    if not eff["profile"]:
        return {}
    bodies = {kind: {key: e["body"] for key, e in items.items()} for kind, items in eff["entities"].items()}
    # Место — устройство профиля: ключ места и есть id устройства; отсутствующему пакет не нужен
    return {
        place: {"place": place, "package": place_package(bodies, place)}
        for place, body in bodies.get("place", {}).items() if not body.get("missing")
    }


def build_service_packages(store: ConfigStore, profile_id: Optional[str] = None) -> dict[str, dict]:
    effective = store.effective(profile_id)
    if not effective["profile"]:
        return {}
    bodies = {kind: {key: entry["body"] for key, entry in entries.items()} for kind, entries in effective["entities"].items()}
    machine = bodies.get("machine", {}).get("settings", {})
    active = machine.get("active_integration") or ""
    # Пояс один на машину: он в карточке машины, а не в профиле
    offset = store.machine_card()["tz_offset_min"]
    if type(offset) is not int or not -720 <= offset <= 840:
        raise ValueError("tz_offset_min must be an integer in -720..840")
    detection = {"active": active, "rules": bodies.get("rules", {})}
    # Раскладка камер профиля: мастеру — только склейки; нет раскладки — пакет прежний
    layout = bodies.get("camera_layout", {}).get("main")
    if isinstance(layout, dict):
        detection["layout"] = {"links": layout.get("links") or []}
    source = {"gateway": {"active": active, "integrations": bodies.get("integration", {}), "time": {"tz_offset_min": offset}},
              "detection": detection}
    return {name: {"revision": digest(body), **body} for name, body in source.items()}


class ConfigSync:
    def __init__(self):
        self._status: dict[str, dict] = {}
        # Идущая отправка устройства: повторная отправка ждёт её, а не пропадает
        self._inflight: dict[str, asyncio.Future] = {}
        self._client: Optional[httpx.AsyncClient] = None
        self._task: Optional[asyncio.Task] = None

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=3.0), headers=MASTER_HEADERS)
        return self._client

    async def close(self) -> None:
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        if self._client:
            await self._client.aclose()

    # Статус забытой платы не показывается: её доставка больше не ведётся
    def status(self) -> list[dict]:
        for device_id in [key for key in self._status if key not in ("gateway", "detection") and not registry.get(key)]:
            self._status.pop(device_id, None)
        return list(self._status.values())

    def start(self) -> None:
        self._task = asyncio.create_task(self._poll_services())

    async def _poll_services(self) -> None:
        while True:
            try:
                await self.push_services(False)
            except Exception:
                logger.exception("Service configuration polling failed")
            await asyncio.sleep(5)

    async def push_services(self, retry: bool = True) -> None:
        transition = get_store().profile_transition()
        if transition and transition["phase"] != "complete":
            return
        for name, package in build_service_packages(get_store()).items():
            base = (settings.GATEWAY_URL if name == "gateway" else settings.DETECTION_URL).rstrip("/")
            if name in self._inflight:
                continue
            try:
                response = await self.client.get(base + "/runtime")
                response.raise_for_status()
                runtime = response.json().get("data", response.json())
                applied = runtime.get("revision", "")
            except Exception as error:
                self._status[name] = {"device_id": name, "place": name, "expected": package["revision"],
                                      "state": "error", "error": str(error)}
                continue
            current = get_store().profile_transition()
            if (current or {}).get("id") != (transition or {}).get("id") or (current and current["phase"] != "complete"):
                return
            push = self._prepare({"id": name, "base": base}, {"place": name, "package": package}, applied, retry)
            if push:
                await push

    def on_polled(self, device: dict, info: dict) -> None:
        transition = get_store().profile_transition()
        if transition and transition["phase"] != "complete":
            return
        try:
            packages = build_packages(get_store())
        except Exception as e:
            logger.error(f"Config package build failed: {e}")
            return
        push = self._prepare(device, packages.get(device["id"]), info.get("config_revision") or "", retry=False)
        if push:
            asyncio.ensure_future(push)

    async def push_now(self) -> list[dict]:
        transition = get_store().profile_transition()
        if transition and transition["phase"] == "repairing":
            return []
        if transition and transition["phase"] != "complete":
            raise RuntimeError("A profile transition is in progress")
        packages = build_packages(get_store())
        pushes = []
        for device_id, entry in packages.items():
            device = registry.get(device_id)
            if not device:
                continue
            applied = self._status.get(device_id, {}).get("applied", "")
            push = self._prepare(device, entry, applied, retry=True)
            if push:
                pushes.append(push)
        await asyncio.gather(*pushes)
        await self.push_services()
        return [self._status[d] for d in (*packages, "gateway", "detection") if d in self._status]

    # Отправка сразу после правки; ошибка — только у устройства на связи
    async def push_checked(self) -> Optional[str]:
        for status in await self.push_now():
            device = registry.snapshot_one(status["device_id"]) or {}
            if status.get("state") == "error" and (status["device_id"] in ("gateway", "detection") or device.get("status") == "online"):
                return status.get("error") or "unknown error"
        return None

    def _prepare(self, device: dict, entry: Optional[dict], applied: str, retry: bool):
        transition = get_store().profile_transition()
        if transition and transition["phase"] != "complete":
            return None
        if not entry:
            self._status.pop(device["id"], None)
            return None
        expected = entry["package"]["revision"]
        status = self._status.setdefault(device["id"], {"device_id": device["id"]})
        status.update({"place": entry["place"], "expected": expected, "applied": applied})
        # Плате под другим мастером конфигурация не шлётся: место профиля показывается ошибкой
        if registry.is_foreign(device["id"]):
            status.update({"state": "error", "error": owned_text(registry.owner(device["id"]))})
            return None
        if applied == expected:
            status.update({"state": "ok", "error": None})
            return None
        running = self._inflight.get(device["id"])
        if running:
            # Правка во время отправки: дождаться её и отправить свежую ревизию; опрос просто придёт ещё раз
            return self._after(running, device) if retry else None
        recent_failure = status.get("failed_revision") == expected and time.time() - status.get("failed_at", 0) < RETRY_AFTER_S
        if recent_failure and not retry:
            return None
        task = asyncio.ensure_future(self._push(device, entry["package"], status))
        self._inflight[device["id"]] = task
        return task

    async def _after(self, running: asyncio.Future, device: dict) -> None:
        await asyncio.shield(running)
        if "base" in device:
            # Пакет службы мастера собирает push_services
            await self.push_services()
            return
        push = self._prepare(device, build_packages(get_store()).get(device["id"]), self._status.get(device["id"], {}).get("applied", ""), retry=True)
        if push:
            await push

    async def _push(self, device: dict, package: dict, status: dict) -> None:
        base = device["base"] if "base" in device else f"http://{device['ip']}:{settings.DEVICE_MC_PORT}"
        status.update({"state": "pending", "error": None})
        try:
            transition = get_store().profile_transition()
            delivered = {**package, "transition_id": transition["id"]} if transition else package
            response = await self.client.put(f"{base}/config", json=delivered)
            if response.status_code == 409:
                for sha in response.json().get("missing_assets", []):
                    with open(get_store().asset_path(sha), "rb") as f:
                        upload = await self.client.put(
                            f"{base}/config/assets", params={"sha256": sha}, content=f.read()
                        )
                    upload.raise_for_status()
                response = await self.client.put(f"{base}/config", json=delivered)
            if response.status_code != 200:
                raise RuntimeError(board_reason(response))
            status.update({"state": "ok", "applied": package["revision"], "at": time.time()})
            status.pop("failed_revision", None)
            status.pop("failed_at", None)
            logger.info(f"Config {package['revision']} applied on {device['id']}")
        except Exception as e:
            status.update({
                "state": "error", "error": describe_error(e), "at": time.time(),
                "failed_revision": package["revision"], "failed_at": time.time(),
            })
            logger.error(f"Config push to {device['id']} failed: {e}")
        finally:
            self._inflight.pop(device["id"], None)


sync = ConfigSync()
