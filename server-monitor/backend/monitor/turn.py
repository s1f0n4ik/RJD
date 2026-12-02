# coturn: общий секрет TURN REST и рабочий конфиг из шаблона; учётные данные — HMAC-SHA1 от секрета

import base64
import hashlib
import hmac
import ipaddress
import os
import secrets
from pathlib import Path

from monitor.config import Settings

SECRET_FILE = "turn-secret"
CONF_DIR = "coturn"
# Пользователь nobody в образе coturn
COTURN_UID = 65534
TEMPLATE = Path(os.environ.get("MONITOR_TURN_TEMPLATE", str(Path(__file__).resolve().parent.parent.parent / "coturn" / "turnserver.conf")))


def secret(data_dir: Path) -> str:
    # Создаётся, только если файла нет или он пуст. Файл не читается (права, сбой диска) — ошибка: новый секрет разошёлся бы
    # с тем, что уже загрузил coturn, и все учётные данные стали бы неверными
    path = data_dir / SECRET_FILE
    try:
        value = path.read_text(encoding="ascii").strip()
        if value:
            return value
    except FileNotFoundError:
        pass
    value = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as handle:
        handle.write(value)
    return value


def realm(settings: Settings) -> str:
    return settings.domain or "rjd-monitor"


def _relayable(ip: str) -> bool:
    try:
        address = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return not (address.is_loopback or address.is_unspecified)


def render(settings: Settings) -> Path:
    # Рабочий конфиг читает только пользователь coturn: в нём общий секрет. Встречный relay-кандидат на внешнем адресе
    # coturn переводит в свой relay-адрес; исключением из запрета частных сетей становится только он: заданный relay-адрес
    # (coturn за NAT), иначе внешний. Без них исключений нет — relay-адреса coturn на публичном IP и так не запрещены
    conf_dir = settings.data_dir / CONF_DIR
    conf_dir.mkdir(exist_ok=True)
    external_ip, relay_ip = settings.turn_external_ip, settings.turn_relay_ip
    peers = [relay_ip] if relay_ip else [external_ip] if external_ip else []
    # Loopback сервера (внутренний порт, сам coturn) ретранслятору недоступен, даже если адрес есть в сертификате
    allowed = "\n".join(f"allowed-peer-ip={ip}" for ip in dict.fromkeys(peers) if _relayable(ip))
    addresses = []
    if relay_ip:
        addresses.append(f"relay-ip={relay_ip}")
    if external_ip:
        addresses.append(f"external-ip={external_ip}/{relay_ip}" if relay_ip else f"external-ip={external_ip}")
    text = (TEMPLATE.read_text(encoding="utf-8")
            .replace("@SECRET@", secret(settings.data_dir))
            .replace("@REALM@", realm(settings))
            .replace("@PORT@", str(settings.turn_port))
            .replace("@MIN_PORT@", str(settings.turn_relay_ports[0]))
            .replace("@MAX_PORT@", str(settings.turn_relay_ports[1]))
            .replace("@ALLOWED@", allowed)
            .replace("@EXTERNAL@", "\n".join(addresses)))
    path = conf_dir / "turnserver.conf"
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)
    if hasattr(os, "chown"):
        try:
            os.chown(tmp, COTURN_UID, COTURN_UID)
            os.chown(conf_dir, COTURN_UID, COTURN_UID)
            os.chmod(conf_dir, 0o700)
        except PermissionError:
            pass
    os.replace(tmp, path)
    return path


def credentials(data_dir: Path, who: str, expires: int) -> dict:
    # TURN REST: username = <срок>:<кто>, credential = base64(HMAC-SHA1(secret, username)); тот же срок — та же подпись
    username = f"{expires}:{who}"
    digest = hmac.new(secret(data_dir).encode("ascii"), username.encode("utf-8"), hashlib.sha1).digest()
    return {"username": username, "credential": base64.b64encode(digest).decode("ascii"), "expires": expires}
