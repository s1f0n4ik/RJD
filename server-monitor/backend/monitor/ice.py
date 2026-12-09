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


def turn_hosts(settings: Settings) -> list[tuple[str, int]]:
    # Адреса coturn без настроек экрана «Сеть»: явный, иначе домен, иначе адреса сервера (не loopback); порт — coturn
    if settings.turn_host:
        hosts = [settings.turn_host]
    elif settings.domain:
        hosts = [settings.domain]
    else:
        hosts = [ip for ip in settings.ips if not ip.startswith("127.") and ip != "::1"]
    return [(host.strip("[]"), settings.turn_port) for host in hosts]


def servers(settings: Settings, who: str, expires: int, hosts: Optional[list[tuple[str, int]]] = None) -> Optional[dict]:
    # {"ice_servers": [...], "expires": unix-время}; None — адрес coturn не известен (список не выдаётся).
    # Строки — по адресам в порядке приоритета, у каждого udp и tcp; учётные данные общие (секрет одного coturn)
    hosts = turn_hosts(settings) if hosts is None else hosts
    if not hosts:
        return None
    creds = turn.credentials(settings.data_dir, who, expires)
    rows = [{"urls": f"turn:{f'[{host}]' if ':' in host else host}:{port}?transport={transport}", "username": creds["username"],
             "credential": creds["credential"]} for host, port in hosts for transport in ("udp", "tcp")]
    return {"ice_servers": rows, "expires": expires}


def machine_message(settings: Settings, machine_id: int, key_fp: str, now: Optional[float] = None,
                    hosts: Optional[list[tuple[str, int]]] = None) -> tuple[dict, float]:
    # Сообщение ice агенту и время следующей выдачи; без адреса coturn — пустой список (агент убирает прежний).
    # В имени — ключ машины: после привязки другого ключа подпись новая и в том же окне
    window = int((time.time() if now is None else now) // WINDOW_S)
    key = hashlib.sha256(key_fp.encode("utf-8")).hexdigest()[:12]
    issued = servers(settings, f"m{machine_id}k{key}", (window + 1 + WINDOWS_AHEAD) * WINDOW_S, hosts)
    if issued is None:
        return {"t": "ice", "ice_servers": [], "expires": None}, NEVER
    return {"t": "ice", **issued}, (window + 1) * WINDOW_S


def browser_answer(settings: Settings, machine_id: int, hosts: Optional[list[tuple[str, int]]] = None) -> dict:
    # Ответ на /api/remote/ice приложения машины на удалённом входе: только через coturn сервера; expires — когда брать снова
    issued = servers(settings, f"b{machine_id}", int(time.time()) + BROWSER_TTL_S, hosts)
    if issued is None:
        return {"ice_servers": [], "relay_only": True, "expires": None}
    return {**issued, "relay_only": True}


def due(renew_at: float) -> bool:
    return time.time() >= renew_at
