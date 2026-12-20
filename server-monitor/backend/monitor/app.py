# Портал сервера парка: API под /_monitor/api и статика фронтенда; работает за входным прокси front.py

import json
import logging
import re
import time
from pathlib import Path
from typing import AsyncIterator, Awaitable, Callable, Literal, Optional
from urllib.parse import quote, unquote

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse
from pydantic import BaseModel, Field, StrictBool

from monitor import audit, auth, ca, export, maps, ssh
from monitor.config import MACHINE_COOKIE, PORTAL_PREFIX, SESSION_COOKIE, Settings
from monitor.db import Database
from monitor.fleet import Fleet, FleetError
from monitor.frames import FramesError, thumb_path
from monitor.network import Network, NetworkError
from monitor.releases import Catalog, CatalogError

logger = logging.getLogger(__name__)
API = PORTAL_PREFIX + "/api"
HEALTH_PATH = "/internal/health"
EVENTS_PING_S = 15
UNSAFE = ("POST", "PUT", "PATCH", "DELETE")
# Загрузка файла релиза или профиля: тело идёт потоком через входной прокси (front.UPLOAD_PATHS)
UPLOADS = {API + "/releases": "release", API + "/profiles": "profile"}
# «Заменить веса» ревизии профиля (C4): тело — файл .rjdm
WEIGHTS_UPLOAD = re.compile(re.escape(API) + r"/profiles/\d+/weights")
# Файл прямо на машину из карточки: обновление, профиль или веса
DIRECT_UPLOAD = re.compile(re.escape(API) + r"/machines/\d+/direct/(release|profile|weights)")
NAME_HEADER_MAX = 200

# Портал не встраивается в чужие страницы и не ходит за ресурсами на другие адреса
SECURITY_HEADERS = {
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; "
                               "worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'",
}


class LoginBody(BaseModel):
    login: str = Field(max_length=64)
    password: str = Field(max_length=auth.PASSWORD_MAX)


class AdminBody(BaseModel):
    login: str = Field(max_length=64)
    name: str = Field(default="", max_length=auth.NAME_MAX)
    password: str = Field(max_length=auth.PASSWORD_MAX)
    # Пароль того, кто действует: новая учётная запись или новый пароль — тоже вход на сервер, и без домена страница
    # машины на общем адресе не должна получать его по одной cookie сессии
    confirm: str = Field(max_length=auth.PASSWORD_MAX)


class AdminPatch(BaseModel):
    # Время создания учётной записи из формы: номер мог перейти к другой записи
    created_at: int
    name: Optional[str] = Field(default=None, max_length=auth.NAME_MAX)
    password: Optional[str] = Field(default=None, max_length=auth.PASSWORD_MAX)
    disabled: Optional[StrictBool] = None
    # Обязателен при смене пароля
    confirm: Optional[str] = Field(default=None, max_length=auth.PASSWORD_MAX)


class MachinePatch(BaseModel):
    org: Optional[str] = Field(default=None, max_length=200)
    note: Optional[str] = Field(default=None, max_length=2000)
    host_name: Optional[str] = Field(default=None, max_length=63)
    # Значения, которые видела форма (org, note, host_name): изменённые с тех пор — конфликт
    expected: Optional[dict[str, str]] = None


class CardBody(BaseModel):
    # Вид, номер и IMEI машины (ADR 0009); expected — карточка, которую видела форма: изменённая с тех пор — конфликт
    card: dict[str, str]
    expected: Optional[dict[str, str]] = None


class AutoUpdateBody(BaseModel):
    on: bool


class CardRequestBody(BaseModel):
    # Время запроса на смену карточки, который видел администратор: новая правка машины — конфликт
    at: int = Field(ge=1)
    accept: bool


class AcceptBody(BaseModel):
    # Ключ заявки, которую видел администратор: устаревшая форма не решит чужую заявку
    key_fp: str = Field(max_length=80)
    org: str = Field(default="", max_length=200)
    note: str = Field(default="", max_length=2000)
    host_name: str = Field(max_length=63)
    # Журнал парка (C3): сколько дней прошлого журнала машины прислать
    journal_days: int = Field(default=7, ge=0, le=365)


class FramesBody(BaseModel):
    # Картинки журнала (C6): папка на сервере и предел объёма, ГБ (0 — без предела)
    dir: str = Field(max_length=500)
    limit_gb: int


class NetworkRow(BaseModel):
    address: str = Field(max_length=260)
    source: Literal["auto", "manual"]
    excluded: StrictBool = False


class NetworkBody(BaseModel):
    # Экран «Сеть»: адреса для машин и адреса coturn в порядке приоритета
    agents: list[NetworkRow] = Field(max_length=32)
    turn: list[NetworkRow] = Field(max_length=32)


class RequestBody(BaseModel):
    key_fp: str = Field(max_length=80)


class SshPassBody(BaseModel):
    # Пароль администратора ещё раз: секрет на 12 часов не выдаётся по одной cookie сессии
    password: str = Field(max_length=auth.PASSWORD_MAX)


class InstallBody(BaseModel):
    # Установить текущий релиз или применить доставленный профиль — тот, что видел администратор в подтверждении
    what: Literal["release", "profile"]
    sha256: str = Field(max_length=64)
    key: Optional[str] = Field(default=None, max_length=64)
    revision: Optional[int] = None


class RevertBody(BaseModel):
    # Откат на предыдущую версию: версия машины, которую видел администратор в подтверждении
    version: str = Field(max_length=64)


class RecallBody(BaseModel):
    # Отзыв выпуска: тег и причина (видна на портале и в журнале)
    tag: str = Field(max_length=64)
    reason: str = Field(default="", max_length=200)


class ProfileBody(BaseModel):
    # Профиль сервера для карточки; null — действующий на машине. revision — закреплённая ревизия (C4), null — последняя
    key: Optional[str] = Field(max_length=64)
    revision: Optional[int] = Field(default=None, ge=1)


class ProfileModeBody(BaseModel):
    # Профили с сервера (C4)
    mode: Literal["off", "deliver", "apply"]


class CeilingBody(BaseModel):
    # Потолок версии системы ревизии (C4); пусто — без потолка
    max_system: str = Field(max_length=64)


class BindBody(BaseModel):
    key_fp: str = Field(max_length=80)
    machine_id: int
    # Ключ карточки, который видел администратор (null — у карточки не было ключа); поле обязательно
    machine_key_fp: Optional[str] = Field(max_length=80)


def client_ip(request: Request) -> str:
    # Портал слушает только 127.0.0.1, и адрес клиента ставит входной прокси
    direct = request.client.host if request.client and request.client.host else ""
    forwarded = request.headers.get("x-monitor-client-ip", "")
    return (forwarded if direct == "127.0.0.1" and forwarded else direct)[:64]


def foreign_write(request: Request) -> Optional[str]:
    # Запись только со страниц самого портала: страница машины на соседнем поддомене — тот же сайт для cookie, но не тот origin
    # Браузер шлёт Origin на любой POST/PUT/PATCH/DELETE: без него или с чужим запись не принимается
    if request.headers.get("origin") != f"https://{request.headers.get('host', '')}":
        return "Request from another origin"
    if request.headers.get("sec-fetch-site", "same-origin") != "same-origin":
        return "Request from another site"
    has_body = request.headers.get("content-length", "0") != "0" or "transfer-encoding" in request.headers
    kind = request.headers.get("content-type", "").split(";")[0].strip().lower()
    # Файл релиза или профиля — двоичным телом, только на своих маршрутах загрузки
    upload = request.method == "POST" and (request.url.path in UPLOADS or WEIGHTS_UPLOAD.fullmatch(request.url.path)
                                           or DIRECT_UPLOAD.fullmatch(request.url.path)) and kind == "application/octet-stream"
    if has_body and kind != "application/json" and not upload:
        return "JSON body required"
    return None


async def event_stream(listener, disconnected: Callable[[], Awaitable[bool]], session_ok: Callable[[], bool]) -> AsyncIterator[str]:
    # Поток SSE: hello, затем изменения и пинги. Сессия перепроверяется по своему сроку перед каждой выдачей,
    # независимо от частоты событий и скорости чтения: после выхода поток закрывается
    yield "event: hello\ndata: {}\n\n"
    check_at = time.monotonic() + EVENTS_PING_S

    def expired() -> bool:
        nonlocal check_at
        if time.monotonic() < check_at:
            return False
        if not session_ok():
            return True
        check_at = time.monotonic() + EVENTS_PING_S
        return False

    while not await disconnected():
        kinds = await listener.wait(max(0.0, check_at - time.monotonic()))
        if not kinds:
            if expired():
                return
            yield ": ping\n\n"
            continue
        for item in sorted(kinds):
            if expired():
                return
            yield f"event: changed\ndata: {json.dumps({'kind': item})}\n\n"


def create_app(settings: Settings, db: Database, fleet: Optional[Fleet] = None, own_ca: Optional[Callable[[], bool]] = None,
               catalog: Optional[Catalog] = None, network: Optional[Network] = None) -> FastAPI:
    # own_ca — слушатель портала сейчас отдаёт сертификат собственного УЦ (без него — по выбранному на диске файлу)
    # Без входа сервер не отдаёт ничего, кроме формы входа: /docs и схема API выключены
    app = FastAPI(title="RJD fleet server", docs_url=None, openapi_url=None, redoc_url=None)
    app.state.settings = settings
    app.state.db = db
    router = APIRouter(prefix=API)

    def current_admin(request: Request) -> dict:
        admin = auth.session_admin(db, request.cookies.get(SESSION_COOKIE))
        if not admin:
            raise HTTPException(401, "Login required")
        return admin

    def cookie_domain() -> Optional[str]:
        return f".{settings.domain}" if settings.domain else None

    @router.post("/login")
    def login(body: LoginBody, request: Request, response: Response):
        try:
            session = auth.login(db, body.login, body.password, client_ip(request))
        except auth.AuthError as error:
            if error.kind == "locked":
                return JSONResponse({"detail": "locked", "retry_after": error.retry_after}, status_code=429,
                                    headers={"Retry-After": str(error.retry_after)})
            return JSONResponse({"detail": "wrong"}, status_code=401)
        response.set_cookie(SESSION_COOKIE, session.token, max_age=auth.SESSION_TTL_MS // 1000, path="/",
                            domain=cookie_domain(), secure=True, httponly=True, samesite="strict")
        return {"admin": session.admin, "expires_at": session.expires_at}

    @router.post("/logout")
    def logout(request: Request, response: Response, admin: dict = Depends(current_admin)) -> dict:
        auth.logout(db, request.cookies[SESSION_COOKIE], admin)
        response.delete_cookie(SESSION_COOKIE, path="/", domain=cookie_domain(), secure=True, httponly=True, samesite="strict")
        return {"ok": True}

    @router.get("/me")
    def me(admin: dict = Depends(current_admin)) -> dict:
        # Порт машин — без домена: после входа портал возвращает на страницу машины только на этом адресе и порту
        return {"admin": admin, "domain": settings.domain, "machines_port": None if settings.domain else settings.public_machines_port}

    @router.get("/admins")
    def admins(admin: dict = Depends(current_admin)) -> dict:
        return {"admins": auth.list_admins(db)}

    def confirmed(admin: dict, password: Optional[str], request: Request) -> Optional[JSONResponse]:
        # Повторный ввод пароля действующего администратора; None — подтверждено, иначе готовый отказ.
        # Не 401: неверный пароль не завершает сессию портала
        try:
            auth.confirm_password(db, admin, password or "", client_ip(request))
        except auth.AuthError as error:
            if error.kind == "locked":
                return JSONResponse({"detail": "locked", "retry_after": error.retry_after}, status_code=429,
                                    headers={"Retry-After": str(error.retry_after)})
            return JSONResponse({"detail": "wrong"}, status_code=403)
        return None

    @router.post("/admins")
    def add_admin(body: AdminBody, request: Request, admin: dict = Depends(current_admin)):
        try:
            auth.validate_login(body.login)
            auth.validate_password(body.password)
        except auth.AdminError as error:
            raise HTTPException(400, str(error))
        refused = confirmed(admin, body.confirm, request)
        if refused:
            return refused
        try:
            return {"admin": auth.add_admin(db, body.login, body.name, body.password, by=admin)}
        except auth.AdminError as error:
            raise HTTPException(400, str(error))

    @router.patch("/admins/{admin_id}")
    def patch_admin(admin_id: int, body: AdminPatch, request: Request, admin: dict = Depends(current_admin)):
        if admin_id == admin["id"] and body.disabled:
            raise HTTPException(400, "Cannot disable yourself")
        if body.password is not None:
            try:
                auth.validate_password(body.password)
            except auth.AdminError as error:
                raise HTTPException(400, str(error))
            refused = confirmed(admin, body.confirm, request)
            if refused:
                return refused
        try:
            return {"admin": auth.update_admin(db, admin_id, body.name, body.password, body.disabled, by=admin, created_at=body.created_at)}
        except auth.AdminError as error:
            raise HTTPException(404 if error.missing else 400, str(error))

    @router.delete("/admins/{admin_id}")
    def delete_admin(admin_id: int, created_at: int, admin: dict = Depends(current_admin)) -> dict:
        if admin_id == admin["id"]:
            raise HTTPException(400, "Cannot delete yourself")
        try:
            auth.delete_admin(db, admin_id, by=admin, created_at=created_at)
        except auth.AdminError as error:
            raise HTTPException(404 if error.missing else 400, str(error))
        return {"ok": True}

    @router.get("/audit")
    def read_audit(machine: Optional[int] = None, limit: int = 200, before: Optional[int] = None, action: Optional[str] = None,
                   since: Optional[int] = None, admin: dict = Depends(current_admin)) -> dict:
        return {"items": audit.read(db, machine, limit, before, action, since)}

    # Парк живёт в цикле событий (соединения агентов, очереди событий): его обработчики — async, не в пуле потоков
    def fleet_call(fn, *args):
        try:
            return fn(*args)
        except FleetError as error:
            raise HTTPException(error.status, str(error))

    @router.get("/machines")
    async def machines(admin: dict = Depends(current_admin)) -> dict:
        return {"machines": fleet.machines(), "domain": settings.domain}

    @router.get("/machines/{machine_id}")
    async def machine(machine_id: int, admin: dict = Depends(current_admin)) -> dict:
        return {"machine": fleet_call(fleet.machine, machine_id)}

    @router.patch("/machines/{machine_id}")
    async def patch_machine(machine_id: int, body: MachinePatch, admin: dict = Depends(current_admin)) -> dict:
        return {"machine": fleet_call(fleet.patch, machine_id, admin, body.org, body.note, body.host_name, body.expected)}

    @router.put("/machines/{machine_id}/card")
    async def put_card(machine_id: int, body: CardBody, admin: dict = Depends(current_admin)) -> dict:
        return {"machine": fleet_call(fleet.edit_card, machine_id, admin, body.card, body.expected)}

    @router.get("/detections")
    async def detections(machine: Optional[int] = None, start: Optional[int] = None, end: Optional[int] = None,
                         cls: Optional[str] = Query(default=None, max_length=80), zone: Optional[str] = Query(default=None, max_length=80),
                         before_at: Optional[int] = None, before_machine: Optional[int] = None, before_id: Optional[int] = None,
                         limit: int = Query(default=100, ge=1, le=500), admin: dict = Depends(current_admin)) -> dict:
        # Журнал парка (C3): новые сверху; before_* — последняя показанная запись, следующая страница после неё
        before = (before_at, before_machine, before_id) if None not in (before_at, before_machine, before_id) else None
        return fleet.journal(machine, start, end, cls or None, zone or None, before, limit)

    # Выгрузка журнала: фильтр окна выгрузки; несколько машин и классов — повтором параметра
    def export_filter(machine: list[int] = Query(default=[]), cls: list[str] = Query(default=[]),
                      zone: str = Query(default="", max_length=80), camera: str = Query(default="", max_length=80),
                      verdict: Literal["", "true", "false", "unverified"] = "", start: Optional[int] = None, end: Optional[int] = None,
                      cmin: int = Query(default=0, ge=0, le=100), cmax: int = Query(default=100, ge=0, le=100),
                      gps: bool = False) -> export.Filter:
        if len(machine) > 1000 or len(cls) > 500 or any(len(c) > 80 for c in cls):
            raise HTTPException(400, "Too many filter values")
        if cmin > cmax:
            raise HTTPException(400, "cmin is greater than cmax")
        return export.Filter(machine, cls, zone, camera, verdict, start, end, cmin, cmax, gps)

    @router.get("/detections/export")
    def export_preview(f: export.Filter = Depends(export_filter), admin: dict = Depends(current_admin)) -> dict:
        return export.preview(db, f)

    @router.get("/detections/export/file")
    def export_file(f: export.Filter = Depends(export_filter), format: Literal["both", "jpg", "csv"] = "both",
                    marks: str = Query(default=",".join(export.MARKS), max_length=40), tz: int = Query(default=0, ge=-840, le=840),
                    admin: dict = Depends(current_admin)):
        # Таблица — файлом CSV, картинки — архивом потоком; marks — что нанести на картинки, tz — пояс браузера в минутах
        zone_ = export.zone_of(tz)
        rows = export.select(db, f, frames_only=format == "jpg")
        frames = sum(1 for r in rows if r["frame_path"])
        audit.write(db, "detections_export", admin, None, format=format, rows=len(rows), frames=0 if format == "csv" else frames)
        name = export.file_name(rows, format, zone_)
        headers = {"Content-Disposition": f"attachment; filename=\"detections.{'csv' if format == 'csv' else 'zip'}\"; "
                                          f"filename*=UTF-8''{quote(name)}", "Cache-Control": "no-store"}
        if format == "csv":
            return Response(export.table(rows, zone_), media_type="text/csv; charset=utf-8", headers=headers)
        chosen = {m for m in marks.split(",") if m in export.MARKS}
        return StreamingResponse(export.archive(rows, format, chosen, zone_), media_type="application/zip", headers=headers)

    @router.get("/detections/{machine_id}/{det_id}/{started_at}.jpg")
    async def detection_frame(machine_id: int, det_id: int, started_at: int, thumb: bool = False,
                              admin: dict = Depends(current_admin)):
        # Картинка записи журнала (C6): содержимое по записи не меняется — браузер держит её у себя.
        # thumb — миниатюра для списков; у картинок без неё (агент C6, до 640 px) — сама картинка
        path = fleet.frame_path(machine_id, det_id, started_at)
        if not path or not Path(path).is_file():
            raise HTTPException(404, "Frame not found")
        if thumb and thumb_path(Path(path)).is_file():
            path = str(thumb_path(Path(path)))
        return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})

    @router.get("/frames")
    async def frames_storage(admin: dict = Depends(current_admin)) -> dict:
        return fleet.frames.view()

    @router.put("/frames")
    async def put_frames_storage(body: FramesBody, admin: dict = Depends(current_admin)) -> dict:
        try:
            return fleet.frames.configure(admin, body.dir, body.limit_gb)
        except FramesError as error:
            raise HTTPException(400, str(error))

    # Экран «Сеть»: пул адресов агентам и адреса coturn; сохранённое сразу уходит машинам на связи
    def network_or_404() -> Network:
        if network is None:
            raise HTTPException(404, "Network settings are not available")
        return network

    @router.get("/network")
    async def network_view(admin: dict = Depends(current_admin)) -> dict:
        return network_or_404().view()

    @router.put("/network")
    async def put_network(body: NetworkBody, admin: dict = Depends(current_admin)) -> dict:
        net = network_or_404()
        try:
            view = net.configure(admin, body.model_dump())
        except NetworkError as error:
            raise HTTPException(400, str(error))
        if fleet is not None:
            fleet.announce(net.addresses())
            fleet.reissue_ice()
        return view

    @router.put("/machines/{machine_id}/auto-update")
    async def put_auto_update(machine_id: int, body: AutoUpdateBody, admin: dict = Depends(current_admin)) -> dict:
        return {"machine": fleet_call(fleet.set_auto_update, machine_id, admin, body.on)}

    # Автообновление всего парка одной операцией и настройка для новых карточек
    @router.get("/fleet/auto-update")
    async def get_fleet_auto_update(admin: dict = Depends(current_admin)) -> dict:
        return {"new": fleet.auto_update_new()}

    @router.put("/fleet/auto-update")
    async def put_fleet_auto_update(body: AutoUpdateBody, admin: dict = Depends(current_admin)) -> dict:
        return {"changed": fleet_call(fleet.set_fleet_auto_update, admin, body.on)}

    @router.put("/fleet/auto-update-new")
    async def put_auto_update_new(body: AutoUpdateBody, admin: dict = Depends(current_admin)) -> dict:
        return {"new": fleet_call(fleet.set_auto_update_new, admin, body.on)}

    @router.post("/machines/{machine_id}/card-request")
    async def answer_card_request(machine_id: int, body: CardRequestBody, admin: dict = Depends(current_admin)) -> dict:
        return {"machine": fleet_call(fleet.resolve_request, machine_id, admin, body.at, body.accept)}

    @router.post("/machines/{machine_id}/disable")
    async def disable_machine(machine_id: int, admin: dict = Depends(current_admin)) -> dict:
        return {"machine": fleet_call(fleet.set_state, machine_id, admin, False)}

    @router.post("/machines/{machine_id}/enable")
    async def enable_machine(machine_id: int, admin: dict = Depends(current_admin)) -> dict:
        return {"machine": fleet_call(fleet.set_state, machine_id, admin, True)}

    @router.delete("/machines/{machine_id}")
    async def delete_machine(machine_id: int, admin: dict = Depends(current_admin)) -> dict:
        fleet_call(fleet.delete, machine_id, admin)
        return {"ok": True}

    @router.post("/machines/{machine_id}/open")
    async def open_machine(machine_id: int, request: Request, response: Response, admin: dict = Depends(current_admin)) -> dict:
        # С доменом — адрес поддомена; без домена — выбор машины в cookie этого браузера и тот же адрес на порту машин
        # (cookie не зависят от порта, порт портала всегда отдаёт портал)
        found = fleet_call(fleet.machine, machine_id)
        if found["state"] == "disabled":
            raise HTTPException(409, "Machine is disabled")
        host = request.headers.get("host", "")
        port = host.rpartition(":")[2] if ":" in host and not host.endswith("]") else ""
        if settings.domain:
            return {"url": f"https://{found['host_name']}.{settings.domain}{':' + port if port else ''}/"}
        response.set_cookie(MACHINE_COOKIE, str(machine_id), path="/", secure=True, httponly=True, samesite="strict")
        name = host[: -len(port) - 1] if port else host
        public = settings.public_machines_port
        return {"url": f"https://{name}{'' if public == 443 else f':{public}'}/"}

    @router.post("/machines/{machine_id}/ssh-pass")
    def ssh_pass(machine_id: int, body: SshPassBody, request: Request, admin: dict = Depends(current_admin)):
        # Пропуск SSH через сервер на 12 часов для этой машины после повторного ввода пароля (bcrypt — в пуле потоков).
        # Адрес сервера — тот, по которому открыт портал; own_ca — сертификат портала выдан собственным УЦ, и wstunnel
        # администратора проверяет его по ca.pem, а не по публичным УЦ
        try:
            issued = fleet_call(ssh.create_pass, db, admin, machine_id, body.password, client_ip(request), request.cookies.get(SESSION_COOKIE, ""))
        except auth.AuthError as error:
            if error.kind == "locked":
                return JSONResponse({"detail": "locked", "retry_after": error.retry_after}, status_code=429,
                                    headers={"Retry-After": str(error.retry_after)})
            # Не 401: неверный пароль не завершает сессию портала
            return JSONResponse({"detail": "wrong"}, status_code=403)
        return {**issued, "server": request.headers.get("host", ""), "path": f"_monitor/ssh/{issued['host_name']}",
                "own_ca": portal_own_ca()}

    def portal_own_ca() -> bool:
        # Сертификат, который сейчас отдаёт слушатель портала (после перечитывания), а не выбранный на диске файл
        if own_ca is not None:
            return own_ca()
        cert, _ = ca.pair(settings.data_dir, "portal")
        return cert.name == ca.SERVER_PEM

    @router.get("/ca.pem")
    def ca_pem(admin: dict = Depends(current_admin)):
        # Корневой сертификат собственного УЦ: для браузера администратора и wstunnel команды SSH
        return FileResponse(settings.data_dir / ca.CA_PEM, media_type="application/x-pem-file", filename="rjd-monitor-ca.pem",
                            headers={"Cache-Control": "no-store"})

    @router.get("/requests")
    async def requests_list(admin: dict = Depends(current_admin)) -> dict:
        return {"requests": fleet.requests()}

    @router.post("/requests/{request_id}/accept")
    async def accept_request(request_id: int, body: AcceptBody, admin: dict = Depends(current_admin)) -> dict:
        return {"machine": fleet_call(fleet.accept, request_id, admin, body.key_fp, body.org, body.note, body.host_name, body.journal_days)}

    @router.post("/requests/{request_id}/bind")
    async def bind_request(request_id: int, body: BindBody, admin: dict = Depends(current_admin)) -> dict:
        return {"machine": fleet_call(fleet.bind, request_id, admin, body.key_fp, body.machine_id, body.machine_key_fp, True)}

    @router.post("/requests/{request_id}/reject")
    async def reject_request(request_id: int, body: RequestBody, admin: dict = Depends(current_admin)) -> dict:
        fleet_call(fleet.reject, request_id, admin, body.key_fp)
        return {"ok": True}

    @router.post("/requests/{request_id}/restore")
    async def restore_request(request_id: int, body: RequestBody, admin: dict = Depends(current_admin)) -> dict:
        fleet_call(fleet.reject, request_id, admin, body.key_fp, True)
        return {"ok": True}

    @router.delete("/requests/{request_id}")
    async def delete_request(request_id: int, key_fp: str, state: str, admin: dict = Depends(current_admin)) -> dict:
        # Ключ и раздел заявки из формы — в адресе: у DELETE тела нет
        if state not in ("wait", "rejected"):
            raise HTTPException(400, "Unknown request state")
        fleet_call(fleet.delete_request, request_id, admin, key_fp, state)
        return {"ok": True}

    # ── Обновления и профили (B6) ──

    def catalog_call(fn, *args):
        try:
            return fn(*args)
        except CatalogError as error:
            raise HTTPException(error.status, str(error))

    @router.get("/releases")
    async def releases_list(admin: dict = Depends(current_admin)) -> dict:
        return catalog.listing()

    async def upload(what: str, request: Request, admin: dict) -> dict:
        # Тело — сам файл, потоком; имя файла — в X-File-Name (в кодировке адреса)
        length = request.headers.get("content-length", "")
        size = int(length) if length.isascii() and length.isdigit() else None
        name = unquote(request.headers.get("x-file-name", ""))[:NAME_HEADER_MAX]
        try:
            return {"item": await catalog.upload(what, request.stream(), size, name, admin)}
        except CatalogError as error:
            raise HTTPException(error.status, str(error))

    @router.post("/releases")
    async def upload_release(request: Request, admin: dict = Depends(current_admin)) -> dict:
        return await upload("release", request, admin)

    @router.post("/profiles")
    async def upload_profile(request: Request, admin: dict = Depends(current_admin)) -> dict:
        return await upload("profile", request, admin)

    @router.delete("/releases/{item_id}")
    async def delete_release(item_id: int, admin: dict = Depends(current_admin)) -> dict:
        catalog_call(catalog.delete, "release", item_id, admin)
        return {"ok": True}

    @router.delete("/profiles/{item_id}")
    async def delete_profile(item_id: int, admin: dict = Depends(current_admin)) -> dict:
        catalog_call(catalog.delete, "profile", item_id, admin)
        return {"ok": True}

    @router.post("/machines/{machine_id}/install")
    async def install(machine_id: int, body: InstallBody, admin: dict = Depends(current_admin)) -> dict:
        fleet_call(catalog.install, machine_id, admin, body.what, {"sha256": body.sha256, "key": body.key, "revision": body.revision})
        return {"ok": True}

    @router.get("/machines/{machine_id}/direct")
    async def direct_view(machine_id: int, admin: dict = Depends(current_admin)) -> dict:
        return catalog.direct_view(machine_id)

    @router.post("/machines/{machine_id}/direct/{what}")
    async def direct_upload(machine_id: int, what: Literal["release", "profile", "weights"], request: Request,
                            config: str = Query(default="", max_length=128), admin: dict = Depends(current_admin)) -> dict:
        # Файл прямо на машину из карточки: тело — файл потоком, имя — в X-File-Name; у весов — конфигурация нейросети
        length = request.headers.get("content-length", "")
        size = int(length) if length.isascii() and length.isdigit() else None
        name = unquote(request.headers.get("x-file-name", ""))[:NAME_HEADER_MAX]
        try:
            return {"item": await catalog.direct_upload(machine_id, what, request.stream(), size, name, admin, config)}
        except CatalogError as error:
            raise HTTPException(error.status, str(error))

    @router.delete("/machines/{machine_id}/direct/{what}")
    async def direct_cancel(machine_id: int, what: Literal["release", "profile"], admin: dict = Depends(current_admin)) -> dict:
        catalog_call(catalog.direct_cancel, machine_id, what, admin)
        return {"ok": True}

    @router.post("/machines/{machine_id}/revert")
    async def revert(machine_id: int, body: RevertBody, admin: dict = Depends(current_admin)) -> dict:
        fleet_call(catalog.revert, machine_id, admin, body.version)
        return {"ok": True}

    @router.post("/releases/recall")
    async def recall_release(body: RecallBody, admin: dict = Depends(current_admin)) -> dict:
        catalog_call(catalog.recall, body.tag, admin, body.reason)
        return {"ok": True}

    @router.delete("/releases/recall/{tag}")
    async def unrecall_release(tag: str, admin: dict = Depends(current_admin)) -> dict:
        catalog_call(catalog.unrecall, tag, admin)
        return {"ok": True}

    @router.put("/machines/{machine_id}/profile")
    async def assign_profile(machine_id: int, body: ProfileBody, admin: dict = Depends(current_admin)) -> dict:
        fleet_call(catalog.assign, machine_id, admin, body.key or None, body.revision)
        return {"machine": fleet_call(fleet.machine, machine_id)}

    @router.put("/machines/{machine_id}/profile-mode")
    async def put_profile_mode(machine_id: int, body: ProfileModeBody, admin: dict = Depends(current_admin)) -> dict:
        fleet_call(catalog.set_profile_mode, machine_id, admin, body.mode)
        return {"machine": fleet_call(fleet.machine, machine_id)}

    @router.put("/profiles/{item_id}/ceiling")
    async def put_ceiling(item_id: int, body: CeilingBody, admin: dict = Depends(current_admin)) -> dict:
        catalog_call(catalog.set_ceiling, item_id, admin, body.max_system)
        return {"ok": True}

    @router.post("/profiles/{item_id}/weights")
    async def replace_weights(item_id: int, request: Request, config: str = Query(max_length=128),
                              admin: dict = Depends(current_admin)) -> dict:
        # «Заменить веса» (C4): тело — файл .rjdm потоком, имя — в X-File-Name
        length = request.headers.get("content-length", "")
        size = int(length) if length.isascii() and length.isdigit() else None
        name = unquote(request.headers.get("x-file-name", ""))[:NAME_HEADER_MAX]
        try:
            return {"item": await catalog.replace_weights(item_id, config, request.stream(), size, name, admin)}
        except CatalogError as error:
            raise HTTPException(error.status, str(error))

    @router.get("/events")
    async def events(request: Request, admin: dict = Depends(current_admin)):
        # SSE: что изменилось (machines, requests); раз в 15 с комментарий-пинг, чтобы соединение не считалось молчащим.
        # Сессия перепроверяется по своему сроку, независимо от частоты событий: после выхода поток закрывается
        listener = fleet.subscribe()
        token = request.cookies.get(SESSION_COOKIE)

        async def stream():
            try:
                async for chunk in event_stream(listener, request.is_disconnected, lambda: auth.session_admin(db, token) is not None):
                    yield chunk
            finally:
                fleet.unsubscribe(listener)

        return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})

    app.include_router(router)
    app.include_router(maps.router(settings.map_dir, current_admin, API))

    # Только для healthcheck на 127.0.0.1:8444: входной прокси пересылает порталу лишь /_monitor/*, страницы в корне — как /_monitor/
    @app.get(HEALTH_PATH, include_in_schema=False)
    def health() -> dict:
        return {"ok": True}

    @app.middleware("http")
    async def guard(request: Request, call_next):
        if request.method in UNSAFE and request.url.path.startswith(API + "/"):
            reason = foreign_write(request)
            if reason:
                return JSONResponse({"detail": reason}, status_code=403, headers={**SECURITY_HEADERS, "Cache-Control": "no-store"})
        response = await call_next(request)
        for name, value in SECURITY_HEADERS.items():
            response.headers.setdefault(name, value)
        if request.url.path.startswith(API):
            response.headers.setdefault("Cache-Control", "no-store")
        return response

    static = settings.static_dir

    def spa_file(rel: str) -> Optional[Path]:
        # Файл сборки фронтенда или None; путь не выходит за каталог статики
        root = static.resolve()
        try:
            path = (root / rel).resolve()
            path.relative_to(root)
        except (ValueError, OSError):
            return None
        return path if path.is_file() else None

    @app.get(PORTAL_PREFIX, include_in_schema=False)
    def portal_root():
        return RedirectResponse(PORTAL_PREFIX + "/", status_code=302)

    @app.get(PORTAL_PREFIX + "/{rel:path}", include_in_schema=False)
    def portal_static(rel: str):
        if rel.startswith("api/"):
            raise HTTPException(404, "Not found")
        path = spa_file(rel) if rel else None
        if path:
            # Файлы сборки с хешем в имени кешируются надолго, index.html — нет
            cache = "public, max-age=31536000, immutable" if rel.startswith("assets/") else "no-cache"
            return FileResponse(path, headers={"Cache-Control": cache})
        index = spa_file("index.html")
        if not index:
            raise HTTPException(503, "Portal frontend is not built")
        return FileResponse(index, headers={"Cache-Control": "no-cache"})

    return app
