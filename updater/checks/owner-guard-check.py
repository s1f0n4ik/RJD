import json
import sys
import tempfile
import threading
import types
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import web
from app.common import Config
from app.master import Master
from app.minion import Minion
from app.web import HttpError, call, owner_guard, read_owner, serve

with tempfile.TemporaryDirectory(prefix="owner-guard-") as folder:
    owner_file = Path(folder) / "owner.json"

    # Схема как в media-center: значим только непустой строковый id, имя и время дополняются
    for broken in ("{", '{"id": 123}', '{"id": ""}', "[]"):
        owner_file.write_text(broken, encoding="utf-8")
        assert read_owner(owner_file) is None, broken
    owner_file.write_text('{"id": "master-a"}', encoding="utf-8")
    assert read_owner(owner_file) == {"id": "master-a", "name": "", "since": None}

    # Путь владельца — последний --varan-root из MC_ARGS, как разбирает ядро
    defaults = Path(folder) / "media-center"
    defaults.write_text('MC_ARGS="--rest-port=7777 --varan-root=/first --varan-root=/home/orangepi/varan"\n', encoding="utf-8")
    assert Config(mc_defaults=defaults).owner_file() == Path("/home/orangepi/varan/config/owner.json")
    assert Config(mc_defaults=Path(folder) / "absent").owner_file() == Path("/var/lib/varan/config/owner.json")

    # Команды update-minion занятой платы — только от её мастера, как в media-center
    owner_file.unlink()
    server = serve({("GET", "/status"): lambda r: {"ok": True}, ("POST", "/install"): lambda r: {"ok": True}},
                   "127.0.0.1", 0, owner_guard(lambda: owner_file))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"

    def refused(method: str, path: str) -> str:
        try:
            call(method, base + path, {} if method != "GET" else None)
        except HttpError as e:
            assert e.status == 403, e.status
            return str(e)
        return ""

    # Ничья плата принимает всех
    assert not refused("POST", "/install")
    owner_file.write_text(json.dumps({"id": "master-a", "name": "ТЭМ18 №7 · a", "since": 1}), encoding="utf-8")
    assert refused("POST", "/install") == 'board belongs to another master "ТЭМ18 №7 · a"'
    web.DEFAULT_HEADERS["X-Varan-Master"] = "master-b"
    assert refused("POST", "/install")
    # Чтение открыто всем, команда своего мастера проходит
    assert not refused("GET", "/status")
    web.DEFAULT_HEADERS["X-Varan-Master"] = "master-a"
    assert not refused("POST", "/install")
    # Испорченный файл не запирает плату
    owner_file.write_text("{", encoding="utf-8")
    web.DEFAULT_HEADERS.clear()
    assert not refused("POST", "/install")
    server.shutdown()
    server.server_close()

    # Свой мастер по id проходит и с нового адреса: после «Забрать плату» адрес во флагах ядра прежний
    owner_file.write_text(json.dumps({"id": "master-b", "name": "b", "since": 1}), encoding="utf-8")
    minion = types.SimpleNamespace(cfg=types.SimpleNamespace(owner_file=lambda: owner_file), master_ip=lambda: "10.0.0.1")
    Minion._allow(minion, types.SimpleNamespace(client="10.0.0.9", headers={"X-Varan-Master": "master-b"}))
    try:
        Minion._allow(minion, types.SimpleNamespace(client="10.0.0.9", headers={"X-Varan-Master": "master-a"}))
        raise AssertionError("A foreign master passed by id")
    except HttpError as e:
        assert e.status == 403

    # Плату другого мастера update-master в раскатку не берёт, даже если её роль — мастер
    status = {"roles": ["master"], "versions": {"master": "t"}, "owner": {"id": "master-a", "name": "a"}}
    board_server = serve({("GET", "/status"): lambda r: status}, "127.0.0.1", 0)
    threading.Thread(target=board_server.serve_forever, daemon=True).start()
    board_url = f"http://127.0.0.1:{board_server.server_address[1]}"
    master = types.SimpleNamespace(cfg=Config(master_id="master-b", board_url_override=lambda ip, local: board_url),
                                   mc_alive=lambda ip: False)
    board = Master.probe(master, {"id": "x", "ip": "10.0.0.5", "name": "x"})
    assert board["foreign"] and not board["online"] and not board["master"], board
    status["owner"] = {"id": "master-b", "name": "b"}
    board = Master.probe(master, {"id": "x", "ip": "10.0.0.5", "name": "x"})
    assert not board["foreign"] and board["online"] and board["master"], board
    board_server.shutdown()
    board_server.server_close()

print("owner-guard-check: OK")
