# SSH через сервер: пропуск на 12 часов, выданный администратором для одной машины после повторного ввода пароля.
# wstunnel администратора передаёт его заголовком X-Monitor-Pass на путь /_monitor/ssh/<имя адреса>/<ключ туннеля машины>/…;
# ключ проверяет wstunnel машины. В базе — только sha256 пропуска
#
# Пропуск действует, пока у администратора та же версия входа (пароль не менялся, учётная запись не отключалась)
# и у карточки тот же ключ машины; смена пароля, отключение администратора или карточки и привязка другого ключа его отзывают

import hashlib
import secrets
from typing import Optional

from monitor import audit, auth
from monitor.db import Database, now_ms
from monitor.fleet import FleetError, display_name, load_identity

PASS_TTL_MS = 12 * 3600_000
PASS_HEADER = b"x-monitor-pass"


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def create_pass(db: Database, admin: dict, machine_id: int, password: str, ip: str, session: str) -> dict:
    # Пароль проверяется до транзакции выдачи (bcrypt долгий). Выдача сверяет в своей транзакции сессию, по которой пришёл
    # запрос (удаление администратора удаляет и её), неизменяемые поля учётной записи (номер мог перейти к новой записи)
    # и версию входа, с которой проверен пароль
    version = auth.confirm_password(db, admin, password, ip)
    token = secrets.token_urlsafe(32)
    now = now_ms()
    with db.tx() as tx:
        fresh = tx.execute("SELECT a.auth_version, a.disabled, a.login, a.created_at FROM sessions s JOIN admins a ON a.id = s.admin_id "
                           "WHERE s.id=? AND s.expires_at>? AND a.id=?", (auth.token_id(session), now, admin["id"])).fetchone()
        if (not fresh or fresh["disabled"] or fresh["auth_version"] != version or fresh["login"] != admin["login"]
                or fresh["created_at"] != admin["created_at"]):
            raise FleetError("Admin account changed meanwhile, sign in again", 409)
        row = tx.execute("SELECT * FROM machines WHERE id=?", (machine_id,)).fetchone()
        if not row:
            raise FleetError("Machine not found", 404)
        if row["state"] != "active":
            raise FleetError("Machine is disabled", 409)
        if not row["key_fp"]:
            raise FleetError("Machine has no key", 409)
        tx.execute("DELETE FROM ssh_passes WHERE expires_at < ?", (now,))
        tx.execute("INSERT INTO ssh_passes(token_hash, admin_id, auth_version, machine_id, key_fp, created_at, expires_at) "
                   "VALUES(?, ?, ?, ?, ?, ?, ?)", (_digest(token), admin["id"], version, machine_id, row["key_fp"], now, now + PASS_TTL_MS))
        audit.insert(tx, "ssh_pass", admin, machine_id, name=display_name(load_identity(row["identity_json"]), row["host_name"]),
                     expires_at=now + PASS_TTL_MS)
    return {"pass": token, "expires_at": now + PASS_TTL_MS, "host_name": row["host_name"]}


def check_pass(db: Database, token: str, host_name: str) -> Optional[tuple[dict, int, int]]:
    # (администратор, id машины, срок пропуска) — пропуск действует, выдан для этой машины и её нынешнего ключа,
    # администратор с той же версией входа, учётная запись и карточка не отключены
    if not token or len(token) > 128:
        return None
    row = db.one("SELECT p.admin_id, p.machine_id, p.expires_at, p.auth_version AS pass_version, p.key_fp AS pass_key, "
                 "a.login, a.disabled, a.auth_version, m.state, m.host_name, m.key_fp FROM ssh_passes p "
                 "JOIN admins a ON a.id = p.admin_id JOIN machines m ON m.id = p.machine_id "
                 "WHERE p.token_hash=? AND p.expires_at > ?", (_digest(token), now_ms()))
    if (not row or row["disabled"] or row["state"] != "active" or row["host_name"] != host_name
            or row["auth_version"] != row["pass_version"] or row["key_fp"] != row["pass_key"]):
        return None
    return {"id": row["admin_id"], "login": row["login"]}, row["machine_id"], row["expires_at"]


def opened(db: Database, admin: dict, machine_id: int, name: str) -> None:
    audit.write(db, "ssh_open", admin, machine_id, name=name)
