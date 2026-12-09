# B5: видео через сервер — список ICE агенту (после принятия карточки, продление, пустой без адреса coturn), remote-ice.json
# агента (запись, отказ неверному, уборка при отключении карточки), ретранслятор мастера (TCP агента → поток turn → coturn),
# допуск потоков агента сервером, ответ входного прокси на /api/remote/ice, конфиг coturn. Сервер и настоящий агент в одном
# процессе, coturn подставной (эхо по TCP). Каждое ожидание ограничено сроком

import asyncio
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx

BACKEND = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("b2check", BACKEND / "tests" / "b2-check.py")
b2 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b2)

from monitor import agents as agents_module, config, ice as ice_module, server as server_module, turn  # noqa: E402
from monitor.config import Settings  # noqa: E402
from app import ice as agent_ice, report, session as session_module  # noqa: E402

STEP_S = 15
SCENARIO_S = 240
TURN_HOST = "turn.test"


def check_render(root: Path) -> None:
    # Исключение из запрета частных сетей — только relay-адрес coturn: заданный (за NAT), иначе внешний, иначе адреса сервера
    # без loopback. Адрес управления и адрес сертификата сами по себе разрешений не дают
    def allowed(**fields) -> tuple[list[str], list[str]]:
        settings = Settings(data_dir=root, static_dir=root, bind="", agents_port=1, portal_port=2, internal_port=3,
                            ips=["192.0.2.10", "10.9.9.9", "127.0.0.1", "::1"], **fields)
        lines = turn.render(settings).read_text(encoding="utf-8").splitlines()
        return ([line for line in lines if line.startswith("allowed-peer-ip=")],
                [line for line in lines if line.startswith(("external-ip=", "relay-ip="))])
    assert allowed(turn_external_ip="198.51.100.7", turn_relay_ip="172.30.77.3") == (
        ["allowed-peer-ip=172.30.77.3"], ["relay-ip=172.30.77.3", "external-ip=198.51.100.7/172.30.77.3"])
    assert allowed(turn_external_ip="198.51.100.7") == (["allowed-peer-ip=198.51.100.7"], ["external-ip=198.51.100.7"])
    # Без relay- и внешнего адреса исключений нет: адрес управления 10.9.9.9 не открывается ретранслятору
    assert allowed() == ([], [])
    # Порт и UDP-диапазон relay — из настроек (coturn рядом с другим coturn на том же хосте); по умолчанию прежние
    def ports(**fields) -> list[str]:
        settings = Settings(data_dir=root, static_dir=root, bind="", agents_port=1, portal_port=2, internal_port=3, **fields)
        return [line for line in turn.render(settings).read_text(encoding="utf-8").splitlines()
                if line.startswith(("listening-port=", "min-port=", "max-port="))]
    assert ports() == ["listening-port=3478", "min-port=49160", "max-port=49200"]
    assert ports(turn_port=3479, turn_relay_ports=(49400, 49440)) == ["listening-port=3479", "min-port=49400", "max-port=49440"]
    saved = {name: os.environ.pop(name, None) for name in ("MONITOR_TURN_PORT", "MONITOR_TURN_RELAY_PORTS", "MONITOR_TURN_UPSTREAM", "MONITOR_DATA")}
    try:
        os.environ.update(MONITOR_DATA=str(root), MONITOR_TURN_PORT="3479", MONITOR_TURN_RELAY_PORTS="49400-49440")
        loaded = config.load()
        assert (loaded.turn_relay_ports, loaded.turn_upstream) == ((49400, 49440), ("127.0.0.1", 3479)), loaded
        for bad in ("49440-49400", "49400", "a-b", "0-10"):
            os.environ["MONITOR_TURN_RELAY_PORTS"] = bad
            try:
                config.load()
                raise AssertionError(f"relay ports {bad!r} accepted")
            except SystemExit:
                pass
    finally:
        for name, value in saved.items():
            os.environ.pop(name, None)
            if value is not None:
                os.environ[name] = value
    settings = Settings(data_dir=root, static_dir=root, bind="", agents_port=1, portal_port=2, internal_port=3, ips=["192.0.2.10"])
    # Учётные данные машины по недельным окнам и ключу: в одном окне с тем же ключом — та же подпись (переподключение не
    # меняет ревизию пакетов плат), другой ключ — другая; срок 28–35 суток, новые — с началом следующего окна
    start = (int(time.time()) // ice_module.WINDOW_S) * ice_module.WINDOW_S
    message, renew_at = ice_module.machine_message(settings, 5, "SHA256:aa", start + 10)
    assert ice_module.machine_message(settings, 5, "SHA256:aa", start + ice_module.WINDOW_S - 10) == (message, renew_at)
    rebound, _ = ice_module.machine_message(settings, 5, "SHA256:bb", start + 10)
    assert rebound["ice_servers"][0]["credential"] != message["ice_servers"][0]["credential"], "new key kept the TURN password"
    assert 28 * 86400 < message["expires"] - (start + 10) <= 35 * 86400 and renew_at == start + ice_module.WINDOW_S, message
    following, _ = ice_module.machine_message(settings, 5, "SHA256:aa", renew_at)
    assert following["expires"] == message["expires"] + ice_module.WINDOW_S and following["ice_servers"] != message["ice_servers"]
    # Адрес coturn — имя или IP, IPv6 разбирается: неверный не доходит ни до плат, ни до браузера
    for value, expected in (("[fd00::1]", "fd00::1"), ("FD00:0::1", "fd00::1"), ("turn.example.ru", "turn.example.ru"),
                            ("192.0.2.7", "192.0.2.7"), ("", "")):
        assert config._host(value) == expected, value
    for value in ("fd00:::1", "bad_host", "-a.example", "a..b", "[fd00::1", "x" * 64 + ".ru"):
        try:
            config._host(value)
            raise AssertionError(f"TURN host {value!r} accepted")
        except SystemExit:
            pass
    # Секрет coturn не читается — ошибка, а не новый секрет, разошедшийся бы с загруженным в coturn
    broken = root / "broken-secret"
    (broken / turn.SECRET_FILE).mkdir(parents=True)
    try:
        turn.secret(broken)
        raise AssertionError("unreadable TURN secret was replaced")
    except OSError:
        pass
    assert (broken / turn.SECRET_FILE).is_dir()
    assert ice_module.due(time.time() - 1) and not ice_module.due(time.time() + 60)
    browser = ice_module.browser_answer(settings, 5)
    assert browser["relay_only"] is True and 11.9 * 3600 < browser["expires"] - time.time() <= 12 * 3600, browser
    assert all(row["username"].endswith(":b5") for row in browser["ice_servers"])
    # Адрес coturn не известен: агенту — пустой список, повторять не нужно
    bare = Settings(data_dir=root, static_dir=root, bind="", agents_port=1, portal_port=2, internal_port=3, ips=["127.0.0.1"])
    message, renew_at = ice_module.machine_message(bare, 5, "SHA256:aa")
    assert message == {"t": "ice", "ice_servers": [], "expires": None} and renew_at == ice_module.NEVER, message


def check_renew_isolated(root: Path) -> None:
    # Сбой выдачи одной машине не мешает другим; сбой проверки сигналов не останавливает ни продление, ни следующие такты
    sent, ticks = [], []

    class Conn:
        def __init__(self, machine_id):
            self.machine_id, self.ice_machine, self.ice_renew_at, self.fp = machine_id, None, 0.0, f"SHA256:{machine_id}"

        def send(self, message, key=None):
            sent.append(self.machine_id)

    class Fleet:
        live = {"a": Conn(1), "b": Conn(2)}

        def expire(self):
            ticks.append("expire")
            raise OSError("database is locked")

    settings = Settings(data_dir=root, static_dir=root, bind="", agents_port=1, portal_port=2, internal_port=3, ips=["192.0.2.10"])
    agents = agents_module.Agents(settings, Fleet())
    real = ice_module.machine_message
    attempts = []

    def broken(settings, machine_id, key_fp, now=None, hosts=None):
        attempts.append(machine_id)
        if machine_id == 1:
            raise OSError("turn-secret is unreadable")
        return real(settings, machine_id, key_fp, now, hosts)
    ice_module.machine_message = broken
    try:
        agents.renew_ice()
        assert sent == [2] and Fleet.live["a"].ice_machine is None, sent

        async def loop():
            task = asyncio.create_task(agents._expire_loop())
            await asyncio.sleep(agents_module.EXPIRE_CHECK_S * 3.5)
            task.cancel()
        asyncio.run(loop())
    finally:
        ice_module.machine_message = real
    # Такты идут, несмотря на сбой проверки сигналов; выдача машине 1 повторяется на каждом
    assert len(ticks) >= 3 and attempts.count(1) >= len(ticks) and sent == [2], (ticks, attempts, sent)


def check_agent_ice(root: Path) -> None:
    # Агент берёт только список по грамматике мастера: неверный, просроченный или длинный не принимается
    data = root / "apply"
    data.mkdir()
    good = {"urls": "turn:turn.test:3478?transport=udp", "username": "1:m1", "credential": "c"}
    later = int(time.time()) + 3600
    assert agent_ice.parse({"ice_servers": [good], "expires": later}) == ([good], later)
    assert agent_ice.parse({"ice_servers": [{**good, "urls": "turn:[fd00::1]:3478?transport=tcp"}], "expires": later})
    for bad in ({"ice_servers": [{**good, "urls": "http://x"}], "expires": later},
                {"ice_servers": [{**good, "urls": "turn:turn.test:65536?transport=udp"}], "expires": later},
                {"ice_servers": [{**good, "urls": "turn:turn.test?transport=udp"}], "expires": later},
                {"ice_servers": [{**good, "urls": "turn:[zz::1]:3478?transport=udp"}], "expires": later},
                {"ice_servers": [{**good, "urls": "turn:a b:3478?transport=udp"}], "expires": later},
                {"ice_servers": [{**good, "username": ""}], "expires": later},
                {"ice_servers": [good], "expires": int(time.time()) - 1},
                {"ice_servers": [good], "expires": True},
                {"ice_servers": [good] * (agent_ice.ROWS_MAX + 1), "expires": later},
                {"ice_servers": "x", "expires": later}):
        assert agent_ice.parse(bad) is None, bad
    assert agent_ice.parse({"ice_servers": [], "expires": None}) == ([], None)
    # Файл: запись с портом ретранслятора; сбой файловой системы не бросает исключение (сеанс жив), запись и удаление
    # повторяются на следующей сверке
    path = data / agent_ice.ICE_FILE
    state = agent_ice.IceFile(data)
    state.set_servers([good], later)
    state.set_relay(3478)
    assert json.loads(path.read_text(encoding="utf-8")) == {"ice_servers": [good], "expires": later, "relay_port": 3478}
    assert agent_ice.IceFile(data).relay_port == 3478, "restart keeps the list"
    path.unlink()
    path.mkdir()
    (path / "x").write_text("x")
    state.set_relay(3479)
    state.clear()
    assert path.is_dir()
    (path / "x").unlink()
    path.rmdir()
    state.set_servers([good], later)
    assert json.loads(path.read_text(encoding="utf-8"))["relay_port"] == 3479
    path.unlink()
    path.mkdir()
    state.set_servers([good], later + 1)
    path.rmdir()
    state.sync()
    assert json.loads(path.read_text(encoding="utf-8"))["expires"] == later + 1, "failed write is repeated"
    state.clear()
    assert not path.exists()
    # Просроченный файл прежнего запуска убирается при первой сверке
    path.write_text(json.dumps({"ice_servers": [good], "expires": int(time.time()) - 5}), encoding="utf-8")
    agent_ice.IceFile(data).sync()
    assert not path.exists()
    # Ретранслятор — только для ЛВС машины и самой платы мастера
    for peer, lan in ((("192.168.1.5", 1), True), (("10.0.0.1", 1), True), (("127.0.0.1", 1), True),
                      (("::ffff:192.168.1.2", 1, 0, 0), True), (("fd00::5", 1, 0, 0), True), (("8.8.8.8", 1), False),
                      (("100.64.0.1", 1), False), (("0.0.0.0", 1), False), (None, False)):
        assert agent_ice.from_lan(peer) is lan, peer

    # Порт занят чужой службой: строки ретранслятора нет; свободный порт — есть
    async def bind():
        busy = await asyncio.start_server(lambda r, w: None, None, 0)
        port = busy.sockets[0].getsockname()[1]
        link = type("L", (), {"ice": agent_ice.IceFile(data), "data": data, "session": None, "status": {}})()
        relay = agent_ice.Relay(link)
        await relay._start(port)
        assert link.ice.relay_port is None and relay.server is None
        busy.close()
        await busy.wait_closed()
        await relay._start(port)
        assert link.ice.relay_port == port and relay.server is not None
        await relay.stop()
    asyncio.run(bind())


async def scenario(root: Path, ports: dict) -> None:
    data = Path(os.environ["MONITOR_DATA"])
    ca_pem = (data / "ca.pem").read_bytes()
    relayed = []

    async def fake_coturn(reader, writer):
        # coturn по TCP: эхо того, что пришло через ретранслятор мастера
        relayed.append(True)
        while chunk := await reader.read(65536):
            writer.write(chunk)
            await writer.drain()
        writer.close()
    coturn = await asyncio.start_server(fake_coturn, "127.0.0.1", ports["coturn"])
    monitor = server_module.Monitor(config.load())
    server_task = asyncio.create_task(monitor.run())
    await b2.until(lambda: __import__("socket").socket().connect_ex(("127.0.0.1", ports["portal"])) == 0, what="portal port")
    portal_host = f"monitor.test:{ports['portal']}"
    portal = httpx.AsyncClient(base_url=f"https://127.0.0.1:{ports['portal']}", verify=str(data / "ca.pem"),
                               headers={"origin": f"https://{portal_host}", "host": portal_host}, timeout=20)
    login = await portal.post("/_monitor/api/login", json={"login": "admin", "password": b2.PASSWORD})
    assert login.status_code == 200, login.text
    session_cookie = login.headers["set-cookie"].split(";", 1)[0]
    portal.headers["cookie"] = session_cookie

    agent_dir = b2.agent_dir(root, "agent", ports["agents"], ca_pem)
    settings_file = agent_dir / "remote.json"
    settings_file.write_text(json.dumps({**json.loads(settings_file.read_text(encoding="utf-8")), "relay_port": ports["relay"]}),
                             encoding="utf-8")
    ice_file = agent_dir / agent_ice.ICE_FILE
    link, task = b2.start_agent(agent_dir)
    relay_task = asyncio.create_task(agent_ice.Relay(link).run())

    async def relay_echo(payload: bytes):
        reader, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", ports["relay"]), STEP_S)
        try:
            writer.write(payload)
            await writer.drain()
            got = b""
            while len(got) < len(payload):
                chunk = await asyncio.wait_for(reader.read(65536), STEP_S)
                if not chunk:
                    break
                got += chunk
            return got
        finally:
            writer.close()

    # Заявка: списка ICE и ретранслятора нет
    async def waiting():
        return (await portal.get("/_monitor/api/requests")).json()["requests"]
    request = (await b2.until(waiting, timeout=20, what="request"))[0]
    await asyncio.sleep(agent_ice.RELAY_CHECK_S * 3)
    assert not ice_file.exists() and link.status["state"] == "wait"
    try:
        await asyncio.wait_for(asyncio.open_connection("127.0.0.1", ports["relay"]), 2)
        raise AssertionError("master relay listens before the card is accepted")
    except OSError:
        pass

    # Карточка принята: агент получает учётные данные машины на 30 суток и пишет их для мастера
    accepted = await portal.post(f"/_monitor/api/requests/{request['id']}/accept",
                                 json={"key_fp": request["key_fp"], "org": "", "note": "", "host_name": "m1"})
    machine_id = accepted.json()["machine"]["id"]
    await b2.until(ice_file.exists, timeout=STEP_S, what="remote-ice.json")
    written = json.loads(ice_file.read_text(encoding="utf-8"))
    rows = written["ice_servers"]
    assert [row["urls"] for row in rows] == [f"turn:{TURN_HOST}:3478?transport=udp", f"turn:{TURN_HOST}:3478?transport=tcp"], rows
    assert all(f":m{machine_id}k" in row["username"] and row["credential"] for row in rows), rows
    assert written["expires"] > time.time() + 28 * 86400, written
    # Порт ретранслятора в файле — после того, как агент занял его
    await b2.until(lambda: json.loads(ice_file.read_text(encoding="utf-8")).get("relay_port") == ports["relay"],
                   timeout=STEP_S, what="relay port in remote-ice.json")

    # Ретранслятор мастера: TCP агента → поток turn → coturn сервера и обратно
    await b2.until(lambda: link.session and link.session.state == "on", what="session on")
    blob = os.urandom(300 * 1024)
    assert await b2.until(lambda: relay_echo(blob), timeout=STEP_S, what="relay echo") == blob
    assert relayed

    # Поток агента к чему-то кроме turn сервер не допускает: до coturn он не доходит
    before = len(relayed)
    stream = link.session.mux.open({"kind": "tcp", "target": "entrance"})
    assert await asyncio.wait_for(stream.read(1024), STEP_S) == b"" and len(relayed) == before

    # Продление: окно выдачи сменилось — сервер сам выдаёт новые учётные данные на плановой проверке, агент их записывает
    first = json.loads(ice_file.read_text(encoding="utf-8"))
    real_due, real_window = ice_module.due, ice_module.WINDOW_S
    ice_module.due, ice_module.WINDOW_S = (lambda renew_at: True), 2
    try:
        await b2.until(lambda: json.loads(ice_file.read_text(encoding="utf-8"))["expires"] != first["expires"],
                       timeout=STEP_S, what="renewed remote-ice.json")
    finally:
        ice_module.due, ice_module.WINDOW_S = real_due, real_window
    renewed = json.loads(ice_file.read_text(encoding="utf-8"))
    assert renewed["ice_servers"][0]["credential"] != first["ice_servers"][0]["credential"] and renewed["relay_port"] == ports["relay"]

    # Браузер удалённого входа: список отвечает прокси (coturn сервера, учётные данные браузера, только relay), не машина
    machine_host = f"m1.monitor.test:{ports['portal']}"
    machine = httpx.AsyncClient(base_url=f"https://127.0.0.1:{ports['portal']}", verify=False, timeout=20,
                                headers={"host": machine_host, "cookie": session_cookie})
    answer = await machine.get("/api/remote/ice")
    body = answer.json()
    assert answer.status_code == 200 and answer.headers["content-type"] == "application/json", answer.headers
    assert answer.headers.get("x-monitor-machine") == str(machine_id) and body["relay_only"] is True, (answer.headers, body)
    assert [row["urls"] for row in body["ice_servers"]] == [row["urls"] for row in rows], body
    assert all(row["username"].endswith(f":b{machine_id}") for row in body["ice_servers"]), body
    assert body["expires"] > time.time() + 11 * 3600, body
    # Тот же ресурс в другом написании пути — тоже ответ прокси, а не машины
    for variant in ("/api//remote/./ice", "/api/remote/%69ce", "/api/remote/ice/", "/api/x/../remote/ice?v=2"):
        other = await machine.get(variant)
        assert other.status_code == 200 and other.json()["relay_only"] is True, (variant, other.status_code, other.text[:80])
    assert (await machine.get("/api/remote/ice", headers={"cookie": ""})).status_code == 401
    assert (await machine.post("/api/remote/ice", headers={"origin": f"https://{machine_host}"})).status_code == 502

    # Карточка отключена: учётные данные убраны, ретранслятор закрыт
    assert (await portal.post(f"/_monitor/api/machines/{machine_id}/disable")).status_code == 200
    await b2.until(lambda: not ice_file.exists(), timeout=STEP_S, what="remote-ice.json removed")

    async def relay_closed():
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", ports["relay"]), 2)
            writer.close()
            return False
        except OSError:
            return True
    await b2.until(relay_closed, timeout=STEP_S, what="relay closed")

    await machine.aclose()
    await portal.aclose()
    relay_task.cancel()
    await b2.stop_agent(task)
    await asyncio.gather(relay_task, return_exceptions=True)
    server_task.cancel()
    await asyncio.gather(server_task, return_exceptions=True)
    coturn.close()


def main() -> None:
    session_module.HEARTBEAT_S = 0.5
    session_module.REPORT_S = 0.3
    agents_module.EXPIRE_CHECK_S = 0.5
    agent_ice.RELAY_CHECK_S = 0.2
    report.Sources = b2.FakeSources
    session_module.report.Sources = b2.FakeSources
    with tempfile.TemporaryDirectory(prefix="b5-check-", ignore_cleanup_errors=True) as folder:
        root = Path(folder)
        check_render(root)
        check_agent_ice(root)
        check_renew_isolated(root)
        ports = {name: b2.free_port() for name in ("agents", "portal", "internal", "coturn", "relay")}
        static = root / "static"
        static.mkdir()
        (static / "index.html").write_text("portal", encoding="utf-8")
        env = {"MONITOR_DATA": str(root / "data"), "MONITOR_STATIC": str(static), "MONITOR_BIND": "127.0.0.1",
               "MONITOR_AGENTS_PORT": str(ports["agents"]), "MONITOR_PORTAL_PORT": str(ports["portal"]),
               "MONITOR_INTERNAL_PORT": str(ports["internal"]), "MONITOR_LOG": "WARNING",
               "MONITOR_TURN_HOST": TURN_HOST, "MONITOR_TURN_UPSTREAM": f"127.0.0.1:{ports['coturn']}",
               "MONITOR_TURN_TEMPLATE": str(BACKEND.parent / "coturn" / "turnserver.conf")}
        os.environ.update(env)
        done = subprocess.run([sys.executable, "-m", "monitor", "init", "--domain", "monitor.test", "--ip", "127.0.0.1",
                               "--admin", "admin", "--password-stdin"], cwd=BACKEND, env={**os.environ, "PYTHONPATH": str(BACKEND)},
                              input=b2.PASSWORD + "\n", capture_output=True, text=True, timeout=60)
        assert done.returncode == 0, done.stderr
        started = time.monotonic()
        asyncio.run(asyncio.wait_for(scenario(root, ports), SCENARIO_S))
    print(f"b5-check: OK ({time.monotonic() - started:.0f} s)")


if __name__ == "__main__":
    main()
