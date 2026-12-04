# B1: вход, блокировка, администраторы, журнал, 401 без входа, CSRF, порт агентов, режим с доменом, CLI и сертификаты,
# входной прокси (cookie, Host, Set-Cookie, WebSocket, потоковая загрузка, keep-alive, конвейер, ранний ответ, сроки)

import asyncio
import datetime
import functools
import hashlib
import json
import os
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import httpx
import uvicorn
import websockets
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from cryptography.x509.oid import NameOID
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

from monitor import auth, ca, config  # noqa: E402
from monitor import front as front_module  # noqa: E402
from monitor.db import Database, now_ms  # noqa: E402
from monitor.front import Front  # noqa: E402

PASSWORD = "first-admin-pass-1"
INDEX = "<!doctype html><title>portal</title><div id=root></div>"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def env_for(data: Path, static: Path, ports: dict) -> dict:
    return {**os.environ, "MONITOR_DATA": str(data), "MONITOR_STATIC": str(static), "MONITOR_BIND": "127.0.0.1",
            "MONITOR_AGENTS_PORT": str(ports["agents"]), "MONITOR_PORTAL_PORT": str(ports["portal"]),
            "MONITOR_INTERNAL_PORT": str(ports["internal"]), "MONITOR_MACHINES_PORT": str(ports.get("machines", 4)),
            "PYTHONPATH": str(BACKEND), "MONITOR_LOG": "WARNING"}


def cli(env: dict, *args: str, stdin: str = "") -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-m", "monitor", *args], cwd=BACKEND, env=env, input=stdin,
                          capture_output=True, text=True, timeout=60)


def start(env: dict) -> subprocess.Popen:
    # Журнал сервера — в файл: непрочитанный канал заполняется и останавливает процесс
    log = open(Path(env["MONITOR_DATA"]).parent / (Path(env["MONITOR_DATA"]).name + ".log"), "w", encoding="utf-8")
    proc = subprocess.Popen([sys.executable, "-m", "monitor", "serve"], cwd=BACKEND, env=env,
                            stdout=log, stderr=subprocess.STDOUT, text=True)
    url = f"http://127.0.0.1:{env['MONITOR_INTERNAL_PORT']}/internal/health"
    for _ in range(100):
        if proc.poll() is not None:
            raise AssertionError(f"server exited: {Path(log.name).read_text(encoding='utf-8')}")
        try:
            if httpx.get(url, timeout=1).status_code == 200:
                return proc
        except httpx.HTTPError:
            pass
        time.sleep(0.2)
    proc.kill()
    raise AssertionError("server did not start")


def stop(proc: subprocess.Popen) -> None:
    proc.terminate()
    try:
        proc.wait(10)
    except subprocess.TimeoutExpired:
        proc.kill()


def instance(root: Path, name: str, *init_args: str) -> tuple[dict, dict]:
    data, static = root / name, root / f"{name}-static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_text(INDEX, encoding="utf-8")
    (static / "assets" / "app.js").write_text("console.log(1)", encoding="utf-8")
    ports = {"agents": free_port(), "portal": free_port(), "internal": free_port(), "machines": free_port()}
    env = env_for(data, static, ports)
    done = cli(env, "init", *init_args, "--admin", "admin", "--name", "Первый", "--password-stdin", stdin=PASSWORD + "\n")
    assert done.returncode == 0, done.stdout + done.stderr
    return env, ports


def raw(port: int, payload: bytes, wait: float = 3.0, tls: str = "") -> bytes:
    # Сырые байты в порт и всё, что пришло в ответ за wait секунд или до закрытия
    sock = socket.create_connection(("127.0.0.1", port), 5)
    if tls:
        sock = ssl.create_default_context(cafile=tls).wrap_socket(sock, server_hostname="127.0.0.1")
    sock.sendall(payload)
    sock.settimeout(wait)
    chunks = []
    try:
        while True:
            data = sock.recv(65536)
            if not data:
                break
            chunks.append(data)
    except (socket.timeout, ConnectionError):
        pass
    sock.close()
    return b"".join(chunks)


def check_cli(root: Path) -> None:
    env, _ = instance(root, "cli", "--ip", "127.0.0.1")
    data = Path(env["MONITOR_DATA"])
    again = cli(env, "init", "--ip", "127.0.0.1", "--admin", "x", "--password-stdin", stdin=PASSWORD + "\n")
    assert again.returncode != 0 and "Already initialised" in again.stderr, again.stderr
    assert cli(env, "admin", "add", "ops", "--name", "Дежурный", "--password-stdin", stdin="ops-password-12\n").returncode == 0
    short = cli(env, "admin", "add", "short", "--password-stdin", stdin="short\n")
    assert short.returncode != 0 and "at least 12" in short.stderr
    # Смена пароля не включает отключённую учётную запись; включение — отдельной командой
    assert cli(env, "admin", "disable", "ops").returncode == 0
    assert cli(env, "admin", "passwd", "ops", "--password-stdin", stdin="ops-password-13\n").returncode == 0
    assert "ops\tДежурный\tdisabled" in cli(env, "admin", "list").stdout
    assert cli(env, "admin", "enable", "ops").returncode == 0
    assert "ops\tДежурный\tactive" in cli(env, "admin", "list").stdout
    with sqlite3.connect(data / "monitor.db") as db:
        rows = db.execute("SELECT actor, action, details_json FROM audit ORDER BY id").fetchall()
    assert [r[1] for r in rows] == ["admin_add", "admin_add", "admin_change", "admin_change", "admin_change"], rows
    assert all(r[0] == "консоль сервера" for r in rows) and not any("ops-password" in r[2] for r in rows), rows
    # Длинное верное имя: CN короткий, имя целиком в SAN
    long_domain = ("a" * 60 + ".") * 3 + "example.ru"
    env2, _ = instance(root, "long", "--domain", long_domain)
    cert = ca.leaf(Path(env2["MONITOR_DATA"]) / ca.SERVER_PEM)
    assert long_domain in cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.DNSName)
    # Недособранный .init без метки готовности пересобирается; файл сервера без server.json — отказ без замены
    data3, static3 = root / "resume", root / "resume-static"
    (data3 / ".init").mkdir(parents=True)
    (data3 / ".init" / "ca.key").write_bytes(b"partial")
    static3.mkdir()
    env3 = env_for(data3, static3, {"agents": 1, "portal": 2, "internal": 3})
    done = cli(env3, "init", "--ip", "127.0.0.1", "--admin", "admin", "--password-stdin", stdin=PASSWORD + "\n")
    assert done.returncode == 0 and (data3 / "server.json").exists() and not (data3 / ".init").exists(), done.stderr
    data5 = root / "stray"
    data5.mkdir()
    (data5 / "ca.key").write_bytes(b"keep")
    stray = cli(env_for(data5, static3, {"agents": 1, "portal": 2, "internal": 3}), "init", "--ip", "127.0.0.1",
                "--admin", "admin", "--password-stdin", stdin=PASSWORD + "\n")
    assert stray.returncode != 0 and (data5 / "ca.key").read_bytes() == b"keep", stray.stderr
    # Неверное имя отклоняется до записи
    data4 = root / "bad"
    bad = cli(env_for(data4, static3, {"agents": 1, "portal": 2, "internal": 3}), "init", "--domain", "a" * 64 + ".ru",
              "--admin", "admin", "--password-stdin", stdin=PASSWORD + "\n")
    assert bad.returncode != 0 and not (data4 / "ca.key").exists(), bad.stderr
    # Сертификат заказчика Ed25519: верная пара ставится, чужой ключ — отказ без замены
    key = ed25519.Ed25519PrivateKey.generate()
    other = ed25519.Ed25519PrivateKey.generate()
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "portal.example.ru")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(1).not_valid_before(now).not_valid_after(now + datetime.timedelta(days=30)).sign(key, None))
    pem = lambda k: k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())  # noqa: E731
    (root / "c.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (root / "k.pem").write_bytes(pem(key))
    (root / "o.pem").write_bytes(pem(other))
    wrong = cli(env, "cert", "--portal", str(root / "c.pem"), str(root / "o.pem"))
    assert wrong.returncode != 0 and "Nothing was changed" in wrong.stderr and not (data / "portal-custom.json").exists(), wrong.stderr
    good = cli(env, "cert", "--portal", str(root / "c.pem"), str(root / "k.pem"))
    assert good.returncode == 0 and (data / "portal-custom.json").exists(), good.stderr
    cert_path, key_path = ca.pair(data, "portal")
    assert cert_path.parent.name.startswith("portal-") and cert_path.read_bytes() == (root / "c.pem").read_bytes()
    before = ca.pair_digest(cert_path, key_path)
    # Та же пара заново — новое поколение, прежнее удалено; отпечаток пары тот же
    assert cli(env, "cert", "--portal", str(root / "c.pem"), str(root / "k.pem")).returncode == 0
    assert ca.pair_digest(*ca.pair(data, "portal")) == before and len(list((data / "certs").glob("portal-*"))) == 1
    (data / "portal-custom.json").unlink()
    # Пропавший ключ сервера при свежем сертификате: перевыпуск при старте
    (data / ca.SERVER_KEY).unlink()
    assert ca.server_problem(data, "", ["127.0.0.1"]) == "no server key"
    assert ca.renew_if_needed(data, "", ["127.0.0.1"]) and ca.server_problem(data, "", ["127.0.0.1"]) is None
    # Ключ УЦ не от этого сертификата: продление невозможно и об этом сказано, рабочие файлы не тронуты
    good_key = (data / ca.CA_KEY).read_bytes()
    (data / ca.CA_KEY).write_bytes(pem(ed25519.Ed25519PrivateKey.generate()))
    assert "does not match" in (ca.ca_problem(data) or "")
    assert not ca.renew_if_needed(data, "other.example.ru", ["127.0.0.1"])
    (data / ca.CA_KEY).write_bytes(good_key)
    assert ca.ca_problem(data) is None
    # Потерян server.json, а база и УЦ на месте: init отказывает и ничего не заменяет
    fp = ca.fingerprint(data / ca.CA_PEM)
    (data / "server.json").rename(data / "server.json.bak")
    lost = cli(env, "init", "--ip", "127.0.0.1", "--admin", "x", "--password-stdin", stdin=PASSWORD + "\n")
    assert lost.returncode != 0 and "already holds server files" in lost.stderr, lost.stderr
    assert ca.fingerprint(data / ca.CA_PEM) == fp and "ops" in cli_list(data)
    (data / "server.json.bak").rename(data / "server.json")
    # Второй init при действующей блокировке не трогает каталог
    (data / ".init.lock").write_bytes(b"")
    (data / "server.json").rename(data / "server.json.bak")
    busy = cli(env, "init", "--ip", "127.0.0.1", "--admin", "x", "--password-stdin", stdin=PASSWORD + "\n")
    assert busy.returncode != 0 and "Another init" in busy.stderr, busy.stderr
    (data / ".init.lock").unlink()
    (data / "server.json.bak").rename(data / "server.json")


def cli_list(data: Path) -> str:
    with sqlite3.connect(data / "monitor.db") as db:
        return " ".join(row[0] for row in db.execute("SELECT login FROM admins"))


def check_resume(root: Path) -> None:
    # Перенос подготовленного поколения прервался: следующий init доделывает его тем же УЦ
    env, _ = instance(root, "resume2", "--ip", "127.0.0.1")
    data = Path(env["MONITOR_DATA"])
    stage = data / ".init"
    stage.mkdir()
    for name in ("monitor.db", "server.json"):
        (data / name).rename(stage / name)
    (stage / "READY").write_bytes(b"")
    fp = ca.fingerprint(data / ca.CA_PEM)
    done = cli(env, "init", "--ip", "127.0.0.1", "--admin", "y", "--password-stdin", stdin=PASSWORD + "\n")
    assert done.returncode == 0 and "completed" in done.stdout, done.stdout + done.stderr
    assert ca.fingerprint(data / ca.CA_PEM) == fp and "admin" in cli_list(data) and not stage.exists()


def check_server(root: Path) -> None:
    env, ports = instance(root, "plain", "--ip", "127.0.0.1")
    data = Path(env["MONITOR_DATA"])
    assert cli(env, "admin", "add", "ops", "--name", "Дежурный", "--password-stdin", stdin="ops-password-12\n").returncode == 0
    proc = start(env)
    base = f"https://127.0.0.1:{ports['portal']}"
    cafile = str(data / "ca.pem")
    try:
        with httpx.Client(base_url=base, verify=cafile, follow_redirects=False, headers={"origin": base}) as c:
            # Без входа: форма входа и её статика, всё остальное — 401, 404 или перенаправление на вход
            page = c.get("/")
            assert page.status_code == 200 and "portal" in page.text and page.headers["x-frame-options"] == "DENY"
            for path in ("/machines", "/machines/5?open=failed", "/login?next=x"):
                assert c.get(path, headers={"accept": "text/html"}).text == INDEX, path
            # Порт портала машины не отдаёт: и с выбранной машиной корень и любой путь — портал
            for path in ("/", "/translation", "/auth/policy", "/api/remote/ice"):
                assert c.get(path, headers={"cookie": "monitor_machine=1", "accept": "text/html"}).text == INDEX, path
            assert c.post("/machines", json={}).status_code == 405
            # Прежние адреса страниц /_monitor/… — в корень с тем же запросом
            for old, new in (("/_monitor", "/"), ("/_monitor/", "/"), ("/_monitor/machines/5?open=failed", "/machines/5?open=failed"),
                             ("/_monitor?x=1", "/?x=1")):
                moved = c.get(old, headers={"accept": "text/html"})
                assert moved.status_code == 302 and moved.headers["location"] == new, (old, moved.headers)
            assert c.get("/_monitor/assets/app.js").headers["cache-control"].startswith("public")
            for path in ("/_monitor/api/me", "/_monitor/api/admins", "/_monitor/api/audit"):
                assert c.get(path).status_code == 401, path
            for path in ("/_monitor/api/docs", "/_monitor/api/openapi.json", "/_monitor/api/health", "/_monitor/api/%68ealth"):
                assert c.get(path).status_code == 404, path
            assert c.get("/internal/health").text == INDEX, "internal health is not reachable outside"
            assert httpx.get(f"http://127.0.0.1:{ports['internal']}/internal/health").status_code == 200
            assert c.post("/_monitor/api/logout").status_code == 401
            mbase = f"https://127.0.0.1:{ports['machines']}"
            with httpx.Client(base_url=mbase, verify=cafile, follow_redirects=False, headers={"origin": mbase}) as m:
                # Порт машин без входа и без выбора машины — на портал
                page = m.get("/", headers={"accept": "text/html"})
                assert page.status_code == 302 and page.headers["location"] == base + "/", page.headers
                api_bare = m.get("/auth/policy")
                assert api_bare.status_code == 401 and api_bare.headers["x-monitor-portal"] == base + "/login", api_bare.headers
                assert m.get("/translation", headers={"cookie": "monitor_machine=1", "accept": "application/json"}).status_code == 401
                # Переход на страницу машины — вход на портале с возвратом на порт машин
                html = m.get("/translation?x=1", headers={"cookie": "monitor_machine=1", "accept": "text/html"})
                back = f"https%3A%2F%2F127.0.0.1%3A{ports['machines']}%2Ftranslation%3Fx%3D1"
                assert html.status_code == 302 and html.headers["location"] == f"{base}/login?next={back}", html.headers
                # Портал с порта машин не отдаётся: страница — переходом на порт портала, API, SSH и файлы — 404
                moved = m.get("/_monitor/machines?x=1", headers={"accept": "text/html"})
                assert moved.status_code == 302 and moved.headers["location"] == base + "/machines?x=1", moved.headers
                for path in ("/_monitor/api/me", "/_monitor/ssh/m1/key/events", "/_monitor/assets/app.js"):
                    assert m.get(path).status_code == 404, path
            for path in ("/_monitor/%2e%2e/monitor.db", "/_monitor/..%2fplain/monitor.db", "/_monitor/%2e%2e/%2e%2e/plain/ca.key",
                         "/%2e%2e/monitor.db", "/..%2f_monitor/api/admins"):
                escaped = c.get(path)
                assert escaped.status_code in (200, 302, 404) and (escaped.status_code != 200 or escaped.text == INDEX), (path, escaped.text[:80])
            # Адрес клиента берётся у соединения, присланный заголовок не действует
            assert c.post("/_monitor/api/login", json={"login": "nobody", "password": "x"}, headers={"x-monitor-client-ip": "9.9.9.9"}).status_code == 401
            with sqlite3.connect(data / "monitor.db") as db:
                assert db.execute("SELECT ip FROM login_attempts WHERE login='nobody'").fetchone()[0] != "9.9.9.9"
            # Пять неудач подряд — блокировка на 5 минут, и верный пароль в это время тоже не проходит
            for attempt in range(4):
                assert c.post("/_monitor/api/login", json={"login": "admin", "password": "wrong-wrong"}).status_code == 401
            locked = c.post("/_monitor/api/login", json={"login": "admin", "password": "wrong-wrong"})
            assert locked.status_code == 429 and 290 <= locked.json()["retry_after"] <= 300, locked.text
            assert c.post("/_monitor/api/login", json={"login": "admin", "password": PASSWORD}).status_code == 429
            # Другой логин с того же адреса не заблокирован
            ok = c.post("/_monitor/api/login", json={"login": "ops", "password": "ops-password-12"})
            assert ok.status_code == 200, ok.text
            cookie = ok.headers["set-cookie"].lower()
            assert all(part in cookie for part in ("monitor_session=", "httponly", "secure", "samesite=strict", "path=/")), cookie
            assert "domain=" not in cookie
            me = c.get("/_monitor/api/me").json()
            assert me["admin"]["login"] == "ops" and me["domain"] == "" and me["machines_port"] == ports["machines"], me
            # Тело запроса кусками (chunked) проходит прокси
            chunked = c.post("/_monitor/api/login", content=iter([b'{"login": "ops", ', b'"password": "bad-password-1"}']),
                             headers={"content-type": "application/json"})
            assert chunked.status_code == 401, chunked.text
            # Запись только со страниц портала: чужой origin, соседний сайт, тело не JSON
            foreign = {"origin": "https://m1.monitor.test:18443"}
            body = {"login": "csrf", "name": "", "password": "csrf-password-1"}
            assert c.post("/_monitor/api/admins", json=body, headers=foreign).status_code == 403
            assert c.post("/_monitor/api/admins", json=body, headers={"sec-fetch-site": "same-site"}).status_code == 403
            assert c.post("/_monitor/api/admins", content=b'{"login": "csrf", "password": "csrf-password-1"}').status_code == 403
            assert c.post("/_monitor/api/logout", headers=foreign).status_code == 403
            # Без Origin запись не принимается совсем
            bare = httpx.post(base + "/_monitor/api/admins", json=body, verify=cafile, cookies=c.cookies)
            assert bare.status_code == 403, bare.text
            assert httpx.post(base + "/_monitor/api/logout", verify=cafile, cookies=c.cookies).status_code == 403
            # Слишком большое chunked-тело у изменяющей ручки: 413 и сессия цела
            big_logout = c.post("/_monitor/api/logout", content=iter([b" " * 40000, b" " * 40000]), headers={"content-type": "application/json"})
            assert big_logout.status_code == 413, big_logout.status_code
            assert c.get("/_monitor/api/me").status_code == 200
            assert "csrf" not in [a["login"] for a in c.get("/_monitor/api/admins").json()["admins"]]
            same = {"origin": base, "sec-fetch-site": "same-origin"}
            # Большое тело к API портала отсекается до разбора
            assert c.post("/_monitor/api/login", content=b"{" + b" " * 70000 + b"}", headers={"content-type": "application/json"}).status_code == 413
            big = c.post("/_monitor/api/login", content=iter([b"{" + b" " * 40000, b" " * 40000 + b"}"]), headers={"content-type": "application/json"})
            assert big.status_code == 413
            # Администраторы
            mine_pw = {"confirm": "ops-password-12"}
            assert c.post("/_monitor/api/admins", json={"login": "a.b", "name": "", "password": "short", **mine_pw}, headers=same).status_code == 400
            # Новая учётная запись — только с паролем того, кто её создаёт (B4R2-02)
            petrov_body = {"login": "a.petrov", "name": "Петров", "password": "petrov-password1"}
            assert c.post("/_monitor/api/admins", json=petrov_body, headers=same).status_code == 422
            wrong = c.post("/_monitor/api/admins", json={**petrov_body, "confirm": "not-my-password"}, headers=same)
            assert wrong.status_code == 403 and wrong.json()["detail"] == "wrong", wrong.text
            created = c.post("/_monitor/api/admins", json={**petrov_body, **mine_pw}, headers=same)
            assert created.status_code == 200, created.text
            petrov = created.json()["admin"]["id"]
            assert c.post("/_monitor/api/admins", json={"login": "a.petrov", "name": "", "password": "petrov-password1", **mine_pw}).status_code == 400
            admins = {a["login"]: a for a in c.get("/_monitor/api/admins").json()["admins"]}
            assert set(admins) == {"admin", "ops", "a.petrov"} and admins["admin"]["last_login_at"] is None
            mine = admins["ops"]["id"]
            # Изменение и удаление — с временем создания учётной записи (B3): без него — 422, с чужим — 404
            mine_at, petrov_at = admins["ops"]["created_at"], admins["a.petrov"]["created_at"]
            assert c.patch(f"/_monitor/api/admins/{petrov}", json={"name": "x"}).status_code == 422
            assert c.delete(f"/_monitor/api/admins/{petrov}").status_code == 422
            assert c.patch(f"/_monitor/api/admins/{petrov}", json={"name": "x", "created_at": petrov_at + 1}).status_code == 404
            assert c.patch(f"/_monitor/api/admins/{mine}", json={"disabled": True, "created_at": mine_at}).status_code == 400
            assert c.delete(f"/_monitor/api/admins/{mine}?created_at={mine_at}").status_code == 400
            with httpx.Client(base_url=base, verify=cafile, headers={"origin": base}) as other:
                assert other.post("/_monitor/api/login", json={"login": "a.petrov", "password": "petrov-password1"}).status_code == 200
                assert other.get("/_monitor/api/me").status_code == 200
                # Новый пароль — только с паролем того, кто меняет; закрывает сессии владельца
                no_confirm = c.patch(f"/_monitor/api/admins/{petrov}", json={"password": "petrov-password2", "created_at": petrov_at})
                assert no_confirm.status_code == 403 and other.get("/_monitor/api/me").status_code == 200, no_confirm.text
                assert c.patch(f"/_monitor/api/admins/{petrov}", json={"password": "petrov-password2", "name": "Петров А.", "created_at": petrov_at,
                                                                         **mine_pw}).status_code == 200
                assert other.get("/_monitor/api/me").status_code == 401
            assert c.delete(f"/_monitor/api/admins/{petrov}?created_at={petrov_at}").status_code == 200
            assert c.delete(f"/_monitor/api/admins/{petrov}?created_at={petrov_at}").status_code == 404
            # Журнал действий
            items = c.get("/_monitor/api/audit").json()["items"]
            for action in ("login_locked", "login", "admin_add", "admin_change", "admin_delete"):
                assert action in [i["action"] for i in items], items
            locked_item = next(i for i in items if i["action"] == "login_locked")
            assert locked_item["server"] and locked_item["actor"] == "сервер"
            # Выход: та же cookie больше не действует
            stale = c.cookies.get("monitor_session")
            assert c.post("/_monitor/api/logout").status_code == 200
            assert httpx.get(base + "/_monitor/api/me", verify=cafile, cookies={"monitor_session": stale}).status_code == 401
            assert "logout" in [r["action"] for r in Database(data / "monitor.db").query("SELECT action FROM audit")]
            # Сессия старше срока не принимается
            assert c.post("/_monitor/api/login", json={"login": "ops", "password": "ops-password-12"}).status_code == 200
            with sqlite3.connect(data / "monitor.db") as db:
                db.execute("UPDATE sessions SET expires_at=0")
            assert c.get("/_monitor/api/me").status_code == 401
        # Нарушения формы запроса: абсолютная цель и два описания длины тела — 400 и закрытие
        port = ports["portal"]
        answer = raw(port, b"GET https://evil.test/_monitor/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", tls=cafile)
        assert answer.startswith(b"HTTP/1.1 400"), answer[:80]
        answer = raw(port, b"POST /_monitor/api/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n", tls=cafile)
        assert answer.startswith(b"HTTP/1.1 400"), answer[:80]
        # Конвейер: портал, местное перенаправление прежнего адреса, снова портал — три ответа на одном соединении
        answer = raw(port, b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\nGET /_monitor/ HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/html\r\n\r\n"
                           b"GET /_monitor/assets/app.js HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", tls=cafile)
        assert answer.count(b"HTTP/1.1 200") == 2 and answer.count(b"HTTP/1.1 302") == 1, answer[:300]
        # Местный ответ на HEAD без тела, следующий запрос того же соединения обслужен (порт машин)
        answer = raw(ports["machines"], b"HEAD /x HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: monitor_machine=1\r\n\r\n"
                                        b"GET /_monitor/api/me HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", tls=cafile)
        first, _, rest = answer.partition(b"HTTP/1.1 404")
        assert first.startswith(b"HTTP/1.1 401") and rest and b"Login to the fleet" not in first, answer[:300]
        answer = raw(port, b"GET /_monitor/#x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", tls=cafile)
        assert answer.startswith(b"HTTP/1.1 400"), answer[:80]
        # Ожидание 100-continue на отклонённом маршруте: окончательный ответ сразу, без тела — на обоих портах
        answer = raw(ports["machines"], b"POST /x HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: monitor_machine=1\r\nContent-Length: 1000000\r\n"
                                        b"Expect: 100-continue\r\n\r\n", wait=2, tls=cafile)
        assert answer.startswith(b"HTTP/1.1 401"), answer[:80]
        answer = raw(port, b"POST /x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1000000\r\nExpect: 100-continue\r\n\r\n", wait=2, tls=cafile)
        assert answer.startswith(b"HTTP/1.1 405"), answer[:80]
        # Порт агентов: только /agent; без протокола туннеля соединение закрывается
        context = ssl.create_default_context(cafile=cafile)
        assert httpx.get(f"https://127.0.0.1:{ports['agents']}/other", verify=cafile).status_code == 404

        async def agent():
            # Порт агентов начинает протокол туннеля: hello с отпечатком сертификата, который агент видит в TLS
            async with websockets.connect(f"wss://127.0.0.1:{ports['agents']}/agent", ssl=context) as ws:
                frame = await asyncio.wait_for(ws.recv(), 5)
                return json.loads(frame[6:])
        hello = asyncio.run(agent())
        assert hello["t"] == "hello" and hello["server_fp"] == ca.fingerprint(data / ca.SERVER_PEM), hello
        # Публичные УЦ собственный сертификат сервера не подтверждают
        try:
            httpx.get(base + "/_monitor/", verify=ssl.create_default_context())
            raise AssertionError("public CAs must not trust the own CA")
        except httpx.ConnectError:
            pass
    finally:
        stop(proc)


def check_domain(root: Path) -> None:
    env, ports = instance(root, "domain", "--domain", "monitor.test", "--ip", "127.0.0.1")
    data = Path(env["MONITOR_DATA"])
    proc = start(env)
    base = f"https://127.0.0.1:{ports['portal']}"
    port = ports["portal"]
    try:
        with httpx.Client(base_url=base, verify=str(data / "ca.pem"), follow_redirects=False, headers={"origin": f"https://monitor.test:{port}"}) as c:
            assert c.get("/", headers={"host": f"monitor.test:{port}"}).text == INDEX
            old = c.get("/_monitor/admins", headers={"host": f"monitor.test:{port}", "accept": "text/html"})
            assert old.status_code == 302 and old.headers["location"] == "/admins", old.headers
            # Неверный Host — 400
            for bad in (f"monitor.test:x{port}", "bad_label.monitor.test", f"monitor.test:{port}:1", "[::1"):
                assert c.get("/", headers={"host": bad}).status_code == 400, bad
            # Портал на поддомене машины не отдаётся: это другой сайт
            moved = c.get("/_monitor/admins", headers={"host": f"m1.monitor.test:{port}"})
            assert moved.status_code == 302 and moved.headers["location"] == f"https://monitor.test:{port}/admins"
            # Чужое имя или IP — на домен: cookie домена на другом адресе браузер не примет
            by_ip = c.get("/_monitor/", headers={"host": f"127.0.0.1:{port}"})
            assert by_ip.status_code == 302 and by_ip.headers["location"] == f"https://monitor.test:{port}/", by_ip.headers
            by_ip = c.get("/machines", headers={"host": f"127.0.0.1:{port}"})
            assert by_ip.status_code == 302 and by_ip.headers["location"] == f"https://monitor.test:{port}/machines", by_ip.headers
            # На самом домене cookie выбора машины не действует: любой путь — портал
            pick = c.get("/translation", headers={"host": f"monitor.test:{port}", "cookie": "monitor_machine=1"})
            assert pick.status_code == 200 and pick.text == INDEX, pick.status_code
            # С доменом отдельного порта машин нет
            try:
                socket.create_connection(("127.0.0.1", ports["machines"]), 1).close()
                raise AssertionError("machines port must not listen with a domain")
            except ConnectionRefusedError:
                pass
            page = c.get("/kzt", headers={"host": f"m1.monitor.test:{port}", "accept": "text/html"})
            assert page.status_code == 302, page.text
            assert page.headers["location"] == f"https://monitor.test:{port}/login?next=https%3A%2F%2Fm1.monitor.test%3A{port}%2Fkzt"
            assert c.get("/x", headers={"host": f"a.b.monitor.test:{port}"}).status_code == 404
            ok = c.post("/_monitor/api/login", json={"login": "admin", "password": PASSWORD}, headers={"host": f"monitor.test:{port}"})
            assert ok.status_code == 200 and "domain=.monitor.test" in ok.headers["set-cookie"].lower(), ok.headers
            token = ok.headers["set-cookie"].split(";", 1)[0].split("=", 1)[1]
            # Страница машины на соседнем поддомене не может создать администратора портала
            csrf = c.post("/_monitor/api/admins", json={"login": "evil", "name": "", "password": "evil-password-1"},
                          headers={"host": f"monitor.test:{port}", "cookie": f"monitor_session={token}", "origin": f"https://m1.monitor.test:{port}"})
            assert csrf.status_code == 403, csrf.text
            # Со входом, но без машины с таким адресом: запрос API — 409 с адресом списка машин, переход — на список
            missing = c.get("/kzt", headers={"host": f"m1.monitor.test:{port}", "cookie": f"monitor_session={token}"})
            assert missing.status_code == 409 and missing.headers["x-monitor-portal"] == f"https://monitor.test:{port}/machines", \
                (missing.status_code, missing.headers)
            missing = c.get("/kzt", headers={"host": f"m1.monitor.test:{port}", "cookie": f"monitor_session={token}", "accept": "text/html"})
            assert missing.status_code == 302 and missing.headers["location"] == f"https://monitor.test:{port}/machines", missing.headers
    finally:
        stop(proc)


def check_auth_races(root: Path) -> None:
    db = Database(root / "races.db")
    db.migrate()
    auth.add_admin(db, "admin", "", PASSWORD)
    auth.add_admin(db, "spare", "", PASSWORD)
    # Блокировка — 5 минут от последней неудачи, а не от первой в окне
    old = now_ms() - 4 * 60 * 1000
    with db.tx() as tx:
        for _ in range(4):
            tx.execute("INSERT INTO login_attempts(login, ip, at) VALUES('admin', '10.0.0.1', ?)", (old,))
    try:
        auth.login(db, "admin", "wrong-password", "10.0.0.1")
        raise AssertionError("fifth failure must lock")
    except auth.AuthError as error:
        assert error.kind == "locked" and error.retry_after >= 295, error.retry_after
    # Срок блокировки хранится отдельно: старые неудачи вышли из окна, а блокировка ещё действует
    with db.tx() as tx:
        tx.execute("UPDATE login_attempts SET at=? WHERE ip='10.0.0.1'", (now_ms() - 6 * 60 * 1000,))
    try:
        auth.login(db, "admin", PASSWORD, "10.0.0.1")
        raise AssertionError("lock must outlive the window of old failures")
    except auth.AuthError as error:
        assert error.kind == "locked" and error.retry_after > 200, error.retry_after
    # Одновременные попытки не обходят порог: до проверки пароля доходят не больше пяти
    results = []
    entered = []
    plain_check = auth.check_password

    def counting(password, stored):
        entered.append(1)
        time.sleep(0.2)
        return plain_check(password, stored)
    auth.check_password = counting

    def attempt():
        try:
            auth.login(db, "admin", "wrong-password", "10.0.0.2")
            results.append("ok")
        except auth.AuthError as error:
            results.append(error.kind)
    threads = [threading.Thread(target=attempt) for _ in range(10)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    auth.check_password = plain_check
    assert len(entered) <= 5 and results.count("wrong") <= 4 and "ok" not in results, (len(entered), results)
    # Смена пароля посреди входа со старым паролем: сессия не выдаётся
    real = auth.check_password

    def racing(password, stored):
        good = real(password, stored)
        admin_id = db.one("SELECT id FROM admins WHERE login='admin'")["id"]
        auth.update_admin(db, admin_id, password="changed-password-9")
        return good
    auth.check_password = racing
    try:
        auth.login(db, "admin", PASSWORD, "10.0.0.3")
        raise AssertionError("login raced with a password change must fail")
    except auth.AuthError as error:
        assert error.kind == "wrong"
    finally:
        auth.check_password = real

    def flapping(password, stored):
        # Отключение и повторное включение, пока идёт проверка пароля
        good = real(password, stored)
        admin_id = db.one("SELECT id FROM admins WHERE login='admin'")["id"]
        auth.update_admin(db, admin_id, disabled=True)
        auth.update_admin(db, admin_id, disabled=False)
        return good
    auth.check_password = flapping
    try:
        auth.login(db, "admin", "changed-password-9", "10.0.0.4")
        raise AssertionError("login raced with disable and enable must fail")
    except auth.AuthError as error:
        assert error.kind == "wrong"
    finally:
        auth.check_password = real
    assert db.one("SELECT COUNT(*) AS n FROM sessions")["n"] == 0
    db.close()


def fake_machine() -> FastAPI:
    app = FastAPI()

    @app.get("/echo")
    async def echo(request: Request):
        return {"host": request.headers.get("host"), "cookie": request.headers.get("cookie"),
                "forwarded": [k for k in request.headers if k.startswith("x-forwarded")]}

    @app.get("/cookies")
    async def set_cookies():
        response = JSONResponse({"ok": True})
        response.headers.append("set-cookie", "rjd_session=abc; Path=/; HttpOnly")
        response.headers.append("set-cookie", "evil=1; Domain=.monitor.test; Path=/")
        response.headers.append("set-cookie", "monitor_session=forged; Path=/")
        return response

    @app.post("/upload")
    async def upload(request: Request):
        digest, size = hashlib.sha256(), 0
        async for chunk in request.stream():
            digest.update(chunk)
            size += len(chunk)
        return {"size": size, "sha256": digest.hexdigest()}

    @app.websocket("/ws")
    async def ws(socket_: WebSocket):
        await socket_.accept()
        try:
            while True:
                text = await socket_.receive_text()
                await socket_.send_text("echo:" + text)
        except WebSocketDisconnect:
            pass

    return app


async def early_413(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    # Машина отвечает 413 сразу после заголовков и тело не читает
    await reader.readuntil(b"\r\n\r\n")
    writer.write(b"HTTP/1.1 413 Payload Too Large\r\ncontent-length: 0\r\n\r\n")
    await writer.drain()
    await asyncio.sleep(5)
    writer.close()


async def one_shot_portal(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    # Внутренний портал, который закрывает соединение после ответа без «Connection: close»
    await reader.readuntil(b"\r\n\r\n")
    writer.write(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok")
    await writer.drain()
    writer.close()


def check_machine_path(root: Path) -> None:
    data = root / "inproc"
    data.mkdir()
    db = Database(data / "monitor.db")
    db.migrate()
    auth.add_admin(db, "admin", "", PASSWORD)
    session = auth.login(db, "admin", PASSWORD, "127.0.0.1")
    token = session.token
    upstream_port = free_port()
    server = uvicorn.Server(uvicorn.Config(fake_machine(), host="127.0.0.1", port=upstream_port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(50):
        try:
            socket.create_connection(("127.0.0.1", upstream_port), 0.2).close()
            break
        except OSError:
            time.sleep(0.1)
    opened = []
    front_module.SESSION_CHECK_S = 0.3

    async def run():
        early = await asyncio.start_server(early_413, "127.0.0.1", 0)
        early_port = early.sockets[0].getsockname()[1]
        portal = await asyncio.start_server(one_shot_portal, "127.0.0.1", 0)

        # Вид потока и сессия (B4) — необязательные: подстановка подходит и к прежнему виду вызова
        async def opener(machine, *rest):
            return await asyncio.open_connection("127.0.0.1", early_port if machine["id"] == 9 else upstream_port)

        lookup = lambda sub, machine_id: ({"id": 7, "host_name": sub} if sub == "m1" else {"id": 9} if sub == "m9" else  # noqa: E731
                                          {"id": int(machine_id)} if machine_id in ("7", "3") else None)
        on_open = lambda admin, machine, *rest: opened.append((admin["login"], machine["id"]))  # noqa: E731
        results = {}
        for mode, domain in (("domain", "monitor.test"), ("plain", "")):
            settings = config.Settings(data_dir=data, static_dir=data, bind="127.0.0.1", agents_port=0, portal_port=free_port(),
                                       internal_port=portal.sockets[0].getsockname()[1], domain=domain)
            front = Front(settings, db, lookup, opener, on_open=on_open)
            # Без TLS на входе: проверяется разбор и правка запросов, TLS проверен на настоящем процессе.
            # С доменом машины — поддомены порта портала, без домена — свой вход (порт машин)
            serve = front.serve if domain else functools.partial(front.serve, machines=True)
            front.servers.append(await asyncio.start_server(serve, "127.0.0.1", settings.portal_port))
            results[mode] = (front, settings.portal_port)
        front, port = results["domain"]
        base = f"http://127.0.0.1:{port}"
        headers = {"host": f"m1.monitor.test:{port}", "cookie": f"monitor_session={token}; monitor_machine=3; rjd_session=machine-token"}
        async with httpx.AsyncClient(base_url=base) as c:
            echo = (await c.get("/echo", headers={**headers, "x-forwarded-for": "1.2.3.4"})).json()
            assert echo["host"] == "127.0.0.1:8090", echo
            assert echo["cookie"] == "rjd_session=machine-token", echo
            assert echo["forwarded"] == [], echo
            set_cookie = (await c.get("/cookies", headers=headers)).headers.get_list("set-cookie")
            assert set_cookie == ["rjd_session=abc; Path=/; HttpOnly"], set_cookie
            blob = os.urandom(3 * 1024 * 1024)

            async def chunks():
                for i in range(0, len(blob), 65536):
                    yield blob[i:i + 65536]
            up = (await c.post("/upload", content=chunks(), headers=headers)).json()
            assert up == {"size": len(blob), "sha256": hashlib.sha256(blob).hexdigest()}, up
            # Ещё запрос по тому же соединению (keep-alive)
            assert (await c.get("/echo", headers=headers)).status_code == 200
        # Ранний ответ машины доходит до клиента, пока тело ещё не передано
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        writer.write(f"POST /upload HTTP/1.1\r\nHost: m9.monitor.test:{port}\r\nCookie: monitor_session={token}\r\n"
                     f"Transfer-Encoding: chunked\r\n\r\n".encode() + b"10000\r\n" + b"x" * 65536 + b"\r\n")
        await writer.drain()
        first = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
        assert first.startswith(b"HTTP/1.1 413"), first
        writer.close()
        # Внутреннее соединение к порталу закрылось между запросами: следующий запрос идёт по новому
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        for _ in range(2):
            writer.write(f"GET / HTTP/1.1\r\nHost: monitor.test:{port}\r\n\r\n".encode())
            await writer.drain()
            head = await asyncio.wait_for(reader.readuntil(b"ok"), 5)
            assert head.startswith(b"HTTP/1.1 200"), head
            await asyncio.sleep(0.3)
        writer.close()
        # WebSocket: обмен, затем выход администратора закрывает поток
        async with websockets.connect(f"ws://m1.monitor.test:{port}/ws", host="127.0.0.1", port=port,
                                      extra_headers={"cookie": headers["cookie"]}) as ws:
            for text in ("a", "b" * 70000):
                await ws.send(text)
                assert await asyncio.wait_for(ws.recv(), 5) == "echo:" + text
            auth.logout(db, token, session.admin)
            try:
                await asyncio.wait_for(ws.recv(), 5)
                raise AssertionError("websocket must close after logout")
            except websockets.ConnectionClosed:
                pass
        # Запись и WebSocket со страницы другой машины (соседний поддомен) — 403 до открытия потока
        token2 = auth.login(db, "admin", PASSWORD, "127.0.0.1").token
        cookie2 = f"monitor_session={token2}"
        try:
            async with websockets.connect(f"ws://m1.monitor.test:{port}/ws", host="127.0.0.1", port=port,
                                          origin=f"https://m2.monitor.test:{port}", extra_headers={"cookie": cookie2}):
                raise AssertionError("websocket from another machine page must be refused")
        except websockets.exceptions.InvalidStatusCode as error:
            assert error.status_code == 403, error.status_code
        async with httpx.AsyncClient(base_url=base, timeout=30) as c:
            foreign = await c.post("/upload", content=b"x", headers={"host": f"m1.monitor.test:{port}", "cookie": cookie2,
                                                                     "origin": f"https://m2.monitor.test:{port}"})
            assert foreign.status_code == 403, foreign.status_code
            # Загрузка дольше срока ожидания ответа не обрывается, пока тело идёт
            front_module.RESPONSE_IDLE_S = 1

            async def slow():
                for _ in range(6):
                    yield b"y" * 1000
                    await asyncio.sleep(0.4)
            done = await c.post("/upload", content=slow(), headers={"host": f"m1.monitor.test:{port}", "cookie": cookie2})
            assert done.status_code == 200 and done.json()["size"] == 6000, done.text
            front_module.RESPONSE_IDLE_S = 120
        # Остановка входа закрывает открытый WebSocket и возвращается быстро
        ws = await websockets.connect(f"ws://m1.monitor.test:{port}/ws", host="127.0.0.1", port=port, extra_headers={"cookie": cookie2})
        await ws.send("x")
        assert await asyncio.wait_for(ws.recv(), 5) == "echo:x"
        started = time.monotonic()
        await results["domain"][0].stop()
        assert time.monotonic() - started < 6, time.monotonic() - started
        try:
            await asyncio.wait_for(ws.recv(), 5)
            raise AssertionError("websocket must close when the entrance stops")
        except websockets.ConnectionClosed:
            pass
        # Без домена cookie машины хранятся с её префиксом и не уходят другой машине
        front, port = results["plain"]
        fresh = auth.login(db, "admin", PASSWORD, "127.0.0.1").token
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}") as c:
            jar = f"monitor_session={fresh}; monitor_machine=7"
            assert (await c.get("/cookies", headers={"cookie": jar})).headers.get_list("set-cookie") == ["m7.rjd_session=abc; Path=/; HttpOnly"]
            echo = (await c.get("/echo", headers={"cookie": jar + "; m7.rjd_session=seven; m3.rjd_session=three; rjd_session=bare"})).json()
            assert echo["cookie"] == "rjd_session=seven", echo
            echo = (await c.get("/echo", headers={"cookie": f"monitor_session={fresh}; monitor_machine=3; m7.rjd_session=seven"})).json()
            assert echo["cookie"] is None, echo
        for front, _ in results.values():
            for listener in front.servers:
                listener.close()
        early.close()
        portal.close()
    asyncio.run(run())
    assert opened and opened[0] == ("admin", 7), opened
    server.should_exit = True
    thread.join(10)
    db.close()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="b1-check-", ignore_cleanup_errors=True) as folder:
        root = Path(folder)
        check_cli(root)
        check_resume(root)
        check_auth_races(root)
        check_server(root)
        check_domain(root)
        check_machine_path(root)
    print("b1-check: OK")


if __name__ == "__main__":
    main()
