# CLI сервера парка: serve, init, admin add|passwd|enable|disable|list, cert, health

import argparse
import asyncio
import getpass
import ipaddress
import logging
import os
import shutil
import sys
import urllib.request
from pathlib import Path

from monitor import audit, auth, ca, config
from monitor.db import Database, now_ms

DOMAIN_CHARS = set("abcdefghijklmnopqrstuvwxyz0123456789-.")
# Файлы первичной настройки в порядке переноса: server.json последним — по нему сервер считается настроенным
INIT_FILES = (ca.CA_KEY, ca.CA_PEM, ca.SERVER_KEY, ca.SERVER_PEM, "monitor.db", "server.json")


def read_password(stdin: bool) -> str:
    if stdin:
        return sys.stdin.readline().rstrip("\r\n")
    first = getpass.getpass("Password: ")
    if first != getpass.getpass("Repeat password: "):
        raise SystemExit("Passwords do not match")
    return first


def check_domain(domain: str) -> str:
    domain = domain.strip().lower().rstrip(".")
    if domain and (set(domain) - DOMAIN_CHARS or ".." in domain or domain.startswith(("-", ".")) or "." not in domain):
        raise SystemExit(f"Bad domain: {domain}")
    return domain


def finish_init(data: Path, stage: Path) -> None:
    # Перенос подготовленного поколения: файлы, которых ещё нет, из .init; server.json последним
    for name in INIT_FILES:
        if (stage / name).exists():
            os.replace(stage / name, data / name)
    shutil.rmtree(stage, ignore_errors=True)


def cmd_init(args) -> None:
    settings = config.load()
    data = settings.data_dir
    stage = data / ".init"
    if (data / "server.json").exists():
        raise SystemExit(f"Already initialised: {data}")
    data.mkdir(parents=True, exist_ok=True)
    # Одна настройка за раз: второй запуск не трогает чужой .init
    try:
        lock = os.open(data / ".init.lock", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise SystemExit(f"Another init is running or was interrupted: remove {data / '.init.lock'} after checking")
    try:
        if (stage / "READY").exists():
            # Прерванный перенос подготовленного поколения: доделывается тем же поколением, без нового УЦ
            finish_init(data, stage)
            print(f"Interrupted initialisation of {data} completed")
            return
        present = [name for name in INIT_FILES if (data / name).exists()]
        if present:
            raise SystemExit(f"{data} already holds server files ({', '.join(present)}) without server.json: "
                             "restore server.json from a backup instead of initialising again")
        init_into(args, data, stage, settings)
    finally:
        os.close(lock)
        os.unlink(data / ".init.lock")


def init_into(args, data: Path, stage: Path, settings) -> None:
    # Всё проверяется до первой записи
    domain = check_domain(args.domain or "")
    try:
        ips = [str(ipaddress.ip_address(ip)) for ip in args.ip or []]
        ca.check_names(domain, ips)
        auth.validate_login(args.admin)
    except (ValueError, auth.AdminError) as error:
        raise SystemExit(str(error))
    password = read_password(args.password_stdin)
    try:
        auth.validate_password(password)
    except auth.AdminError as error:
        raise SystemExit(str(error))
    os.chmod(data, 0o700)
    # Сборка во временном каталоге: прерванная настройка не оставляет полуготового сервера
    shutil.rmtree(stage, ignore_errors=True)
    stage.mkdir(mode=0o700)
    ca.create_ca(stage, domain or ips[0])
    ca.issue_server(stage, domain, ips)
    db = Database(stage / "monitor.db")
    db.migrate()
    auth.add_admin(db, args.admin, args.name or "", password, actor=audit.CONSOLE)
    # Журнал WAL — в основной файл: переносится только monitor.db
    db.query("PRAGMA wal_checkpoint(TRUNCATE)")
    db.close()
    config.write_server(stage, {"domain": domain, "ips": ips, "created_at": now_ms()})
    # Метка готовности: прерванный дальше перенос доделает следующий init этим же поколением
    (stage / "READY").write_bytes(b"")
    finish_init(data, stage)
    print(f"Initialised {data}")
    print(f"Root certificate for machines and browsers: {data / ca.CA_PEM}")
    print(f"Server certificate sha256: {ca.fingerprint(data / ca.SERVER_PEM)}")


def admin_db() -> Database:
    settings = config.load()
    if not (settings.data_dir / "server.json").exists():
        raise SystemExit("Server is not initialised")
    db = Database(settings.db_path)
    db.migrate()
    return db


def cmd_admin(args) -> None:
    db = admin_db()
    if args.action == "list":
        for admin in auth.list_admins(db):
            print(f"{admin['login']}\t{admin['name']}\t{'disabled' if admin['disabled'] else 'active'}")
        return
    try:
        if args.action == "add":
            auth.add_admin(db, args.login, args.name or "", read_password(args.password_stdin), actor=audit.CONSOLE)
        else:
            found = auth.find_admin(db, args.login)
            if not found:
                raise SystemExit(f"No admin {args.login}")
            if args.action == "passwd":
                auth.update_admin(db, found["id"], password=read_password(args.password_stdin), actor=audit.CONSOLE)
            else:
                auth.update_admin(db, found["id"], disabled=args.action == "disable", actor=audit.CONSOLE)
    except auth.AdminError as error:
        raise SystemExit(str(error))
    print("OK")


def cmd_cert(args) -> None:
    settings = config.load()
    data = settings.data_dir
    # Сначала проверяются все входные пары, затем изменения; итог сообщается по каждому действию
    checked = {}
    try:
        for role in ("portal", "agents"):
            files = getattr(args, role)
            if files:
                checked[role] = ca.check_custom(Path(files[0]), Path(files[1]))
    except Exception as error:
        raise SystemExit(f"Nothing was changed: {error}")
    done = []
    try:
        if args.renew:
            ca.issue_server(data, settings.domain, settings.ips)
            done.append("own CA certificate reissued")
        for role, (chain, key_pem) in checked.items():
            ca.install_custom(data, role, chain, key_pem)
            done.append(f"{role} certificate installed")
    except Exception as error:
        raise SystemExit(f"Failed after: {', '.join(done) or 'no changes'}; error: {error}")
    print("OK: " + ", ".join(done or ["nothing to do"]) + "; the server picks changes up within an hour or on restart")


def cmd_health(args) -> None:
    port = config.load().internal_port
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/internal/health", timeout=3) as response:
            sys.exit(0 if response.status == 200 else 1)
    except OSError:
        sys.exit(1)


def cmd_serve(args) -> None:
    from monitor.server import Monitor
    asyncio.run(Monitor(config.load()).run())


def main() -> None:
    logging.basicConfig(level=os.environ.get("MONITOR_LOG", "INFO").upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    parser = argparse.ArgumentParser(prog="monitor", description="RJD fleet server")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("serve", help="run the server")
    init = sub.add_parser("init", help="create CA, server certificate and the first admin")
    init.add_argument("--domain", help="server domain; machines open on <name>.<domain>")
    init.add_argument("--ip", action="append", help="server IP address for the certificate (repeatable)")
    init.add_argument("--admin", required=True, help="first admin login")
    init.add_argument("--name", help="first admin name")
    init.add_argument("--password-stdin", action="store_true", help="read the password from stdin")
    admin = sub.add_parser("admin", help="manage admins")
    admin.add_argument("action", choices=["add", "passwd", "enable", "disable", "list"])
    admin.add_argument("login", nargs="?")
    admin.add_argument("--name")
    admin.add_argument("--password-stdin", action="store_true")
    cert = sub.add_parser("cert", help="replace or renew certificates")
    cert.add_argument("--portal", nargs=2, metavar=("CERT", "KEY"), help="customer certificate for the portal port")
    cert.add_argument("--agents", nargs=2, metavar=("CERT", "KEY"), help="public certificate for the agent port")
    cert.add_argument("--renew", action="store_true", help="reissue the certificate of the own CA now")
    sub.add_parser("health", help="exit 0 when the portal answers")
    args = parser.parse_args()
    if args.command == "admin" and args.action != "list" and not args.login:
        parser.error("login is required")
    {"init": cmd_init, "admin": cmd_admin, "cert": cmd_cert, "health": cmd_health}.get(args.command, cmd_serve)(args)


if __name__ == "__main__":
    main()
