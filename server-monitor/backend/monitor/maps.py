# Офлайн-карта портала: стиль, векторные тайлы (.mbtiles), шрифты и спрайты — те же файлы, что у журнала машины.
# Каталог MONITOR_MAP_DIR: map/style.json, map/glyphs/, map/sprite/, tiles/russia.mbtiles. Только после входа:
# браузер каждый раз сверяется с сервером (no-cache), неизменённый ресурс — 304 по ETag без чтения базы

import hashlib
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse

REVALIDATE = "private, no-cache"
STYLE = "map/style.json"
TILES = "tiles/russia.mbtiles"
ZOOM_MAX = 22


def router(map_dir: Path, current_admin: Callable, prefix: str) -> APIRouter:
    api = APIRouter(prefix=prefix + "/map", dependencies=[Depends(current_admin)])

    def asset(rel: str) -> Path:
        # Файл внутри каталога карты: конечный путь (после ссылок) не выходит за корень
        root = map_dir.resolve()
        try:
            path = (root / rel).resolve()
            path.relative_to(root)
        except (ValueError, OSError):
            raise HTTPException(404, "Not found")
        if not path.is_file():
            raise HTTPException(404, "Not found")
        return path

    def installed() -> bool:
        try:
            asset(STYLE)
            asset(TILES)
            return True
        except HTTPException:
            return False

    def conditional(request: Request, tag: str, body: Callable[[], Response]) -> Response:
        # If-None-Match: список тегов, слабые теги (W/) и «*» — для GET сравнение слабое (RFC 9110, 13.1.2)
        etag = f'"{tag}"'
        header = request.headers.get("if-none-match", "")
        tags = {part.strip().removeprefix("W/") for part in header.split(",") if part.strip()}
        if "*" in tags or etag in tags:
            return Response(status_code=304, headers={"ETag": etag, "Cache-Control": REVALIDATE})
        response = body()
        response.headers["ETag"] = etag
        response.headers["Cache-Control"] = REVALIDATE
        return response

    def file_tag(path: Path, extra: str = "") -> str:
        # Версия содержимого без чтения файла: размер, время изменения, inode и ctime (ctime не подделать копированием
        # с сохранением времени); у базы тайлов — и её журнал WAL, ещё не перенесённый в основной файл
        parts = [str(path), extra]
        for item in (path, path.with_name(path.name + "-wal")):
            try:
                stat = item.stat()
            except OSError:
                continue
            parts.append(f"{stat.st_size}|{stat.st_mtime_ns}|{stat.st_ino}|{stat.st_ctime_ns}")
        return hashlib.sha256("|".join(parts).encode()).hexdigest()[:32]

    @api.get("/style.json")
    def style(request: Request):
        # Без стиля или базы тайлов карта не установлена. Адреса стиля журнала (/api/journal/...) переписываются
        # на портал; абсолютные — их читает веб-воркер карты
        if not installed():
            raise HTTPException(404, "Map is not installed on the server")
        text = asset(STYLE).read_text(encoding="utf-8")
        base = f"https://{request.headers.get('host', '')}{prefix}/map"
        text = text.replace("/api/journal/map/", base + "/").replace("/api/journal/tiles/", base + "/tiles/")
        return JSONResponse(json.loads(text), headers={"Cache-Control": "no-store"})

    @api.get("/tiles/{z}/{x}/{y}.pbf")
    def tile(z: int, x: int, y: int, request: Request):
        # Координаты вне сетки — 404; допустимая позиция без покрытия — 204 (пустой тайл)
        if not 0 <= z <= ZOOM_MAX or not 0 <= x < (1 << z) or not 0 <= y < (1 << z):
            raise HTTPException(404, "Tile not found")
        path = asset(TILES)

        def body() -> Response:
            with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True, timeout=2.0)) as conn:
                row = conn.execute("SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?",
                                   (z, x, (1 << z) - 1 - y)).fetchone()
            if row is None:
                return Response(status_code=204)
            headers = {"Content-Encoding": "gzip"} if row[0][:2] == b"\x1f\x8b" else {}
            return Response(content=row[0], media_type="application/x-protobuf", headers=headers)
        return conditional(request, file_tag(path, f"{z}/{x}/{y}"), body)

    @api.get("/glyphs/{fontstack}/{rng}.pbf")
    def glyphs(fontstack: str, rng: str, request: Request):
        path = asset(f"map/glyphs/{fontstack}/{rng}.pbf")
        return conditional(request, file_tag(path), lambda: Response(content=path.read_bytes(), media_type="application/x-protobuf"))

    @api.get("/sprite/{name}")
    def sprite(name: str, request: Request):
        path = asset(f"map/sprite/{name}")
        media = "application/json" if name.endswith(".json") else "image/png"
        return conditional(request, file_tag(path), lambda: Response(content=path.read_bytes(), media_type=media))

    return api
