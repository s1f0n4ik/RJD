# Настройки удалённого доступа из remote.json и корневой сертификат сервера из remote-ca.pem
import ipaddress
import json
import logging
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

DATA = Path(os.environ.get("DATA_DIR", "/data"))
SETTINGS_FILE = "remote.json"
CA_FILE = "remote-ca.pem"
DEFAULT_PORT = 443
PORT = re.compile(r"[0-9]{1,5}")


@dataclass(frozen=True)
class Target:
    # Строка списка как записана в разделе: по ней раздел показывает последнюю попытку
    address: str
    host: str
    port: int

    @property
    def server(self) -> str:
        return f"[{self.host}]:{self.port}" if ":" in self.host else f"{self.host}:{self.port}"


@dataclass(frozen=True)
class Settings:
    enabled: bool
    # Включённые адреса сервера в порядке приоритета
    targets: tuple[Target, ...]
    # Свой УЦ сервера; пусто — проверка по публичным УЦ образа
    ca_pem: str
    # Код неполадки настроек: no_server, bad_server; пусто — можно подключаться
    problem: str


def ipv6(host: str) -> bool:
    try:
        ipaddress.IPv6Address(host)
    except ValueError:
        return False
    return "%" not in host


def split_server(value: str) -> Optional[tuple[str, int]]:
    # host[:port]; IPv6 — в квадратных скобках
    value = value.strip()
    if value.startswith("["):
        close = value.find("]")
        if close < 2:
            return None
        host, rest = value[1:close], value[close + 1:]
        if (rest and not rest.startswith(":")) or not ipv6(host):
            return None
        port = rest[1:]
    else:
        host, _, port = value.partition(":")
        if ":" in port:
            return None
    if not host or any(c in host for c in "/@?# \\"):
        return None
    # isdigit() пропускает «²» и другие цифры вне ASCII, на которых int() падает
    if port and (not PORT.fullmatch(port) or not 1 <= int(port) <= 65535):
        return None
    return host, int(port) if port else DEFAULT_PORT


def signature(data: Path) -> tuple:
    # Меняется при любой записи настроек или сертификата
    result = []
    for name in (SETTINGS_FILE, CA_FILE):
        try:
            stat = (data / name).stat()
            result.append((stat.st_mtime_ns, stat.st_size))
        except OSError:
            result.append(None)
    return tuple(result)


def _rows(raw: dict) -> list:
    if isinstance(raw.get("servers"), list):
        return raw["servers"]
    # Файл этапа A3, пока раздел его не пересохранил: один адрес в поле server
    server = raw.get("server")
    return [{"address": server, "source": "manual", "enabled": True}] if isinstance(server, str) and server.strip() else []


def load(data: Path) -> Settings:
    try:
        raw = json.loads((data / SETTINGS_FILE).read_text(encoding="utf-8"))
    except FileNotFoundError:
        raw = {}
    except (OSError, ValueError) as error:
        logger.error(f"Cannot read {data / SETTINGS_FILE}: {error}")
        raw = {}
    raw = raw if isinstance(raw, dict) else {}
    # Публичные УЦ — только когда своего сертификата нет; файл есть, но не читается или пуст — не подключаться
    bad_ca = False
    try:
        ca_pem = (data / CA_FILE).read_text(encoding="utf-8")
        # PEM — только ASCII; иное ssl отвергает TypeError
        bad_ca = not ca_pem.strip() or not ca_pem.isascii()
    except FileNotFoundError:
        ca_pem = ""
    except (OSError, ValueError) as error:
        logger.error(f"Cannot read {data / CA_FILE}: {error}")
        ca_pem, bad_ca = "", True

    enabled_rows = [row["address"] for row in _rows(raw)
                    if isinstance(row, dict) and row.get("enabled") is True and isinstance(row.get("address"), str)]
    targets = []
    for address in enabled_rows:
        parsed = split_server(address)
        if parsed:
            targets.append(Target(address.strip(), *parsed))
        else:
            logger.warning(f"Server address {address!r} is not host[:port], skipped")
    problem = "no_server" if not enabled_rows else "bad_server" if not targets else "bad_ca" if bad_ca else ""
    return Settings(enabled=raw.get("enabled") is True, targets=tuple(targets), ca_pem=ca_pem, problem=problem)
