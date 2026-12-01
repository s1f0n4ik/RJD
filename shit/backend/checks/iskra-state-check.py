import asyncio
import copy
import os
import sys
import tempfile
import types
from pathlib import Path
from unittest.mock import patch

os.environ["DEBUG"] = "false"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx

from app.services import iskra_state as module
from app.services.config_store import ConfigStore

GB = 1 << 30
ONLINE = {"status": "online", "name": "Плата А", "telemetry": {
    "temperature": [{"zone": "cpu", "celsius": 51.6}, {"zone": "npu", "celsius": 47.0}],
    "disks": [{"available": True, "total_bytes": 100 * GB, "free_bytes": 62.5 * GB},
              {"available": True, "total_bytes": 8 * GB, "free_bytes": 0}]}}


def camera(place: str) -> dict:
    return {"place": place, "camera": {"id": "x"}, "streams": {"main": {"purposes": ["neural"]}, "spare": {"purposes": []}}}


def slot(stream: str, place: str) -> dict:
    return {"place": place, "stream_id": stream, "config_id": "cfg"}


BODIES = {
    "place": {"a": {"off": []}, "b": {"off": []}},
    "camera": {"c1": camera("a"), "c2": camera("a"), "c3": camera("b"), "c4": camera("b")},
    "neural_slot": {"sa": slot("st_a", "a"), "sb": slot("st_b", "b")},
    "rules": {"iskra": {"table": {"devices": ["a", "b"], "cameras": [
        {"bit": 1, "name": "x", "camera_id": "c1"}, {"bit": 2, "name": "x", "camera_id": "c2"},
        {"bit": 3, "name": "x", "camera_id": "c3"}, {"bit": 4, "name": "x", "camera_id": "c4"}]}}},
}
for body in BODIES["place"].values():
    body["modules"] = ["neural"]


def board(place: str, cams: list[str], stream: str) -> dict:
    streams = {c: {"streams": {"main": {"status": module.STREAM_RUNNING}, "spare": {"status": 0}}} for c in cams}
    tiles = [{"camera": c, "state": "ok"} for c in cams]
    return {"camera": {"cameras": streams}, "neural": [{"stream_id": stream, "config_id": "cfg", "running": True, "tiles": tiles}]}


def fresh():
    bodies = copy.deepcopy(BODIES)
    infos = {"a": copy.deepcopy(ONLINE), "b": copy.deepcopy(ONLINE)}
    boards = {"a": board("a", ["c1", "c2"], "st_a"), "b": board("b", ["c3", "c4"], "st_b")}
    return bodies, infos, boards


def states(result: dict) -> tuple:
    return result["overall"], [d["state"] for d in result["devices"]], [c["state"] for c in result["cameras"]]


def check_evaluate():
    # Всё в норме: температура — самая горячая зона, диск — самый большой, проценты вниз
    bodies, infos, boards = fresh()
    result = module.evaluate(bodies, infos, boards)
    assert states(result) == (1, [1, 1], [1, 1, 1, 1]), result
    assert (result["devices"][0]["temperature"], result["devices"][0]["disk"]) == (52, 37), result["devices"][0]

    # Ничего не закреплено: таблицы нет
    bodies, infos, boards = fresh()
    del bodies["rules"]
    assert states(module.evaluate(bodies, infos, boards)) == (2, [6, 6], [7, 7, 7, 7])

    # Устройство: место пропало из профиля, не в сети, без модуля, без слотов, слот остановлен
    bodies, infos, boards = fresh()
    bodies["rules"]["iskra"]["table"]["devices"] = ["gone", ""]
    assert states(module.evaluate(bodies, infos, boards))[1] == [6, 6]
    bodies, infos, boards = fresh()
    infos["a"] = {"status": "offline"}
    boards["a"] = None
    result = module.evaluate(bodies, infos, boards)
    assert states(result) == (2, [2, 1], [0, 0, 1, 1]), result
    assert (result["devices"][0]["temperature"], result["devices"][0]["disk"]) == (0, 0)
    bodies, infos, boards = fresh()
    boards["a"]["neural"] = httpx.ReadTimeout("t")
    assert states(module.evaluate(bodies, infos, boards))[1] == [2, 1]
    bodies, infos, boards = fresh()
    boards["a"]["neural"] = None
    assert states(module.evaluate(bodies, infos, boards))[1:] == ([3, 1], [5, 5, 1, 1])
    bodies, infos, boards = fresh()
    del bodies["neural_slot"]["sa"]
    assert states(module.evaluate(bodies, infos, boards))[1] == [4, 1]
    bodies, infos, boards = fresh()
    boards["a"]["neural"][0]["running"] = False
    assert states(module.evaluate(bodies, infos, boards))[1:] == ([5, 1], [5, 5, 1, 1])

    # Камера: каждый сбой потока; пароль старше недоступности, та старше таймаута
    for code, expected in ((3003, 4), (3007, 2), (3002, 2), (3001, 3), (3004, 3), (3005, 3), (None, 3)):
        bodies, infos, boards = fresh()
        boards["a"]["camera"]["cameras"]["c1"]["streams"]["main"] = {"status": 1, **({"error": {"code": code}} if code else {})}
        assert states(module.evaluate(bodies, infos, boards))[2][0] == expected, code
    bodies, infos, boards = fresh()
    bodies["camera"]["c1"]["streams"]["sub"] = {"purposes": ["view"]}
    boards["a"]["camera"]["cameras"]["c1"]["streams"]["main"] = {"status": 1, "error": {"code": 3001}}
    boards["a"]["camera"]["cameras"]["c1"]["streams"]["sub"] = {"status": 1, "error": {"code": 3003}}
    assert states(module.evaluate(bodies, infos, boards))[2][0] == 4
    # Камеры нет на плате; нет в плитках; плитка без хранилища и замёрзшая; камера не из профиля
    bodies, infos, boards = fresh()
    del boards["a"]["camera"]["cameras"]["c1"]
    assert states(module.evaluate(bodies, infos, boards))[2][0] == 2
    bodies, infos, boards = fresh()
    boards["a"]["neural"][0]["tiles"] = [{"camera": "c2", "state": "ok"}]
    assert states(module.evaluate(bodies, infos, boards))[2][:2] == [5, 1]
    for tile in ("no_camera", "stalled"):
        bodies, infos, boards = fresh()
        boards["a"]["neural"][0]["tiles"][0]["state"] = tile
        assert states(module.evaluate(bodies, infos, boards))[2][0] == 6, tile
    bodies, infos, boards = fresh()
    del bodies["camera"]["c4"]
    assert states(module.evaluate(bodies, infos, boards)) == (2, [1, 1], [1, 1, 1, 7])
    # /camera не прочитался — камеры платы не опрошены
    bodies, infos, boards = fresh()
    boards["b"]["camera"] = httpx.ReadTimeout("t")
    assert states(module.evaluate(bodies, infos, boards))[2] == [1, 1, 0, 0]
    # Плитка камеры в слоте другой платы засчитывается
    bodies, infos, boards = fresh()
    boards["b"]["neural"][0]["tiles"].append(boards["a"]["neural"][0]["tiles"].pop(0))
    assert states(module.evaluate(bodies, infos, boards))[2][0] == 1


async def check_collect():
    # Сквозной путь: профиль в хранилище, реестр, платы по HTTP
    with tempfile.TemporaryDirectory(prefix="iskra-state-check-", ignore_cleanup_errors=True) as folder:
        store = ConfigStore(str(Path(folder) / "config.db"), str(Path(folder) / "assets"),
                            lambda: [{"id": p, "name": p, "modules": ["neural"]} for p in ("a", "b")])
        bodies = copy.deepcopy(BODIES)
        entities = {(kind, key): body for kind, items in bodies.items() if kind != "place" for key, body in items.items()}
        store.create_version("p", "P", entities)
        store.set_active("p")
        boards = {"a": board("a", ["c1", "c2"], "st_a"), "b": board("b", ["c3", "c4"], "st_b")}
        down = set()

        def handle(request: httpx.Request) -> httpx.Response:
            place = request.url.host
            if place in down:
                raise httpx.ConnectError("offline", request=request)
            key = {"/camera": "camera", "/neural/status": "neural"}[request.url.path]
            return httpx.Response(200, json={"data": boards[place][key]})

        registry = types.SimpleNamespace(
            get=lambda p: {"id": p, "ip": p} if p in boards else None,
            snapshot_one=lambda p: copy.deepcopy(ONLINE) if p in boards else None,
            client=httpx.AsyncClient(transport=httpx.MockTransport(handle)),
        )
        with patch.object(module, "get_store", lambda: store), patch.object(module, "registry", registry), \
                patch("app.services.runtime_state.registry", registry):
            result = await module.collect()
            assert states(result) == (1, [1, 1], [1, 1, 1, 1]), result
            assert result["devices"][1]["place"] == "b" and result["cameras"][2]["camera_id"] == "c3"
            assert result["cameras"][0]["name"] == "x" and result["cameras"][0]["text"] == "норма"
            down.add("b")
            assert states(await module.collect()) == (2, [1, 2], [1, 1, 0, 0])


check_evaluate()
asyncio.run(check_collect())
print("iskra-state-check: ok")
