from __future__ import annotations

import ipaddress
import json
import logging
import shlex
import socket
import time

from app.discovery import MINION_PORT, get_json
from app.jobs import Fail, Job
from app.master import Master, MasterError
from app.ssh import Board, BoardError

logger = logging.getLogger(__name__)

STEPS = ["Подключение и проверка адресов", "Подготовка отката", "Применение", "Ожидание по новым адресам"]
WORK_DIR = "/var/lib/rjd-installer/ip"
WAIT = 90
ROLLBACK_AFTER = 150
RETURN_WAIT = 180


def validate(addresses: dict[str, str], prefix: int, gateway: str, nets: list, taken: set[str]) -> dict[str, str]:
    # Ошибки по адресу платы: вне подсети стенда, повтор, занят другой платой стенда
    errors = {}
    seen = {}
    for old, new in addresses.items():
        try:
            ip = ipaddress.IPv4Address(new)
        except ValueError:
            errors[old] = "не адрес IPv4"
            continue
        if not any(ip in net for net in nets):
            errors[old] = f"вне подсети стенда {', '.join(str(n) for n in nets)}"
        elif new in seen:
            errors[old] = "повторяется"
        elif new in taken and new not in addresses:
            errors[old] = "занят другой платой стенда"
        elif 8 <= prefix <= 30 and ip in _edges(new, prefix):
            errors[old] = "адрес сети или широковещательный"
        seen[new] = old
    if gateway:
        try:
            ipaddress.IPv4Address(gateway)
        except ValueError:
            errors["gateway"] = "шлюз — не адрес IPv4"
    if not 8 <= prefix <= 30:
        errors["prefix"] = "маска вне 8..30"
    return errors


def _edges(address: str, prefix: int) -> tuple:
    net = ipaddress.IPv4Network(f"{address}/{prefix}", strict=False)
    return net.network_address, net.broadcast_address


def tcp_open(ip: str, port: int = 22, timeout: float = 0.8) -> bool:
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except OSError:
        return False


NETPLAN = '/etc/netplan/01-varan-static.yaml'


def network_backend(board: Board) -> str:
    # Имя YAML зависит от выпуска Armbian. В stderr sudo могут быть предупреждения.
    output = board.run("""
if command -v nmcli >/dev/null && systemctl is-active --quiet NetworkManager; then
    echo nmcli
elif command -v netplan >/dev/null && systemctl is-active --quiet systemd-networkd; then
    echo netplan
fi""", sudo=True, check=False)
    return next((line.strip() for line in output.splitlines() if line.strip() in ('nmcli', 'netplan')), '')


def _connection(board: Board) -> tuple[str | None, str]:
    # Armbian Minimal использует networkd. Привязываем настройку к интерфейсу текущего IP.
    backend = network_backend(board)
    if not backend:
        raise Fail(f'Плата {board.ip}: не найдены активный NetworkManager с nmcli или systemd-networkd с Netplan. '
                   'Проверьте сетевую службу на плате. Адреса не изменены.')
    if backend == 'netplan':
        for row in board.run('ip -o -4 addr show scope global').splitlines():
            fields = row.split()
            if len(fields) >= 4 and fields[3].split('/')[0] == board.ip:
                return None, fields[1]
        raise Fail(f'Плата {board.ip}: не найден интерфейс текущего адреса')
    out = board.run("nmcli -t -f NAME,DEVICE,TYPE connection show --active", sudo=True)
    for line in out.splitlines():
        parts = line.replace("\\:", "\x00").split(":")
        if len(parts) >= 3 and parts[2].endswith("ethernet"):
            return parts[0].replace("\x00", ":"), parts[1]
    raise Fail(f"Плата {board.ip}: не найдено проводное подключение")


def _nm_values(board: Board, name: str) -> dict:
    out = board.run(f"nmcli -t -f ipv4.method,ipv4.addresses,ipv4.gateway,ipv4.dns connection show {shlex.quote(name)}", sudo=True)
    values = {}
    for line in out.splitlines():
        key, _, value = line.partition(":")
        values[key] = value.replace("\\:", ":")
    return values


def _netplan(device: str, ipv4: dict) -> str:
    link = {'match': {'name': device}, 'dhcp4': False, 'dhcp6': True, 'ipv6-privacy': True,
            'addresses': [ipv4['addresses']]}
    if ipv4.get('gateway'):
        link['routes'] = [{'to': 'default', 'via': ipv4['gateway'], 'metric': 100}]
        link['nameservers'] = {'addresses': [ipv4['gateway']]}
    return json.dumps({'network': {'version': 2, 'ethernets': {'00-varan-lan': link}}})


def _script(name: str | None, ipv4: dict, master_map: dict | None, mc_from: str, mc_to: str, restart_mc: bool) -> str:
    # Скрипт платы: сеть, реестр мастера и флаги ядра по-новому (или по-старому для отката)
    lines = ["#!/bin/bash", "set -u"]
    if name is None:
        if ipv4['method'] == 'restore':
            lines.append(f'if test -f {WORK_DIR}/netplan.bak; then install -m600 {WORK_DIR}/netplan.bak {NETPLAN}; else rm -f {NETPLAN}; fi')
        else:
            lines.append(f'install -m600 {WORK_DIR}/netplan.new {NETPLAN} && netplan generate || exit 1')
        activate = 'netplan apply'
    else:
        con = shlex.quote(name)
        nm = f"nmcli connection modify {con} ipv4.method {shlex.quote(ipv4['method'])}"
        if ipv4["method"] == "manual":
            nm += f" ipv4.addresses {shlex.quote(ipv4['addresses'])} ipv4.gateway {shlex.quote(ipv4.get('gateway') or '')} ipv4.dns {shlex.quote(ipv4.get('dns') or '')}"
        else:
            nm += " ipv4.addresses '' ipv4.gateway '' ipv4.dns ''"
        lines.append(nm)
        activate = f"nmcli connection up {con}"
    if master_map is not None:
        lines.append("docker stop fastapi >/dev/null 2>&1 || true")
        script = ("import json,sys\np=sys.argv[1]\nm=json.loads(sys.argv[2])\nd=json.load(open(p))\n"
                  "for x in d.get('devices') or []:\n    x['ip']=m.get(x.get('ip'),x.get('ip'))\n"
                  "json.dump(d,open(p+'.new','w'),ensure_ascii=False,indent=2)\nimport os\nos.replace(p+'.new',p)\n")
        lines.append(f"python3 -c {shlex.quote(script)} \"$DEVICES\" {shlex.quote(json.dumps(master_map))}")
    if mc_from and mc_to and mc_from != mc_to:
        old = mc_from.replace(".", "\\.")
        lines.append(f"sed -i 's/--detection-ip={old}\\b/--detection-ip={mc_to}/; s/--gateway-ip={old}\\b/--gateway-ip={mc_to}/' /etc/default/media-center")
    lines.append(f'{activate} && touch {WORK_DIR}/applied')
    if master_map is not None:
        lines.append("docker start fastapi >/dev/null 2>&1 || true")
    if restart_mc:
        lines.append("systemctl restart media-center || true")
    return "\n".join(lines) + "\n"


def run(job: Job, ctx, request: dict) -> dict:
    master_ip: str = request["master"]
    addresses: dict[str, str] = request["addresses"]
    prefix = int(request.get("prefix") or 24)
    gateway = (request.get("gateway") or "").strip()
    new_master = addresses.get(master_ip, master_ip)

    job.step(0)
    boards = {ip: Board(ip, ctx.password()) for ip in addresses}
    try:
        for ip, board in boards.items():
            try:
                board.connect()
            except BoardError as e:
                raise Fail(f"Плата {ip} не подключается по SSH", str(e)) from None
        for old, new in addresses.items():
            if new != old and (tcp_open(new) or get_json(f"http://{new}:{MINION_PORT}/status")):
                raise Fail(f"Адрес {new} уже отвечает в сети")
        master = Master(boards[master_ip])
        devices_file = f"{master.varan_root()}/settings/devices.json"
        roles = {ip: (get_json(f"http://{ip}:{MINION_PORT}/status") or {}).get("roles") or [] for ip in addresses}

        job.step(1)
        identities = {ip: board.run('cat /etc/machine-id').strip() for ip, board in boards.items()}
        for ip, board in boards.items():
            name, device = _connection(board)
            new_values = {"method": "manual", "addresses": f"{addresses[ip]}/{prefix}", "gateway": gateway, "dns": gateway}
            board.run(f'mkdir -p {WORK_DIR} && rm -f {WORK_DIR}/applied', sudo=True)
            if name is None:
                board.run(f'if test -f {NETPLAN}; then cp -p {NETPLAN} {WORK_DIR}/netplan.bak; else rm -f {WORK_DIR}/netplan.bak; fi', sudo=True)
                board.write_file(f'{WORK_DIR}/netplan.new', _netplan(device, new_values).encode(), mode='0600')
                old = {'ipv4.method': 'restore'}
            else:
                old = _nm_values(board, name)
            is_master = ip == master_ip
            forward = {o: n for o, n in addresses.items()}
            back = {n: o for o, n in addresses.items()}
            apply = _script(name, new_values, forward if is_master else None, master_ip, new_master,
                            "minion" in roles[ip] and not is_master)
            rollback = _script(name, {"method": old.get("ipv4.method") or "auto", "addresses": old.get("ipv4.addresses") or "",
                                      "gateway": old.get("ipv4.gateway") or "", "dns": old.get("ipv4.dns") or ""},
                               back if is_master else None, new_master, master_ip, "minion" in roles[ip] and not is_master)
            header = f"DEVICES={shlex.quote(devices_file)}\n"
            board.write_file(f"{WORK_DIR}/apply.sh", (apply.replace("set -u\n", "set -u\n" + header)).encode(), mode="0755")
            board.write_file(f"{WORK_DIR}/rollback.sh", (rollback.replace("set -u\n", "set -u\n" + header)).encode(), mode="0755")
            if is_master:
                board.run(f"cp -a {shlex.quote(devices_file)} {WORK_DIR}/devices.json.bak", sudo=True)
            job.write(f"{ip}: connection {name}, was {old}")

        job.step(2)
        job.cancellable = False
        for ip, board in sorted(boards.items(), key=lambda item: item[0] == master_ip):
            board.run("systemctl stop rjd-ip-rollback.timer rjd-ip-apply.timer 2>/dev/null; systemctl reset-failed 'rjd-ip-*' 2>/dev/null; true", sudo=True)
            board.run(f"systemd-run --unit=rjd-ip-rollback --on-active={ROLLBACK_AFTER} /bin/bash {WORK_DIR}/rollback.sh", sudo=True)
            board.run(f"systemd-run --unit=rjd-ip-apply --on-active=3 /bin/bash {WORK_DIR}/apply.sh", sudo=True)
        for board in boards.values():
            board.close()

        job.step(3)
        started = time.time()
        answered: set[str] = set()
        while time.time() - started < WAIT and len(answered) < len(addresses):
            for old, new in addresses.items():
                if old not in answered and get_json(f"http://{new}:{MINION_PORT}/status"):
                    try:
                        with Board(new, ctx.password()) as board:
                            applied = board.run(f'test -f {WORK_DIR}/applied && cat /etc/machine-id', sudo=True, check=False)
                            if applied.strip() == identities[old]:
                                answered.add(old)
                    except BoardError:
                        continue
            left = int(WAIT - (time.time() - started))
            job.set_progress(len(answered) / len(addresses), f"Ответили {len(answered)} из {len(addresses)} · осталось {left // 60}:{left % 60:02d}")
            job.result = {"answered": sorted(addresses[o] for o in answered), "waiting": sorted(addresses[o] for o in set(addresses) - answered),
                          "left": left}
            time.sleep(2)
        if len(answered) < len(addresses):
            missing = [addresses[o] for o in addresses if o not in answered]
            job.write(f"no answer from {missing}, boards roll back by timer")
            _wait_back(job, list(addresses))
            raise Fail(f"Плата {', '.join(missing)} не ответила за 1:30. Изделие вернулось на прежние адреса")
        for old, new in addresses.items():
            with Board(new, ctx.password()) as board:
                board.run("systemctl stop rjd-ip-rollback.timer 2>/dev/null; systemctl reset-failed 'rjd-ip-*' 2>/dev/null; true", sudo=True)
        with Board(new_master, ctx.password()) as board:
            if not Master(board).wait_alive(120):
                job.write("master API did not come back in 120 s")
        for old in addresses:
            ctx.scanner.forget(old)
        ctx.scanner.refresh()
        return {"master": new_master, "addresses": addresses}
    finally:
        for board in boards.values():
            board.close()


def _wait_back(job: Job, olds: list[str]) -> None:
    deadline = time.time() + ROLLBACK_AFTER - WAIT + RETURN_WAIT
    while time.time() < deadline:
        back = [ip for ip in olds if get_json(f"http://{ip}:{MINION_PORT}/status")]
        job.set_progress(None, f"Откат: вернулись {len(back)} из {len(olds)}")
        if len(back) == len(olds):
            return
        time.sleep(3)
