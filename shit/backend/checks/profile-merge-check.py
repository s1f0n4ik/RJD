# Слияние профиля и ревизия «только веса» (C4): cd shit/backend && python checks/profile-merge-check.py
import copy
import hashlib
import json
import os
import sys
import tempfile
import zipfile
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

os.environ["DEBUG"] = "false"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
os.environ.setdefault("AUTH_SECRET_FILE", str(Path(tempfile.gettempdir()) / "rjd-check-auth-secret"))

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.routers import machine_config  # noqa: E402
from app.services import system_update  # noqa: E402
from app.services.config_bundle import load_profile  # noqa: E402
from app.services.config_merge import merge, only_weights  # noqa: E402
from app.services.config_store import ConfigStore  # noqa: E402

MANIFEST = {
    "format": "rjdm", "schema_version": 1, "id": "rail-objects", "name": "Объекты пути", "version": "2026.12.1",
    "weights": {"file": "weights.rknn", "target_platform": "rk3588", "quantized": True},
    "model": {"task": "detect", "input_width": 640, "input_height": 640, "output_layout": "split_levels", "class_count": 2},
    "superclasses": [], "classes": [{"id": 0, "name": "Человек"}, {"id": 1, "name": "Предмет"}],
}


def rjdm(path: Path, weights: bytes) -> Path:
    manifest = copy.deepcopy(MANIFEST)
    manifest["weights"].update(size=len(weights), sha256=hashlib.sha256(weights).hexdigest())
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as z:
        z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        z.writestr("weights.rknn", weights)
    return path


def admin_headers() -> dict:
    from app.services.auth import create_access_token
    return {"Authorization": "Bearer " + create_access_token({"sub": "admin", "role": "admin"})}


class Sync:
    pushes = 0
    client = None

    async def push_checked(self):
        self.pushes += 1
        return None


class Lifecycle:
    def __init__(self, store):
        self.store = store
        self.switches = []

    def status(self):
        return None

    async def switch(self, profile_id, integration_id=None, edit=None, expected_transition_id=None):
        self.switches.append(profile_id)
        with self.store.transaction():
            if edit:
                edit()
            self.store.set_active(profile_id)
        return {"phase": "complete"}


def neural(weights: str, sha: str, confidence: float = .45) -> dict:
    return {"name": "Объекты пути", "model_file": weights, "_assets": {weights: sha}, "classes": {"0": {"name": "Человек"}},
            "thresholds": {"confidence": confidence, "nms": .5}, "zones": []}


# ── Слияние сущностями, веса отдельно ──
W0, W1, W2 = "0" * 64, "1" * 64, "2" * 64
base = {("neural_config", "path"): neural("a.rjdm", W0), ("layout", "Обзор"): {"cells": 1}, ("camera", "c1"): {"port": 554},
        ("layout", "Старый"): {"cells": 4}}
local = {**base, ("neural_config", "path"): neural("a.rjdm", W1, .3), ("layout", "Обзор"): {"cells": 2}, ("layout", "Свой"): {"cells": 9}}
theirs = {**base, ("neural_config", "path"): neural("b.rjdm", W2), ("camera", "c1"): {"port": 8554}}
theirs.pop(("layout", "Старый"))
result, conflicts = merge(base, local, theirs)
assert conflicts == [], conflicts
# Пороги — свои, веса — сервера (и ручная замена на машине уступает серверу); камера — сервера; своя раскладка остаётся
assert result[("neural_config", "path")] == neural("b.rjdm", W2, .3), result[("neural_config", "path")]
assert result[("layout", "Обзор")] == {"cells": 2} and result[("camera", "c1")] == {"port": 8554} and result[("layout", "Свой")] == {"cells": 9}
assert ("layout", "Старый") not in result
# Сервер не менял веса, на машине их заменили вручную — всё равно веса сервера
assert merge(base, local, base)[0][("neural_config", "path")]["_assets"] == {"a.rjdm": W0}
# Изменено по-разному с обеих сторон — конфликт; удаление против правки — тоже
_, conflicts = merge(base, local, {**theirs, ("layout", "Обзор"): {"cells": 3}})
assert conflicts == [("layout", "Обзор")], conflicts
_, conflicts = merge(base, {**local, ("layout", "Старый"): {"cells": 5}}, theirs)
assert conflicts == [("layout", "Старый")], conflicts
assert only_weights(base, {**base, ("neural_config", "path"): neural("b.rjdm", W2)})
assert not only_weights(base, {**base, ("neural_config", "path"): neural("b.rjdm", W2, .5)}) and not only_weights(base, theirs)

with tempfile.TemporaryDirectory(prefix="profile-merge-check-") as folder, ExitStack() as cleanup:
    root = Path(folder)
    devices = [{"id": "board-a", "name": "Стенд", "ip": "192.168.20.3", "modules": ["neural"]}]
    store = ConfigStore(str(root / "config.db"), str(root / "assets"), lambda: devices)
    cleanup.callback(store.close)
    old = store.put_asset_file(rjdm(root / "old.rjdm", b"RKNN-old" * 64), "rail.rjdm")
    entities = {("place", "board-a"): {"off": []}, ("neural_config", "path"): neural("rail.rjdm", old),
                ("camera", "c1"): {"place": "board-a", "camera": {"port": 554}}, ("layout", "Обзор"): {"name": "Обзор", "activeCells": {}}}
    v1 = store.create_version("prof", "Профиль", entities, label="файл prof-r1.varan")
    store.set_active("prof")
    sync, lifecycle = Sync(), Lifecycle(store)
    app = FastAPI()
    app.include_router(machine_config.router, prefix="/api")

    async def version():
        return "2026-12-01-0900-abc1234"

    with patch.object(machine_config, "get_store", lambda: store), patch.object(machine_config, "sync", sync), \
         patch.object(machine_config, "lifecycle", lifecycle), patch.object(system_update, "system_version", version), \
         TestClient(app, headers=admin_headers()) as client:
        # Файл весов: .rjdm проверяется и описывается, прочее — отказ
        assert client.post("/api/config/assets", files={"file": ("x.txt", b"x")}).status_code == 400
        assert client.post("/api/config/assets", files={"file": ("bad.rjdm", b"junk")}).status_code == 400
        new_bytes = rjdm(root / "new.rjdm", b"RKNN-new" * 64).read_bytes()
        uploaded = client.post("/api/config/assets", files={"file": ("rail-2.rjdm", new_bytes)}).json()
        assert uploaded["sha256"] == hashlib.sha256(new_bytes).hexdigest() and uploaded["name"] == "rail-2.rjdm", uploaded
        assert store.assets([uploaded["sha256"]])[uploaded["sha256"]]["info"]["package"]["classes"]["1"]["name"] == "Предмет"

        # Версия ревизии «только веса» от версии базы: не выбрана; неизвестный файл или конфигурация — 422
        weights = {"path": {"file": "rail-2.rjdm", "sha256": uploaded["sha256"]}}
        assert client.post("/api/config/profiles/prof/weights", json={"base_version_id": v1["id"], "weights": {"path": {"file": "x.rjdm", "sha256": W2}}}).status_code == 422
        assert client.post("/api/config/profiles/prof/weights", json={"base_version_id": v1["id"], "weights": {"ghost": weights["path"]}}).status_code == 422
        assert client.post("/api/config/profiles/prof/weights", json={"base_version_id": 999, "weights": weights}).status_code == 404
        derived = client.post("/api/config/profiles/prof/weights", json={"base_version_id": v1["id"], "weights": weights, "label": "веса r2 с сервера"}).json()["version"]
        assert store.profile("prof")["version_id"] == v1["id"] and derived["number"] == 2
        assert store.version_entities(derived["id"])[("neural_config", "path")]["_assets"] == {"rail-2.rjdm": uploaded["sha256"]}

        # Несохранённая правка порога на машине: применение весов без смены профиля, правка остаётся
        store.put("prof", "neural_config", "path", neural("rail.rjdm", old, .3))
        request = {"version_id": derived["id"], "base_version_id": v1["id"], "label": "r2 с сервера", "unsaved_label": "до установки с сервера"}
        assert client.post("/api/config/profiles/prof/merge", json={**request, "dry_run": True}).json() == {"conflicts": [], "soft": True}
        merged = client.post("/api/config/profiles/prof/merge", json=request).json()
        assert merged["ok"] is True and merged["soft"] is True and lifecycle.switches == [] and sync.pushes == 1, merged
        listed = store.profiles()[0]["versions"]
        assert [v["label"] for v in listed] == ["файл prof-r1.varan", "веса r2 с сервера", "до установки с сервера", "r2 с сервера"], listed
        assert store.changes("prof") == {} and store.profile("prof")["version_id"] == merged["version"]["id"]
        assert store.working("prof")[("neural_config", "path")] == neural("rail-2.rjdm", uploaded["sha256"], .3)

        # Следующая ревизия меняет камеру и раскладку, на машине раскладку уже поменяли — конфликт, ничего не меняется
        store.put("prof", "layout", "Обзор", {"name": "Обзор", "activeCells": {"0": "c1"}})
        r3 = {**store.version_entities(derived["id"]), ("camera", "c1"): {"place": "board-a", "camera": {"port": 8554}},
              ("layout", "Обзор"): {"name": "Обзор", "activeCells": {"1": "c1"}}}
        v3 = store.create_version("prof", "Профиль", r3, label="файл prof-r3.varan", select=False)
        before = (store.profile("prof")["version_id"], store.changes("prof"))
        response = client.post("/api/config/profiles/prof/merge", json={"version_id": v3["id"], "base_version_id": derived["id"]})
        assert response.status_code == 409 and response.json() == {"conflicts": [{"kind": "layout", "key": "Обзор"}]}, response.text
        assert (store.profile("prof")["version_id"], store.changes("prof")) == before
        # Правку раскладки сняли на машине — слияние проходит штатной сменой профиля: поменялась камера
        store.reset("prof", "layout", "Обзор")
        merged = client.post("/api/config/profiles/prof/merge", json={"version_id": v3["id"], "base_version_id": derived["id"], "label": "r3 с сервера"}).json()
        assert merged["ok"] is True and merged["soft"] is False and lifecycle.switches == ["prof"] and sync.pushes == 1, merged
        working = store.working("prof")
        assert working[("camera", "c1")]["camera"]["port"] == 8554 and working[("neural_config", "path")]["thresholds"]["confidence"] == .3

        # Без базы — замена ревизией, как прежде; профиль не загружен — ни смены, ни отправки платам
        store.create_version("other", "Другой", entities, label="свой")
        target = store.create_version("other", "Другой", r3, label="файл other-r1.varan", select=False)
        store.put("other", "layout", "Обзор", {"name": "Обзор", "activeCells": {"2": "c1"}})
        replaced = client.post("/api/config/profiles/other/merge", json={"version_id": target["id"], "unsaved_label": "до установки с сервера"}).json()
        assert replaced["version"]["id"] == target["id"] and store.working("other") == r3 and lifecycle.switches == ["prof"] and sync.pushes == 1
        assert [v["label"] for v in store.profiles()[1]["versions"]][-1] == "до установки с сервера"
        assert client.post("/api/config/profiles/other/merge", json={"version_id": v3["id"]}).status_code == 404

        # Выгрузка несёт версию системы машины
        response = client.get("/api/config/profiles/prof/export")
        exported = root / "export.varan"
        exported.write_bytes(response.content)
        with zipfile.ZipFile(exported) as z:
            doc = json.loads(z.read("profile.json"))
        assert doc["requires"] == {"system": "2026-12-01-0900-abc1234"}, doc.get("requires")

    # Веса, заменённые на сервере, приходят без описания: мастер читает .rjdm сам
    fresh = ConfigStore(str(root / "fresh.db"), str(root / "fresh-assets"), lambda: devices)
    cleanup.callback(fresh.close)
    for meta in doc["assets"].values():
        meta["info"] = None
    with zipfile.ZipFile(root / "bare.varan", "w") as z:
        z.writestr("profile.json", json.dumps(doc, ensure_ascii=False))
        for sha in doc["assets"]:
            z.write(store.asset_path(sha), f"assets/{sha}")
    load_profile(fresh, root / "bare.varan")
    assert all((meta["info"] or {}).get("package", {}).get("id") == "rail-objects" for meta in fresh.assets().values())
print("profile-merge-check: OK")
