import copy
from contextlib import ExitStack
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import zipfile
from unittest.mock import patch

import httpx

os.environ["DEBUG"] = "false"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("AUTH_SECRET_FILE", str(Path(tempfile.gettempdir()) / "rjd-check-auth-secret"))

from fastapi import FastAPI
from fastapi.testclient import TestClient
from app.routers import devices as devices_router, machine_config
from app.services import config_pull, device_use
from app.services.config_store import SCHEMA, ConfigStore, canon
from app.services.config_sync import build_packages, build_service_packages


class Sync:
    pushes = 0
    client = None

    async def push_checked(self):
        self.pushes += 1
        return None


class Lifecycle:
    # Переход профиля: правка применяется в транзакции, профиль становится загруженным
    def __init__(self, store):
        self.store = store
        self.switches = []

    def status(self):
        return self.store.profile_transition()

    async def switch(self, profile_id, integration_id=None, edit=None, expected_transition_id=None):
        self.switches.append(profile_id)
        with self.store.transaction():
            if edit:
                edit()
            self.store.set_active(profile_id)
        return {"phase": "complete"}


camera = {"place": "main", "camera": {"id": "camera_1", "display_name": "Камера, вперёд", "ip_adress": "192.168.20.11", "port": "554", "user": "operator", "password": "fixture-only", "production": 2},
          "streams": {"stream_1": {"channel": 1, "substream": 1, "purposes": ["view", "neural"], "latency": 0, "use_udp": False, "reconnect": 10, "record_path": "/storage/internal", "segment": 600}}}
neural = {"name": "Объекты пути", "model_file": "fixture.rknn", "classes": {"0": {"name": "Предмет", "superclass": "obstacle"}}, "superclasses": {"obstacle": {"name": "Препятствие", "color": "#9f93f5"}},
          "thresholds": {"confidence": .45, "nms": .5}, "tracker": {"type": "iou", "min_hits": 3}, "zones": [{"id": 1, "name": "На пути", "color": "#68a5ff", "threshold": .2}]}
projection = {"place": "main", "name": "Схема", "width": 1200, "height": 600, "machine": {"rect": [400, 220, 400, 160]}, "preset": "field",
              "cameras": {"front": {"name": "Впереди", "region": [100, 40, 600, 340], "camera_id": "camera_1"}},
              "top": {"resolution": {"width": 1280, "height": 640}}, "surround": {"resolution": {"width": 1920, "height": 1080}}}
base = {
    ("place", "main"): {"name": "Основной модуль", "modules": ["neural", "birdview"]},
    ("camera", "camera_1"): camera,
    ("neural_config", "path-a"): neural,
    ("video_stream", "stream-a"): {"id": "stream-a", "name": "Путь", "place": "main", "width": 640, "height": 640, "rows": 1, "cols": 1, "tiles": [{"camera": "camera_1", "row": 0, "col": 0, "row_span": 1, "col_span": 1}]},
    ("neural_slot", "stream-a|path-a"): {"place": "main", "stream_id": "stream-a", "config_id": "path-a", "fps": 15, "depth": 2},
    ("projection", "scheme"): projection,
    ("preset", "field"): {"place": "main", "name": "Поле", "cameras": {}},
    ("surround_output", "main"): {"active": "scheme", "configs": {"scheme": {"cameras": {"front": "camera_1"}, "fps": 20, "dual_output": False, "stream_id": "birdview_linker", "stream_name": "Круговой обзор"}}},
    ("machine", "settings"): {"active_integration": "", "tz_offset_min": 300},
}


# База прежней модели: версия, паспорт с привязкой, карточкой, поясом, местом только этой машины и правкой камеры
def admin_headers() -> dict:
    from app.services.auth import create_access_token
    return {"Authorization": "Bearer " + create_access_token({"sub": "admin", "role": "admin"})}


def legacy_database(path: Path) -> None:
    db = sqlite3.connect(path)
    db.executescript(SCHEMA.replace("CREATE TABLE IF NOT EXISTS changes", "CREATE TABLE IF NOT EXISTS passport"))
    db.execute("INSERT INTO profiles VALUES ('profile-a', 'Профиль А', 1, 1)")
    db.execute("INSERT INTO profiles VALUES ('profile-b', 'Профиль Б', 2, 1)")
    for version, profile in ((1, "profile-a"), (2, "profile-b")):
        db.execute("INSERT INTO versions VALUES (?, ?, 1, 'old', '', 1)", (version, profile))
        db.executemany("INSERT INTO entities VALUES (?,?,?,?)", [(version, kind, key, canon(body)) for (kind, key), body in base.items()])
    moved = copy.deepcopy(camera)
    moved["camera"]["ip_adress"] = "192.168.20.12"
    rows = [
        ("profile-a", "binding", "main", "add", {"device_id": "board-a"}),
        ("profile-a", "binding", "rear", "add", {"device_id": "board-r"}),
        ("profile-a", "place", "rear", "add", {"name": "Задний пост", "modules": ["neural"]}),
        ("profile-a", "machine", "identity", "add", {"series": "АС-01", "serial": "017", "imei": "863451049117205"}),
        ("profile-a", "machine", "settings", "replace", {"active_integration": "", "tz_offset_min": 420}),
        ("profile-a", "camera", "camera_1", "replace", moved),
        ("profile-b", "binding", "main", "add", {"device_id": "board-a"}),
        ("profile-b", "machine", "settings", "replace", {"active_integration": "", "tz_offset_min": 120}),
    ]
    db.executemany("INSERT INTO passport VALUES (?,?,?,?,?,NULL,1)", [(p, k, key, op, canon(body)) for p, k, key, op, body in rows])
    db.execute("INSERT INTO machine VALUES ('active_profile', 'profile-a')")
    db.commit()
    db.close()


with tempfile.TemporaryDirectory(prefix="profile-model-check-") as folder, ExitStack() as cleanup:
    devices = [{"id": "board-a", "name": "Стенд UI", "ip": "192.168.20.3", "modules": ["neural", "birdview"]},
               {"id": "board-r", "name": "Задний пост", "ip": "192.168.20.4", "modules": ["neural"]}]
    legacy_database(Path(folder) / "config.db")
    store = ConfigStore(str(Path(folder) / "config.db"), str(Path(folder) / "assets"), lambda: devices)
    cleanup.callback(store.close)

    # Миграция: паспорта нет, места — устройства, карточка и пояс активного профиля — у машины
    tables = {row["name"] for row in store._db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "passport" not in tables and "changes" in tables
    assert store.machine_card() == {"series": "АС-01", "serial": "017", "imei": "863451049117205", "tz_offset_min": 420}
    a = store.effective("profile-a")
    assert set(a["entities"]["place"]) == {"board-a", "board-r"} and a["broken"] == [], a["broken"]
    assert a["entities"]["place"]["board-r"]["body"]["modules"] == ["neural"] and a["entities"]["camera"]["camera_1"]["body"]["place"] == "board-a"
    assert a["entities"]["camera"]["camera_1"]["body"]["camera"]["ip_adress"] == "192.168.20.12"
    assert a["entities"]["machine"]["settings"]["body"] == {"active_integration": ""} and "binding" not in a["entities"]
    assert store.changes("profile-a") == {} and store.changes("profile-b") == {}
    versions = {p["id"]: p["versions"] for p in store.profiles()}
    assert [(v["number"], v["label"]) for v in versions["profile-a"]] == [(1, ""), (2, "перенос паспорта")]
    # У Б в паспорте были только привязка и пояс: свёртывать нечего, версия та же
    assert [v["number"] for v in versions["profile-b"]] == [1]
    first = store.version_entities(versions["profile-a"][0]["id"])
    assert ("place", "main") not in first and first[("place", "board-a")] == {"off": []} and first[("camera", "camera_1")]["place"] == "board-a"
    assert first[("surround_output", "board-a")] and ("surround_output", "main") not in first
    assert build_service_packages(store)["gateway"]["time"]["tz_offset_min"] == 420
    assert set(build_packages(store)) == {"board-a", "board-r"}
    # Раскладка камер: мастеру уходят только склейки; без раскладки пакет мастера прежний
    plain = build_service_packages(store)["detection"]
    assert "layout" not in plain
    link = {"a": "camera_1", "b": "camera_2", "kind": "gap", "on": True, "time_s": 3, "za": [0.86, 0, 1, 1], "zb": [0, 0, 0.14, 1]}
    store.put("profile-a", "camera_layout", "main", {"ring": False, "screens": {"camera_1": {"x": 0, "y": 0, "w": 260, "h": 195}}, "links": [link]})
    assert build_service_packages(store)["detection"]["layout"] == {"links": [link]}
    store.remove("profile-a", "camera_layout", "main")
    assert build_service_packages(store)["detection"] == plain and store.changes("profile-a") == {}
    # Повторное открытие базы ничего не мигрирует заново
    ConfigStore(str(Path(folder) / "config.db"), str(Path(folder) / "assets"), lambda: devices).close()
    assert len(store.profiles()[0]["versions"]) == 2

    sync = Sync()
    lifecycle = Lifecycle(store)
    # Платы по адресам: каждая отдаёт применённый у себя пакет
    boards: dict[str, dict] = {}

    def applied() -> None:
        for device in devices:
            boards[device["ip"]] = copy.deepcopy(build_packages(store)[device["id"]]["package"]["parts"])

    def board_handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/config"
        return httpx.Response(200, json={"data": {"revision": "fixture", "parts": boards[request.url.host]}})

    async def defaults(core):
        return {"modules": {"can": {"enabled": False, "bitrate": 250000}}} if core == "rsm-2000" else {"modules": {"modbus": {"enabled": False}}}

    async def master(method, path, body=None):
        return {"defaults": {}} if method == "GET" else body

    registry_get = lambda device_id: next((device for device in devices if device["id"] == device_id), None)
    app = FastAPI()
    app.include_router(machine_config.router, prefix="/api")
    app.include_router(devices_router.router, prefix="/api")
    sync.client = httpx.AsyncClient(transport=httpx.MockTransport(board_handler))
    with patch.object(machine_config, "get_store", lambda: store), patch.object(machine_config, "sync", sync), \
         patch.object(machine_config, "lifecycle", lifecycle), patch.object(machine_config, "_master", master), \
         patch.object(machine_config, "_integration_defaults", defaults), patch.object(machine_config.registry, "get", registry_get), \
         patch.object(config_pull.registry, "get", registry_get), patch.object(machine_config.registry, "snapshot", lambda foreign=False: list(devices)), \
         TestClient(app, headers=admin_headers()) as client:
        def workspace(profile="profile-a"):
            response = client.get(f"/api/config/profiles/{profile}/workspace")
            assert response.status_code == 200, response.text
            return response.json()

        def guard(profile="profile-a"):
            snapshot = workspace(profile)
            return {"context": snapshot["context"], "revision": snapshot["revision"]}

        current = workspace()
        assert current["machine_card"]["serial"] == "017" and current["version"]["number"] == 2

        # Карточка машины одна на машину: IMEI — 15 цифр, смена пояса уходит на шлюз
        assert client.put("/api/config/machine-card", json={"series": "АС-01", "serial": "017", "imei": "123", "tz_offset_min": 420}).status_code == 422
        assert client.put("/api/config/machine-card", json={"series": "АС-01", "tz_offset_min": 900}).status_code == 422
        response = client.put("/api/config/machine-card", json={"series": " РСМ-2000 ", "serial": "18", "imei": "", "tz_offset_min": 480})
        card = {key: value for key, value in response.json()["card"].items() if key != "remote"}
        assert response.status_code == 200 and card == {"series": "РСМ-2000", "serial": "18", "imei": "", "tz_offset_min": 480} and sync.pushes == 1
        assert client.put("/api/config/machine-card", json={"series": "РСМ-2000", "serial": "18", "imei": "", "tz_offset_min": 480}).status_code == 200 and sync.pushes == 1
        assert workspace("profile-b")["machine_card"]["tz_offset_min"] == 480

        # Сравнение с платой: совпадает, затем плата уходит вперёд; проекции на плате нет
        applied()
        diff = client.get("/api/config/profiles/profile-a/board-diff").json()
        assert diff["items"] == [] and [device["state"] for device in diff["devices"]] == ["ok", "ok"]
        parts = boards["192.168.20.3"]
        parts["cameras"][0]["camera"]["port"] = "8554"
        parts["neural"]["configurations"]["path-a"]["thresholds"]["confidence"] = .6
        del parts["surround"]["projections"]["scheme"]
        diff = client.get("/api/config/profiles/profile-a/board-diff").json()
        items = {(item["kind"], item["key"]): item for item in diff["items"]}
        assert set(items) == {("camera", "camera_1"), ("neural_config", "path-a")}, items.keys()
        assert items[("camera", "camera_1")]["changes"] == [{"path": "camera.port", "was": "554", "now": "8554"}] and items[("camera", "camera_1")]["body"]["place"] == "board-a"
        assert ("projection", "scheme", "absent_on_board") in {(item["kind"], item["key"], item["reason"]) for item in diff["skipped"]}
        assert client.get("/api/config/profiles/profile-b/board-diff").status_code == 409

        # «Сохранить версию»: без изменений нечего сохранять; с изменением — новая выбранная версия с подписью
        assert client.post("/api/config/profiles/profile-a/versions", json=guard()).status_code == 409
        slot = workspace()["entities"]["neural_slot"]["stream-a|path-a"]["body"]
        response = client.put("/api/config/profiles/profile-a/changes", json={**guard(), "changes": [{"kind": "neural_slot", "key": "stream-a|path-a", "body": {**slot, "fps": 10}}]})
        assert response.status_code == 200, response.text
        assert client.post("/api/config/profiles/profile-a/versions", json={"context": "stale", "revision": "stale", "label": "x"}).status_code == 409
        saved = client.post("/api/config/profiles/profile-a/versions", json={**guard(), "label": "  Порог тех. зрения  "}).json()
        assert saved["version"]["number"] == 3 and saved["snapshot"]["version"]["label"] == "Порог тех. зрения" and store.changes("profile-a") == {}

        # «Обновить профиль с устройств»: плата пишется в профиль и сразу сохраняется версией «с устройств»
        # На плате ещё прежний слот: 15 кадров/с из v2 возвращаются в профиль вместе с портом и порогом
        pulled = client.post("/api/config/profiles/profile-a/pull", json=guard()).json()
        assert pulled["version"]["number"] == 4 and pulled["pulled"] == 3 and store.changes("profile-a") == {}, pulled
        assert pulled["snapshot"]["entities"]["neural_slot"]["stream-a|path-a"]["body"]["fps"] == 15
        assert pulled["snapshot"]["version"]["label"] == "с устройств" and pulled["snapshot"]["entities"]["camera"]["camera_1"]["body"]["camera"]["port"] == "8554"
        assert ("projection", "scheme") in store.working("profile-a")
        applied()
        assert client.post("/api/config/profiles/profile-a/pull", json=guard()).status_code == 409

        # Откат: с несохранёнными изменениями — 409 без решения; «Отбросить» и «Сохранить версией»
        ids = {v["number"]: v["id"] for v in store.profiles()[0]["versions"]}
        client.put("/api/config/profiles/profile-a/changes", json={**guard(), "changes": [{"kind": "neural_slot", "key": "stream-a|path-a", "body": {**slot, "fps": 5}}]})
        assert client.post("/api/config/profiles/profile-a/select", json={"version_id": ids[1]}).status_code == 409
        switches = len(lifecycle.switches)
        assert client.post("/api/config/profiles/profile-a/select", json={"version_id": ids[1], "unsaved": "discard"}).json()["ok"] is True
        assert len(lifecycle.switches) == switches + 1 and store.changes("profile-a") == {} and store.profile("profile-a")["version_id"] == ids[1]
        assert len(store.profiles()[0]["versions"]) == 4
        client.put("/api/config/profiles/profile-a/changes", json={**guard(), "changes": [{"kind": "neural_slot", "key": "stream-a|path-a", "body": {**slot, "fps": 6}}]})
        client.post("/api/config/profiles/profile-a/select", json={"version_id": ids[3], "unsaved": "save", "label": "перед откатом"})
        listed = store.profiles()[0]["versions"]
        assert [(v["number"], v["label"]) for v in listed][-1] == (5, "перед откатом") and store.profile("profile-a")["version_id"] == ids[3]
        assert store.version_entities(listed[-1]["id"])[("neural_slot", "stream-a|path-a")]["fps"] == 6
        # Та же версия без изменений — без перехода
        switches = len(lifecycle.switches)
        assert client.post("/api/config/profiles/profile-a/select", json={"version_id": ids[3]}).json() == {"ok": True} and len(lifecycle.switches) == switches
        # Не загруженный профиль откатывается без перехода
        assert client.post("/api/config/profiles/profile-b/select", json={"version_id": store.profile("profile-b")["version_id"]}).json() == {"ok": True}

        # Экспорт: без версии — рабочее состояние; с изменениями имя файла с «+»
        response = client.get("/api/config/profiles/profile-a/export")
        assert response.headers["content-disposition"].endswith('profile-a-v3.varan"')
        client.put("/api/config/profiles/profile-a/changes", json={**guard(), "changes": [{"kind": "neural_slot", "key": "stream-a|path-a", "body": {**slot, "fps": 7}}]})
        response = client.get("/api/config/profiles/profile-a/export")
        assert response.status_code == 200 and response.headers["content-disposition"].endswith("filename*=utf-8''profile-a-v3%2B.varan"), response.headers["content-disposition"]
        exported = Path(folder) / "export.varan"
        exported.write_bytes(response.content)
        with zipfile.ZipFile(exported) as z:
            doc = json.loads(z.read("profile.json"))
        slots = [e["body"] for e in doc["entities"] if e["kind"] == "neural_slot"]
        assert doc["format"] == 2 and slots[0]["fps"] == 7 and doc["version"]["label"] == "изменения после v3"
        assert doc["places"] == {"board-a": {"name": "Стенд UI", "modules": ["neural", "birdview"]}, "board-r": {"name": "Задний пост", "modules": ["neural"]}}
        assert doc["machine"] == {"series": "РСМ-2000", "serial": "18"}

        # Файл с другой машины: места файла сопоставляются с устройствами этой машины
        other = copy.deepcopy(doc)
        other["profile"] = {"id": "kzt", "name": "КЖТ"}
        other["places"] = {"remote-1": {"name": "Стенд .102", "modules": ["neural"]}}
        other["entities"] = [{**e, "key": "remote-1" if e["kind"] in ("place", "surround_output") and e["key"] == "board-a" else e["key"],
                              "body": {**e["body"], "place": "remote-1"} if isinstance(e["body"], dict) and e["body"].get("place") == "board-a" else e["body"]}
                             for e in other["entities"] if not (e["kind"] == "place" and e["key"] == "board-r")]
        remote = Path(folder) / "kzt-v1.varan"
        with zipfile.ZipFile(remote, "w") as z:
            z.writestr("profile.json", json.dumps(other, ensure_ascii=False))
        with open(remote, "rb") as source:
            content = source.read()
        inspected = client.post("/api/config/load/inspect", files={"file": ("kzt-v1.varan", content)}).json()
        assert inspected["exists"] is False and inspected["next"] == 1 and inspected["machine"] == {"series": "РСМ-2000", "serial": "18"}
        assert inspected["places"] == [{"key": "remote-1", "name": "Стенд .102", "modules": ["neural"]}]
        assert client.post("/api/config/load/inspect", files={"file": ("bad.varan", b"not a zip")}).status_code == 400
        assert client.post("/api/config/load", files={"file": ("kzt-v1.varan", content)}, data={"places": json.dumps({"remote-1": "ghost"})}).status_code == 422
        loaded = client.post("/api/config/load", files={"file": ("kzt-v1.varan", content)}, data={"places": json.dumps({"remote-1": "board-r"})}).json()
        assert loaded["selected"] is True and loaded["version"]["number"] == 1 and store.active_profile() == "profile-a"
        kzt = store.effective("kzt")
        assert kzt["entities"]["camera"]["camera_1"]["body"]["place"] == "board-r" and ("surround_output", "board-r") in store.working("kzt")
        listing = {p["id"]: p for p in store.profiles()}
        assert listing["kzt"]["versions"][0]["label"] == ((other.get("version") or {}).get("label") or "файл kzt-v1.varan")
        # Тот же профиль из файла ещё раз — его новая версия, рабочее состояние не трогается
        other["entities"].append({"kind": "layout", "key": "Новая", "body": {"name": "Новая", "activeCells": {}}})
        with zipfile.ZipFile(remote, "w") as z:
            z.writestr("profile.json", json.dumps(other, ensure_ascii=False))
        content = remote.read_bytes()
        assert client.post("/api/config/load/inspect", files={"file": ("kzt-v1.varan", content)}).json()["next"] == 2
        again = client.post("/api/config/load", files={"file": ("kzt-v1.varan", content)}, data={"places": json.dumps({"remote-1": "board-r"})}).json()
        assert again["selected"] is False and again["version"]["number"] == 2 and "layout" not in store.effective("kzt")["entities"]

        # Новый профиль: ядро задаёт правила; пустой — места из устройств и умолчания ядра; загружается сразу
        assert client.post("/api/config/profiles", json={"name": " ", "core": "rsm-2000"}).status_code == 422
        assert client.post("/api/config/profiles", json={"name": "Профиль", "core": "acme"}).status_code == 422
        created = client.post("/api/config/profiles", json={"name": "РСМ-2000 № 017", "core": "rsm-2000"}).json()
        assert created["profile_id"] == "rsm-2000-017" and created["error"] is None and store.active_profile() == "rsm-2000-017"
        empty = store.working("rsm-2000-017")
        # Пустой профиль использует все устройства машины явными записями
        assert empty == {("machine", "settings"): {"active_integration": "rsm-2000"}, ("integration", "rsm-2000"): {"modules": {"can": {"enabled": False, "bitrate": 250000}}},
                         ("place", "board-a"): {"off": [], "name": "Стенд UI"}, ("place", "board-r"): {"off": [], "name": "Задний пост"}}
        assert set(store.effective("rsm-2000-017")["entities"]["place"]) == {"board-a", "board-r"}
        assert client.post("/api/config/profiles", json={"name": "РСМ-2000 № 017", "core": ""}).json()["profile_id"] == "rsm-2000-017-2"
        # Копия того же ядра — всё, включая правила; другого ядра — камеры, тех. зрение, 360 и отображения, правила — по ядру
        store.put("profile-a", "rules", "", {"stitch": {"gap_s": 3}})
        store.put("profile-a", "layout", "Обзор", {"name": "Обзор", "activeCells": {}})
        same = client.post("/api/config/profiles", json={"name": "Копия А", "core": "", "copy_from": "profile-a"}).json()
        assert store.working(same["profile_id"]) == store.working("profile-a")
        moved = client.post("/api/config/profiles", json={"name": "Искра", "core": "iskra", "copy_from": "profile-a"}).json()
        copied = store.working(moved["profile_id"])
        assert copied[("machine", "settings")] == {"active_integration": "iskra"} and ("rules", "") not in copied
        assert copied[("integration", "iskra")] == {"modules": {"modbus": {"enabled": False}}}
        assert all(copied[ref] == body for ref, body in store.working("profile-a").items() if ref[0] in ("camera", "neural_config", "projection", "layout", "place"))
        listing = {p["id"]: p for p in store.profiles()}
        assert [v["label"] for v in listing[moved["profile_id"]]["versions"]] == ["копия «Профиль А»"]
        assert client.post("/api/config/profiles", json={"name": "X", "core": "", "copy_from": "missing"}).status_code == 404

        # Устройства: добавленное входит в загруженный профиль; удаление убирает его из загруженного профиля правкой без перехода,
        # другие профили не меняются, а устройство, которое они помнят, остаётся в машине
        states = {"board-n": "online", "board-r": "offline"}
        added, stopped = [], []

        async def add(device_id, ip, name, modules, force=False):
            device = {"id": device_id, "ip": ip, "name": name, "modules": modules}
            devices.append(device)
            added.append(device_id)
            return device

        def snapshot_one(device_id):
            device = registry_get(device_id)
            return {**device, "status": states.get(device_id, "online")} if device else None

        def forget(device_id):
            devices[:] = [device for device in devices if device["id"] != device_id]
            return True

        async def remove(device_id):
            return forget(device_id)

        async def stop(device_id):
            stopped.append(device_id)
            return None

        async def probe(ip):
            return None

        used = []

        async def use(device_id, replace=None):
            used.append((device_id, replace))
            return {"transition": None, "renamed": []}

        async def release_at(ip, device_id):
            return True

        with ExitStack() as stack:
            for target, name, value in ((devices_router, "get_store", lambda: store), (devices_router, "lifecycle", lifecycle),
                                        (devices_router.registry, "add", add), (devices_router.registry, "snapshot_one", snapshot_one),
                                        (devices_router.registry, "forget", forget), (devices_router.registry, "remove", remove),
                                        (devices_router.registry, "probe_address", probe), (devices_router.registry, "release_at", release_at),
                                        (device_use, "stop", stop), (device_use, "get_store", lambda: store), (device_use, "use", use)):
                stack.enter_context(patch.object(target, name, value))
            switches = len(lifecycle.switches)
            active = store.active_profile()
            assert "board-r" in store.effective()["entities"]["place"]
            response = client.post("/api/devices", json={"id": "board-n", "ip": "192.168.20.5", "name": "Кабина", "modules": ["birdview"]})
            assert response.status_code == 200 and response.json()["transition"] is None and response.json()["transition_error"] is None
            assert used == [("board-n", None)]
            # board-r помнит профиль КЖТ: из загруженного уходит, в машине остаётся
            assert client.delete("/api/devices/board-r").json()["transition"] is None
            assert "board-r" not in store.effective(active)["entities"]["place"] and ("place", "board-r") not in store.working(active)
            assert client.delete("/api/devices/board-n").json()["transition"] is None and stopped == ["board-r", "board-n"]
            assert len(lifecycle.switches) == switches
            assert {d["id"] for d in devices} == {"board-a", "board-r"} and client.delete("/api/devices/board-n").status_code == 404
            # Другие профили не меняются: у КЖТ устройство и ссылки его камер и вывода 360 на месте
            kzt = store.effective("kzt")
            assert kzt["entities"]["place"]["board-r"]["body"] == {"name": "Задний пост", "available": ["neural"], "modules": ["neural"]}
            assert kzt["entities"]["camera"]["camera_1"]["body"]["place"] == "board-r" and kzt["broken"] == [], kzt["broken"]
print("profile-model-check: OK")
