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
# Начало отказа платы чужому мастеру (media-center, служба обновлений)
OWNED_ELSEWHERE = "board belongs to another master"
# Возможности media-center: без обязательных плату в машину не добавить, без привязки — с предупреждением
CAPABILITIES = ("config.read", "config.hold", "owner")
REQUIRED_CAPABILITIES = ("config.read", "config.hold")


def _token(path: Path) -> str:
    try:
        return path.read_text().split()[0]
    except (OSError, IndexError):
        return ""


# id платы мастера той же формулой, что device_id в паспорте media-center: machine-id и MAC первого физического интерфейса
def board_id() -> str:
    machine = _token(Path("/etc/machine-id")) or _token(Path("/var/lib/dbus/machine-id"))
    net = Path("/sys/class/net")
    try:
        names = sorted(item.name for item in net.iterdir() if item.name != "lo")
    except OSError:
        names = []

    def mac(name: str) -> str:
        value = _token(net / name / "address").replace(":", "")
        return "" if not value or set(value) == {"0"} else value

    physical = [name for name in names if (net / name / "device").exists()]
    found = next(filter(None, map(mac, physical)), "") or next(filter(None, map(mac, names)), "")
    if not machine:
        return found or "unknown"
    return f"{machine}-{found}" if found else machine


# По этому заголовку плата узнаёт своего мастера: команды чужого она отвергает
MASTER_ID = board_id()
MASTER_HEADERS = {"X-Varan-Master": MASTER_ID}


# Имя мастера для отказа другим: серия и номер машины из карточки и имя хоста
def master_name() -> str:
    from app.services.config_store import get_store  # хранилище тянет реестр, импорт только по месту
    try:
        card = get_store().machine_card()
        machine = " №".join(part for part in (str(card.get("series") or "").strip(), str(card.get("serial") or "").strip()) if part)
    except Exception as e:
        logger.debug(f"Machine card is unavailable for the master name: {e}")
        machine = ""
    return f"{machine} · {socket.gethostname()}" if machine else socket.gethostname()


def owned_text(owner: Optional[dict]) -> str:
    name = (owner or {}).get("name")
    return f"Плата под другим мастером «{name}»" if name else "Плата под другим мастером"


class ForeignBoard(Exception):
    def __init__(self, owner: dict):
        super().__init__(owned_text(owner))
        self.owner = owner


class WrongBoard(Exception):
    def __init__(self):
        super().__init__("По этому адресу отвечает другая плата")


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
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=2.0), headers=MASTER_HEADERS)
        return self._client

    async def close(self) -> None:
        if self._poll_task:
            self._poll_task.cancel()
        if self._client:
            await self._client.aclose()

    # ── CRUD устройств ──

    def get(self, device_id: str) -> Optional[dict]:
        return self._devices.get(device_id)

    # Устройства машины: места профилей берут у них имя и модули
    def devices(self) -> list[dict]:
        return list(self._devices.values())

    # ── Владелец платы ──

    # Паспорт платы по адресу; None — не ответила
    async def passport_at(self, ip: str) -> Optional[dict]:
        try:
            response = await self.client.get(f"http://{ip}:{settings.DEVICE_MC_PORT}/system/info")
            response.raise_for_status()
            info = response.json().get("data")
        except (httpx.HTTPError, ValueError, AttributeError):
            return None
        return info if isinstance(info, dict) else None

    async def owner_at(self, ip: str) -> Optional[dict]:
        owner = (await self.passport_at(ip) or {}).get("owner")
        return owner if isinstance(owner, dict) else None

    # По адресу отвечает другая плата: захват и команды по этой записи не шлются
    async def answers_as(self, ip: str, device_id: str) -> bool:
        found = (await self.passport_at(ip) or {}).get("device_id")
        return found is None or found == device_id

    # Захват платы этим мастером: True — плата наша (или media-center без владельцев), False — под другим мастером, None — не ответила
    async def claim(self, ip: str, force: bool = False) -> Optional[bool]:
        try:
            response = await self.client.put(f"http://{ip}:{settings.DEVICE_MC_PORT}/owner",
                                             json={"master_id": MASTER_ID, "master_name": master_name(), "force": force})
        except httpx.HTTPError as e:
            logger.debug(f"Claim of {ip} failed: {e}")
            return None
        if response.status_code == 404:
            return True
        if response.status_code == 409:
            return False
        if response.is_error:
            logger.warning(f"Claim of {ip} rejected: {response.text[:200]}")
            return None
        return True

    # Плата снова ничья: её может забрать другой мастер. Отпускается только та плата, что ответила по адресу как device_id
    async def release_at(self, ip: str, device_id: str) -> bool:
        if (await self.passport_at(ip) or {}).get("device_id") != device_id:
            logger.warning(f"Release of {device_id} skipped: {ip} does not answer as this device")
            return False
        try:
            response = await self.client.delete(f"http://{ip}:{settings.DEVICE_MC_PORT}/owner")
        except httpx.HTTPError as e:
            logger.warning(f"Release of {device_id} failed: {e}")
            return False
        if response.is_error and response.status_code != 404:
            logger.warning(f"Release of {device_id} rejected: {response.text[:200]}")
            return False
        return True

    # Плата под другим мастером: её команды не шлются, в агрегации и переходы она не входит. Владелец помнится и без связи
    def is_foreign(self, device_id: str) -> bool:
        return bool(self._state.get(device_id, {}).get("owner"))

    def owner(self, device_id: str) -> Optional[dict]:
        return self._state.get(device_id, {}).get("owner")

    async def add(self, device_id: str, ip: str, name: str, modules: list[str], force: bool = False) -> dict:
        # Плата сначала становится нашей; не ответившую добавляем, захватит опрос
        if not await self.answers_as(ip, device_id):
            raise WrongBoard()
        if await self.claim(ip, force) is False:
            raise ForeignBoard(await self.owner_at(ip) or {})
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

    # Чужие платы (под другим мастером) нужны только списку устройств: остальное мастер с ними не делает
    def snapshot(self, foreign: bool = False) -> list[dict]:
        result = []
        for device in self._devices.values():
            state = self._state.get(device["id"], {})
            if self.is_foreign(device["id"]) and not foreign:
                continue
            result.append({
                "owner": state.get("owner"),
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
        return next((d for d in self.snapshot(foreign=True) if d["id"] == device_id), None)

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
            # По адресу записи ответила другая плата (адрес сменился): это не она, захват и команды не шлются
            found = info.get("device_id")
            if found not in (None, device["id"]):
                if state.get("answers_as") != found:
                    logger.warning(f"Device {device['id']} at {device['ip']} now answers as {found}")
                state["answers_as"] = found
                raise RuntimeError("another device answers at this address")
            state.pop("answers_as", None)

            state["failures"] = 0
            state["last_seen"] = time.time()
            state["telemetry"] = info
            # Новый media-center сообщает владельца (старый поля не знает): ничью плату своего реестра мастер забирает
            owner = info.get("owner") if "owner" in info else None
            if "owner" in info and owner is None and await self.claim(device["ip"]) is False:
                # Отказ в захвате уже значит «под другим мастером», даже если владельца прочитать не удалось
                owner = await self.owner_at(device["ip"]) or {"id": "", "name": ""}
            if isinstance(owner, dict) and owner.get("id") != MASTER_ID:
                if not self.is_foreign(device["id"]):
                    logger.warning(f"Device {device['id']} belongs to another master: {owner.get('name') or owner.get('id')}")
                state.update(status="foreign", owner=owner)
            else:
                state["status"] = "online"
                state.pop("owner", None)
            # Пинг — RTT опроса ручки: отражает доступность именно сервиса
            state["ping_ms"] = round((time.monotonic() - started) * 1000, 1)
            # Части конфигурации, которые принимает плата: при первом опросе и после перезапуска media-center
            uptime = info.get("uptime_sec") or 0
            if state.get("parts") is None or uptime < state.get("uptime_sec", 0):
                await self._read_parts(base, state)
            state["uptime_sec"] = uptime
            self._update_net_rates(state, info)

            # Набор модулей мог смениться при перезапуске media-center
            modules = info.get("modules")
            if isinstance(modules, list) and modules != device.get("modules"):
                device["modules"] = modules
                self._save()

            # Слушатели видят и чужую плату: доставка отмечает её места ошибкой
            for listener in self._listeners:
                try:
                    listener(device, info)
                except Exception as e:
                    logger.error(f"Poll listener failed for {device['id']}: {e}")

            if not self.is_foreign(device["id"]):
                await self._refresh_cameras(device, base)
        except Exception:
            state["failures"] = state.get("failures", 0) + 1
            if state["failures"] >= OFFLINE_AFTER_FAILURES:
                # Известная чужая плата и без связи остаётся чужой: в переходы она не возвращается
                state["status"] = "foreign" if self.is_foreign(device["id"]) else "offline"
                # Скорость по счётчикам до простоя ничего не говорит о возвращении платы
                state.pop("_net_prev", None)
                state["net_rx_bps"] = None
                state["net_tx_bps"] = None

    async def _read_parts(self, base: str, state: dict) -> None:
        try:
            response = await self.client.get(f"{base}/config/hold")
            response.raise_for_status()
            parts = (response.json().get("data") or {}).get("available")
        except (httpx.HTTPError, ValueError, AttributeError) as e:
            logger.debug(f"Configuration parts read from {base} failed: {e}")
            return
        if isinstance(parts, list):
            state["parts"] = [str(part) for part in parts]

    # Части конфигурации, которые принимает плата (available её удержания); None — ещё не известно
    def config_parts(self, device_id: str) -> Optional[list[str]]:
        return self._state.get(device_id, {}).get("parts")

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
            # Под другим мастером: добавить можно только кнопкой «Забрать плату»
            "owner": owner if isinstance(owner := info.get("owner"), dict) and owner.get("id") != MASTER_ID else None,
            "capabilities": [item for item in info["capabilities"] if item in CAPABILITIES] if isinstance(info.get("capabilities"), list) else None,
        }

    # Плата без списка возможностей (старый media-center): обязательные проверяются запросами, привязка — по полю owner
    async def _legacy_capabilities(self, ip: str, info: dict) -> list[str]:
        found = ["owner"] if "owner" in info else []
        for name, path in (("config.read", "/config"), ("config.hold", "/config/hold")):
            try:
                response = await self.client.get(f"http://{ip}:{settings.DEVICE_MC_PORT}{path}")
                if response.status_code == 200:
                    found.append(name)
            except httpx.HTTPError as e:
                logger.debug(f"Capability probe {path} of {ip} failed: {e}")
        return found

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
        passport = self._passport(ip, info)
        if passport and passport["capabilities"] is None:
            passport["capabilities"] = await self._legacy_capabilities(ip, info)
        return passport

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
