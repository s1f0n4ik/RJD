from __future__ import annotations

import logging
import os
import shutil
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Callable, Optional

from app.common import Config, Runner, read_json, read_text, write_json
from app.web import HttpError

logger = logging.getLogger(__name__)

# Линии XS5 и UART6 на XS7 есть только у платы SPARK поверх Orange Pi 5 Max
SUPPORTED_MODEL = "Orange Pi 5 Max"
# Так плата называется в /proc/device-tree/model: у ядра Orange Pi — «RK3588 OPi 5 Max»
MODEL_NAMES = ("Orange Pi 5 Max", "OPi 5 Max")
LEDS_UNIT = "varan-leds"
LEDS_CONSUMER = "varan-leds"
# Уровень выходов XS5 {"active_low": bool} в каталоге службы; status-leds.py читает его при запуске
LEDS_SETTINGS = "leds.json"
LED_CHIP = "gpiochip1"
LED_LINES = (("LED_0", "GPIO1_A7", 7), ("LED_1", "GPIO1_D6", 30))
UART6_OVERLAY = "uart6-m1"
UART6_PORT = "ttyS6"
# Проверка светодиодов: 2 с LED_0, 2 с LED_1
TEST_SECONDS = 4.0
# Состояние индикации свежее, пока служба пишет его не реже этого
STATE_FRESH = 10.0
SOCS = (("rk3588s", "RK3588S"), ("rk3588", "RK3588"), ("rk3566", "RK3566"))

# uAPI v1 символьного устройства GPIO (linux/gpio.h): gpioline_info и GPIO_GET_LINEINFO_IOCTL
LINE_INFO = struct.Struct("<II32s32s")
GPIO_GET_LINEINFO_IOCTL = (3 << 30) | (LINE_INFO.size << 16) | (0xB4 << 8) | 0x02
GPIOLINE_FLAG_KERNEL = 1 << 0


def line_info(chip: Path, offset: int) -> Optional[dict]:
    # Кто держит линию GPIO; None — чипа нет или ядро не ответило
    try:
        import fcntl
        fd = os.open(chip, os.O_RDWR | os.O_CLOEXEC)
    except (ImportError, OSError):
        return None
    try:
        buf = bytearray(LINE_INFO.pack(offset, 0, b"", b""))
        fcntl.ioctl(fd, GPIO_GET_LINEINFO_IOCTL, buf)
    except OSError:
        return None
    finally:
        os.close(fd)
    _, flags, _, consumer = LINE_INFO.unpack(buf)
    name = consumer.split(b"\0", 1)[0].decode("utf-8", "replace")
    return {"used": bool(flags & GPIOLINE_FLAG_KERNEL), "consumer": name or None}


def spawn(cmd: list[str]) -> None:
    subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)


# Железо машины: модель платы, светодиоды статуса на XS5 и порт UART6
class Hardware:
    def __init__(self, cfg: Config, run: Runner, lines: Callable[[Path, int], Optional[dict]] = line_info,
                 start: Callable[[list[str]], None] = spawn):
        self.cfg = cfg
        self.run = run
        self.lines = lines
        self.start = start
        self.lock = threading.Lock()
        # Проверка без работающей индикации идёт отдельным процессом: до этого момента
        self.test_until = 0.0

    # ── Сведения ──

    def model(self) -> str:
        return read_text(self.cfg.dt_dir / "model").replace("\0", "").strip()

    def supported(self) -> bool:
        model = self.model()
        return any(name in model for name in MODEL_NAMES)

    def soc(self) -> Optional[str]:
        # Точная модель бывает только в строке платы: Orange Pi 5 — rockchip,rk3588s-orangepi-5 и общая rockchip,rk3588
        items = [item for item in read_text(self.cfg.dt_dir / "compatible").split("\0") if item]
        return next((label for key, label in SOCS if any(item.startswith(f"rockchip,{key}") for item in items)), None)

    def memory(self) -> Optional[int]:
        for line in read_text(self.cfg.meminfo).splitlines():
            if line.startswith("MemTotal:"):
                return int(line.split()[1]) * 1024
        return None

    def unit(self) -> dict:
        code, out = self.run.capture(["systemctl", "show", LEDS_UNIT, "--property=LoadState,ActiveState,UnitFileState"], timeout=10)
        values = dict(line.split("=", 1) for line in out.splitlines() if "=" in line) if code == 0 else {}
        return {"installed": values.get("LoadState") == "loaded", "active": values.get("ActiveState") == "active",
                "enabled": values.get("UnitFileState") == "enabled"}

    def leds(self) -> dict:
        unit = self.unit()
        chip = self.cfg.dev_dir / LED_CHIP
        lines = []
        for name, gpio, offset in LED_LINES:
            info = self.lines(chip, offset) or {}
            lines.append({"name": name, "gpio": gpio, "chip": LED_CHIP, "line": offset, "consumer": info.get("consumer")})
        foreign = [line for line in lines if line["consumer"] and line["consumer"] != LEDS_CONSUMER]
        saved = read_json(self.cfg.leds_state) or {}
        fresh = unit["active"] and time.time() - float(saved.get("at") or 0) < STATE_FRESH
        if not unit["installed"]:
            mode = "none"
        elif foreign and not unit["active"]:
            mode = "busy"
        else:
            mode = "on" if unit["active"] else "off"
        return {"mode": mode, "enabled": unit["enabled"], "state": saved.get("state") if fresh else None,
                "testing": bool(fresh and saved.get("testing")) or time.time() < self.test_until, "lines": lines,
                "active_low": self.active_low()}

    def active_low(self) -> bool:
        return bool((read_json(self.cfg.state_dir / LEDS_SETTINGS) or {}).get("active_low"))

    def overlays(self) -> list[str]:
        items: list[str] = []
        for line in read_text(self.cfg.boot_env).splitlines():
            if line.startswith("overlays="):
                items = line[len("overlays="):].split()
        return items

    def port_holder(self) -> Optional[dict]:
        port = str(self.cfg.dev_dir / UART6_PORT)
        try:
            pids = [p for p in self.cfg.proc_dir.iterdir() if p.name.isdigit()]
        except OSError:
            return None
        for pid in pids:
            try:
                links = [os.readlink(fd) for fd in (pid / "fd").iterdir()]
            except OSError:
                continue
            if port in links:
                name = read_text(pid / "comm").strip() or "?"
                return {"pid": int(pid.name), "name": name}
        return None

    def uart6(self) -> dict:
        overlay = UART6_OVERLAY in self.overlays()
        port = (self.cfg.dev_dir / UART6_PORT).exists()
        holder = self.port_holder() if port else None
        state = ("on" if port else "pending_on") if overlay else ("pending_off" if port else "off")
        try:
            image = any(self.cfg.overlay_dir.glob(f"*{UART6_OVERLAY}.dtbo"))
        except OSError:
            image = False
        return {"state": state, "overlay": UART6_OVERLAY, "overlay_file": image, "port": f"/dev/{UART6_PORT}",
                "holder": holder, "modbus": bool(holder and "gateway" in holder["name"])}

    def info(self) -> dict:
        supported = self.supported()
        return {"model": self.model() or None, "soc": self.soc(), "memory": self.memory(), "supported": supported,
                "leds": self.leds() if supported else None, "uart6": self.uart6() if supported else None}

    # ── Команды ──

    def _need_board(self) -> None:
        if not self.supported():
            raise HttpError(409, f"Only {SUPPORTED_MODEL} has the SPARK LED lines and UART6")

    def set_leds(self, on: bool) -> dict:
        self._need_board()
        if not self.unit()["installed"]:
            raise HttpError(409, f"Service {LEDS_UNIT} is not installed")
        code, out = self.run.capture(["systemctl", "enable" if on else "disable", "--now", LEDS_UNIT], timeout=30)
        if code != 0:
            raise HttpError(500, f"systemctl {'enable' if on else 'disable'} {LEDS_UNIT} failed: {out.strip()[:200]}")
        logger.info(f"status LEDs turned {'on' if on else 'off'}")
        return self.info()

    def set_level(self, active_low: bool) -> dict:
        self._need_board()
        with self.lock:
            write_json(self.cfg.state_dir / LEDS_SETTINGS, {"active_low": active_low})
        # Уровень задаётся при захвате линий: работающая индикация перезапускается, выключенная подхватит его при включении
        if self.unit()["active"]:
            code, out = self.run.capture(["systemctl", "restart", LEDS_UNIT], timeout=30)
            if code != 0:
                raise HttpError(500, f"systemctl restart {LEDS_UNIT} failed: {out.strip()[:200]}")
        logger.info(f"status LEDs lit on the {'low' if active_low else 'high'} level")
        return self.info()

    def test_leds(self) -> dict:
        self._need_board()
        leds = self.leds()
        if leds["mode"] in ("none", "busy"):
            raise HttpError(409, "LED lines are not available for a test")
        if leds["mode"] == "on":
            code, out = self.run.capture(["systemctl", "kill", "--signal=SIGUSR1", LEDS_UNIT], timeout=10)
            if code != 0:
                raise HttpError(500, f"Signal to {LEDS_UNIT} failed: {out.strip()[:200]}")
        else:
            if not self.cfg.leds_script.is_file():
                raise HttpError(409, f"No {self.cfg.leds_script}")
            self.start([sys.executable, str(self.cfg.leds_script), "--test"])
        self.test_until = time.time() + TEST_SECONDS
        return self.info()

    def set_uart6(self, on: bool) -> dict:
        self._need_board()
        env = self.cfg.boot_env
        text = read_text(env)
        if not text:
            raise HttpError(409, f"No {env}")
        if on and not self.uart6()["overlay_file"]:
            raise HttpError(409, f"Overlay {UART6_OVERLAY} is not in this system image ({self.cfg.overlay_dir})")
        with self.lock:
            lines = text.splitlines()
            at = max((i for i, line in enumerate(lines) if line.startswith("overlays=")), default=None)
            items = lines[at][len("overlays="):].split() if at is not None else []
            items = [item for item in items if item != UART6_OVERLAY] + ([UART6_OVERLAY] if on else [])
            line = "overlays=" + " ".join(items)
            if at is None:
                lines.append(line)
            elif items:
                lines[at] = line
            else:
                del lines[at]
            # Копия прежнего файла рядом: загрузчик читает его до системы, ошибку исправляют вручную
            shutil.copy2(env, env.with_name(env.name + ".varan-bak"))
            tmp = env.with_name(env.name + ".tmp")
            tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
            os.replace(tmp, env)
            if hasattr(os, "sync"):
                os.sync()
        logger.info(f"overlay {UART6_OVERLAY} {'added to' if on else 'removed from'} {env}")
        return self.info()

    def reboot(self) -> dict:
        # Ответ уходит раньше, чем машина начнёт выключаться
        threading.Timer(1.5, lambda: self.run.capture(["systemctl", "reboot"], timeout=30)).start()
        logger.info("reboot requested")
        return {"ok": True}
