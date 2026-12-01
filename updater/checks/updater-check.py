import dataclasses
import hashlib
import io
import json
import logging
import os
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Optional

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import package
from app.common import Config, fmt_size, read_env, release_key, release_label
from app.master import Master
from app.minion import Minion
from app.web import HttpError, call, put_file, serve

OLD = "2026-10-23-2495dda"
BASE = "2026-11-06-0900-4f2c9e1"
NEW = "2026-11-20-1430-a81b3f0"
NEWER = "2026-11-21-1000-b72c0d1"
NEWEST = "2026-11-22-0800-c00ffee"
LAST = "2026-11-23-0800-d00d00d"
CONTAINERS = {"minion": ["signaling-server", "storage-service"], "master": ["fastapi", "frontend"]}


def set_env(path: Path, key: str, value: str) -> None:
    lines = [line for line in path.read_text(encoding="utf-8").splitlines() if not line.startswith(key + "=")]
    path.write_text("\n".join(lines + [f"{key}={value}"]) + "\n", encoding="utf-8")


class FakeRunner:
    # install.sh и rollback.sh платы: меняют TAG/PREV_TAG так же, как настоящие скрипты
    def __init__(self, board: "Board"):
        self.board = board
        self.calls: list[list[str]] = []

    def __call__(self, cmd, log, env=None) -> int:
        self.calls.append(cmd)
        if cmd[0] == "systemd-run":
            # upgrade.sh: ok — служба отвечает новой версией, failed — возврат на прежнюю, silent — итога нет
            script, state_dir, old, new = cmd[4], Path(cmd[6]), cmd[7], cmd[8]
            assert cmd[3] == "bash" and Path(script) == state_dir / "upgrade.sh" and Path(script).is_file(), cmd
            hook = self.board.hooks.get("systemd-run")
            if hook:
                hook()
            if self.board.upgrade == "ok":
                self.board.minion.cfg.version = new
            if self.board.upgrade != "silent":
                error = None if self.board.upgrade == "ok" else f"служба обновления {new} не ответила за 90 с, служба возвращена на {old}"
                (state_dir / "upgrade.json").write_text(json.dumps({"state": "ok" if not error else "failed", "from": old, "to": new,
                                                                    "error": error, "at": time.time()}), encoding="utf-8")
            return 0
        assert env == {"VARAN_UNATTENDED": "1"}, env
        script, args = Path(cmd[1]), cmd[2:]
        role = script.parent.name.replace("varan-", "")
        hook = self.board.hooks.get((script.name, args[0] if args else "", role))
        if hook and hook():
            return 1
        env_file = self.board.opt / f"varan-{role}" / ".env"
        current, prev = read_env(env_file, "TAG"), read_env(env_file, "PREV_TAG")
        if script.name == "install.sh" and not args:
            tag = json.loads((script.parents[1] / "manifest.json").read_text(encoding="utf-8"))["tag"]
            if current != tag:
                set_env(env_file, "PREV_TAG", current)
            set_env(env_file, "TAG", tag)
        elif script.name == "rollback.sh":
            target = args[0].split("=", 1)[1]
            if target == prev:
                set_env(env_file, "TAG", prev)
                set_env(env_file, "PREV_TAG", current)
            elif target != current:
                return 1
        log(f"fake {script.name} {' '.join(args)}")
        return 0

    def capture(self, cmd, timeout=20):
        if cmd[:2] == ["docker", "image"]:
            # Слои образов платы: None — docker не отвечает
            if self.board.layers is None:
                return 1, ""
            return 0, "sha256:img1\n" if cmd[2] == "ls" else "".join(f"{layer}\n" for layer in sorted(self.board.layers))
        lines = []
        for role, names in CONTAINERS.items():
            tag = read_env(self.board.opt / f"varan-{role}" / ".env", "TAG")
            state = "Up 1 minute (unhealthy)" if tag in self.board.unhealthy else "Up 1 minute (healthy)"
            lines += [f"{name}\t{state}" for name in names]
        return 0, "\n".join(lines)


class Board:
    def __init__(self, root: Path, name: str, roles: list[str]):
        self.dir = root / name
        self.opt = self.dir / "opt"
        for role in roles:
            (self.opt / f"varan-{role}").mkdir(parents=True)
            (self.opt / f"varan-{role}" / ".env").write_text(f"TAG={BASE}\nPREV_TAG={OLD}\n", encoding="utf-8")
            (self.opt / f"varan-{role}" / "rollback.sh").write_text("# подменяется FakeRunner\n", encoding="utf-8")
            compose = "services:\n" + "".join(f"  {n}:\n    container_name: {n}\n" for n in CONTAINERS[role])
            (self.opt / f"varan-{role}" / "docker-compose.yml").write_text(compose, encoding="utf-8")
        (self.dir / "media-center").write_text('MC_ARGS="--rest-port=7777 --detection-ip=127.0.0.1 --modules=neural"\n', encoding="utf-8")
        cfg = Config(state_dir=self.dir / "state", opt_dir=self.opt, mc_defaults=self.dir / "media-center")
        cfg.state_dir.mkdir(parents=True)
        self.mc = True
        self.unhealthy: set[str] = set()
        self.upgrade = "ok"
        self.layers: Optional[set] = set()
        self.hooks: dict = {}
        self.runner = FakeRunner(self)
        self.minion = Minion(cfg, self.runner)
        self.minion.mc_alive = lambda: self.mc
        self.port = 0
        self.start()

    def start(self) -> None:
        self.server = serve(self.minion.routes(), "127.0.0.1", self.port)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def tag(self, role: str = "minion") -> str:
        return read_env(self.opt / f"varan-{role}" / ".env", "TAG")

    def prev(self, role: str = "minion") -> str:
        return read_env(self.opt / f"varan-{role}" / ".env", "PREV_TAG")

    def staged(self) -> bool:
        return (self.dir / "state" / "package").exists()


def make_file(path: Path, tag: str, base: str, updater: str = "1.0.0+test", images: int = 3 * 1024 * 1024 + 17,
              layers: Optional[dict] = None) -> Path:
    blobs = {}
    for role in ("minion", "master"):
        blobs[f"{role}/images.tar.gz"] = (role, os.urandom(images))
        for name in ("docker-compose.yml", ".env.example", "install.sh", "rollback.sh"):
            blobs[f"{role}/{name}"] = (role, f"{role} {name} {tag}\n".encode())
    blobs["media-center.deb"] = ("minion", os.urandom(4096))
    blobs["updater.deb"] = ("all", os.urandom(2048))
    manifest = {
        "format": 1, "tag": tag, "base": base, "updater_version": updater,
        "components": [{"name": "fastapi", "changed": True}, {"name": "frontend", "changed": False}, {"name": "media-center", "changed": True}],
        "parts": [{"path": p, "role": r, "size": len(b), "sha256": hashlib.sha256(b).hexdigest()} for p, (r, b) in blobs.items()],
    }
    if layers is not None:
        # Описание образов, как пишет update-pack.py: роль → (все слои, слои в файле)
        manifest["images"] = {role: [{"name": f"varan/{role}:{tag}", "layers": all_, "shipped": shipped}] for role, (all_, shipped) in layers.items()}
    with tarfile.open(path, "w") as archive:
        for name, data in [("manifest.json", json.dumps(manifest).encode())] + [(f"./{p}", b) for p, (_, b) in blobs.items()]:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return path


def wait(predicate, timeout: float = 30, what: str = ""):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


def clean(boards: list, what: str) -> None:
    try:
        wait(lambda: not any(b.staged() for b in boards), 10, what)
    except AssertionError:
        left = [b for b in boards if b.staged()]
        detail = [(b.dir.name, sorted(str(p.relative_to(b.dir)) for p in (b.dir / "state" / "package").rglob("*")), b.minion.op, b.minion.log.lines()[-4:]) for b in left]
        raise AssertionError(f"{what}: package left on {detail}") from None


def main() -> None:
    assert release_label(NEW) == "20 нояб. 2026, 14:30", release_label(NEW)
    assert release_label("2026-08-04-de316348") == "4 авг. 2026"
    assert release_label(None) == "нет версии"
    assert release_key(NEW) > release_key(BASE) > release_key(OLD)
    assert fmt_size(10_500_000) == "10,0 МБ" and fmt_size(1_200_000_000) == "1,12 ГБ"
    try:
        package.check_manifest({"format": 1, "tag": NEW, "base": "", "parts": [{"path": "../x", "role": "all", "size": 1, "sha256": "0" * 64}]})
        raise AssertionError("path traversal accepted")
    except package.PackageError:
        pass

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        b1 = Board(root, "b1", ["minion", "master"])
        b2 = Board(root, "b2", ["minion"])
        b3 = Board(root, "b3", ["minion"])
        boards = [b1, b2, b3]
        dead = serve({}, "127.0.0.1", 0)
        threading.Thread(target=dead.serve_forever, daemon=True).start()

        # Команды на плату принимаются только от адреса мастера из флагов ядра
        (b2.dir / "media-center").write_text('MC_ARGS="--detection-ip=10.0.0.1"\n', encoding="utf-8")
        b2.minion._allow(SimpleNamespace(client="10.0.0.1"))
        try:
            b2.minion._allow(SimpleNamespace(client="10.0.0.9"))
            raise AssertionError("foreign master accepted")
        except HttpError as e:
            assert e.status == 403
        (b2.dir / "media-center").write_text('MC_ARGS="--detection-ip=127.0.0.1"\n', encoding="utf-8")

        varan = root / "varan"
        (varan / "settings").mkdir(parents=True)
        set_env(b1.opt / "varan-master" / ".env", "VARAN_ROOT", str(varan))
        devices = [{"id": f"b{i}", "ip": f"10.0.0.{i}", "name": f"Плата {i}", "modules": []} for i in range(1, 5)]
        (varan / "settings" / "devices.json").write_text(json.dumps({"devices": devices, "routing": {}}), encoding="utf-8")
        urls = {f"10.0.0.{i}": f"http://127.0.0.1:{b.port}" for i, b in enumerate(boards, 1)}
        urls["10.0.0.4"] = f"http://127.0.0.1:{dead.server_address[1]}"

        fastapi = {"transition": None, "problems": []}
        api = serve({
            ("GET", "/api/config/status"): lambda r: {"devices": [], "transition": fastapi["transition"]},
            ("GET", "/api/config/runtime"): lambda r: {"transition": fastapi["transition"], "summary": {"state": "ok", "problems": fastapi["problems"]}},
        }, "127.0.0.1", 0)
        threading.Thread(target=api.serve_forever, daemon=True).start()

        cfg = Config(state_dir=root / "master-state", opt_dir=b1.opt, fastapi_url=f"http://127.0.0.1:{api.server_address[1]}",
                     health_timeout=3, lost_after=1.5, poll_every=0.05, retry_pause=0.2, retry_failed=0.5, upgrade_timeout=4,
                     board_url_override=lambda ip, local: urls[ip])
        cfg.state_dir.mkdir()
        master = Master(cfg)
        mc_online = set()
        master.mc_alive = lambda ip: ip in mc_online
        server = serve(master.routes(), "127.0.0.1", 0)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}"

        def state() -> dict:
            return call("GET", url + "/state", timeout=10)

        def upload(path: Path) -> dict:
            return put_file(url + "/file", path, lambda n: None, threading.Event())

        def finished(*phases: str) -> dict:
            return wait(lambda: (s := state())["rollout"] and s["rollout"]["phase"] in phases and not s["busy"] and s, 60, f"phases {phases}")

        def events(s: dict) -> str:
            return "\n".join(e["text"] for e in s["rollout"]["events"])

        # Не файл обновления отвергается целиком
        garbage = root / "garbage.tar"
        garbage.write_bytes(os.urandom(5000))
        try:
            upload(garbage)
            raise AssertionError("garbage accepted")
        except HttpError as e:
            assert e.status == 400, e

        # Дельта от текущей версии: проверки зелёные, офлайн-плата пропускается
        s = upload(make_file(root / "new.tar", NEW, BASE))
        assert s["file"]["kind"] == "delta" and s["file"]["label"] == "20 нояб. 2026, 14:30" and s["file"]["changed"] == 2, s["file"]
        assert s["system"]["version"] == BASE and not s["busy"]
        # Условие агента (X-If-File): замена только того файла, который он видел, или только при пустом месте; иначе 409
        seen = s["file"]["sha256"]
        for expected in ("none", "0" * 64):
            try:
                put_file(url + "/file", make_file(root / "cond.tar", NEWER, BASE), lambda n: None, threading.Event(), headers={"X-If-File": expected})
                raise AssertionError(f"conditional upload with {expected} accepted")
            except HttpError as e:
                assert e.status == 409 and "changed meanwhile" in str(e), e
        assert state()["file"]["sha256"] == seen
        s = put_file(url + "/file", root / "new.tar", lambda n: None, threading.Event(), headers={"X-If-File": seen})
        assert s["file"]["sha256"] == seen and s["file"]["tag"] == NEW, s["file"]
        # Манифест без base и components читается: состояние службы обращается к ним напрямую
        bare = package.check_manifest({"format": 1, "tag": NEW, "parts": [{"path": "updater.deb", "role": "all", "size": 1, "sha256": "0" * 64}]})
        assert bare["base"] == "" and bare["components"] == [], bare
        try:
            package.check_manifest({"format": 1, "tag": NEW, "components": ["x"], "parts": [{"path": "updater.deb", "role": "all", "size": 1, "sha256": "0" * 64}]})
            raise AssertionError("components of strings accepted")
        except package.PackageError:
            pass
        # Команда сервера парка без «Разрешена» в разделе машины — отказ в момент запуска, после проверок плат
        try:
            call("POST", url + "/start", {"sha256": seen}, timeout=20, headers={"X-Remote-Install": "1"})
            raise AssertionError("remote install without permission started")
        except HttpError as e:
            assert e.status == 409 and "not allowed" in str(e), e
        assert not state()["busy"]
        # Пакет, сохранённый прежней версией службы без base, приводится к нынешнему виду при запуске
        legacy = dataclasses.replace(cfg, state_dir=root / "legacy-state")
        (legacy.state_dir / "upload").mkdir(parents=True)
        stored = json.loads((cfg.state_dir / "upload" / "file.json").read_text(encoding="utf-8"))
        stored["manifest"].pop("base")
        (legacy.state_dir / "upload" / "file.json").write_text(json.dumps(stored), encoding="utf-8")
        assert Master(legacy).file["manifest"]["base"] == ""
        stored["manifest"]["components"] = "broken"
        (legacy.state_dir / "upload" / "file.json").write_text(json.dumps(stored), encoding="utf-8")
        assert Master(legacy).file is None and not (legacy.state_dir / "upload" / "file.json").exists()
        levels = {c["title"]: c["level"] for c in s["checks"]}
        assert "err" not in levels.values(), s["checks"]
        assert levels["Базовая версия подходит"] == "ok" and levels["«Плата 4» офлайн, будет пропущена"] == "skip", levels
        assert [b["online"] for b in s["boards"]] == [True, True, True, False]
        assert s["file"]["sha256"] == hashlib.sha256((root / "new.tar").read_bytes()).hexdigest() and s["last_error"] is None

        # Запуск с ожидаемым sha256 другого файла отклоняется
        for bad in ("0" * 64, 5):
            try:
                call("POST", url + "/start", {"sha256": bad})
                raise AssertionError("start with a foreign sha256")
            except HttpError as e:
                assert e.status == 409 and not state()["rollout"], e

        b3.upgrade = "failed"
        call("POST", url + "/start", {"sha256": s["file"]["sha256"].upper()})
        s = finished("done", "rolled_back", "failed")
        assert s["rollout"]["phase"] == "done", events(s)
        # Самообновление службы: на b3 не поднялось — последняя ошибка, остальные платы на новой службе
        error = wait(lambda: state()["last_error"], 10, "upgrade failure noted")
        assert error["phase"] == "updater" and error["board"] == {"id": "b3", "name": "Плата 3"} and "возвращена на dev" in error["text"], error
        assert b1.minion.cfg.version == b2.minion.cfg.version == "1.0.0+test" and b3.minion.cfg.version == "dev"
        assert wait(lambda: state()["rollout"]["upgrade"]["checked"], 10, "upgrade checked")
        assert state()["rollout"]["upgrade"]["boards"] == ["b1", "b2", "b3"] and state()["rollout"]["finish_sent"]
        b3.upgrade = "ok"
        assert [b.tag() for b in boards] == [NEW] * 3 and b1.tag("master") == NEW and b1.prev("master") == BASE
        rows = {row["id"]: row for row in s["rollout"]["boards"]}
        assert rows["b1"]["steps"] == {"delivery": "ok", "install": "ok", "master": "ok", "check": "ok"}, rows["b1"]
        assert rows["b2"]["steps"] == {"delivery": "ok", "install": "ok", "master": "na", "check": "ok"}, rows["b2"]
        assert rows["b4"]["skipped"] and rows["b4"]["steps"] is None and "url" not in rows["b1"]
        assert s["file"] is None and "Все платы прошли проверку, система на 20 нояб. 2026, 14:30" in events(s)
        clean(boards, "finish on boards")
        wait(lambda: all(any(c[0] == "systemd-run" for c in b.runner.calls) for b in boards), 10, "updater self-update")
        assert any("получено minion/images.tar.gz" in line for line in call("GET", url + "/board-log?id=b2")["lines"])

        # Откат по команде сервера без «Разрешена» на машине не запускается
        try:
            call("POST", url + "/revert", {}, headers={"X-Remote-Install": "1"})
            raise AssertionError("remote revert without permission started")
        except HttpError as e:
            assert e.status == 409 and "not allowed" in str(e), e
        # Возврат по кнопке меняет версии местами
        call("POST", url + "/revert", {})
        s = finished("done", "rolled_back")
        assert s["rollout"]["phase"] == "done" and s["rollout"]["kind"] == "revert", events(s)
        assert [b.tag() for b in boards] == [BASE] * 3 and b1.tag("master") == BASE and b2.prev() == NEW
        assert s["system"]["label"] == "6 нояб. 2026, 09:00" and s["system"]["prev"] == NEW

        # Дельта от другой версии не запускается
        s = upload(make_file(root / "foreign.tar", NEWER, NEW))
        assert any(c["level"] == "err" and c["title"] == "Дельта не подходит к этой системе" for c in s["checks"]), s["checks"]
        try:
            call("POST", url + "/start", {})
            raise AssertionError("foreign delta started")
        except HttpError as e:
            assert e.status == 409

        # Плата не прошла проверку: общий откат всех плат, файл остаётся для повтора
        upload(make_file(root / "newer.tar", NEWER, BASE))
        b2.unhealthy = {NEWER}
        mark = len(b2.runner.calls)
        call("POST", url + "/start", {})
        s = finished("done", "rolled_back", "failed")
        assert s["rollout"]["phase"] == "rolled_back", events(s)
        assert [b.tag() for b in boards] == [BASE] * 3 and b1.tag("master") == BASE
        rows = {row["id"]: row for row in s["rollout"]["boards"]}
        assert "не поднялись контейнеры" in rows["b2"]["error"] and rows["b2"]["steps"]["check"] == "fail", rows["b2"]
        assert rows["b1"]["steps"]["install"] == "back" and rows["b1"]["steps"]["master"] == "wait", rows["b1"]
        assert "Общий откат на 6 нояб. 2026, 09:00" in events(s) and s["file"]["tag"] == NEWER
        assert "повтор 2 из 3" in events(s) and "повтор 3 из 3" in events(s), events(s)
        installs = [c for c in b2.runner.calls[mark:] if c[0] == "bash" and c[1].endswith("install.sh") and len(c) == 2]
        assert len(installs) == 3, installs
        error = s["last_error"]
        assert error["board"]["id"] == "b2" and error["phase"] == "install" and error["tag"] == NEWER and "не поднялись" in error["text"], error
        clean(boards, "discard after rollback")

        # Повтор того же файла: первая попытка установки на b2 падает, вторая проходит; успех сбрасывает ошибку
        b2.unhealthy = set()
        fails = [1]
        b2.hooks[("install.sh", "", "minion")] = lambda: fails and bool(fails.pop())
        call("POST", url + "/start", {})
        s = finished("done", "rolled_back", "failed")
        assert s["rollout"]["phase"] == "done" and [b.tag() for b in boards] == [NEWER] * 3, events(s)
        assert "повтор 2 из 3" in events(s) and "повтор 3 из 3" not in events(s) and s["last_error"] is None, events(s)
        assert not (cfg.state_dir / "last-error.json").exists()
        b2.hooks.clear()

        # Постоянная база: платы уже новее базы, дельта от неё всё равно подходит
        s = upload(make_file(root / "from-base.tar", NEWEST, BASE))
        titles = {c["title"]: c["level"] for c in s["checks"]}
        assert titles.get("Базовая версия подходит") == "ok" and "err" not in titles.values(), s["checks"]

        # Дельта с описанием образов сверяется по слоям плат: от последней версии, от любой другой; плата без сверки — по версии
        layer = {n: "sha256:" + f"{n:x}" * 64 for n in range(1, 6)}
        images = {"minion": ([layer[1], layer[2], layer[3]], [layer[3]]), "master": ([layer[1], layer[4], layer[5]], [layer[5]])}

        def base_check(s: dict) -> dict:
            return next(c for c in s["checks"] if c["title"] in ("Базовая версия подходит", "Дельта не подходит к этой системе"))

        b1.layers, b2.layers, b3.layers = {layer[1], layer[2], layer[4]}, {layer[1], layer[2]}, {layer[1], layer[2]}
        c = base_check(upload(make_file(root / "from-last.tar", LAST, NEWER, layers=images)))
        assert c["level"] == "ok" and c["detail"] == "Нужные слои образов есть на всех платах в сети", c
        b2.layers = {layer[1]}
        c = base_check(upload(make_file(root / "no-layer.tar", LAST, NEWER, layers=images)))
        assert c["level"] == "err" and "на «Плата 2»" in c["detail"] and "нет 1 слоёв" in c["detail"] and "Плата 3" not in c["detail"], c
        try:
            call("POST", url + "/start", {})
            raise AssertionError("delta without layers started")
        except HttpError as e:
            assert e.status == 409
        b2.layers = {layer[1], layer[2]}
        # База новее плат: по версии не подошла бы, по слоям подходит
        c = base_check(upload(make_file(root / "newer-base.tar", LAST, NEWEST, layers=images)))
        assert c["level"] == "ok", c
        b3.layers = None
        c = base_check(upload(make_file(root / "no-docker.tar", LAST, NEWEST, layers=images)))
        assert c["level"] == "err" and "«Плата 3» на более старой версии" in c["detail"] and "Плата 2" not in c["detail"], c
        b1.layers = b2.layers = b3.layers = set()
        call("DELETE", url + "/file")

        # Плата пропала во время установки: остальные откатываются, она вернётся сама, когда появится
        upload(make_file(root / "newest.tar", NEWEST, ""))

        def lose() -> bool:
            threading.Thread(target=b3.stop).start()
            time.sleep(2.5)
            return False

        b3.hooks[("install.sh", "", "minion")] = lose
        call("POST", url + "/start", {})
        s = finished("rolled_back", "done", "failed")
        assert s["rollout"]["phase"] == "rolled_back", events(s)
        assert b1.tag() == NEWER and b2.tag() == NEWER and b1.tag("master") == NEWER
        assert s["pending"] == [{"id": "b3", "name": "Плата 3"}] and "вернётся сама" in events(s), s["pending"]
        b3.hooks.clear()
        wait(lambda: b3.tag() == NEWEST, 10, "lost board finishing its install")
        b3.start()
        wait(lambda: not state()["pending"], 20, "pending restore")
        assert b3.tag() == NEWER and "«Плата 3» снова в сети" in events(state())
        lost_error = state()["last_error"]
        assert lost_error["board"]["id"] == "b3" and "связь пропала" in lost_error["text"] and "повтор" not in events(state()), lost_error

        # Отмена во время доставки: на платах ничего не меняется, последняя ошибка остаётся прежней
        upload(make_file(root / "last.tar", LAST, ""))
        b2.hooks[("install.sh", "--prepare", "minion")] = lambda: time.sleep(1.5)
        call("POST", url + "/start", {})
        wait(lambda: state()["rollout"]["boards"][0]["steps"]["delivery"] == "ok", 20, "delivery on b1")
        call("POST", url + "/cancel", {})
        s = finished("cancelled", "failed", "done")
        assert s["rollout"]["phase"] == "cancelled", events(s)
        assert [b.tag() for b in boards] == [NEWER] * 3
        assert s["last_error"] == lost_error and json.loads((cfg.state_dir / "last-error.json").read_text(encoding="utf-8")) == lost_error
        clean(boards, "discard after cancel")
        assert any(c[2:] == ["--discard"] for c in b1.runner.calls if len(c) > 2)

        # Сбой подготовки на одной плате: доставка не удалась, ничего не установлено
        b2.hooks[("install.sh", "--prepare", "minion")] = lambda: True
        call("POST", url + "/start", {})
        s = finished("failed", "cancelled", "done", "rolled_back")
        assert s["rollout"]["phase"] == "failed" and "Доставка не удалась" in events(s), events(s)
        assert [b.tag() for b in boards] == [NEWER] * 3
        assert s["last_error"]["board"]["id"] == "b2" and s["last_error"]["phase"] == "delivery", s["last_error"]
        clean(boards, "discard after failed delivery")
        b2.hooks.clear()

        # Плата пропала посреди доставки: доставка не удалась, версии прежние
        def drop() -> bool:
            threading.Thread(target=b3.stop).start()
            time.sleep(2.5)
            return False

        b3.hooks[("install.sh", "--prepare", "minion")] = drop
        call("POST", url + "/start", {})
        s = finished("failed", "cancelled", "done", "rolled_back")
        assert s["rollout"]["phase"] == "failed" and [b.tag() for b in boards] == [NEWER] * 3, events(s)
        assert s["last_error"]["board"]["id"] == "b3" and "связь пропала" in s["last_error"]["text"], s["last_error"]
        b3.hooks.clear()
        b3.start()
        clean([b1, b2], "discard after a board was lost in delivery")

        # Нет места на плате посреди приёма: плата отвечает 507, а не обрывом; доставка не удалась, версии прежние
        receive = package.receive

        def full(read, length, dest, part):
            if b2.dir in dest.parents and part["size"] > 1 << 20:
                read(1 << 20)
                raise OSError(28, "No space left on device")
            receive(read, length, dest, part)

        package.receive = full
        upload(make_file(root / "big.tar", LAST, "", images=64 << 20))
        call("POST", url + "/start", {})
        s = finished("failed", "cancelled", "done", "rolled_back")
        package.receive = receive
        assert s["rollout"]["phase"] == "failed" and [b.tag() for b in boards] == [NEWER] * 3, events(s)
        error = s["last_error"]
        assert error["board"]["id"] == "b2" and "No space left" in error["text"] and "связь" not in error["text"], error
        assert not {row["id"]: row for row in s["rollout"]["boards"]}["b2"]["lost"]
        clean(boards, "discard after a full disk")

        # Перезапуск службы платы посреди операции: операция помечается прерванной
        b2.minion.op = {"op": "install", "tag": LAST, "state": "running", "error": None, "started": time.time(), "finished": None}
        (b2.dir / "state" / "minion.json").write_text(json.dumps(b2.minion.op), encoding="utf-8")
        restarted = Minion(b2.minion.cfg, b2.runner)
        assert restarted.op["state"] == "failed" and "прервана перезапуском" in restarted.op["error"], restarted.op
        b2.minion.op = restarted.op

        # Плата ответила отказом на возврат: откат не завершён, плата в очереди, повтор доводит возврат
        stuck = "2026-11-24-1300-e0e0e0e"
        upload(make_file(root / "stuck.tar", stuck, ""))
        b2.unhealthy = {stuck}
        refuse = [1]
        b3.hooks[("rollback.sh", f"--to={NEWER}", "minion")] = lambda: bool(refuse)
        call("POST", url + "/start", {"confirm": True})
        s = finished("rollback_failed", "rolled_back", "done", "failed")
        assert s["rollout"]["phase"] == "rollback_failed" and "Откат не завершён: «Плата 3»" in events(s), events(s)
        assert b1.tag() == b2.tag() == NEWER and b3.tag() == stuck
        rows = {row["id"]: row for row in s["rollout"]["boards"]}
        assert rows["b3"]["restore_error"] and not rows["b3"]["lost"] and s["pending"] == [{"id": "b3", "name": "Плата 3"}], rows["b3"]
        assert s["last_error"]["phase"] == "rollback" and s["last_error"]["board"]["id"] == "b3", s["last_error"]
        # A6R1-18: пока возврат платы на связи не закончен, новая раскатка и возврат не начинаются
        for path, body in (("/start", {"confirm": True}), ("/revert", {})):
            try:
                call("POST", url + path, body)
                raise AssertionError(f"{path} must be refused while a rollback is pending")
            except HttpError as e:
                assert e.status == 409 and "Плата 3" in str(e), e
        assert state()["rollout"]["phase"] == "rollback_failed"
        # A6R2-04: пока плата ждала повтора, она сменила адрес; по прежнему адресу никто не отвечает — возврат идёт по новому из реестра
        moved = [dict(d, ip="10.0.0.33") if d["id"] == "b3" else d for d in devices]
        (varan / "settings" / "devices.json").write_text(json.dumps({"devices": moved, "routing": {}}), encoding="utf-8")
        urls["10.0.0.33"], urls["10.0.0.3"] = urls["10.0.0.3"], urls["10.0.0.4"]
        with master.lock:
            master.pending["b3"]["url"] = urls["10.0.0.4"]
        refuse.clear()
        s = wait(lambda: (s := state())["rollout"]["phase"] == "rolled_back" and s, 20, "refused board restored by the queue")
        assert b3.tag() == NEWER and not s["pending"] and "«Плата 3» возвращена на" in events(s), events(s)
        assert {row["id"]: row for row in s["rollout"]["boards"]}["b3"]["restore_error"] is None
        (varan / "settings" / "devices.json").write_text(json.dumps({"devices": devices, "routing": {}}), encoding="utf-8")
        urls["10.0.0.3"] = urls.pop("10.0.0.33")
        b2.unhealthy = set()
        b3.hooks.clear()
        clean(boards, "discard after a refused restore")

        # Пока шли предстартовые проверки, опубликован другой файл: запуск отклоняется
        first, second = "2026-11-24-1400-f100001", "2026-11-24-1401-f200002"
        upload(make_file(root / "first.tar", first, "", "1.0.2+test"))
        checks = master.checks

        def racing(boards_now, info=None):
            result = checks(boards_now, info)
            if info is not None:
                master.file = dict(master.file)
            return result

        master.checks = racing
        try:
            call("POST", url + "/start", {"confirm": True})
            raise AssertionError("start with a file replaced during the checks")
        except HttpError as e:
            assert e.status == 409 and "changed" in str(e), e
        finally:
            del master.checks

        # Две раскатки подряд: итог самообновления первой не пришёл, вторая следит за своим и пишет ошибку со своим тегом
        b3.upgrade = "silent"
        call("POST", url + "/start", {"confirm": True})
        s = finished("done", "rolled_back", "failed")
        assert s["rollout"]["phase"] == "done" and all(row["finished"] for row in s["rollout"]["boards"] if not row["skipped"]), s["rollout"]["boards"]
        first_id = s["rollout"]["id"]
        upload(make_file(root / "second.tar", second, "", "1.0.3+test"))
        b3.upgrade = "failed"
        call("POST", url + "/start", {"confirm": True})
        s = finished("done", "rolled_back", "failed")
        assert s["rollout"]["phase"] == "done" and s["rollout"]["id"] != first_id, events(s)
        error = wait(lambda: state()["last_error"], 10, "self-update failure of the second rollout")
        assert error["tag"] == second and error["board"]["id"] == "b3" and "1.0.3+test" in error["text"], error
        time.sleep(cfg.upgrade_timeout + 1)
        s = state()
        assert s["last_error"] == error and "1.0.2+test" not in events(s) and s["rollout"]["upgrade"]["checked"], (s["last_error"], events(s))
        b3.upgrade = "ok"

        # Плата в сети без службы обновления и смена профиля запрещают запуск
        upload(make_file(root / "blocked.tar", LAST, ""))
        mc_online.add("10.0.0.4")
        fastapi["transition"] = {"phase": "loading"}
        titles = {c["title"]: c["level"] for c in state()["checks"]}
        assert titles.get("«Плата 4» без службы обновления") == "err" and titles.get("Идёт смена профиля") == "err", titles
        try:
            call("POST", url + "/start", {})
            raise AssertionError("start with a board without updater")
        except HttpError as e:
            assert e.status == 409
        lock = call("GET", url + "/lock")
        assert {k: lock[k] for k in ("busy", "phase", "kind")} == {"busy": False, "phase": "done", "kind": "update"}, lock
        # C2: полоса обновления на экранах машины — целевая версия и запуск сервером парка
        assert lock["target_label"] and isinstance(lock["remote"], bool), lock
        fastapi["transition"] = None
        mc_online.clear()
        server.shutdown()
        server.server_close()

        crashes(root, boards, urls, f"http://127.0.0.1:{api.server_address[1]}")

        for item in (api, dead, *(b.server for b in boards)):
            item.shutdown()
            item.server_close()
    print("updater-check: OK")


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def serve_master(spec: dict) -> None:
    # Отдельный процесс update-master для сценариев падения: убивается и запускается заново на том же состоянии
    logging.disable(logging.WARNING)
    urls = spec["urls"]
    cfg = Config(state_dir=Path(spec["state"]), opt_dir=Path(spec["opt"]), fastapi_url=spec["fastapi"], health_timeout=3,
                 lost_after=1.5, poll_every=0.05, retry_pause=0.2, retry_failed=0.5, install_attempts=spec["attempts"], upgrade_timeout=4,
                 board_url_override=lambda ip, local: urls[ip])
    master = Master(cfg)
    master.mc_alive = lambda ip: False
    serve(master.routes(), "127.0.0.1", spec["port"]).serve_forever()


def crashes(root: Path, boards: list, urls: dict, fastapi_url: str) -> None:
    b1, b2, b3 = boards
    state_dir = root / "crash-state"
    state_dir.mkdir()
    port = free_port()
    url = f"http://127.0.0.1:{port}"
    spec = {"state": str(state_dir), "opt": str(b1.opt), "fastapi": fastapi_url, "urls": urls, "port": port}
    procs = []

    def launch(attempts: int = 3) -> None:
        spec_file = root / f"master-{len(procs)}.json"
        spec_file.write_text(json.dumps({**spec, "attempts": attempts}), encoding="utf-8")
        procs.append(subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--master", str(spec_file)]))

        def up() -> bool:
            try:
                return call("GET", url + "/lock", timeout=2) is not None
            except Exception:
                return False

        wait(up, 20, "master process")

    def kill() -> None:
        procs[-1].kill()
        procs[-1].wait()

    def state() -> dict:
        return call("GET", url + "/state", timeout=10)

    def finished(*phases: str) -> dict:
        return wait(lambda: (s := state())["rollout"] and s["rollout"]["phase"] in phases and not s["busy"] and s, 60, f"phases {phases}")

    def running(board, op: str) -> bool:
        return board.minion.op.get("op") == op and board.minion.op.get("state") == "running"

    def start(name: str, tag: str, updater: str = "1.0.0+test") -> None:
        put_file(url + "/file", make_file(root / name, tag, "", updater), lambda n: None, threading.Event())
        call("POST", url + "/start", {"confirm": True})

    def crash_at(board, op: str, phase: Optional[str] = None) -> None:
        # Служба падает, пока плата выполняет операцию; затем плата заканчивает её, служба поднимается снова
        wait(lambda: running(board, op) and (not phase or state()["rollout"]["phase"] == phase), 30, f"{op} on {board.dir.name}")
        kill()
        gate.set()
        wait(lambda: board.minion.op.get("state") in ("ok", "failed"), 30, f"{op} finished on {board.dir.name}")
        gate.clear()

    before = [b.tag() for b in boards]
    gate = threading.Event()
    try:
        launch()

        # Доставка: после перезапуска доставленное удаляется, версии прежние
        b2.hooks[("install.sh", "--prepare", "minion")] = lambda: not gate.wait(30)
        start("c1.tar", "2026-11-24-0800-c100001")
        crash_at(b2, "prepare")
        b2.hooks.clear()
        launch()
        s = finished("failed", "rolled_back", "done")
        assert s["rollout"]["phase"] == "failed" and [b.tag() for b in boards] == before, s["rollout"]["events"]
        assert "во время доставки" in s["last_error"]["text"], s["last_error"]
        clean(boards, "discard after a crash in delivery")

        # Установка на платах: после перезапуска общий откат
        b2.hooks[("install.sh", "", "minion")] = lambda: not gate.wait(30)
        start("c2.tar", "2026-11-24-0900-c200002")
        crash_at(b2, "install")
        b2.hooks.clear()
        assert b2.tag() == "2026-11-24-0900-c200002"
        launch()
        s = finished("rolled_back", "failed", "done")
        assert s["rollout"]["phase"] == "rolled_back" and [b.tag() for b in boards] == before, s["rollout"]["events"]
        assert "во время установки" in s["last_error"]["text"], s["last_error"]
        clean(boards, "discard after a crash in install")

        # Часть мастера: после перезапуска обе роли мастера и платы возвращаются
        master_before = b1.tag("master")
        b1.hooks[("install.sh", "", "master")] = lambda: not gate.wait(30)
        start("c3.tar", "2026-11-24-1000-c300003")
        crash_at(b1, "install", "master")
        b1.hooks.clear()
        launch()
        s = finished("rolled_back", "failed", "done")
        assert s["rollout"]["phase"] == "rolled_back" and [b.tag() for b in boards] == before and b1.tag("master") == master_before, s["rollout"]["events"]
        clean(boards, "discard after a crash in the master part")

        # Откат: после перезапуска откат доводится, последняя ошибка — исходная причина отката
        kill()
        launch(attempts=1)
        b2.unhealthy = {"2026-11-24-1100-c400004"}
        b3.hooks[("rollback.sh", f"--to={before[2]}", "minion")] = lambda: not gate.wait(30)
        start("c4.tar", "2026-11-24-1100-c400004")
        crash_at(b3, "restore", "rollback")
        b3.hooks.clear()
        b2.unhealthy = set()
        launch()
        s = finished("rolled_back", "failed", "done")
        assert s["rollout"]["phase"] == "rolled_back" and [b.tag() for b in boards] == before, s["rollout"]["events"]
        error = s["last_error"]
        assert error["board"]["id"] == "b2" and "не поднялись" in error["text"], error
        clean(boards, "discard after a crash in rollback")
        kill()
        launch()
        assert state()["last_error"] == error

        # Между «готово» и рассылкой завершения: после перезапуска завершение и самообновление доводятся
        b2.hooks["systemd-run"] = lambda: gate.wait(30)
        start("c5.tar", "2026-11-24-1200-c500005", "1.0.1+test")
        crash_at(b2, "finish", "done")
        b2.hooks.clear()
        launch()
        s = wait(lambda: (s := state())["rollout"].get("finish_sent") and (s["rollout"].get("upgrade") or {}).get("checked") and s, 30, "finish resumed")
        assert s["rollout"]["phase"] == "done" and [b.tag() for b in boards] == ["2026-11-24-1200-c500005"] * 3, s["rollout"]["events"]
        assert [b.minion.cfg.version for b in boards] == ["1.0.1+test"] * 3 and s["last_error"] is None, s["last_error"]
        assert all(row["finished"] for row in s["rollout"]["boards"] if not row["skipped"]), s["rollout"]["boards"]
        clean(boards, "finish after a crash")
    finally:
        gate.set()
        for proc in procs:
            proc.kill()
            proc.wait()


if len(sys.argv) > 2 and sys.argv[1] == "--master":
    serve_master(json.loads(Path(sys.argv[2]).read_text(encoding="utf-8")))
else:
    main()
