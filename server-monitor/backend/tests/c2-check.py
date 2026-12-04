# C2 без сети: автообновление по умолчанию выключено; установка уходит без кнопки только при включённом автообновлении,
# разрешении на машине и доставленном текущем релизе, один раз на соединение и релиз, с записью в журнале; ошибка
# установки повтором не запускается; новое соединение и новый релиз — новая установка. Входной прокси ждёт ответ машины
# столько же, сколько её nginx на тех же путях

import json
import sys
import tempfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

from monitor import front  # noqa: E402
from monitor.config import Settings  # noqa: E402
from monitor.db import Database, now_ms  # noqa: E402
from monitor.fleet import Conn, Fleet  # noqa: E402
from monitor.releases import Catalog  # noqa: E402

ADMIN = {"id": 1, "login": "admin"}
SHA1, SHA2 = "a" * 64, "b" * 64


class FakeMux:
    def __init__(self):
        self.sent: list[dict] = []

    def send_ctl(self, message: dict, key=None) -> None:
        self.sent.append(message)


def conn(fp: str) -> Conn:
    return Conn(fp=fp, ip="10.0.0.1", mux=FakeMux(), close=lambda: None, connected_at=now_ms())


def installs(item: Conn) -> list[dict]:
    return [m for m in item.mux.sent if m.get("t") == "install"]


def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="c2-check-"))
    db = Database(root / "monitor.db")
    db.migrate()
    fleet = Fleet(db, [])
    settings = Settings(data_dir=root, static_dir=root, bind="", agents_port=1, portal_port=2, internal_port=3)
    catalog = Catalog(settings, db, fleet)

    live = conn("SHA256:a")
    fleet.connected(live, "a2V5")
    fleet.identity(live, {"machine": {"series": "РСМ-2000", "serial": "0153", "imei": ""}})
    request = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:a")
    machine_id = fleet.accept(request["id"], ADMIN, "SHA256:a", "", "", "rsm-0153")["id"]
    assert fleet.machine(machine_id)["auto_update"] is False, "auto update is off by default"

    def release(tag: str, sha: str) -> None:
        with db.tx() as tx:
            tx.execute("INSERT INTO releases(tag, base, sha256, size, uploaded_at, uploaded_by) VALUES(?, '', ?, 10, ?, 'admin')", (tag, sha, now_ms()))

    def snapshot(allowed: bool) -> None:
        fleet.snapshot(live, {"install_allowed": allowed})

    def delivered(sha: str, tag: str, state: str = "delivered") -> None:
        catalog.delivery(live, {"release": {"state": state, "sha256": sha, "tag": tag, "bytes": 10, "size": 10, "error": ""}})

    release("2026-12-01-1000-aaa", SHA1)
    snapshot(True)
    delivered(SHA1, "2026-12-01-1000-aaa")
    catalog.offer(live)
    assert not installs(live), "auto update is off"

    # Включено, но машина запрещает установку: только доставка
    fleet.set_auto_update(machine_id, ADMIN, True)
    snapshot(False)
    catalog.offer(live)
    assert not installs(live), "the machine forbids installation from the server"
    # Разрешено: установка уходит сразу, один раз на соединение и релиз
    snapshot(True)
    catalog.offer(live)
    sent = installs(live)
    assert sent == [{"t": "install", "what": "release", "tag": "2026-12-01-1000-aaa", "sha256": SHA1}], sent
    catalog.offer(live)
    delivered(SHA1, "2026-12-01-1000-aaa")
    assert len(installs(live)) == 1, "one request per connection and release"
    audit = db.one("SELECT actor, details_json FROM audit WHERE action='release_install' ORDER BY id DESC LIMIT 1")
    assert audit and json.loads(audit["details_json"]).get("auto") is True, dict(audit) if audit else None
    # Ошибка установки повтором не запускается даже в новом соединении
    delivered(SHA1, "2026-12-01-1000-aaa", "error")
    fleet.disconnected(live)
    live = conn("SHA256:a")
    fleet.connected(live, "a2V5")
    catalog.offer(live)
    assert not installs(live), "a failed install is not retried"
    # Доставка того же релиза снова — в новом соединении установка запрашивается снова
    delivered(SHA1, "2026-12-01-1000-aaa")
    assert len(installs(live)) == 1
    # Доставлен не текущий релиз: ждём доставки текущего
    release("2026-12-02-1000-bbb", SHA2)
    catalog.offer(live)
    assert len(installs(live)) == 1
    delivered(SHA2, "2026-12-02-1000-bbb", "downloading")
    assert len(installs(live)) == 1
    delivered(SHA2, "2026-12-02-1000-bbb")
    assert installs(live)[-1]["sha256"] == SHA2 and len(installs(live)) == 2
    # Выключено: больше ничего не ставится
    fleet.set_auto_update(machine_id, ADMIN, False)
    release("2026-12-03-1000-ccc", "c" * 64)
    catalog.offer(live)
    delivered("c" * 64, "2026-12-03-1000-ccc")
    assert len(installs(live)) == 2
    actions = [row["action"] for row in db.query("SELECT action FROM audit WHERE machine_id=? ORDER BY id", (machine_id,))]
    assert "auto_update_on" in actions and "auto_update_off" in actions, actions

    # Весь парк одной операцией (04.12.2026): одна запись в журнале, повтор ничего не меняет
    assert fleet.set_fleet_auto_update(ADMIN, True) == 1 and fleet.machine(machine_id)["auto_update"] is True
    assert fleet.set_fleet_auto_update(ADMIN, True) == 0
    assert db.one("SELECT COUNT(*) AS n FROM audit WHERE action='auto_update_all_on'")["n"] == 1
    assert fleet.set_fleet_auto_update(ADMIN, False) == 1 and fleet.machine(machine_id)["auto_update"] is False
    # Новые карточки — по настройке парка «Новым карточкам — включать сразу»
    assert fleet.auto_update_new() is False
    fleet.set_auto_update_new(ADMIN, True)
    fleet.set_auto_update_new(ADMIN, True)
    assert fleet.auto_update_new() is True
    assert db.one("SELECT COUNT(*) AS n FROM audit WHERE action='auto_update_new_on'")["n"] == 1
    other = conn("SHA256:b")
    fleet.connected(other, "a2V5")
    fleet.identity(other, {"machine": {"series": "РСМ-2000", "serial": "0154", "imei": ""}})
    request = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:b")
    new_id = fleet.accept(request["id"], ADMIN, "SHA256:b", "", "", "rsm-0154")["id"]
    assert fleet.machine(new_id)["auto_update"] is True, "new cards follow the fleet setting"

    # Сроки ответа машины на удалённом входе — как у nginx машины
    owner = next(value for value in vars(front).values() if isinstance(value, type) and hasattr(value, "machine_wait"))
    wait = owner.machine_wait
    assert wait(b"/api/update/file") == 900 and wait(b"/api/config/import?x=1") == 600 and wait(b"/api/neural/models") == 600
    assert wait(b"/d/board/storage/api/recordings/merge") == 3600 and wait(b"/api/journal/export") == 3600
    assert wait(b"/api/devices") == front.RESPONSE_IDLE_S and wait(b"/api/updates") == front.RESPONSE_IDLE_S
    print("c2-check: OK")


if __name__ == "__main__":
    main()
