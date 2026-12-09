# B2: агент (remote-agent, настоящий код) и сервер в одном процессе — заявка, карточка, привязка, отключение, удаление,
# второе соединение ключа, сигнал «на связи», снимки и неполадки, адреса сервера, подпись и сроки рукопожатия

import asyncio
import base64
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx
import websockets

BACKEND = Path(__file__).resolve().parent.parent
AGENT = BACKEND.parent.parent / "remote-agent"
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(AGENT))

from monitor import agents as agents_module, config, fleet as fleet_module, front as front_module, server as server_module  # noqa: E402
from app import keys, link as link_module, report, session as session_module, tunnel as agent_tunnel  # noqa: E402

PASSWORD = "first-admin-pass-1"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def board_answers(series="РСМ-2000", serial="0187", board_online=True, disk_used=940) -> dict:
    # Ответы локальных служб мастера в виде, снятом с .102; заполнение диска — из пула хранилища платы
    board = {"id": "board-1", "ip": "192.168.1.102", "name": "Главное устройство", "modules": ["birdview", "neural"],
             "status": "online" if board_online else "offline",
             "telemetry": {"hostname": "orangepi5", "disks": [{"label": "storage", "total_bytes": 1000, "free_bytes": 900}]}}
    pool = {"volumes": [{"id": "internal", "internal": True, "name": "Внутренний", "enabled": True, "state": "online", "writing": True,
                         "total_bytes": 1000, "used_bytes": disk_used}], "summary": {"state": "ok"}}
    return {
        "pools": {"board-1": pool} if board_online else {},
        "runtime": {"summary": {"state": "ok", "problems": []}},
        "devices": {"devices": [board]},
        "cameras": {"data": {"cameras": {"camera_1": {"display_name": "Передняя левая", "streams": {"stream_1": {"status": 3}}},
                                         "camera_2": {"display_name": "Задняя правая", "streams": {"stream_1": {"status": 1}}}}}},
        "card": {"series": series, "serial": serial, "imei": "", "tz_offset_min": 180},
        "profiles": {"active": "rsm", "profiles": [{"id": "rsm", "name": "РСМ-2000 базовый", "version_id": 7, "versions": [{"id": 7, "number": 14}], "changes": 2}]},
        "status": {"devices": [{"device_id": "gateway", "place": "gateway", "state": "ok"}]},
        "time": {"gps": {"lat": 57.8891, "lon": 34.0612, "valid": True}, "source": {"gps": "can"}},
        "update": {"system": {"version": "2026-11-20-1430-a81b3f0"}, "rollout": {"phase": "done", "target": "2026-11-20-1430-a81b3f0"}, "last_error": None},
        "summary": {"total": 17},
        "last": {"detections": [{"started_at": 1795926145689, "class_name": "Человек", "camera_id": "camera_1"}]},
    }


class FakeSources(report.Sources):
    # Источники агента: подставные ответы, запись опросов (полный или только для заявки) и вызовов PUT мастера
    answers: dict = {}
    puts: list = []
    gathers: list = []
    # Опрос агента ждёт разрешения: заявка видна раньше его сведений, без зависимости от скорости планировщика
    hold: dict = {}

    async def gather(self, full: bool = True, tz_offset_min=None) -> dict:
        FakeSources.gathers.append((str(self.data), full))
        gate = FakeSources.hold.get(str(self.data))
        if gate is not None:
            await gate.wait()
        answers = dict(FakeSources.answers.get(str(self.data), board_answers()))
        if not full:
            for name in ("status", "runtime", "summary", "last", "pools"):
                answers.pop(name, None)
        return answers

    async def call(self, method, url, body=None, admin=False):
        FakeSources.puts.append((str(self.data), method, url, body))
        return {}


async def until(condition, timeout=10.0, what=""):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = condition()
        if asyncio.iscoroutine(value):
            value = await value
        if value:
            return value
        await asyncio.sleep(0.1)
    raise AssertionError(f"timed out waiting for {what}")


def agent_dir(root: Path, name: str, port: int, ca_pem: bytes) -> Path:
    data = root / name
    data.mkdir()
    (data / "remote.json").write_text(json.dumps({"enabled": True, "servers": [
        {"address": f"127.0.0.1:{port}", "source": "manual", "enabled": True}]}), encoding="utf-8")
    (data / "remote-ca.pem").write_bytes(ca_pem)
    return data


def start_agent(data: Path) -> tuple[link_module.Link, asyncio.Task]:
    key = keys.MachineKey(data / "remote-key.pem")
    key.load_or_create()
    link = link_module.Link(data, key)
    return link, asyncio.create_task(link.run())


async def stop_agent(task: asyncio.Task) -> None:
    task.cancel()
    try:
        await task
    except BaseException:
        pass


async def raw_agent(port: int, context: ssl.SSLContext, key: keys.MachineKey, sign: bool = True, silent: bool = False):
    # Агент протокола без своей логики: рукопожатие, затем молчание или закрытие
    ws = await websockets.connect(f"wss://127.0.0.1:{port}/agent", ssl=context)
    got: asyncio.Queue = asyncio.Queue()

    async def on_ctl(message):
        await got.put(message)
    mux = agent_tunnel.Mux(ws, server_side=False, on_ctl=on_ctl)
    reader = asyncio.create_task(mux.run())
    hello = await asyncio.wait_for(got.get(), 5)
    nonce = base64.b64decode(hello["nonce"])
    signature = key.sign(nonce + hello["server_fp"].encode() + b"rjd-remote-v1") if sign else b"\0" * 64
    mux.send_ctl({"t": "auth", "v": 1, "key": base64.b64encode(key.public_raw).decode(), "sig": base64.b64encode(signature).decode()})
    answer = await asyncio.wait_for(got.get(), 5)
    return ws, mux, reader, answer


async def scenario(root: Path, env: dict, ports: dict) -> None:
    data = Path(env["MONITOR_DATA"])
    ca_pem = (data / "ca.pem").read_bytes()
    context = ssl.create_default_context(cafile=str(data / "ca.pem"))
    monitor = server_module.Monitor(config.load())
    server_task = asyncio.create_task(monitor.run())
    base = f"https://127.0.0.1:{ports['portal']}"
    await until(lambda: socket.socket().connect_ex(("127.0.0.1", ports["portal"])) == 0, what="portal port")
    # Портал при домене отвечает только по имени домена; cookie домена передаётся вручную
    host = f"monitor.test:{ports['portal']}"
    portal = httpx.AsyncClient(base_url=base, verify=str(data / "ca.pem"), headers={"origin": f"https://{host}", "host": host}, timeout=10)
    login = await portal.post("/_monitor/api/login", json={"login": "admin", "password": PASSWORD})
    assert login.status_code == 200, login.text
    portal.headers["cookie"] = login.headers["set-cookie"].split(";", 1)[0]

    async def requests():
        return (await portal.get("/_monitor/api/requests")).json()["requests"]

    async def machines():
        return (await portal.get("/_monitor/api/machines")).json()["machines"]

    # Агент 1 включён: заявка появляется при подключении, сведения из карточки машины — следом, агент «ждёт подтверждения»
    first_dir = agent_dir(root, "agent1", ports["agents"], ca_pem)
    FakeSources.hold[str(first_dir)] = asyncio.Event()
    link1, task1 = start_agent(first_dir)
    early = await until(lambda: requests(), what="request")
    assert early[0]["identity"].get("machine", {}).get("serial", "") == "", early
    FakeSources.hold.pop(str(first_dir)).set()

    async def described():
        return [r for r in await requests() if r["key_fp"] == link1.key.fingerprint and r["identity"]["machine"]["serial"] == "0187"]
    pending = await until(described, what="request identity")
    request = pending[0]
    assert request["name"] == "РСМ-2000 №0187" and request["online"] and request["state"] == "wait", request
    assert request["key_fp"] == link1.key.fingerprint and request["suggested_host"] == "rsm2000-0187", request
    assert request["identity"]["position"]["lat"] == 57.8891 and request["identity"]["profile"]["version"] == 14
    await until(lambda: link1.status["state"] == "wait", what="agent wait")
    assert link1.status["sent"]["machine"]["serial"] == "0187"
    # В ожидании подтверждения агент опрашивает только источники сведений
    assert {full for data, full in FakeSources.gathers if data == str(first_dir)} == {False}, FakeSources.gathers
    # Адреса сервера приходят агенту и уходят мастеру
    await until(lambda: any(p[2].endswith("/api/remote/server-rows") and p[0] == str(first_dir) for p in FakeSources.puts), what="server rows")
    rows_put = next(p for p in FakeSources.puts if p[2].endswith("/api/remote/server-rows"))
    assert rows_put[3] == {"addresses": ["monitor-a.test:10443", "monitor-b.test:10443"]}, rows_put
    # Второе соединение с тем же ключом — отказ и тревога, первое не тронуто
    twin_dir = root / "twin"
    shutil.copytree(first_dir, twin_dir)
    link_twin, task_twin = start_agent(twin_dir)
    await until(lambda: link_twin.status["state"] == "rejected", what="duplicate rejected")
    await stop_agent(task_twin)
    audit = (await portal.get("/_monitor/api/audit")).json()["items"]
    assert any(item["action"] == "key_duplicate" for item in audit), audit
    assert link1.status["state"] == "wait"
    # Заведение карточки: агент на связи с именем карточки, машина «на связи», снимок и неполадки
    stale = await portal.post(f"/_monitor/api/requests/{request['id']}/accept", json={"key_fp": "SHA256:other", "org": "", "note": "", "host_name": "x"})
    assert stale.status_code == 409, stale.text
    accepted = await portal.post(f"/_monitor/api/requests/{request['id']}/accept",
                                 json={"key_fp": request["key_fp"], "org": "ПМС-12", "note": "", "host_name": "rsm2000-0187"})
    assert accepted.status_code == 200, accepted.text
    machine_id = accepted.json()["machine"]["id"]
    await until(lambda: link1.status["state"] == "on", what="agent on")
    await until(lambda: (str(first_dir), True) in FakeSources.gathers, timeout=3, what="full report after the card")
    assert link1.status["card"]["name"] == "РСМ-2000 №0187" and link1.status["card"]["url"] == "https://rsm2000-0187.monitor.test:18443/"
    assert await requests() == []
    found = await until(lambda: machines(), what="machine")
    assert found[0]["state"] == "on" and found[0]["org"] == "ПМС-12"
    await until(lambda: link1.status["rtt_ms"] is not None, what="rtt")
    machine = None
    for _ in range(50):
        machine = (await portal.get(f"/_monitor/api/machines/{machine_id}")).json()["machine"]
        if machine["snapshot"]:
            break
        await asyncio.sleep(0.2)
    assert machine["snapshot"]["detections"]["day"] == 17 and machine["snapshot"]["version"] == "2026-11-20-1430-a81b3f0", machine["snapshot"]
    problems = [p["t"] for p in machine["problems"]]
    assert problems == ["нет видеопотока: «Задняя правая»", "диск 94 %", "профиль изменён после v14"], problems
    assert machine["connected_at"]

    async def card_rtt():
        return (await portal.get(f"/_monitor/api/machines/{machine_id}")).json()["machine"]["rtt_ms"] is not None
    await until(card_rtt, what="rtt on the card")
    # Снимок при изменении: плата пропала — критичная неполадка
    FakeSources.answers[str(first_dir)] = board_answers(board_online=False)
    await until(lambda: _has_problem(portal, machine_id, "плата «Главное устройство» не на связи"), what="board problem")
    # Правка карточки доходит до агента
    assert (await portal.patch(f"/_monitor/api/machines/{machine_id}", json={"org": "ПМС-56"})).status_code == 200
    await until(lambda: (link1.status.get("card") or {}).get("org") == "ПМС-56", what="card update")
    taken = await portal.patch(f"/_monitor/api/machines/{machine_id}", json={"host_name": "Bad Name"})
    assert taken.status_code == 400
    # Отключение: агент «отключён на сервере», машина «отключена»; включение — снова на связи после повтора
    assert (await portal.post(f"/_monitor/api/machines/{machine_id}/disable")).status_code == 200
    await until(lambda: link1.status["state"] == "disabled", what="agent disabled")
    assert (await machines())[0]["state"] == "disabled"
    assert (await portal.post(f"/_monitor/api/machines/{machine_id}/enable")).status_code == 200
    link1.wake()
    await until(lambda: link1.status["state"] == "on", what="agent on after enable")
    # Новый ключ у той же машины: заявка, привязка к карточке — старый ключ отозван, связь по новому
    second_dir = root / "agent1-newkey"
    shutil.copytree(first_dir, second_dir)
    (second_dir / "remote-key.pem").unlink()
    await stop_agent(task1)
    link2, task2 = start_agent(second_dir)
    async def bound_request():
        return [r for r in await requests() if r["key_fp"] == link2.key.fingerprint and r["match"]]
    newer = await until(bound_request, what="request of the new key")
    assert newer[0]["match"] == {"id": machine_id, "name": "РСМ-2000 №0187"}, newer
    assert (await portal.post(f"/_monitor/api/requests/{newer[0]['id']}/bind", json={"key_fp": newer[0]["key_fp"], "machine_id": machine_id,
                                                                                          "machine_key_fp": link1.key.fingerprint})).status_code == 200
    await until(lambda: link2.status["state"] == "on", what="bound key on")
    assert (await portal.get(f"/_monitor/api/machines/{machine_id}")).json()["machine"]["key_fp"] == link2.key.fingerprint
    # Прежний ключ после привязки — новая заявка, не карточка
    link_old, task_old = start_agent(first_dir)

    async def old_key_request():
        return [r for r in await requests() if r["key_fp"] == link_old.key.fingerprint]
    stale = await until(old_key_request, what="old key request")
    # Отклонение заявки: агент «отключён», заявка скрыта у агента; возврат — снова ждёт
    assert (await portal.post(f"/_monitor/api/requests/{stale[0]['id']}/reject", json={"key_fp": "SHA256:other"})).status_code == 409
    assert (await portal.post(f"/_monitor/api/requests/{stale[0]['id']}/reject", json={"key_fp": stale[0]["key_fp"]})).status_code == 200
    await until(lambda: link_old.status["state"] == "disabled", what="rejected request disabled")
    assert (await portal.post(f"/_monitor/api/requests/{stale[0]['id']}/restore", json={"key_fp": stale[0]["key_fp"]})).status_code == 200
    link_old.wake()
    await until(lambda: link_old.status["state"] == "wait", what="restored request waits")
    await stop_agent(task_old)
    # Удаление карточки: связь рвётся, агент снова приходит заявкой
    assert (await portal.delete(f"/_monitor/api/machines/{machine_id}")).status_code == 200
    await until(lambda: link2.status["state"] == "wait", timeout=15, what="deleted card becomes request")
    await stop_agent(task2)
    # Подпись не тем ключом — отказ; рукопожатие без auth — закрытие по сроку
    stranger = keys.MachineKey(root / "stranger.pem")
    stranger.load_or_create()
    ws, mux, reader, answer = await raw_agent(ports["agents"], context, stranger, sign=False)
    assert answer == {"t": "reject", "reason": "auth"}, answer
    await ws.close()
    ws = await websockets.connect(f"wss://127.0.0.1:{ports['agents']}/agent", ssl=context)
    started = time.monotonic()
    try:
        while True:
            await asyncio.wait_for(ws.recv(), 5)
    except websockets.ConnectionClosed:
        pass
    assert time.monotonic() - started < 3, "auth timeout"
    # Молчащий агент: «нет связи» по сроку сигнала, соединение закрыто сервером
    silent_dir = agent_dir(root, "silent", ports["agents"], ca_pem)
    quiet = keys.MachineKey(silent_dir / "remote-key.pem")
    quiet.load_or_create()
    ws, mux, reader, answer = await raw_agent(ports["agents"], context, quiet)
    assert answer["t"] == "welcome" and answer["state"] == "wait"
    await until(lambda: reader.done(), timeout=8, what="silent agent dropped")
    assert not [r for r in await requests() if r["key_fp"] == quiet.fingerprint and r["online"]]
    # Плата перезагрузилась: прежнее соединение ключа ещё числится на связи, но не отвечает на ping — новое принимается
    # после проверки (раньше срока сигнала), без отказа и без тревоги второго соединения
    reboot = keys.MachineKey(root / "reboot.pem")
    reboot.load_or_create()
    ws_old, _, reader_old, answer = await raw_agent(ports["agents"], context, reboot)
    assert answer["t"] == "welcome", answer
    ws_old.transport.pause_reading()
    started = time.monotonic()
    ws_new, _, reader_new, answer = await raw_agent(ports["agents"], context, reboot)
    assert answer["t"] == "welcome" and answer["state"] == "wait", answer
    assert time.monotonic() - started < fleet_module.ONLINE_MS / 1000 - 0.5, "replaced by the probe, not by the heartbeat expiry"
    duplicates = (await portal.get("/_monitor/api/audit?action=key_duplicate")).json()["items"]
    assert not [item for item in duplicates if item["details"].get("key") == reboot.fingerprint], duplicates
    for ws, reader in ((ws_new, reader_new), (ws_old, reader_old)):
        reader.cancel()
        ws.transport.abort()
    # События портала: SSE отдаёт hello и изменения
    async with portal.stream("GET", "/_monitor/api/events") as events:
        lines = events.aiter_lines()
        assert await asyncio.wait_for(lines.__anext__(), 5) == "event: hello"
        link3, task3 = start_agent(agent_dir(root, "agent3", ports["agents"], ca_pem))
        seen = []
        while not any("changed" in line for line in seen):
            seen.append(await asyncio.wait_for(lines.__anext__(), 10))
        await stop_agent(task3)
    await portal.aclose()
    server_task.cancel()
    try:
        await server_task
    except BaseException:
        pass


async def _has_problem(portal, machine_id, text):
    machine = (await portal.get(f"/_monitor/api/machines/{machine_id}")).json()["machine"]
    return any(p["t"] == text for p in machine["problems"])


def main() -> None:
    # Сроки сжаты: сигнал «на связи», снимки, проверка молчания, рукопожатие
    session_module.HEARTBEAT_S = 0.5
    session_module.REPORT_S = 0.3
    session_module.SNAPSHOT_EVERY_S = 1
    link_module.DISABLED_RETRY_S = 60
    fleet_module.ONLINE_MS = 3000
    agents_module.AUTH_TIMEOUT_S = 1
    agents_module.EXPIRE_CHECK_S = 0.5
    agents_module.PROBE_S = 1
    report.Sources = FakeSources
    session_module.report.Sources = FakeSources
    with tempfile.TemporaryDirectory(prefix="b2-check-", ignore_cleanup_errors=True) as folder:
        root = Path(folder)
        ports = {"agents": free_port(), "portal": free_port(), "internal": free_port()}
        static = root / "static"
        static.mkdir()
        (static / "index.html").write_text("portal", encoding="utf-8")
        env = {"MONITOR_DATA": str(root / "data"), "MONITOR_STATIC": str(static), "MONITOR_BIND": "127.0.0.1",
               "MONITOR_AGENTS_PORT": str(ports["agents"]), "MONITOR_PORTAL_PORT": str(ports["portal"]),
               "MONITOR_INTERNAL_PORT": str(ports["internal"]), "MONITOR_ADVERTISE": "monitor-a.test:10443,monitor-b.test:10443",
               "MONITOR_PUBLIC_PORTAL_PORT": "18443", "MONITOR_LOG": "WARNING"}
        os.environ.update(env)
        done = subprocess.run([sys.executable, "-m", "monitor", "init", "--domain", "monitor.test", "--ip", "127.0.0.1",
                               "--admin", "admin", "--password-stdin"], cwd=BACKEND, env={**os.environ, "PYTHONPATH": str(BACKEND)},
                              input=PASSWORD + "\n", capture_output=True, text=True, timeout=60)
        assert done.returncode == 0, done.stderr
        asyncio.run(scenario(root, env, ports))
    print("b2-check: OK")


if __name__ == "__main__":
    main()
