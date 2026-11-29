# Журнал действий: кто (администратор, «сервер» или консоль сервера), что сделал и с какой машиной

import json
import logging
import sqlite3
from typing import Optional

from monitor.db import Database, now_ms

logger = logging.getLogger(__name__)
SERVER = "сервер"
CONSOLE = "консоль сервера"


def insert(tx: sqlite3.Connection, action: str, admin: Optional[dict] = None, machine_id: Optional[int] = None,
           actor: Optional[str] = None, **details) -> None:
    # Событие в транзакции изменения: изменение без записи в журнале не сохраняется
    who = actor or (admin["login"] if admin else SERVER)
    tx.execute(
        "INSERT INTO audit(at, admin_id, actor, action, machine_id, details_json) VALUES(?, ?, ?, ?, ?, ?)",
        (now_ms(), admin["id"] if admin else None, who, action, machine_id, json.dumps(details, ensure_ascii=False)),
    )
    logger.info("audit %s by %s machine=%s %s", action, who, machine_id, details)


def write(db: Database, action: str, admin: Optional[dict] = None, machine_id: Optional[int] = None, **details) -> None:
    with db.tx() as tx:
        insert(tx, action, admin, machine_id, **details)


def read(db: Database, machine_id: Optional[int] = None, limit: int = 200, before: Optional[int] = None,
         action: Optional[str] = None, since: Optional[int] = None) -> list[dict]:
    where, args = [], []
    if action is not None:
        where.append("action = ?")
        args.append(action)
    if since is not None:
        where.append("at >= ?")
        args.append(since)
    if machine_id is not None:
        where.append("machine_id = ?")
        args.append(machine_id)
    if before is not None:
        where.append("id < ?")
        args.append(before)
    sql = "SELECT * FROM audit" + (" WHERE " + " AND ".join(where) if where else "") + " ORDER BY id DESC LIMIT ?"
    rows = db.query(sql, (*args, max(1, min(limit, 1000))))
    return [{
        "id": row["id"], "at": row["at"], "actor": row["actor"], "server": row["admin_id"] is None,
        "action": row["action"], "machine_id": row["machine_id"], "details": json.loads(row["details_json"] or "{}"),
    } for row in rows]
