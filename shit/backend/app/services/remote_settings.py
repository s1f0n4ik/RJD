# Настройки удалённого доступа машины в /data/remote.json; блок ice — список ICE-серверов для видео
import json
import logging
from typing import Any, Optional

from app.config import settings

logger = logging.getLogger(__name__)

ICE_MODES = ("default", "server", "manual")
ICE_SCHEMES = ("stun", "turn", "turns")
_reported: set[str] = set()


def _report(problem: str) -> None:
    # Список читается при каждом опросе плат: одна и та же ошибка пишется в лог один раз
    if problem not in _reported:
        _reported.add(problem)
        logger.error(problem)


def _read(path: str) -> Any:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as error:
        _report(f"Remote settings: cannot read {path}: {error}")
        return None


def _servers(value: Any) -> Optional[list[dict]]:
    """Список в форме RTCIceServer браузера без служебных полей; неверный — None."""
    if not isinstance(value, list):
        return None
    servers = []
    for entry in value:
        if not isinstance(entry, dict):
            return None
        urls = entry.get("urls")
        urls = [urls] if isinstance(urls, str) else urls
        if not isinstance(urls, list) or not urls or not all(isinstance(url, str) and url for url in urls):
            return None
        if any(url.split(":", 1)[0] not in ICE_SCHEMES for url in urls):
            return None
        server: dict = {"urls": urls[0] if len(urls) == 1 else urls}
        for key in ("username", "credential"):
            if key in entry:
                if not isinstance(entry[key], str):
                    return None
                server[key] = entry[key]
        if any(not url.startswith("stun:") for url in urls) and not (server.get("username") and server.get("credential")):
            return None
        servers.append(server)
    return servers


def ice_servers() -> Optional[list[dict]]:
    """Действующий список ICE для плат и браузера; None — у media-center и браузера свои адреса по умолчанию."""
    data = _read(settings.REMOTE_SETTINGS_FILE)
    ice = data.get("ice") if isinstance(data, dict) else None
    ice = ice if isinstance(ice, dict) else {}
    mode = ice.get("mode", "default")
    if mode not in ICE_MODES:
        _report(f"Remote settings: unknown ice mode {mode!r}, built-in ICE servers are used")
        return None
    if mode == "default":
        return None
    if mode == "manual":
        source, raw = settings.REMOTE_SETTINGS_FILE, ice.get("manual")
    else:
        server = _read(settings.REMOTE_ICE_FILE)
        source, raw = settings.REMOTE_ICE_FILE, server.get("ice_servers") if isinstance(server, dict) else None
    servers = _servers(raw)
    if servers is None:
        if raw is not None:
            _report(f"Remote settings: invalid ICE list in {source} (mode {mode}), built-in ICE servers are used")
        return None
    return servers or None
