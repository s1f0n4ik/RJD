import importlib.util
import json
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

spec = importlib.util.spec_from_file_location("status_leds", Path(__file__).resolve().parents[1] / "status-leds.py")
leds = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = leds
spec.loader.exec_module(leds)

COMPOSE = "services:\n  signaling-server:\n    container_name: signaling-server\n  storage-service:\n    container_name: storage-service\n"


def facts(**kw) -> "leds.Facts":
    f = leds.Facts(mc=True)
    for key, value in kw.items():
        setattr(f, key, value)
    return f


def check_patterns() -> None:
    def at(state: str, t: float) -> tuple:
        return tuple(leds.lit(blink, t) for blink in leds.PATTERNS[state])

    assert at("update", 0.1) == (True, False) and at("update", 0.6) == (False, True) and at("update", 1.1) == (True, False)
    assert at("boot", 0.5) == (True, False) and at("boot", 1.5) == (False, False)
    assert at("mc_down", 0.3) == (False, True) and at("mc_down", 7.9) == (False, True)
    assert at("containers", 0.3) == (True, True) and at("containers", 5.5) == (True, True)
    # LED_0 раз в 2 с; LED_1 раз в секунду или 2 раза в секунду
    assert [at("camera_lost", t) for t in (0.1, 0.4, 0.7, 1.1, 1.7)] == [(True, True), (False, True), (False, False), (False, True), (False, False)]
    assert [at("slots", t) for t in (0.1, 0.3, 0.6, 0.8)] == [(True, True), (False, False), (False, True), (False, False)]
    assert [at("cameras_up", t) for t in (0.1, 0.3, 0.6, 0.8)] == [(True, False), (False, False), (True, False), (False, False)]
    # Норма: LED_0 вспыхивает на 0,2 с раз в 2 с, LED_1 не горит
    assert [at("ok", t) for t in (0.1, 0.5, 1.5, 2.1)] == [(True, False), (False, False), (False, False), (True, False)]
    # Роль не назначена: оба вместе вспыхивают дважды (0–0,15 и 0,35–0,5 с), дальше темно до 2 с
    assert [at("setup", t) for t in (0.05, 0.25, 0.4, 0.6, 1.5, 2.05, 2.4)] == \
        [(True, True), (False, False), (True, True), (False, False), (False, False), (True, True), (True, True)]
    assert set(leds.PATTERNS) == {"update", "setup", "boot", "mc_down", "containers", "camera_lost", "cameras_up", "slots", "ok"}


def check_decide() -> None:
    cfg = leds.Config()

    s = leds.Status(cfg, 0)
    assert s.decide(leds.Facts(), 1) == "boot" and s.decide(leds.Facts(), 179) == "boot"
    assert s.decide(leds.Facts(), 181) == "mc_down"
    assert s.decide(facts(), 182) == "ok"

    # Камера поднимается до 30 с, потом «нет связи»; поднялась — норма
    s = leds.Status(cfg, 0)
    assert s.decide(facts(cameras={"c1/main"}), 0) == "cameras_up"
    assert s.decide(facts(cameras={"c1/main", "c2/main"}), 29) == "cameras_up"
    assert s.decide(facts(cameras={"c1/main", "c2/main"}), 30) == "camera_lost"
    assert s.decide(facts(cameras={"c2/main"}), 40) == "cameras_up"
    assert s.decide(facts(cameras={"c2/main"}), 60) == "camera_lost"
    assert s.decide(facts(), 61) == "ok"

    # Слоты: после 10 с; пока камеры поднимаются, показываются камеры
    s = leds.Status(cfg, 0)
    assert s.decide(facts(slots={"s1/n1"}), 0) == "ok"
    assert s.decide(facts(slots={"s1/n1"}, cameras={"c1/main"}), 10) == "cameras_up"
    assert s.decide(facts(slots={"s1/n1"}), 11) == "slots"
    assert s.decide(facts(slots={"s1/n1"}, cameras={"c1/main"}), 45) == "cameras_up"
    assert s.decide(facts(slots={"s1/n1"}, cameras={"c1/main"}), 75) == "camera_lost"
    assert s.decide(facts(), 76) == "ok"

    # Контейнеры: после 10 с, важнее камер и слотов
    s = leds.Status(cfg, 0)
    assert s.decide(facts(containers={"storage-service"}, cameras={"c1/main"}), 0) == "cameras_up"
    assert s.decide(facts(containers={"storage-service"}, cameras={"c1/main"}, slots={"s"}), 40) == "containers"
    assert s.decide(facts(), 41) == "ok"

    # media-center пропал: до 6 с держится прежнее состояние, затем LED_1; контейнеры при этом не показываются
    s = leds.Status(cfg, 0)
    assert s.decide(facts(), 0) == "ok"
    assert s.decide(leds.Facts(), 3) == "ok"
    assert s.decide(leds.Facts(containers={"storage-service"}), 6) == "mc_down"
    assert s.decide(leds.Facts(containers={"storage-service"}), 30) == "mc_down"
    assert s.decide(facts(containers={"storage-service"}), 31) == "containers"

    # Ролей нет (плата из образа): «не назначена», важнее неё только обновление; после назначения — снова запуск
    s = leds.Status(cfg, 0)
    assert s.decide(leds.Facts(roles=False, media=False), 0) == "setup"
    assert s.decide(leds.Facts(roles=False, media=False), 500) == "setup"
    assert s.decide(leds.Facts(roles=False, media=False, updating=True), 501) == "update"
    assert s.decide(leds.Facts(), 600) == "boot"

    # Обновление важнее всего; после него снова ожидание запуска
    s = leds.Status(cfg, 0)
    assert s.decide(facts(), 0) == "ok"
    assert s.decide(leds.Facts(updating=True, containers={"x"}), 5) == "update"
    assert s.decide(leds.Facts(), 100) == "boot"
    assert s.decide(leds.Facts(), 186) == "mc_down"


class Handler(BaseHTTPRequestHandler):
    routes: dict = {}

    def do_GET(self):
        body = self.routes.get(self.path)
        if body is None:
            self.send_response(404)
            self.end_headers()
            return
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


def check_collect(root: Path) -> None:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}"
    proc = root / "proc"
    proc.mkdir()
    opt = root / "opt"
    # Плата из образа: пакет ролей есть, ролей нет
    (opt / "varan-install" / "minion").mkdir(parents=True)
    bare = leds.collect(leds.Config(mc_url=url, updater_url=url, opt_dir=opt, proc_dir=proc, timeout=2))
    assert not bare.roles and not bare.media, bare
    (opt / "varan-minion").mkdir(parents=True)
    (opt / "varan-minion" / "docker-compose.yml").write_text(COMPOSE, encoding="utf-8")
    (opt / "varan-minion" / ".env").write_text("TAG=2026-12-01-1200-abc1234\n", encoding="utf-8")
    cfg = leds.Config(mc_url=url, updater_url=url, opt_dir=opt, proc_dir=proc, timeout=2)
    ps = {"out": "signaling-server\tUp 2 hours (healthy)\nstorage-service\tUp 3 seconds (health: starting)\nother\tExited (1)\n"}
    leds.docker_ps = lambda timeout=10: ps["out"]
    try:
        # Нет ни службы обновления, ни media-center
        f = leds.collect(cfg)
        assert not f.updating and not f.mc and not f.containers and f.roles, f

        Handler.routes = {
            "/status": {"op": {"op": "install", "state": "ok"}},
            "/camera": {"data": {"cameras": {
                "c1": {"streams": {"main": {"status": 3}, "sub": {"status": 4}}},
                "c2": {"streams": {"main": {"status": 1, "error": {"code": 2003, "since": 1, "attempts": 4}}, "sub": {"status": 0}}},
                "c3": {"display_name": "без потоков"},
            }, "virtual": {}}, "meta": None, "error": None},
        }
        f = leds.collect(cfg)
        assert f.mc and not f.updating and f.cameras == {"c2/main", "c2/sub"} and f.slots == set(), f

        Handler.routes["/neural/status"] = {"data": [
            {"stream_id": "n1", "config_id": "a", "running": True, "code": 0, "tiles": [{"camera": "c1", "state": "ok"}]},
            {"stream_id": "n2", "config_id": "b", "running": True, "code": 0, "tiles": [{"camera": "c1", "state": "stalled"}]},
            {"stream_id": "n3", "config_id": "c", "running": False, "code": 0, "tiles": []},
            {"stream_id": "n4", "config_id": "d", "running": True, "code": 5, "error": "rknn init failed", "tiles": []},
            {"stream_id": "n5", "config_id": "e", "running": True, "code": 0, "tiles": [{"camera": "c9", "state": "no_camera"}]},
        ]}
        assert leds.collect(cfg).slots == {"n2/b", "n3/c", "n4/d", "n5/e"}

        Handler.routes["/camera"] = {"data": {"cameras": None}}
        f = leds.collect(cfg)
        assert f.mc and not f.cameras

        # Контейнеры: нет в docker ps, остановлен, нездоров; docker не отвечает — все
        ps["out"] = "signaling-server\tUp 2 hours (unhealthy)\n"
        assert leds.collect(cfg).containers == {"signaling-server", "storage-service"}
        (opt / "varan-master").mkdir()
        (opt / "varan-master" / "docker-compose.yml").write_text("services:\n  fastapi:\n    container_name: fastapi\n", encoding="utf-8")
        ps["out"] = "signaling-server\tUp 1 minute\nstorage-service\tUp 1 minute (healthy)\nfastapi\tRestarting (1) 2 seconds ago\n"
        assert leds.collect(cfg).containers == {"fastapi"}
        ps["out"] = None
        assert leds.collect(cfg).containers == {"signaling-server", "storage-service", "fastapi"}

        # Обновление: операция службы или сценарий установки в процессах
        Handler.routes["/status"] = {"op": {"op": "prepare", "state": "running"}}
        f = leds.collect(cfg)
        assert f.updating and not f.mc, f
        Handler.routes["/status"] = {"op": None}
        (proc / "self").mkdir()
        (proc / "100").mkdir()
        (proc / "100" / "cmdline").write_bytes(b"/bin/bash\0./install.sh\0")
        (proc / "200").mkdir()
        (proc / "200" / "cmdline").write_bytes(b"python3\0-m\0app.main\0minion\0")
        assert not leds.collect(cfg).updating
        (proc / "300").mkdir()
        (proc / "300" / "cmdline").write_bytes(b"bash\0/var/lib/varan-updater/package/minion/install.sh\0")
        assert leds.collect(cfg).updating
        (proc / "300" / "cmdline").write_bytes(b"bash\0/opt/varan-minion/rollback.sh\0--to=2026-11-20-1430-a81b3f0\0")
        assert leds.collect(cfg).updating
        (proc / "300" / "cmdline").write_bytes(b"bash\0/var/lib/varan-updater/upgrade.sh\0/var/lib/varan-updater/updater.deb\0")
        assert leds.collect(cfg).updating
    finally:
        server.shutdown()


def check_fake_leds() -> None:
    fake = leds.FakeLeds()
    fake.set((True, False))
    fake.set((True, False))
    assert fake.values == (True, False)


def check_gpio_abi() -> None:
    # Значения из linux/gpio.h для arm64: размер gpiohandle_request и номера ioctl
    assert leds.HANDLE_REQUEST.size == 364
    assert leds.GPIO_GET_LINEHANDLE_IOCTL == 0xC16CB403
    assert leds.GPIOHANDLE_SET_LINE_VALUES_IOCTL == 0xC040B409
    fields = leds.HANDLE_REQUEST.unpack(leds.handle_request((7, 30)))
    assert fields[:3] == (7, 30, 0) and fields[64] == leds.GPIOHANDLE_REQUEST_OUTPUT, fields[:3]
    assert fields[129].rstrip(b"\0") == b"varan-leds" and fields[130] == 2 and fields[131] == 0
    # Низкий уровень: ядро переворачивает значения, флаги OUTPUT | ACTIVE_LOW
    fields = leds.HANDLE_REQUEST.unpack(leds.handle_request((7, 30), True))
    assert fields[64] == 0b110 and fields[65:129] == (0,) * 64, fields[64]


def check_active_low(root: Path) -> None:
    cfg = leds.Config(settings_file=root / "leds.json")
    assert not leds.active_low(cfg)
    cfg.settings_file.write_text('{"active_low": true}', encoding="utf-8")
    assert leds.active_low(cfg)
    cfg.settings_file.write_text('{"active_low": false}', encoding="utf-8")
    assert not leds.active_low(cfg)
    # Испорченный файл — высокий уровень, как на SPARK
    for broken in ("{", "[1]", '"x"'):
        cfg.settings_file.write_text(broken, encoding="utf-8")
        assert not leds.active_low(cfg), broken


def check_master_only() -> None:
    # Без роли исполнителя media-center нет: запуск, пока контейнеры ни разу не здоровы, затем только контейнеры
    cfg = leds.Config()
    s = leds.Status(cfg, 0)
    master = lambda **kw: leds.Facts(media=False, **kw)
    assert s.decide(master(containers={"fastapi"}), 0) == "boot"
    assert s.decide(master(containers={"fastapi"}), 60) == "boot"
    assert s.decide(master(), 61) == "ok"
    assert s.decide(master(containers={"fastapi"}), 62) == "ok"
    assert s.decide(master(containers={"fastapi"}), 72) == "containers"
    assert s.decide(master(), 73) == "ok"
    s = leds.Status(cfg, 0)
    assert s.decide(master(containers={"fastapi"}), 0) == "boot"
    assert s.decide(master(containers={"fastapi"}), 181) == "containers"
    assert s.decide(master(updating=True), 190) == "update"
    assert s.decide(master(containers={"fastapi"}), 200) == "boot"


def check_supported_and_state(root: Path) -> None:
    cfg = leds.Config(model_file=root / "model", state_file=root / "run" / "varan-leds" / "state.json")
    assert not leds.supported(cfg)
    (root / "model").write_bytes(b"Orange Pi 5B\0")
    assert not leds.supported(cfg)
    (root / "model").write_bytes(b"Orange Pi 5 Max\0")
    assert leds.supported(cfg)
    # Так модель пишет ядро Orange Pi на 192.168.1.166
    (root / "model").write_bytes(b"RK3588 OPi 5 Max\0")
    assert leds.supported(cfg)
    (root / "model").write_bytes(b"RK3588 OPi 5 Pro\0")
    assert not leds.supported(cfg)
    assert [leds.test_values(t) for t in (0.1, 1.9, 2.1, 3.9, 4.0)] == [(True, False), (True, False), (False, True), (False, True), (False, False)]
    leds.write_state(cfg, "camera_lost", True)
    saved = json.loads(cfg.state_file.read_text(encoding="utf-8"))
    assert saved["state"] == "camera_lost" and saved["testing"] is True and saved["at"] > 0


def main() -> None:
    check_patterns()
    check_decide()
    check_master_only()
    check_gpio_abi()
    with tempfile.TemporaryDirectory() as tmp:
        check_collect(Path(tmp))
    with tempfile.TemporaryDirectory() as tmp:
        check_supported_and_state(Path(tmp))
    with tempfile.TemporaryDirectory() as tmp:
        check_active_low(Path(tmp))
    check_fake_leds()
    print("status-leds check: ok")


main()
