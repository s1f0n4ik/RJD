# B6: обновления и профили — загрузка релиза и профиля на портал (проверка пакета, повтор, без входа, поток через прокси),
# предложение машине, доставка с обрывом туннеля и докачкой, отказ при нехватке запаса до порога очистки, передача в
# update-master, установка с сервера при «Разрешена» и отказ при «Запрещена», ошибка запуска на карточке, новая ревизия
# действующего профиля доставляется сама, назначенный профиль доставляется и применяется. Сервер и настоящий агент в одном
# процессе; update-master и FastAPI мастера — подставные HTTP-службы. Каждое ожидание ограничено сроком

import asyncio
import hashlib
import importlib.util
import io
import json
import os
import re
import ssl
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx

BACKEND = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("b2check", BACKEND / "tests" / "b2-check.py")
b2 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b2)

from monitor import agents as agents_module, config, releases as releases_module, server as server_module  # noqa: E402
from app import delivery as delivery_module, entrance, report, session as session_module  # noqa: E402

STEP_S = 20
SCENARIO_S = 300
GIB = 1 << 30
OLD_TAG = "2026-11-20-1430-a81b3f0"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def package(tag: str, size: int = 6 << 20, broken: bool = False, **fields) -> bytes:
    # Пакет update-master: manifest.json первым, затем части; fields заменяют поля манифеста (None — убрать поле)
    part = os.urandom(size)
    manifest = {"format": 1, "tag": tag, "base": "", "parts": [{"role": "minion", "path": "minion/images.tar", "size": len(part),
                                                                "sha256": "0" * 64 if broken else sha(part)}]}
    manifest.update(fields)
    manifest = {k: v for k, v in manifest.items() if v is not None}
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as archive:
        for name, data in (("manifest.json", json.dumps(manifest).encode()), ("minion/images.tar", part)):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return out.getvalue()


def profile_file(key: str, name: str, note: str, place: str = "Главное устройство", asset: bytes = b"", corrupt: bool = False) -> bytes:
    # Файл профиля формата 2; asset — файл ресурса, на который ссылается сущность (corrupt — содержимое не по sha256)
    ref = sha(asset) if asset else ""
    entities = [{"kind": "machine", "key": "settings", "body": {"active_integration": "", "note": note}}]
    if asset:
        entities.append({"kind": "neural_config", "key": "n1", "body": {"_assets": {"model": ref}}})
    doc = {"format": 2, "profile": {"id": key, "name": name}, "version": {"number": 3, "hash": "h", "label": note, "created": 1},
           "places": {"src-board": {"name": place, "modules": ["neural"]}}, "machine": {"series": "РСМ-2000", "serial": "0001"},
           "entities": entities, "assets": {ref: {"name": "model.bin"}} if asset else {}}
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr("profile.json", json.dumps(doc, ensure_ascii=False))
        if asset:
            archive.writestr(f"assets/{ref}", asset[::-1] if corrupt else asset)
    return out.getvalue()


# ── Подставные службы мастера: update-master (/state, /file, /start) и FastAPI (устройства, пул, профили) ──

class Master:
    def __init__(self):
        self.lock = threading.Lock()
        self.version = OLD_TAG
        self.prev = None
        self.reverts: list[str] = []
        self.file = None
        self.busy = False
        self.target = None
        self.used = 89 * GIB + GIB // 2
        self.puts: list[bytes] = []
        self.starts: list[dict] = []
        self.start_refusal = None
        self.profiles = {"rsm": {"id": "rsm", "name": "РСМ-2000 базовый", "version_id": 7, "versions": [{"id": 7, "number": 14, "hash": "base"}],
                                 "changes": 2}}
        self.active = "rsm"
        self.next_version = 100
        self.loads: list[dict] = []
        self.selects: list[tuple] = []
        self.actives: list[str] = []
        # Условия передачи файла агентом (X-If-File) и смена профиля, как у штатного мастера: идёт фоном, фазы до complete
        self.conditions: list[str] = []
        self.transition = None

    def state(self) -> dict:
        with self.lock:
            rollout = {"phase": "install", "target": self.target} if self.busy else None
            return {"system": {"version": self.version, "prev": self.prev}, "boards": [{"id": "board-1", "master": True}],
                    "file": dict(self.file) if self.file else None, "rollout": rollout, "busy": self.busy, "uploading": False,
                    "checks": [{"level": "err", "title": "Идёт смена профиля"}] if self.start_refusal else [], "last_error": None}

    def finish_install(self) -> None:
        time.sleep(1.5)
        with self.lock:
            self.version, self.prev, self.busy, self.file = self.target, self.version, False, None

    def handle(self, method: str, path: str, headers, body: bytes):
        if path == "/state":
            return 200, self.state()
        if (method, path) == ("PUT", "/file"):
            with tarfile.open(fileobj=io.BytesIO(body), mode="r|") as archive:
                manifest = json.loads(archive.extractfile(next(iter(archive))).read())
            with self.lock:
                expected = headers.get("x-if-file")
                self.conditions.append(expected)
                if expected is not None and expected != ((self.file or {}).get("sha256") or "none"):
                    return 409, {"error": "The update file changed meanwhile"}
                self.puts.append(body)
                self.file = {"sha256": sha(body), "tag": manifest["tag"], "size": len(body)}
            return 200, self.state()
        if (method, path) == ("POST", "/start"):
            request = json.loads(body)
            self.starts.append(request)
            if self.start_refusal:
                return 409, {"error": self.start_refusal}
            with self.lock:
                if not self.file or request.get("sha256") != self.file["sha256"]:
                    return 409, {"error": "The uploaded file does not match the expected sha256"}
                self.busy, self.target = True, self.file["tag"]
            threading.Thread(target=self.finish_install, daemon=True).start()
            return 200, self.state()
        if (method, path) == ("POST", "/revert"):
            # Штатный общий откат: версии меняются местами; команда сервера помечена X-Remote-Install
            with self.lock:
                self.reverts.append(headers.get("x-remote-install") or "")
                self.version, self.prev = self.prev, self.version
            return 200, self.state()
        if path == "/api/devices":
            return 200, {"devices": [{"id": "board-1", "name": "Главное устройство", "status": "online"}]}
        if path == "/d/board-1/storage/api/storage/pool":
            return 200, {"summary": {"journal_bytes": 0, "journal_reserve_bytes": 0},
                         "volumes": [{"id": "internal", "internal": True, "state": "online", "total_bytes": 100 * GIB, "used_bytes": self.used, "high": 90}]}
        if not headers.get("authorization", "").startswith("Bearer "):
            return 401, {"detail": "Not authenticated"}
        if path == "/api/config/profiles":
            with self.lock:
                return 200, {"active": self.active, "profiles": json.loads(json.dumps(list(self.profiles.values())))}
        if path == "/api/config/status":
            with self.lock:
                return 200, {"transition": dict(self.transition) if self.transition else None}
        if path in ("/api/config/load/inspect", "/api/config/load"):
            form = dict(re.findall(rb'name="(\w+)"(?:; filename="[^"]*")?\r\n(?:Content-Type: [^\r]*\r\n)?\r\n(.*?)\r\n--', body, re.S))
            doc = json.loads(zipfile.ZipFile(io.BytesIO(form[b"file"])).read("profile.json"))
            places = [{"key": k, "name": v["name"]} for k, v in doc["places"].items()]
            if path.endswith("inspect"):
                return 200, {"profile": doc["profile"], "places": places}
            mapping = json.loads(form[b"places"])
            with self.lock:
                self.loads.append({"key": doc["profile"]["id"], "places": mapping})
                profile = self.profiles.setdefault(doc["profile"]["id"], {"id": doc["profile"]["id"], "name": doc["profile"]["name"],
                                                                         "version_id": None, "versions": [], "changes": 0})
                self.next_version += 1
                number = len(profile["versions"]) + 1
                profile["versions"].append({"id": self.next_version, "number": number, "hash": sha(form[b"file"])})
                if profile["version_id"] is None:
                    profile["version_id"] = self.next_version
                return 200, {"profile": doc["profile"], "version": {"id": self.next_version, "number": number, "created": True}}
        match = re.fullmatch(r"/api/config/profiles/([a-z0-9_-]+)/(select|merge)", path)
        if match and method == "POST":
            # Применение (C4 — слиянием): без базы — замена ревизией, правки без конфликта
            request = json.loads(body)
            if request.get("dry_run"):
                return 200, {"conflicts": [], "soft": False}
            with self.lock:
                self.selects.append((match[1], request))
                profile = self.profiles[match[1]]
                profile["version_id"], profile["changes"] = request["version_id"], 0
            return 200, {"ok": True, "soft": False, "version": {"id": request["version_id"]}}
        if (method, path) == ("POST", "/api/config/active"):
            # Как lifecycle.switch: профиль уже действующий, смена идёт фоном — ответ с фазой stopping и ok: false
            with self.lock:
                self.active = json.loads(body)["profile_id"]
                self.actives.append(self.active)
                self.transition = {"id": f"t{len(self.actives)}", "profile_id": self.active, "phase": "stopping", "error": None, "participants": []}
                return 200, {"ok": False, "transition": dict(self.transition)}
        return 404, {"detail": f"no route {method} {path}"}


def serve_master(master: Master, port: int) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def dispatch(self):
            length = int(self.headers.get("content-length") or 0)
            body = self.rfile.read(length) if length else b""
            status, answer = master.handle(self.command, self.path.split("?", 1)[0], {k.lower(): v for k, v in self.headers.items()}, body)
            data = json.dumps(answer, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_PUT = do_POST = dispatch

        def log_message(self, *args):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def check_units() -> None:
    # Предложение сервера по контракту; места профиля по именам устройств; запас до порога очистки
    good = {"tag": OLD_TAG, "sha256": "a" * 64, "size": 10}
    assert delivery_module.parse_offer("release", good) == good and delivery_module.parse_offer("release", None) is None
    for bad in ({**good, "sha256": "x"}, {**good, "size": 0}, {**good, "tag": "a/b"}, {**good, "size": True}, "x"):
        assert delivery_module.parse_offer("release", bad) is delivery_module.BAD, bad
    item = {"key": "rsm", "name": "Базовый", "revision": 2, "sha256": "b" * 64, "size": 5, "assigned": True}
    assert delivery_module.parse_offer("profile", item) == {**item, "weights": None}
    assert delivery_module.parse_offer("profile", {**item, "key": "Bad Key"}) is delivery_module.BAD
    devices = [{"id": "d1", "name": " Главное устройство "}, {"id": "d2", "name": "Задняя"}]
    assert delivery_module.map_places([{"key": "x", "name": "главное устройство"}, {"key": "d2", "name": "Другое имя"}], devices) == (
        {"x": "d1", "d2": "d2"}, "")
    assert "нет устройств" in delivery_module.map_places([{"key": "x", "name": "Нет такой"}], devices)[1]
    assert "несколько" in delivery_module.map_places([{"key": "x", "name": "a"}], [{"id": "1", "name": "A"}, {"id": "2", "name": "a "}])[1]
    assert "одно устройство" in delivery_module.map_places([{"key": "x", "name": "Задняя"}, {"key": "d2", "name": "?"}], devices)[1]
    pool = {"summary": {"journal_bytes": 1 * GIB, "journal_reserve_bytes": 3 * GIB},
            "volumes": [{"internal": True, "state": "online", "total_bytes": 100 * GIB, "used_bytes": 80 * GIB, "high": 90}]}
    assert delivery_module.headroom(pool) == 8 * GIB
    assert delivery_module.headroom({**pool, "volumes": [{**pool["volumes"][0], "state": "offline"}]}) is None
    assert delivery_module.headroom({**pool, "summary": {"journal_bytes": "x"}}) is None
    # Неизвестный резерв журнала — запас неизвестен, а не «резерва нет»
    assert delivery_module.headroom({**pool, "summary": {}}) is None and delivery_module.headroom({**pool, "summary": None}) is None
    asyncio.run(check_room())
    with tempfile.TemporaryDirectory(prefix="b6-units-", ignore_cleanup_errors=True) as tmp:
        # Сервер: пакет проверяется как у update-master, ход доставки — по контракту
        folder = Path(tmp)
        (folder / "ok.tar").write_bytes(package(OLD_TAG, 1000))
        assert releases_module.check_package(folder / "ok.tar")["tag"] == OLD_TAG
        for name, body, text in (("bad.tar", package(OLD_TAG, 1000, broken=True), "sha256"),
                                 ("nobase.tar", package(OLD_TAG, 1000, base=None), "base"),
                                 ("components.tar", package(OLD_TAG, 1000, components=["x"]), "components")):
            (folder / name).write_bytes(body)
            try:
                releases_module.check_package(folder / name)
                raise AssertionError(f"{name} accepted")
            except releases_module.CatalogError as error:
                assert text in str(error), (name, error)
        (folder / "p.varan").write_bytes(profile_file("rsm", "Базовый", "a"))
        checked = releases_module.check_profile(folder / "p.varan")
        assert {k: checked[k] for k in ("key", "name", "series", "file_version", "min_system")} == {
            "key": "rsm", "name": "Базовый", "series": "РСМ-2000", "file_version": 3, "min_system": ""}, checked
        (folder / "asset.varan").write_bytes(profile_file("rsm", "Базовый", "a", asset=os.urandom(5000)))
        assert releases_module.check_profile(folder / "asset.varan")["key"] == "rsm"
        # Испорченный ресурс, сущность не объект, ссылка на отсутствующий файл, распакованный объём сверх предела
        (folder / "corrupt.varan").write_bytes(profile_file("rsm", "Базовый", "a", asset=os.urandom(5000), corrupt=True))
        with zipfile.ZipFile(folder / "p.varan") as source:
            doc = json.loads(source.read("profile.json"))
        for name, change in (("entity.varan", {"entities": ["x"]}),
                             ("ref.varan", {"entities": [{"kind": "neural_config", "key": "n", "body": {"_assets": {"m": "c" * 64}}}]})):
            with zipfile.ZipFile(folder / name, "w") as target:
                target.writestr("profile.json", json.dumps({**doc, **change}))
        for name, text, limit in (("corrupt.varan", "corrupted", 8 << 30), ("entity.varan", "malformed entity", 8 << 30),
                                  ("ref.varan", "referenced files", 8 << 30), ("asset.varan", "upload limit", 1000)):
            try:
                releases_module.check_profile(folder / name, limit)
                raise AssertionError(f"{name} accepted")
            except releases_module.CatalogError as error:
                assert text in str(error), (name, error)
    assert releases_module.clean_delivery("release", {"state": "hacked"}) is None
    assert releases_module.clean_delivery("release", {"state": "downloading", "sha256": "a" * 64, "bytes": 5, "size": 9, "tag": "x y"})["tag"] == ""
    assert releases_module.clean_applied({"key": "rsm", "revision": 2, "version": 5}) == {"state": "applied", "key": "rsm", "revision": 2, "version": 5,
                                                                                          "modified": False}
    assert releases_module.clean_applied({"key": "rsm", "revision": "2"}) is None


async def check_room() -> None:
    # Запас: релиз и профиль делят один запас (отложенное за одной доставкой другой не достаётся); плата мастера — только
    # названная службой обновлений, иначе запас не проверяется
    pool = {"summary": {"journal_bytes": 0, "journal_reserve_bytes": 0},
            "volumes": [{"internal": True, "state": "online", "total_bytes": 100 * GIB, "used_bytes": 80 * GIB, "high": 90}]}
    answers = {"state": {"boards": [{"id": "m", "master": True}]}, "pool": pool}
    with tempfile.TemporaryDirectory(prefix="b6-room-", ignore_cleanup_errors=True) as tmp:
        link = type("L", (), {"data": Path(tmp), "session": None})()
        item = delivery_module.Delivery(link, Path(tmp))

        pools = []

        async def fake_get(url, admin=False, timeout=0):
            if url.endswith("/state"):
                return answers["state"]
            pools.append(url)
            if answers.get("race"):
                # Пока шёл замер пула, другая доставка освободила своё отложенное: замер повторяется
                answers["race"] = False
                item._release("profile", 0)
            return answers["pool"]
        item._get = fake_get
        real_usage = delivery_module.shutil.disk_usage
        delivery_module.shutil.disk_usage = lambda path: type("U", (), {"free": 500 * GIB})()
        try:
            assert await item._room("release", 6 * GIB) == "" and item._reserved["release"] == 6 * GIB
            assert "мало места" in await item._room("profile", 5 * GIB)
            assert await item._room("profile", 4 * GIB) == ""
            before, answers["race"] = len(pools), True
            assert await item._room("release", 6 * GIB) == "" and len(pools) == before + 2, pools
            answers["state"] = {"boards": [{"id": "m", "master": True}, {"id": "n", "master": True}]}
            assert "плату мастера" in await item._room("release", 1)
            answers["state"] = {"boards": []}
            assert "плату мастера" in await item._room("release", 1)
        finally:
            delivery_module.shutil.disk_usage = real_usage


async def scenario(root: Path, ports: dict, master: Master) -> None:
    data = Path(os.environ["MONITOR_DATA"])
    ca_pem = (data / "ca.pem").read_bytes()
    monitor = server_module.Monitor(config.load())
    server_task = asyncio.create_task(monitor.run())
    await b2.until(lambda: __import__("socket").socket().connect_ex(("127.0.0.1", ports["portal"])) == 0, what="portal port")
    portal_host = f"monitor.test:{ports['portal']}"
    portal = httpx.AsyncClient(base_url=f"https://127.0.0.1:{ports['portal']}", verify=str(data / "ca.pem"),
                               headers={"origin": f"https://{portal_host}", "host": portal_host}, timeout=60)
    login = await portal.post("/_monitor/api/login", json={"login": "admin", "password": b2.PASSWORD})
    assert login.status_code == 200, login.text
    portal.headers["cookie"] = login.headers["set-cookie"].split(";", 1)[0]
    catalog = Recording.instance

    async def upload(kind: str, body: bytes, **headers):
        return await portal.post(f"/_monitor/api/{kind}", content=body,
                                 headers={"content-type": "application/octet-stream", "x-file-name": "file", **headers})

    async def raw_upload(extra: str) -> bytes:
        # Только заголовки загрузки, тело не отправляется: отказ должен прийти сразу, без ожидания тела
        context = ssl.create_default_context(cafile=str(data / "ca.pem"))
        reader, writer = await asyncio.open_connection("127.0.0.1", ports["portal"], ssl=context, server_hostname="monitor.test")
        writer.write((f"POST /_monitor/api/releases HTTP/1.1\r\nHost: {portal_host}\r\nOrigin: https://{portal_host}\r\n"
                      f"Content-Type: application/octet-stream\r\n{extra}\r\n").encode())
        await writer.drain()
        try:
            return await asyncio.wait_for(reader.read(200), 3)
        finally:
            writer.close()

    # Загрузка: без входа и без Content-Length — отказ до чтения тела; пакет с испорченной частью — 400; годный
    # (много больше 64 КБ) — потоком; повтор — 409; одинаковый файл двумя загрузками сразу — одна публикация, файл цел
    release_tag = "2026-11-30-0900-b6b6b6b"
    release = package(release_tag)
    assert (await raw_upload("Content-Length: 10000000\r\n")).startswith(b"HTTP/1.1 401"), "upload without a session waited for the body"
    cookie = portal.headers["cookie"]
    assert (await raw_upload(f"Cookie: {cookie}\r\nTransfer-Encoding: chunked\r\n")).startswith(b"HTTP/1.1 411")
    broken = await upload("releases", package("2026-11-30-0800-broken0", 200_000, broken=True))
    assert broken.status_code == 400 and "sha256" in broken.text, broken.text
    json_only = await portal.post("/_monitor/api/releases", content=release[:1000], headers={"content-type": "text/plain"})
    assert json_only.status_code == 403, json_only.status_code
    answer = await upload("releases", release)
    assert answer.status_code == 200 and answer.json()["item"]["tag"] == release_tag, answer.text
    assert (await upload("releases", release)).status_code == 409
    twin = profile_file("dup", "Дубль", "x", asset=os.urandom(300_000))
    results = await asyncio.gather(upload("profiles", twin), upload("profiles", twin))
    assert sorted(r.status_code for r in results) == [200, 409], [r.text for r in results]
    published = next(r.json()["item"] for r in results if r.status_code == 200)
    assert (data / "profiles" / f"{published['sha256']}.varan").read_bytes() == twin, "published profile file is missing or damaged"
    assert (await portal.delete(f"/_monitor/api/profiles/{published['id']}")).status_code == 200
    listed = (await portal.get("/_monitor/api/releases")).json()
    assert [r["tag"] for r in listed["releases"]] == [release_tag] and listed["releases"][0]["current"] and not listed["profiles"], listed
    assert not list((data / "releases").glob(".in-*")) and not list((data / "profiles").glob(".in-*")), "upload left a temporary file"

    # Машина: карточка принята, установка на машине запрещена; места до порога очистки мало
    agent_dir = b2.agent_dir(root, "agent", ports["agents"], ca_pem)
    # Секрет FastAPI мастера: агент выпускает им токен администратора для профилей
    (agent_dir / "auth-secret").write_bytes(os.urandom(32))
    settings_file = agent_dir / "remote.json"

    def set_allowed(value: bool) -> None:
        settings_file.write_text(json.dumps({**json.loads(settings_file.read_text(encoding="utf-8")), "install_allowed": value}), encoding="utf-8")
    set_allowed(False)
    agent: dict = {}

    def start_agent() -> None:
        # Процесс агента: связь, доставка (том загрузок общий для перезапусков), потоки сервера
        link, task = b2.start_agent(agent_dir)
        delivery = delivery_module.Delivery(link, root / "downloads")
        link.on_ctl = delivery.on_ctl

        async def on_stream(session, stream):
            if stream.meta.get("kind") == "file":
                await delivery.on_file(session, stream)
            else:
                await entrance.serve(session, stream)
        link.on_stream = on_stream
        agent.update(link=link, task=task, delivery=delivery, run=asyncio.create_task(delivery.run()))

    async def stop_agent() -> None:
        agent["run"].cancel()
        await b2.stop_agent(agent["task"])
        await asyncio.gather(agent["run"], return_exceptions=True)
    start_agent()

    async def waiting():
        return (await portal.get("/_monitor/api/requests")).json()["requests"]
    request = (await b2.until(waiting, timeout=STEP_S, what="request"))[0]
    accepted = await portal.post(f"/_monitor/api/requests/{request['id']}/accept",
                                 json={"key_fp": request["key_fp"], "org": "", "note": "", "host_name": "m1"})
    machine_id = accepted.json()["machine"]["id"]

    async def machine():
        return (await portal.get(f"/_monitor/api/machines/{machine_id}")).json()["machine"]

    async def release_state(state: str, what: str = "release", text: str = ""):
        found = (await machine())["delivery"][what]
        return found if found and found["state"] == state and text in found["error"] else None

    async def install(what: str, **expected):
        return await portal.post(f"/_monitor/api/machines/{machine_id}/install", json={"what": what, **expected})

    fetches = []
    real_fetch = catalog.fetch

    def recording_fetch(conn, message):
        fetches.append((message.get("what"), message.get("offset")))
        real_fetch(conn, message)
    catalog.fetch = recording_fetch
    short = await b2.until(lambda: release_state("waiting"), timeout=STEP_S, what="waiting for space")
    assert "мало места до порога очистки" in short["error"] and short["tag"] == release_tag, short
    assert not fetches, "download started without headroom"

    # Запас есть: скачивание. Первый раз туннель обрывается после 2 МБ, второй раз после ещё 1 МБ перезапускается сам агент;
    # каждый раз — докачка со смещения
    real_send = releases_module.Catalog._send
    sends, hung = [], asyncio.Event()
    part = root / "downloads" / f"release-{sha(release)}.tar.part"

    async def breaking_send(conn, what, stream, path, offset):
        sends.append(offset)
        if len(sends) > 2:
            return await real_send(conn, what, stream, path, offset)
        with path.open("rb") as source:
            source.seek(offset)
            stream.write(source.read((2 << 20) if len(sends) == 1 else (1 << 20)))
        await stream.drain()
        await conn.mux.flush(5)
        if len(sends) == 1:
            conn.mux.fail("test: tunnel break")
            return
        hung.set()
        await asyncio.sleep(3600)
    releases_module.Catalog._send = staticmethod(breaking_send)
    master.used = 10 * GIB
    agent["delivery"]._wake["release"].set()
    try:
        await asyncio.wait_for(hung.wait(), STEP_S * 2)
        await b2.until(lambda: part.exists() and part.stat().st_size >= sends[1] + (1 << 20), timeout=STEP_S, what="second piece on disk")
        await stop_agent()
        start_agent()
        await b2.until(lambda: release_state("delivered"), timeout=STEP_S * 3, what="release delivered")
    finally:
        releases_module.Catalog._send = staticmethod(real_send)
    offsets = [offset for what, offset in fetches if what == "release"]
    assert len(offsets) >= 3 and offsets[0] == 0 and offsets[1] >= 2 << 20 and offsets[2] >= offsets[1] + (1 << 20), offsets
    assert len(master.puts) == 1 and sha(master.puts[0]) == sha(release), "update-master got a different file"
    # Передача — только на пустое место (агент видел, что файла нет); скачанное убрано
    assert master.conditions == ["none"], master.conditions
    assert not list((root / "downloads").glob("release-*")), "downloaded release was not removed after delivery"

    # «Запрещена»: сервер отказывает, агент не запускает установку и по прямой команде; подтверждение другого файла — 409
    refused = await install("release", sha256=sha(release))
    assert refused.status_code == 409 and "not allowed" in refused.text, refused.text
    conn = next(iter(catalog.fleet.live.values()))
    conn.send({"t": "install", "what": "release", "tag": release_tag, "sha256": sha(release)})
    delivery = agent["delivery"]
    await b2.until(lambda: delivery.errors, timeout=STEP_S, what="refusal on the agent")
    assert "запрещена" in next(iter(delivery.errors.values())) and not master.starts
    await b2.until(lambda: release_state("delivered", text="запрещена"), timeout=STEP_S, what="refusal on the card")

    # «Разрешена»: подтверждение другого релиза — 409; разрешение снято между проверками агента — /start не уходит;
    # отказ update-master — ошибкой на карточке; затем установка идёт и заканчивается
    set_allowed(True)

    async def allowed():
        return (await machine())["snapshot"]["install_allowed"]
    await b2.until(allowed, timeout=STEP_S, what="snapshot with install allowed")
    stale = await install("release", sha256="0" * 64)
    assert stale.status_code == 409 and "changed" in stale.text, stale.text
    delivery.errors.clear()
    flips = iter([True, False])
    delivery.install_allowed = lambda: next(flips, False)
    assert (await install("release", sha256=sha(release))).status_code == 200
    await b2.until(lambda: delivery.errors, timeout=STEP_S, what="permission revoked during the checks")
    assert "запрещена" in next(iter(delivery.errors.values())) and not master.starts, (delivery.errors, master.starts)
    del delivery.install_allowed
    master.start_refusal = "Pre-start checks failed"
    assert (await install("release", sha256=sha(release))).status_code == 200
    await b2.until(lambda: release_state("delivered", text="Идёт смена профиля"), timeout=STEP_S, what="start refusal on the card")
    master.start_refusal = None
    assert (await install("release", sha256=sha(release))).status_code == 200
    await b2.until(lambda: release_state("installed"), timeout=STEP_S, what="release installed")
    assert master.starts[-1] == {"sha256": sha(release)}, master.starts
    listed = (await portal.get("/_monitor/api/releases")).json()
    assert listed["releases"][0]["delivered"] == 1 and listed["releases"][0]["installed"] == 0, listed
    audit = (await portal.get(f"/_monitor/api/audit?machine={machine_id}")).json()["items"]
    # Запросы, ушедшие машине: снятое разрешение, отказ update-master, установка (отказы сервера 409 в журнал не пишутся)
    assert [a["action"] for a in audit].count("release_install") == 3, [a["action"] for a in audit]

    # Профиль: ревизия действующего профиля машины доставляется сама — новой версией, места по именам устройств
    # (режим «Доставлять», C4: по умолчанию профили не доставляются)
    assert (await portal.put(f"/_monitor/api/machines/{machine_id}/profile-mode", json={"mode": "deliver"})).status_code == 200
    first = await upload("profiles", profile_file("rsm", "РСМ-2000 базовый", "r1"))
    assert first.status_code == 200 and first.json()["item"]["revision"] == 1, first.text
    delivered = await b2.until(lambda: release_state("delivered", "profile"), timeout=STEP_S, what="profile r1 delivered")
    assert delivered["revision"] == 1 and delivered["version"] == 2 and master.loads[-1] == {"key": "rsm", "places": {"src-board": "board-1"}}, (
        delivered, master.loads)
    second = await upload("profiles", profile_file("rsm", "РСМ-2000 базовый", "r2"))
    assert second.json()["item"]["revision"] == 2

    async def revision_two():
        item = await release_state("delivered", "profile")
        return item if item and item["revision"] == 2 else None
    found = await b2.until(revision_two, timeout=STEP_S, what="profile r2 delivered by itself")
    assert found["version"] == 3 and len(master.loads) == 2 and not master.selects, (found, master.loads, master.selects)

    # Другой профиль назначается на карточке, доставляется и применяется по кнопке штатным переходом: пока смена профиля
    # идёт — «применяется» (с ошибкой участника, если она есть), «применён» — только после её завершения
    other_file = profile_file("kzt", "КЖТ-4РС", "o1")
    other = (await upload("profiles", other_file)).json()["item"]
    assigned = await portal.put(f"/_monitor/api/machines/{machine_id}/profile", json={"key": "kzt"})
    assert assigned.status_code == 200 and assigned.json()["machine"]["profile_key"] == "kzt", assigned.text

    async def other_delivered():
        item = await release_state("delivered", "profile")
        return item if item and item["key"] == "kzt" else None
    await b2.until(other_delivered, timeout=STEP_S, what="assigned profile delivered")
    assert (await install("profile", sha256=other["sha256"], key="kzt", revision=99)).status_code == 409
    assert (await install("profile", sha256=other["sha256"], key="kzt", revision=1)).status_code == 200
    await b2.until(lambda: master.transition and master.transition["id"], timeout=STEP_S, what="profile transition started")
    await b2.until(lambda: release_state("applying", "profile"), timeout=STEP_S, what="applying while the transition runs")
    with master.lock:
        master.transition = {**master.transition, "phase": "loading", "participants": [{"id": "board-1", "error": "board-1 loading: refused"}]}
    await b2.until(lambda: release_state("applying", "profile", "board-1 loading: refused"), timeout=STEP_S, what="participant error on the card")
    assert not (await machine())["delivery"]["applied"], "applied before the transition completed"
    with master.lock:
        master.transition = {**master.transition, "phase": "complete", "participants": []}
    applied = await b2.until(lambda: release_state("applied", "profile"), timeout=STEP_S, what="assigned profile applied")
    assert applied["key"] == "kzt" and master.active == "kzt" and master.actives == ["kzt"], (applied, master.actives)
    assert master.selects[-1][1]["unsaved_label"] == "до установки с сервера" and master.selects[-1][1]["base_version_id"] is None, master.selects

    async def counted():
        found = next(p for p in (await portal.get("/_monitor/api/releases")).json()["profiles"] if p["key"] == "kzt")
        return found if found["applied"] == 1 else None
    kzt = await b2.until(counted, timeout=STEP_S, what="applied counter")
    assert kzt["assigned"] == 1, kzt
    # Следующая ревизия того же профиля доставлена, но не применена: действует по-прежнему r1. Удалили r2 — r1 не скачивается
    # и не загружается заново: её версия на машине уже есть
    next_file = profile_file("kzt", "КЖТ-4РС", "o2")
    following = (await upload("profiles", next_file)).json()["item"]

    async def kzt_two():
        item = await release_state("delivered", "profile")
        return item if item and item["key"] == "kzt" and item["revision"] == 2 else None
    await b2.until(kzt_two, timeout=STEP_S, what="kzt r2 delivered")
    assert (await machine())["delivery"]["applied"]["revision"] == 1, (await machine())["delivery"]
    loads, profile_fetches = len(master.loads), sum(1 for what, _ in fetches if what == "profile")
    assert (await portal.delete(f"/_monitor/api/profiles/{following['id']}")).status_code == 200

    async def kzt_one_applied():
        item = await release_state("applied", "profile")
        return item if item and item["key"] == "kzt" and item["revision"] == 1 else None
    await b2.until(kzt_one_applied, timeout=STEP_S, what="kzt r1 applied again without a download")
    assert len(master.loads) == loads and sum(1 for what, _ in fetches if what == "profile") == profile_fetches, (master.loads, fetches)
    # Назначение снято: доставляется ревизия действующего по сведениям машины профиля, а применённый kzt остаётся в счёте
    assert (await portal.put(f"/_monitor/api/machines/{machine_id}/profile", json={"key": None})).status_code == 200
    await b2.until(revision_two, timeout=STEP_S, what="active profile offered again")
    assert (await counted()), "applied counter lost the machine when another profile is delivered"
    # Повтор того же файла — 409; удалённая последняя ревизия профиля снимает назначение
    assert (await upload("profiles", other_file)).status_code == 409
    assert (await portal.put(f"/_monitor/api/machines/{machine_id}/profile", json={"key": "kzt"})).status_code == 200
    assert (await portal.delete(f"/_monitor/api/profiles/{other['id']}")).status_code == 200
    assert (await machine())["profile_key"] is None

    # Откат с сервера: машина знает предыдущую версию; подтверждение другой версии — 409; команда доходит до штатного
    # отката службы обновлений с пометкой сервера, версия машины становится прежней. Снимок — с состоянием подставной службы
    answers = b2.board_answers
    b2.board_answers = lambda *args, **kwargs: {**answers(*args, **kwargs), "update": master.state()}

    async def with_prev():
        found = await machine()
        return found if found["snapshot"]["prev_version"] == OLD_TAG else None
    found = await b2.until(with_prev, timeout=STEP_S, what="previous version in the snapshot")
    assert found["version"]["prev"] == OLD_TAG, found["version"]
    stale = await portal.post(f"/_monitor/api/machines/{machine_id}/revert", json={"version": OLD_TAG})
    assert stale.status_code == 409 and "confirm again" in stale.text, stale.text
    assert (await portal.post(f"/_monitor/api/machines/{machine_id}/revert", json={"version": release_tag})).status_code == 200
    await b2.until(lambda: master.reverts, timeout=STEP_S, what="revert reached the update service")
    assert master.reverts == ["1"], master.reverts

    async def reverted():
        found = await machine()
        return found if found["snapshot"]["version"] == OLD_TAG else None
    await b2.until(reverted, timeout=STEP_S, what="machine back on the previous version")

    # Обновление прямо на машину из карточки: мимо каталога (текущий релиз прежний), агент скачивает его, сервер сразу
    # запускает установку без автообновления; после установки залитое снимается само
    direct_tag = "2026-12-01-0900-d1d1d1d"
    direct = package(direct_tag)
    answer = await portal.post(f"/_monitor/api/machines/{machine_id}/direct/release", content=direct,
                               headers={"content-type": "application/octet-stream", "x-file-name": "direct.tar"})
    assert answer.status_code == 200 and answer.json()["item"]["tag"] == direct_tag, answer.text
    view = (await portal.get(f"/_monitor/api/machines/{machine_id}/direct")).json()
    assert view["release"]["tag"] == direct_tag and (await machine())["release"]["direct"], view
    assert [r["tag"] for r in (await portal.get("/_monitor/api/releases")).json()["releases"]] == [release_tag], "direct file went to the catalog"

    async def direct_installed():
        found = await machine()
        return found if found["snapshot"]["version"] == direct_tag else None
    await b2.until(direct_installed, timeout=STEP_S, what="direct release installed without a button")
    assert master.starts[-1] == {"sha256": sha(direct)}, master.starts

    async def direct_cleared():
        return (await portal.get(f"/_monitor/api/machines/{machine_id}/direct")).json()["release"] is None
    await b2.until(direct_cleared, timeout=STEP_S, what="direct release cleared after the install")
    assert not (data / "releases" / f"{sha(direct)}.tar").exists(), "direct release file left on the server"

    await portal.aclose()
    await stop_agent()
    server_task.cancel()
    await asyncio.gather(server_task, return_exceptions=True)




class Recording(releases_module.Catalog):
    instance = None

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        Recording.instance = self


def main() -> None:
    session_module.HEARTBEAT_S = 0.5
    session_module.REPORT_S = 0.3
    agents_module.EXPIRE_CHECK_S = 0.5
    delivery_module.CHECK_S = 0.5
    delivery_module.RETRY_S = 0.7
    delivery_module.REPORT_EVERY_S = 0.2
    delivery_module.SPACE_CHECK_S = 0.2
    report.Sources = b2.FakeSources
    session_module.report.Sources = b2.FakeSources
    server_module.Catalog = Recording
    check_units()
    master = Master()
    port = b2.free_port()
    httpd = serve_master(master, port)
    report.UPDATER = report.FASTAPI = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory(prefix="b6-check-", ignore_cleanup_errors=True) as folder:
        root = Path(folder)
        ports = {name: b2.free_port() for name in ("agents", "portal", "internal")}
        static = root / "static"
        static.mkdir()
        (static / "index.html").write_text("portal", encoding="utf-8")
        env = {"MONITOR_DATA": str(root / "data"), "MONITOR_STATIC": str(static), "MONITOR_BIND": "127.0.0.1",
               "MONITOR_AGENTS_PORT": str(ports["agents"]), "MONITOR_PORTAL_PORT": str(ports["portal"]),
               "MONITOR_INTERNAL_PORT": str(ports["internal"]), "MONITOR_LOG": "WARNING",
               "MONITOR_TURN_TEMPLATE": str(BACKEND.parent / "coturn" / "turnserver.conf")}
        os.environ.update(env)
        done = subprocess.run([sys.executable, "-m", "monitor", "init", "--domain", "monitor.test", "--ip", "127.0.0.1",
                               "--admin", "admin", "--password-stdin"], cwd=BACKEND, env={**os.environ, "PYTHONPATH": str(BACKEND)},
                              input=b2.PASSWORD + "\n", capture_output=True, text=True, timeout=60)
        assert done.returncode == 0, done.stderr
        started = time.monotonic()
        asyncio.run(asyncio.wait_for(scenario(root, ports, master), SCENARIO_S))
    httpd.shutdown()
    print(f"b6-check: OK ({time.monotonic() - started:.0f} s)")


if __name__ == "__main__":
    main()
