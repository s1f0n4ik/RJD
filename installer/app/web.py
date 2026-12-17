from __future__ import annotations

import json
import logging
import mimetypes
import threading
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import TCPServer
from typing import Callable

from app import releases, streamer
from app.discovery import MINION_PORT, get_json
from app.fleet import FleetError, board_address
from app.jobs import Fail
from app.ops import assemble, check, cleanup, network, pipeline, profile, server, update
from app.ssh import Board, BoardError
from app.usb import PROTOCOLS, RELEASES

logger = logging.getLogger(__name__)
MAX_UPLOAD = 512 << 20


class HttpError(Exception):
    def __init__(self, status: int, text: str):
        super().__init__(text)
        self.status = status
        self.text = text


class Api:
    def __init__(self, ctx):
        self.ctx = ctx
        self.routes: dict[tuple[str, str], Callable] = {
            ("GET", "/api/overview"): lambda q, b: ctx.overview(),
            ("GET", "/api/product"): self.product,
            ("POST", "/api/refresh"): self.refresh,
            ("GET", "/api/usb"): self.usb,
            ("POST", "/api/settings"): self.settings,
            ("POST", "/api/subnet"): self.subnet,
            ("POST", "/api/blink"): self.blink,
            ("GET", "/api/jobs"): lambda q, b: {"jobs": ctx.jobs.recent()},
            ("GET", "/api/job"): self.job,
            ("POST", "/api/job/cancel"): lambda q, b: {"ok": ctx.jobs.cancel(b.get("id", ""))},
            ("POST", "/api/assemble"): self.assemble,
            ("POST", "/api/update"): lambda q, b: self.start("update", "Обновление", b["master"], update.STEPS, update.run, b),
            ("GET", "/api/update/plan"): self.plan,
            ("POST", "/api/extend"): lambda q, b: self.start("extend", "Добавление платы", b["master"], assemble.EXTEND_STEPS, assemble.extend, b),
            ("POST", "/api/full"): lambda q, b: self.start("full", "Полная установка", b["ip"], update.FULL_STEPS, update.run_full, b),
            ("POST", "/api/profile"): lambda q, b: self.start("profile", "Профиль", b["master"], profile.STEPS, profile.run, b),
            ("POST", "/api/network/validate"): self.validate,
            ("POST", "/api/network"): self.network,
            ("POST", "/api/link"): lambda q, b: self.start("link", "Сервер парка", b["master"], server.LINK_STEPS, server.link, b),
            ("POST", "/api/maps"): lambda q, b: self.start("maps", "Карты", b["master"], server.MAP_STEPS, server.copy_maps, b),
            ("POST", "/api/check"): lambda q, b: self.start("check", "Проверка", b["master"], check.STEPS, check.run, b),
            ("POST", "/api/check/skip"): self.skip_check,
            ("POST", "/api/firewall"): self.firewall,
            ("GET", "/api/wipe/measure"): self.measure,
            ("POST", "/api/wipe"): self.wipe,
            ("POST", "/api/sync"): lambda q, b: self.start("sync", "Скачивание с сервера", "fleet", server.SYNC_STEPS, server.sync, b),
            ("GET", "/api/fleet"): self.fleet,
            ("POST", "/api/fleet/login"): self.login,
            ("POST", "/api/fleet/logout"): lambda q, b: (ctx.fleet.sign_out(), {"ok": True})[1],
        }

    def product(self, query: dict, body: dict) -> dict:
        product = self.ctx.product(query.get("master", ""))
        if not product:
            raise HttpError(404, "Изделие не найдено в сети стенда")
        return self.ctx.product_view(product)

    def settings(self, query: dict, body: dict) -> dict:
        if "subnet" in body:
            self.subnet(query, {"subnet": body["subnet"]})
        return self.ctx.usb.save_settings({k: v for k, v in body.items() if k != "subnet"})

    def subnet(self, query: dict, body: dict) -> dict:
        # Подсеть стенда от пользователя; пустая — забыть и снова обойти все подсети ноутбука
        try:
            self.ctx.scanner.set_subnet(str(body.get("subnet") or "").strip())
        except ValueError:
            raise HttpError(400, "Подсеть не распознана: нужна запись вида 192.168.1.0/24")
        return {"ok": True}

    def plan(self, query: dict, body: dict) -> dict:
        # Какой файл возьмёт обновление изделия: по версиям его плат, как служба обновления
        product = self.ctx.product(query.get("master", ""))
        if not product:
            raise HttpError(404, "Изделие не найдено в сети стенда")
        files = self.ctx.usb.releases()
        latest = files[0] if files else None
        chosen = releases.pick(files, [b["version"] for b in product["boards"]])
        current = product["boards"][0]["version"]
        return {"latest": latest.view() if latest else None, "file": chosen.view() if chosen else None,
                "up_to_date": bool(latest and current and releases.release_key(current) >= releases.release_key(latest.tag))}

    def refresh(self, query: dict, body: dict) -> dict:
        if body.get("master"):
            self.ctx.refresh_now(body["master"])
        self.ctx.scanner.refresh()
        return {"ok": True}

    def usb(self, query: dict, body: dict) -> dict:
        usb = self.ctx.usb
        files = usb.releases()
        return {"root": str(usb.root), "free": usb.free(), "settings": usb.settings(), "releases": [f.view() for f in files],
                "latest": files[0].view() if files else None, "profiles": usb.profiles(), "kits": usb.test_kits(), "maps": usb.maps()}

    def blink(self, query: dict, body: dict) -> dict:
        # Светодиоды платы мигают: ничья плата принимает команду от всех, своя — с id её мастера
        ip = body["ip"]
        owner = ((get_json(f"http://{ip}:{MINION_PORT}/status") or {}).get("owner") or {}).get("id")
        request = urllib.request.Request(f"http://{ip}:{MINION_PORT}/hardware/leds/test", data=b"{}", method="POST",
                                         headers={"Content-Type": "application/json", **({"X-Varan-Master": owner} if owner else {})})
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=10):
                return {"ok": True}
        except OSError:
            raise HttpError(409, "Плата не мигнула: нет светодиодов или служба не ответила")

    def job(self, query: dict, body: dict) -> dict:
        job = self.ctx.jobs.get(query.get("id", ""))
        if not job:
            raise HttpError(404, "Задание не найдено")
        return job.view()

    def start(self, kind: str, title: str, product: str, steps: list[str], work: Callable, body: dict) -> dict:
        try:
            job = self.ctx.jobs.start(kind, title, product, steps, lambda job: work(job, self.ctx, body))
        except Fail as e:
            raise HttpError(409, e.text)
        if product != "fleet":
            self.ctx.refresh_now(product)
        return job.view()

    def validate(self, query: dict, body: dict) -> dict:
        nets = self.ctx.scanner.networks()
        taken = {b["ip"] for b in self.ctx.scanner.snapshot()["boards"]}
        return {"errors": network.validate(body.get("addresses") or {}, int(body.get("prefix") or 24), body.get("gateway") or "", nets, taken),
                "nets": [str(n) for n in nets]}

    def network(self, query: dict, body: dict) -> dict:
        if self.validate(query, body)["errors"]:
            raise HttpError(400, "Адреса не прошли проверку")
        return self.start("network", "Смена IP", body["master"], network.STEPS, network.run, body)

    def assemble(self, query: dict, body: dict) -> dict:
        # Без «after» — только сборка. С ним: адреса и тест памяти выбраны до начала, дальше всё идёт само
        if "after" not in body:
            return self.start("assemble", "Сборка изделия", body["master"], assemble.STEPS, assemble.run, body)
        todo = pipeline.plan(body)
        if todo["set_ip"] and self.validate(query, {"addresses": todo["addresses"], "prefix": todo["prefix"], "gateway": todo["gateway"]})["errors"]:
            raise HttpError(400, "Адреса не прошли проверку")
        self.ctx.usb.save_settings({"set_ip": todo["set_ip"], "memtest": todo["memtest"]})
        return self.start("assemble", "Установка изделия", body["master"], pipeline.STEPS, pipeline.run, body)

    def skip_check(self, query: dict, body: dict) -> dict:
        product = self.ctx.product(body.get("master", ""))
        if not product:
            raise HttpError(404, "Изделие не найдено в сети стенда")
        if self.ctx.jobs.busy(product["master"]):
            raise HttpError(409, "С изделием идёт задание: дождитесь его конца")
        return check.skip(self.ctx, product)

    def firewall(self, query: dict, body: dict) -> dict:
        if not streamer.allow_firewall():
            raise HttpError(409, "Правило брандмауэра не добавлено: нужны права администратора")
        return {"ok": True}

    def measure(self, query: dict, body: dict) -> dict:
        product = self.ctx.product(query.get("master", ""))
        if not product:
            raise HttpError(404, "Изделие не найдено в сети стенда")
        boards = {b["ip"]: Board(b["ip"], self.ctx.password()) for b in product["boards"]}
        try:
            return cleanup.measure(boards, product["master"])
        except BoardError:
            raise HttpError(502, "Платы не ответили по SSH")
        finally:
            for board in boards.values():
                board.close()

    def wipe(self, query: dict, body: dict) -> dict:
        product = self.ctx.product(body.get("master", ""))
        card = ((self.ctx.details.get(body.get("master")) or {}).get("card") or {})
        expected = (card.get("serial") or "").strip()
        if not product or not expected or body.get("confirm", "").strip() != expected:
            raise HttpError(400, "Номер машины не совпал с карточкой")
        return self.start("wipe", "Очистка данных", body["master"], cleanup.WIPE_STEPS, cleanup.wipe, body)

    def fleet(self, query: dict, body: dict) -> dict:
        fleet = self.ctx.fleet
        address = fleet.address or self.ctx.usb.settings().get("server") or ""
        try:
            boards = board_address(address) if address else ""
        except FleetError:
            boards = ""
        return {"signed_in": fleet.signed_in, "address": address, "board_address": boards, "login": fleet.login}

    def login(self, query: dict, body: dict) -> dict:
        try:
            self.ctx.fleet.sign_in(body.get("address", ""), body.get("login", ""), body.get("password", ""))
        except FleetError as e:
            logger.warning(f"Fleet login failed: {e.detail or e.text}")
            raise HttpError(401, e.text)
        self.ctx.usb.save_settings({"server": body.get("address", ""), "login": body.get("login", "")})
        return self.fleet(query, body)

    def upload_release(self, source, length: int) -> dict:
        # Полный выпуск — сотни МБ: потоком во временный файл на флешке, не в память
        usb = self.ctx.usb
        if not length:
            raise HttpError(400, "Файл пустой")
        if length + (64 << 20) > usb.free():
            raise HttpError(507, f"На флешке не хватает места: файлу нужно {length / 2**20:.0f} МБ")
        tmp = usb.path(RELEASES) / f".upload-{uuid.uuid4().hex}.part"
        try:
            with open(tmp, "wb") as out:
                left = length
                while left:
                    chunk = source.read(min(left, 1 << 20))
                    if not chunk:
                        raise HttpError(400, "Файл передан не до конца")
                    out.write(chunk)
                    left -= len(chunk)
            return usb.add_release(tmp).view()
        except releases.ReleaseError as e:
            logger.warning(f"Rejected release upload: {e}")
            raise HttpError(400, "Это не файл выпуска: в нём нет манифеста обновления")
        except OSError as e:
            logger.warning(f"Release upload not saved: {e}")
            raise HttpError(409, "Файл не записан на флешку: он занят обновлением или флешка недоступна")
        finally:
            tmp.unlink(missing_ok=True)

    def upload_profile(self, name: str, data: bytes) -> dict:
        view = self.ctx.usb.add_own_profile(name, data)
        if not view["ok"]:
            raise HttpError(400, "Это не файл профиля")
        return view


def serve(api: Api, static: Path, host: str = "127.0.0.1", port: int = 0) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _send(self, status: int, data: bytes, kind: str) -> None:
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _json(self, status: int, value: object) -> None:
            self._send(status, json.dumps(value, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def dispatch(self) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            query = dict(urllib.parse.parse_qsl(parsed.query))
            length = int(self.headers.get("Content-Length") or 0)
            if parsed.path.startswith("/api/"):
                try:
                    if (self.command, parsed.path) == ("POST", "/api/releases"):
                        # Тело читается по ходу; при ошибке его остаток не дочитан — соединение не переиспользуется
                        self.close_connection = True
                        self._json(200, api.upload_release(self.rfile, length))
                        return
                    if length > MAX_UPLOAD:
                        raise HttpError(413, "Файл слишком большой")
                    raw = self.rfile.read(length) if length else b""
                    if (self.command, parsed.path) == ("POST", "/api/profiles/own"):
                        result = api.upload_profile(urllib.parse.unquote(self.headers.get("X-File-Name") or "profile.varan"), raw)
                    else:
                        handler = api.routes.get((self.command, parsed.path))
                        if handler is None:
                            raise HttpError(404, "Нет такой ручки")
                        body = json.loads(raw) if raw else {}
                        result = handler(query, body if isinstance(body, dict) else {})
                    self._json(200, result)
                except HttpError as e:
                    self._json(e.status, {"error": e.text})
                except (KeyError, ValueError) as e:
                    logger.warning(f"Bad request {parsed.path}: {e}")
                    self._json(400, {"error": "Неполный запрос"})
                except Exception:
                    logger.exception(f"{self.command} {parsed.path} failed")
                    self._json(500, {"error": "Внутренняя ошибка приложения"})
                return
            if parsed.path.startswith("/protocols/"):
                target = (api.ctx.usb.path(PROTOCOLS) / Path(urllib.parse.unquote(parsed.path[len("/protocols/"):])).name)
            else:
                target = (static / urllib.parse.unquote(parsed.path).lstrip("/")).resolve()
                if not str(target).startswith(str(static.resolve())) or not target.is_file():
                    target = static / "index.html"
            if not target.is_file():
                self._send(404, b"not found", "text/plain")
                return
            kind = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if kind.startswith("text/") or kind in ("application/javascript", "application/json"):
                kind += "; charset=utf-8"
            self._send(200, target.read_bytes(), kind)

        do_GET = do_POST = dispatch

        def log_message(self, format: str, *args) -> None:
            logger.debug(format % args)

    class LocalServer(ThreadingHTTPServer):
        def server_bind(self):
            # HTTPServer вызывает getfqdn даже для 127.0.0.1. На стенде без DNS это задерживает открытие окна.
            TCPServer.server_bind(self)
            self.server_name, self.server_port = self.server_address[:2]

    httpd = LocalServer((host, port), Handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, name="web", daemon=True).start()
    return httpd
