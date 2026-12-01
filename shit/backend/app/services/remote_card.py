# Карточка машины под управлением сервера парка (ADR 0009). Главный экземпляр вида, номера и IMEI — на сервере:
# агент записывает его копию в паспорт и в remote-card.json. Пока этот файл есть и удалённый доступ включён, правка
# этих полей на машине не применяется, а сохраняется запросом в remote-card-request.json; агент передаёт его серверу.
# Часовой пояс сервер не ведёт
import json
import threading
import time
from pathlib import Path
from typing import Any, Optional

from app.config import settings
from app.services import remote_settings

FIELDS = ("series", "serial", "imei")
LIMITS = {"series": 64, "serial": 32, "imei": 15}
CARD_FILE = "remote-card.json"
REQUEST_FILE = "remote-card-request.json"
OUTCOMES = ("accepted", "rejected")
_LOCK = threading.Lock()


def _path(name: str) -> str:
    return str(Path(settings.REMOTE_SETTINGS_FILE).with_name(name))


def _read(name: str) -> Any:
    try:
        with open(_path(name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _write(name: str, value: dict) -> None:
    remote_settings.write_file(_path(name), json.dumps(value, ensure_ascii=False, indent=2).encode("utf-8"), 0o600)


def _remove(name: str) -> None:
    Path(_path(name)).unlink(missing_ok=True)


def clean(value: Any) -> Optional[dict]:
    # Поля карточки строками в своих пределах; не словарь или не строка — испорченное значение
    if not isinstance(value, dict) or not all(isinstance(value.get(key, ""), str) for key in FIELDS):
        return None
    return {key: value.get(key, "").strip()[:LIMITS[key]] for key in FIELDS}


def _stamp(value: Any) -> Optional[int]:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None


def _server() -> Optional[dict]:
    data = _read(CARD_FILE)
    if not isinstance(data, dict) or _stamp(data.get("rev")) is None or clean(data.get("card")) is None:
        return None
    return data


def managed() -> bool:
    # Машина привязана к серверу: копия карточки от него получена и удалённый доступ включён
    return _server() is not None and remote_settings.load_settings()["enabled"]


def request() -> Optional[dict]:
    data = _read(REQUEST_FILE)
    if not isinstance(data, dict) or _stamp(data.get("at")) is None or clean(data.get("card")) is None:
        return None
    return {"card": clean(data["card"]), "at": data["at"]}


def view() -> dict:
    # Для раздела карточки и агента: ведёт ли сервер карточку, запрос в ожидании, исход последнего запроса
    server = _server()
    last = server.get("last_request") if server else None
    if not (isinstance(last, dict) and last.get("outcome") in OUTCOMES and _stamp(last.get("at")) and clean(last.get("card"))):
        last = None
    on = server is not None and remote_settings.load_settings()["enabled"]
    return {"managed": on, "rev": server["rev"] if server else None, "request": request() if on else None,
            "last_request": {"outcome": last["outcome"], "at": last["at"], "card": clean(last["card"])} if last else None}


def save_request(card: dict) -> dict:
    # Новый запрос заменяет прежний неотвеченный: сервер видит последнюю правку машины
    with _LOCK:
        value = {"card": clean(card), "at": int(time.time() * 1000)}
        _write(REQUEST_FILE, value)
        return value


def cancel_request() -> None:
    # Правка вернула значения сервера: ждать нечего
    with _LOCK:
        _remove(REQUEST_FILE)


def apply_server(card: dict, rev: int, resolved: Optional[dict]) -> bool:
    # Копия карточки с сервера; False — правка старше уже записанной (повтор после переподключения), ничего не меняется.
    # resolved — ответ сервера на запрос машины: запрос с тем же временем снимается, исход остаётся для раздела
    with _LOCK:
        current = _server()
        if current and current["rev"] > rev:
            return False
        value = {"rev": rev, "card": clean(card), "last_request": current.get("last_request") if current else None}
        pending = request()
        if resolved and pending and pending["at"] == resolved.get("at") and resolved.get("outcome") in OUTCOMES:
            value["last_request"] = {"outcome": resolved["outcome"], "at": pending["at"], "card": pending["card"]}
            _remove(REQUEST_FILE)
        _write(CARD_FILE, value)
        return True


def forget() -> None:
    # Машина больше не привязана к серверу (карточку удалили, новый ключ): карточка снова правится на месте
    with _LOCK:
        _remove(CARD_FILE)
        _remove(REQUEST_FILE)
