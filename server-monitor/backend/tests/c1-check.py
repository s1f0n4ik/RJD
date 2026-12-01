# C1, карточка машины на сервере (ADR 0009), без сети: миграция существующих карточек, заведение карточки без отправки,
# правка администратора с номером правки и конфликтом формы, отправка один раз на соединение и подтверждение машиной,
# запрос на смену карточки с машины, принятие и отказ, повтор отвеченного запроса не воскрешает его, агент прежней версии
# не стирает запрос, новый ключ у карточки получает карточку сервера

import json
import sys
import tempfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

from monitor import db as db_module  # noqa: E402
from monitor.db import Database, now_ms  # noqa: E402
from monitor.fleet import Conn, Fleet, FleetError  # noqa: E402

ADMIN = {"id": 1, "login": "admin"}


class FakeMux:
    def __init__(self):
        self.sent: list[dict] = []

    def send_ctl(self, message: dict, key=None) -> None:
        self.sent.append(message)


def conn(fp: str) -> Conn:
    return Conn(fp=fp, ip="10.0.0.1", mux=FakeMux(), close=lambda: None, connected_at=now_ms())


def identity(serial: str, **extra) -> dict:
    return {"machine": {"series": "РСМ-2000", "serial": serial, "imei": ""}, "position": None, "profile": None,
            "host": "orangepi5", "tag": "v1", "boards": 1, "cameras": 2, **extra}


def cards(item: Conn) -> list[dict]:
    return [m for m in item.mux.sent if m.get("t") == "machine_card"]


def expect(status: int, fn, *args) -> None:
    try:
        fn(*args)
    except FleetError as error:
        assert error.status == status, (status, error.status, str(error))
        return
    raise AssertionError(f"{fn.__name__} did not fail with {status}")


def migration(root: Path) -> None:
    # База B6 с карточкой: после миграции карточка сервера — то, что прислала машина, правка подтверждена
    db = Database(root / "old.db")
    db.migrate()
    # Схема до C1 (миграция 8): колонки C1 и последующих миграций убираются
    before_c1 = 7
    with db.tx() as tx:
        tx.execute("DELETE FROM meta")
        tx.execute("INSERT INTO meta(key, value) VALUES('schema', ?)", (str(before_c1),))
        for column in ("card_json", "card_rev", "card_applied_rev", "card_request_json", "card_resolved_json", "auto_update"):
            tx.execute(f"ALTER TABLE machines DROP COLUMN {column}")
        tx.execute("INSERT INTO keys(fingerprint, public_key, first_seen_at) VALUES('SHA256:old', 'a2V5', 1)")
        tx.execute("INSERT INTO machines(key_fp, identity_json, host_name, created_by, created_at) VALUES(?, ?, 'old', 'a', 1)",
                   ("SHA256:old", json.dumps(identity("0153"))))
        tx.execute("INSERT INTO machines(host_name, identity_json, created_by, created_at) VALUES('broken', '{broken', 'a', 1)")
    db.migrate()
    fleet = Fleet(db, [])
    old = fleet.machine(1)
    assert old["identity"]["machine"]["serial"] == "0153" and old["card"]["rev"] == 1 and not old["card"]["pending"], old["card"]
    assert fleet.machine(2)["identity"]["machine"] == {"series": "", "serial": "", "imei": ""}


def main() -> None:
    root = Path(tempfile.mkdtemp(prefix="c1-check-"))
    migration(root)
    db = Database(root / "monitor.db")
    db.migrate()
    fleet = Fleet(db, [])

    # Заведение карточки: значения из заявки уже в паспорте, отправлять нечего
    live = conn("SHA256:a")
    fleet.connected(live, "a2V5")
    fleet.identity(live, identity("0153"))
    request = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:a")
    machine_id = fleet.accept(request["id"], ADMIN, "SHA256:a", "НИАЦ", "", "rsm-0153")["id"]
    fleet.push_card(live)
    assert not cards(live) and not fleet.machine(machine_id)["card"]["pending"]

    # Правка администратора: проверка полей, конфликт формы, номер правки, отправка один раз на соединение
    expect(400, fleet.edit_card, machine_id, ADMIN, {"series": "РСМ-2000", "serial": "0135", "imei": "123"})
    expect(409, fleet.edit_card, machine_id, ADMIN, {"series": "РСМ-2000", "serial": "0135", "imei": ""},
           {"series": "РСМ-2000", "serial": "9999", "imei": ""})
    view = fleet.edit_card(machine_id, ADMIN, {"series": "РСМ-2000", "serial": "0135", "imei": ""},
                           {"series": "РСМ-2000", "serial": "0153", "imei": ""})
    assert view["name"] == "РСМ-2000 №0135" and view["card"]["pending"] and view["card"]["passport"]["serial"] == "0153", view["card"]
    sent = cards(live)
    assert len(sent) == 1 and sent[0]["card"]["serial"] == "0135" and sent[0]["rev"] == 2 and "resolved" not in sent[0], sent
    fleet.push_cards()
    assert len(cards(live)) == 1, "the same revision goes once per connection"
    # Машина прислала прежний паспорт: карточка сервера не меняется
    fleet.identity(live, identity("0153"))
    assert fleet.machine(machine_id)["identity"]["machine"]["serial"] == "0135"
    # Старое и чужое подтверждение не засчитывается; подтверждение действующей правки снимает «ждёт машину»
    fleet.card_applied(live, {"rev": 3})
    fleet.card_applied(live, {"rev": "2"})
    assert fleet.machine(machine_id)["card"]["pending"]
    fleet.card_applied(live, {"rev": 2})
    assert not fleet.machine(machine_id)["card"]["pending"]
    # После переподключения неподтверждённая правка уходит заново
    fleet.edit_card(machine_id, ADMIN, {"series": "РСМ-2000", "serial": "0135", "imei": "123456789012345"})
    fleet.disconnected(live)
    live = conn("SHA256:a")
    assert fleet.connected(live, "a2V5")["state"] == "on"
    fleet.push_card(live)
    assert cards(live)[-1]["rev"] == 3 and cards(live)[-1]["card"]["imei"] == "123456789012345"
    fleet.card_applied(live, {"rev": 3})

    # Запрос на смену карточки с машины; агент прежней версии (поля нет) его не стирает
    at = now_ms()
    fleet.identity(live, identity("0135", card_request={"series": "РСМ-2000", "serial": "0136", "imei": "", "at": at}))
    assert fleet.machine(machine_id)["card"]["request"] == {"series": "РСМ-2000", "serial": "0136", "imei": "", "at": at}
    fleet.identity(live, identity("0135"))
    assert fleet.machine(machine_id)["card"]["request"]["at"] == at
    # Ответ на запрос, которого уже нет (машина прислала новый), — конфликт
    expect(409, fleet.resolve_request, machine_id, ADMIN, at - 1, True)
    view = fleet.resolve_request(machine_id, ADMIN, at, True)
    assert view["identity"]["machine"]["serial"] == "0136" and view["card"]["request"] is None and view["card"]["pending"]
    message = cards(live)[-1]
    assert message["rev"] == 4 and message["resolved"] == {"at": at, "outcome": "accepted"}, message
    # Машина ещё не получила ответ и повторяет тот же запрос: он не воскресает
    fleet.identity(live, identity("0135", card_request={"series": "РСМ-2000", "serial": "0136", "imei": "", "at": at}))
    assert fleet.machine(machine_id)["card"]["request"] is None
    fleet.card_applied(live, {"rev": 4})
    fleet.identity(live, identity("0136", card_request=None))
    assert db.one("SELECT card_resolved_json FROM machines WHERE id=?", (machine_id,))["card_resolved_json"] is None

    # Отказ: карточка прежняя, машина получает ответ с той же карточкой
    at2 = now_ms() + 1
    fleet.identity(live, identity("0136", card_request={"series": "Другой", "serial": "0136", "imei": "", "at": at2}))
    view = fleet.resolve_request(machine_id, ADMIN, at2, False)
    message = cards(live)[-1]
    assert view["identity"]["machine"]["series"] == "РСМ-2000" and message["card"]["series"] == "РСМ-2000"
    assert message["resolved"] == {"at": at2, "outcome": "rejected"}, message
    fleet.card_applied(live, {"rev": message["rev"]})
    actions = [row["action"] for row in db.query("SELECT action FROM audit WHERE machine_id=? ORDER BY id", (machine_id,))]
    for action in ("machine_card_change", "card_request_new", "card_request_accept", "card_request_reject"):
        assert action in actions, (action, actions)

    # Новый ключ у карточки: машина с ним получает карточку сервера, запросы прежней машины сняты
    fleet.identity(live, identity("0136", card_request={"series": "X", "serial": "1", "imei": "", "at": now_ms() + 5}))
    fresh = conn("SHA256:b")
    fleet.connected(fresh, "a2V5")
    fleet.identity(fresh, identity("7777"))
    request = next(r for r in fleet.requests() if r["key_fp"] == "SHA256:b")
    view = fleet.bind(request["id"], ADMIN, "SHA256:b", machine_id)
    assert view["card"]["pending"] and view["card"]["request"] is None and view["identity"]["machine"]["serial"] == "0136"
    fleet.push_card(fresh)
    assert cards(fresh) and cards(fresh)[-1]["card"]["serial"] == "0136" and "resolved" not in cards(fresh)[-1]
    print("c1-check: OK")


if __name__ == "__main__":
    main()
