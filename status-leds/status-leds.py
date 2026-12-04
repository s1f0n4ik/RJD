#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import signal
import struct
import subprocess
import threading
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

ROLES = ("minion", "master")
# Статусы потока камеры в media-center (EPipelineStatus): идёт и остановлен по команде
PLAYING, STOPPED = 3, 4
# Состояния соты слота нейросети, при которых в неё не уходят кадры
TILE_FAULTS = ("stalled", "no_camera")
# Сценарии установки, отката и самообновления службы обновления
SCRIPTS = {"install.sh", "rollback.sh", "upgrade.sh"}
# XS5 с этими линиями есть только на плате SPARK поверх Orange Pi 5 Max
SUPPORTED_MODEL = "Orange Pi 5 Max"
# Так плата называется в /proc/device-tree/model: у ядра Orange Pi — «RK3588 OPi 5 Max»
MODEL_NAMES = ("Orange Pi 5 Max", "OPi 5 Max")
CONSUMER = "varan-leds"
# Проверка светодиодов: LED_0 горит первые 2 с, LED_1 — следующие 2 с
TEST_SECONDS = 4.0


def _iowr(nr: int, size: int) -> int:
    return (3 << 30) | (size << 16) | (0xB4 << 8) | nr


# uAPI v1 символьного устройства GPIO (linux/gpio.h): gpiohandle_request и gpiohandle_data
HANDLE_REQUEST = struct.Struct("<64I I 64B 32s I i")
GPIO_GET_LINEHANDLE_IOCTL = _iowr(0x03, HANDLE_REQUEST.size)
GPIOHANDLE_SET_LINE_VALUES_IOCTL = _iowr(0x09, 64)
GPIOHANDLE_REQUEST_OUTPUT = 1 << 1
# Ядро само переворачивает значения: логическая 1 — низкий уровень на ножке
GPIOHANDLE_REQUEST_ACTIVE_LOW = 1 << 2

# Свечение светодиода: (период, время горения, сдвиг) в секундах или несколько таких вспышек за период;
# None — не горит
ON = (1.0, 1.0, 0.0)
SLOW = (2.0, 1.0, 0.0)
EVERY_2S = (2.0, 0.2, 0.0)
EVERY_1S = (1.0, 0.5, 0.0)
TWICE_1S = (0.5, 0.25, 0.0)
# Две вспышки по 0,15 с, затем пауза: всё за 2 с
DOUBLE_2S = ((2.0, 0.15, 0.0), (2.0, 0.15, 0.35))

# Состояние системы -> (LED_0, LED_1)
PATTERNS = {
    "update": ((1.0, 0.5, 0.0), (1.0, 0.5, 0.5)),
    # Роль не назначена (плата из образа): двойная вспышка обоих
    "setup": (DOUBLE_2S, DOUBLE_2S),
    "boot": (SLOW, None),
    "mc_down": (None, ON),
    "containers": (ON, ON),
    "camera_lost": (EVERY_2S, EVERY_1S),
    "cameras_up": (TWICE_1S, None),
    "slots": (EVERY_2S, TWICE_1S),
    # Норма: LED_0 вспыхивает на 0,2 с раз в 2 с, как при ошибках камер и слотов, но LED_1 не горит
    "ok": (EVERY_2S, None),
}


@dataclass
class Config:
    mc_url: str = "http://127.0.0.1:7777"
    updater_url: str = "http://127.0.0.1:8004"
    opt_dir: Path = Path("/opt")
    proc_dir: Path = Path("/proc")
    model_file: Path = Path("/proc/device-tree/model")
    # Текущее состояние для службы обновления: что показывают светодиоды
    state_file: Path = Path("/run/varan-leds/state.json")
    # Уровень выходов из «Общих настроек»: пишет служба обновления, читается при запуске
    settings_file: Path = Path("/var/lib/varan-updater/leds.json")
    chip: str = "/dev/gpiochip1"
    # GPIO1_A7 -> XS5.3 (LED_0), GPIO1_D6 -> XS5.4 (LED_1)
    lines: tuple = (7, 30)
    poll_every: float = 2
    timeout: float = 3
    # Сколько после запуска ждать первого ответа media-center, прежде чем считать его упавшим
    boot_wait: float = 180
    # Сколько media-center может не отвечать, прежде чем загорится LED_1
    mc_lost: float = 6
    # Сколько поток камеры может не идти, прежде чем это «нет связи», а не «поднимается»
    camera_lost: float = 30
    # Сколько должна держаться ошибка контейнеров или слотов, чтобы её показать
    fault_hold: float = 10


# Что видно за один опрос
@dataclass
class Facts:
    updating: bool = False
    # На машине стоит хоть одна роль; без ролей (плата из образа) следить не за чем
    roles: bool = True
    # На машине стоит роль исполнителя, а с ней media-center; без неё — только мастер
    media: bool = True
    mc: bool = False
    cameras: set = field(default_factory=set)
    slots: set = field(default_factory=set)
    containers: set = field(default_factory=set)


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


def get_json(url: str, timeout: float) -> Optional[object]:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            return json.loads(response.read())
    except (OSError, ValueError):
        return None


def as_dict(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def docker_ps(timeout: float = 10) -> Optional[str]:
    try:
        done = subprocess.run(["docker", "ps", "--format", "{{.Names}}\t{{.Status}}"], capture_output=True, text=True,
                              errors="replace", timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return done.stdout if done.returncode == 0 else None


def healthy(status: str) -> bool:
    return status.startswith("Up") and "(unhealthy)" not in status


def bad_containers(cfg: Config) -> set:
    names = []
    for role in ROLES:
        names += re.findall(r"^\s*container_name:\s*(\S+)", read_text(cfg.opt_dir / f"varan-{role}" / "docker-compose.yml"), re.M)
    if not names:
        return set()
    out = docker_ps()
    running = dict(line.split("\t", 1) for line in (out or "").splitlines() if "\t" in line)
    return {name for name in names if not healthy(running.get(name, ""))}


def scripts_running(proc_dir: Path) -> bool:
    try:
        pids = [p for p in proc_dir.iterdir() if p.name.isdigit()]
    except OSError:
        return False
    for pid in pids:
        try:
            args = [a.decode("utf-8", "replace") for a in (pid / "cmdline").read_bytes().split(b"\0") if a]
        except OSError:
            continue
        if not SCRIPTS & {Path(a).name for a in args}:
            continue
        try:
            cwd = os.readlink(pid / "cwd")
        except OSError:
            cwd = ""
        if "varan" in " ".join(args) + cwd:
            return True
    return False


def collect(cfg: Config) -> Facts:
    op = as_dict(as_dict(get_json(f"{cfg.updater_url}/status", cfg.timeout)).get("op"))
    facts = Facts(updating=op.get("state") == "running" or scripts_running(cfg.proc_dir), containers=bad_containers(cfg),
                  roles=any((cfg.opt_dir / f"varan-{role}" / ".env").is_file() for role in ROLES),
                  media=(cfg.opt_dir / "varan-minion" / ".env").is_file())
    if facts.updating or not facts.media:
        return facts

    answer = get_json(f"{cfg.mc_url}/camera", cfg.timeout)
    facts.mc = isinstance(answer, dict)
    if not facts.mc:
        return facts
    for camera, data in as_dict(as_dict(answer.get("data")).get("cameras")).items():
        for name, stream in as_dict(as_dict(data).get("streams")).items():
            if as_dict(stream).get("status") not in (PLAYING, STOPPED):
                facts.cameras.add(f"{camera}/{name}")

    # Нет модуля нейросети — ручки нет, слотов тоже нет
    slots = as_dict(get_json(f"{cfg.mc_url}/neural/status", cfg.timeout)).get("data")
    for slot in slots if isinstance(slots, list) else []:
        slot = as_dict(slot)
        tiles = [as_dict(t).get("state") for t in slot.get("tiles") or []]
        if slot.get("code") or not slot.get("running") or any(t in TILE_FAULTS for t in tiles):
            facts.slots.add(f"{slot.get('stream_id')}/{slot.get('config_id')}")
    return facts


# Выбор состояния по опросам: помнит, с какого момента держится каждая неисправность
class Status:
    def __init__(self, cfg: Config, now: float):
        self.cfg = cfg
        self.started = now
        self.mc_seen: Optional[float] = None
        self.since: dict = {}
        self.state = "boot"

    def _longest(self, group: str, bad: set, now: float) -> Optional[float]:
        seen = self.since.get(group, {})
        self.since[group] = {key: seen.get(key, now) for key in bad}
        return max((now - t for t in self.since[group].values()), default=None)

    def decide(self, facts: Facts, now: float) -> str:
        self.state = self._decide(facts, now)
        return self.state

    def _decide(self, facts: Facts, now: float) -> str:
        cfg = self.cfg
        if facts.updating:
            # После обновления media-center поднимается заново: снова ждём его как при запуске
            self.started, self.mc_seen, self.since = now, None, {}
            return "update"
        if not facts.roles:
            self.started, self.mc_seen, self.since = now, None, {}
            return "setup"

        containers = self._longest("containers", facts.containers, now)
        if not facts.media:
            # Только мастер: запуск длится, пока контейнеры ни разу не были здоровы
            if not facts.containers:
                self.mc_seen = now
            if self.mc_seen is None and now - self.started < cfg.boot_wait:
                return "boot"
            return "containers" if containers is not None and containers >= cfg.fault_hold else "ok"
        if not facts.mc:
            if self.mc_seen is None:
                return "boot" if now - self.started < cfg.boot_wait else "mc_down"
            return "mc_down" if now - self.mc_seen >= cfg.mc_lost else self.state
        self.mc_seen = now

        cameras = self._longest("cameras", facts.cameras, now)
        slots = self._longest("slots", facts.slots, now)
        if containers is not None and containers >= cfg.fault_hold:
            return "containers"
        if cameras is not None and cameras >= cfg.camera_lost:
            return "camera_lost"
        # Пока камеры поднимаются, сбои слотов — их следствие
        if cameras is not None:
            return "cameras_up"
        if slots is not None and slots >= cfg.fault_hold:
            return "slots"
        return "ok"


def lit(blink: Optional[tuple], t: float) -> bool:
    if blink is None:
        return False
    if isinstance(blink[0], tuple):
        return any(lit(pulse, t) for pulse in blink)
    period, on, shift = blink
    return (t - shift) % period < on


def handle_request(lines: tuple, active_low: bool = False) -> bytearray:
    pad = 64 - len(lines)
    flags = GPIOHANDLE_REQUEST_OUTPUT | (GPIOHANDLE_REQUEST_ACTIVE_LOW if active_low else 0)
    return bytearray(HANDLE_REQUEST.pack(*lines, *[0] * pad, flags, *[0] * 64,
                                         CONSUMER.encode(), len(lines), 0))


def active_low(cfg: Config) -> bool:
    # На SPARK светодиод горит при высоком уровне; низкий — для обвязки, где он висит между питанием и ножкой
    try:
        return bool(as_dict(json.loads(read_text(cfg.settings_file) or "{}")).get("active_low"))
    except ValueError:
        return False


# Выходы XS5 через ioctl /dev/gpiochip: без libgpiod, её на платах без интернета не поставить
class Gpio:
    def __init__(self, chip: str, lines: tuple, active_low: bool = False):
        import fcntl

        self.fcntl = fcntl
        self.count = len(lines)
        request = handle_request(lines, active_low)
        chip_fd = os.open(chip, os.O_RDWR | os.O_CLOEXEC)
        try:
            fcntl.ioctl(chip_fd, GPIO_GET_LINEHANDLE_IOCTL, request)
        finally:
            os.close(chip_fd)
        self.fd = HANDLE_REQUEST.unpack(request)[-1]

    def set(self, values: tuple) -> None:
        data = bytearray(64)
        data[:self.count] = bytes(int(v) for v in values)
        self.fcntl.ioctl(self.fd, GPIOHANDLE_SET_LINE_VALUES_IOCTL, data)

    def close(self) -> None:
        os.close(self.fd)


# Без платы: пишет переключения светодиодов в журнал
class FakeLeds:
    def __init__(self):
        self.values: Optional[tuple] = None

    def set(self, values: tuple) -> None:
        if values != self.values:
            logger.info("LED_0 %s  LED_1 %s", *("on " if v else "off" for v in values))
            self.values = values

    def close(self) -> None:
        pass


def supported(cfg: Config) -> bool:
    model = read_text(cfg.model_file).replace("\0", "")
    return any(name in model for name in MODEL_NAMES)


def test_values(elapsed: float) -> tuple:
    return elapsed < TEST_SECONDS / 2, TEST_SECONDS / 2 <= elapsed < TEST_SECONDS


def write_state(cfg: Config, state: str, testing: bool) -> None:
    try:
        cfg.state_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = cfg.state_file.with_name(cfg.state_file.name + ".tmp")
        tmp.write_text(json.dumps({"state": state, "testing": testing, "at": time.time()}), encoding="utf-8")
        os.replace(tmp, cfg.state_file)
    except OSError as e:
        logger.warning("state file %s not written: %s", cfg.state_file, e)


def main() -> None:
    parser = argparse.ArgumentParser(description="VARAN system status on SPARK board LEDs (XS5: LED_0, LED_1)")
    parser.add_argument("--fake", action="store_true", help="no GPIO: log LED changes instead")
    parser.add_argument("--test", action="store_true", help="light LED_0, then LED_1 for 2 s each and exit")
    parser.add_argument("--chip", default=Config.chip, help="GPIO chip of both LEDs")
    parser.add_argument("--led0", type=int, default=Config.lines[0], help="line offset of LED_0 (GPIO1_A7)")
    parser.add_argument("--led1", type=int, default=Config.lines[1], help="line offset of LED_1 (GPIO1_D6)")
    parser.add_argument("--mc-url", default=Config.mc_url, help="media-center REST address")
    parser.add_argument("--updater-url", default=Config.updater_url, help="update service address on this board")
    parser.add_argument("--active-low", action="store_true", help="LEDs are lit on the low level (default: from the settings file)")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s")

    cfg = Config(mc_url=args.mc_url, updater_url=args.updater_url, chip=args.chip, lines=(args.led0, args.led1))
    if not args.fake and not supported(cfg):
        # Чистый выход: юнит с Restart=on-failure не перезапускает, линии чужой платы не трогаются
        logger.info("not %s, LED lines are not touched", SUPPORTED_MODEL)
        return
    low = args.active_low or active_low(cfg)
    leds = FakeLeds() if args.fake else Gpio(cfg.chip, cfg.lines, low)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())

    if args.test:
        try:
            start = time.monotonic()
            while not stop.is_set() and time.monotonic() - start < TEST_SECONDS:
                leds.set(test_values(time.monotonic() - start))
                stop.wait(0.05)
        finally:
            leds.set((False, False))
            leds.close()
        return

    status = Status(cfg, time.monotonic())
    # SIGUSR1 от службы обновления: проверка светодиодов поверх индикации
    test_started: list = [None]
    if hasattr(signal, "SIGUSR1"):
        signal.signal(signal.SIGUSR1, lambda *_: test_started.__setitem__(0, time.monotonic()))

    def testing(now: float) -> bool:
        return test_started[0] is not None and now - test_started[0] < TEST_SECONDS

    def poll() -> None:
        while not stop.is_set():
            before = status.state
            if status.decide(collect(cfg), time.monotonic()) != before:
                logger.info("state %s -> %s", before, status.state)
            write_state(cfg, status.state, testing(time.monotonic()))
            stop.wait(cfg.poll_every)

    threading.Thread(target=poll, daemon=True).start()
    logger.info("status-leds started, state %s, LEDs lit on the %s level", status.state, "low" if low else "high")
    try:
        while not stop.is_set():
            now = time.monotonic()
            if testing(now):
                leds.set(test_values(now - test_started[0]))
            else:
                leds.set(tuple(lit(blink, now) for blink in PATTERNS[status.state]))
            stop.wait(0.05)
    finally:
        leds.set((False, False))
        leds.close()
        cfg.state_file.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
