# SQLite в режиме WAL: соединение на поток, схема меняется только миграциями с номером в meta

import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

# Каждая миграция — набор команд; номер версии = индекс + 1
MIGRATIONS: list[str] = [
    """
    CREATE TABLE admins (
        id INTEGER PRIMARY KEY,
        login TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_login_at INTEGER,
        disabled INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        ip TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX sessions_admin ON sessions(admin_id);
    CREATE TABLE login_attempts (
        login TEXT NOT NULL,
        ip TEXT NOT NULL,
        at INTEGER NOT NULL
    );
    CREATE INDEX login_attempts_at ON login_attempts(at);
    CREATE TABLE audit (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        admin_id INTEGER,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        machine_id INTEGER,
        details_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX audit_at ON audit(at);
    CREATE INDEX audit_machine ON audit(machine_id, at);
    """,
    # B2: ключи машин, заявки неизвестных ключей, карточки и последний снимок состояния
    """
    CREATE TABLE keys (
        fingerprint TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL
    );
    CREATE TABLE requests (
        id INTEGER PRIMARY KEY,
        key_fp TEXT NOT NULL UNIQUE REFERENCES keys(fingerprint),
        identity_json TEXT NOT NULL DEFAULT '{}',
        host TEXT NOT NULL DEFAULT '',
        tag TEXT NOT NULL DEFAULT '',
        ip TEXT NOT NULL DEFAULT '',
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'wait'
    );
    CREATE TABLE machines (
        id INTEGER PRIMARY KEY,
        key_fp TEXT UNIQUE REFERENCES keys(fingerprint),
        identity_json TEXT NOT NULL DEFAULT '{}',
        org TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        host_name TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL DEFAULT 'active',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        last_ip TEXT NOT NULL DEFAULT '',
        turn_user TEXT,
        turn_secret TEXT
    );
    CREATE TABLE snapshots (
        machine_id INTEGER PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        body_json TEXT NOT NULL
    );
    """,
    # Вход: попытки с устойчивым идентификатором и признаком завершения, срок блокировки отдельно от истории,
    # версия полномочий администратора (меняется при смене пароля, отключении и включении)
    """
    DROP TABLE login_attempts;
    CREATE TABLE login_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        login TEXT NOT NULL,
        ip TEXT NOT NULL,
        at INTEGER NOT NULL,
        done INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX login_attempts_at ON login_attempts(at);
    CREATE TABLE login_locks (
        key TEXT PRIMARY KEY,
        until INTEGER NOT NULL
    );
    ALTER TABLE admins ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
    """,
    # Номера заявок и карточек не выдаются повторно: устаревшая форма портала не попадёт в чужую заявку,
    # журнал и ссылки не смешиваются. Таблицы пересобираются с AUTOINCREMENT, снимки — вместе с карточками;
    # счётчик карточек начинается за последним номером из журнала
    """
    CREATE TABLE requests_v4 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key_fp TEXT NOT NULL UNIQUE REFERENCES keys(fingerprint),
        identity_json TEXT NOT NULL DEFAULT '{}',
        host TEXT NOT NULL DEFAULT '',
        tag TEXT NOT NULL DEFAULT '',
        ip TEXT NOT NULL DEFAULT '',
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'wait'
    );
    INSERT INTO requests_v4 SELECT id, key_fp, identity_json, host, tag, ip, first_seen_at, last_seen_at, state FROM requests;
    CREATE TABLE machines_v4 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key_fp TEXT UNIQUE REFERENCES keys(fingerprint),
        identity_json TEXT NOT NULL DEFAULT '{}',
        org TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        host_name TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL DEFAULT 'active',
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        last_ip TEXT NOT NULL DEFAULT '',
        turn_user TEXT,
        turn_secret TEXT
    );
    INSERT INTO machines_v4 SELECT id, key_fp, identity_json, org, note, host_name, state, created_by, created_at, last_seen_at, last_ip,
        turn_user, turn_secret FROM machines;
    CREATE TABLE snapshots_v4 (
        machine_id INTEGER PRIMARY KEY REFERENCES machines_v4(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        body_json TEXT NOT NULL
    );
    INSERT INTO snapshots_v4 SELECT machine_id, at, body_json FROM snapshots;
    DROP TABLE snapshots;
    DROP TABLE machines;
    DROP TABLE requests;
    ALTER TABLE requests_v4 RENAME TO requests;
    ALTER TABLE machines_v4 RENAME TO machines;
    ALTER TABLE snapshots_v4 RENAME TO snapshots;
    INSERT INTO sqlite_sequence(name, seq) SELECT 'machines', 0 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='machines');
    UPDATE sqlite_sequence SET seq=MAX(seq, (SELECT COALESCE(MAX(machine_id), 0) FROM audit)) WHERE name='machines';
    """,
    # B3: кто и когда подтвердил действующий ключ карточки (заведение или привязка); для прежних карточек — из журнала
    """
    ALTER TABLE machines ADD COLUMN key_by TEXT NOT NULL DEFAULT '';
    ALTER TABLE machines ADD COLUMN key_at INTEGER;
    UPDATE machines SET
        key_by = COALESCE((SELECT actor FROM audit WHERE audit.machine_id = machines.id AND action IN ('machine_create', 'machine_bind')
                           AND machines.key_fp IS NOT NULL AND json_extract(audit.details_json, '$.key') = machines.key_fp
                           ORDER BY id DESC LIMIT 1), ''),
        key_at = (SELECT at FROM audit WHERE audit.machine_id = machines.id AND action IN ('machine_create', 'machine_bind')
                  AND machines.key_fp IS NOT NULL AND json_extract(audit.details_json, '$.key') = machines.key_fp
                  ORDER BY id DESC LIMIT 1);
    """,
    # B4: пропуски SSH через сервер (sha256 пропуска, администратор и версия его входа, машина и её ключ, срок);
    # открытие машины — одна запись журнала на сессию администратора и машину, и после перезапуска сервера
    """
    CREATE TABLE ssh_passes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_hash TEXT NOT NULL UNIQUE,
        admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
        auth_version INTEGER NOT NULL,
        machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        key_fp TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
    );
    CREATE INDEX ssh_passes_expires ON ssh_passes(expires_at);
    CREATE TABLE machine_opens (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        PRIMARY KEY (session_id, machine_id)
    );
    """,
    # B6: релизы и профили (файлы — releases/<sha256>.tar, profiles/<sha256>.varan; текущий релиз — последний загруженный),
    # ход доставки с машины, профиль, назначенный на карточке (NULL — действующий на машине)
    """
    CREATE TABLE releases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tag TEXT NOT NULL UNIQUE,
        base TEXT NOT NULL DEFAULT '',
        sha256 TEXT NOT NULL UNIQUE,
        size INTEGER NOT NULL,
        uploaded_at INTEGER NOT NULL,
        uploaded_by TEXT NOT NULL
    );
    CREATE TABLE profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        profile_key TEXT NOT NULL,
        name TEXT NOT NULL,
        series TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL,
        file_version INTEGER,
        sha256 TEXT NOT NULL UNIQUE,
        size INTEGER NOT NULL,
        uploaded_at INTEGER NOT NULL,
        uploaded_by TEXT NOT NULL,
        UNIQUE (profile_key, revision)
    );
    CREATE TABLE deliveries (
        machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        what TEXT NOT NULL,
        ref TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
        bytes INTEGER,
        size INTEGER,
        error TEXT NOT NULL DEFAULT '',
        body_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (machine_id, what)
    );
    ALTER TABLE machines ADD COLUMN profile_key TEXT;
    """,
    # C1: главный экземпляр карточки машины на сервере (ADR 0009): вид, номер, IMEI и номер правки; правка, которую машина
    # подтвердила; запрос на смену карточки с машины и ответ на последний запрос, пока машина его не получила.
    # Существующие карточки берут значения, которые прислала машина: они уже в её паспорте
    """
    ALTER TABLE machines ADD COLUMN card_json TEXT;
    ALTER TABLE machines ADD COLUMN card_rev INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE machines ADD COLUMN card_applied_rev INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE machines ADD COLUMN card_request_json TEXT;
    ALTER TABLE machines ADD COLUMN card_resolved_json TEXT;
    UPDATE machines SET card_json = json_object(
        'series', COALESCE(json_extract(identity_json, '$.machine.series'), ''),
        'serial', COALESCE(json_extract(identity_json, '$.machine.serial'), ''),
        'imei', COALESCE(json_extract(identity_json, '$.machine.imei'), ''))
    WHERE json_valid(identity_json);
    """,
    # C2: автообновление машины — доставленный текущий релиз ставится без кнопки, если на машине разрешена установка
    # с сервера; по умолчанию выключено
    """
    ALTER TABLE machines ADD COLUMN auto_update INTEGER NOT NULL DEFAULT 0;
    """,
    # C3: журнал парка (ADR 0010) — закрытые обнаружения машин; курсор досылки (номер изменения журнала машины) и с какого
    # начала обнаружения брать прошлый журнал. Существующим карточкам — 7 дней до их заведения
    """
    CREATE TABLE fleet_detections (
        machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        det_id INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        class TEXT NOT NULL DEFAULT '',
        superclass TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '',
        camera TEXT NOT NULL DEFAULT '',
        zone_id INTEGER,
        zone_name TEXT NOT NULL DEFAULT '',
        zone_priority INTEGER,
        zone_color TEXT NOT NULL DEFAULT '',
        lat REAL,
        lon REAL,
        verdict TEXT NOT NULL DEFAULT '',
        verdict_note TEXT NOT NULL DEFAULT '',
        verdict_at INTEGER,
        received_at INTEGER NOT NULL,
        PRIMARY KEY (machine_id, det_id, started_at)
    );
    CREATE INDEX fleet_detections_started ON fleet_detections(started_at);
    CREATE INDEX fleet_detections_machine ON fleet_detections(machine_id, started_at);
    ALTER TABLE machines ADD COLUMN journal_seq INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE machines ADD COLUMN journal_since INTEGER NOT NULL DEFAULT 0;
    UPDATE machines SET journal_since = MAX(0, created_at - 7 * 86400000);
    """,
    # C4: профили с сервера — режим машины (off, deliver, apply; по умолчанию и у существующих карточек выключен) и
    # закреплённая ревизия назначенного профиля (откат); у ревизии — допустимые версии системы, пометка и сводка
    # (хеши сущностей и веса конфигураций нейросети, считается при загрузке; у прежних ревизий — при первом обращении)
    """
    ALTER TABLE machines ADD COLUMN profile_mode TEXT NOT NULL DEFAULT 'off';
    ALTER TABLE machines ADD COLUMN profile_revision INTEGER;
    ALTER TABLE profiles ADD COLUMN min_system TEXT NOT NULL DEFAULT '';
    ALTER TABLE profiles ADD COLUMN max_system TEXT NOT NULL DEFAULT '';
    ALTER TABLE profiles ADD COLUMN note TEXT NOT NULL DEFAULT '';
    ALTER TABLE profiles ADD COLUMN summary_json TEXT;
    """,
    # Несколько файлов одного выпуска: полный, от постоянной базы, от предыдущего выпуска. Выпуск — тег, файл — тег и
    # база (пусто у полного). Машине достаётся файл по её версии. prev — выпуск, собранный перед этим (цепочка сборок:
    # выпуск не принимается, пока не загружен предыдущий; пусто — сборка без цепочки). version — номер выпуска из файла
    # VERSION репозитория (пусто у сборок до нумерации). recalls — отозванные выпуски: не доставляются, машины на них
    # откатываются на предыдущую версию. Залитое из карточки прямо на одну машину, мимо каталога: direct_releases — файл
    # обновления до его установки; профили и веса — ревизии с machine_id (видны только ей), direct_done — применена или снята
    """
    CREATE TABLE releases_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tag TEXT NOT NULL,
        base TEXT NOT NULL DEFAULT '',
        prev TEXT NOT NULL DEFAULT '',
        version TEXT NOT NULL DEFAULT '',
        sha256 TEXT NOT NULL UNIQUE,
        size INTEGER NOT NULL,
        uploaded_at INTEGER NOT NULL,
        uploaded_by TEXT NOT NULL,
        UNIQUE (tag, base)
    );
    INSERT INTO releases_files(id, tag, base, sha256, size, uploaded_at, uploaded_by)
        SELECT id, tag, base, sha256, size, uploaded_at, uploaded_by FROM releases;
    DROP TABLE releases;
    ALTER TABLE releases_files RENAME TO releases;
    CREATE TABLE recalls (
        tag TEXT PRIMARY KEY,
        reason TEXT NOT NULL DEFAULT '',
        at INTEGER NOT NULL,
        by TEXT NOT NULL
    );
    CREATE TABLE direct_releases (
        machine_id INTEGER PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        base TEXT NOT NULL DEFAULT '',
        version TEXT NOT NULL DEFAULT '',
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        uploaded_at INTEGER NOT NULL,
        uploaded_by TEXT NOT NULL
    );
    ALTER TABLE profiles ADD COLUMN machine_id INTEGER;
    ALTER TABLE profiles ADD COLUMN direct_done INTEGER NOT NULL DEFAULT 0;
    """,
    # C6: картинки журнала парка. frame: '' — у машины кадра нет, wait — есть, ещё не прислан, have — лежит в frame_path,
    # gone — машина его уже удалила, dropped — удалён сервером сверх предела объёма. Записи, принятые до картинок, ждут
    # кадр: у кого его нет, агент ответит gone
    """
    ALTER TABLE fleet_detections ADD COLUMN frame TEXT NOT NULL DEFAULT '';
    ALTER TABLE fleet_detections ADD COLUMN frame_path TEXT NOT NULL DEFAULT '';
    ALTER TABLE fleet_detections ADD COLUMN frame_bytes INTEGER NOT NULL DEFAULT 0;
    UPDATE fleet_detections SET frame = 'wait';
    CREATE INDEX fleet_detections_frame ON fleet_detections(machine_id, frame, started_at);
    """,
    # Картинки потоком в разрешении машины: рамка, которую портал рисует поверх картинки — JSON {box: [x, y, ширина,
    # высота] в долях кадра, confidence}; '' — рамки нет или машина нарисовала её на картинке сама (так у прежних картинок)
    """
    ALTER TABLE fleet_detections ADD COLUMN frame_box TEXT NOT NULL DEFAULT '';
    """,
]


def now_ms() -> int:
    return int(time.time() * 1000)


class Database:
    def __init__(self, path: Path):
        self.path = path
        self._local = threading.local()

    def _connect(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(str(self.path), timeout=10, isolation_level=None, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=10000")
            self._local.conn = conn
        return conn

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        # Транзакция с немедленной блокировкой записи: чтение и запись внутри видят одно состояние
        conn = self._connect()
        conn.execute("BEGIN IMMEDIATE")
        try:
            yield conn
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        conn.execute("COMMIT")

    def close(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            conn.close()
            self._local.conn = None

    def query(self, sql: str, args: tuple = ()) -> list[sqlite3.Row]:
        return self._connect().execute(sql, args).fetchall()

    def one(self, sql: str, args: tuple = ()) -> sqlite3.Row | None:
        return self._connect().execute(sql, args).fetchone()

    def migrate(self) -> int:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        conn = self._connect()
        conn.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        row = conn.execute("SELECT value FROM meta WHERE key='schema'").fetchone()
        version = int(row["value"]) if row else 0
        if version > len(MIGRATIONS):
            raise RuntimeError(f"Database schema {version} is newer than this server ({len(MIGRATIONS)})")
        for number in range(version + 1, len(MIGRATIONS) + 1):
            with self.tx() as tx:
                for statement in MIGRATIONS[number - 1].split(";"):
                    if statement.strip():
                        tx.execute(statement)
                tx.execute("INSERT INTO meta(key, value) VALUES('schema', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(number),))
        return len(MIGRATIONS)
