# Действующий профиль в общем состоянии (блок «Профиль» главной): cd shit/backend && python checks/active-profile-check.py
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

os.environ.setdefault("AUTH_SECRET_FILE", str(Path(tempfile.gettempdir()) / "rjd-check-auth-secret"))

TMP = tempfile.mkdtemp(prefix="active-profile-check-")
os.environ["CONFIG_DB"] = f"{TMP}/api/config.db"
os.environ["CONFIG_ASSETS_DIR"] = f"{TMP}/api/assets"

from app.services import config_store  # noqa: E402
from app.services.config_store import ConfigStore  # noqa: E402
from app.services.websocket_manager import _active_profile  # noqa: E402


def main() -> None:
    store = ConfigStore(f"{TMP}/s/config.db", f"{TMP}/s/assets")
    config_store._store = store

    # Профиль не выбран — в состоянии None
    assert _active_profile() is None

    store.create_version("strazh", "Страж-Р2", {("machine", "settings"): {"active_integration": "iskra-r2"}}, label="первая")
    v2 = store.create_version("strazh", "Страж-Р2", {("machine", "settings"): {"active_integration": "iskra-r2", "note": 2}})
    store.set_active("strazh")
    store.set_machine_card({"series": "АС-01", "serial": "0147", "imei": "356938035643809"})

    state = _active_profile()
    print(state)
    assert state["id"] == "strazh" and state["name"] == "Страж-Р2"
    assert state["integration"] == "iskra-r2"
    assert state["version"] == 2 == v2["number"] and isinstance(state["saved_at"], float) and state["saved_at"] > 0
    assert state["changes"] == 0
    # Состояние видят все роли: IMEI в него не попадает
    assert state["machine"] == {"series": "АС-01", "serial": "0147"}
    assert "356938035643809" not in repr(state)

    # Правка рабочего состояния после версии: интеграция берётся из неё, счётчик правок растёт
    store.put("strazh", "machine", "settings", {"active_integration": "rsm-2000"})
    state = _active_profile()
    assert state["integration"] == "rsm-2000" and state["changes"] == 1 and state["version"] == 2

    # Сводка одного профиля совпадает со строкой общего списка
    assert store.profile_summary("strazh") == next(p for p in store.profiles() if p["id"] == "strazh")
    assert store.profile_summary("missing") is None
    print("active-profile-check: OK")


if __name__ == "__main__":
    main()
