import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
temporary = tempfile.TemporaryDirectory(prefix="device-use-check-", ignore_cleanup_errors=True)
os.environ["CONFIG_DB"] = str(Path(temporary.name) / "config.db")
os.environ["CONFIG_ASSETS_DIR"] = str(Path(temporary.name) / "assets")
os.environ["DEVICES_FILE"] = str(Path(temporary.name) / "devices.json")
os.environ["DEBUG"] = "false"

import httpx
from fastapi import HTTPException

from app.routers import devices as router
from app.services import config_sync, device_use
from app.services.config_store import digest, get_store
from app.services.devices import MASTER_HEADERS, MASTER_ID, registry
from app.services.lifecycle import lifecycle

# Без списка ICE часть webrtc в пакет не входит: ревизия платы зависит только от её конфигурации
config_sync.remote_settings.ice_servers = lambda *_: []
CAPS = ["config.read", "config.hold", "owner"]
IPS = {"a": "10.254.0.1", "b": "10.254.0.2", "c": "10.254.0.3", "d": "10.254.0.4", "old": "10.254.0.5", "legacy": "10.254.0.6", "e": "10.254.0.7"}
NAMES = {ip: name for name, ip in IPS.items()}


def camera(camera_id: str, ip: str) -> dict:
    return {"camera": {"id": camera_id, "display_name": camera_id, "ip_adress": ip, "port": "554", "user": "u", "password": "p", "production": 2},
            "streams": {"stream_1": {"channel": 1, "purposes": ["view"], "substream": 1}}}


def applied(parts: dict) -> dict:
    return {"revision": digest({"parts": parts, "assets": []}), "parts": parts}


# Плата по протоколу media-center: паспорт, владелец, удержание, модули, конфигурация
class Board:
    def __init__(self, name: str, parts: dict, modules: list[str] = (), caps=CAPS, hold: bool = True, owner: bool = True):
        self.name, self.modules, self.caps, self.has_hold = name, list(modules), caps, hold
        self.owner = None if owner else "none"
        self.applied = applied(parts)
        self.held, self.transition_id, self.running = False, "board-own", ["cameras"]
        self.holds = 0
        # Плата отвергает загрузку конфигурации: переход встаёт сбоем
        self.reject = False

    # Старый media-center (без списка возможностей) части webrtc не знает
    def available(self) -> list[str]:
        modules = [part for part, module in (("neural", "neural"), ("surround", "birdview")) if module in self.modules]
        return ["cameras"] + modules + (["webrtc"] if self.caps is not None else [])

    def handle(self, request: httpx.Request, path: str, method: str, body) -> httpx.Response:
        if path == "/system/info":
            info = {"device_id": self.name, "hostname": self.name, "modules": self.modules, "config_revision": self.applied["revision"]}
            if self.owner != "none":
                info["owner"] = self.owner
            if self.caps is not None:
                info["capabilities"] = self.caps
            return httpx.Response(200, json={"data": info})
        if path == "/owner" and self.owner != "none":
            self.owner = {"id": body["master_id"], "name": body["master_name"], "since": 1} if method == "PUT" else None
            return httpx.Response(200, json={"data": self.owner})
        if path == "/camera":
            # В удержании камеры остановлены: media-center их не перечисляет
            cameras = {} if self.held else {item["camera"]["id"]: item["camera"] for item in self.applied["parts"].get("cameras", [])}
            return httpx.Response(200, json={"data": {"cameras": cameras}})
        if path == "/config" and method == "GET":
            return httpx.Response(200, json={"data": self.applied})
        if path == "/config/hold" and self.has_hold:
            if method == "PUT":
                if body["held"]:
                    assert body["previous_transition_id"] == self.transition_id, (self.name, body, self.transition_id)
                    self.held, self.transition_id = True, body["transition_id"]
                    self.holds += 1
                else:
                    self.held, self.running = False, body["modules"]
            return httpx.Response(200, json={"data": {"transition_id": self.transition_id, "held": self.held, "modules": self.running,
                                                      "available": self.available(), "revision": self.applied["revision"]}})
        if path.endswith(("/start", "/stop")):
            assert self.held and self.transition_id == body["transition_id"], (self.name, path)
            return httpx.Response(200, json={"data": {"state": "running" if path.endswith("/start") else "stopped",
                                                      "transition_id": body["transition_id"], "revision": self.applied["revision"]}})
        if path == "/config" and method == "PUT" and self.has_hold and self.reject:
            return httpx.Response(422, json={"error": "cannot load camera configuration"})
        if path == "/config" and method == "PUT" and self.has_hold:
            assert self.held and body["transition_id"] == self.transition_id, (self.name, "load while running")
            self.applied = {"revision": body["revision"], "parts": body["parts"]}
            return httpx.Response(200, json={"data": {"revision": body["revision"]}})
        return httpx.Response(404, json={"error": "Not found"})


def cameras_of(board: Board) -> set[str]:
    return {item["camera"]["id"] for item in board.applied["parts"].get("cameras", [])}


async def main():
    services = {name: {"state": "running", "transition_id": "", "revision": ""} for name in ("gateway", "detection")}
    boards = {
        "a": Board("a", {"cameras": [camera("camera_1", "10.0.0.11"), camera("camera_2", "10.0.0.12")]}),
        # camera_1 занят платой a; поток и слот b ссылаются на него
        # Техзрение платы в профиль не берётся; 360 берётся, его ссылки на camera_1 перенумеровываются
        "b": Board("b", {"cameras": [camera("camera_1", "10.0.0.21"), camera("camera_5", "10.0.0.25")],
                         "neural": {"configurations": {"cfg": {"name": "cfg", "model_file": "m.rknn"}},
                                    "streams": {"front": {"id": "front", "width": 640, "height": 640, "tiles": [{"camera": "camera_1"}],
                                                          "zones": {"cfg": {"camera_1": []}}}},
                                    "slots": [{"stream_id": "front", "config_id": "cfg", "fps": 5}]},
                         "surround": {"calibrations": {}, "links": {}, "presets": {"p1": {"name": "p1", "cameras": {"front": {"camera_id": "camera_1"}}}},
                                      "projections": {"pr1": {"name": "pr1", "preset": "p1", "cameras": {"front": {"camera_id": "camera_1"}}}},
                                      "output": {"active": "pr1", "configs": {"pr1": {"stream_id": "birdview_b", "cameras": {"front": "camera_1"}}}}}},
                   modules=["neural", "birdview"]),
        "c": Board("c", {"cameras": [camera("camera_9", "10.0.0.39")]}),
        "d": Board("d", {"cameras": []}),
        "old": Board("old", {"cameras": []}, caps=None, hold=False, owner=False),
        "legacy": Board("legacy", {"cameras": [camera("camera_30", "10.0.0.60")]}, caps=None, owner=False),
        "e": Board("e", {"cameras": [camera("camera_40", "10.0.0.70")]}, modules=["neural"]),
    }

    def handle(request: httpx.Request) -> httpx.Response:
        path, method = request.url.path, request.method
        body = json.loads(request.content) if request.content else None
        if request.url.port == 7777:
            return boards[NAMES[request.url.host]].handle(request, path, method, body)
        service = services["gateway" if request.url.port == 9090 else "detection"]
        if path == "/runtime" and method == "PUT":
            service.update(state="stopped" if body["action"] == "stop" else "running", transition_id=body["transition_id"])
        elif path == "/config":
            service["revision"] = body["revision"]
            return httpx.Response(200, json={"data": {"revision": body["revision"]}})
        return httpx.Response(200, json={"data": service})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle), headers=MASTER_HEADERS)
    registry._client = client
    lifecycle._client = client
    config_sync.sync._client = client
    store = get_store()
    store.create_version("p", "Профиль П", {("machine", "settings"): {"active_integration": ""}})
    store.create_version("q", "Профиль К", {("machine", "settings"): {"active_integration": ""}})
    store.set_active("p")

    async def settle():
        for _ in range(8):
            await lifecycle.advance()
            if store.profile_transition()["phase"] == "complete":
                return store.profile_transition()
        raise AssertionError(store.profile_transition())

    async def fail():
        for _ in range(8):
            await lifecycle.advance()
            if (store.profile_transition() or {}).get("rejections", 0) >= 3:
                return store.profile_transition()
        raise AssertionError(store.profile_transition())

    def add(name: str, use: str = "new", replace=None):
        return router.add_device(router.DeviceAddRequest(id=name, ip=IPS[name], name=name.upper(), modules=boards[name].modules, use=use, replace=replace))

    def entities(kind: str, profile: str = "p") -> dict:
        return {key: entry["body"] for key, entry in store.effective(profile)["entities"].get(kind, {}).items()}

    def on(name: str, profile: str = "p") -> bool:
        return any(isinstance(body, dict) and body.get("place") == name for kind in ("camera", "video_stream", "neural_slot") for body in entities(kind, profile).values())

    # Новая плата забирается в профиль как есть: ревизия совпала, перехода и удержания нет, плата у этого мастера
    result = await add("a")
    assert result["transition"] is None and result["transition_error"] is None and result["renamed"] == [], result
    assert boards["a"].holds == 0 and boards["a"].owner["id"] == MASTER_ID
    assert {key: body["place"] for key, body in entities("camera").items()} == {"camera_1": "a", "camera_2": "a"}
    assert entities("place")["a"] == {"name": "A", "available": [], "modules": []}
    assert config_sync.build_packages(store)["a"]["package"]["revision"] == boards["a"].applied["revision"]
    assert device_use.profile_devices() == {"a": {"name": "A", "missing": False}}

    # Занятый id камеры перенумерован вместе со ссылками потока и зон; плата получает новую конфигурацию переходом
    result = await add("b")
    assert result["renamed"] == [{"kind": "camera", "from": "camera_1", "to": "camera_3"}], result
    assert result["transition"]["phase"] == "stopping"
    await settle()
    assert cameras_of(boards["b"]) == {"camera_3", "camera_5"} and cameras_of(boards["a"]) == {"camera_1", "camera_2"}
    # Техзрение, его потоки и слоты задаёт профиль: модуль включён, а с платы ничего не взято и на ней ничего не запущено
    assert "front" not in entities("video_stream") and "front|cfg" not in entities("neural_slot") and "cfg" not in entities("neural_config")
    assert boards["b"].applied["parts"]["neural"]["slots"] == [] and boards["b"].applied["parts"]["neural"]["streams"] == {}
    # 360 платы — в профиле, ссылки перенумерованы
    assert entities("preset")["p1"]["cameras"]["front"]["camera_id"] == "camera_3" and entities("preset")["p1"]["place"] == "b"
    assert entities("projection")["pr1"]["cameras"]["front"]["camera_id"] == "camera_3"
    assert entities("surround_output")["b"]["configs"]["pr1"]["cameras"]["front"] == "camera_3"
    assert entities("place")["b"]["modules"] == ["neural", "birdview"] and not boards["b"].held

    result = await add("c")
    assert result["transition"] is None and entities("camera")["camera_9"]["place"] == "c"

    # «Удалить»: всё, что на устройстве, уходит из профиля правкой, останавливается только эта плата; никем не помнимая уходит из машины.
    # Из раскладок и словарей мастера обнаружений уходят его камеры и вывод 360, чужие остаются
    store.put("p", "layout", "Обзор", {"name": "Обзор", "activeCells": {"0": "camera_3", "1": "camera_9", "2": "birdview_b"},
                                       "detections": {"camera_3": True, "camera_9": True}})
    store.put("p", "rules", "rsm-2000", {"table": {"cameras": {"camera_3": 1, "camera_9": 2}}})
    store.put("p", "rules", "iskra", {"table": {"cameras": [{"bit": 1, "camera_id": "camera_5"}, {"bit": 2, "camera_id": "camera_9"}]}})
    store.put("p", "rules", "kzt", {"table": {"camera_id": "camera_3"}})
    holds = {name: boards[name].holds for name in ("a", "c")}
    assert (await router.remove_device("b"))["transition_error"] is None
    assert entities("layout")["Обзор"] == {"name": "Обзор", "activeCells": {"1": "camera_9"}, "detections": {"camera_9": True}}
    rules = entities("rules")
    assert rules["rsm-2000"]["table"]["cameras"] == {"camera_9": 2} and rules["kzt"]["table"]["camera_id"] == ""
    assert rules["iskra"]["table"]["cameras"] == [{"bit": 1, "camera_id": ""}, {"bit": 2, "camera_id": "camera_9"}]
    assert not any(item["ref"] in ("camera/camera_3", "camera/birdview_b") for item in store.effective("p")["broken"])
    for kind, key in (("layout", "Обзор"), ("rules", "rsm-2000"), ("rules", "iskra"), ("rules", "kzt")):
        store.reset("p", kind, key)
    assert boards["b"].held and boards["b"].owner is None and not registry.get("b")
    assert {name: boards[name].holds for name in ("a", "c")} == holds
    assert not on("b") and "b" not in entities("place") and "b" not in config_sync.build_packages(store)

    # Профиль помнит сгоревшую плату: она отсутствующая и в обоих профилях; новая плата встаёт вместо неё везде
    dead = {**camera("camera_20", "10.0.0.80"), "place": "dead"}
    for profile in ("p", "q"):
        store.put(profile, "place", "dead", {"off": [], "name": "Сгоревшая"})
        store.put(profile, "camera", "camera_20", dead)
    assert device_use.profile_devices()["dead"] == {"name": "Сгоревшая", "missing": True}
    assert "dead" not in config_sync.build_packages(store)
    result = await add("d", use="replace", replace="dead")
    assert result["transition_error"] is None, result
    await settle()
    assert cameras_of(boards["d"]) == {"camera_20"}
    for profile in ("p", "q"):
        assert entities("camera", profile)["camera_20"]["place"] == "d" and "dead" not in entities("place", profile)
    assert entities("place")["d"] == {"name": "D", "available": [], "modules": []}

    # Удаление устройства, которое помнит другой профиль: из активного уходит, в машине остаётся остановленным и своим
    store.put("q", "camera", "camera_2", {**entities("camera")["camera_2"]})
    config_sync.sync._status["a"] = {"device_id": "a", "state": "error", "error": "старая ошибка"}
    await router.remove_device("a")
    assert registry.get("a") and boards["a"].held and boards["a"].owner["id"] == MASTER_ID
    assert "a" not in entities("place") and "camera_1" not in entities("camera") and "a" not in device_use.profile_devices()
    assert entities("place", "q")["a"] == {"name": "A", "available": [], "modules": []} and entities("camera", "q")["camera_2"]["place"] == "a"
    # Отсутствующее устройство удаляется так же: из профиля уходит, плат не касается
    store.put("p", "place", "ghost", {"off": [], "name": "Призрак"})
    assert (await router.remove_device("ghost"))["transition_error"] is None and "ghost" not in entities("place")
    try:
        await router.remove_device("ghost")
        raise AssertionError("An unknown device was removed")
    except HTTPException as error:
        assert error.status_code == 404

    # Версии плат: без удержания плату не добавить; старая плата без списка проверяется запросами и идёт без привязки
    try:
        await add("old")
        raise AssertionError("A board without configuration hold was added")
    except HTTPException as error:
        assert error.status_code == 409 and "устаревшей версии" in error.detail
    assert not registry.get("old")
    assert sorted((await registry.probe_address(IPS["legacy"]))["capabilities"]) == ["config.hold", "config.read"]
    result = await add("legacy")
    await settle()
    assert entities("camera")["camera_30"]["place"] == "legacy" and cameras_of(boards["legacy"]) == {"camera_30"}

    # webrtc получает только плата, которая его принимает: старая отвергла бы весь пакет
    config_sync.remote_settings.ice_servers = lambda *_: [{"urls": ["stun:10.0.0.1:3478"]}]
    assert registry.config_parts("legacy") == ["cameras"] and "webrtc" in registry.config_parts("c")
    assert "webrtc" not in config_sync.place_package({}, "legacy")["parts"] and "webrtc" in config_sync.place_package({}, "c")["parts"]
    config_sync.remote_settings.ice_servers = lambda *_: []

    # Плата не приняла конфигурацию: «Откатить изменения» убирает добавленное устройство, профиль загружается с версии,
    # плата останавливается тем же переходом
    store.save_version("p", "до платы e")
    boards["e"].reject, boards["e"].held, boards["e"].transition_id = True, True, "foreign-transition"
    result = await add("e")
    assert result["transition"]["phase"] == "stopping"
    failed = await fail()
    assert "не загрузилась конфигурация камер" in failed["error"] and entities("camera")["camera_40"]["place"] == "e"
    await lifecycle.discard(failed["id"])
    await settle()
    assert "camera_40" not in entities("camera") and "e" not in entities("place") and store.changes("p") == {}
    assert boards["e"].held and boards["c"].held is False

    # Удаление при сбойном переходе: переход перезапускается без устройства, его плату он же и останавливает
    boards["c"].reject = True
    await lifecycle.switch("p")
    failed = await fail()
    assert failed["error"]
    await router.remove_device("c")
    await settle()
    assert "camera_9" not in entities("camera") and boards["c"].held and not registry.get("c")
    boards["c"].reject = False

    # Исправление профиля: цель правится, сохраняется версией и откатывается; платы уже стоят, остановка их не трогает
    active = store.active_profile()
    first = store.profile(active)["version_id"]
    store.save_profile_transition({"id": "fix", "profile_id": active, "phase": "repairing", "mode": "repair", "error": None, "participants": []})
    store.put(active, "layout", "Обзор", {"name": "Обзор", "activeCells": {}})
    saved = store.save_version(active, "при исправлении")
    assert saved["created"] and store.profile(active)["version_id"] == saved["id"]
    store.rollback(active, first)
    assert store.profile(active)["version_id"] == first and "layout" not in store.effective(active)["entities"]
    holds = boards["d"].holds
    assert await device_use.stop("d") is None and boards["d"].holds == holds
    try:
        store.save_version("q", "чужой профиль")
        raise AssertionError("A profile other than the repair target was saved during repair")
    except Exception as error:
        assert "transition is in progress" in str(error), error
    store.save_profile_transition(None)

    # Загруженный профиль К помнит плату a: она снова в работе; удаление здесь, когда её больше никто не помнит, отпускает плату
    store.set_active("q")
    await lifecycle.switch("q")
    await settle()
    assert not boards["a"].held and cameras_of(boards["a"]) == {"camera_2"}
    await router.remove_device("a")
    assert not registry.get("a") and boards["a"].held and boards["a"].owner is None and "a" not in entities("place", "q")

    # Пометка совпадений у остановленной платы: камеры берутся из её конфигурации, список /camera у неё пуст
    boards["e"].applied = applied({"cameras": [camera("camera_41", "10.0.0.80")]})
    await registry.poll_now("d")
    probe = await router.probe_device(router.DeviceProbeRequest(ip=IPS["e"]))
    assert boards["e"].held and probe["duplicates"] == ["camera_41"], probe

    await client.aclose()
    store.close()
    print("device-use-check: OK")


asyncio.run(main())
