# Настройки удалённого доступа машины в /data/remote.json: список адресов сервера и список ICE-серверов для видео
import ipaddress
import json
import logging
import os
import re
import socket
import threading
import time
from pathlib import Path
from typing import Any, Optional

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization

from app.config import settings

logger = logging.getLogger(__name__)

SOURCES = ("server", "manual", "default")
ICE_SCHEMES = ("stun", "turn", "turns")
ICE_PATHS = ("direct", "relay")
DEFAULT_SERVER_PORT = 443
DEFAULT_RELAY_PORT = 3478
# Адрес-ключ строки ретранслятора мастера в разделе и переключателях: без порта — переключатель переживает смену порта
RELAY_KEY = "turn:master?transport=tcp"
_OLD_RELAY_KEY = re.compile(r"turn:master:[0-9]{1,5}\?transport=tcp")
# Состояния агента, в которых учётные данные сервера платам не раздаются (доступ выключен, карточка отключена или ждёт)
_SERVER_OFF = ("off", "disabled", "wait")

# Строки ICE «по умолчанию»: встроенные адреса media-center (webrtc_session.cpp) и браузера (WebRTCManager.ts).
# Первым идёт STUN media-center: первый включённый STUN становится его stun-server, как без списка.
MC_ICE_HOST = "91.151.186.105"
DEFAULT_ICE = [
    {"urls": f"stun:{MC_ICE_HOST}:3478"},
    {"urls": "stun:stun.l.google.com:19302"},
    {"urls": f"turn:{MC_ICE_HOST}:3478?transport=udp", "username": "niac", "credential": "VniiTest"},
    {"urls": "turn:172.25.78.169:3478?transport=udp", "username": "niac", "credential": "VniiTest"},
]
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


def split_server(value: str) -> Optional[tuple[str, int]]:
    # host[:port]; IPv6 — в квадратных скобках
    value = value.strip()
    if value.startswith("["):
        close = value.find("]")
        if close < 2:
            return None
        host, rest = value[1:close], value[close + 1:]
        if (rest and not rest.startswith(":")) or not _ipv6(host):
            return None
        port = rest[1:]
    else:
        host, _, port = value.partition(":")
        if ":" in port:
            return None
    if not host or any(c in host for c in "/@?# \\"):
        return None
    # isdigit() пропускает «²» и другие цифры вне ASCII, на которых int() падает
    if port and (not _ICE_PORT.fullmatch(port) or not 1 <= int(port) <= 65535):
        return None
    return host, int(port) if port else DEFAULT_SERVER_PORT


def server_endpoint(address: str) -> tuple[str, int]:
    # Один адрес в разных написаниях: имя без учёта регистра, порт по умолчанию, формы записи IPv6
    host, port = split_server(address)
    try:
        host = str(ipaddress.ip_address(host))
    except ValueError:
        host = host.lower()
    return host, port


def _ipv6(host: str) -> bool:
    try:
        ipaddress.IPv6Address(host)
    except ValueError:
        return False
    return "%" not in host


_ICE_HOST = re.compile(r"[A-Za-z0-9.-]+")
_ICE_PORT = re.compile(r"[0-9]{1,5}")


# URL ICE в грамматике разбора media-center (webrtc/ice-servers.cpp)
def _valid_url(url: str) -> bool:
    scheme, colon, endpoint = url.partition(":")
    if not colon or scheme not in ICE_SCHEMES:
        return False
    endpoint = endpoint[2:] if endpoint.startswith("//") else endpoint
    endpoint, mark, query = endpoint.partition("?")
    if mark and (scheme == "stun" or query not in ("transport=udp", "transport=tcp")):
        return False
    if endpoint.startswith("["):
        close = endpoint.find("]")
        host, rest = endpoint[1:close], endpoint[close + 1:]
        if close < 2 or not _ipv6(host) or (rest and not rest.startswith(":")):
            return False
        port = rest[1:] if rest else None
    else:
        host, colon, port = endpoint.partition(":")
        if not _ICE_HOST.fullmatch(host):
            return False
        port = port if colon else None
    return port is None or (bool(_ICE_PORT.fullmatch(port)) and 1 <= int(port) <= 65535)


# Запись RTCIceServer → строки по одному адресу с учётными данными; неверная — None.
def _flatten(entry: Any) -> Optional[list[dict]]:
    if not isinstance(entry, dict):
        return None
    urls = entry.get("urls")
    urls = [urls] if isinstance(urls, str) else urls
    if not isinstance(urls, list) or not urls or not all(isinstance(url, str) and _valid_url(url) for url in urls):
        return None
    credentials = {}
    for key in ("username", "credential"):
        if key in entry:
            if not isinstance(entry[key], str):
                return None
            credentials[key] = entry[key]
    if any(not url.startswith("stun:") for url in urls) and not (credentials.get("username") and credentials.get("credential")):
        return None
    # Общие учётные данные записи — только адресам TURN: STUN из той же записи не разносит пароль
    return [{"urls": url, **({} if url.startswith("stun:") else credentials)} for url in urls]


# Ручная строка ICE: адрес, учётные данные для TURN, путь direct|relay, включена; неверная — None.
def _manual_row(entry: Any) -> Optional[dict]:
    if not isinstance(entry, dict) or not isinstance(entry.get("urls"), str):
        return None
    # У STUN учётных данных нет: оставшиеся от прежней строки TURN не раздаются платам и браузеру
    keys = ("urls",) if entry["urls"].startswith("stun:") else ("urls", "username", "credential")
    rows = _flatten({key: entry[key] for key in keys if key in entry and entry[key] != ""})
    path, enabled = entry.get("path", "direct"), entry.get("enabled", True)
    if rows is None or path not in ICE_PATHS or type(enabled) is not bool:
        return None
    return {"source": "manual", **rows[0], "path": path, "enabled": enabled}


# Строки, которые прислал сервер (пишет агент, этап B5), и выведенная из них строка ретранслятора мастера: TCP-порт агента
# в ЛВС машины с теми же учётными данными, пока агент слушает его. Адрес строки — ключ RELAY_KEY; плате уходит адрес мастера
# в её сети и порт ретранслятора.
def server_ice() -> list[dict]:
    data = _read(settings.REMOTE_ICE_FILE)
    entries = data.get("ice_servers") if isinstance(data, dict) else None
    expires = data.get("expires") if isinstance(data, dict) else None
    # Срок учётных данных прошёл (агент давно без связи с сервером): coturn их не примет
    if type(expires) in (int, float) and expires <= time.time():
        return []
    rows: list[dict] = []
    for entry in entries if isinstance(entries, list) else []:
        flat = _flatten(entry)
        if flat is None:
            _report(f"Remote settings: invalid ICE server in {settings.REMOTE_ICE_FILE} is skipped")
            continue
        # Путь — для раздела (ретранслятор мастера или напрямую); платам и браузеру не уходит
        path = entry.get("path") if entry.get("path") in ICE_PATHS else "direct"
        rows += [{**row, "path": path} for row in flat]
    # Порт, на котором ретранслятор агента действительно слушает; нет — порт занят чужой службой или агент прежний
    port = data.get("relay_port") if isinstance(data, dict) else None
    turn = next((row for row in rows if row["urls"].startswith("turn:")), None)
    if turn and type(port) is int and 1 <= port <= 65535:
        rows.append({"urls": RELAY_KEY, "username": turn["username"], "credential": turn["credential"], "path": "relay", "port": port})
    return rows


def local_address(peer_ip: str) -> Optional[str]:
    # Адрес мастера, с которого он ходит к этому IP (сеть хоста): connect у UDP пакетов не шлёт
    try:
        family = socket.AF_INET6 if ":" in peer_ip else socket.AF_INET
        with socket.socket(family, socket.SOCK_DGRAM) as probe:
            probe.connect((peer_ip, 9))
            return probe.getsockname()[0]
    except (OSError, ValueError):
        return None


def _server_rows(value: Any) -> list[dict]:
    rows = []
    for row in value if isinstance(value, list) else []:
        address = row.get("address") if isinstance(row, dict) else None
        if (not isinstance(address, str) or not split_server(address) or row.get("source") not in SOURCES
                or type(row.get("enabled")) is not bool):
            _report(f"Remote settings: invalid server address row {row!r} in {settings.REMOTE_SETTINGS_FILE} is skipped")
            continue
        rows.append({"address": address.strip(), "source": row["source"], "enabled": row["enabled"]})
    return rows


# Список ICE в remote.json: ручные строки целиком, у строк сервера и по умолчанию только переключатель.
def _ice_rows(value: Any) -> list[dict]:
    rows = []
    for index, row in enumerate(value if isinstance(value, list) else []):
        source = row.get("source") if isinstance(row, dict) else None
        if source == "manual":
            manual = _manual_row(row)
            if manual:
                rows.append(manual)
                continue
        elif source in SOURCES and isinstance(row.get("urls"), str) and type(row.get("enabled")) is bool:
            # Ключ ретранслятора первой редакции B5 был с портом
            urls = RELAY_KEY if source == "server" and _OLD_RELAY_KEY.fullmatch(row["urls"]) else row["urls"]
            rows.append({"source": source, "urls": urls, "enabled": row["enabled"]})
            continue
        # Без содержимого строки: в ручной строке TURN лежит пароль
        _report(f"Remote settings: invalid ICE row #{index} (source {source!r}) in {settings.REMOTE_SETTINGS_FILE} is skipped")
    return rows


# Старый блок ice {mode, manual} (этапы A2–A3) в строки с тем же действующим списком.
def _migrate_ice(old: dict) -> list[dict]:
    mode = old.get("mode", "default")
    manual = []
    for entry in old.get("manual") if isinstance(old.get("manual"), list) else []:
        for row in _flatten(entry) or []:
            path = entry.get("path", "direct")
            row = {"urls": row["urls"]} if row["urls"].startswith("stun:") else row
            manual.append({"source": "manual", **row, "path": path if path in ICE_PATHS else "direct", "enabled": mode == "manual"})
    replace = (mode == "manual" and manual) or (mode == "server" and server_ice())
    defaults = [{"source": "default", "urls": row["urls"], "enabled": False} for row in DEFAULT_ICE] if replace else []
    # В режимах default и manual список сервера не использовался: его строки переносятся выключенными
    servers = [{"source": "server", "urls": row["urls"], "enabled": False} for row in server_ice()] if mode != "server" else []
    return manual + defaults + servers


def _stored() -> dict:
    data = _read(settings.REMOTE_SETTINGS_FILE)
    data = data if isinstance(data, dict) else {}
    if "servers" in data:
        servers = _server_rows(data["servers"])
    else:
        old = data.get("server").strip() if isinstance(data.get("server"), str) else ""
        servers = [{"address": old, "source": "manual", "enabled": True}] if old and split_server(old) else []
    if isinstance(data.get("ice"), dict):
        ice = _migrate_ice(data["ice"])
    elif "servers" not in data and not isinstance(data.get("ice"), list):
        # Файл прежних этапов без блока ice — это был режим default
        ice = _migrate_ice({})
    else:
        ice = _ice_rows(data.get("ice"))
    return {**data, "servers": servers, "ice": ice}


# Действующий список ICE в порядке «сервер, вручную, по умолчанию»; у строк сервера и по умолчанию свой переключатель.
def _effective_ice(stored: list[dict]) -> list[dict]:
    toggles = {(row["source"], row["urls"]): row["enabled"] for row in stored if row["source"] != "manual"}
    def foreign(source: str, rows: list[dict]) -> list[dict]:
        return [{"source": source, "path": "direct", **row, "enabled": toggles.get((source, row["urls"]), True)} for row in rows]
    return foreign("server", server_ice()) + [row for row in stored if row["source"] == "manual"] + foreign("default", DEFAULT_ICE)


# Список ICE для плат и браузера; None — у media-center и браузера свои адреса: включены только строки по умолчанию или ничего.
# relay_host — адрес мастера для строки ретранслятора (плате — в её сети). Браузеру ЛВС строк сервера нет: в них учётные
# данные машины на недели, а платы он видит напрямую
def ice_servers(relay_host: Optional[str] = None, browser: bool = False) -> Optional[list[dict]]:
    # Строки сервера — только пока агент не сообщил, что доступ выключен, карточка отключена или ждёт подтверждения
    # (файл агента мог не удалиться). Браузеру — явный список, даже пустой: встроенные адреса он берёт только по None
    state = _read(settings.REMOTE_STATE_FILE)
    server_on = not (isinstance(state, dict) and state.get("state") in _SERVER_OFF)
    rows, hidden = [], False
    for row in _effective_ice(_stored()["ice"]):
        if not row["enabled"]:
            continue
        if row["source"] == "server":
            if browser or not server_on or (row["urls"] == RELAY_KEY and not relay_host):
                hidden = True
                continue
            if row["urls"] == RELAY_KEY:
                host = f"[{relay_host}]" if ":" in relay_host else relay_host
                row = {**row, "urls": f"turn:{host}:{row['port']}?transport=tcp"}
        rows.append(row)
    if (not rows and not (browser and hidden)) or (len(rows) == len(DEFAULT_ICE) and all(row["source"] == "default" for row in rows)):
        return None
    return [{key: row[key] for key in ("urls", "username", "credential") if key in row} for row in rows]


FRAME_SIZES = ("original", "1080", "720", "480", "360")


# Картинки журнала на сервер парка: отправка включена, разрешение (исходное или вписать в формат), рамка на картинке.
# Нет блока или поле не по контракту — значение по умолчанию: включено, исходное, без рамки
def frames_options(value: Any) -> dict:
    value = value if isinstance(value, dict) else {}
    return {"enabled": value.get("enabled") is not False,
            "size": value.get("size") if value.get("size") in FRAME_SIZES else "original",
            "boxes": value.get("boxes") is True}


def load_settings() -> dict:
    stored = _stored()
    port = stored.get("relay_port")
    # Учётные данные строк сервера и по умолчанию разделу не нужны
    ice = [row if row["source"] == "manual" else {key: row[key] for key in ("source", "urls", "path", "enabled")}
           for row in _effective_ice(stored["ice"])]
    return {
        "enabled": stored.get("enabled") is True,
        "servers": stored["servers"],
        "install_allowed": stored.get("install_allowed") is True,
        "relay_port": port if type(port) is int and 1 <= port <= 65535 else DEFAULT_RELAY_PORT,
        "ice": ice,
        "frames": frames_options(stored.get("frames")),
    }


def _cert_info(cert: x509.Certificate) -> dict:
    digest = cert.fingerprint(hashes.SHA256()).hex().upper()
    return {"fingerprint": ":".join(digest[i:i + 2] for i in range(0, len(digest), 2)),
            "subject": cert.subject.rfc4514_string(), "not_after": cert.not_valid_after_utc.isoformat()}


# None — сертификата нет (проверка по публичным УЦ); broken — файл есть, но не читается: агент не подключается,
# раздел даёт его убрать или заменить
def ca_info() -> Optional[dict]:
    broken = {"fingerprint": "", "subject": "", "not_after": "", "broken": True}
    try:
        pem = Path(settings.REMOTE_CA_FILE).read_bytes()
    except FileNotFoundError:
        return None
    except OSError as error:
        _report(f"Remote settings: cannot read {settings.REMOTE_CA_FILE}: {error}")
        return broken
    try:
        return _cert_info(x509.load_pem_x509_certificate(pem))
    except ValueError:
        _report(f"Remote settings: {settings.REMOTE_CA_FILE} is not a PEM certificate")
        return broken


def write_file(path: str, data: bytes, mode: int) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".tmp")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        # Права — до публикации: после replace файл уже виден читателям
        os.chmod(tmp, mode)
        os.replace(tmp, target)
    except OSError:
        # Недописанная копия секрета не остаётся лежать рядом
        tmp.unlink(missing_ok=True)
        raise


def _check_servers(rows: list[dict], current: list[dict]) -> list[dict]:
    result = []
    for row in rows:
        address = row.get("address").strip() if isinstance(row.get("address"), str) else ""
        if row.get("source") not in SOURCES or type(row.get("enabled")) is not bool:
            raise ValueError("Invalid server address row")
        if not split_server(address):
            raise ValueError("Server address must be host[:port]")
        result.append({"address": address, "source": row["source"], "enabled": row["enabled"]})
    # Строки сервера и по умолчанию раздел только переставляет и выключает
    foreign = lambda items: sorted((row["source"], row["address"]) for row in items if row["source"] != "manual")
    if foreign(result) != foreign(current):
        raise ValueError("Server and default addresses changed meanwhile, reload the settings")
    # monitor.example и monitor.example:443 — один адрес для агента
    seen = [server_endpoint(row["address"]) for row in result]
    if any(seen.count(server_endpoint(row["address"])) > 1 for row in result if row["source"] == "manual"):
        raise ValueError("Duplicate server address")
    return result


def _check_ice(rows: list[dict], current: list[dict], stored: list[dict]) -> list[dict]:
    known = {(row["source"], row["urls"]) for row in current if row["source"] != "manual"}
    result = []
    for row in rows:
        source = row.get("source")
        if source == "manual":
            manual = _manual_row(row)
            if manual is None:
                raise ValueError("Invalid manual ICE server")
            result.append(manual)
        elif source in SOURCES and isinstance(row.get("urls"), str) and type(row.get("enabled")) is bool:
            # Строка, которой уже нет (сервер прислал новый список), просто пропускается
            if (source, row["urls"]) in known:
                result.append({"source": source, "urls": row["urls"], "enabled": row["enabled"]})
        else:
            raise ValueError("Invalid ICE row")
    # Переключатели строк, которых сейчас нет в форме (ретранслятор не занял порт, список сервера ещё не пришёл),
    # остаются как были: строка вернётся в прежнем положении
    shown = {(row["source"], row["urls"]) for row in result if row["source"] != "manual"}
    result += [row for row in stored if row["source"] != "manual" and (row["source"], row["urls"]) not in known | shown]
    if not any(row["enabled"] for row in _effective_ice(result)):
        raise ValueError("At least one ICE server must be enabled")
    return result


def _load_ca(ca_pem: str) -> x509.Certificate:
    try:
        cert = x509.load_pem_x509_certificate(ca_pem.encode())
    except ValueError:
        raise ValueError("Root certificate is not a PEM X.509 certificate")
    try:
        is_ca = cert.extensions.get_extension_for_class(x509.BasicConstraints).value.ca
    except x509.ExtensionNotFound:
        is_ca = False
    if not is_ca:
        raise ValueError("Root certificate is not a CA certificate")
    return cert


# Раздел и агент (строки от сервера) пишут remote.json по очереди
_WRITE_LOCK = threading.Lock()
SERVER_ROWS_MAX = 20


def set_server_rows(addresses: list[str]) -> list[dict]:
    # Строки сервера заменяются на прежних местах, новые встают после последней строки сервера (без них — в начало),
    # пропавшие удаляются; выключенная строка остаётся выключенной. Адрес сравнивается по хосту без учёта регистра
    # и порту: monitor.example и MONITOR.example:443 — одна строка. Адрес, уже записанный вручную или по умолчанию,
    # строкой сервера не дублируется. Всего строк не больше, чем принимает раздел: лишние строки сервера отбрасываются
    endpoint = server_endpoint
    declared: dict[tuple[str, int], str] = {}
    for address in addresses:
        address = address.strip() if isinstance(address, str) else ""
        if split_server(address) and endpoint(address) not in declared:
            declared[endpoint(address)] = address
    # Непустое объявление без единого годного адреса — ошибка отправителя: рабочий список не трогается
    if addresses and not declared:
        raise ValueError("No usable server address in the list")
    with _WRITE_LOCK:
        stored = _stored()
        rows = stored["servers"]
        others = [row for row in rows if row["source"] != "server"]
        taken = {endpoint(row["address"]) for row in others}
        room = max(0, SERVER_ROWS_MAX - len(others))
        wanted = [key for key in declared if key not in taken][:room]
        result, anchor, placed = [], 0, set()
        for row in rows:
            if row["source"] != "server":
                result.append(row)
                continue
            key = endpoint(row["address"])
            if key not in wanted or key in placed:
                continue
            placed.add(key)
            result.append(row)
            anchor = len(result)
        result[anchor:anchor] = [{"address": declared[key], "source": "server", "enabled": True} for key in wanted if key not in placed]
        if result == rows:
            return rows
        data = _read(settings.REMOTE_SETTINGS_FILE)
        data = data if isinstance(data, dict) else {}
        data.pop("server", None)
        data.update({"servers": result, "ice": stored["ice"]})
        write_file(settings.REMOTE_SETTINGS_FILE, json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"), 0o600)
        return result


# Проверяет и записывает настройки; ValueError — причина по-английски, файлы не меняются.
# Корневой сертификат: ca_pem — новый, ca_remove — убрать (проверка по публичным УЦ), иначе прежний.
def save_settings(values: dict, ca_pem: Optional[str], ca_remove: bool = False) -> None:
    with _WRITE_LOCK:
        _save_settings(values, ca_pem, ca_remove)


def _save_settings(values: dict, ca_pem: Optional[str], ca_remove: bool) -> None:
    stored = _stored()
    servers = _check_servers(values["servers"], stored["servers"])
    if ca_pem is not None and ca_remove:
        raise ValueError("Root certificate cannot be replaced and removed at once")
    cert = _load_ca(ca_pem) if ca_pem is not None else None
    if values["enabled"] and not any(row["enabled"] for row in servers):
        raise ValueError("Enabled remote access needs an enabled server address")
    if not 1 <= values["relay_port"] <= 65535:
        raise ValueError("Relay port must be 1..65535")
    ice = _check_ice(values["ice"], _effective_ice(stored["ice"]), stored["ice"])
    # Раздел прежней версии блока картинок не присылает: остаётся записанный
    frames = values.get("frames")
    if frames is None:
        frames = frames_options(stored.get("frames"))
    elif (type(frames.get("enabled")) is not bool or frames.get("size") not in FRAME_SIZES
          or type(frames.get("boxes")) is not bool):
        raise ValueError("Invalid journal pictures settings")

    data = _read(settings.REMOTE_SETTINGS_FILE)
    data = data if isinstance(data, dict) else {}
    data.pop("server", None)
    data.update({"enabled": values["enabled"], "servers": servers, "install_allowed": values["install_allowed"],
                 "relay_port": values["relay_port"], "ice": ice,
                 "frames": {"enabled": frames["enabled"], "size": frames["size"], "boxes": frames["boxes"]}})
    payload = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
    ca_file = Path(settings.REMOTE_CA_FILE)
    # Агент перечитывает оба файла сам. Порядок записи такой, чтобы между ними он не видел доверия шире задуманного:
    # «Убрать» (переход на публичные УЦ) — сначала настройки, потом удаление; новый УЦ — сначала он, потом настройки
    if cert is None:
        write_file(settings.REMOTE_SETTINGS_FILE, payload, 0o600)
        if ca_remove:
            ca_file.unlink(missing_ok=True)
        return
    try:
        previous_ca, restorable = ca_file.read_bytes(), True
    except FileNotFoundError:
        previous_ca, restorable = None, True
    except OSError:
        # Прежний файл не читается: вернуть его содержимое нечем, остаётся новый сертификат
        previous_ca, restorable = None, False
    write_file(settings.REMOTE_CA_FILE, cert.public_bytes(serialization.Encoding.PEM), 0o644)
    try:
        write_file(settings.REMOTE_SETTINGS_FILE, payload, 0o600)
    except OSError:
        # Настройки не записались — сертификат возвращается к прежнему, чтобы не разойтись с прежними настройками
        if restorable:
            if previous_ca is None:
                ca_file.unlink(missing_ok=True)
            else:
                write_file(settings.REMOTE_CA_FILE, previous_ca, 0o644)
        raise
