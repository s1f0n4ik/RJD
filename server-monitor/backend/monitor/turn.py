# coturn: общий секрет TURN REST и рабочий конфиг из шаблона; учётные данные — HMAC-SHA1 от секрета

import base64
import hashlib
import hmac
import os
import secrets
import time
from pathlib import Path

from monitor.config import Settings

SECRET_FILE = "turn-secret"
CONF_DIR = "coturn"
# Пользователь nobody в образе coturn
COTURN_UID = 65534
TEMPLATE = Path(os.environ.get("MONITOR_TURN_TEMPLATE", str(Path(__file__).resolve().parent.parent.parent / "coturn" / "turnserver.conf")))


def secret(data_dir: Path) -> str:
    path = data_dir / SECRET_FILE
    try:
        value = path.read_text(encoding="ascii").strip()
        if value:
            return value
    except OSError:
        pass
    value = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as handle:
        handle.write(value)
    return value


def realm(settings: Settings) -> str:
    return settings.domain or "rjd-monitor"


def render(settings: Settings, external_ip: str = "") -> Path:
    # Рабочий конфиг читает только пользователь coturn: в нём общий секрет
    conf_dir = settings.data_dir / CONF_DIR
    conf_dir.mkdir(exist_ok=True)
    allowed = "\n".join(f"allowed-peer-ip={ip}" for ip in [*settings.ips, *([external_ip] if external_ip else [])])
    text = (TEMPLATE.read_text(encoding="utf-8")
            .replace("@SECRET@", secret(settings.data_dir))
            .replace("@REALM@", realm(settings))
            .replace("@ALLOWED@", allowed)
            .replace("@EXTERNAL@", f"external-ip={external_ip}" if external_ip else ""))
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


def credentials(data_dir: Path, who: str, ttl_s: int) -> dict:
    # TURN REST: username = <срок>:<кто>, credential = base64(HMAC-SHA1(secret, username))
    username = f"{int(time.time()) + ttl_s}:{who}"
    digest = hmac.new(secret(data_dir).encode("ascii"), username.encode("utf-8"), hashlib.sha1).digest()
    return {"username": username, "credential": base64.b64encode(digest).decode("ascii"), "expires": int(time.time()) + ttl_s}
