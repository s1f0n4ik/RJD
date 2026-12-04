from __future__ import annotations

import ipaddress
import json
import logging
import socket
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Callable, Optional

from app.releases import is_bound

logger = logging.getLogger(__name__)

MINION_PORT = 8004
SCAN_PERIOD = 15
POLL_PERIOD = 3
PROBE_TIMEOUT = 0.8
# Плата пропала из списка, если не отвечает столько секунд
LOST_AFTER = 20
# Плата «только что» появилась
FRESH_FOR = 30
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def get_json(url: str, timeout: float = PROBE_TIMEOUT) -> Optional[dict]:
    try:
        with _opener.open(url, timeout=timeout) as response:
            value = json.loads(response.read())
            return value if isinstance(value, dict) else None
    except (OSError, ValueError, urllib.error.URLError):
        return None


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


def local_address_in(net: ipaddress.IPv4Network) -> Optional[str]:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect((str(net.network_address + 1), 9))
            address = probe.getsockname()[0]
            return address if ipaddress.IPv4Address(address) in net else None
    except OSError:
        return None


class Scanner:
    def __init__(self, subnet: Optional[str] = None, fetch: Callable[[str], Optional[dict]] = get_json):
        self.subnet = subnet
        self.fetch = fetch
        self.lock = threading.Lock()
        self.boards: dict[str, dict] = {}
        self.scanned_at = 0.0
        self.scanning = False
        self.progress = (0, 0)
        self.nets: list[ipaddress.IPv4Network] = []
        self._stop = threading.Event()
        self._wake = threading.Event()

    def networks(self) -> list[ipaddress.IPv4Network]:
        if self.subnet:
            try:
                return [ipaddress.IPv4Network(self.subnet, strict=False)]
            except ValueError:
                logger.warning(f"Bad subnet setting {self.subnet!r}, using local subnets")
        return local_subnets()

    def probe(self, ip: str) -> Optional[dict]:
        status = self.fetch(f"http://{ip}:{MINION_PORT}/status")
        if status is None or "roles" not in status:
            return None
        with self.lock:
            known = self.boards.get(ip)
        hardware = known["hardware"] if known and known.get("hardware") else self.fetch(f"http://{ip}:{MINION_PORT}/hardware")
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

    def scan(self) -> None:
        nets = self.networks()
        hosts = [str(h) for net in nets for h in net.hosts()]
        with self.lock:
            self.nets, self.scanning, self.progress = nets, True, (0, len(hosts))
        done = 0
        with ThreadPoolExecutor(max_workers=64) as pool:
            for ip, found in zip(hosts, pool.map(self.probe, hosts)):
                self._store(ip, found)
                done += 1
                if done % 16 == 0:
                    with self.lock:
                        self.progress = (done, len(hosts))
        with self.lock:
            self.scanning, self.scanned_at, self.progress = False, time.time(), (len(hosts), len(hosts))

    def poll(self) -> None:
        with self.lock:
            ips = list(self.boards)
        if not ips:
            return
        with ThreadPoolExecutor(max_workers=min(32, len(ips))) as pool:
            for ip, found in zip(ips, pool.map(self.probe, ips)):
                self._store(ip, found)

    def forget(self, ip: str) -> None:
        with self.lock:
            self.boards.pop(ip, None)

    def refresh(self) -> None:
        self._wake.set()

    def run(self) -> None:
        while not self._stop.is_set():
            try:
                if time.time() - self.scanned_at >= SCAN_PERIOD:
                    self.scan()
                else:
                    self.poll()
            except Exception:
                logger.exception("Board scan failed")
            self._wake.wait(POLL_PERIOD)
            if self._wake.is_set():
                self._wake.clear()
                self.scanned_at = 0

    def start(self) -> None:
        threading.Thread(target=self.run, name="scanner", daemon=True).start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def snapshot(self) -> dict:
        with self.lock:
            boards = [dict(b) for b in self.boards.values()]
            return {"boards": boards, "scanning": self.scanning, "progress": list(self.progress),
                    "nets": [str(n) for n in self.nets], "scanned_at": self.scanned_at}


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
        "ip": board["ip"], "roles": roles, "version": version, "number": number,
        "owner": status.get("owner"), "master_ip": status.get("master_ip"),
        "model": hardware.get("model"), "supported": bool(hardware.get("supported")),
        "disk_free": disk.get("free"), "disk_total": disk.get("total"),
        "busy": (status.get("op") or {}).get("state") == "running",
        # Служба до привязки плат не отдаёт владельца: такая плата ставится только полным выпуском
        "legacy": bool(roles) and ("owner" not in status or not is_bound(version, number)),
        "fresh": time.time() - board.get("first_seen", 0) < FRESH_FOR,
    }


def group(boards: list[dict]) -> dict:
    # Изделия по мастеру: исполнители с тем же владельцем, без владельца — по адресу мастера во флагах ядра
    views = [board_view(b) for b in boards]
    masters = [v for v in views if "master" in v["roles"] and not v["legacy"]]
    used: set[str] = set()
    products = []
    for master in sorted(masters, key=lambda v: ipaddress.IPv4Address(v["ip"])):
        owner_id = (master["owner"] or {}).get("id")
        members = [master]
        used.add(master["ip"])
        for v in views:
            if v["ip"] in used or not v["roles"] or v["legacy"]:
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
