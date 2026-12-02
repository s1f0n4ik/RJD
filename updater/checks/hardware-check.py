import json
import os
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import hardware
from app.common import Config
from app.hardware import Hardware
from app.master import Master
from app.minion import Minion
from app.web import HttpError, call, serve

ENV = "verbosity=1\nbootlogo=false\noverlay_prefix=rk3588\noverlays=i2c8-m2 pwm14-m2\nrootdev=UUID=1234\n"


class FakeRunner:
    # systemctl: состояние юнита индикации живёт здесь
    def __init__(self):
        self.unit = {"LoadState": "loaded", "ActiveState": "active", "UnitFileState": "enabled"}
        self.calls: list[list[str]] = []

    def __call__(self, cmd, log, env=None) -> int:
        self.calls.append(cmd)
        return 0

    def capture(self, cmd, timeout=20):
        self.calls.append(cmd)
        if cmd[:2] == ["systemctl", "show"]:
            return 0, "".join(f"{k}={v}\n" for k, v in self.unit.items())
        if cmd[:2] == ["systemctl", "enable"]:
            self.unit.update(ActiveState="active", UnitFileState="enabled")
        if cmd[:2] == ["systemctl", "disable"]:
            self.unit.update(ActiveState="inactive", UnitFileState="disabled")
        return 0, ""


def machine(root: Path, model: str = "Orange Pi 5 Max") -> tuple[Config, FakeRunner, dict, list]:
    dt = root / "dt"
    dt.mkdir(parents=True)
    (dt / "model").write_bytes(model.encode() + b"\0")
    (dt / "compatible").write_bytes(b"xunlong,orangepi-5-max\0rockchip,rk3588\0")
    (root / "meminfo").write_text("MemTotal:       16248000 kB\nMemFree: 1 kB\n", encoding="utf-8")
    (root / "boot" / "overlay").mkdir(parents=True)
    (root / "boot" / "orangepiEnv.txt").write_text(ENV, encoding="utf-8")
    (root / "boot" / "overlay" / "rk3588-uart6-m1.dtbo").write_bytes(b"dtbo")
    (root / "dev").mkdir()
    (root / "proc").mkdir()
    (root / "leds").mkdir()
    (root / "leds" / "status-leds.py").write_text("# подменяется\n", encoding="utf-8")
    cfg = Config(state_dir=root / "state", opt_dir=root / "opt", mc_defaults=root / "media-center", dt_dir=dt,
                 dev_dir=root / "dev", proc_dir=root / "proc", meminfo=root / "meminfo", boot_env=root / "boot" / "orangepiEnv.txt",
                 overlay_dir=root / "boot" / "overlay", leds_state=root / "run" / "state.json", leds_script=root / "leds" / "status-leds.py")
    cfg.state_dir.mkdir(parents=True)
    consumers = {7: "varan-leds", 30: "varan-leds"}
    started: list = []
    return cfg, FakeRunner(), consumers, started


def make(cfg, runner, consumers, started) -> Hardware:
    return Hardware(cfg, runner, lines=lambda chip, offset: {"used": bool(consumers.get(offset)), "consumer": consumers.get(offset)},
                    start=started.append)


def check_info_and_leds(root: Path) -> None:
    cfg, runner, consumers, started = machine(root)
    hw = make(cfg, runner, consumers, started)
    cfg.leds_state.parent.mkdir(parents=True)
    cfg.leds_state.write_text(json.dumps({"state": "camera_lost", "testing": False, "at": time.time()}), encoding="utf-8")

    info = hw.info()
    assert info["model"] == "Orange Pi 5 Max" and info["soc"] == "RK3588" and info["memory"] == 16248000 * 1024, info
    assert info["supported"] and info["leds"]["mode"] == "on" and info["leds"]["state"] == "camera_lost", info["leds"]
    assert [(line["name"], line["gpio"], line["line"]) for line in info["leds"]["lines"]] == [("LED_0", "GPIO1_A7", 7), ("LED_1", "GPIO1_D6", 30)]
    assert info["uart6"] == {"state": "off", "overlay": "uart6-m1", "overlay_file": True, "port": "/dev/ttyS6", "holder": None, "modbus": False}, info["uart6"]

    # Устаревшее состояние не показывается: служба могла зависнуть
    cfg.leds_state.write_text(json.dumps({"state": "ok", "at": time.time() - 60}), encoding="utf-8")
    assert hw.leds()["state"] is None

    # Выключение, проверка отдельным процессом, линии чужого процесса, нет службы
    assert hw.set_leds(False)["leds"]["mode"] == "off" and ["systemctl", "disable", "--now", "varan-leds"] in runner.calls
    consumers.clear()
    leds = hw.test_leds()["leds"]
    assert started == [[sys.executable, str(cfg.leds_script), "--test"]] and leds["testing"], (started, leds)
    assert hw.set_leds(True)["leds"]["mode"] == "on"
    hw.test_until = 0
    hw.test_leds()
    assert ["systemctl", "kill", "--signal=SIGUSR1", "varan-leds"] in runner.calls and len(started) == 1
    runner.unit.update(ActiveState="inactive")
    consumers[30] = "gpioset"
    assert hw.leds()["mode"] == "busy"
    try:
        hw.test_leds()
        raise AssertionError("test on busy lines accepted")
    except HttpError as e:
        assert e.status == 409
    # Уровень выходов: по умолчанию высокий; смена пишет файл и перезапускает работающую индикацию
    assert hw.leds()["active_low"] is False
    runner.unit.update(ActiveState="active")
    runner.calls.clear()
    assert hw.set_level(True)["leds"]["active_low"] is True
    assert json.loads((cfg.state_dir / hardware.LEDS_SETTINGS).read_text(encoding="utf-8")) == {"active_low": True}
    assert ["systemctl", "restart", "varan-leds"] in runner.calls, runner.calls
    runner.unit.update(ActiveState="inactive")
    runner.calls.clear()
    assert hw.set_level(False)["leds"]["active_low"] is False
    assert not any(c[:2] == ["systemctl", "restart"] for c in runner.calls), runner.calls

    runner.unit["LoadState"] = "not-found"
    assert hw.leds()["mode"] == "none"
    try:
        hw.set_leds(True)
        raise AssertionError("enable without the unit accepted")
    except HttpError as e:
        assert e.status == 409


def check_uart6(root: Path) -> None:
    # Так модель пишет ядро Orange Pi на 192.168.1.166
    cfg, runner, consumers, started = machine(root, "RK3588 OPi 5 Max")
    hw = make(cfg, runner, consumers, started)
    env = cfg.boot_env

    assert hw.set_uart6(True)["uart6"]["state"] == "pending_on"
    assert "overlays=i2c8-m2 pwm14-m2 uart6-m1\n" in env.read_text(encoding="utf-8")
    assert env.with_name("orangepiEnv.txt.varan-bak").read_text(encoding="utf-8") == ENV
    assert env.read_text(encoding="utf-8").replace("overlays=i2c8-m2 pwm14-m2 uart6-m1", "overlays=i2c8-m2 pwm14-m2") == ENV
    # Повторное включение не дублирует оверлей
    hw.set_uart6(True)
    assert env.read_text(encoding="utf-8").count("uart6-m1") == 1

    (cfg.dev_dir / "ttyS6").write_text("", encoding="utf-8")
    assert hw.uart6()["state"] == "on" and hw.uart6()["holder"] is None
    (cfg.proc_dir / "812" / "fd").mkdir(parents=True)
    (cfg.proc_dir / "812" / "comm").write_text("message-gateway\n", encoding="utf-8")
    try:
        os.symlink(str(cfg.dev_dir / "ttyS6"), cfg.proc_dir / "812" / "fd" / "5")
        uart = hw.uart6()
        assert uart["holder"] == {"pid": 812, "name": "message-gateway"} and uart["modbus"], uart
    except OSError:
        print("holder: skipped, no rights for symlinks here")

    assert hw.set_uart6(False)["uart6"]["state"] == "pending_off"
    assert env.read_text(encoding="utf-8") == ENV

    # Единственный оверлей: строка убирается целиком; нет строки — добавляется
    env.write_text("verbosity=1\noverlays=uart6-m1\n", encoding="utf-8")
    hw.set_uart6(False)
    assert env.read_text(encoding="utf-8") == "verbosity=1\n"
    hw.set_uart6(True)
    assert env.read_text(encoding="utf-8") == "verbosity=1\noverlays=uart6-m1\n"

    # Оверлея нет в образе — включение отказывает, файл не трогается
    (cfg.overlay_dir / "rk3588-uart6-m1.dtbo").unlink()
    env.write_text(ENV, encoding="utf-8")
    try:
        hw.set_uart6(True)
        raise AssertionError("missing overlay accepted")
    except HttpError as e:
        assert e.status == 409 and env.read_text(encoding="utf-8") == ENV


def check_other_board(root: Path) -> None:
    cfg, runner, consumers, started = machine(root, "Orange Pi 5B")
    hw = make(cfg, runner, consumers, started)
    (cfg.dt_dir / "compatible").write_bytes(b"rockchip,rk3588s-orangepi-5\0rockchip,rk3588\0")
    info = hw.info()
    assert not info["supported"] and info["leds"] is None and info["uart6"] is None, info
    assert info["soc"] == "RK3588S", info["soc"]
    (cfg.dt_dir / "model").write_bytes(b"RK3588 OPi 5 Pro\0")
    assert not hw.supported()
    for action in (lambda: hw.set_leds(True), hw.test_leds, lambda: hw.set_uart6(True), lambda: hw.set_level(True)):
        try:
            action()
            raise AssertionError("command on another board accepted")
        except HttpError as e:
            assert e.status == 409
    assert cfg.boot_env.read_text(encoding="utf-8") == ENV and runner.calls == [], runner.calls


def check_routes(root: Path) -> None:
    # Мастер берёт железо у службы на своей машине, имя и адрес — из реестра
    cfg, runner, consumers, started = machine(root)
    for role in ("minion", "master"):
        (cfg.opt_dir / f"varan-{role}").mkdir(parents=True)
        (cfg.opt_dir / f"varan-{role}" / ".env").write_text(f"TAG=2026-12-01-1200-abc1234\nVARAN_ROOT={root / 'varan'}\n", encoding="utf-8")
    (root / "varan" / "settings").mkdir(parents=True)
    (root / "varan" / "settings" / "devices.json").write_text(json.dumps({"devices": [{"id": "front", "ip": "10.0.0.3", "name": "Передний пост"}]}), encoding="utf-8")
    minion = Minion(cfg, runner, make(cfg, runner, consumers, started))
    server = serve(minion.routes(), "127.0.0.1", 0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    master_cfg = Config(state_dir=root / "master-state", opt_dir=cfg.opt_dir, board_url_override=lambda ip, local: url)
    master_cfg.state_dir.mkdir()
    master = Master(master_cfg)
    try:
        assert call("GET", url + "/hardware")["model"] == "Orange Pi 5 Max"
        info = master.machine()
        assert info["name"] == "Передний пост" and info["ip"] == "10.0.0.3" and info["roles"] == ["minion", "master"], info
        assert master._machine_command("/hardware/uart6", {"on": True})["uart6"]["state"] == "pending_on"
        assert master._machine_command("/hardware/leds", {"on": False})["leds"]["mode"] == "off"
        assert master._machine_command("/hardware/leds/level", {"active_low": True})["leds"]["active_low"] is True

        # Перезагрузка: отказ во время операции на плате, иначе systemctl reboot чуть позже ответа
        minion.op = {"op": "install", "state": "running"}
        try:
            master.reboot_machine()
            raise AssertionError("reboot during an install accepted")
        except HttpError as e:
            assert e.status == 409
        minion.op = {}
        assert master.reboot_machine() == {"ok": True}
        deadline = time.monotonic() + 5
        while ["systemctl", "reboot"] not in runner.calls and time.monotonic() < deadline:
            time.sleep(0.05)
        assert ["systemctl", "reboot"] in runner.calls
    finally:
        server.shutdown()
        server.server_close()


def main() -> None:
    # Значения из linux/gpio.h: размер gpioline_info и номер GPIO_GET_LINEINFO_IOCTL
    assert hardware.LINE_INFO.size == 72 and hardware.GPIO_GET_LINEINFO_IOCTL == 0xC048B402
    for check in (check_info_and_leds, check_uart6, check_other_board, check_routes):
        with tempfile.TemporaryDirectory() as tmp:
            check(Path(tmp))
    print("hardware check: ok")


main()
