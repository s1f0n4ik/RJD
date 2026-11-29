# Настройки процесса: порты и каталоги из окружения, домен и адреса сервера из server.json (пишет monitor init)

import json
import os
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
    domain: str = ""
    ips: list[str] = field(default_factory=list)
    # Адреса «host:port», которые сервер сообщает агентам в их пул адресов
    advertise: list[str] = field(default_factory=list)
    # Адрес машины на портале с подстановкой {host} — при домене; без домена машина открывается с портала
    machine_url: str = ""
    # Офлайн-карта портала: файлы журнала машины (map/, tiles/russia.mbtiles)
    map_dir: Path = Path("/var/lib/monitor/journal")

    @property
    def db_path(self) -> Path:
        return self.data_dir / "monitor.db"

    def file(self, name: str) -> Path:
        return self.data_dir / name


def _int(name: str, default: int) -> int:
    value = os.environ.get(name, "")
    return int(value) if value.strip() else default


def load() -> Settings:
    data_dir = Path(os.environ.get("MONITOR_DATA", "/var/lib/monitor"))
    settings = Settings(
        data_dir=data_dir,
        static_dir=Path(os.environ.get("MONITOR_STATIC", str(Path(__file__).resolve().parent.parent / "static"))),
        bind=os.environ.get("MONITOR_BIND", "0.0.0.0"),
        agents_port=_int("MONITOR_AGENTS_PORT", 443),
        portal_port=_int("MONITOR_PORTAL_PORT", 8443),
        internal_port=_int("MONITOR_INTERNAL_PORT", 8444),
        map_dir=Path(os.environ.get("MONITOR_MAP_DIR", "/var/lib/monitor/journal")),
    )
    server = read_server(data_dir)
    settings.domain = str(server.get("domain") or "").strip().lower().rstrip(".")
    settings.ips = [str(ip) for ip in server.get("ips") or []]
    explicit = [a.strip() for a in os.environ.get("MONITOR_ADVERTISE", "").split(",") if a.strip()]
    if explicit:
        settings.advertise = explicit
    else:
        # По умолчанию — домен или IP сервера (кроме loopback) с портом агентов, который видят машины
        port = _int("MONITOR_PUBLIC_AGENTS_PORT", settings.agents_port)
        suffix = "" if port == 443 else f":{port}"
        hosts = [settings.domain] if settings.domain else [ip for ip in settings.ips if not ip.startswith("127.") and ip != "::1"]
        settings.advertise = [(f"[{h}]" if ":" in h else h) + suffix for h in hosts]
    if settings.domain:
        portal = _int("MONITOR_PUBLIC_PORTAL_PORT", settings.portal_port)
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
