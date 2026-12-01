# C4: профили с сервера и веса — режим машины (выключено по умолчанию, доставлять, доставлять и применять), применение
# слиянием на мастере, ревизия «только веса» (на сервере — «Заменить веса», машине — только файл весов), конфликт с правками
# на машине, допустимые версии (минимум из файла, потолок на сервере), закреплённая ревизия (откат). Сервер и настоящий
# агент в одном процессе; update-master и FastAPI мастера — подставные HTTP-службы из b6-check
import asyncio
import copy
import hashlib
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

import httpx

BACKEND = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("b6check", BACKEND / "tests" / "b6-check.py")
b6 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b6)
b2 = b6.b2

from monitor import agents as agents_module, releases as releases_module, server as server_module  # noqa: E402
from app import delivery as delivery_module, report, session as session_module  # noqa: E402

STEP_S = 20
SCENARIO_S = 300
OLD_TAG = b6.OLD_TAG
CLASSES = [{"id": 0, "name": "Человек"}, {"id": 1, "name": "Предмет"}]


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def rjdm(weights: bytes, classes=CLASSES, stored: bool = True) -> bytes:
    manifest = {"format": "rjdm", "schema_version": 1, "id": "rail-objects", "name": "Объекты пути",
                "weights": {"file": "weights.rknn", "size": len(weights), "sha256": sha(weights), "target_platform": "rk3588", "quantized": True},
                "model": {"task": "detect", "input_width": 640, "input_height": 640, "output_layout": "split_levels", "class_count": len(classes)},
                "superclasses": [], "classes": classes}
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as archive:
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        archive.writestr("weights.rknn", weights, zipfile.ZIP_STORED if stored else zipfile.ZIP_DEFLATED)
    return out.getvalue()


PACKAGE = {"task": "detect", "output_layout": "split_levels", "input_width": 640, "input_height": 640,
           "classes": {"0": {"name": "Человек", "color": "#f5a623"}, "1": {"name": "Предмет", "color": "#9f93f5"}}}


def profile(note: str, model: bytes, layout: bool = False, system: str = OLD_TAG) -> bytes:
    # Файл профиля формата 2, выгруженный машиной: конфигурация нейросети с весами .rjdm и их описанием, версия системы
    ref = sha(model)
    entities = [{"kind": "machine", "key": "settings", "body": {"active_integration": "", "note": note}},
                {"kind": "neural_config", "key": "n1", "body": {"name": "Объекты пути", "model_file": "rail.rjdm", "_assets": {"rail.rjdm": ref},
                                                               "thresholds": {"confidence": .45}}}]
    if layout:
        entities.append({"kind": "layout", "key": "Обзор", "body": {"name": "Обзор", "activeCells": {"0": "camera_1"}}})
    doc = {"format": 2, "profile": {"id": "rsm", "name": "РСМ-2000 базовый"}, "version": {"number": 3, "hash": "h", "label": note, "created": 1},
           "places": {"src-board": {"name": "Главное устройство", "modules": ["neural"]}}, "machine": {"series": "РСМ-2000", "serial": "0001"},
           "entities": entities, "assets": {ref: {"name": "rail.rjdm", "size": len(model), "info": {"input_width": 640, "package": PACKAGE}}}}
    if system:
        doc["requires"] = {"system": system}
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr("profile.json", json.dumps(doc, ensure_ascii=False))
        archive.writestr(f"assets/{ref}", model)
    return out.getvalue()


class Master(b6.Master):
    # Мастер с C4: файл весов к файлам профиля, версия ревизии «только веса», слияние (конфликт задаёт проверка)
    def __init__(self):
        super().__init__()
        self.assets: list[str] = []
        self.derived: list[dict] = []
        self.merges: list[dict] = []
        self.dry_runs = 0
        self.conflicts: list[tuple] = []

    def handle(self, method, path, headers, body):
        if not path.startswith("/api/config/") or not headers.get("authorization", "").startswith("Bearer "):
            return super().handle(method, path, headers, body)
        if (method, path) == ("POST", "/api/config/assets"):
            form = re.search(rb'name="file"; filename="([^"]*)"\r\nContent-Type: [^\r]*\r\n\r\n(.*)\r\n--', body, re.S)
            data = form[2]
            with self.lock:
                self.assets.append(sha(data))
            return 200, {"sha256": sha(data), "name": form[1].decode(), "size": len(data)}
        match = re.fullmatch(r"/api/config/profiles/([a-z0-9_-]+)/(weights|merge)", path)
        if not match or method != "POST":
            return super().handle(method, path, headers, body)
        request = json.loads(body)
        with self.lock:
            profile = self.profiles[match[1]]
            if match[2] == "weights":
                self.derived.append(request)
                self.next_version += 1
                number = len(profile["versions"]) + 1
                profile["versions"].append({"id": self.next_version, "number": number, "hash": "w"})
                return 200, {"profile": {"id": match[1]}, "version": {"id": self.next_version, "number": number, "created": True}}
            if self.conflicts:
                return 409, {"conflicts": [{"kind": kind, "key": key} for kind, key in self.conflicts]}
            if request.get("dry_run"):
                self.dry_runs += 1
                return 200, {"conflicts": [], "soft": True}
            self.merges.append(request)
            profile["version_id"], profile["changes"] = request["version_id"], 0
            return 200, {"ok": True, "soft": True, "version": {"id": request["version_id"]}}


def check_units() -> None:
    # Сводки ревизий: «только веса» — те же сущности и .rjdm того же описания; допустимые версии; описание модели
    with tempfile.TemporaryDirectory(prefix="c4-units-", ignore_cleanup_errors=True) as tmp:
        folder = Path(tmp)
        old, new = rjdm(b"old" * 100), rjdm(b"new" * 100)
        (folder / "r1.varan").write_bytes(profile("r1", old))
        info = releases_module.check_profile(folder / "r1.varan")
        assert info["min_system"] == OLD_TAG and info["summary"]["weights"]["n1"]["model"]["classes"] == {"0": "Человек", "1": "Предмет"}, info
        (folder / "r2.varan").write_bytes(profile("r1", new))
        (folder / "r3.varan").write_bytes(profile("r1", new, layout=True))
        s1, s2, s3 = (releases_module.read_summary(folder / f"r{n}.varan") for n in (1, 2, 3))
        assert releases_module.weights_only(s1, s2) == [{"config": "n1", "file": "rail.rjdm", "sha256": sha(new), "size": len(new)}]
        assert releases_module.weights_only(s1, s3) is None and releases_module.weights_only(s1, s1) is None
        bare = copy.deepcopy(s1)
        bare["weights"]["n1"]["model"] = None
        assert releases_module.weights_only(bare, s2) is None, "a model without a description is not compared"
        (folder / "m.rjdm").write_bytes(new)
        assert releases_module.read_model(folder / "m.rjdm") == s1["weights"]["n1"]["model"]
        for name, data, text in (("x.rjdm", b"junk", "Not a .rjdm"), ("d.rjdm", rjdm(b"w", stored=False), "stored")):
            (folder / name).write_bytes(data)
            try:
                releases_module.read_model(folder / name)
                raise AssertionError(f"{name} accepted")
            except releases_module.CatalogError as error:
                assert text in str(error), (name, error)
        (folder / "c.rjdm").write_bytes(rjdm(b"w", classes=[{"id": 0, "name": "Человек"}, {"id": 1, "name": "Чемодан"}]))
        assert releases_module.incompatible(s1["weights"]["n1"]["model"], releases_module.read_model(folder / "c.rjdm")) == "Incompatible weights: classes"
    row = {"min_system": OLD_TAG, "max_system": "2026-11-25-0000-0000000"}
    assert releases_module.system_allowed(row, OLD_TAG) and not releases_module.system_allowed(row, "2026-12-01-0000-a")
    assert not releases_module.system_allowed(row, "2026-11-01-0000-a") and not releases_module.system_allowed(row, None)
    assert releases_module.system_allowed({"min_system": "", "max_system": ""}, None)
    assert releases_module.clean_applied({"key": "rsm", "revision": 2, "modified": True})["modified"] is True
    assert releases_module.clean_delivery("profile", {"state": "conflict", "key": "rsm", "revision": 1, "conflicts": ["layout/Обзор", 5]})["conflicts"] == ["layout/Обзор"]
    # Агент: файлы весов в предложении; не по контракту — доставка целиком
    files = [{"config": "n1", "file": "rail.rjdm", "sha256": "a" * 64, "size": 5}]
    item = {"key": "rsm", "name": "Б", "revision": 2, "sha256": "b" * 64, "size": 9, "weights": {"base": 1, "files": files}}
    assert delivery_module.parse_offer("profile", item)["weights"] == {"base": 1, "files": files}
    for bad in ({"base": 0, "files": files}, {"base": 1, "files": [{**files[0], "file": "a/b.rjdm"}]}, {"base": 1, "files": [{**files[0], "file": "x.rknn"}]}):
        assert delivery_module.parse_offer("profile", {**item, "weights": bad})["weights"] is None, bad
    assert "layout/Обзор" in delivery_module.conflict_text(delivery_module.conflict_list({"conflicts": [{"kind": "layout", "key": "Обзор"}]}))


async def scenario(root: Path, ports: dict, master: Master) -> None:
    data = Path(os.environ["MONITOR_DATA"])
    monitor = server_module.Monitor(b6.config.load())
    server_task = asyncio.create_task(monitor.run())
    await b2.until(lambda: __import__("socket").socket().connect_ex(("127.0.0.1", ports["portal"])) == 0, what="portal port")
    portal_host = f"monitor.test:{ports['portal']}"
    portal = httpx.AsyncClient(base_url=f"https://127.0.0.1:{ports['portal']}", verify=str(data / "ca.pem"),
                               headers={"origin": f"https://{portal_host}", "host": portal_host}, timeout=60)
    login = await portal.post("/_monitor/api/login", json={"login": "admin", "password": b2.PASSWORD})
    portal.headers["cookie"] = login.headers["set-cookie"].split(";", 1)[0]
    catalog = b6.Recording.instance

    async def upload(body: bytes, path: str = "/_monitor/api/profiles", name: str = "file"):
        return await portal.post(path, content=body, headers={"content-type": "application/octet-stream", "x-file-name": name})

    agent_dir = b2.agent_dir(root, "agent", ports["agents"], (data / "ca.pem").read_bytes())
    (agent_dir / "auth-secret").write_bytes(os.urandom(32))
    settings_file = agent_dir / "remote.json"
    settings_file.write_text(json.dumps({**json.loads(settings_file.read_text(encoding="utf-8")), "install_allowed": True}), encoding="utf-8")
    link, task = b2.start_agent(agent_dir)
    delivery = delivery_module.Delivery(link, root / "downloads")
    link.on_ctl = delivery.on_ctl

    async def on_stream(session, stream):
        await delivery.on_file(session, stream)
    link.on_stream = on_stream
    run = asyncio.create_task(delivery.run())
    fetches = []
    real_fetch = catalog.fetch

    def recording_fetch(conn, message):
        fetches.append(message.get("what"))
        real_fetch(conn, message)
    catalog.fetch = recording_fetch

    request = (await b2.until(lambda: _requests(portal), timeout=STEP_S, what="request"))[0]
    accepted = await portal.post(f"/_monitor/api/requests/{request['id']}/accept",
                                 json={"key_fp": request["key_fp"], "org": "", "note": "", "host_name": "m1"})
    machine_id = accepted.json()["machine"]["id"]

    async def machine():
        return (await portal.get(f"/_monitor/api/machines/{machine_id}")).json()["machine"]

    async def profile_state(state: str, revision: int, text: str = ""):
        found = (await machine())["delivery"]["profile"]
        return found if found and found["state"] == state and found["revision"] == revision and text in found["error"] else None

    async def applied(revision: int):
        found = (await machine())["delivery"]["applied"]
        return found if found and found["revision"] == revision else None

    async def mode(value: str):
        answer = await portal.put(f"/_monitor/api/machines/{machine_id}/profile-mode", json={"mode": value})
        assert answer.status_code == 200 and answer.json()["machine"]["profile_mode"] == value, answer.text

    # Режим по умолчанию — «Выключено»: ревизия профиля машины не предлагается и не доставляется
    old_model = rjdm(b"RKNN-old" * 4000)
    r1 = (await upload(profile("r1", old_model))).json()["item"]
    await b2.until(lambda: next(iter(catalog.fleet.live.values()), None) and next(iter(catalog.fleet.live.values())).offered_profile is None,
                   timeout=STEP_S, what="no profile offer while off")
    current = await machine()
    assert current["profile_mode"] == "off" and current["delivery"]["profile"] is None and "profile" not in fetches, current
    assert (await portal.put(f"/_monitor/api/machines/{machine_id}/profile-mode", json={"mode": "auto"})).status_code == 422

    # «Доставлять»: файл профиля целиком, применение кнопкой — слияние без базы (замена)
    await mode("deliver")
    await b2.until(lambda: profile_state("delivered", 1), timeout=STEP_S, what="r1 delivered")
    assert fetches.count("profile") == 1 and not master.merges
    assert (await portal.post(f"/_monitor/api/machines/{machine_id}/install",
                              json={"what": "profile", "sha256": r1["sha256"], "key": "rsm", "revision": 1})).status_code == 200
    await b2.until(lambda: applied(1), timeout=STEP_S, what="r1 applied")
    r1_version = master.merges[-1]["version_id"]
    assert master.merges[-1]["base_version_id"] is None and master.merges[-1]["unsaved_label"] == "до установки с сервера", master.merges

    # «Заменить веса»: несовместимые и не .rjdm — отказ; совместимые — следующая ревизия с границами исходной
    weights_path = f"/_monitor/api/profiles/{r1['id']}/weights?config=n1"
    other = rjdm(b"x" * 100, classes=[{"id": 0, "name": "Человек"}, {"id": 1, "name": "Чемодан"}])
    refused = await upload(other, weights_path, "rail-2.rjdm")
    assert refused.status_code == 409 and "Incompatible weights: classes" in refused.text, refused.text
    assert (await upload(other, weights_path, "rail-2.rknn")).status_code == 400
    assert (await upload(other, f"/_monitor/api/profiles/{r1['id']}/weights?config=ghost", "rail-2.rjdm")).status_code == 404
    new_model = rjdm(b"RKNN-new" * 4000)
    replaced = await upload(new_model, weights_path, "rail-2.rjdm")
    assert replaced.status_code == 200 and replaced.json()["item"]["revision"] == 2, replaced.text
    listed = (await portal.get("/_monitor/api/releases")).json()["profiles"][0]["revisions"]
    assert listed[0]["weights_only"] and listed[0]["min_system"] == OLD_TAG and listed[0]["note"] == "веса n1: rail-2.rjdm", listed[0]
    assert listed[0]["configs"] == [{"key": "n1", "file": "rail-2.rjdm", "described": True}] and not listed[1]["weights_only"]

    # Машине с базой r1 — только файл весов: мастер получает его и делает версию r2 из версии r1
    delivered = await b2.until(lambda: profile_state("delivered", 2), timeout=STEP_S, what="r2 delivered as weights")
    assert fetches.count("profile") == 1 and fetches.count("weights") == 1, fetches
    assert master.assets == [sha(new_model)] and master.derived[-1]["base_version_id"] == r1_version, (master.assets, master.derived)
    assert master.derived[-1]["weights"] == {"n1": {"file": "rail-2.rjdm", "sha256": sha(new_model)}}
    assert not list((root / "downloads").glob("profile-*")), "weights file was not removed after loading"

    # «Доставлять и применять»: без кнопки, слиянием от базы r1; в журнале — запрос сервера без администратора
    await mode("apply")
    await b2.until(lambda: applied(2), timeout=STEP_S, what="r2 applied by itself")
    assert master.merges[-1]["base_version_id"] == r1_version and master.merges[-1]["version_id"] != r1_version, master.merges
    audit = (await portal.get(f"/_monitor/api/audit?machine={machine_id}")).json()["items"]
    assert any(a["action"] == "profile_apply" and a["details"].get("auto") for a in audit), audit
    assert any(a["action"] == "profile_mode" for a in audit)

    # Правки на машине против новой ревизии — конфликт: сервер ничего не применяет, кнопка — 409. Правку сняли — применяется
    with master.lock:
        master.conflicts = [("layout", "Обзор")]
        master.profiles["rsm"]["changes"] = 1
    merges = len(master.merges)
    r3 = (await upload(profile("r3", new_model, layout=True))).json()["item"]
    conflict = await b2.until(lambda: profile_state("conflict", 3), timeout=STEP_S, what="r3 conflict")
    assert conflict["conflicts"] == ["layout/Обзор"] and "layout/Обзор" in conflict["error"], conflict
    assert fetches.count("profile") == 2, "a revision with other entities is delivered whole"
    assert (await applied(2))["modified"] is True
    refused = await portal.post(f"/_monitor/api/machines/{machine_id}/install", json={"what": "profile", "sha256": r3["sha256"], "key": "rsm", "revision": 3})
    assert refused.status_code == 409 and "conflicts" in refused.text, refused.text
    await asyncio.sleep(1.5)
    assert len(master.merges) == merges, "applied despite a conflict"
    with master.lock:
        master.conflicts = []
    await b2.until(lambda: applied(3), timeout=STEP_S, what="r3 applied after the conflict is resolved")

    # Допустимые версии: ревизия новее системы машины не предлагается; потолок — только не ниже минимума
    await upload(profile("r4", new_model, layout=True, system="2026-12-01-0000-fffffff"))
    await asyncio.sleep(1.5)
    conn = next(iter(catalog.fleet.live.values()))
    assert conn.offered_profile["revision"] == 3, conn.offered_profile
    revisions = {r["revision"]: r for r in (await portal.get("/_monitor/api/releases")).json()["profiles"][0]["revisions"]}
    assert (await portal.put(f"/_monitor/api/profiles/{revisions[3]['id']}/ceiling", json={"max_system": "a b"})).status_code == 400
    assert (await portal.put(f"/_monitor/api/profiles/{revisions[3]['id']}/ceiling", json={"max_system": "2026-11-01-0000-0000000"})).status_code == 400
    assert (await portal.put(f"/_monitor/api/profiles/{revisions[3]['id']}/ceiling", json={"max_system": "2026-11-25-0000-0000000"})).status_code == 200
    # Система машины обновилась: r3 выше потолка, r4 уже допустима
    b2.FakeSources.answers[str(agent_dir)] = {**b2.board_answers(), "update": {"system": {"version": "2026-12-02-0000-eeeeeee"}}}
    await b2.until(lambda: profile_state("applied", 4) or profile_state("delivered", 4), timeout=STEP_S, what="r4 offered after the system update")

    # Откат: закреплённая r1 уже на машине — не скачивается, применяется слиянием от базы r4
    assert (await portal.put(f"/_monitor/api/machines/{machine_id}/profile", json={"key": "rsm", "revision": 99})).status_code == 404
    pinned = await portal.put(f"/_monitor/api/machines/{machine_id}/profile", json={"key": "rsm", "revision": 1})
    assert pinned.json()["machine"]["profile_revision"] == 1, pinned.text
    profiles_fetched = fetches.count("profile")
    await b2.until(lambda: applied(1), timeout=STEP_S, what="r1 applied again")
    assert master.merges[-1]["version_id"] == r1_version and fetches.count("profile") == profiles_fetched, (master.merges, fetches)

    # «Выключено»: предложения нет
    await mode("off")
    await b2.until(lambda: next(iter(catalog.fleet.live.values())).offered_profile is None, timeout=STEP_S, what="offer withdrawn")

    # Веса прямо на машину из карточки: следующая ревизия от базы машины (r1) только для неё — в каталоге её нет; при
    # «Выключено» доставляется один файл весов и применяется без кнопки; применённая больше не предлагается
    direct_model = rjdm(b"RKNN-direct" * 4000)
    weights_before = fetches.count("weights")
    answer = await upload(direct_model, f"/_monitor/api/machines/{machine_id}/direct/weights?config=n1", "rail-3.rjdm")
    assert answer.status_code == 200 and answer.json()["item"]["revision"] == 5, answer.text
    assert len((await portal.get("/_monitor/api/releases")).json()["profiles"][0]["revisions"]) == 4, "direct weights went to the catalog"
    await b2.until(lambda: applied(5), timeout=STEP_S, what="direct weights applied without a button")
    assert fetches.count("weights") == weights_before + 1 and master.derived[-1]["weights"]["n1"]["sha256"] == sha(direct_model), master.derived
    view = (await portal.get(f"/_monitor/api/machines/{machine_id}/direct")).json()
    assert view["profile"] is None and view["base"]["revision"] == 5 and view["configs"][0]["file"] == "rail-3.rjdm", view

    await portal.aclose()
    run.cancel()
    await b2.stop_agent(task)
    await asyncio.gather(run, return_exceptions=True)
    server_task.cancel()
    await asyncio.gather(server_task, return_exceptions=True)


async def _requests(portal):
    return (await portal.get("/_monitor/api/requests")).json()["requests"]


def main() -> None:
    session_module.HEARTBEAT_S = 0.5
    session_module.REPORT_S = 0.3
    agents_module.EXPIRE_CHECK_S = 0.5
    delivery_module.CHECK_S = 0.5
    delivery_module.RETRY_S = 0.7
    delivery_module.REPORT_EVERY_S = 0.2
    delivery_module.SPACE_CHECK_S = 0.2
    report.Sources = b2.FakeSources
    session_module.report.Sources = b2.FakeSources
    server_module.Catalog = b6.Recording
    check_units()
    master = Master()
    master.used = 10 * b6.GIB
    port = b2.free_port()
    httpd = b6.serve_master(master, port)
    report.UPDATER = report.FASTAPI = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory(prefix="c4-check-", ignore_cleanup_errors=True) as folder:
        root = Path(folder)
        ports = {name: b2.free_port() for name in ("agents", "portal", "internal")}
        static = root / "static"
        static.mkdir()
        (static / "index.html").write_text("portal", encoding="utf-8")
        os.environ.update({"MONITOR_DATA": str(root / "data"), "MONITOR_STATIC": str(static), "MONITOR_BIND": "127.0.0.1",
                           "MONITOR_AGENTS_PORT": str(ports["agents"]), "MONITOR_PORTAL_PORT": str(ports["portal"]),
                           "MONITOR_INTERNAL_PORT": str(ports["internal"]), "MONITOR_LOG": "WARNING",
                           "MONITOR_TURN_TEMPLATE": str(BACKEND.parent / "coturn" / "turnserver.conf")})
        done = subprocess.run([sys.executable, "-m", "monitor", "init", "--domain", "monitor.test", "--ip", "127.0.0.1",
                               "--admin", "admin", "--password-stdin"], cwd=BACKEND, env={**os.environ, "PYTHONPATH": str(BACKEND)},
                              input=b2.PASSWORD + "\n", capture_output=True, text=True, timeout=60)
        assert done.returncode == 0, done.stderr
        started = time.monotonic()
        asyncio.run(asyncio.wait_for(scenario(root, ports, master), SCENARIO_S))
    httpd.shutdown()
    print(f"c4-check: OK ({time.monotonic() - started:.0f} s)")


if __name__ == "__main__":
    main()
