# Самопроверка логики приложения установки без плат: python checks/core-check.py из каталога installer
from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import sys
import tempfile
import time
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.pop("RJD_BOARD_PASSWORD", None)

from app import releases, vault  # noqa: E402
from app.discovery import group  # noqa: E402
from app.jobs import Fail, Job, Jobs, Sub  # noqa: E402
from app.master import mint_token, multipart  # noqa: E402
from app.ops import network  # noqa: E402
from app.ops.check import render  # noqa: E402
from app.ops.package import mc_args  # noqa: E402
from app.usb import Usb, describe_profile  # noqa: E402

FAILED = []


def expect(name: str, ok: bool, detail: object = "") -> None:
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else f": {detail}"))
    if not ok:
        FAILED.append(name)


def release(tag: str, base: str = "", number: str = "") -> releases.ReleaseFile:
    return releases.ReleaseFile(Path(f"{tag}-{base or 'full'}.tar"), tag, base, number, 100, {"parts": [], "images": {}})


def check_releases() -> None:
    old, mid, new = "2026-11-07-1616-59abe39", "2026-12-03-1905-979f0c7", "2026-12-04-0059-0d859fd"
    expect("release_key orders by date", releases.release_key(old) < releases.release_key(mid) < releases.release_key(new))
    files = sorted([release(new, mid, "1.0.1"), release(mid, "", "1.0.0")], key=lambda f: releases.release_key(f.tag), reverse=True)
    expect("delta fits boards on base", releases.pick(files, [mid, mid]).tag == new)
    expect("delta fits boards newer than base", releases.pick(files, [new]).tag == new)
    expect("no file for older boards without full", releases.pick(files, [old]) is None)
    expect("no file for new boards without base images", releases.pick(files, [None], loaded=set()) is None)
    expect("delta for new boards with base images", releases.pick(files, [None], loaded={mid}).tag == new)
    with_full = files + [release(new, "", "1.0.1")]
    expect("full file of latest when delta does not fit", releases.pick(with_full, [old]).full)
    expect("label uses number", releases.release_label(new, "1.0.1") == "1.0.1")
    expect("dirty number trimmed", releases.release_label(new, "1.0.0-dirty") == "1.0.0")
    expect("bound since 1.0.0", releases.is_bound(new, "1.0.0") and not releases.is_bound(old, ""))


def board(ip: str, roles: list[str], owner: str | None = None, master_ip: str | None = None, number: str = "1.0.1") -> dict:
    status = {"roles": roles, "versions": {r: "2026-12-04-0059-0d859fd" for r in roles}, "numbers": {r: number for r in roles},
              "owner": {"id": owner, "name": ""} if owner else None, "master_ip": master_ip, "disk": {"free": 1, "total": 2}}
    return {"ip": ip, "first_seen": time.time() - 100, "status": status, "hardware": {"model": "RK3588 OPi 5 Max", "supported": True}}


def check_group() -> None:
    boards = [
        board("192.168.1.51", ["master", "minion"], "m1", "127.0.0.1"),
        board("192.168.1.52", ["minion"], "m1", "192.168.1.51"),
        board("192.168.1.53", ["minion"], None, "192.168.1.51"),
        board("192.168.1.60", []),
        board("192.168.1.70", ["minion"], "gone", "192.168.1.99"),
    ]
    legacy = board("192.168.1.80", ["master", "minion"], number="")
    legacy["status"].pop("owner")
    groups = group(boards + [legacy])
    product = groups["products"][0] if groups["products"] else {}
    expect("one product", len(groups["products"]) == 1, groups["products"])
    expect("product members by owner and master address", [b["ip"] for b in product.get("boards", [])] == ["192.168.1.51", "192.168.1.52", "192.168.1.53"],
           product.get("boards"))
    expect("new board", [b["ip"] for b in groups["new"]] == ["192.168.1.60"])
    expect("legacy board", [b["ip"] for b in groups["legacy"]] == ["192.168.1.80"])
    expect("orphan board", [b["ip"] for b in groups["orphans"]] == ["192.168.1.70"])


def check_network() -> None:
    nets = [ipaddress.IPv4Network("192.168.1.0/24")]
    errors = network.validate({"192.168.1.51": "192.168.1.111", "192.168.1.52": "10.0.5.12", "192.168.1.53": "192.168.1.22",
                               "192.168.1.54": "192.168.1.111", "192.168.1.55": "192.168.1.255"}, 24, "192.168.1.1", nets, {"192.168.1.22"})
    expect("valid address passes", "192.168.1.51" not in errors, errors)
    expect("outside bench subnet", "вне подсети" in errors.get("192.168.1.52", ""), errors)
    expect("taken by another board", "занят" in errors.get("192.168.1.53", ""), errors)
    expect("duplicate", "повторяется" in errors.get("192.168.1.54", ""), errors)
    expect("broadcast", "широковещательный" in errors.get("192.168.1.55", ""), errors)
    script = network._script("Wired connection 1", {"method": "manual", "addresses": "192.168.1.112/24", "gateway": "192.168.1.1", "dns": "192.168.1.1"},
                             None, "192.168.1.51", "192.168.1.111", True)
    expect("script sets static address", "ipv4.method manual ipv4.addresses 192.168.1.112/24" in script, script)
    expect("script rewrites master address with escaped dots", "--detection-ip=192\\.168\\.1\\.51\\b/--detection-ip=192.168.1.111" in script, script)
    expect("script restarts core", "systemctl restart media-center" in script)
    master = network._script("eth", {"method": "auto"}, {"192.168.1.51": "192.168.1.111"}, "", "", False)
    expect("master script edits registry with fastapi stopped", master.index("docker stop fastapi") < master.index("python3 -c") < master.index("docker start fastapi"), master)
    expect("rollback to dhcp clears addresses", "ipv4.method auto ipv4.addresses ''" in master, master)


def check_mac(tmp: Path) -> None:
    from unittest.mock import patch
    from app import discovery, streamer
    from app.usb import default_root
    from app.core import _static

    binary = tmp / 'Установка.app/Contents/MacOS/Установка'
    interfaces = ('en3: flags=1\n\tinet 192.168.1.11 netmask 0xffffffff\n'
                  '\tinet 192.168.1.62 netmask 0xffffff00\n\tstatus: active\n'
                  'en5: flags=1\n\tinet 192.168.2.9 netmask 0xffffff00\n\tstatus: inactive\n')
    with patch.object(sys, 'platform', 'darwin'), patch.object(sys, 'frozen', True, create=True), \
            patch.object(sys, 'executable', str(binary)), patch('subprocess.run') as run:
        expect('data outside app', default_root() == tmp.resolve() and streamer.tools_dir() == tmp.resolve() / 'tools')
        run.return_value.stdout = interfaces
        expect('Mac ignores camera aliases and inactive links', discovery.adapter_names() == {'192.168.1.62': 'en3'})
        run.return_value.stdout = b'? (192.168.1.36) at c0:4:2b:f1:d9:b on en3 ifscope [ethernet]'
        expect('Mac ARP padding', discovery.arp_macs() == {'192.168.1.36': 'c0:04:2b:f1:d9:0b'})
        run.return_value.stdout = b'192.168.1.36  C0-04-2B-F1-D9-0B  dynamic'
        expect('Windows ARP unchanged', discovery.arp_macs() == {'192.168.1.36': 'c0:04:2b:f1:d9:0b'})

    class NetplanBoard:
        ip = '192.168.1.36'
        dynamic = 'dynamic'

        def run(self, cmd, **kwargs):
            if 'networkd' in cmd:
                return 'netplan\n'
            return f'2: enP3p49s0 inet {self.ip}/24 scope global {self.dynamic} enP3p49s0\n'

    from unittest.mock import Mock
    probe = Mock(ip='192.168.1.36')
    probe.run.side_effect = ['sudo: warning\nnetplan\n', '2: eth0 inet 192.168.1.36/24 scope global']
    expect('Netplan with sudo warning', network._connection(probe) == (None, 'eth0'))
    detect = probe.run.call_args_list[0].args[0]
    expect('network detection checks programs, not YAML names', 'command -v nmcli' in detect
           and 'command -v netplan' in detect and '.yaml' not in detect)
    probe.run.side_effect = ['nmcli\n', 'Wired:eth0:802-3-ethernet\n']
    expect('NetworkManager remains supported', network._connection(probe) == ('Wired', 'eth0'))
    probe.run.side_effect = ['', '2: eth0 inet 192.168.1.36/24 scope global dynamic']
    expect('overview works without nmcli', not _static(probe) and probe.run.call_args.args[0].startswith('ip '))
    probe.run.side_effect = ['']
    try:
        network._connection(probe)
        expect('unknown network service refused', False)
    except Fail as e:
        expect('unknown network service refused before changing IP', probe.ip in e.text and 'не изменены' in e.text)

    b = NetplanBoard()
    name, device = network._connection(b)
    expect('Armbian DHCP', name is None and device == 'enP3p49s0' and not _static(b))
    b.dynamic = ''
    expect('Armbian static address', _static(b))
    values = {'method': 'manual', 'addresses': '192.168.1.2/24', 'gateway': '192.168.1.1'}
    link = json.loads(network._netplan(device, values))['network']['ethernets']['00-varan-lan']
    expect('Netplan interface and gateway', link['match']['name'] == device and not link['dhcp4'] and
           link['routes'][0]['via'] == values['gateway'] and link['addresses'] == [values['addresses']])
    apply = network._script(None, values, {}, b.ip, '192.168.1.2', False)
    rollback = network._script(None, {'method': 'restore'}, {}, '192.168.1.2', b.ip, False)
    expect('Netplan apply', 'netplan generate' in apply and 'netplan apply' in apply and 'nmcli' not in apply)
    expect('Netplan rollback', 'netplan.bak' in rollback and 'rm -f ' + network.NETPLAN in rollback and 'netplan apply' in rollback)

    # Полный путь задания, включая подготовку скриптов для обеих плат до постановки таймеров.
    from unittest.mock import MagicMock
    addresses = {b.ip: '192.168.1.2', '192.168.1.116': '192.168.1.3'}
    hosts = {}
    for old_ip, new_ip in addresses.items():
        host = hosts[old_ip] = hosts[new_ip] = MagicMock(ip=old_ip)
        host.__enter__.return_value = host
        host.run.side_effect = lambda cmd, ip=old_ip, **kw: (
            ip if 'machine-id' in cmd else 'netplan' if 'networkd' in cmd else f'2: enP3p49s0 inet {ip}/24 scope global')
    with patch.object(network, 'Board', side_effect=lambda ip, password: hosts[ip]), \
            patch.object(network, 'Master') as master, patch.object(network, 'tcp_open', return_value=False), \
            patch.object(network, 'get_json', side_effect=[None, None] + [{'roles': ['minion']}] * 4), \
            patch.object(network.time, 'sleep'):
        master.return_value.varan_root.return_value = '/var/lib/varan'
        result = network.run(MagicMock(), MagicMock(), {'master': b.ip, 'addresses': addresses, 'gateway': '192.168.1.1'})
    expect('two-board IP job finishes', result['master'] == addresses[b.ip])
    for old_ip, new_ip in addresses.items():
        board = hosts[old_ip]
        files = {call.args[0]: call.args[1] for call in board.write_file.call_args_list}
        expect(f'{old_ip} prepared', new_ip.encode() in files[network.WORK_DIR + '/netplan.new'] and
               network.WORK_DIR + '/rollback.sh' in files and network.WORK_DIR + '/apply.sh' in files)
        commands = [call.args[0] for call in board.run.call_args_list]
        expect(f'{old_ip} rollback disarmed after apply', 'rjd-ip-rollback.timer' in commands[-1] and
               any('--unit=rjd-ip-apply ' in cmd for cmd in commands))


def check_profile(tmp: Path) -> None:
    doc = {"format": 2, "profile": {"id": "rsm", "name": "РСМ-2000"}, "version": {"number": 4, "label": ""},
           "places": {"p1": {"name": "Кабина", "modules": ["neural", "birdview"]}},
           "entities": [{"kind": "place", "key": "p2", "body": {"name": "Хвост", "modules": ["neural"]}},
                        {"kind": "camera", "key": "cam1", "body": {"place": "p1"}}, {"kind": "camera", "key": "cam2", "body": {"place": "p2"}},
                        {"kind": "machine", "key": "settings", "body": {"active_integration": "rsm-2000"}},
                        {"kind": "neural_config", "key": "rsm", "body": {}}], "assets": {}}
    path = tmp / "rsm.varan"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("profile.json", json.dumps(doc, ensure_ascii=False))
    info = describe_profile(path)
    expect("profile places", [(p["key"], p["name"], p["cameras"]) for p in info["places"]] == [("p1", "Кабина", ["cam1"]), ("p2", "Хвост", ["cam2"])], info)
    expect("profile core and cameras", info["integration"] == "rsm-2000" and info["cameras"] == 2)
    usb = Usb(tmp / "usb")
    view = usb.add_own_profile("свой", path.read_bytes())
    expect("own profile saved with extension", view["ok"] and view["file"] == "свой.varan", view)
    expect("bad profile rejected", not usb.add_own_profile("плохой.varan", b"not a zip")["ok"])
    expect("bad profile removed", not (usb.path("Профили/Свои") / "плохой.varan").exists())
    try:
        usb.profile_path("own", "../../Настройки.json")
        expect("profile path cannot leave its folder", False)
    except FileNotFoundError:
        expect("profile path cannot leave its folder", True)


def check_token_and_vault(tmp: Path) -> None:
    secret = os.urandom(32)
    token = mint_token(secret, ttl=60)
    head, claims, sign = token.split(".")
    good = base64.urlsafe_b64encode(hmac.new(secret, f"{head}.{claims}".encode(), hashlib.sha256).digest()).rstrip(b"=").decode()
    payload = json.loads(base64.urlsafe_b64decode(claims + "=" * (-len(claims) % 4)))
    expect("token signature", sign == good)
    expect("token is admin", payload["sub"] == "admin" and payload["exp"] > time.time())
    body, kind = multipart({"places": "{}"}, {"file": ("a.varan", b"DATA")})
    expect("multipart has field and file", b'name="places"' in body and b'filename="a.varan"' in body and b"DATA" in body and "boundary=" in kind)
    path = tmp / "vault.bin"
    vault.seal("секрет-образа", path)
    expect("vault round trip", vault.board_password(path) == "секрет-образа")
    expect("vault has no plain text", "секрет".encode() not in path.read_bytes())
    path.write_bytes(path.read_bytes()[:-1] + b"x")
    try:
        vault.board_password(path)
        expect("damaged vault refused", False)
    except vault.VaultError:
        expect("damaged vault refused", True)


def check_jobs() -> None:
    jobs = Jobs()

    def work(job):
        job.step(0)
        raise Fail("Плата не ответила", "detail")

    job = jobs.start("t", "Тест", "192.168.1.51", ["Шаг"], work)
    for _ in range(50):
        if job.state != "running":
            break
        time.sleep(0.02)
    expect("failed job keeps operator text", job.state == "failed" and job.error == "Плата не ответила" and job.steps[0]["state"] == "err", job.view())
    blocker = jobs.start("t", "Долгое", "192.168.1.60", ["Шаг"], lambda j: time.sleep(0.3) or {})
    try:
        jobs.start("t", "Второе", "192.168.1.60", ["Шаг"], lambda j: {})
        expect("one job per product", False)
    except Fail:
        expect("one job per product", True)
    blocker.cancel_event.set()


def check_link() -> None:
    from threading import Event
    from unittest.mock import Mock, patch
    from app.ops import server

    ctx = Mock()
    ctx.fleet.address = 'fleet.example:443'
    ctx.fleet.ca_pem.return_value = b'ca'

    def run():
        job = Job('link', 'Сервер', 'master', server.LINK_STEPS)
        Jobs()._run(job, lambda j: server.link(j, ctx, {'master': 'master'}))
        return job

    expect('server link budget is 20 seconds', server.LINK_TIMEOUT == 20)
    with patch.object(server, 'Board'), patch.object(server.Master, 'remote_settings', return_value={}), \
            patch.object(server.Master, 'save_remote') as save, patch.object(server.Master, 'remote_status') as status, \
            patch.object(server, 'LINK_TIMEOUT', 0.1):
        status.return_value = {'state': 'on'}
        job = run()
        expect('confirmed server is green', job.state == 'done' and job.result['connected'] and job.steps[3]['state'] == 'done', job.view())
        for state in ('rejected', 'cert', 'wait', 'noconn', 'agent_down'):
            status.return_value = {'state': state}
            job = run()
            expect(f'{state} after save is a warning', job.state == 'done' and job.steps[2]['state'] == 'done'
                   and job.steps[3]['state'] == 'warn' and not job.result['connected'], job.view())
        blocked = Event()
        status.side_effect = lambda timeout: (blocked.wait(2), {'state': 'on'})[1]
        start = time.monotonic()
        job = run()
        blocked.set()
        expect('blocked status call cannot extend budget', time.monotonic() - start < 0.6 and job.state == 'done'
               and job.steps[3]['state'] == 'warn' and status.call_args.kwargs['timeout'] <= 0.1, job.view())
        pending = Event()
        save.side_effect = lambda body: pending.wait(2)
        start = time.monotonic()
        job = run()
        pending.set()
        expect('unconfirmed write stops at the deadline', time.monotonic() - start < 0.6 and job.state == 'failed'
               and job.steps[2]['state'] == 'err', job.view())
        save.side_effect = server.MasterError('save refused')
        job = run()
        expect('unsaved settings remain a failure', job.state == 'failed' and job.steps[2]['state'] == 'err', job.view())


def check_pipeline() -> None:
    from types import SimpleNamespace
    from app.ops import assemble, memtest, pipeline, server

    # Разбор вывода memtester: забой стирает ход теста, остаётся итог строки
    expect("backspaces erase progress", memtest.clean("  Stuck Address       : setting   1\b\b\b\b\b\b\b\b\b\b\bok") == "  Stuck Address       : ok")
    report = memtest.Report()
    for raw in ["got  1024MB (1073741824 bytes), trying mlock ...locked.", "Loop 1/1:",
                "  Stuck Address       : testing   1\b\b\b\b\b\b\b\b\b\b\bok", "  Random Value        : setting   3\b\b\b\b\b\b\b\b\b\b\b",
                "FAILURE: 0x00000000 != 0x00010000 at offset 0x00001000.", "FAILURE: 0x00000000 != 0x00010000 at offset 0x00002000.",
                "  Compare XOR         : ok", "MEMTEST-EXIT 4"]:
        report.feed(raw)
    ok, text = report.verdict()
    expect("memtest counts errors per test", report.errors == 2 and report.failures["Random Value"] == 2 and report.passed == 2 and not ok, (report.failures, text))
    clean_run = memtest.Report()
    for raw in ["  Stuck Address       : ok", "  Random Value        : ok", "MEMTEST-EXIT 0"]:
        clean_run.feed(raw)
    expect("memtest passes on exit 0", clean_run.verdict() == (True, "память исправна"), clean_run.verdict())
    cut = memtest.Report()
    cut.feed("  Stuck Address       : ok")
    expect("memtest without exit code is not a pass", not cut.verdict()[0], cut.verdict())

    # Часть задания: журнал и отмена у родителя, невозвратная точка тоже
    parent = Job("assemble", "Установка", "192.168.1.2", ["a", "b"])
    sub = Sub(parent, 0, ["x", "y"])
    expect("sub keeps parent cancellable until it says otherwise", parent.cancellable)
    sub.step(1)
    sub.cancellable = False
    sub.write("hello")
    expect("sub forwards step, log and point of no return", parent.steps[0]["detail"] == "y" and any("hello" in line for line in parent.log) and not parent.cancellable)
    sub.set_progress(0.5, 'половина')
    snapshot = parent.view()['steps'][0]
    parent.mark(0, 'done')
    expect('substeps keep independent live snapshots', snapshot['progress'] == 0.5 and snapshot['children'][1]['state'] == 'now'
           and parent.view()['steps'][0]['children'][1]['state'] == 'done', snapshot)
    parent.cancel_event.set()
    try:
        sub.check()
        expect("sub sees parent cancel", False)
    except Exception as e:
        expect("sub sees parent cancel", type(e).__name__ == "Cancelled")

    # План после сборки: пустой адрес — плата остаётся на своём
    todo = pipeline.plan({"boards": ["192.168.1.2", "192.168.1.3"], "after": {"set_ip": True, "addresses": {"192.168.1.3": "192.168.1.30"}, "memtest": True}})
    expect("plan keeps unchanged address", todo["addresses"] == {"192.168.1.2": "192.168.1.2", "192.168.1.3": "192.168.1.30"} and todo["prefix"] == 24, todo)

    # Сквозной запуск на заглушках: адреса меняются, сервер и память идут вместе, невыполненное названо в отказе
    calls: list[str] = []

    def fake(name, result=None, error=None):
        def inner(job, ctx, request):
            calls.append(f"{name}:{request.get('master') or request.get('boards')}")
            if error:
                raise error
            return result or {}
        return inner

    real = (assemble.run, network.run, server.link, server.copy_maps, memtest.run)
    ctx = SimpleNamespace(fleet=SimpleNamespace(signed_in=True), usb=SimpleNamespace(maps=lambda: {"tiles": "x"}))
    request = {"boards": ["192.168.1.2", "192.168.1.3"], "master": "192.168.1.2",
               "after": {"set_ip": True, "addresses": {"192.168.1.2": "192.168.1.20", "192.168.1.3": "192.168.1.30"}, "memtest": True}}
    try:
        assemble.run = fake("assemble", {"release": "1.0.4"})
        network.run = fake("network", {"master": "192.168.1.20", "addresses": {}})
        server.link = fake("link", {"state": "connected"})
        server.copy_maps = fake("maps", {"size": 1})
        good = {"boards": {"192.168.1.20": {"ok": True, "text": "память исправна"}, "192.168.1.30": {"ok": True, "text": "память исправна"}}, "failed": []}
        memtest.run = fake("memtest", good)
        job = Job("assemble", "Установка", "192.168.1.2", pipeline.STEPS)
        result = pipeline.run(job, ctx, request)
        expect("pipeline follows the master to its new address", result["master"] == "192.168.1.20" and job.product == "192.168.1.20", result)
        expect("pipeline runs every part once", sorted(calls) == sorted(["assemble:192.168.1.2", "network:192.168.1.2", "link:192.168.1.20", "maps:192.168.1.20",
                                                                         "memtest:['192.168.1.20', '192.168.1.30']"]), calls)
        expect("pipeline marks steps", [s["state"] for s in job.steps] == ["done"] * 5, job.steps)
        server.link = fake('link', {'warning': 'Нет связи'})
        job = Job('assemble', 'Установка', request['master'], pipeline.STEPS)
        Jobs()._run(job, lambda j: pipeline.run(j, ctx, request))
        expect('offline link allows maps and memory to finish', job.state == 'done' and
               [s['state'] for s in job.steps] == ['done', 'done', 'warn', 'done', 'done'], job.view())
        server.link = fake('link', {'state': 'on', 'connected': True})

        bad = {"boards": {"192.168.1.20": {"ok": True, "text": "ок"}, "192.168.1.30": {"ok": False, "text": "ошибки памяти: 3"}}, "failed": ["192.168.1.30"]}
        memtest.run = fake("memtest", bad)
        server.copy_maps = fake("maps", error=Fail("На мастере не хватает места"))
        job = Job("assemble", "Установка", "192.168.1.2", pipeline.STEPS)
        try:
            pipeline.run(job, ctx, request)
            expect("pipeline names what failed", False)
        except Fail as e:
            expect("pipeline names what failed", "не хватает места" in e.text and ".30 — ошибки памяти" in e.text and job.result["master"] == "192.168.1.20", e.text)
        expect("failed parts are marked, finished ones kept", [s["state"] for s in job.steps] == ["done", "done", "done", "err", "err"], job.steps)

        calls.clear()
        server.copy_maps = fake("maps", {"size": 1})
        request["after"] = {"set_ip": False, "memtest": False}
        ctx.fleet.signed_in = False
        job = Job("assemble", "Установка", "192.168.1.2", pipeline.STEPS)
        pipeline.run(job, ctx, request)
        expect("switched-off parts are skipped", [s["state"] for s in job.steps] == ["done", "skip", "skip", "done", "skip"] and calls[0].startswith("assemble"), (job.steps, calls))
    finally:
        assemble.run, network.run, server.link, server.copy_maps, memtest.run = real


def check_streamer() -> None:
    from app import streamer
    expect("laptop address faces the board", ipaddress.IPv4Address(streamer.laptop_address("127.0.0.1")).is_loopback)
    s = streamer.Streamer("192.168.1.10")
    expect("camera url points to laptop", s.url("cam1") == "rtsp://192.168.1.10:8554/cam1")
    real = streamer.tools_dir
    streamer.tools_dir = lambda: Path(tempfile.gettempdir()) / "rjd-no-tools"
    try:
        s.start({"cam1": Path("cam1.mp4")})
        expect("missing tools refused", False)
    except FileNotFoundError:
        expect("missing tools refused", True)
    finally:
        streamer.tools_dir = real

    class FakeBoard:
        def __init__(self, answer: str):
            self.answer = answer
            self.command = ""

        def run(self, command: str, check: bool = True) -> str:
            self.command = command
            return self.answer

    board = FakeBoard("open\n")
    expect("port check from board", s.reachable_from(board) and "/dev/tcp/192.168.1.10/8554" in board.command, board.command)
    expect("closed port detected", not s.reachable_from(FakeBoard("bash: connect: Connection refused\nclosed\n")))


def check_misc() -> None:
    expect("core flags on master point to localhost", "--detection-ip=127.0.0.1" in mc_args("192.168.1.51", ["neural"], True))
    expect("core flags on minion point to master", "--gateway-ip=192.168.1.51" in mc_args("192.168.1.51", ["neural"], False))
    expect("core modules from place", "--modules=neural " in mc_args("192.168.1.51", ["neural"], False))
    html = render({"name": "<ЭП2К>", "master": "m", "boards": ["a"], "finished": time.time(), "passed": False,
                   "rows": [{"group": "g", "title": "<t>", "state": "err", "value": "1", "why": ""}]})
    expect("protocol escapes text", "&lt;ЭП2К&gt;" in html and "<t>" not in html and "Не пройдена" in html)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        check_releases()
        check_group()
        check_network()
        check_mac(Path(tmp))
        check_profile(Path(tmp))
        check_token_and_vault(Path(tmp))
        check_jobs()
        check_link()
        check_pipeline()
        check_streamer()
        check_misc()
    print(f"\n{'FAILED: ' + ', '.join(FAILED) if FAILED else 'all checks passed'}")
    sys.exit(1 if FAILED else 0)
