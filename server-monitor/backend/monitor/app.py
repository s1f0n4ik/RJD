# Портал сервера парка: API под /_monitor/api и статика фронтенда; работает за входным прокси front.py

import logging
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, Field, StrictBool

from monitor import audit, auth
from monitor.config import PORTAL_PREFIX, SESSION_COOKIE, Settings
from monitor.db import Database

logger = logging.getLogger(__name__)
API = PORTAL_PREFIX + "/api"
HEALTH_PATH = "/internal/health"
UNSAFE = ("POST", "PUT", "PATCH", "DELETE")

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


class AdminPatch(BaseModel):
    name: Optional[str] = Field(default=None, max_length=auth.NAME_MAX)
    password: Optional[str] = Field(default=None, max_length=auth.PASSWORD_MAX)
    disabled: Optional[StrictBool] = None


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
    if has_body and not request.headers.get("content-type", "").split(";")[0].strip().lower() == "application/json":
        return "JSON body required"
    return None


def create_app(settings: Settings, db: Database) -> FastAPI:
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
        return {"admin": admin, "domain": settings.domain}

    @router.get("/admins")
    def admins(admin: dict = Depends(current_admin)) -> dict:
        return {"admins": auth.list_admins(db)}

    @router.post("/admins")
    def add_admin(body: AdminBody, admin: dict = Depends(current_admin)) -> dict:
        try:
            return {"admin": auth.add_admin(db, body.login, body.name, body.password, by=admin)}
        except auth.AdminError as error:
            raise HTTPException(400, str(error))

    @router.patch("/admins/{admin_id}")
    def patch_admin(admin_id: int, body: AdminPatch, admin: dict = Depends(current_admin)) -> dict:
        if admin_id == admin["id"] and body.disabled:
            raise HTTPException(400, "Cannot disable yourself")
        try:
            return {"admin": auth.update_admin(db, admin_id, body.name, body.password, body.disabled, by=admin)}
        except auth.AdminError as error:
            raise HTTPException(404 if error.missing else 400, str(error))

    @router.delete("/admins/{admin_id}")
    def delete_admin(admin_id: int, admin: dict = Depends(current_admin)) -> dict:
        if admin_id == admin["id"]:
            raise HTTPException(400, "Cannot delete yourself")
        try:
            auth.delete_admin(db, admin_id, by=admin)
        except auth.AdminError as error:
            raise HTTPException(404 if error.missing else 400, str(error))
        return {"ok": True}

    @router.get("/audit")
    def read_audit(machine: Optional[int] = None, limit: int = 200, before: Optional[int] = None,
                   admin: dict = Depends(current_admin)) -> dict:
        return {"items": audit.read(db, machine, limit, before)}

    app.include_router(router)

    # Только для healthcheck на 127.0.0.1:8444: входной прокси пересылает порталу лишь /_monitor/*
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
