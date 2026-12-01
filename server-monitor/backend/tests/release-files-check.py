# Несколько файлов одного выпуска без сети: миграция 12 сохраняет прежние релизы и разрешает второй файл тега с другой
# базой; машине достаётся файл по её версии (дельта ровно от неё, иначе от более старой базы, иначе полный, иначе
# ничего — «нет файла»), доставленный файл остаётся за машиной; установка и автообновление — только её файла; список
# портала — выпуск с файлами; удаление файла переводит машину на другой подходящий. Цепочка выпусков: новый выпуск —
# только новее всех и после загруженного предыдущего (prev из манифеста)

import sys
import tempfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

import monitor.db as dbm  # noqa: E402
from monitor.config import Settings  # noqa: E402
from monitor.db import Database, now_ms  # noqa: E402
from monitor.fleet import Conn, Fleet, FleetError  # noqa: E402
from monitor.release_files import choose, current_files, version_key  # noqa: E402
from monitor.releases import Catalog, CatalogError, check_chain  # noqa: E402

ADMIN = {"id": 1, "login": "admin"}
OLD, BASE, MID, PREV, TAG = ("2026-11-01-0900-0000001", "2026-11-07-1616-59abe39", "2026-11-20-1200-1111111",
                             "2026-11-30-1055-473ed8f", "2026-12-01-1422-b4465df")
FULL, FROM_BASE, FROM_PREV = "f" * 64, "b" * 64, "c" * 64


class FakeMux:
    def __init__(self):
        self.sent: list[dict] = []

    def send_ctl(self, message: dict, key=None) -> None:
        self.sent.append(message)


def file(base: str, sha: str, size: int) -> dict:
    return {"id": 0, "tag": TAG, "base": base, "sha256": sha, "size": size}


def main() -> None:
    # Выбор файла: чистая функция
    files = [file("", FULL, 580), file(BASE, FROM_BASE, 550), file(PREV, FROM_PREV, 15)]
    pick = lambda version, delivered=None: (choose(files, version, delivered) or {}).get("sha256")  # noqa: E731
    assert pick(PREV) == FROM_PREV, "delta from the machine version is the smallest"
    assert pick(MID) == FROM_BASE, "between base and previous: delta from the permanent base"
    assert pick(OLD) == FULL and pick(None) == FULL and pick("") == FULL, "older than every base or unknown: the full file"
    assert pick(TAG) == FROM_PREV and pick("2026-12-05-0000-9999999") == FROM_PREV, "installed or newer: any file, the smallest"
    assert pick(PREV, {"state": "delivered", "sha256": FROM_BASE}) == FROM_BASE, "the delivered file stays with the machine"
    assert pick(PREV, {"state": "downloading", "sha256": FROM_BASE}) == FROM_PREV, "a download in progress may switch to a smaller file"
    assert choose([file(PREV, FROM_PREV, 15)], OLD, None) is None and choose([], PREV, None) is None, "no suitable file"

    root = Path(tempfile.mkdtemp(prefix="release-files-check-"))
    # Миграция 12 на базе схемы 11 с релизом: запись сохраняется, у тега появляется второй файл, повтор тега и базы — нет
    db = Database(root / "monitor.db")
    full_list = dbm.MIGRATIONS
    dbm.MIGRATIONS = full_list[:11]
    try:
        db.migrate()
        with db.tx() as tx:
            tx.execute("INSERT INTO releases(tag, base, sha256, size, uploaded_at, uploaded_by) VALUES(?, ?, ?, 580, ?, 'admin')",
                       (TAG, BASE, FROM_BASE, now_ms()))
    finally:
        dbm.MIGRATIONS = full_list
    db.migrate()
    assert [dict(r) | {"uploaded_at": 0} for r in db.query("SELECT id, tag, base, sha256 FROM releases")] == \
        [{"id": 1, "tag": TAG, "base": BASE, "sha256": FROM_BASE, "uploaded_at": 0}]

    fleet = Fleet(db, [])
    settings = Settings(data_dir=root, static_dir=root, bind="", agents_port=1, portal_port=2, internal_port=3)
    catalog = Catalog(settings, db, fleet)
    catalog._insert_release({"tag": TAG, "base": PREV}, FROM_PREV, 15, ADMIN)
    try:
        catalog._insert_release({"tag": TAG, "base": PREV}, "a" * 64, 16, ADMIN)
        raise AssertionError("the same tag and base twice")
    except CatalogError as error:
        assert error.status == 409 and "delta from" in str(error), error

    live = Conn(fp="SHA256:a", ip="10.0.0.1", mux=FakeMux(), close=lambda: None, connected_at=now_ms())
    fleet.connected(live, "a2V5")
    fleet.identity(live, {"machine": {"series": "РСМ-2000", "serial": "0102", "imei": ""}})
    request = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:a")
    machine_id = fleet.accept(request["id"], ADMIN, "SHA256:a", "", "", "rsm-0102")["id"]

    def on(version: str) -> None:
        fleet.snapshot(live, {"install_allowed": True, "version": version})
        catalog.offer(live)

    def offered() -> object:
        return [m for m in live.mux.sent if m.get("t") == "release"][-1]["item"]

    def delivered(sha: str, state: str = "delivered") -> None:
        catalog.delivery(live, {"release": {"state": state, "sha256": sha, "tag": TAG, "bytes": 1, "size": 1, "error": ""}})

    on(PREV)
    assert offered() == {"tag": TAG, "sha256": FROM_PREV, "size": 15}, offered()
    view = fleet.machine(machine_id)["release"]
    assert view == {"tag": TAG, "version": "", "base": PREV, "sha256": FROM_PREV, "size": 15, "missing": False}, view
    on(MID)
    assert offered()["sha256"] == FROM_BASE
    # Старше базы и полного файла нет: ничего не доставляется, портал видит «нет файла»
    on(OLD)
    assert offered() is None and fleet.machine(machine_id)["release"] == {"tag": TAG, "missing": True}
    full_id = catalog._insert_release({"tag": TAG, "base": ""}, FULL, 580, ADMIN)["id"]
    catalog.offer(live)
    assert offered()["sha256"] == FULL

    # Установка — только файла, выбранного для этой машины
    on(PREV)
    delivered(FROM_PREV)
    try:
        catalog.install(machine_id, ADMIN, "release", {"sha256": FULL})
        raise AssertionError("install of another file of the release")
    except FleetError as error:
        assert error.status == 409 and "confirm again" in str(error), error
    catalog.install(machine_id, ADMIN, "release", {"sha256": FROM_PREV})
    assert live.mux.sent[-1] == {"t": "install", "what": "release", "tag": TAG, "sha256": FROM_PREV}, live.mux.sent[-1]
    # Доставленный файл остаётся за машиной и после смены версии в снимке
    on(MID)
    assert offered()["sha256"] == FROM_PREV
    delivered(FROM_PREV, "error")
    catalog.offer(live)
    assert offered()["sha256"] == FROM_BASE

    # Автообновление ставит файл машины
    fleet.set_auto_update(machine_id, ADMIN, True)
    delivered(FROM_BASE)
    assert live.mux.sent[-1] == {"t": "install", "what": "release", "tag": TAG, "sha256": FROM_BASE}, live.mux.sent[-1]
    fleet.set_auto_update(machine_id, ADMIN, False)

    # Список портала: выпуск с файлами в порядке загрузки; второй файл прежнего выпуска текущий не меняет
    with db.tx() as tx:
        tx.execute("INSERT INTO releases(tag, base, sha256, size, uploaded_at, uploaded_by) VALUES(?, '', ?, 500, ?, 'admin')", (PREV, "e" * 64, now_ms()))
    listed = catalog.listing()["releases"]
    assert [(r["tag"], r["current"], [f["base"] for f in r["files"]]) for r in listed] == \
        [(PREV, True, [""]), (TAG, False, [BASE, PREV, ""])], listed
    catalog._insert_release({"tag": TAG, "base": OLD}, "d" * 64, 570, ADMIN)
    assert catalog.listing()["releases"][0]["tag"] == PREV, "another file of an older release does not make it current"
    with db.tx() as tx:
        tx.execute("DELETE FROM releases WHERE tag=?", (PREV,))
    listed = catalog.listing()["releases"]
    assert len(listed) == 1 and listed[0]["current"] and listed[0]["delivered"] == 1 and len(listed[0]["files"]) == 4, listed

    # Удаление файла: машина получает другой подходящий
    on(OLD)
    delivered(FULL, "downloading")
    catalog.delete("release", full_id, ADMIN)
    assert offered()["sha256"] == "d" * 64, offered()

    # Цепочка выпусков: новый — только новее всех на сервере и после загруженного предыдущего; пустой сервер, сборки без
    # prev и ещё один файл загруженного выпуска не проверяются
    check_chain("2026-12-09-0000-0000009", "2026-12-08-0000-0000008", [])
    check_chain(TAG, "2026-11-29-0000-0000009", [TAG])
    check_chain("2026-12-09-0000-0000009", "", [TAG])
    second, skipped, nxt = "2026-12-02-0900-2020202", "2026-12-03-0900-3333333", "2026-12-05-0900-5555555"
    for tag, prev, text in ((nxt, skipped, f"Release {skipped} is missing: upload it before {nxt}"),
                            ("2026-11-25-0900-2222222", OLD, f"Release 2026-11-25-0900-2222222 is older than {TAG} on the server")):
        try:
            catalog._insert_release({"tag": tag, "base": "", "prev": prev}, "9" * 64, 10, ADMIN)
            raise AssertionError(f"{tag} after {prev} accepted")
        except CatalogError as error:
            assert error.status == 409 and str(error) == text, error
    catalog._insert_release({"tag": second, "base": TAG, "prev": TAG}, "8" * 64, 10, ADMIN)
    catalog._insert_release({"tag": nxt, "base": second, "prev": second}, "7" * 64, 10, ADMIN)
    assert [(r["tag"], r["prev"]) for r in catalog.listing()["releases"]][:2] == [(nxt, second), (second, TAG)]

    # Номер выпуска (VERSION): растёт; отладочные сборки ниже чистой с тем же номером
    assert version_key("1.0.0-dirty", OLD) < version_key("1.0.0", OLD) < version_key("1.0.1-dirty", OLD) < version_key("1.0.1", OLD)
    assert version_key("1.0.9", OLD) < version_key("1.0.10", OLD) and version_key("", OLD) == ()
    numbered, bad = "2026-12-06-0900-6666666", "2026-12-07-0900-7777777"
    catalog._insert_release({"tag": numbered, "base": nxt, "prev": nxt, "version": "1.0.1"}, "6" * 64, 10, ADMIN)
    try:
        catalog._insert_release({"tag": bad, "base": numbered, "prev": numbered, "version": "1.0.1"}, "5" * 64, 10, ADMIN)
        raise AssertionError("the same version accepted")
    except CatalogError as error:
        assert error.status == 409 and str(error) == "Version 1.0.1 is not above 1.0.1 on the server", error
    catalog._insert_release({"tag": bad, "base": numbered, "prev": numbered, "version": "1.0.2"}, "5" * 64, 10, ADMIN)

    # Машина на 1.0.2 (предыдущая 1.0.1): номера в карточке
    fleet.snapshot(live, {"install_allowed": True, "version": bad, "prev_version": numbered})
    assert fleet.machine(machine_id)["version"] == {"number": "1.0.2", "prev": numbered, "prev_number": "1.0.1", "recalled": None}

    # Откат по кнопке: только с той версии, которую видел администратор
    try:
        catalog.revert(machine_id, ADMIN, numbered)
        raise AssertionError("revert from a stale version")
    except FleetError as error:
        assert error.status == 409 and "confirm again" in str(error), error
    catalog.revert(machine_id, ADMIN, bad)
    assert live.mux.sent[-1] == {"t": "install", "what": "revert", "from": bad}, live.mux.sent[-1]

    # Отзыв 1.0.2: текущим становится 1.0.1, машина на 1.0.2 откатывается сама — раз на соединение; карточка видит отзыв
    reverts = lambda: [m for m in live.mux.sent if m.get("what") == "revert"]  # noqa: E731
    sent = len(reverts())
    catalog.recall(bad, ADMIN, "падает обнаружение")
    assert current_files(db)[0]["tag"] == numbered and len(reverts()) == sent + 1, reverts()
    catalog.offer(live)
    assert len(reverts()) == sent + 1, "one automatic revert per connection and version"
    assert fleet.machine(machine_id)["version"]["recalled"] == "падает обнаружение"
    listed = {r["tag"]: r for r in catalog.listing()["releases"]}
    assert listed[bad]["recalled"]["reason"] == "падает обнаружение" and listed[numbered]["current"] and listed[bad]["version"] == "1.0.2"
    # Предыдущая тоже отозвана: откат не запрашивается (он поменял бы их местами по кругу)
    live.auto_revert = None
    catalog.recall(numbered, ADMIN, "")
    assert len(reverts()) == sent + 1, reverts()
    # Без разрешения на машине — не откатывается
    fleet.snapshot(live, {"install_allowed": False, "version": bad, "prev_version": numbered})
    live.auto_revert = None
    catalog.unrecall(numbered, ADMIN)
    catalog.offer(live)
    assert len(reverts()) == sent + 1
    catalog.unrecall(bad, ADMIN)
    assert current_files(db)[0]["tag"] == bad
    actions = [r["action"] for r in db.query("SELECT action FROM audit WHERE action LIKE 'release_%' ORDER BY id")]
    assert {"release_recall", "release_unrecall", "release_revert"} <= set(actions), actions

    # Профиль прямо на машину: в каталоге не виден, предлагается в любом режиме профилей (здесь «Выключено»), применяется
    # без кнопки после доставки; применённый больше не предлагается; снятый — тоже
    fleet.snapshot(live, {"install_allowed": True, "version": bad, "prev_version": numbered})
    summary = {"entities": [], "weights": {}}
    item = catalog._insert_profile({"key": "rsm", "name": "РСМ-2000", "series": "", "file_version": 2, "summary": summary, "machine_id": machine_id},
                                   "4" * 64, 100, ADMIN)
    assert not catalog.listing()["profiles"], "a direct profile is shown in the catalog"
    offer = catalog.profile_for(machine_id)
    assert offer and offer["direct"] and offer["revision"] == item["revision"], offer
    catalog.offer(live)
    catalog.delivery(live, {"profile": {"state": "delivered", "sha256": "4" * 64, "key": "rsm", "revision": item["revision"], "version": 5,
                                        "bytes": 100, "size": 100, "error": ""}})
    assert live.mux.sent[-1] == {"t": "install", "what": "profile", "key": "rsm", "revision": item["revision"], "sha256": "4" * 64}, live.mux.sent[-1]
    catalog.delivery(live, {"applied": {"key": "rsm", "revision": item["revision"], "version": 5}})
    assert catalog.profile_for(machine_id) is None and catalog.direct_view(machine_id)["base"]["revision"] == item["revision"]
    second_item = catalog._insert_profile({"key": "rsm", "name": "РСМ-2000", "series": "", "file_version": 2, "summary": summary,
                                           "machine_id": machine_id}, "3" * 64, 100, ADMIN)
    assert catalog.direct_view(machine_id)["profile"]["revision"] == second_item["revision"]
    catalog.direct_cancel(machine_id, "profile", ADMIN)
    assert catalog.profile_for(machine_id) is None and catalog.direct_view(machine_id)["profile"] is None
    # Обновление прямо на машину: раньше каталога, ставится без автообновления; стоит что-то новее — снимается само
    with db.tx() as tx:
        tx.execute("INSERT INTO direct_releases(machine_id, tag, sha256, size, uploaded_at, uploaded_by) VALUES(?, ?, ?, 10, 0, 'admin')",
                   (machine_id, "2026-12-08-0900-8888888", "2" * 64))
    live.auto_sent = None
    catalog.offer(live)
    assert offered()["sha256"] == "2" * 64 and fleet.machine(machine_id)["release"]["direct"]
    catalog.delivery(live, {"release": {"state": "delivered", "sha256": "2" * 64, "tag": "2026-12-08-0900-8888888", "bytes": 10, "size": 10, "error": ""}})
    assert live.mux.sent[-1] == {"t": "install", "what": "release", "tag": "2026-12-08-0900-8888888", "sha256": "2" * 64}, live.mux.sent[-1]
    fleet.snapshot(live, {"install_allowed": True, "version": "2026-12-09-0900-9999999", "prev_version": bad})
    catalog.offer(live)
    assert not db.one("SELECT 1 FROM direct_releases WHERE machine_id=?", (machine_id,)), "installed direct release is not cleared"
    print("release-files-check: OK")


if __name__ == "__main__":
    main()
