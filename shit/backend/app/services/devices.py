"""Реестр устройств (media-center'ов) и их фоновый опрос.

Устройство — одноплатник с media-center на порту 7777; его паспорт и
телеметрию отдаёт ручка GET /system/info. Реестр хранится в devices.json
на bind-mount томе и переживает пересборку контейнеров.
"""

import asyncio
import ipaddress
import json
import logging
import socket
import time
from pathlib import Path
from typing import Any, Callable, Optional

import httpx

from app.config import settings

logger = logging.getLogger(__name__)

# Слоты таблицы маршрутизации: устройство по умолчанию для модуля или для новых камер
MODULE_SLOTS = ("birdview", "neural", "krsps")
ROUTING_SLOTS = MODULE_SLOTS + ("cameras",)

EMPTY_ROUTING: dict[str, Any] = {slot: None for slot in ROUTING_SLOTS}

# Столько опросов подряд без ответа — и устройство считается не в сети
OFFLINE_AFTER_FAILURES = 2


class DeviceRegistry:
    """Список известных устройств + runtime-состояние (телеметрия, кэш камер)."""

    def __init__(self, path: str):
        self._path = Path(path)
        self._lock = asyncio.Lock()
        self._devices: dict[str, dict] = {}
        self._routing: dict[str, Any] = json.loads(json.dumps(EMPTY_ROUTING))
        # Runtime-состояние не сохраняется на диск
        self._state: dict[str, dict] = {}
        self._poll_task: Optional[asyncio.Task] = None
        self._client: Optional[httpx.AsyncClient] = None
        # Подписчики успешного опроса: (устройство, ответ /system/info)
        self._listeners: list[Callable[[dict, dict], None]] = []
        self._load()

    # ── Персистентность ──

    def _load(self) -> None:
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
            self._devices = {d["id"]: d for d in raw.get("devices", [])}
            stored = raw.get("routing", {})
            self._routing = {slot: stored.get(slot) for slot in ROUTING_SLOTS}
            # Слоты, которых не было в старом файле, заполняются по известным устройствам
            for device in self._devices.values():
                self._autofill_routing(device)
            logger.info(f"Loaded {len(self._devices)} devices from {self._path}")
        except FileNotFoundError:
            logger.info(f"No devices file at {self._path}, starting empty")
        except Exception as e:
            logger.error(f"Failed to load {self._path}: {e}")

    def _save(self) -> None:
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            payload = {"devices": list(self._devices.values()), "routing": self._routing}
            tmp = self._path.with_suffix(".tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(self._path)
        except Exception as e:
            logger.error(f"Failed to save {self._path}: {e}")

    # ── HTTP-клиент ──

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=2.0))
        return self._client

    async def close(self) -> None:
        if self._poll_task:
            self._poll_task.cancel()
        if self._client:
            await self._client.aclose()

    # ── CRUD устройств ──

    def get(self, device_id: str) -> Optional[dict]:
        return self._devices.get(device_id)

    # Устройства системы: из них строятся места профилей
    def devices(self) -> list[dict]:
        return list(self._devices.values())

    async def add(self, device_id: str, ip: str, name: str, modules: list[str]) -> dict:
        async with self._lock:
            device = {"id": device_id, "ip": ip, "name": name, "modules": modules}
            self._devices[device_id] = device
            self._autofill_routing(device)
            self._save()
        # Первый опрос сразу, чтобы UI не ждал цикла поллера
        await self._poll_device(device)
        return device

    async def rename(self, device_id: str, name: str) -> Optional[dict]:
        async with self._lock:
            device = self._devices.get(device_id)
            if not device:
                return None
            device["name"] = name
            self._save()
            return device

    async def remove(self, device_id: str) -> bool:
        async with self._lock:
            return self.forget(device_id)

    # Удаление без ожидания: внутри перехода профиля, между остановкой и загрузкой
    def forget(self, device_id: str) -> bool:
        if device_id not in self._devices:
            return False
        del self._devices[device_id]
        self._state.pop(device_id, None)
        # Ссылки маршрутов на удалённое устройство очищаются
        for slot in ROUTING_SLOTS:
            if self._routing.get(slot) == device_id:
                self._routing[slot] = None
        self._save()
        return True

    # ── Таблица маршрутизации ──

    def get_routing(self) -> dict:
        return self._routing

    async def set_routing(self, routing: dict) -> dict:
        async with self._lock:
            self._routing = {slot: routing.get(slot) for slot in ROUTING_SLOTS}
            self._save()
            return self._routing

    def _autofill_routing(self, device: dict) -> None:
        """Пустые слоты заполняются по модулям устройства; занятые не трогаем."""
        modules = device.get("modules", [])

        for slot in MODULE_SLOTS:
            if slot in modules and not self._routing.get(slot):
                self._routing[slot] = device["id"]
        # Камеры создаёт любое устройство: ядро media-center
        if not self._routing.get("cameras"):
            self._routing["cameras"] = device["id"]

    def device_for_module(self, module: str) -> Optional[dict]:
        device_id = self._routing.get(module)
        return self._devices.get(device_id) if device_id else None

    # ── Snapshot для UI ──

    def snapshot(self) -> list[dict]:
        result = []
        for device in self._devices.values():
            state = self._state.get(device["id"], {})
            result.append({
                **device,
                "status": state.get("status", "unknown"),
                "last_seen": state.get("last_seen"),
                "telemetry": state.get("telemetry"),
                "ping_ms": state.get("ping_ms"),
                "net_rx_bps": state.get("net_rx_bps"),
                "net_tx_bps": state.get("net_tx_bps"),
            })
        return result

    def snapshot_one(self, device_id: str) -> Optional[dict]:
        device = self._devices.get(device_id)
        if not device:
            return None
        return next((d for d in self.snapshot() if d["id"] == device_id), None)

    def cached_camera_data(self, device_id: str) -> dict:
        """Форма как у GET /camera: {"cameras": {id: {...}}, "virtual": [...]}."""
        return self._state.get(device_id, {}).get("camera_data", {})

    # ── Фоновый опрос ──

    def start_polling(self) -> None:
        if not self._poll_task:
            self._poll_task = asyncio.create_task(self._poll_loop())

    def add_listener(self, listener: Callable[[dict, dict], None]) -> None:
        self._listeners.append(listener)

    async def _poll_loop(self) -> None:
        while True:
            try:
                devices = list(self._devices.values())
                if devices:
                    await asyncio.gather(*(self._poll_device(d) for d in devices))
            except Exception as e:
                logger.error(f"Device poll loop error: {e}")
            await asyncio.sleep(settings.DEVICE_POLL_INTERVAL)

    async def _poll_device(self, device: dict) -> None:
        state = self._state.setdefault(device["id"], {})
        base = f"http://{device['ip']}:{settings.DEVICE_MC_PORT}"
        try:
            started = time.monotonic()
            response = await self.client.get(f"{base}/system/info")
            response.raise_for_status()
            info = response.json().get("data", {})

            state["status"] = "online"
            state["failures"] = 0
            state["last_seen"] = time.time()
            state["telemetry"] = info
            # Пинг — RTT опроса ручки: отражает доступность именно сервиса
            state["ping_ms"] = round((time.monotonic() - started) * 1000, 1)
            self._update_net_rates(state, info)

            # Набор модулей мог смениться при перезапуске media-center
            modules = info.get("modules")
            if isinstance(modules, list) and modules != device.get("modules"):
                device["modules"] = modules
                self._save()

            for listener in self._listeners:
                try:
                    listener(device, info)
                except Exception as e:
                    logger.error(f"Poll listener failed for {device['id']}: {e}")

            await self._refresh_cameras(device, base)
        except Exception:
            state["failures"] = state.get("failures", 0) + 1
            if state["failures"] >= OFFLINE_AFTER_FAILURES:
                state["status"] = "offline"
                # Скорость по счётчикам до простоя ничего не говорит о возвращении платы
                state.pop("_net_prev", None)
                state["net_rx_bps"] = None
                state["net_tx_bps"] = None

    @staticmethod
    def _update_net_rates(state: dict, info: dict) -> None:
        """Скорость сети по дельте кумулятивных счётчиков между опросами."""
        rx = sum(i.get("rx_bytes", 0) for i in info.get("network", []))
        tx = sum(i.get("tx_bytes", 0) for i in info.get("network", []))
        now = time.monotonic()

        prev = state.get("_net_prev")
        if prev:
            dt = now - prev["t"]
            # Счётчики сбрасываются при ребуте устройства — отрицательные дельты глушим
            if dt > 0 and rx >= prev["rx"] and tx >= prev["tx"]:
                state["net_rx_bps"] = round((rx - prev["rx"]) / dt)
                state["net_tx_bps"] = round((tx - prev["tx"]) / dt)
            else:
                state["net_rx_bps"] = None
                state["net_tx_bps"] = None
        state["_net_prev"] = {"t": now, "rx": rx, "tx": tx}

    async def _refresh_cameras(self, device: dict, base: str) -> None:
        """Кэш камер: отдаётся для offline-устройств и как fallback агрегации."""
        try:
            response = await self.client.get(f"{base}/camera")
            response.raise_for_status()
            data = response.json().get("data")
            if isinstance(data, dict):
                self._state[device["id"]]["camera_data"] = data
        except Exception as e:
            logger.debug(f"Camera cache refresh failed for {device['id']}: {e}")

    async def poll_now(self, device_id: str) -> Optional[dict]:
        device = self._devices.get(device_id)
        if not device:
            return None
        await self._poll_device(device)
        return self.snapshot_one(device_id)

    # ── Discovery ──

    def _passport(self, ip: str, info: dict) -> Optional[dict]:
        device_id = info.get("device_id")
        if not device_id:
            return None
        return {
            "id": device_id,
            "ip": ip,
            "hostname": info.get("hostname"),
            "version": info.get("version"),
            "modules": info.get("modules", []),
            "platform": info.get("platform"),
            "known": device_id in self._devices,
        }

    async def probe_address(self, ip: str) -> Optional[dict]:
        # Ручной ввод адреса: id устройства знает только оно само
        try:
            response = await self.client.get(
                f"http://{ip}:{settings.DEVICE_MC_PORT}/system/info"
            )
            response.raise_for_status()
            info = response.json().get("data", {})
        except Exception as e:
            logger.debug(f"Probe of {ip} failed: {e}")
            return None
        return self._passport(ip, info)

    async def scan(self) -> list[dict]:
        """TCP-обход /24 подсетей мастера по порту media-center."""
        candidates = _local_subnet_hosts()
        found_ips: list[str] = []

        semaphore = asyncio.Semaphore(64)

        async def probe(ip: str) -> None:
            async with semaphore:
                try:
                    _, writer = await asyncio.wait_for(
                        asyncio.open_connection(ip, settings.DEVICE_MC_PORT), timeout=0.5
                    )
                    writer.close()
                    found_ips.append(ip)
                except Exception:
                    pass

        await asyncio.gather(*(probe(ip) for ip in candidates))

        results = []
        for ip in found_ips:
            try:
                response = await self.client.get(
                    f"http://{ip}:{settings.DEVICE_MC_PORT}/system/info"
                )
                response.raise_for_status()
                info = response.json().get("data", {})
                passport = self._passport(ip, info)
                if not passport:
                    continue

                known = self._devices.get(passport["id"])
                # Смена IP по DHCP: известное устройство нашлось по новому адресу
                if known and known["ip"] != ip:
                    async with self._lock:
                        known["ip"] = ip
                        self._save()

                results.append(passport)
            except Exception as e:
                logger.debug(f"Probe of {ip} failed: {e}")

        return results


def _local_subnet_hosts() -> list[str]:
    """Адреса /24 вокруг всех локальных IP мастера."""
    local_ips: set[str] = set()

    # UDP-connect не шлёт пакетов — работает и в закрытом контуре
    for target in ("10.255.255.255", "192.168.255.255", "172.31.255.255"):
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect((target, 1))
            local_ips.add(s.getsockname()[0])
            s.close()
        except Exception:
            pass

    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            local_ips.add(info[4][0])
    except Exception:
        pass

    if settings.DEVICE_SCAN_SUBNETS:
        subnets = [s.strip() for s in settings.DEVICE_SCAN_SUBNETS.split(",") if s.strip()]
    else:
        subnets = [
            str(ipaddress.ip_network(f"{ip}/24", strict=False))
            for ip in local_ips
            if not ip.startswith("127.")
        ]

    hosts: list[str] = []
    for subnet in set(subnets):
        try:
            hosts.extend(str(h) for h in ipaddress.ip_network(subnet).hosts())
        except ValueError:
            logger.warning(f"Invalid scan subnet: {subnet}")

    # Локальный минион на той же машине слушает и на собственных IP мастера
    hosts.extend(ip for ip in local_ips if not ip.startswith("127."))
    return list(dict.fromkeys(hosts))


registry = DeviceRegistry(settings.DEVICES_FILE)
