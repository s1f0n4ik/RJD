from __future__ import annotations

import ipaddress
import json
import logging
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Callable, Optional

from app.releases import is_bound

logger = logging.getLogger(__name__)

MINION_PORT = 8004
# Полный скан подсети стенда: все адреса разом, раз в 3 с
SCAN_PERIOD = 3
# У приложений Finder по умолчанию всего 256 файловых дескрипторов.
SCAN_WORKERS = 64 if sys.platform == 'darwin' else 256
# Порт неизвестного адреса: не открылся за это время — платы там нет
CONNECT_TIMEOUT = 0.3
# Ответ службы платы, у которой порт открыт (занятая плата отвечает медленнее)
PROBE_TIMEOUT = 1.5
# Список адаптеров ноутбука перечитывается не чаще
INTERFACES_TTL = 30
VIRTUAL_HINTS = ("vethernet", "hyper-v", "vmware", "virtualbox", "tap", "vpn", "wireguard", "openvpn", "wsl", "docker", "loopback")
# Плата пропала из списка, если не отвечает столько секунд
LOST_AFTER = 20
# Плата «только что» появилась
FRESH_FOR = 30
NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0
# Строка ARP-таблицы: Windows «192.168.1.5  00-11-22-33-44-55», Linux «(192.168.1.5) at 00:11:22:33:44:55»
_ARP_LINE = re.compile(r"(\d+(?:\.\d+){3})\)?\s+(?:at\s+)?([0-9a-fA-F]{1,2}(?:[-:][0-9a-fA-F]{1,2}){5})\b")
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def get_json(url: str, timeout: float = 0.8) -> Optional[dict]:
    try:
        with _opener.open(url, timeout=timeout) as response:
            value = json.loads(response.read())
            return value if isinstance(value, dict) else None
    except (OSError, ValueError, urllib.error.URLError):
        return None


def arp_macs() -> dict[str, str]:
    # MAC ответивших адресов: одна плата может отвечать на нескольких адресах
    try:
        command = ["/usr/sbin/arp", "-an"] if sys.platform == "darwin" else ["arp", "-a"]
        out = subprocess.run(command, capture_output=True, timeout=5, creationflags=NO_WINDOW).stdout
    except (OSError, subprocess.SubprocessError):
        return {}
    return {ip: ":".join(byte.zfill(2) for byte in re.split("[:-]", mac.lower()))
            for ip, mac in _ARP_LINE.findall(out.decode("ascii", "ignore"))}


def local_subnets() -> list[ipaddress.IPv4Network]:
    # Подсети /24 адресов ноутбука; как у поиска камер — всегда /24
    addresses = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addresses.add(info[4][0])
    except OSError:
        pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("192.168.1.1", 9))
            addresses.add(probe.getsockname()[0])
    except OSError:
        pass
    nets = []
    for address in sorted(addresses):
        ip = ipaddress.IPv4Address(address)
        if ip.is_loopback or ip.is_link_local or not ip.is_private:
            continue
        net = ipaddress.IPv4Network(f"{address}/24", strict=False)
        if net not in nets:
            nets.append(net)
    return nets


def adapter_names() -> dict[str, str]:
    # На Mac у адаптера могут быть дополнительные адреса /32 эмуляторов камер.
    if sys.platform == "darwin":
        try:
            out = subprocess.run(['/sbin/ifconfig', '-a', 'inet'], capture_output=True, timeout=5, text=True).stdout
        except (OSError, subprocess.SubprocessError):
            return {}
        names = {}
        for block in re.split(r'\n(?=\S)', out):
            name = block.partition(':')[0]
            if 'status: inactive' in block or name.startswith(('lo', 'utun', 'awdl', 'llw')):
                continue
            for address, mask in re.findall(r'\binet ([\d.]+) netmask (\S+)', block):
                if mask != '0xffffffff':
                    names[address] = name
        return names
    if sys.platform != "win32":
        return {}
    script = ("[Console]::OutputEncoding=[Text.Encoding]::UTF8; "
              "Get-NetIPAddress -AddressFamily IPv4 | Select-Object IPAddress,InterfaceAlias | ConvertTo-Json -Compress")
    try:
        out = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, timeout=10,
                             creationflags=NO_WINDOW).stdout.decode("utf-8", "ignore").strip()
        rows = json.loads(out) if out else []
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}
    rows = rows if isinstance(rows, list) else [rows]
    return {r["IPAddress"]: r.get("InterfaceAlias") or "" for r in rows if isinstance(r, dict) and r.get("IPAddress")}


def local_interfaces() -> list[dict]:
    # Подсети /24 ноутбука с его адресом и именем адаптера; виртуальные адаптеры помечены
    names = adapter_names()
    addresses = set(names)
    for net in ([] if sys.platform == 'darwin' and names else local_subnets()):
        address = local_address_in(net)
        if address:
            addresses.add(address)
    out, seen = [], set()
    for address in sorted(addresses, key=lambda a: ipaddress.IPv4Address(a)):
        ip = ipaddress.IPv4Address(address)
        if ip.is_loopback or ip.is_link_local or not ip.is_private:
            continue
        net = ipaddress.IPv4Network(f"{address}/24", strict=False)
        if net in seen:
            continue
        seen.add(net)
        adapter = names.get(address, "")
        out.append({"net": str(net), "address": address, "adapter": adapter,
                    "virtual": any(hint in adapter.lower() for hint in VIRTUAL_HINTS)})
    return out


def port_open(ip: str, timeout: float = CONNECT_TIMEOUT) -> bool:
    try:
        with socket.create_connection((ip, MINION_PORT), timeout=timeout):
            return True
    except OSError:
        return False


def local_address_in(net: ipaddress.IPv4Network) -> Optional[str]:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect((str(net.network_address + 1), 9))
            address = probe.getsockname()[0]
            return address if ipaddress.IPv4Address(address) in net else None
    except OSError:
        return None


class Scanner:
    # Подсеть стенда: сохранённая и есть у ноутбука — сразу она; иначе общий обход всех подсетей ноутбука: платы в одной — она,
    # в нескольких или ни в одной — выбирает пользователь. Выбор (свой и пользователя) сохраняется через on_choose
    def __init__(self, subnet: Optional[str] = None, on_choose: Callable[[str], None] = lambda subnet: None,
                 fetch: Callable[..., Optional[dict]] = get_json, macs: Callable[[], dict[str, str]] = arp_macs,
                 interfaces: Callable[[], list[dict]] = local_interfaces, opened: Callable[[str], bool] = port_open):
        self.subnet = _net(subnet)
        # Выбрано в этом запуске: такую подсеть сканируем, даже если её нет среди адаптеров (маршрут через роутер)
        self.explicit = False
        self.on_choose = on_choose
        self.fetch = fetch
        self.macs = macs
        self.interfaces = interfaces
        self.opened = opened
        self.lock = threading.Lock()
        self.boards: dict[str, dict] = {}
        self.scanned_at = 0.0
        self.scanning = False
        self.progress = (0, 0)
        self.nets: list[ipaddress.IPv4Network] = []
        self.choose = False
        self.counts: dict[str, int] = {}
        self._ifaces: list[dict] = []
        self._ifaces_at = 0.0
        self._pool = ThreadPoolExecutor(max_workers=SCAN_WORKERS, thread_name_prefix="probe")
        self._stop = threading.Event()
        self._wake = threading.Event()

    def local(self) -> list[dict]:
        if not self._ifaces or time.time() - self._ifaces_at > INTERFACES_TTL:
            self._ifaces, self._ifaces_at = self.interfaces(), time.time()
        return self._ifaces

    def chosen(self) -> Optional[ipaddress.IPv4Network]:
        # Сохранённая подсеть годится, пока она есть у ноутбука; выбранная в этом запуске — всегда
        if self.subnet and (self.explicit or str(self.subnet) in {i["net"] for i in self.local()}):
            return self.subnet
        return None

    def networks(self) -> list[ipaddress.IPv4Network]:
        chosen = self.chosen()
        return [chosen] if chosen else [ipaddress.IPv4Network(i["net"]) for i in self.local()]

    def set_subnet(self, subnet: str) -> None:
        # Выбор пользователя; пустая строка — забыть подсеть и снова обойти все
        net = _net(subnet)
        if subnet and not net:
            raise ValueError(f"bad subnet {subnet!r}")
        with self.lock:
            self.subnet, self.explicit, self.choose = net, bool(net), False
        self.on_choose(str(net) if net else "")
        self.refresh()

    def probe(self, ip: str) -> Optional[dict]:
        with self.lock:
            known = self.boards.get(ip)
        # Неизвестный адрес — сначала короткая попытка порта: закрытые и пустые адреса отсеиваются за доли секунды
        if not known and not self.opened(ip):
            return None
        status = self.fetch(f"http://{ip}:{MINION_PORT}/status", PROBE_TIMEOUT)
        if status is None or "roles" not in status:
            return None
        hardware = known["hardware"] if known and known.get("hardware") else self.fetch(f"http://{ip}:{MINION_PORT}/hardware", PROBE_TIMEOUT)
        return {"status": status, "hardware": hardware}

    def _store(self, ip: str, found: Optional[dict]) -> None:
        now = time.time()
        with self.lock:
            board = self.boards.get(ip)
            if found:
                if board is None:
                    board = self.boards[ip] = {"ip": ip, "first_seen": now}
                board.update(found, seen=now)
            elif board and now - board["seen"] > LOST_AFTER:
                del self.boards[ip]

    def _store_macs(self) -> None:
        table = self.macs()
        with self.lock:
            for ip, board in self.boards.items():
                if ip in table:
                    board["mac"] = table[ip]

    def scan(self, forced: bool = False) -> None:
        started = time.time()
        chosen = self.chosen()
        nets = [chosen] if chosen else self.networks()
        hosts = [str(h) for net in nets for h in net.hosts()]
        with self.lock:
            self.nets, self.scanning, self.progress = nets, True, (0, len(hosts))
        done = 0
        for ip, found in zip(hosts, self._pool.map(self.probe, hosts)):
            self._store(ip, found)
            done += 1
            if done % 32 == 0:
                with self.lock:
                    self.progress = (done, len(hosts))
        self._store_macs()
        with self.lock:
            # Плата вне сканируемых подсетей (после выбора подсети) и, при скане по кнопке, не ответившая сейчас — уходит
            for ip in [ip for ip, b in self.boards.items()
                       if not any(ipaddress.IPv4Address(ip) in n for n in nets) or (forced and b["seen"] < started)]:
                del self.boards[ip]
            if not chosen:
                self.counts = {str(n): sum(1 for ip in self.boards if ipaddress.IPv4Address(ip) in n) for n in nets}
            self.scanning, self.scanned_at, self.progress = False, time.time(), (len(hosts), len(hosts))
        if not chosen:
            self._settle(nets)

    def _settle(self, nets: list[ipaddress.IPv4Network]) -> None:
        # Итог общего обхода: платы ровно в одной подсети — она становится подсетью стенда, иначе выбор за пользователем
        with_boards = [n for n in nets if self.counts.get(str(n))]
        if len(with_boards) == 1:
            with self.lock:
                self.subnet, self.choose = with_boards[0], False
            logger.info(f"Stand subnet {with_boards[0]}: the only one with boards")
            self.on_choose(str(with_boards[0]))
        else:
            with self.lock:
                self.choose = True

    def forget(self, ip: str) -> None:
        with self.lock:
            self.boards.pop(ip, None)

    def refresh(self) -> None:
        self._wake.set()

    def run(self) -> None:
        forced = False
        while not self._stop.is_set():
            try:
                self.scan(forced)
            except Exception:
                logger.exception("Board scan failed")
            forced = self._wake.wait(SCAN_PERIOD)
            self._wake.clear()

    def start(self) -> None:
        threading.Thread(target=self.run, name="scanner", daemon=True).start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def snapshot(self) -> dict:
        ifaces = self.local()
        chosen = self.chosen()
        with self.lock:
            boards = [dict(b) for b in self.boards.values()]
            candidates = [{**i, "boards": self.counts.get(i["net"], 0)} for i in ifaces]
            if chosen and str(chosen) not in {i["net"] for i in ifaces}:
                candidates.append({"net": str(chosen), "address": None, "adapter": "", "virtual": False, "boards": 0})
            return {"boards": boards, "scanning": self.scanning, "progress": list(self.progress),
                    "nets": [str(n) for n in self.nets], "scanned_at": self.scanned_at,
                    "subnet": str(chosen) if chosen else None, "choose": self.choose and not chosen, "candidates": candidates}


def _net(value: Optional[str]) -> Optional[ipaddress.IPv4Network]:
    # Подсеть из настроек: любая запись адреса внутри неё приводится к сети; негодная — нет подсети
    if not value:
        return None
    try:
        return ipaddress.IPv4Network(value, strict=False)
    except ValueError:
        logger.warning(f"Bad subnet setting {value!r}")
        return None


def board_view(board: dict) -> dict:
    status = board.get("status") or {}
    hardware = board.get("hardware") or {}
    roles = status.get("roles") or []
    versions = status.get("versions") or {}
    numbers = status.get("numbers") or {}
    version = versions.get("minion") or versions.get("master")
    number = numbers.get("minion") or numbers.get("master")
    disk = status.get("disk") or {}
    return {
        "ip": board["ip"], "mac": board.get("mac"), "aliases": [], "roles": roles, "version": version, "number": number,
        "owner": status.get("owner"), "master_ip": status.get("master_ip"),
        "model": hardware.get("model"), "supported": bool(hardware.get("supported")),
        "disk_free": disk.get("free"), "disk_total": disk.get("total"),
        "busy": (status.get("op") or {}).get("state") == "running",
        # Служба до привязки плат не отдаёт владельца: такая плата ставится только полным выпуском
        "legacy": bool(roles) and ("owner" not in status or not is_bound(version, number)),
        "fresh": time.time() - board.get("first_seen", 0) < FRESH_FOR,
    }


def merge_aliases(views: list[dict]) -> list[dict]:
    # Одна плата на нескольких адресах (один MAC) — одна запись с меньшим адресом, остальные в aliases
    by_mac: dict[str, dict] = {}
    out = []
    for v in sorted(views, key=lambda v: ipaddress.IPv4Address(v["ip"])):
        first = by_mac.get(v["mac"]) if v["mac"] else None
        if first:
            first["aliases"].append(v["ip"])
            continue
        if v["mac"]:
            by_mac[v["mac"]] = v
        out.append(v)
    return out


def group(boards: list[dict]) -> dict:
    # Изделия по мастеру: исполнители с тем же владельцем, без владельца — по адресу мастера во флагах ядра
    views = merge_aliases([board_view(b) for b in boards])
    masters = [v for v in views if "master" in v["roles"] and not v["legacy"]]
    used: set[str] = set()
    products = []
    for master in sorted(masters, key=lambda v: ipaddress.IPv4Address(v["ip"])):
        owner_id = (master["owner"] or {}).get("id")
        members = [master]
        used.add(master["ip"])
        for v in views:
            # Другой мастер — своё изделие, даже с тем же владельцем
            if v["ip"] in used or not v["roles"] or v["legacy"] or "master" in v["roles"]:
                continue
            mine = (owner_id and (v["owner"] or {}).get("id") == owner_id) or (not v["owner"] and v["master_ip"] == master["ip"])
            if mine:
                members.append(v)
                used.add(v["ip"])
        members.sort(key=lambda v: (v["ip"] != master["ip"], ipaddress.IPv4Address(v["ip"])))
        products.append({"key": owner_id or f"ip:{master['ip']}", "master": master["ip"], "boards": members})
    new = [v for v in views if not v["roles"] and v["ip"] not in used]
    legacy = [v for v in views if v["legacy"] and v["ip"] not in used]
    # Исполнители, чей мастер не в сети стенда
    orphans = [v for v in views if v["roles"] and v["ip"] not in used and not v["legacy"]]
    order = lambda items: sorted(items, key=lambda v: ipaddress.IPv4Address(v["ip"]))
    return {"products": products, "new": order(new), "legacy": order(legacy), "orphans": order(orphans)}
