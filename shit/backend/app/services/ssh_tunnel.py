# SSH через wstunnel (ADR 0008): переключатель в ssh-tunnel.json, ключ — префикс пути в ssh-tunnel-secret.
# Контейнер ssh-tunnel следит за обоими файлами и пишет своё состояние в ssh-tunnel-state.json.
import base64
import json
import logging
import re
import secrets
from pathlib import Path
from typing import Optional

from app.config import settings
from app.services.remote_settings import write_file

logger = logging.getLogger(__name__)

KEY_BYTES = 32
_KEY = re.compile(r"[A-Za-z0-9_-]{43}")


def _read_json(path: str) -> Optional[dict]:
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as error:
        logger.error(f"SSH tunnel: cannot read {path}: {error}")
        return None
    return value if isinstance(value, dict) else None


def key() -> Optional[str]:
    try:
        value = Path(settings.SSH_TUNNEL_SECRET_FILE).read_text(encoding="ascii").strip()
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as error:
        logger.error(f"SSH tunnel: cannot read {settings.SSH_TUNNEL_SECRET_FILE}: {error}")
        return None
    return value if _KEY.fullmatch(value) else None


def regenerate() -> str:
    # 32 случайных байта в base64url без «=»: годится в путь запроса как есть
    value = base64.urlsafe_b64encode(secrets.token_bytes(KEY_BYTES)).decode().rstrip("=")
    write_file(settings.SSH_TUNNEL_SECRET_FILE, value.encode(), 0o600)
    return value


def load() -> dict:
    data = _read_json(settings.SSH_TUNNEL_FILE) or {}
    return {"enabled": data.get("enabled") is True, "key": key()}


# Ключ создаётся при первом включении; выключение ключ не трогает
def save(enabled: bool) -> None:
    if enabled and key() is None:
        regenerate()
    data = _read_json(settings.SSH_TUNNEL_FILE) or {}
    if data.get("enabled") is enabled:
        return
    data["enabled"] = enabled
    write_file(settings.SSH_TUNNEL_FILE, json.dumps(data).encode(), 0o600)


def state() -> Optional[dict]:
    return _read_json(settings.SSH_TUNNEL_STATE_FILE)
