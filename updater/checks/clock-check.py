import logging
import sys
import tempfile
import threading
import time
import types
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import clock
from app.clock import SLACK_NS, MasterClock
from app.common import Config
from app.minion import Minion
from app.web import serve

DAY = 86_400 * 10**9

# Часы мастера и исполнителя — смещения от настоящих; перевод часов исполнителя меняет его смещение
offsets = {"master": 0, "local": 0}
synced = {"local": False}
moves: list[int] = []
broken = {"set": False}


def local_now() -> int:
    return time.time_ns() + offsets["local"]


def set_local(unix_ns: int) -> None:
    if broken["set"]:
        raise PermissionError(1, "Operation not permitted")
    moves.append(unix_ns)
    offsets["local"] = unix_ns - time.time_ns()


server = serve({("GET", "/time"): lambda r: {"unix_ns": time.time_ns() + offsets["master"], "synced": False}},
               "127.0.0.1", 0)
threading.Thread(target=server.serve_forever, daemon=True).start()
port = server.server_address[1]
master = {"ip": "127.0.0.1"}
reach = {"ntp": False}
follower = MasterClock(lambda: master["ip"], port, now=local_now, synced=lambda: synced["local"], set_clock=set_local,
                       reachable=lambda: reach["ntp"])

# Плата без интернета отстаёт от мастера на двое суток: одна сверка ставит её часы на время мастера
offsets["local"] = -2 * DAY
shift = follower.check()
assert shift is not None and abs(shift - 2 * DAY) < 50_000_000, shift
assert abs(offsets["local"] - offsets["master"]) < 50_000_000, offsets
assert len(moves) == 1
# Дальше часы совпадают: сверка ничего не трогает
assert follower.check() is None and len(moves) == 1

# Расхождение в пределах порога остаётся, больше порога — часы переводятся и назад
offsets["local"] = offsets["master"] + SLACK_NS - 100_000_000
assert follower.check() is None and len(moves) == 1
offsets["local"] = offsets["master"] + SLACK_NS + 200_000_000
shift = follower.check()
assert shift is not None and shift < 0 and abs(offsets["local"] - offsets["master"]) < 50_000_000, (shift, offsets)

# Мастер сам перевёл часы (время с шины изделия): исполнитель идёт за ним
offsets["master"] += 3 * 3600 * 10**9
assert follower.check() is not None and abs(offsets["local"] - offsets["master"]) < 50_000_000

# Часы выверены по NTP — точнее мастера по ЛВС, не трогаются при любом расхождении
synced["local"] = True
offsets["local"] = -DAY
count = len(moves)
assert follower.check() is None and len(moves) == count
synced["local"] = False

# Интернет появился: NTP отвечает, chrony ещё не выверил часы — перевод сбил бы его замеры, часы не трогаются
reach["ntp"] = True
offsets["local"] = -DAY
assert follower.check() is None and len(moves) == count
reach["ntp"] = False
# Разбор chronyc -n -c sources: reach — шестое поле (восьмеричное), 0 — источник не отвечал
assert clock.any_reach("^,?,192.168.1.1,0,6,0,-,0.0,0.0,0.0,0.0\n^,?,10.0.0.1,0,6,0,-,0.0,0.0,0.0,0.0\n") is False
assert clock.any_reach("^,?,192.168.1.1,0,6,0,-,0.0,0.0,0.0,0.0\n^,*,162.159.200.123,3,6,377,33,0.0,0.0,0.0,0.0\n") is True
assert clock.any_reach("") is False

# Мастера нет (плата сама мастер или ничья) — часы свои
master["ip"] = None
assert follower.check() is None and len(moves) == count
master["ip"] = "127.0.0.1"

# Нет прав на часы: перевода нет, причина в логе один раз
broken["set"] = True
records: list[str] = []
handler = logging.Handler()
handler.emit = lambda record: records.append(record.getMessage())
logging.getLogger("app.clock").addHandler(handler)
logging.getLogger("app.clock").setLevel(logging.INFO)
assert follower.check() is None and follower.check() is None and len(moves) == count
assert sum("clock not moved" in r for r in records) == 1, records
broken["set"] = False
assert follower.check() is not None and "Master clock check works again" in records

# Мастер не отвечает или старая служба без /time: часы не трогаются, причина в логе один раз
server.shutdown()
server.server_close()
offsets["local"] = -DAY
count = len(moves)
assert follower.check() is None and follower.check() is None and len(moves) == count
assert sum("did not answer /time" in r for r in records) == 1, records
old = serve({("GET", "/status"): lambda r: {}}, "127.0.0.1", 0)
threading.Thread(target=old.serve_forever, daemon=True).start()
follower.port = old.server_address[1]
assert follower.check() is None and len(moves) == count
old.shutdown()
old.server_close()

# GET /time на плате: свои часы и признак NTP; вне Linux признак — False, без ошибки
snap = clock.snapshot()
assert isinstance(snap["unix_ns"], int) and abs(snap["unix_ns"] - time.time_ns()) < 1_000_000_000, snap
assert isinstance(snap["synced"], bool)

# С кем сверяться: адрес мастера из флагов ядра; плата с ролью мастера и без адреса — ни с кем
with tempfile.TemporaryDirectory(prefix="clock-check-") as folder:
    root = Path(folder)
    defaults = root / "media-center"
    cfg = Config(opt_dir=root / "opt", mc_defaults=defaults, state_dir=root / "state")
    cfg.state_dir.mkdir()
    minion = Minion(cfg)
    board = serve(minion.routes(), "127.0.0.1", 0)
    threading.Thread(target=board.serve_forever, daemon=True).start()
    follower.port = board.server_address[1]
    synced["local"] = False
    offsets["local"] = -DAY
    # Служба платы отдаёт настоящие часы: исполнитель, отстающий на сутки, встаёт на них
    assert abs(follower.check() - DAY) < 1_000_000_000 and abs(offsets["local"]) < 1_000_000_000, offsets
    board.shutdown()
    board.server_close()
    defaults.write_text('MC_ARGS="--rest-port=7777 --detection-ip=192.168.1.102 --gateway-ip=192.168.1.102"\n', encoding="utf-8")
    assert Minion.clock_master(minion) == "192.168.1.102"
    (root / "opt" / "varan-master").mkdir(parents=True)
    (root / "opt" / "varan-master" / ".env").write_text("TAG=t\n", encoding="utf-8")
    assert Minion.clock_master(minion) is None
    (root / "opt" / "varan-master" / ".env").unlink()
    defaults.write_text('MC_ARGS="--detection-ip=127.0.0.1"\n', encoding="utf-8")
    assert Minion.clock_master(minion) is None
    defaults.unlink()
    assert Minion.clock_master(minion) is None

print("clock-check: OK")
