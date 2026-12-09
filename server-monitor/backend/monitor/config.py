# Настройки процесса: порты и каталоги из окружения, домен и адреса сервера из server.json (пишет monitor init)

import ipaddress
import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path

SESSION_COOKIE = "monitor_session"
MACHINE_COOKIE = "monitor_machine"
PORTAL_PREFIX = "/_monitor"


@dataclass
class Settings:
    data_dir: Path
    static_dir: Path
    bind: str
    agents_port: int
    portal_port: int
    internal_port: int
    # Вход в приложения машин без домена: отдельный порт, чтобы портал на своём порту открывался всегда сам
    machines_port: int = 8445
    # Порты портала и машин, которые видит браузер (за NAT могут отличаться от тех, что слушает сервер)
    public_portal_port: int = 8443
    public_machines_port: int = 8445
    # Порт агентов, который видят машины; 0 — тот, что слушает сервер
    public_agents_port: int = 0
    domain: str = ""
    ips: list[str] = field(default_factory=list)
    # Адреса «host:port», которые сервер сообщает агентам в их пул адресов
    advertise: list[str] = field(default_factory=list)
    # Адрес машины на портале с подстановкой {host} — при домене; без домена машина открывается с портала
    machine_url: str = ""
    # Офлайн-карта портала: файлы журнала машины (map/, tiles/russia.mbtiles)
    map_dir: Path = Path("/var/lib/monitor/journal")
    # coturn: адрес и порт, которые видят платы и браузеры (пусто — домен или первый адрес сервера; на этом же порту
    # слушает coturn); внешний адрес для конфига; адрес relay самого coturn, если он не совпадает с внешним (coturn за NAT,
    # стенд в Docker); диапазон UDP-портов relay; куда сервер ведёт ретранслятор мастера (TCP)
    turn_host: str = ""
    turn_port: int = 3478
    turn_external_ip: str = ""
    turn_relay_ip: str = ""
    turn_relay_ports: tuple[int, int] = (49160, 49200)
    turn_upstream: tuple[str, int] = ("127.0.0.1", 3478)
    # Наибольший файл релиза или профиля, который принимает портал
    upload_max: int = 8 << 30
    # Журнал парка (C3): сколько дней сервер хранит обнаружения машин
    journal_days: int = 365
    # Картинки журнала (C6): где ещё, кроме каталога данных, администратор может выбрать папку — диски хоста
    frames_roots: tuple[Path, ...] = ()

    @property
    def db_path(self) -> Path:
        return self.data_dir / "monitor.db"

    def file(self, name: str) -> Path:
        return self.data_dir / name


def _int(name: str, default: int) -> int:
    value = os.environ.get(name, "")
    return int(value) if value.strip() else default


def _port(name: str, default: int) -> int:
    value = _int(name, default)
    if not 1 <= value <= 65535:
        raise SystemExit(f"{name}={value} is not a port")
    return value


def _ports(name: str, default: tuple[int, int]) -> tuple[int, int]:
    # «начало-конец», пусто — по умолчанию
    value = os.environ.get(name, "").strip()
    if not value:
        return default
    low, _, high = value.partition("-")
    if not (low.strip().isdigit() and high.strip().isdigit() and 1 <= int(low) <= int(high) <= 65535):
        raise SystemExit(f"{name}={value} is not a port range")
    return int(low), int(high)


def _host(value: str) -> str:
    # Имя или IP для адресов TURN, которые получают платы и браузеры; IPv6 — в скобках или без них, адрес разбирается
    value = value.strip()
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    if not value:
        return ""
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        pass
    labels = value.rstrip(".").split(".")
    if len(value) > 253 or not all(re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label) for label in labels):
        raise SystemExit(f"Bad TURN host {value!r}")
    return value.rstrip(".")


def _endpoint(value: str, default: tuple[str, int]) -> tuple[str, int]:
    # host:port, IPv6 — в скобках; пусто — по умолчанию
    value = value.strip()
    if not value:
        return default
    host, _, port = value.rpartition(":")
    if not host or not port.isascii() or not port.isdigit() or not 1 <= int(port) <= 65535:
        raise SystemExit(f"Bad host:port {value!r}")
    return host.strip("[]"), int(port)


def load() -> Settings:
    data_dir = Path(os.environ.get("MONITOR_DATA", "/var/lib/monitor"))
    turn_port = _port("MONITOR_TURN_PORT", 3478)
    settings = Settings(
        data_dir=data_dir,
        static_dir=Path(os.environ.get("MONITOR_STATIC", str(Path(__file__).resolve().parent.parent / "static"))),
        bind=os.environ.get("MONITOR_BIND", "0.0.0.0"),
        agents_port=_int("MONITOR_AGENTS_PORT", 10443),
        portal_port=_int("MONITOR_PORTAL_PORT", 8443),
        internal_port=_int("MONITOR_INTERNAL_PORT", 8444),
        machines_port=_int("MONITOR_MACHINES_PORT", 8445),
        map_dir=Path(os.environ.get("MONITOR_MAP_DIR", "/var/lib/monitor/journal")),
        turn_host=_host(os.environ.get("MONITOR_TURN_HOST", "")),
        turn_port=turn_port,
        turn_external_ip=os.environ.get("MONITOR_TURN_EXTERNAL_IP", "").strip(),
        turn_relay_ip=os.environ.get("MONITOR_TURN_RELAY_IP", "").strip(),
        turn_relay_ports=_ports("MONITOR_TURN_RELAY_PORTS", (49160, 49200)),
        turn_upstream=_endpoint(os.environ.get("MONITOR_TURN_UPSTREAM", ""), ("127.0.0.1", turn_port)),
        upload_max=_int("MONITOR_UPLOAD_MAX", 8 << 30),
        journal_days=max(1, _int("MONITOR_JOURNAL_DAYS", 365)),
        frames_roots=tuple(Path(p.strip()) for p in os.environ.get("MONITOR_FRAMES_ROOTS", "/mnt").split(",") if p.strip().startswith("/")),
    )
    server = read_server(data_dir)
    settings.domain = str(server.get("domain") or "").strip().lower().rstrip(".")
    settings.ips = [str(ip) for ip in server.get("ips") or []]
    explicit = [a.strip() for a in os.environ.get("MONITOR_ADVERTISE", "").split(",") if a.strip()]
    port = settings.public_agents_port = _int("MONITOR_PUBLIC_AGENTS_PORT", settings.agents_port)
    if explicit:
        settings.advertise = explicit
    else:
        # По умолчанию — домен или IP сервера (кроме loopback) с портом агентов, который видят машины
        suffix = "" if port == 443 else f":{port}"
        hosts = [settings.domain] if settings.domain else [ip for ip in settings.ips if not ip.startswith("127.") and ip != "::1"]
        settings.advertise = [(f"[{h}]" if ":" in h else h) + suffix for h in hosts]
    settings.public_portal_port = _int("MONITOR_PUBLIC_PORTAL_PORT", settings.portal_port)
    settings.public_machines_port = _int("MONITOR_PUBLIC_MACHINES_PORT", settings.machines_port)
    if settings.domain:
        portal = settings.public_portal_port
        settings.machine_url = f"https://{{host}}.{settings.domain}{'' if portal == 443 else f':{portal}'}/"
    return settings


def read_server(data_dir: Path) -> dict:
    try:
        value = json.loads((data_dir / "server.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def write_server(data_dir: Path, value: dict) -> None:
    data_dir.mkdir(parents=True, exist_ok=True)
    path = data_dir / "server.json"
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(json.dumps(value, ensure_ascii=False, indent=1).encode("utf-8"))
    os.replace(tmp, path)
