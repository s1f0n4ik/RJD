# Доставка с сервера (B6, ADR 0007). Текущий релиз и профиль, которые предлагает сервер, агент скачивает сам — в свой том,
# с докачкой со смещения и проверкой sha256, после проверки запаса до порога очистки архива мастера. Релиз уходит в
# update-master (PUT /file), профиль — в мастер новой невыбранной версией (места — по именам устройств). Установка и
# применение — только по команде сервера и только при «Разрешена» на машине; своего пути установки у агента нет
import asyncio
import hashlib
import http.client
import json
import logging
import os
import re
import secrets
import shutil
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional

from app import report

logger = logging.getLogger(__name__)

DOWNLOADS = Path(os.environ.get("REMOTE_DOWNLOADS", "/downloads"))
STATE_FILE = "delivery.json"
# Запас сверх записываемого до порога очистки архива: архив продолжает писать, пока идёт доставка
SPACE_RESERVE = 1 << 30
# Сверка с службами мастера без событий, повтор после ожидания или ошибки, проверка запаса во время скачивания
CHECK_S = 15
RETRY_S = 60
SPACE_CHECK_S = 30
REPORT_EVERY_S = 2
STREAM_WAIT_S = 30
STREAM_IDLE_S = 60
HTTP_S = 10
# /state и /start службы обновлений опрашивают платы; передача файла, загрузка профиля и переход профиля — долгие
UPDATER_S = 30
LONG_S = 900
READ = 1 << 20
# Импорт профиля в мастер до проверки файла: приём формы и её копия (по размеру файла) и распакованные ресурсы дважды
# (временный файл и хранилище) — оценка до скачивания по размеру файла, после — по распакованному размеру
PROFILE_COPIES = 4
# Сколько загруженных в мастер ревизий помнит агент (ключ, ревизия, sha256 → версия на машине)
LOADED_MAX = 32
# Повторы замера запаса, если за время замера изменилось отложенное за доставками
ROOM_TRIES = 3
SHA_RE = re.compile(r"[0-9a-f]{64}")
SEGMENT = re.compile(r"[A-Za-z0-9_.+-]{1,64}")
PROFILE_ID_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
INSTALL_LABEL = "до установки с сервера"
# Сообщение сервера не по контракту; предложение ещё не приходило в этом запуске агента (не то же, что «предлагать нечего»)
BAD = object()
UNKNOWN = object()
CLOSE_TEXT = {"not offered": "сервер сменил предложение", "replaced": "сервер сменил предложение", "gone": "файла больше нет на сервере",
              "tunnel closed": "связь с сервером оборвалась", "unreadable": "сервер не смог прочитать файл"}


class Unreachable(Exception):
    pass


class Stale(Exception):
    # Предложение сменилось, пока шла операция: её результат к новому предложению не относится
    pass


def now_ms() -> int:
    return int(time.time() * 1000)


def release_key(tag: Optional[str]) -> tuple:
    # Тег выпуска: ГГГГ-ММ-ДД-ЧЧММ-sha, у старых выпусков ГГГГ-ММ-ДД-sha (копия updater/app/common.py)
    parts = (tag or "").split("-")
    if len(parts) < 4 or not all(p.isdigit() for p in parts[:3]):
        return ("", "", "", "", tag or "")
    clock = parts[3] if len(parts) >= 5 and len(parts[3]) == 4 and parts[3].isdigit() else ""
    return (parts[0], parts[1], parts[2], clock, tag)


def fmt_size(size: int) -> str:
    for unit, scale in (("ГБ", 1 << 30), ("МБ", 1 << 20), ("КБ", 1 << 10)):
        if size >= scale:
            return f"{size / scale:.1f}".replace(".", ",").replace(",0", "") + f" {unit}"
    return f"{size} Б"


def _size(value) -> Optional[int]:
    return value if type(value) is int and 0 < value <= 1 << 40 else None


def parse_offer(what: str, item):
    # Предложение сервера: None — предлагать нечего, BAD — не по контракту
    if item is None:
        return None
    if not isinstance(item, dict) or not isinstance(item.get("sha256"), str) or not SHA_RE.fullmatch(item["sha256"]) or _size(item.get("size")) is None:
        return BAD
    if what == "release":
        tag = item.get("tag")
        if not isinstance(tag, str) or not SEGMENT.fullmatch(tag):
            return BAD
        return {"tag": tag, "sha256": item["sha256"], "size": item["size"]}
    key, name, revision = item.get("key"), item.get("name"), item.get("revision")
    if not isinstance(key, str) or not PROFILE_ID_RE.fullmatch(key) or not isinstance(name, str) or type(revision) is not int or revision <= 0:
        return BAD
    return {"key": key, "name": name[:64], "revision": revision, "sha256": item["sha256"], "size": item["size"],
            "assigned": item.get("assigned") is True, "weights": parse_weights(item.get("weights"))}


def parse_weights(value) -> Optional[dict]:
    # Ревизия «только веса» (C4): от базы машины отличается только файлами весов. Не по контракту — как без них: доставка
    # файла профиля целиком
    if not isinstance(value, dict) or type(value.get("base")) is not int or value["base"] <= 0 or not isinstance(value.get("files"), list):
        return None
    files = []
    for item in value["files"]:
        name = item.get("file") if isinstance(item, dict) else None
        if (not isinstance(item, dict) or not isinstance(item.get("config"), str) or not item["config"] or not isinstance(name, str)
                or not name.endswith(".rjdm") or len(name) > 128 or "/" in name or "\\" in name or not isinstance(item.get("sha256"), str)
                or not SHA_RE.fullmatch(item["sha256"]) or _size(item.get("size")) is None):
            return None
        files.append({k: item[k] for k in ("config", "file", "sha256", "size")})
    return {"base": value["base"], "files": files} if files else None


def map_places(places, devices) -> tuple[dict, str]:
    # Места файла → устройства мастера по имени (без регистра и пробелов по краям); без совпадения место остаётся, если его
    # ключ — устройство этой машины. Иначе — причина отказа
    names: dict[str, list[str]] = {}
    ids = set()
    for device in devices:
        # Плата под другим мастером местом этой машины не становится
        if isinstance(device, dict) and isinstance(device.get("id"), str) and device.get("status") != "foreign":
            ids.add(device["id"])
            names.setdefault(str(device.get("name") or "").strip().casefold(), []).append(device["id"])
    mapping, missing = {}, []
    for place in places if isinstance(places, list) else []:
        if not isinstance(place, dict) or not isinstance(place.get("key"), str):
            continue
        name = str(place.get("name") or place["key"])
        found = names.get(name.strip().casefold(), [])
        if len(found) > 1:
            return {}, f"на машине несколько устройств с именем «{name}»"
        if found:
            mapping[place["key"]] = found[0]
        elif place["key"] in ids:
            mapping[place["key"]] = place["key"]
        else:
            missing.append(name)
    if missing:
        return {}, "на машине нет устройств для мест профиля: " + ", ".join(f"«{m}»" for m in missing)
    if len(set(mapping.values())) != len(mapping):
        return {}, "два места профиля приходятся на одно устройство машины"
    return mapping, ""


def _measure(value) -> bool:
    return type(value) in (int, float) and value >= 0


def headroom(pool) -> Optional[int]:
    # Запас до порога очистки внутреннего тома мастера: total·high/100 − used − неиспользованный резерв журнала.
    # Нет любого из измерений — запас неизвестен (None), а не «резерва нет»
    if not isinstance(pool, dict) or not isinstance(pool.get("summary"), dict):
        return None
    reserve, journal = pool["summary"].get("journal_reserve_bytes"), pool["summary"].get("journal_bytes")
    if not _measure(reserve) or not _measure(journal):
        return None
    internal = [v for v in pool.get("volumes") or [] if isinstance(v, dict) and v.get("internal")]
    if len(internal) != 1:
        return None
    volume = internal[0]
    total, used, high = volume.get("total_bytes"), volume.get("used_bytes"), volume.get("high")
    if volume.get("state") != "online" or not all(_measure(v) for v in (total, used, high)) or total <= 0 or not 0 < high <= 100:
        return None
    return int(total * high / 100 - used - max(0, reserve - journal))


def unpacked_size(path: Path) -> int:
    # Распакованный объём файла профиля (zip)
    with zipfile.ZipFile(path) as archive:
        return sum(item.file_size for item in archive.infolist())


# ── HTTP к службам мастера ──

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _detail(raw: bytes):
    try:
        value = json.loads(raw or b"null")
    except ValueError:
        return raw.decode("utf-8", "replace")[:300]
    if isinstance(value, dict) and ("detail" in value or "error" in value):
        return str(value.get("detail") or value.get("error"))[:300]
    return value


def _headers(secret: Optional[Path], timeout: float) -> dict:
    headers = {"Accept": "application/json"}
    token = report.backend_token(secret, ttl=timeout + 120) if secret else None
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def call(method: str, url: str, body=None, secret: Optional[Path] = None, timeout: float = HTTP_S,
         extra: Optional[dict] = None) -> tuple[int, object]:
    # (код, ответ); ответ ошибки — её текст. Нет связи со службой — Unreachable
    headers = {**_headers(secret, timeout), **(extra or {})}
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    try:
        with _opener.open(urllib.request.Request(url, data=data, method=method, headers=headers), timeout=timeout) as response:
            return response.status, _detail(response.read())
    except urllib.error.HTTPError as error:
        return error.code, _detail(error.read())
    except (urllib.error.URLError, OSError, ValueError, http.client.HTTPException) as error:
        raise Unreachable(str(getattr(error, "reason", error))) from None


def send_file(method: str, url: str, path: Path, progress: Callable[[int], None], headers: dict, head: bytes = b"", tail: bytes = b"",
              secret: Optional[Path] = None) -> tuple[int, object]:
    # Тело — head, файл потоком, tail (multipart); Content-Length — заранее
    parts = urllib.parse.urlsplit(url)
    conn = http.client.HTTPConnection(parts.hostname, parts.port, timeout=LONG_S)
    try:
        conn.putrequest(method, parts.path + (f"?{parts.query}" if parts.query else ""))
        for name, value in {**_headers(secret, LONG_S), **headers}.items():
            conn.putheader(name, value)
        conn.putheader("Content-Length", str(len(head) + path.stat().st_size + len(tail)))
        conn.endheaders()
        conn.send(head)
        with path.open("rb") as source:
            while chunk := source.read(READ):
                conn.send(chunk)
                progress(len(chunk))
        conn.send(tail)
        response = conn.getresponse()
        return response.status, _detail(response.read())
    except (OSError, http.client.HTTPException) as error:
        raise Unreachable(str(error)) from None
    finally:
        conn.close()


def multipart(fields: dict, filename: str) -> tuple[dict, bytes, bytes]:
    # Заголовки, начало и конец тела формы: поля, затем файл под именем file
    boundary = secrets.token_hex(16)
    head = b"".join(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode("utf-8")
                    for name, value in fields.items())
    head += (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
             "Content-Type: application/octet-stream\r\n\r\n").encode("utf-8")
    return {"Content-Type": f"multipart/form-data; boundary={boundary}"}, head, f"\r\n--{boundary}--\r\n".encode("ascii")


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(READ):
            digest.update(chunk)
    return digest.hexdigest()


@dataclass
class Waiter:
    # Ожидание потока файла от сервера: запрошенный sha256, поток, конец чтения (поток держится открытым до него)
    sha256: str
    future: asyncio.Future
    finished: asyncio.Event = field(default_factory=asyncio.Event)
    stream: object = None


class Delivery:
    def __init__(self, link, folder: Path = DOWNLOADS):
        self.link = link
        self.folder = folder
        self.secret = link.data / "auth-secret"
        # Предложения сервера и сеанс, в котором каждое пришло: предложение действует только в своём сеансе (другой сервер
        # своих не прислал — прежние не исполняются). До первого сообщения — неизвестны, файлы прежнего запуска не убираются
        self.offers: dict = {"release": UNKNOWN, "profile": UNKNOWN}
        self._offer_session: dict = {"release": None, "profile": None}
        # Что сообщается серверу и разделу «Удалённый доступ»: ход доставки и ревизия сервера, действующая на машине.
        # Неизвестное (ещё не сверено в этом запуске) серверу не отправляется
        self.status: dict = {"release": UNKNOWN, "profile": UNKNOWN}
        self.applied: object = UNKNOWN
        # Последняя ошибка установки или применения по предложению: (вид, ссылка) → текст
        self.errors: dict = {}
        # Место, которое займут начатые доставки (недокачанное и копия получателя): релиз и профиль делят один запас.
        # Поколение растёт при каждом освобождении: замер, во время которого чужое отложенное уменьшилось, повторяется
        self._reserved = {"release": 0, "profile": 0}
        self._space_gen = 0
        self._wake = {"release": asyncio.Event(), "profile": asyncio.Event()}
        self._streams: dict[str, Waiter] = {}
        # Команды установки и применения: задача и предложение, к которому относится каждая
        self._commands: dict[str, asyncio.Task] = {}
        self._command_offer: dict = {}
        # Готовые файлы, сверенные по sha256 в этом запуске (после перезапуска сверяются заново)
        self._verified: set = set()
        self._sent = None
        self._sent_session = None
        self.loaded: dict = self._read_state()
        link.delivery = self

    # ── Состояние ──

    def _read_state(self) -> dict:
        # Загруженные в мастер ревизии (ключ, ревизия, sha256 → версия на машине) и применение, которое ещё идёт.
        # Записи прежнего вида (по одной на профиль) переносятся
        try:
            value = json.loads((self.folder / STATE_FILE).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            value = {}
        value = value if isinstance(value, dict) else {}
        entries = list((value.get("profiles") or {}).values()) if isinstance(value.get("profiles"), dict) else []
        if isinstance(value.get("profile"), dict):
            entries.append(value["profile"])
        loaded = {}
        for entry in entries:
            if (isinstance(entry, dict) and isinstance(entry.get("key"), str) and type(entry.get("version_id")) is int
                    and type(entry.get("revision")) is int and isinstance(entry.get("sha256"), str)):
                loaded[self._loaded_key(entry)] = entry
        applying = value.get("applying") if isinstance(value.get("applying"), dict) else None
        # Базы (C4): ревизия сервера, на которой основан профиль машины, и её версия на машине — по профилю
        bases = {key: base for key, base in (value.get("bases") or {}).items()
                 if isinstance(base, dict) and type(base.get("revision")) is int and type(base.get("version_id")) is int} \
            if isinstance(value.get("bases"), dict) else {}
        return {"profiles": loaded, "applying": applying, "bases": bases}

    @staticmethod
    def _loaded_key(item: dict) -> str:
        return f"{item['key']}:{item['revision']}:{item['sha256']}"

    def _save_state(self) -> None:
        profiles = self.loaded["profiles"]
        while len(profiles) > LOADED_MAX:
            profiles.pop(next(iter(profiles)))
        path = self.folder / STATE_FILE
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(json.dumps(self.loaded, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)

    def view(self) -> dict:
        # Для /status агента: раздел «Удалённый доступ» мастера показывает «Доставлено»
        known = lambda value: None if value is UNKNOWN else value  # noqa: E731
        return {"release": known(self.status["release"]), "profile": known(self.status["profile"]), "applied": known(self.applied),
                "offers": {what: known(offer) for what, offer in self.offers.items()}}

    @staticmethod
    def _base(what: str, offer: dict) -> dict:
        if what == "release":
            return {"tag": offer["tag"], "sha256": offer["sha256"], "size": offer["size"]}
        return {"key": offer["key"], "revision": offer["revision"], "sha256": offer["sha256"], "size": offer["size"]}

    @staticmethod
    def _ref(what: str, offer: dict) -> tuple:
        return (what, offer["sha256"] if what == "release" else f"{offer['key']}:{offer['revision']}:{offer['sha256']}")

    def _current(self, what: str):
        # Предложение, которое действует сейчас: пришло в нынешнем сеансе связи. Иначе — неизвестно
        offer = self.offers[what]
        if offer is UNKNOWN or self._offer_session[what] is not self.session():
            return UNKNOWN
        return offer

    def _check(self, what: str, offer) -> None:
        # После каждого долгого ожидания и перед каждым изменяющим вызовом: операция относится к предложению, которое
        # действует сейчас
        if self._current(what) is not offer:
            raise Stale()

    def _set(self, what: str, offer, state: Optional[str], error: str = "", bytes_: Optional[int] = None, **extra) -> None:
        if self.offers[what] is not offer:
            return
        value = None if state is None else {**self._base(what, offer), "state": state, "bytes": bytes_, "error": error, **extra}
        previous = self.status[what] if isinstance(self.status[what], dict) else None
        if value is not None:
            same_state = previous is not None and previous.get("state") == state and previous.get("sha256") == value["sha256"]
            value["at"] = previous["at"] if same_state else now_ms()
        if value != self.status[what]:
            self.status[what] = value

    def _progress(self, what: str, offer, state: str, done: int) -> None:
        current = self.status[what]
        if self.offers[what] is offer and isinstance(current, dict) and current.get("state") == state:
            self.status[what] = {**current, "bytes": done}

    def _wait(self, what: str, offer, reason: str) -> float:
        self._set(what, offer, "waiting", reason)
        return RETRY_S

    def _fail(self, what: str, offer, reason: str, retry: float = RETRY_S, **extra) -> float:
        logger.warning(f"Delivery of the {what}: {reason}")
        self._set(what, offer, "error", reason, **extra)
        return retry

    def session(self):
        session = self.link.session
        if session and session.phase == "open" and session.state == "on" and session.mux and not session.mux.closed:
            return session
        return None

    def install_allowed(self) -> bool:
        return report.install_allowed(self.link.data).get("install_allowed") is True

    # ── Сообщения и потоки сервера ──

    async def on_ctl(self, session, message: dict) -> None:
        kind = message.get("t")
        if kind not in ("release", "profile", "install"):
            logger.info(f"Unknown server message {kind!r} skipped")
            return
        if session.state != "on":
            logger.info(f"Message {kind!r} before the card is accepted, skipped")
            return
        if kind == "install":
            what = message.get("what")
            offer = self.offers.get(what) if what in ("release", "profile") else None
            if what == "revert":
                # Откат на предыдущую версию (кнопка на портале или отозванный выпуск): предложения у него нет
                if "revert" in self._commands and not self._commands["revert"].done():
                    logger.info("Revert is already running, the command is skipped")
                else:
                    self._commands["revert"] = asyncio.create_task(self._revert(message))
            elif what not in ("release", "profile"):
                logger.warning(f"Install of unknown kind {what!r} skipped")
            elif self._offer_session[what] is not session:
                logger.warning(f"Install of the {what} for an offer of another session, skipped")
            elif what in self._commands and not self._commands[what].done():
                logger.info(f"Install of the {what} is already running, the command is skipped")
            else:
                self._command_offer[what] = offer
                self._commands[what] = asyncio.create_task(self._install(what, message))
            return
        offer = parse_offer(kind, message.get("item"))
        if offer is BAD:
            logger.warning(f"Server sent a malformed {kind} offer, the previous one is kept")
            return
        self._offer_session[kind] = session
        if offer != self.offers[kind]:
            self.offers[kind] = offer
            if offer is None:
                self.status[kind] = None
            # Скачивание прежнего предложения прекращается: скачанная часть другого файла убирается на следующем шаге
            waiter = self._streams.get(kind)
            if waiter and waiter.stream is not None and (offer is None or offer["sha256"] != waiter.sha256):
                waiter.stream.close("replaced")
            # Файлы весов прежней ревизии профиля (C4)
            waiter = self._streams.get("weights") if kind == "profile" else None
            weights = (offer or {}).get("weights") or {}
            if waiter and waiter.stream is not None and waiter.sha256 not in {f["sha256"] for f in weights.get("files", ())}:
                waiter.stream.close("replaced")
        self._wake[kind].set()

    async def on_file(self, session, stream) -> None:
        # Поток файла — только на запрос этого агента; держится открытым, пока его читает скачивание
        what = stream.meta.get("what")
        waiter = self._streams.get(what) if isinstance(what, str) else None
        if waiter is None or waiter.future.done() or stream.meta.get("sha256") != waiter.sha256:
            stream.close("not requested")
            return
        waiter.stream = stream
        waiter.future.set_result(stream)
        await waiter.finished.wait()

    # ── Ход работы ──

    async def run(self) -> None:
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            logger.error(f"Downloads folder {self.folder} is unavailable: {error}")
        await asyncio.gather(self._worker("release"), self._worker("profile"), self._reporter())

    async def _worker(self, what: str) -> None:
        step = self._release_step if what == "release" else self._profile_step
        while True:
            self._wake[what].clear()
            offer = self._current(what)
            try:
                delay = await step(offer)
            except asyncio.CancelledError:
                raise
            except Stale:
                delay = 0
            except Exception:
                logger.exception(f"Delivery of the {what} failed")
                delay = self._fail(what, offer, "внутренняя ошибка агента") if isinstance(offer, dict) else RETRY_S
            finally:
                self._release(what, 0)
            try:
                await asyncio.wait_for(self._wake[what].wait(), delay)
            except asyncio.TimeoutError:
                pass

    def _release(self, what: str, size: int) -> None:
        # Отложенное за доставкой уменьшилось или освобождено: замеры, начатые до этого, повторяются
        if size < self._reserved[what]:
            self._space_gen += 1
        self._reserved[what] = size

    async def _reporter(self) -> None:
        # Ход доставки — серверу, при изменении и в каждом новом сеансе; не чаще раза в REPORT_EVERY_S. Часть, ещё не
        # сверенная в этом запуске, не отправляется: сервер оставляет прежнее, а не стирает его при перезапуске агента
        while True:
            session = self.session()
            message = {"t": "delivery"}
            for what in ("release", "profile"):
                if self.status[what] is not UNKNOWN:
                    message[what] = self.status[what]
            if self.applied is not UNKNOWN:
                message["applied"] = self.applied
            if session is not None and (session is not self._sent_session or message != self._sent):
                if session._send(message, "delivery"):
                    self._sent, self._sent_session = message, session
            await asyncio.sleep(REPORT_EVERY_S)

    async def _get(self, url: str, admin: bool = False, timeout: float = HTTP_S):
        try:
            status, body = await asyncio.to_thread(call, "GET", url, None, self.secret if admin else None, timeout)
        except Unreachable:
            return None
        return body if status == 200 else None

    def _clean(self, what: str, keep: tuple = ()) -> None:
        # Файлы этого вида, кроме нужных сейчас: прежние предложения, обрывки
        try:
            for path in self.folder.glob(f"{what}-*"):
                if path not in keep:
                    path.unlink(missing_ok=True)
                    self._verified.discard(path)
        except OSError as error:
            logger.warning(f"Cannot clean {self.folder}: {error}")

    async def _room(self, what: str, need: int) -> str:
        # Пусто — места хватает (и need отложено за этой доставкой); иначе причина. Запас до порога очистки архива мастера
        # и свободное место тома загрузок, за вычетом отложенного за другой доставкой. Если за время замера отложенное
        # уменьшилось (запись другой доставки уже в замере пула или ещё нет), замер повторяется
        for _ in range(ROOM_TRIES):
            generation = self._space_gen
            update = await self._get(f"{report.UPDATER}/state", timeout=UPDATER_S)
            boards = update.get("boards") if isinstance(update, dict) else None
            masters = [b.get("id") for b in boards or [] if isinstance(b, dict) and b.get("master") and isinstance(b.get("id"), str)]
            if len(masters) != 1:
                return "служба обновлений не назвала плату мастера: запас места не проверить"
            pool = await self._get(f"{report.FASTAPI}/d/{urllib.parse.quote(masters[0], safe='')}/storage/api/storage/pool")
            margin = headroom(pool)
            if margin is None:
                return "хранилище мастера не сообщает заполнение: запас места не проверить"
            try:
                free = shutil.disk_usage(self.folder).free
            except OSError as error:
                return f"каталог загрузок недоступен: {error}"
            if generation != self._space_gen:
                continue
            have = min(margin, free) - sum(size for kind, size in self._reserved.items() if kind != what)
            if have < need:
                return f"мало места до порога очистки архива: нужно {fmt_size(need)}, есть {fmt_size(max(0, have))}"
            self._reserved[what] = need
            return ""
        return "запас места меняется слишком часто: проверка повторится"

    async def _download(self, what: str, offer: dict, part: Path, extra: int, file: Optional[dict] = None) -> str:
        # Скачивает предложение в part с докачкой; пусто — файл скачан целиком, иначе причина остановки.
        # extra — сколько ещё запишет получатель файла (копия update-master или импорт профиля в мастер).
        # file — файл весов ревизии «только веса» (C4): свой вид потока, ход — в доставке профиля
        session = self.session()
        if session is None:
            return "нет связи с сервером"
        item = file or offer
        kind = "weights" if file else what
        size, sha = item["size"], item["sha256"]
        have = part.stat().st_size if part.exists() else 0
        if have > size:
            part.unlink()
            have = 0
        if have == size:
            return ""
        waiter = Waiter(sha, asyncio.get_running_loop().create_future())
        self._streams[kind] = waiter
        self._set(what, offer, "downloading", bytes_=have, **({"size": size} if file else {}))
        try:
            if not session._send({"t": "fetch", "what": kind, "sha256": sha, "offset": have}):
                return "сервер не принял запрос файла"
            try:
                stream = await asyncio.wait_for(waiter.future, STREAM_WAIT_S)
            except asyncio.TimeoutError:
                return "сервер не прислал файл"
            if stream.meta.get("offset") != have:
                stream.close("bad offset")
                return "сервер прислал файл не с того места"
            checked = time.monotonic()
            with part.open("ab") as out:
                while True:
                    try:
                        data = await asyncio.wait_for(stream.read(READ), STREAM_IDLE_S)
                    except asyncio.TimeoutError:
                        stream.close("idle")
                        return "передача файла остановилась"
                    if not data:
                        break
                    if have + len(data) > size:
                        stream.close("too long")
                        part.unlink(missing_ok=True)
                        return "сервер прислал файл длиннее объявленного"
                    await asyncio.to_thread(out.write, data)
                    have += len(data)
                    self._progress(what, offer, "downloading", have)
                    if time.monotonic() - checked >= SPACE_CHECK_S:
                        checked = time.monotonic()
                        reason = await self._room(what, size - have + extra + SPACE_RESERVE)
                        if reason:
                            stream.close("no space")
                            return reason
            if stream.reason:
                return CLOSE_TEXT.get(stream.reason, f"сервер прервал передачу: {stream.reason}")
            if have != size:
                return "файл передан не полностью"
            return ""
        finally:
            waiter.finished.set()
            if self._streams.get(kind) is waiter:
                self._streams.pop(kind)

    async def _fetch(self, what: str, offer: dict, done: Path, extra: int, file: Optional[dict] = None) -> str:
        # Файл предложения на диске агента (done), сверенный по sha256 в этом запуске, или причина, почему его пока нет.
        # Готовый файл прежнего запуска сверяется заново: испорченный скачивается снова. Место для получателя — у вызывающего
        item = file or offer
        if done.exists() and done not in self._verified:
            if await asyncio.to_thread(sha256_of, done) == item["sha256"]:
                self._verified.add(done)
            else:
                logger.warning(f"Downloaded {done.name} is damaged, downloading it again")
                done.unlink(missing_ok=True)
        if done.exists():
            return ""
        part = done.with_name(done.name + ".part")
        have = part.stat().st_size if part.exists() else 0
        reason = await self._room(what, item["size"] - have + extra + SPACE_RESERVE)
        if reason:
            return reason
        reason = await self._download(what, offer, part, extra, file)
        self._check(what, offer)
        if reason:
            return reason
        if await asyncio.to_thread(sha256_of, part) != item["sha256"]:
            part.unlink(missing_ok=True)
            return "sha256 скачанного файла не совпал, файл скачивается заново"
        os.replace(part, done)
        self._verified.add(done)
        return ""

    # ── Релиз ──

    async def _release_step(self, offer) -> float:
        if offer is UNKNOWN:
            return CHECK_S
        if offer is None:
            self.status["release"] = None
            self._clean("release")
            return CHECK_S
        update = await self._get(f"{report.UPDATER}/state", timeout=UPDATER_S)
        self._check("release", offer)
        if not isinstance(update, dict):
            return self._wait("release", offer, "служба обновлений не отвечает")
        version = (update.get("system") or {}).get("version")
        tag, sha = offer["tag"], offer["sha256"]
        rollout = update.get("rollout") if isinstance(update.get("rollout"), dict) else {}
        # Раскатка этого релиза ещё идёт: тег системы может смениться раньше конца (часть платы мастера, общий откат)
        if update.get("busy") and rollout.get("target") == tag:
            self._set("release", offer, "installing")
            return CHECK_S
        if version == tag:
            self._clean("release")
            self._set("release", offer, "installed")
            return CHECK_S
        if release_key(version) > release_key(tag):
            # Установлено более новое: доставлять нечего
            self._clean("release")
            self.status["release"] = None
            return CHECK_S
        file = update.get("file") if isinstance(update.get("file"), dict) else {}
        if file.get("sha256") == sha:
            self._clean("release")
            self._set("release", offer, "delivered", self.errors.get(self._ref("release", offer), ""))
            return CHECK_S
        if file.get("tag") and release_key(file["tag"]) >= release_key(tag):
            # Файл, загруженный на месте, не перезаписывается
            return self._wait("release", offer, f"на машине загружен другой файл обновления: {file['tag']}")
        done = self.folder / f"release-{sha}.tar"
        self._clean("release", (done, done.with_name(done.name + ".part")))
        reason = await self._fetch("release", offer, done, offer["size"])
        if reason:
            return self._wait("release", offer, reason)
        reason = await self._room("release", offer["size"] + SPACE_RESERVE)
        self._check("release", offer)
        if reason:
            return self._wait("release", offer, reason)
        # Непосредственно перед передачей — снова: за время скачивания на месте могли загрузить другой файл или начать
        # обновление. Новая служба заменит только тот файл, который агент видел сейчас (X-If-File); у прежней окно гонки —
        # между этим чтением и началом передачи
        update = await self._get(f"{report.UPDATER}/state", timeout=UPDATER_S)
        self._check("release", offer)
        if not isinstance(update, dict):
            return self._wait("release", offer, "служба обновлений не отвечает")
        file = update.get("file") if isinstance(update.get("file"), dict) else {}
        if file.get("sha256") == sha:
            done.unlink(missing_ok=True)
            self._set("release", offer, "delivered")
            return CHECK_S
        if file.get("tag") and release_key(file["tag"]) >= release_key(tag):
            return self._wait("release", offer, f"на машине загружен другой файл обновления: {file['tag']}")
        if update.get("busy") or update.get("uploading"):
            return self._wait("release", offer, "служба обновлений занята: идёт обновление или загрузка файла")
        self._set("release", offer, "transferring", bytes_=0)
        loop = asyncio.get_running_loop()
        sent = [0]

        def progress(size: int) -> None:
            sent[0] += size
            loop.call_soon_threadsafe(self._progress, "release", offer, "transferring", sent[0])
        headers = {"Content-Type": "application/octet-stream", "X-File-Name": urllib.parse.quote(f"varan-update-{tag}.tar"),
                   "X-If-File": file.get("sha256") or "none"}
        try:
            status, body = await asyncio.to_thread(send_file, "PUT", f"{report.UPDATER}/file", done, progress, headers)
        except Unreachable as error:
            return self._wait("release", offer, f"служба обновлений не приняла файл: {error}")
        if status == 200 and isinstance(body, dict) and (body.get("file") or {}).get("sha256") == sha:
            done.unlink(missing_ok=True)
            self._set("release", offer, "delivered")
            logger.info(f"Release {tag} is delivered to the update service")
            return CHECK_S
        if status == 409 and "changed meanwhile" in str(body):
            return self._wait("release", offer, "на машине тем временем загрузили другой файл обновления")
        if status in (409, 507):
            return self._wait("release", offer, f"служба обновлений не приняла файл: {body}")
        return self._fail("release", offer, f"служба обновлений не приняла файл: HTTP {status}: {body}")

    async def _install(self, what: str, message: dict) -> None:
        offer = self._command_offer.get(what)
        if not isinstance(offer, dict) or message.get("sha256") != offer["sha256"] or (what == "profile" and (
                message.get("key") != offer["key"] or message.get("revision") != offer["revision"])):
            logger.warning(f"Install command for a {what} that is not offered now, skipped")
            return
        ref = self._ref(what, offer)
        try:
            text = await (self._install_release(offer) if what == "release" else self._apply_profile(offer))
        except Unreachable as error:
            text = f"служба мастера не ответила: {error}"
        except Stale:
            # Предложение сменилось или связь с сервером другая: команда относится к прежнему и не исполняется дальше
            logger.warning(f"Install of the {what}: the offer changed, the command is dropped")
            text = ""
        if text:
            logger.warning(f"Install of the {what} from the server: {text}")
            self.errors[ref] = text
        else:
            self.errors.pop(ref, None)
        self._wake[what].set()

    async def _install_release(self, offer: dict) -> str:
        # Разрешение и предложение — перед каждым изменяющим вызовом; служба обновлений проверяет разрешение ещё раз
        # непосредственно перед запуском раскатки (X-Remote-Install)
        if not self.install_allowed():
            return "установка с сервера запрещена на машине"
        status, update = await asyncio.to_thread(call, "GET", f"{report.UPDATER}/state", None, None, UPDATER_S)
        if status != 200 or not isinstance(update, dict) or (update.get("file") or {}).get("sha256") != offer["sha256"]:
            return "релиз не доставлен в службу обновлений"
        self._check("release", offer)
        if not self.install_allowed():
            return "установка с сервера запрещена на машине"
        self._set("release", offer, "installing")
        status, body = await asyncio.to_thread(call, "POST", f"{report.UPDATER}/start", {"sha256": offer["sha256"]}, None, UPDATER_S,
                                               {"X-Remote-Install": "1"})
        if status == 200:
            logger.info(f"Release {offer['tag']} install started from the server")
            return ""
        failed = [c.get("title") for c in update.get("checks") or [] if isinstance(c, dict) and c.get("level") == "err"]
        detail = "; ".join(str(t) for t in failed if t) if failed and "checks" in str(body) else str(body)
        if "not allowed" in str(body):
            detail = "установка с сервера запрещена на машине"
        self._set("release", offer, "delivered")
        return f"установка не запущена: {detail}"

    async def _revert(self, message: dict) -> None:
        # Штатный общий откат службы обновлений на предыдущую версию: только при «Разрешена» на машине и только с той
        # версии, с которой его просил сервер (за это время машину могли обновить или уже откатить). Ход и ошибка — в
        # снимке (раскатка и последняя ошибка службы обновлений)
        source = message.get("from")
        if not self.install_allowed():
            logger.warning("Revert from the server: installation from the server is not allowed on the machine")
            return
        try:
            status, update = await asyncio.to_thread(call, "GET", f"{report.UPDATER}/state", None, None, UPDATER_S)
            system = (update.get("system") or {}) if status == 200 and isinstance(update, dict) else {}
            if not system.get("prev") or system.get("version") != source:
                logger.warning(f"Revert from the server for {source!r} skipped: the system is on {system.get('version')!r}, previous {system.get('prev')!r}")
                return
            if update.get("busy") or not self.install_allowed():
                logger.warning("Revert from the server skipped: an update is running or installation is not allowed")
                return
            status, body = await asyncio.to_thread(call, "POST", f"{report.UPDATER}/revert", {}, None, UPDATER_S, {"X-Remote-Install": "1"})
        except Unreachable as error:
            logger.warning(f"Revert from the server: the update service did not answer: {error}")
            return
        if status == 200:
            logger.info(f"Revert from {source} to {system['prev']} started from the server")
        else:
            logger.warning(f"Revert from the server is not started: {body}")

    # ── Профиль ──

    def _loaded_for(self, offer: dict) -> Optional[dict]:
        return self.loaded["profiles"].get(self._loaded_key(offer))

    @staticmethod
    def _profile(listed: dict, key) -> Optional[dict]:
        return next((p for p in listed.get("profiles") or [] if isinstance(p, dict) and p.get("id") == key), None)

    def _base_of(self, listed: dict, key: str) -> Optional[dict]:
        # База профиля (C4) — пока её версия есть на машине
        base = self.loaded["bases"].get(key)
        versions = {v.get("id") for v in (self._profile(listed, key) or {}).get("versions") or [] if isinstance(v, dict)}
        return base if base and base["version_id"] in versions else None

    def _track_applied(self, listed: dict, transition: Optional[dict]) -> None:
        # Ревизия сервера, на которой основан действующий профиль (C4): база ставится, когда выбрана загруженная агентом
        # версия без изменений — применением, или её выбрали на машине. Местные правки поверх базы — modified. Отдельно от
        # хода доставки следующего предложения
        active = listed.get("active")
        profile = self._profile(listed, active) if isinstance(active, str) else None
        if not profile or (transition and transition.get("phase") != "complete"):
            self.applied = None
            return
        if not profile.get("changes"):
            entry = next((e for e in reversed(list(self.loaded["profiles"].values()))
                          if e["key"] == active and e["version_id"] == profile.get("version_id")), None)
            base = {"revision": entry["revision"], "version_id": entry["version_id"]} if entry else None
            if base and self.loaded["bases"].get(active) != base:
                self.loaded["bases"][active] = base
                self._save_state()
        base = self._base_of(listed, active)
        number = next((v.get("number") for v in profile.get("versions") or [] if isinstance(v, dict) and v.get("id") == profile.get("version_id")), None)
        self.applied = {"key": active, "revision": base["revision"], "version": number,
                        "modified": profile.get("version_id") != base["version_id"] or bool(profile.get("changes"))} if base else None

    async def _profile_step(self, offer) -> float:
        if offer is UNKNOWN:
            return CHECK_S
        listed = await self._get(f"{report.FASTAPI}/api/config/profiles", admin=True)
        state = await self._get(f"{report.FASTAPI}/api/config/status", admin=True)
        self._check("profile", offer)
        if not isinstance(listed, dict) or not isinstance(state, dict):
            return self._wait("profile", offer, "мастер не отвечает") if offer else CHECK_S
        transition = state.get("transition") if isinstance(state.get("transition"), dict) else None
        self._track_applied(listed, transition)
        if offer is None:
            self.status["profile"] = None
            self._clean("profile")
            return CHECK_S
        loaded = self._loaded_for(offer)
        profile = self._profile(listed, offer["key"])
        version = next((v for v in (profile or {}).get("versions") or [] if isinstance(v, dict) and loaded and v.get("id") == loaded["version_id"]), None)
        if version:
            self._clean("profile")
            return await self._profile_state(offer, version, transition, listed)
        base = self._base_of(listed, offer["key"])
        if offer["weights"] and base and base["revision"] == offer["weights"]["base"]:
            return await self._load_weights(offer, base)
        done = self.folder / f"profile-{offer['sha256']}.varan"
        self._clean("profile", (done, done.with_name(done.name + ".part")))
        reason = await self._fetch("profile", offer, done, PROFILE_COPIES * offer["size"])
        if reason:
            return self._wait("profile", offer, reason)
        # Импорт в мастер: приём формы и её копия, распакованные ресурсы — временные и в хранилище. Запас — перед каждой
        # передачей файла мастеру (inspect и load)
        unpacked = await asyncio.to_thread(unpacked_size, done)
        need = 2 * offer["size"] + 2 * unpacked + SPACE_RESERVE
        reason = await self._room("profile", need)
        self._check("profile", offer)
        if reason:
            return self._wait("profile", offer, reason)
        self._set("profile", offer, "loading")
        # Мастер подписывает версию именем файла: «файл <профиль>-r<ревизия сервера>.varan»
        filename = f"{offer['key']}-r{offer['revision']}.varan"
        headers, head, tail = multipart({}, filename)
        status, inspect = await asyncio.to_thread(send_file, "POST", f"{report.FASTAPI}/api/config/load/inspect", done, lambda size: None,
                                                  headers, head, tail, self.secret)
        self._check("profile", offer)
        if status != 200 or not isinstance(inspect, dict):
            return self._fail("profile", offer, f"мастер не прочитал файл профиля: {inspect}")
        if (inspect.get("profile") or {}).get("id") != offer["key"]:
            done.unlink(missing_ok=True)
            return self._fail("profile", offer, "в файле другой профиль, файл скачивается заново")
        devices = await self._get(f"{report.FASTAPI}/api/devices")
        self._check("profile", offer)
        if not isinstance(devices, dict):
            return self._wait("profile", offer, "мастер не отдал список устройств")
        mapping, problem = map_places(inspect.get("places"), devices.get("devices") or [])
        if problem:
            return self._fail("profile", offer, problem)
        reason = await self._room("profile", need)
        self._check("profile", offer)
        if reason:
            return self._wait("profile", offer, reason)
        headers, head, tail = multipart({"places": json.dumps(mapping, ensure_ascii=False)}, filename)
        status, result = await asyncio.to_thread(send_file, "POST", f"{report.FASTAPI}/api/config/load", done, lambda size: None,
                                                 headers, head, tail, self.secret)
        return self._remember(offer, status, result, (done,))

    async def _load_weights(self, offer: dict, base: dict) -> float:
        # Ревизия «только веса» (C4): скачиваются только файлы весов, мастер кладёт их к файлам профиля и делает версию
        # ревизии из версии базы с новыми весами
        files = offer["weights"]["files"]
        unique = {f["sha256"]: f for f in files}
        paths = {sha: self.folder / f"profile-w-{sha}.rjdm" for sha in unique}
        self._clean("profile", tuple(p for path in paths.values() for p in (path, path.with_name(path.name + ".part"))))
        total = sum(f["size"] for f in unique.values())
        for sha, item in unique.items():
            reason = await self._fetch("profile", offer, paths[sha], 2 * total, item)
            if reason:
                return self._wait("profile", offer, reason)
        # Мастер принимает форму и копирует файл к файлам профиля
        reason = await self._room("profile", 2 * total + SPACE_RESERVE)
        self._check("profile", offer)
        if reason:
            return self._wait("profile", offer, reason)
        self._set("profile", offer, "loading", size=total)
        for sha, item in unique.items():
            headers, head, tail = multipart({}, item["file"])
            status, answer = await asyncio.to_thread(send_file, "POST", f"{report.FASTAPI}/api/config/assets", paths[sha], lambda size: None,
                                                     headers, head, tail, self.secret)
            self._check("profile", offer)
            if status != 200 or not isinstance(answer, dict) or answer.get("sha256") != sha:
                return self._fail("profile", offer, f"мастер не принял файл весов {item['file']}: {answer}")
        body = {"base_version_id": base["version_id"], "label": f"веса r{offer['revision']} с сервера",
                "weights": {f["config"]: {"file": f["file"], "sha256": f["sha256"]} for f in files}}
        key = urllib.parse.quote(offer["key"], safe="")
        status, result = await asyncio.to_thread(call, "POST", f"{report.FASTAPI}/api/config/profiles/{key}/weights", body, self.secret, LONG_S)
        return self._remember(offer, status, result, paths.values())

    def _remember(self, offer: dict, status: int, result, files) -> float:
        loaded_version = result.get("version") if status == 200 and isinstance(result, dict) else None
        if not isinstance(loaded_version, dict) or type(loaded_version.get("id")) is not int or (result.get("profile") or {}).get("id") != offer["key"]:
            self._check("profile", offer)
            return self._fail("profile", offer, f"мастер не загрузил профиль: {result}")
        # Версия уже в мастере: запоминается и при сменившемся предложении — повторно её не загружать
        entry = {"key": offer["key"], "revision": offer["revision"], "sha256": offer["sha256"],
                 "version_id": loaded_version["id"], "number": loaded_version.get("number")}
        self.loaded["profiles"].pop(self._loaded_key(entry), None)
        self.loaded["profiles"][self._loaded_key(entry)] = entry
        self._save_state()
        for path in files:
            path.unlink(missing_ok=True)
        logger.info(f"Profile {offer['key']} r{offer['revision']} is loaded as version {loaded_version.get('number')}")
        self._check("profile", offer)
        # «Доставлено» или «конфликт» — следующим шагом, после пробного слияния: сервер не применяет без кнопки ревизию,
        # которая столкнётся с правками на машине
        return 0

    async def _conflicts(self, offer: dict, listed: dict) -> list:
        # Пробное слияние (C4): сущности, изменённые по-разному на машине и в ревизии. Без базы или без правок поверх
        # базы конфликта нет
        loaded, base = self._loaded_for(offer), self._base_of(listed, offer["key"])
        profile = self._profile(listed, offer["key"]) or {}
        if not loaded or not base or (profile.get("version_id") == base["version_id"] and not profile.get("changes")):
            return []
        key = urllib.parse.quote(offer["key"], safe="")
        try:
            status, answer = await asyncio.to_thread(call, "POST", f"{report.FASTAPI}/api/config/profiles/{key}/merge",
                                                     {"version_id": loaded["version_id"], "base_version_id": base["version_id"], "dry_run": True}, self.secret)
        except Unreachable:
            return []
        return conflict_list(answer) if status == 409 else []

    async def _profile_state(self, offer: dict, version: dict, transition: Optional[dict], listed: dict) -> float:
        # Доставлена, конфликт с правками на машине, применяется (команда или смена профиля, начатая ею) или применена
        number = version.get("number")
        applying = self.loaded.get("applying")
        mine = isinstance(applying, dict) and applying.get("key") == offer["key"] and applying.get("revision") == offer["revision"]
        running = transition and transition.get("phase") != "complete"
        command = self._commands.get("profile")
        commanding = bool(command and not command.done() and self._command_offer.get("profile") is offer)
        if mine and running and not applying.get("transition") and transition.get("profile_id") == offer["key"]:
            # Ответ мастера с номером смены потерян (перезапуск агента): смена этого профиля — та, что начата командой
            applying["transition"] = transition.get("id")
            self._save_state()
        if mine and running and transition.get("id") == applying.get("transition"):
            failed = transition.get("error") or next((p.get("error") for p in transition.get("participants") or [] if isinstance(p, dict) and p.get("error")), None)
            if failed and "retries stopped" in str(failed):
                self._set("profile", offer, "error", f"смена профиля остановилась, нужен её ремонт на машине: {failed}", version=number)
            else:
                self._set("profile", offer, "applying", f"смена профиля не завершилась: {failed}" if failed else "", version=number)
            return CHECK_S
        if mine and not commanding:
            # Смена профиля завершилась, её сменила другая или она не начиналась: применение больше не отслеживается
            self.loaded["applying"] = None
            self._save_state()
        if commanding:
            self._set("profile", offer, "applying", version=number)
        elif isinstance(self.applied, dict) and self.applied["key"] == offer["key"] and self.applied["revision"] == offer["revision"]:
            self._set("profile", offer, "applied", version=number)
        else:
            conflicts = await self._conflicts(offer, listed)
            self._check("profile", offer)
            if conflicts:
                self._set("profile", offer, "conflict", conflict_text(conflicts), version=number, conflicts=conflicts)
            else:
                self._set("profile", offer, "delivered", self.errors.get(self._ref("profile", offer), ""), version=number)
        return CHECK_S

    async def _apply_profile(self, offer: dict) -> str:
        # Слияние на мастере (C4): местные правки остаются, в весах берётся сервер; без базы — замена, как прежде.
        # Несохранённое — версией «до установки с сервера». Отличие только в весах мастер применяет без смены профиля.
        # Разрешение и предложение — перед каждым изменяющим вызовом; намерение пишется до вызова: смена профиля
        # отслеживается и после перезапуска агента
        if not self.install_allowed():
            return "установка с сервера запрещена на машине"
        loaded = self._loaded_for(offer)
        if not loaded:
            return "профиль не доставлен на машину"
        status, state = await asyncio.to_thread(call, "GET", f"{report.FASTAPI}/api/config/status", None, self.secret)
        if status != 200 or not isinstance(state, dict):
            return "мастер не отвечает"
        transition = state.get("transition")
        if isinstance(transition, dict) and transition and transition.get("phase") != "complete":
            return "идёт смена профиля"
        status, listed = await asyncio.to_thread(call, "GET", f"{report.FASTAPI}/api/config/profiles", None, self.secret)
        if status != 200 or not isinstance(listed, dict):
            return "мастер не отвечает"
        base = self._base_of(listed, offer["key"])
        self._check("profile", offer)
        if not self.install_allowed():
            return "установка с сервера запрещена на машине"
        self.loaded["applying"] = {"key": offer["key"], "revision": offer["revision"], "transition": None, "at": now_ms()}
        self._save_state()
        self._set("profile", offer, "applying", version=loaded.get("number"))
        key = urllib.parse.quote(offer["key"], safe="")
        body = {"version_id": loaded["version_id"], "base_version_id": base["version_id"] if base else None,
                "label": f"r{offer['revision']} с сервера и правки машины", "unsaved_label": INSTALL_LABEL}
        status, answer = await asyncio.to_thread(call, "POST", f"{report.FASTAPI}/api/config/profiles/{key}/merge", body, self.secret, LONG_S)
        if status == 409 and conflict_list(answer):
            return conflict_text(conflict_list(answer))
        if status != 200 or not isinstance(answer, dict) or not isinstance(answer.get("version"), dict):
            return f"профиль не применён: {answer}"
        # Профиль основан на этой ревизии, даже если смена ещё идёт: её содержимое уже в выбранной версии
        self.loaded["bases"][offer["key"]] = {"revision": offer["revision"], "version_id": loaded["version_id"]}
        self._save_state()
        if listed.get("active") != offer["key"]:
            status, listed = await asyncio.to_thread(call, "GET", f"{report.FASTAPI}/api/config/profiles", None, self.secret)
            if status != 200 or not isinstance(listed, dict):
                return "мастер не отвечает: версия выбрана, профиль не сменён"
            profile = self._profile(listed, offer["key"]) or {}
            if profile.get("version_id") != answer["version"].get("id") or profile.get("changes"):
                return "на машине тем временем выбрали другую версию профиля: профиль не сменён"
            self._check("profile", offer)
            if not self.install_allowed():
                return "установка с сервера запрещена на машине: версия выбрана, профиль не сменён"
            status, answer = await asyncio.to_thread(call, "POST", f"{report.FASTAPI}/api/config/active", {"profile_id": offer["key"]},
                                                     self.secret, LONG_S)
            if status != 200:
                return f"профиль не применён: {answer}"
        started = answer.get("transition") if isinstance(answer, dict) and isinstance(answer.get("transition"), dict) else None
        if started and started.get("id"):
            # Смена профиля идёт фоном: «применён» — только после её завершения
            self.loaded["applying"]["transition"] = started["id"]
            self._save_state()
        logger.info(f"Profile {offer['key']} r{offer['revision']} apply started from the server"
                    f"{' without a profile switch' if isinstance(answer, dict) and answer.get('soft') else ''}")
        if isinstance(answer, dict) and answer.get("application_error"):
            return f"профиль применён, платы не приняли конфигурацию: {answer['application_error']}"
        return ""


def conflict_list(answer) -> list:
    # Сущности конфликта из ответа мастера (409 слияния): «вид/ключ», не больше 20
    items = answer.get("conflicts") if isinstance(answer, dict) else None
    return [f"{c.get('kind')}/{c.get('key')}" for c in items if isinstance(c, dict)][:20] if isinstance(items, list) else []


def conflict_text(conflicts: list) -> str:
    return "конфликт с правками на машине: " + ", ".join(conflicts) + " — профиль меняют в приложении машины"
