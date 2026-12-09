# Экран «Сеть» без сети: разбор адресов, найденные и добавленные строки в порядке приоритета, исключение, пределы,
# список ICE по адресам coturn, рассылка пула агентам на связи. Второе соединение ключа: прежнее без сигнала или без
# ответа на ping заменяется новым, живое — отказ

import asyncio
import json
import sys
import tempfile
import time
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

from monitor import agents as agents_module, ice  # noqa: E402
from monitor.config import Settings  # noqa: E402
from monitor.db import Database  # noqa: E402
from monitor.fleet import Conn, Fleet  # noqa: E402
from monitor.network import Network, NetworkError, parse  # noqa: E402

ADMIN = {"id": 1, "login": "admin"}
CORP, PUBLIC = "10.20.30.40", "203.0.113.7"


class FakeMux:
    def __init__(self, ws=None):
        self.ws = ws
        self.sent: list[dict] = []

    def send_ctl(self, message: dict, key=None) -> None:
        self.sent.append(message)


def settings_for(root: Path, **extra) -> Settings:
    base = dict(data_dir=root, static_dir=root, bind="", agents_port=10443, portal_port=8443, internal_port=8444,
                turn_port=3479, ips=[CORP, PUBLIC, "127.0.0.1"], advertise=[f"{CORP}:10443", f"{PUBLIC}:10443"])
    base.update(extra)
    return Settings(**base)


def parse_cases() -> None:
    for value, expected in (("host.example", ("host.example", None)), ("Host.Example.:8443", ("host.example", 8443)),
                            ("10.0.0.1", ("10.0.0.1", None)), ("10.0.0.1:3478", ("10.0.0.1", 3478)),
                            ("[fd00::1]:3478", ("fd00::1", 3478)), ("fd00::1", ("fd00::1", None)), ("[FD00::1]", ("fd00::1", None))):
        assert parse(value) == expected, (value, parse(value))
    for value in ("", "  ", "bad_host", "a..b", "h:0", "h:70000", "h:x", "[fd00::1", "[fd00::1]x", "-a.ru", None, 5):
        assert parse(value) is None, value


def network_cases(root: Path) -> None:
    db = Database(root / "network.db")
    db.migrate()
    net = Network(settings_for(root), db)
    # Без настроек — как раньше: найденные адреса по порядку; coturn теперь получает все адреса сервера, а не первый
    assert net.addresses() == [f"{CORP}:10443", f"{PUBLIC}:10443"], net.addresses()
    assert net.turn_hosts() == [(CORP, 3479), (PUBLIC, 3479)], net.turn_hosts()
    view = net.view()
    assert [r["source"] for r in view["turn"]["rows"]] == ["auto", "auto"] and view["turn"]["max"] == 4 and view["turn"]["port"] == 3479
    # Публичный выше корпоративного, свой адрес TURN с портом, корпоративный для машин исключён
    net.configure(ADMIN, {
        "agents": [{"address": f"{PUBLIC}:10443", "source": "auto"}, {"address": f"{CORP}:10443", "source": "auto", "excluded": True},
                   {"address": "fleet.example", "source": "manual"}],
        "turn": [{"address": PUBLIC, "source": "auto"}, {"address": "turn.example:443", "source": "manual"},
                 {"address": CORP, "source": "auto"}],
    })
    assert net.addresses() == [f"{PUBLIC}:10443", "fleet.example:10443"], net.addresses()
    assert net.turn_hosts() == [(PUBLIC, 3479), ("turn.example", 443), (CORP, 3479)], net.turn_hosts()
    audit = db.one("SELECT details_json FROM audit WHERE action='network'")
    assert json.loads(audit["details_json"])["turn"] == [PUBLIC, "turn.example:443", CORP], audit["details_json"]
    # Сервер узнал новый адрес — он встаёт в конец; пропавший найденный — убирается, добавленный вручную остаётся
    moved = Network(settings_for(root, ips=[PUBLIC, "198.51.100.9"], advertise=[f"{PUBLIC}:10443"]), db)
    assert moved.turn_hosts() == [(PUBLIC, 3479), ("turn.example", 443), ("198.51.100.9", 3479)], moved.turn_hosts()
    assert [r["address"] for r in moved.view()["agents"]["rows"]] == [f"{PUBLIC}:10443", "fleet.example"]
    # Отказы: не адрес, повтор (в том числе тот же адрес с портом по умолчанию), больше 4 включённых TURN, все выключены
    bad_cases = (
        {"agents": [{"address": "bad_host", "source": "manual"}], "turn": []},
        {"agents": [{"address": "a.example", "source": "manual"}, {"address": "A.example:10443", "source": "manual"}], "turn": []},
        {"agents": [], "turn": [{"address": f"t{i}.example", "source": "manual"} for i in range(5)]},
        {"agents": [{"address": f"{CORP}:10443", "source": "auto", "excluded": True},
                    {"address": f"{PUBLIC}:10443", "source": "auto", "excluded": True}], "turn": []},
    )
    for bad in bad_cases:
        try:
            net.configure(ADMIN, bad)
            raise AssertionError(f"accepted {bad}")
        except NetworkError:
            pass
    assert net.turn_hosts() == [(PUBLIC, 3479), ("turn.example", 443), (CORP, 3479)], "refused form changed the settings"
    # Список ICE: по две строки на адрес в порядке приоритета, IPv6 в скобках
    (root / "turn-secret").write_text("s" * 64)
    rows = ice.servers(settings_for(root), "b1", int(time.time()) + 60, [(PUBLIC, 3479), ("fd00::1", 3478)])["ice_servers"]
    assert [r["urls"] for r in rows] == [f"turn:{PUBLIC}:3479?transport=udp", f"turn:{PUBLIC}:3479?transport=tcp",
                                         "turn:[fd00::1]:3478?transport=udp", "turn:[fd00::1]:3478?transport=tcp"], rows
    assert ice.servers(settings_for(root), "b1", 1, []) is None
    # Пул уходит машинам на связи сразу, список ICE — на ближайшей проверке
    fleet = Fleet(db, net.addresses())
    conn = Conn(fp="SHA256:aa", ip="1.1.1.1", mux=FakeMux(), close=lambda: None, connected_at=1, machine_id=3, ice_machine=3)
    fleet.live[conn.fp] = conn
    fleet.announce(["x.example:10443"])
    assert conn.mux.sent == [{"t": "servers", "addresses": ["x.example:10443"]}] and fleet.advertised == ["x.example:10443"]
    fleet.reissue_ice()
    assert conn.ice_machine is None
    db.close()


class FakeWs:
    def __init__(self, answers: bool):
        self.answers = answers

    async def ping(self):
        waiter = asyncio.get_running_loop().create_future()
        if self.answers:
            waiter.set_result(0.01)
        return waiter


async def probe_cases() -> None:
    agents_module.PROBE_S = 0.3

    def conn(ws, silent_s: float = 0.0) -> Conn:
        c = Conn(fp="SHA256:bb", ip="1.1.1.1", mux=FakeMux(ws), close=lambda: None, connected_at=1)
        c.last_beat = time.monotonic() - silent_s
        return c
    # Живое отвечает на ping — второе соединение получит отказ как раньше
    assert await agents_module.Agents.answers(conn(FakeWs(True)))
    # Плата перезагрузилась: прежнее соединение без ответа или давно без сигнала — его место займёт новое
    started = time.monotonic()
    assert not await agents_module.Agents.answers(conn(FakeWs(False)))
    assert time.monotonic() - started < 1, "probe must not outlive PROBE_S"
    assert not await agents_module.Agents.answers(conn(FakeWs(True), silent_s=agents_module.SILENT_S + 1))


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="network-check-", ignore_cleanup_errors=True) as folder:
        root = Path(folder)
        parse_cases()
        network_cases(root)
        asyncio.run(probe_cases())
    print("network-check: OK")


if __name__ == "__main__":
    main()
