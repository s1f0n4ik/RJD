# Техзрение на мастере без выбора устройства: cd shit/backend && python checks/neural-api-check.py
# Чтение из профиля, слоты по одному, отправка на плату только нужного, очередь отправки
import asyncio
import json
import os
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

os.environ["DEBUG"] = "false"
# Ручки техзрения только для администратора: проверка ходит с его токеном, секрет входа — во временной папке
os.environ["AUTH_SECRET_FILE"] = str(Path(tempfile.mkdtemp(prefix="neural-api-check-auth-")) / "auth-secret")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from app.routers import neural_config, neural_view  # noqa: E402
from app.services import auth, config_sync  # noqa: E402
from app.services.config_store import ConfigStore  # noqa: E402


class Registry:
    """Два устройства техзрения: «main» в сети, «rear» нет"""

    def __init__(self, client: httpx.AsyncClient):
        self.client = client
        self.devices = [
            {"id": "main", "name": "Передний пост", "ip": "main", "modules": ["neural"], "status": "online"},
            {"id": "rear", "name": "Задний пост", "ip": "rear", "modules": ["neural"], "status": "offline"},
        ]

    def snapshot(self):
        return [dict(d) for d in self.devices]

    def snapshot_one(self, device_id):
        return next((dict(d) for d in self.devices if d["id"] == device_id), None)

    def get(self, device_id):
        return self.snapshot_one(device_id)

    def config_parts(self, device_id):
        # Платы проверки списка частей конфигурации не сообщают
        return None

    # Обе платы — этого мастера
    def is_foreign(self, device_id):
        return False

    def owner(self, device_id):
        return None


board = {"packages": {}, "described": 0, "delay": 0.0}


async def handler(request: httpx.Request) -> httpx.Response:
    host = request.url.host
    if request.url.path == "/neural/configurations":
        board["described"] += 1
        model = {"file": "fixture.rknn", "input_width": 640, "input_height": 640, "class_count": 1, "layout": "SINGLE", "quantized": True, "weight_bytes": 2048}
        return httpx.Response(200, json={"data": {"configurations": [{"id": "path-a", "name": "x", "model": model}]}})
    if request.url.path == "/config/assets":
        return httpx.Response(200, json={"data": {}})
    if board["delay"]:
        await asyncio.sleep(board["delay"])
    package = json.loads(await request.aread())
    board["packages"][host] = package
    return httpx.Response(200, json={"data": {"revision": package["revision"]}})


with tempfile.TemporaryDirectory(prefix="neural-api-check-") as folder, ExitStack() as stack:
    client_http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    registry = Registry(client_http)
    store = ConfigStore(str(Path(folder) / "config.db"), str(Path(folder) / "assets"), registry.snapshot)
    stack.callback(store.close)
    shas = {}
    for name in ("fixture.rknn", "other.rknn"):
        path = Path(folder) / name
        path.write_bytes(name.encode())
        shas[name] = store.put_asset_file(path, name)

    def config(name: str, model: str, zones=None) -> dict:
        return {"name": name, "model_file": model, "_assets": {model: shas[model]}, "thresholds": {"confidence": .5, "nms": .5},
                "classes": {"0": {"name": "Человек", "server_id": "1", "superclass": "people", "color": "#68a5ff"}},
                "superclasses": {"people": {"name": "Люди", "color": "#68a5ff"}}, "zones": zones or []}

    tile = [{"camera": "camera_1", "row": 0, "col": 0, "row_span": 1, "col_span": 1}]
    store.create_version("profile", "Профиль", {
        ("neural_config", "path-a"): config("Люди", "fixture.rknn", [{"id": 1, "name": "Зона", "color": "#ff0000", "threshold": 0}]),
        ("neural_config", "path-b"): config("Техника", "other.rknn"),
        ("neural_config", "zoned"): config("Только в зонах", "other.rknn", [{"id": 1, "name": "З", "color": "#00ff00", "threshold": 0}]),
        ("neural_config", "unused"): config("Ничья", "other.rknn"),
        ("video_stream", "stream-a"): {"id": "stream-a", "name": "Перрон", "place": "main", "width": 640, "height": 640, "rows": 1, "cols": 1, "tiles": tile,
                                       "zones": {"zoned": {"camera_1": [{"zone": 1, "points": [0, 0, 1, 0, 1, 1]}]}}},
        ("video_stream", "stream-r"): {"id": "stream-r", "name": "Сцепка", "place": "rear", "width": 640, "height": 640, "rows": 1, "cols": 1, "tiles": tile},
        ("neural_slot", "stream-a|path-a"): {"place": "main", "stream_id": "stream-a", "config_id": "path-a", "depth": 2, "fps": 10},
        ("neural_slot", "stream-r|path-a"): {"place": "rear", "stream_id": "stream-r", "config_id": "path-a", "depth": 1, "fps": 10, "enabled": False},
    })
    store.set_active("profile")

    sync = config_sync.ConfigSync()
    sync._client = client_http
    for module in (neural_config, config_sync):
        stack.enter_context(patch.object(module, "get_store", lambda: store))
        stack.enter_context(patch.object(module, "registry", registry))
    stack.enter_context(patch.object(neural_config, "config_sync", sync))
    # Шлюз и детекция — службы мастера, здесь их пакетов нет
    stack.enter_context(patch.object(config_sync, "build_service_packages", lambda *args, **kwargs: {}))
    # Без списка ICE части webrtc в пакете нет: адреса плат проверки не настоящие, их не ищем в сети
    stack.enter_context(patch.object(config_sync.remote_settings, "local_address", lambda *args: None))
    stack.enter_context(patch.object(config_sync.remote_settings, "ice_servers", lambda *args: []))

    app = FastAPI()
    app.include_router(neural_config.router, prefix="/api")
    app.include_router(neural_view.router, prefix="/api")
    api = stack.enter_context(TestClient(app))
    api.headers["Authorization"] = f"Bearer {auth.create_access_token({'sub': 'admin', 'role': 'admin'})}"

    def ok(response: httpx.Response) -> dict:
        assert response.status_code == 200, response.text
        return response.json()["data"]

    # Чтение из профиля: .rknn описывает плата, описание запоминается в библиотеке
    listed = {c["id"]: c for c in ok(api.get("/api/neural/configurations"))["configurations"]}
    assert set(listed) == {"path-a", "path-b", "zoned", "unused"}
    assert listed["path-a"]["model"]["input_width"] == 640 and listed["path-a"]["model"]["source"] == "board"
    assert listed["path-a"]["model"]["board"] == "Передний пост" and listed["path-b"]["model"] is None
    described = board["described"]
    ok(api.get("/api/neural/configurations"))
    assert store.assets([shas["fixture.rknn"]])[shas["fixture.rknn"]]["info"]["input_width"] == 640
    full = ok(api.get("/api/neural/configurations?id=path-a"))
    assert full["model_path"] == "fixture.rknn" and full["model"]["file"] == "fixture.rknn" and "_assets" not in full
    assert ok(api.get("/api/neural/classes?config_id=path-a"))["classes"] == [{"name": "Человек", "server_id": "1", "superclass": "people", "color": "#68a5ff", "id": "0"}]
    assert ok(api.get("/api/neural/superclasses?config_id=path-a"))["superclasses"][0]["key"] == "people"
    assert api.get("/api/neural/configurations?id=absent").status_code == 404
    streams = {s["id"]: s for s in ok(api.get("/api/neural/streams"))["streams"]}
    assert streams["stream-a"]["place"] == "main" and streams["stream-r"]["place"] == "rear" and streams["stream-r"]["row_fr"] == []
    slots = {s["key"]: s for s in ok(api.get("/api/neural/slots"))["slots"]}
    assert slots["stream-a|path-a"]["enabled"] is True and slots["stream-r|path-a"]["enabled"] is False
    assert slots["stream-a|path-a"]["place"] == "main"
    assert [m["path"] for m in ok(api.get("/api/neural/models"))] == ["fixture.rknn", "other.rknn"]

    # Пакет места: только включённые слоты, конфигурации — из слотов места и зон его потоков
    packages = config_sync.build_packages(store)
    main, rear = packages["main"]["package"]["parts"]["neural"], packages["rear"]["package"]["parts"]["neural"]
    assert [s["stream_id"] for s in main["slots"]] == ["stream-a"] and "enabled" not in main["slots"][0] and "place" not in main["slots"][0]
    assert set(main["configurations"]) == {"path-a", "zoned"}
    assert rear["slots"] == [] and set(rear["configurations"]) == {"path-a"}
    assert shas["other.rknn"] in packages["main"]["package"]["assets"] and shas["other.rknn"] not in packages["rear"]["package"]["assets"]

    # Работающий слот платы в сети: правка и удаление — 409; остановка — 200 и слот уходит с платы
    key = "stream-a|path-a"
    assert api.patch(f"/api/neural/slots/{key}", json={"fps": 5}).status_code == 409
    assert api.delete(f"/api/neural/slots/{key}").status_code == 409
    stopped = ok(api.patch(f"/api/neural/slots/{key}", json={"enabled": False}))
    assert stopped["enabled"] is False and board["packages"]["main"]["parts"]["neural"]["slots"] == []
    # Остановленный правится; смена конфигурации меняет ключ
    moved = ok(api.patch(f"/api/neural/slots/{key}", json={"fps": 5, "depth": 3, "config_id": "path-b"}))
    assert moved["key"] == "stream-a|path-b" and moved["fps"] == 5 and moved["depth"] == 3 and moved["enabled"] is False
    assert key not in {s["key"] for s in ok(api.get("/api/neural/slots"))["slots"]}
    started = ok(api.patch("/api/neural/slots/stream-a|path-b", json={"enabled": True}))
    assert started["enabled"] is True
    sent = board["packages"]["main"]["parts"]["neural"]["slots"]
    assert sent == [{"stream_id": "stream-a", "config_id": "path-b", "depth": 3, "fps": 5}], sent

    # Новый слот: место в теле, сразу работает; та же пара — 409; поток чужого места — 400
    created = ok(api.post("/api/neural/slots", json={"place": "main", "stream_id": "stream-a", "config_id": "path-a", "depth": 1, "fps": 10}))
    assert created["key"] == "stream-a|path-a" and created["enabled"] is True and created["place"] == "main"
    assert len(board["packages"]["main"]["parts"]["neural"]["slots"]) == 2
    assert api.post("/api/neural/slots", json={"place": "main", "stream_id": "stream-a", "config_id": "path-a"}).status_code == 409
    assert api.post("/api/neural/slots", json={"place": "main", "stream_id": "stream-r", "config_id": "path-a"}).status_code == 400
    assert api.post("/api/neural/slots", json={"place": "nowhere", "stream_id": "stream-a", "config_id": "path-a"}).status_code == 409

    # Остановка и запуск слота из версии возвращают его к версии: правки в профиле не остаётся
    version_slot = ("neural_slot", "stream-a|path-a")
    store.reset("profile", *version_slot)
    ok(api.patch("/api/neural/slots/stream-a|path-a", json={"enabled": False}))
    assert version_slot in store.changes("profile")
    ok(api.patch("/api/neural/slots/stream-a|path-a", json={"enabled": True}))
    assert version_slot not in store.changes("profile"), store.changes("profile").get(version_slot)

    # Слот, перенесённый с платы, со старым ключом: запуск и правка без смены пары ключ не меняют
    store.put("profile", "neural_slot", "legacy", {"place": "rear", "stream_id": "stream-r", "config_id": "path-b", "depth": 1, "fps": 10})
    assert ok(api.patch("/api/neural/slots/legacy", json={"enabled": False}))["key"] == "legacy"
    assert ok(api.patch("/api/neural/slots/legacy", json={"fps": 6}))["key"] == "legacy"
    assert ok(api.delete("/api/neural/slots/legacy")) == {"ok": True}

    # Плата не в сети: желаемое «работает» сохраняется, слот правится и удаляется без остановки
    ok(api.patch("/api/neural/slots/stream-r|path-a", json={"enabled": True}))
    assert ok(api.patch("/api/neural/slots/stream-r|path-a", json={"fps": 7}))["fps"] == 7
    assert ok(api.delete("/api/neural/slots/stream-r|path-a")) == {"ok": True}

    # Конфигурации общие: удаление занятой слотом или зонами — 409, ничьей — 200
    assert api.delete("/api/neural/configurations?id=path-a").status_code == 409
    assert api.delete("/api/neural/configurations?id=zoned").status_code == 409
    assert ok(api.delete("/api/neural/configurations?id=unused")) == {"ok": True}
    cfg = {"name": "Новая", "model_path": "/var/lib/varan/neural/models/other.rknn", "classes": {}, "superclasses": {}, "thresholds": {"confidence": .5, "nms": .5}}
    assert ok(api.post("/api/neural/configurations", json={"mode": "merge", "data": {"fresh": cfg}})) == {"ok": True}
    assert ok(api.get("/api/neural/configurations?id=fresh"))["model_path"] == "other.rknn"

    # Очередь: отправка во время отправки не теряется — после текущей уходит свежая ревизия
    async def queued() -> None:
        board["delay"] = 0.3
        first = asyncio.ensure_future(sync.push_now())
        await asyncio.sleep(0.05)
        store.put("profile", "neural_slot", "stream-a|path-a", {"place": "main", "stream_id": "stream-a", "config_id": "path-a", "depth": 1, "fps": 4, "enabled": True})
        await sync.push_now()
        await first
        board["delay"] = 0.0
        expected = config_sync.build_packages(store)["main"]["package"]["revision"]
        assert board["packages"]["main"]["revision"] == expected, "the edit made during a push was lost"

    asyncio.run(queued())
    print(f"neural-api-check: OK (board described models {described} time(s))")
