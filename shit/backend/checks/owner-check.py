import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
temporary = tempfile.TemporaryDirectory(prefix="owner-check-")
os.environ["CONFIG_DB"] = str(Path(temporary.name) / "config.db")
os.environ["CONFIG_ASSETS_DIR"] = str(Path(temporary.name) / "assets")
os.environ["DEVICES_FILE"] = str(Path(temporary.name) / "devices.json")
os.environ["DEBUG"] = "false"

import httpx
from fastapi import HTTPException

from app.routers import devices as devices_router
from app.services import config_pull
from app.services.config_store import get_store
from app.services.config_sync import ConfigSync
from app.services.devices import MASTER_HEADERS, MASTER_ID, OWNED_ELSEWHERE, ForeignBoard, WrongBoard, registry
from app.services.lifecycle import ProfileLifecycle

OTHER = {"id": "other-master", "name": "ТЭМ18 №7 · other", "since": 1}
# Платы по адресам: IP, а не имена — разбор имени на Windows ждёт DNS
IPS = {"mine": "10.255.0.1", "other": "10.255.0.2", "fresh": "10.255.0.3", "stolen": "10.255.0.4", "legacy": "10.255.0.5",
       "gone": "10.255.0.6", "silent": "10.255.0.7", "moved": "10.255.0.8"}
NAMES = {ip: name for name, ip in IPS.items()}


# Платы как media-center с владельцем; legacy — прежний media-center без владельцев
def boards():
    return {"mine": {"owner": None}, "other": {"owner": dict(OTHER)}, "fresh": {"owner": None},
            "stolen": {"owner": dict(OTHER)}, "legacy": {}, "gone": {"owner": dict(OTHER)},
            # silent отказывает в захвате, а паспорт после отказа не читается; moved — по адресу записи другая плата
            "silent": {"owner": None, "refuse": True}, "moved": {"owner": None, "device_id": "someone-else"}}


async def main():
    board, calls = boards(), []

    def handle(request: httpx.Request) -> httpx.Response:
        name, path, method = NAMES[request.url.host], request.url.path, request.method
        state = board[name]
        master = request.headers.get("x-varan-master")
        calls.append((name, method, path, master))
        if state.get("down") or (state.get("refuse") and state.get("refused")):
            raise httpx.ConnectError("board is down", request=request)
        if path == "/system/info":
            info = {"device_id": state.get("device_id", name), "hostname": name, "modules": []}
            if "owner" in state:
                info["owner"] = state["owner"]
            return httpx.Response(200, json={"data": info})
        if path == "/camera":
            return httpx.Response(200, json={"data": {"cameras": {}}})
        if path == "/config/hold" and method == "GET":
            return httpx.Response(200, json={"data": {"transition_id": "", "held": False, "modules": [], "available": ["cameras"]}})
        if "owner" not in state:
            return httpx.Response(404, json={"error": "Not found"})
        owner = state["owner"]
        if path == "/owner" and method == "PUT":
            body = json.loads(request.content)
            if state.get("refuse"):
                state["refused"] = True
                return httpx.Response(409, json={"error": OWNED_ELSEWHERE})
            if owner and owner["id"] != body["master_id"] and not body.get("force"):
                return httpx.Response(409, json={"error": f'{OWNED_ELSEWHERE} "{owner["name"]}"'})
            state["owner"] = {"id": body["master_id"], "name": body["master_name"], "since": 2}
            return httpx.Response(200, json={"data": state["owner"]})
        # Как URouter::route: команду занятой платы принимает только её мастер
        if owner and master != owner["id"]:
            return httpx.Response(403, json={"error": f'{OWNED_ELSEWHERE} "{owner["name"]}"'})
        if path == "/owner" and method == "DELETE":
            state["owner"] = None
            return httpx.Response(200, json={"data": None})
        return httpx.Response(200, json={"data": {}})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle), headers=MASTER_HEADERS)
    registry._client = client
    polled = []
    registry.add_listener(lambda device, info: polled.append(device["id"]))

    def register(name: str, device_id: str = "") -> None:
        registry._devices[device_id or name] = {"id": device_id or name, "ip": IPS[name], "name": name, "modules": []}

    # Добавление ничьей платы: захват от имени этого мастера, плата в сети
    await registry.add("mine", IPS["mine"], "Моя", [])
    assert board["mine"]["owner"]["id"] == MASTER_ID, board["mine"]
    assert all(master == MASTER_ID for _, _, _, master in calls), calls
    assert registry.snapshot_one("mine")["status"] == "online"

    # Чужую без «Забрать плату» не добавить; по адресу другой платы — тоже
    try:
        await registry.add("other", IPS["other"], "Чужая", [])
        raise AssertionError("A board of another master was added")
    except ForeignBoard as error:
        assert str(error) == "Плата под другим мастером «ТЭМ18 №7 · other»", str(error)
        assert error.owner["id"] == OTHER["id"]
    assert not registry.get("other") and board["other"]["owner"]["id"] == OTHER["id"]
    try:
        await registry.add("ghost", IPS["mine"], "Призрак", [])
        raise AssertionError("A board was added under a wrong id")
    except WrongBoard:
        pass

    # Чужая плата в старом реестре: статус «под другим мастером», в агрегации не входит, слушатели о ней знают
    register("stolen")
    await registry.poll_now("stolen")
    assert registry.is_foreign("stolen") and registry.owner("stolen")["name"] == OTHER["name"]
    assert "stolen" not in {d["id"] for d in registry.snapshot()}
    listed = {d["id"]: d for d in registry.snapshot(foreign=True)}
    assert listed["stolen"]["status"] == "foreign" and listed["stolen"]["owner"]["id"] == OTHER["id"]
    assert not any(name == "stolen" and path == "/camera" for name, _, path, _ in calls)
    assert "stolen" in polled

    # Без связи чужая остаётся чужой и в переходы не возвращается
    board["stolen"]["down"] = True
    for _ in range(3):
        await registry.poll_now("stolen")
    assert registry.is_foreign("stolen") and registry.snapshot_one("stolen")["status"] == "foreign"
    board["stolen"]["down"] = False

    # Отказ в захвате — уже «под другим мастером», даже если владельца прочитать не удалось
    register("silent")
    await registry.poll_now("silent")
    assert registry.is_foreign("silent"), registry.snapshot_one("silent")

    # По адресу записи отвечает другая плата: её не захватываем, запись не в сети
    register("moved", "moved-a")
    for _ in range(2):
        await registry.poll_now("moved-a")
    assert registry.snapshot_one("moved-a")["status"] == "offline" and board["moved"]["owner"] is None
    assert not any(name == "moved" and path == "/owner" for name, _, path, _ in calls)

    # Доставка конфигурации её не трогает, а место профиля показывает ошибкой
    sync = ConfigSync()
    sync._client = client
    sent = len(calls)
    assert sync._prepare(registry.get("stolen"), {"place": "stolen", "package": {"revision": "r"}}, "", retry=True) is None
    assert sync.status()[0]["state"] == "error" and sync.status()[0]["error"] == "Плата под другим мастером «ТЭМ18 №7 · other»"
    assert len(calls) == sent

    # «Обновить профиль с устройств» не берёт конфигурацию чужой платы
    diff = await config_pull.board_diff({"entities": {"place": {"stolen": {"body": {}}}}}, client)
    assert diff["devices"][0]["state"] == "error" and not diff["items"]
    assert len(calls) == sent

    # Новое назначение маршрута на чужую плату отклоняется, прежнее остаётся
    try:
        await devices_router.put_routing(devices_router.RoutingTable(birdview="stolen"))
        raise AssertionError("Routing to a foreign board was accepted")
    except HTTPException as error:
        assert error.status_code == 409
    registry._routing["neural"] = "stolen"
    await devices_router.put_routing(devices_router.RoutingTable(neural="stolen"))

    # Переход пропускает чужую плату без команд, а забытую реестром узнаёт по отказу 403 и помнит это до конца
    lifecycle = ProfileLifecycle()
    lifecycle._client = client
    state = {"id": "t1"}
    stolen = {"id": "stolen", "base": f"http://{IPS['stolen']}", "package": None, "modules": []}
    await lifecycle._step(stolen, "stop", lifecycle._command(state, stolen, "stop"))
    assert len(calls) == sent
    gone = {"id": "gone", "base": f"http://{IPS['gone']}", "package": {"revision": "r", "parts": {}}, "modules": ["cameras"]}
    await lifecycle._step(gone, "stop", lifecycle._command(state, gone, "stop"))
    assert gone["foreign"] and any(name == "gone" and path == "/config/hold" and method == "PUT" for name, method, path, _ in calls)
    sent = len(calls)
    await lifecycle._step(gone, "load", lifecycle._load(state, gone))
    await lifecycle._step(gone, "start", lifecycle._command(state, gone, "start"))
    assert len(calls) == sent

    # Пакет 360 чужого места не держит переход своих плат
    store = get_store()
    store.create_version("surround", "surround", {("projection", "p1"): {"place": "stolen"}, ("place", "mine"): {"off": []}})
    participants = {item["id"]: item for item in lifecycle._participants("surround", {}, {})}
    assert participants["stolen"].get("foreign") and not participants["mine"].get("foreign")

    # «Исправить профиль» заново оценивает принадлежность платы
    store.save_profile_transition({"id": "t-r", "profile_id": "surround", "phase": "stopping", "mode": "switch", "error": "сбой",
                                   "participants": [{**stolen, "stopped": True, "loaded": True, "started": True, "error": None,
                                                     "foreign": True}]})
    await lifecycle.repair("t-r")
    assert "foreign" not in store.profile_transition()["participants"][0]
    store.save_profile_transition(None)

    # Ничья плата из своего реестра захватывается опросом; прежний media-center остаётся без владельца
    register("fresh")
    await registry.poll_now("fresh")
    assert board["fresh"]["owner"]["id"] == MASTER_ID and registry.snapshot_one("fresh")["status"] == "online"
    await registry.add("legacy", IPS["legacy"], "Старая", [])
    before = len(calls)
    await registry.poll_now("legacy")
    assert registry.snapshot_one("legacy")["status"] == "online"
    assert not any(name == "legacy" and path == "/owner" for name, _, path, _ in calls[before:])

    # «Забрать плату» у другого мастера и отпускание при удалении
    assert await registry.claim(IPS["stolen"], force=True) is True
    await registry.poll_now("stolen")
    assert board["stolen"]["owner"]["id"] == MASTER_ID and registry.snapshot_one("stolen")["status"] == "online"
    assert not registry.is_foreign("stolen")
    assert await registry.release_at(IPS["mine"], "mine") and board["mine"]["owner"] is None
    # Отпустить чужую нельзя, а по адресу другой платы отпускание не шлётся
    assert not await registry.release_at(IPS["other"], "other") and board["other"]["owner"]["id"] == OTHER["id"]
    assert not await registry.release_at(IPS["moved"], "moved-a")

    await client.aclose()
    store.close()
    print("owner-check: OK")


asyncio.run(main())
