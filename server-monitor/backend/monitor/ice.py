# Списки ICE от сервера (B5): coturn сервера с учётными данными TURN REST. Машине — по недельным окнам: в одном окне подпись
# та же (переподключение агента не меняет ревизию пакетов плат), срок — 28–35 суток от выдачи, новые — с началом следующего
# окна. Браузеру удалённого входа — на 12 часов, со сроком в ответе. Строку ретранслятора мастера (TCP агента в ЛВС машины)
# мастер выводит из учётных данных машины сам
import hashlib
import time
from typing import Optional

from monitor import turn
from monitor.config import Settings

WINDOW_S = 7 * 86400
# Срок — конец окна выдачи плюс столько окон
WINDOWS_AHEAD = 4
BROWSER_TTL_S = 12 * 3600
# Адрес coturn не известен: пустой список, повторять не нужно
NEVER = float("inf")


def turn_host(settings: Settings) -> str:
    # Адрес coturn, который видят платы и браузеры: явный, иначе домен, иначе первый адрес сервера (не loopback)
    if settings.turn_host:
        return settings.turn_host
    if settings.domain:
        return settings.domain
    return next((ip for ip in settings.ips if not ip.startswith("127.") and ip != "::1"), "")


def servers(settings: Settings, who: str, expires: int) -> Optional[dict]:
    # {"ice_servers": [...], "expires": unix-время}; None — адрес coturn не известен (список не выдаётся)
    host = turn_host(settings)
    if not host:
        return None
    creds = turn.credentials(settings.data_dir, who, expires)
    authority = f"[{host}]" if ":" in host else host
    rows = [{"urls": f"turn:{authority}:{settings.turn_port}?transport={transport}", "username": creds["username"],
             "credential": creds["credential"]} for transport in ("udp", "tcp")]
    return {"ice_servers": rows, "expires": expires}


def machine_message(settings: Settings, machine_id: int, key_fp: str, now: Optional[float] = None) -> tuple[dict, float]:
    # Сообщение ice агенту и время следующей выдачи; без адреса coturn — пустой список (агент убирает прежний).
    # В имени — ключ машины: после привязки другого ключа подпись новая и в том же окне
    window = int((time.time() if now is None else now) // WINDOW_S)
    key = hashlib.sha256(key_fp.encode("utf-8")).hexdigest()[:12]
    issued = servers(settings, f"m{machine_id}k{key}", (window + 1 + WINDOWS_AHEAD) * WINDOW_S)
    if issued is None:
        return {"t": "ice", "ice_servers": [], "expires": None}, NEVER
    return {"t": "ice", **issued}, (window + 1) * WINDOW_S


def browser_answer(settings: Settings, machine_id: int) -> dict:
    # Ответ на /api/remote/ice приложения машины на удалённом входе: только через coturn сервера; expires — когда брать снова
    issued = servers(settings, f"b{machine_id}", int(time.time()) + BROWSER_TTL_S)
    if issued is None:
        return {"ice_servers": [], "relay_only": True, "expires": None}
    return {**issued, "relay_only": True}


def due(renew_at: float) -> bool:
    return time.time() >= renew_at
