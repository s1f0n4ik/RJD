from __future__ import annotations

import ctypes
import json
import logging
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from app.ssh import Board
from app.usb import default_root

logger = logging.getLogger(__name__)

RTSP_PORT = 8554
SRT_PORT = 8890
MEDIAMTX = "mediamtx" if sys.platform == "darwin" else "mediamtx.exe"
FFMPEG = "ffmpeg" if sys.platform == "darwin" else "ffmpeg.exe"
FIREWALL_RULE = "RJD Установка: видео проверки"
NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0


def tools_dir() -> Path:
    if getattr(sys, "frozen", False):
        return default_root() / "tools"
    return Path(__file__).resolve().parent.parent / "tools"


def laptop_address(board_ip: str) -> str:
    # Адрес ноутбука, с которого он виден плате: интерфейс маршрута до неё
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        probe.connect((board_ip, 9))
        return probe.getsockname()[0]


def allow_firewall() -> bool:
    if sys.platform == "darwin":
        return subprocess.run(['/usr/bin/open', 'x-apple.systempreferences:com.apple.Network-Settings.extension?Firewall']).returncode == 0
    # Разовое правило брандмауэра для mediamtx.exe: Windows спросит права администратора (UAC)
    program = tools_dir() / MEDIAMTX
    args = (f'advfirewall firewall add rule name="{FIREWALL_RULE}" dir=in action=allow protocol=TCP localport={RTSP_PORT} '
            f'program="{program}" enable=yes profile=any')
    if sys.platform != "win32":
        return False
    return ctypes.windll.shell32.ShellExecuteW(None, "runas", "netsh.exe", args, None, 0) > 32


class Streamer:
    # Эталонные ролики как камеры: RTSP-сервер и ffmpeg на ноутбуке, платы забирают потоки сами
    def __init__(self, host: str):
        self.host = host
        self.server: subprocess.Popen | None = None
        self.procs: list[subprocess.Popen] = []
        self.folder = Path(tempfile.mkdtemp(prefix="rjd-check-rtsp-"))

    def url(self, name: str) -> str:
        return f"rtsp://{self.host}:{RTSP_PORT}/{name}"

    def start(self, clips: dict[str, Path]) -> None:
        server = tools_dir() / MEDIAMTX
        ffmpeg = tools_dir() / FFMPEG
        if not server.is_file() or not ffmpeg.is_file():
            raise FileNotFoundError(f"tools missing: {server.name} or {ffmpeg.name}")
        missing = [str(c) for c in clips.values() if not c.is_file()]
        if missing:
            raise FileNotFoundError(f"clips missing: {missing}")
        config = self.folder / "mediamtx.yml"
        # MPEG-TS сохраняет параметры H.265. У переносного ffmpeg для Mac нет SRT,
        # поэтому для каждого ролика даём MediaMTX свой локальный UDP-порт.
        targets = {name: f'srt://127.0.0.1:{SRT_PORT}?streamid=publish:{name}&pkt_size=1316' for name in clips}
        sources = f'srt: yes\nsrtAddress: 127.0.0.1:{SRT_PORT}\npaths:\n  all_others:\n'
        if sys.platform == 'darwin':
            targets = {name: f'udp://127.0.0.1:{port}?pkt_size=1316' for port, name in enumerate(clips, SRT_PORT)}
            paths = {name: {'source': f'udp+mpegts://127.0.0.1:{port}'} for port, name in enumerate(clips, SRT_PORT)}
            sources = f'srt: no\npaths: {json.dumps(paths)}\n'
        config.write_text(f"rtspAddress: :{RTSP_PORT}\nrtmp: no\nhls: no\nwebrtc: no\napi: no\nlogLevel: warn\n"
                          f"logDestinations: [file]\nlogFile: {(self.folder / 'mediamtx.log').as_posix()}\n{sources}",
                          encoding="utf-8")
        self.server = subprocess.Popen([str(server), str(config)], cwd=self.folder, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, creationflags=NO_WINDOW)
        time.sleep(2)
        if self.server.poll() is not None:
            raise RuntimeError(f"mediamtx exited with code {self.server.returncode}, port {RTSP_PORT} may be busy")
        for name, clip in clips.items():
            command = [str(ffmpeg), "-hide_banner", "-loglevel", "error", "-re", "-stream_loop", "-1", "-i", str(clip),
                       "-an", "-c", "copy", "-f", "mpegts", targets[name]]
            self.procs.append(subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                               stderr=subprocess.DEVNULL, creationflags=NO_WINDOW))
        time.sleep(3)
        dead = [p.args[-1] for p in self.procs if p.poll() is not None]
        if dead:
            raise RuntimeError(f"ffmpeg exited for {dead}")

    def reachable_from(self, board: Board) -> bool:
        # Плата открывает соединение к порту ноутбука: так видно, пропускает ли его брандмауэр
        out = board.run(f"timeout 3 bash -c 'exec 3<>/dev/tcp/{self.host}/{RTSP_PORT}' && echo open || echo closed", check=False)
        return out.strip().endswith("open")

    def alive(self) -> list[str]:
        return [p.args[-1] for p in self.procs if p.poll() is None]

    def stop(self) -> None:
        for proc in [*self.procs, *([self.server] if self.server else [])]:
            if proc.poll() is None:
                proc.terminate()
        for proc in [*self.procs, *([self.server] if self.server else [])]:
            try:
                proc.wait(5)
            except subprocess.TimeoutExpired:
                proc.kill()
        self.procs, self.server = [], None
