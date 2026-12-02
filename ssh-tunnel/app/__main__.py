# Сторож SSH-туннеля (ADR 0008): держит wstunnel запущенным, пока туннель включён в разделе «Удалённый доступ».
# Читает ssh-tunnel.json и ssh-tunnel-secret из тома settings, пишет ssh-tunnel-state.json.
import ipaddress
import json
import logging
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Optional

logger = logging.getLogger("ssh-tunnel")

DATA = Path(os.environ.get("DATA_DIR", "/data"))
WSTUNNEL = os.environ.get("WSTUNNEL", "/usr/local/bin/wstunnel")
LISTEN = os.environ.get("SSH_TUNNEL_LISTEN", "0.0.0.0:1668")
# Только SSH самого мастера; к другим платам — ssh -J с мастера
TARGET = "localhost:22"
PROC_NET = Path(os.environ.get("PROC_NET", "/proc/net"))
POLL_S = 2
RESTART_S = 5
STOP_S = 5
KEY = re.compile(r"[A-Za-z0-9_-]{43}")
TCP_ESTABLISHED, TCP_LISTEN = "01", "0A"


def now_ms() -> int:
    return int(time.time() * 1000)


def wanted_key() -> tuple[bool, Optional[str]]:
    # Включён ли туннель и с каким ключом работать; включён без годного ключа (например, после
    # восстановления из резервной копии, куда ключ не входит) — (True, None), порт остаётся закрытым
    try:
        enabled = json.loads((DATA / "ssh-tunnel.json").read_text(encoding="utf-8")).get("enabled") is True
    except (OSError, ValueError, AttributeError):
        enabled = False
    if not enabled:
        return False, None
    try:
        key = (DATA / "ssh-tunnel-secret").read_text(encoding="ascii").strip()
    except (OSError, ValueError):
        return True, None
    return True, key if KEY.fullmatch(key) else None


def _address(hex_ip: str) -> str:
    raw = bytes.fromhex(hex_ip)
    if len(raw) == 4:
        return str(ipaddress.IPv4Address(raw[::-1]))
    ip = ipaddress.IPv6Address(b"".join(raw[i:i + 4][::-1] for i in range(0, 16, 4)))
    return str(ip.ipv4_mapped or ip)


def sockets(port: int) -> tuple[bool, list[str]]:
    # Слушает ли порт и кто к нему подключён: /proc/net/tcp{,6} сети хоста
    listening, peers = False, []
    for name in ("tcp", "tcp6"):
        try:
            lines = (PROC_NET / name).read_text().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            fields = line.split()
            if len(fields) < 4:
                continue
            local, remote, state = fields[1], fields[2], fields[3]
            if int(local.rsplit(":", 1)[1], 16) != port:
                continue
            if state == TCP_LISTEN:
                listening = True
            elif state == TCP_ESTABLISHED:
                ip, remote_port = remote.rsplit(":", 1)
                peers.append(f"{_address(ip)}:{int(remote_port, 16)}")
    return listening, peers


class Watcher:
    def __init__(self):
        self.proc: Optional[subprocess.Popen] = None
        self.key: Optional[str] = None
        self.retry_at = 0.0
        self.error: Optional[str] = None
        self.nokey = False
        self.state = ""
        self.since = now_ms()
        self.peers: dict[str, int] = {}
        self.port = int(LISTEN.rsplit(":", 1)[1])

    def start(self, key: str) -> None:
        # Ключ — через окружение, а не аргументом: так его не видно в списке процессов
        # NO_COLOR у wstunnel — флаг clap: только true или false
        env = {**os.environ, "WSTUNNEL_RESTRICT_HTTP_UPGRADE_PATH_PREFIX": key, "NO_COLOR": "true"}
        try:
            self.proc = subprocess.Popen([WSTUNNEL, "server", f"wss://{LISTEN}", "--restrict-to", TARGET], env=env)
        except OSError as error:
            logger.error(f"Cannot start {WSTUNNEL}: {error}")
            self.error, self.retry_at = f"cannot start wstunnel: {error}", time.monotonic() + RESTART_S
            return
        self.key = key
        logger.info(f"wstunnel started on {LISTEN}, only to {TARGET}")

    def stop(self) -> None:
        if not self.proc:
            return
        self.proc.terminate()
        try:
            self.proc.wait(STOP_S)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        logger.info("wstunnel stopped")
        self.proc, self.key = None, None

    def step(self) -> None:
        enabled, key = wanted_key()
        self.nokey = enabled and key is None
        if key is None:
            self.error, self.retry_at = None, 0.0
        if self.proc and key != self.key:
            self.stop()
            self.error = None
        if self.proc and self.proc.poll() is not None:
            code = self.proc.returncode
            logger.error(f"wstunnel exited with code {code}, restart in {RESTART_S} s")
            self.proc, self.key = None, None
            self.error, self.retry_at = f"wstunnel exited with code {code}", time.monotonic() + RESTART_S
        if key and not self.proc and time.monotonic() >= self.retry_at:
            self.start(key)
        self.write()

    def write(self) -> None:
        listening, peers = sockets(self.port) if self.proc else (False, [])
        idle = "nokey" if self.nokey else "off"
        state = idle if not self.proc and not self.error else "error" if not self.proc else "on" if listening else "starting"
        if state == "on":
            self.error = None
        if state != self.state:
            self.state, self.since = state, now_ms()
        seen = now_ms()
        self.peers = {peer: self.peers.get(peer, seen) for peer in peers}
        connections = [{"peer": peer.rsplit(":", 1)[0].strip("[]"), "since": since} for peer, since in self.peers.items()]
        value = {"at": now_ms(), "state": state, "since": self.since, "listen": LISTEN, "error": self.error, "connections": connections}
        target = DATA / "ssh-tunnel-state.json"
        tmp = target.with_name(target.name + ".tmp")
        try:
            tmp.write_text(json.dumps(value), encoding="utf-8")
            os.replace(tmp, target)
        except OSError as error:
            logger.error(f"Cannot write {target}: {error}")


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    watcher = Watcher()

    def finish(*_) -> None:
        watcher.stop()
        sys.exit(0)

    signal.signal(signal.SIGTERM, finish)
    signal.signal(signal.SIGINT, finish)
    while True:
        watcher.step()
        time.sleep(POLL_S)


if __name__ == "__main__":
    # Запуск модулем (python -m app); в контейнере со скомпилированным кодом main() зовёт тонкий лаунчер в CMD
    main()
