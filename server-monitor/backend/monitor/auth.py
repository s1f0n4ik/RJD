# Администраторы сервера, сессии и ограничение попыток входа

import base64
import hashlib
import re
import secrets
from dataclasses import dataclass
from typing import Optional

import bcrypt

from monitor import audit
from monitor.db import Database, now_ms

SESSION_TTL_MS = 8 * 3600 * 1000
LOCK_MS = 5 * 60 * 1000
# Неудач за окно LOCK_MS для пары логин + адрес и для одного адреса по всем логинам
LOCK_PER_LOGIN = 5
LOCK_PER_IP = 20
# Порог занят попытками, проверка которых ещё идёт: повторить через несколько секунд
BUSY_RETRY_S = 5
PASSWORD_MIN = 12
PASSWORD_MAX = 256
LOGIN_RE = re.compile(r"^[A-Za-z0-9._@-]{1,64}$")
NAME_MAX = 120


class AuthError(Exception):
    def __init__(self, kind: str, retry_after: int = 0):
        super().__init__(kind)
        self.kind = kind
        self.retry_after = retry_after


class AdminError(ValueError):
    def __init__(self, text: str, missing: bool = False):
        super().__init__(text)
        self.missing = missing


@dataclass
class Session:
    token: str
    admin: dict
    expires_at: int


def _prehash(password: str) -> bytes:
    # bcrypt берёт только 72 байта: длинный пароль сначала сворачивается в sha256
    return base64.b64encode(hashlib.sha256(password.encode("utf-8")).digest())


def hash_password(password: str) -> str:
    return bcrypt.hashpw(_prehash(password), bcrypt.gensalt(12)).decode("ascii")


def check_password(password: str, stored: str) -> bool:
    try:
        return bcrypt.checkpw(_prehash(password), stored.encode("ascii"))
    except ValueError:
        return False


# Для неизвестного логина проверка идёт по этой строке, чтобы время ответа не выдавало, есть ли такой логин
_DUMMY = hash_password(secrets.token_hex(16))


def validate_password(password: str) -> None:
    if len(password) < PASSWORD_MIN:
        raise AdminError(f"Password must be at least {PASSWORD_MIN} characters")
    if len(password) > PASSWORD_MAX:
        raise AdminError(f"Password must be at most {PASSWORD_MAX} characters")


def validate_login(login: str) -> str:
    login = login.strip()
    if not LOGIN_RE.match(login):
        raise AdminError("Login must be 1-64 characters: letters, digits, . _ @ -")
    return login


def token_id(token: str) -> str:
    return hashlib.sha256(token.encode("ascii", "replace")).hexdigest()


def admin_view(row) -> dict:
    return {
        "id": row["id"], "login": row["login"], "name": row["name"], "created_at": row["created_at"],
        "last_login_at": row["last_login_at"], "disabled": bool(row["disabled"]),
    }


def _lock_keys(login: str, ip: str) -> tuple[str, str]:
    return f"login:{login}|{ip}", f"ip:{ip}"


def _lock_left(tx, login: str, ip: str, now: int) -> int:
    # Блокировка хранится отдельно от истории попыток: срок не сокращается, когда старые неудачи выходят из окна
    rows = tx.execute("SELECT MAX(until) FROM login_locks WHERE key IN (?, ?)", _lock_keys(login, ip)).fetchone()
    return max(0, (rows[0] or 0) - now)


def _lock_if_needed(tx, login: str, ip: str, now: int) -> int:
    # Порог неудач (и попыток в работе) за окно — блокировка на LOCK_MS от этой неудачи
    by_login, by_ip = _lock_keys(login, ip)
    since = now - LOCK_MS
    for key, limit, sql, args in (
        (by_login, LOCK_PER_LOGIN, "SELECT COUNT(*) FROM login_attempts WHERE login=? AND ip=? AND at>?", (login, ip, since)),
        (by_ip, LOCK_PER_IP, "SELECT COUNT(*) FROM login_attempts WHERE ip=? AND at>?", (ip, since)),
    ):
        if tx.execute(sql, args).fetchone()[0] >= limit:
            tx.execute("INSERT INTO login_locks(key, until) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET until=MAX(until, excluded.until)",
                       (key, now + LOCK_MS))
    return _lock_left(tx, login, ip, now)


def _reserve(tx, login_name: str, ip: str, now: int) -> int:
    # Попытка резервируется до проверки пароля: параллельные проверки не обходят порог. Номер попытки
    tx.execute("DELETE FROM login_attempts WHERE at<=?", (now - LOCK_MS,))
    tx.execute("DELETE FROM login_locks WHERE until<=?", (now,))
    left = _lock_left(tx, login_name, ip, now)
    if left > 0:
        raise AuthError("locked", (left + 999) // 1000)
    # Порог уже занят неудачами и попытками в работе: новая проверка не начинается
    since = now - LOCK_MS
    if (tx.execute("SELECT COUNT(*) FROM login_attempts WHERE login=? AND ip=? AND at>?", (login_name, ip, since)).fetchone()[0] >= LOCK_PER_LOGIN
            or tx.execute("SELECT COUNT(*) FROM login_attempts WHERE ip=? AND at>?", (ip, since)).fetchone()[0] >= LOCK_PER_IP):
        raise AuthError("locked", BUSY_RETRY_S)
    return tx.execute("INSERT INTO login_attempts(login, ip, at) VALUES(?, ?, ?)", (login_name, ip, now)).lastrowid


def _forget(tx, login_name: str, ip: str, attempt: int) -> None:
    # Пароль верен: сбрасываются только завершённые неудачи пары и своя попытка; чужие попытки в работе остаются
    tx.execute("DELETE FROM login_attempts WHERE (login=? AND ip=? AND done=1) OR id=?", (login_name, ip, attempt))


def _failed(db: Database, login_name: str, ip: str, attempt: int) -> None:
    # Неудача остаётся в счётчике с временем окончания проверки; всегда исключение — wrong или locked
    with db.tx() as tx:
        tx.execute("UPDATE login_attempts SET at=?, done=1 WHERE id=?", (now_ms(), attempt))
        left = _lock_if_needed(tx, login_name, ip, now_ms())
        if left > 0:
            audit.insert(tx, "login_locked", None, login=login_name, ip=ip)
    if left > 0:
        raise AuthError("locked", (left + 999) // 1000)
    raise AuthError("wrong")


def login(db: Database, login_name: str, password: str, ip: str) -> Session:
    login_name = login_name.strip()[:64]
    now = now_ms()
    with db.tx() as tx:
        tx.execute("DELETE FROM sessions WHERE expires_at<=?", (now,))
        attempt = _reserve(tx, login_name, ip, now)
        row = tx.execute("SELECT * FROM admins WHERE login=?", (login_name,)).fetchone()
    good = check_password(password, row["password_hash"] if row else _DUMMY)
    if row and good and not row["disabled"]:
        token = secrets.token_urlsafe(32)
        expires = now_ms() + SESSION_TTL_MS
        with db.tx() as tx:
            # Пока шла проверка, пароль могли сменить, учётную запись — отключить и включить снова
            fresh = tx.execute("SELECT * FROM admins WHERE id=?", (row["id"],)).fetchone()
            if fresh and fresh["auth_version"] == row["auth_version"] and not fresh["disabled"]:
                _forget(tx, login_name, ip, attempt)
                tx.execute("INSERT INTO sessions(id, admin_id, created_at, expires_at, ip) VALUES(?, ?, ?, ?, ?)",
                           (token_id(token), row["id"], now_ms(), expires, ip))
                tx.execute("UPDATE admins SET last_login_at=? WHERE id=?", (now_ms(), row["id"]))
                admin = admin_view(fresh)
                audit.insert(tx, "login", admin, ip=ip)
                return Session(token, admin, expires)
    _failed(db, login_name, ip, attempt)


def confirm_password(db: Database, admin: dict, password: str, ip: str) -> int:
    # Повторный ввод пароля перед выдачей секрета (пропуск SSH): страница машины на общем адресе сервера без домена
    # отправит запрос с cookie администратора, но пароля не знает. Счётчик неудач — общий со входом.
    # Результат — версия входа, при которой пароль проверен: выдача сверяет её в своей транзакции
    login_name = admin["login"]
    with db.tx() as tx:
        attempt = _reserve(tx, login_name, ip, now_ms())
        row = tx.execute("SELECT * FROM admins WHERE id=?", (admin["id"],)).fetchone()
    good = check_password(password, row["password_hash"] if row else _DUMMY)
    # Номер записи мог перейти к другой учётной записи: сверяются и неизменяемые логин и время создания
    same = row and row["login"] == login_name and row["created_at"] == admin.get("created_at", row["created_at"])
    if same and good and not row["disabled"]:
        with db.tx() as tx:
            _forget(tx, login_name, ip, attempt)
        return row["auth_version"]
    _failed(db, login_name, ip, attempt)


def session_admin(db: Database, token: Optional[str]) -> Optional[dict]:
    if not token or len(token) > 128:
        return None
    row = db.one(
        "SELECT a.* FROM sessions s JOIN admins a ON a.id = s.admin_id WHERE s.id=? AND s.expires_at>? AND a.disabled=0",
        (token_id(token), now_ms()),
    )
    return admin_view(row) if row else None


def logout(db: Database, token: str, admin: dict) -> None:
    with db.tx() as tx:
        tx.execute("DELETE FROM sessions WHERE id=?", (token_id(token),))
        audit.insert(tx, "logout", admin)


def list_admins(db: Database) -> list[dict]:
    return [admin_view(row) for row in db.query("SELECT * FROM admins ORDER BY login")]


def find_admin(db: Database, login_name: str) -> Optional[dict]:
    row = db.one("SELECT * FROM admins WHERE login=?", (login_name.strip(),))
    return admin_view(row) if row else None


def add_admin(db: Database, login_name: str, name: str, password: str, by: Optional[dict] = None,
              actor: Optional[str] = None) -> dict:
    login_name = validate_login(login_name)
    validate_password(password)
    password_hash = hash_password(password)
    with db.tx() as tx:
        if tx.execute("SELECT 1 FROM admins WHERE login=?", (login_name,)).fetchone():
            raise AdminError("Login already exists")
        cursor = tx.execute("INSERT INTO admins(login, name, password_hash, created_at) VALUES(?, ?, ?, ?)",
                            (login_name, name.strip()[:NAME_MAX], password_hash, now_ms()))
        row = tx.execute("SELECT * FROM admins WHERE id=?", (cursor.lastrowid,)).fetchone()
        audit.insert(tx, "admin_add", by, actor=actor, login=login_name)
    return admin_view(row)


def _active_left(tx, admin_id: int) -> int:
    return tx.execute("SELECT COUNT(*) FROM admins WHERE disabled=0 AND id<>?", (admin_id,)).fetchone()[0]


def update_admin(db: Database, admin_id: int, name: Optional[str] = None, password: Optional[str] = None,
                 disabled: Optional[bool] = None, by: Optional[dict] = None, actor: Optional[str] = None,
                 created_at: Optional[int] = None) -> dict:
    if password is not None:
        validate_password(password)
    password_hash = hash_password(password) if password is not None else None
    with db.tx() as tx:
        row = tx.execute("SELECT * FROM admins WHERE id=?", (admin_id,)).fetchone()
        # Форма портала передаёт время создания: номер удалённой записи мог перейти к другой
        if not row or (created_at is not None and row["created_at"] != created_at):
            raise AdminError("Admin not found", missing=True)
        if disabled and not row["disabled"] and _active_left(tx, admin_id) == 0:
            raise AdminError("Cannot disable the last active admin")
        if name is not None:
            tx.execute("UPDATE admins SET name=? WHERE id=?", (name.strip()[:NAME_MAX], admin_id))
        if password_hash is not None:
            tx.execute("UPDATE admins SET password_hash=? WHERE id=?", (password_hash, admin_id))
        if disabled is not None:
            tx.execute("UPDATE admins SET disabled=? WHERE id=?", (int(disabled), admin_id))
        if password_hash is not None or (disabled is not None and bool(disabled) != bool(row["disabled"])):
            tx.execute("UPDATE admins SET auth_version=auth_version+1 WHERE id=?", (admin_id,))
        # Новый пароль и отключение закрывают все сессии администратора и отзывают его пропуска SSH
        if password_hash is not None or disabled:
            tx.execute("DELETE FROM sessions WHERE admin_id=?", (admin_id,))
            tx.execute("DELETE FROM ssh_passes WHERE admin_id=?", (admin_id,))
        fields = [key for key, value in (("name", name), ("password", password), ("disabled", disabled)) if value is not None]
        audit.insert(tx, "admin_change", by, actor=actor, login=row["login"], fields=fields,
                     **({"disabled": disabled} if disabled is not None else {}))
        row = tx.execute("SELECT * FROM admins WHERE id=?", (admin_id,)).fetchone()
    return admin_view(row)


def delete_admin(db: Database, admin_id: int, by: Optional[dict] = None, created_at: Optional[int] = None) -> dict:
    with db.tx() as tx:
        row = tx.execute("SELECT * FROM admins WHERE id=?", (admin_id,)).fetchone()
        if not row or (created_at is not None and row["created_at"] != created_at):
            raise AdminError("Admin not found", missing=True)
        if not row["disabled"] and _active_left(tx, admin_id) == 0:
            raise AdminError("Cannot delete the last active admin")
        tx.execute("DELETE FROM admins WHERE id=?", (admin_id,))
        audit.insert(tx, "admin_delete", by, login=row["login"])
    return admin_view(row)
