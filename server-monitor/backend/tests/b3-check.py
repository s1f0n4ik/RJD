# B3: офлайн-карта портала — стиль с адресами портала, тайлы из .mbtiles, шрифты и спрайты; только после входа,
# сверка с сервером при каждом обращении (no-cache, ETag → 304), без выхода за каталог, сетка тайлов

import asyncio
import gzip
import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

import httpx

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

from monitor import app as app_module, auth, config  # noqa: E402
from monitor.db import Database  # noqa: E402
from monitor.fleet import Fleet  # noqa: E402

STYLE = {"version": 8, "sprite": "/api/journal/map/sprite/sprite", "glyphs": "/api/journal/map/glyphs/{fontstack}/{range}.pbf",
         "sources": {"openmaptiles": {"type": "vector", "tiles": ["/api/journal/tiles/{z}/{x}/{y}.pbf"]}}, "layers": []}


def make_map(root: Path) -> Path:
    folder = root / "journal"
    (folder / "map" / "glyphs" / "Noto Sans Regular").mkdir(parents=True)
    (folder / "map" / "sprite").mkdir()
    (folder / "tiles").mkdir()
    (folder / "map" / "style.json").write_text(json.dumps(STYLE), encoding="utf-8")
    (folder / "map" / "glyphs" / "Noto Sans Regular" / "0-255.pbf").write_bytes(b"glyphs")
    (folder / "map" / "sprite" / "sprite.json").write_text("{}", encoding="utf-8")
    (folder / "map" / "sprite" / "sprite.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
    (root / "secret.txt").write_text("outside", encoding="utf-8")
    with sqlite3.connect(folder / "tiles" / "russia.mbtiles") as conn:
        conn.execute("CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB)")
        # Тайл z=1 x=1 y=0 в схеме TMS лежит в строке 1
        conn.execute("INSERT INTO tiles VALUES (1, 1, 1, ?)", (gzip.compress(b"tile"),))
    return folder


def client_for(settings, db, token=None) -> httpx.AsyncClient:
    app = app_module.create_app(settings, db, Fleet(db, []))
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://monitor.test:8443")
    if token:
        client.cookies.set(config.SESSION_COOKIE, token)
    return client


async def main() -> None:
    with tempfile.TemporaryDirectory(prefix="b3-check-", ignore_cleanup_errors=True) as folder:
        root = Path(folder)
        os.environ.update({"MONITOR_DATA": str(root / "data"), "MONITOR_STATIC": str(root), "MONITOR_MAP_DIR": str(make_map(root))})
        settings = config.load()
        db = Database(root / "b3.db")
        db.migrate()
        auth.add_admin(db, "admin", "", "map-check-pass-1")
        session = auth.login(db, "admin", "map-check-pass-1", "127.0.0.1")
        base = "/_monitor/api/map"
        resources = ("/style.json", "/tiles/1/1/0.pbf", "/glyphs/Noto Sans Regular/0-255.pbf", "/sprite/sprite.json")
        # Без входа — ни один ресурс карты
        async with client_for(settings, db) as client:
            for path in resources:
                assert (await client.get(base + path)).status_code == 401, f"{path} without a session"
        async with client_for(settings, db, session.token) as client:
            style = (await client.get(f"{base}/style.json", headers={"host": "monitor.test:8443"})).json()
            prefix = "https://monitor.test:8443/_monitor/api/map"
            assert style["sprite"] == f"{prefix}/sprite/sprite" and style["glyphs"] == f"{prefix}/glyphs/{{fontstack}}/{{range}}.pbf", style
            assert style["sources"]["openmaptiles"]["tiles"] == [f"{prefix}/tiles/{{z}}/{{x}}/{{y}}.pbf"], style
            tile = await client.get(f"{base}/tiles/1/1/0.pbf")
            assert tile.status_code == 200 and tile.headers["content-encoding"] == "gzip" and tile.content == b"tile", tile.headers
            # Кеш браузера сверяется с сервером при каждом обращении; неизменённое — 304 без тела
            assert tile.headers["cache-control"] == "private, no-cache" and tile.headers["etag"], tile.headers
            etag = tile.headers["etag"]
            again = await client.get(f"{base}/tiles/1/1/0.pbf", headers={"if-none-match": etag})
            assert again.status_code == 304 and not again.content
            # Слабый тег, список тегов и «*» — тоже 304; чужой тег — тело
            for header in (f"W/{etag}", f'"other", {etag}', "*"):
                assert (await client.get(f"{base}/tiles/1/1/0.pbf", headers={"if-none-match": header})).status_code == 304, header
            assert (await client.get(f"{base}/tiles/1/1/0.pbf", headers={"if-none-match": '"other"'})).status_code == 200
            assert (await client.get(f"{base}/tiles/1/0/0.pbf")).status_code == 204
            for bad in ("/tiles/1/2/0.pbf", "/tiles/1/0/2.pbf", "/tiles/23/0/0.pbf", "/tiles/1/-1/0.pbf", f"/tiles/1/{2 ** 70}/0.pbf"):
                assert (await client.get(base + bad)).status_code in (404, 422), bad
            glyphs = await client.get(f"{base}/glyphs/Noto Sans Regular/0-255.pbf")
            assert glyphs.content == b"glyphs" and glyphs.headers["cache-control"] == "private, no-cache"
            sprite = await client.get(f"{base}/sprite/sprite.json")
            assert sprite.status_code == 200 and sprite.json() == {} and sprite.headers["content-type"].startswith("application/json")
            png = await client.get(f"{base}/sprite/sprite.png")
            assert png.status_code == 200 and png.headers["content-type"] == "image/png" and png.content.startswith(b"\x89PNG")
            # Новое содержимое файла — новый тег, старый тег не даёт 304
            glyph_tag = glyphs.headers["etag"]
            (root / "journal" / "map" / "glyphs" / "Noto Sans Regular" / "0-255.pbf").write_bytes(b"glyphs-v2")
            changed = await client.get(f"{base}/glyphs/Noto Sans Regular/0-255.pbf", headers={"if-none-match": glyph_tag})
            assert changed.status_code == 200 and changed.content == b"glyphs-v2" and changed.headers["etag"] != glyph_tag
            # HTTP-контракты B3: удаление заявки без раздела и привязка без ключа карточки — 422
            assert (await client.delete("/_monitor/api/requests/1?key_fp=x", headers={"origin": "https://monitor.test:8443"})).status_code == 422
            assert (await client.post("/_monitor/api/requests/1/bind", json={"key_fp": "x", "machine_id": 1},
                                      headers={"origin": "https://monitor.test:8443"})).status_code == 422
            for path in ("/glyphs/..%2F..%2F..%2F/secret.pbf", "/sprite/..%2F..%2F..%2Fsecret.txt", "/glyphs/../../secret.txt"):
                answer = await client.get(base + path)
                assert answer.status_code == 404 and b"outside" not in answer.content, (path, answer.status_code)
        # После выхода старый тег не помогает: проверка сессии — до условного ответа
        async with client_for(settings, db, session.token) as client:
            etag = (await client.get(f"{base}/tiles/1/1/0.pbf")).headers["etag"]
        auth.logout(db, session.token, auth.session_admin(db, session.token))
        async with client_for(settings, db, session.token) as client:
            assert (await client.get(f"{base}/tiles/1/1/0.pbf", headers={"if-none-match": etag})).status_code == 401
        session = auth.login(db, "admin", "map-check-pass-1", "127.0.0.1")
        # Ссылка вместо базы тайлов и вместо спрайта на файлы за пределами каталога отвергается тем же валидатором.
        # Создать ссылку может не каждая ОС (Windows без прав) — тогда случай пропускается и об этом пишется
        outside = root / "outside.mbtiles"
        (root / "journal" / "tiles" / "russia.mbtiles").replace(outside)
        try:
            os.symlink(outside, root / "journal" / "tiles" / "russia.mbtiles")
            os.symlink(root / "secret.txt", root / "journal" / "map" / "sprite" / "leak.json")
            links = True
        except OSError:
            links = False
            outside.replace(root / "journal" / "tiles" / "russia.mbtiles")
            print("b3-check: symlink cases skipped (the OS does not allow creating links)")
        if links:
            async with client_for(settings, db, session.token) as client:
                assert (await client.get(f"{base}/tiles/1/1/0.pbf")).status_code == 404
                answer = await client.get(f"{base}/sprite/leak.json")
                assert answer.status_code == 404 and b"outside" not in answer.content, answer.status_code
            (root / "journal" / "tiles" / "russia.mbtiles").unlink()
            outside.replace(root / "journal" / "tiles" / "russia.mbtiles")
        # Без базы тайлов карта не установлена: стиль — понятный отказ, портал работает
        (root / "journal" / "tiles" / "russia.mbtiles").rename(root / "journal" / "tiles" / "moved.mbtiles")
        async with client_for(settings, db, session.token) as client:
            answer = await client.get(f"{base}/style.json")
            assert answer.status_code == 404 and "not installed" in answer.text, answer.text
            assert (await client.get(f"{base}/tiles/1/1/0.pbf")).status_code == 404
        db.close()
    print("b3-check: OK")


asyncio.run(main())
