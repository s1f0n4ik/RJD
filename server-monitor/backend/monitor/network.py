# Адреса, которые сервер раздаёт (экран «Сеть»): пул адресов агентам и coturn для плат и браузеров. Строки — найденные
# сервером (домен, адреса server.json, окружение) и добавленные администратором, в порядке приоритета; исключённые не
# раздаются. Список хранится в meta (network); найденный адрес, которого в списке ещё нет, встаёт в конец, пропавший
# найденный — убирается

import ipaddress
import json
import re
from typing import Optional

from monitor import audit
from monitor.config import Settings
from monitor.db import Database

KINDS = ("agents", "turn")
# Пул адресов мастера — до 20 строк; список ICE агента — до 8 строк, по две (udp, tcp) на адрес coturn
ACTIVE_MAX = {"agents": 20, "turn": 4}
ROWS_MAX = 32
LABEL_RE = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?")


class NetworkError(ValueError):
    pass


def parse(address) -> Optional[tuple[str, Optional[int]]]:
    # «хост», «хост:порт», «[IPv6]:порт» или IPv6 без скобок; хост — IP или имя. None — не адрес
    if not isinstance(address, str):
        return None
    value = address.strip()
    if not value or len(value) > 260:
        return None
    host, port = value, None
    if value.startswith("["):
        end = value.find("]")
        if end < 0:
            return None
        host, rest = value[1:end], value[end + 1:]
        if rest:
            if not rest.startswith(":"):
                return None
            port = rest[1:]
    elif value.count(":") == 1:
        host, port = value.split(":")
    if port is not None:
        if not port.isascii() or not port.isdigit() or not 1 <= int(port) <= 65535:
            return None
        port = int(port)
    try:
        return str(ipaddress.ip_address(host)), port
    except ValueError:
        pass
    labels = host.rstrip(".").split(".")
    if not host or len(host) > 253 or not all(LABEL_RE.fullmatch(label) for label in labels):
        return None
    return host.rstrip(".").lower(), port


def text(host: str, port: Optional[int]) -> str:
    return (f"[{host}]" if ":" in host else host) + (f":{port}" if port else "")


class Network:
    def __init__(self, settings: Settings, db: Database):
        self.settings = settings
        self.db = db

    def default_port(self, kind: str) -> int:
        if kind == "turn":
            return self.settings.turn_port
        return self.settings.public_agents_port or self.settings.agents_port

    def key(self, kind: str, address: str) -> Optional[tuple[str, int]]:
        parsed = parse(address)
        return (parsed[0], parsed[1] or self.default_port(kind)) if parsed else None

    def found(self, kind: str) -> list[str]:
        # Адреса, которые сервер знает сам: агентам — MONITOR_ADVERTISE или домен и IP сервера с портом агентов;
        # coturn — MONITOR_TURN_HOST, иначе домен, иначе все адреса сервера кроме loopback
        if kind == "agents":
            return list(self.settings.advertise)
        if self.settings.turn_host:
            return [text(self.settings.turn_host, None)]
        if self.settings.domain:
            return [self.settings.domain]
        return [text(ip, None) for ip in self.settings.ips if not ip.startswith("127.") and ip != "::1"]

    def _stored(self) -> dict:
        row = self.db.one("SELECT value FROM meta WHERE key='network'")
        try:
            value = json.loads(row["value"]) if row else {}
        except (ValueError, TypeError):
            value = {}
        return value if isinstance(value, dict) else {}

    def rows(self, kind: str, stored: Optional[dict] = None) -> list[dict]:
        # Сохранённый порядок; найденные, которых в нём нет, — в конец; найденные, которых сервер больше не знает, — прочь
        found = {}
        for address in self.found(kind):
            key = self.key(kind, address)
            if key and key not in found:
                found[key] = address
        saved = (stored if stored is not None else self._stored()).get(kind)
        rows, seen = [], set()
        for row in saved if isinstance(saved, list) else []:
            if not isinstance(row, dict):
                continue
            key = self.key(kind, row.get("address"))
            auto = row.get("source") == "auto"
            if key is None or key in seen or (auto and key not in found):
                continue
            seen.add(key)
            rows.append({"address": found[key] if auto else row["address"].strip(), "source": "auto" if auto else "manual",
                         "excluded": row.get("excluded") is True})
        for key, address in found.items():
            if key not in seen:
                rows.append({"address": address, "source": "auto", "excluded": False})
        return rows

    def active(self, kind: str) -> list[tuple[str, int]]:
        result = []
        for row in self.rows(kind):
            if not row["excluded"]:
                result.append(self.key(kind, row["address"]))
        return result[:ACTIVE_MAX[kind]]

    def addresses(self) -> list[str]:
        # Пул агентов: «хост:порт», порт 443 не пишется
        return [text(host, None if port == 443 else port) for host, port in self.active("agents")]

    def turn_hosts(self) -> list[tuple[str, int]]:
        return self.active("turn")

    def view(self) -> dict:
        stored = self._stored()
        return {kind: {"rows": self.rows(kind, stored), "port": self.default_port(kind), "max": ACTIVE_MAX[kind]} for kind in KINDS}

    def configure(self, admin: dict, value: dict) -> dict:
        stored = {}
        for kind in KINDS:
            given = value.get(kind)
            if not isinstance(given, list) or len(given) > ROWS_MAX:
                raise NetworkError(f"Список {kind} не прочитан")
            found = {self.key(kind, a) for a in self.found(kind)}
            rows, seen = [], set()
            for row in given:
                address = row.get("address") if isinstance(row, dict) else None
                key = self.key(kind, address)
                if key is None:
                    raise NetworkError(f"Не адрес: {str(address)[:80]}")
                if key in seen:
                    raise NetworkError(f"Адрес повторяется: {address.strip()}")
                seen.add(key)
                auto = row.get("source") == "auto"
                if auto and key not in found:
                    # Найденный адрес пропал, пока форма была открыта: строка не сохраняется
                    continue
                rows.append({"address": address.strip(), "source": "auto" if auto else "manual", "excluded": row.get("excluded") is True})
            if sum(not r["excluded"] for r in rows) > ACTIVE_MAX[kind]:
                raise NetworkError(f"Включённых адресов {'TURN' if kind == 'turn' else 'для машин'} — не больше {ACTIVE_MAX[kind]}")
            if not any(not r["excluded"] for r in rows) and found:
                raise NetworkError(f"Нужен хотя бы один включённый адрес {'TURN' if kind == 'turn' else 'для машин'}")
            stored[kind] = rows
        with self.db.tx() as tx:
            tx.execute("INSERT INTO meta(key, value) VALUES('network', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                       (json.dumps(stored, ensure_ascii=False),))
            audit.insert(tx, "network", admin, agents=[r["address"] for r in stored["agents"] if not r["excluded"]],
                         turn=[r["address"] for r in stored["turn"] if not r["excluded"]])
        return self.view()
