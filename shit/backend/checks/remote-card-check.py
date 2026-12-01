import json
import logging
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# C1 (ADR 0009): карточка машины под сервером парка. Без сервера карточка правится на месте; копия от сервера пишется в
# паспорт с часовым поясом машины; под сервером правка вида, номера или IMEI на машине — запрос, пояс меняется сразу;
# возврат к значениям сервера снимает запрос; ответ сервера снимает только свой запрос; старая правка не перезаписывает
# новую; отвязка возвращает правку на место
temporary = tempfile.TemporaryDirectory(prefix="remote-card-check-", ignore_cleanup_errors=True)
TMP = Path(temporary.name)
os.environ.update({
    "DEBUG": "false", "AUTH_SECRET_FILE": str(TMP / "auth-secret"), "CONFIG_DB": str(TMP / "config.db"),
    "CONFIG_ASSETS_DIR": str(TMP / "assets"), "REMOTE_SETTINGS_FILE": str(TMP / "remote.json"),
    "REMOTE_ICE_FILE": str(TMP / "remote-ice.json"), "REMOTE_CA_FILE": str(TMP / "remote-ca.pem"),
    "REMOTE_STATE_FILE": str(TMP / "remote-state.json"), "REMOTE_AGENT_URL": "http://127.0.0.1:9",
})

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.routers import machine_config, remote  # noqa: E402
from app.services.auth import create_access_token  # noqa: E402

logging.disable(logging.CRITICAL)


def main() -> None:
    app = FastAPI()
    app.include_router(machine_config.router, prefix="/api")
    app.include_router(remote.router, prefix="/api")
    client = TestClient(app)
    admin = {"Authorization": "Bearer " + create_access_token({"sub": "admin", "role": "admin"})}
    viewer = {"Authorization": "Bearer " + create_access_token({"sub": "user", "role": "viewer"})}

    def card() -> dict:
        response = client.get("/api/config/machine-card", headers=admin)
        assert response.status_code == 200, response.text
        return response.json()

    def save(**fields) -> dict:
        body = {"series": "РСМ-2000", "serial": "0153", "imei": "", "tz_offset_min": 180, **fields}
        response = client.put("/api/config/machine-card", json=body, headers=admin)
        assert response.status_code == 200, response.text
        return response.json()["card"]

    def server(rev: int, resolved=None, **fields) -> int:
        body = {"card": {"series": "РСМ-2000", "serial": "0135", "imei": "", **fields}, "rev": rev, "resolved": resolved}
        return client.put("/api/remote/machine-card", json=body, headers=admin).status_code

    # Без сервера: правка применяется на месте
    saved = save()
    assert saved["serial"] == "0153" and saved["remote"]["managed"] is False and saved["remote"]["request"] is None, saved
    # Карточка сервера пишется в паспорт и до включения доступа; пояс машины остаётся
    save(tz_offset_min=240)
    assert server(2) == 200
    assert card()["serial"] == "0135" and card()["tz_offset_min"] == 240
    assert card()["remote"]["managed"] is False, "remote access is still off"
    (TMP / "remote.json").write_text(json.dumps({"enabled": True, "servers": []}), encoding="utf-8")
    assert card()["remote"]["managed"] is True and card()["remote"]["rev"] == 2
    # Под сервером: номер — запрос, пояс — сразу
    saved = save(serial="0136", tz_offset_min=300)
    assert saved["serial"] == "0135" and saved["tz_offset_min"] == 300, saved
    request = saved["remote"]["request"]
    assert request and request["card"]["serial"] == "0136" and request["at"] > 0, saved["remote"]
    # Вернули значения сервера — ждать нечего
    assert save(serial="0135", tz_offset_min=300)["remote"]["request"] is None
    request = save(serial="0137", tz_offset_min=300)["remote"]["request"]
    # Ответ на чужой запрос его не снимает; старая правка сервера не перезаписывает новую
    assert server(3, {"at": request["at"] - 1, "outcome": "rejected"}) == 200
    assert card()["remote"]["request"]["at"] == request["at"]
    assert server(2, serial="9999") == 200 and card()["serial"] == "0135" and card()["remote"]["rev"] == 3
    # Отказ: запрос снят, значение сервера, исход виден разделу
    assert server(4, {"at": request["at"], "outcome": "rejected"}) == 200
    view = card()
    assert view["serial"] == "0135" and view["remote"]["request"] is None, view
    assert view["remote"]["last_request"]["outcome"] == "rejected" and view["remote"]["last_request"]["card"]["serial"] == "0137"
    # Принятие: значение машины приходит карточкой сервера
    request = save(serial="0138", tz_offset_min=300)["remote"]["request"]
    assert server(5, {"at": request["at"], "outcome": "accepted"}, serial="0138") == 200
    view = card()
    assert view["serial"] == "0138" and view["tz_offset_min"] == 300 and view["remote"]["last_request"]["outcome"] == "accepted", view
    # Испорченная карточка и чужая роль отвергаются
    assert client.put("/api/remote/machine-card", json={"card": {"serial": 5}, "rev": 6}, headers=admin).status_code in (400, 422)
    assert client.put("/api/remote/machine-card", json={"card": {"imei": "abc"}, "rev": 6}, headers=admin).status_code == 400
    assert client.put("/api/remote/machine-card", json={"card": {}, "rev": 0}, headers=admin).status_code == 422
    assert client.put("/api/remote/machine-card", json={"card": {}, "rev": 6}, headers=viewer).status_code == 403
    # Отвязка: снова правится на месте
    request = save(serial="0139", tz_offset_min=300)["remote"]["request"]
    assert request is not None
    assert client.delete("/api/remote/machine-card", headers=admin).status_code == 200
    assert card()["remote"] == {"managed": False, "rev": None, "request": None, "last_request": None}, card()["remote"]
    assert save(serial="0140")["serial"] == "0140"
    print("remote-card-check: OK")


if __name__ == "__main__":
    main()
