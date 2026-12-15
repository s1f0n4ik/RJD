from __future__ import annotations

import hashlib
import http.cookiejar
import json
import logging
import os
import ssl
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Optional

logger = logging.getLogger(__name__)

PREFIX = "/_monitor/api"
CA_FILE = "server-ca.pem"
CHUNK = 1 << 20


class FleetError(Exception):
    def __init__(self, text: str, detail: str = ""):
        super().__init__(text)
        self.text = text
        self.detail = detail


# Портал сервера парка — на адресе входа установщика; платы подключаются к тому же адресу на свой порт
BOARD_PORT = 10443


def board_address(address: str) -> str:
    # Адрес сервера для удалённого подключения плат: хост входа и порт плат
    host, _ = split_address(address)
    return f"{host}:{BOARD_PORT}"


def split_address(address: str) -> tuple[str, int]:
    value = address.strip().removeprefix("https://").rstrip("/")
    host, _, port = value.partition(":")
    if not host or (port and not port.isdigit()):
        raise FleetError("Адрес сервера: имя или IP, при необходимости с портом")
    return host, int(port or 443)


class Fleet:
    def __init__(self, root: Path):
        self.root = root
        self.lock = threading.Lock()
        self.address = ""
        self.login = ""
        self._opener: Optional[urllib.request.OpenerDirector] = None

    @property
    def signed_in(self) -> bool:
        return self._opener is not None

    def _context(self) -> ssl.SSLContext:
        ca = self.root / CA_FILE
        return ssl.create_default_context(cafile=str(ca)) if ca.is_file() else ssl.create_default_context()

    def base(self) -> str:
        host, port = split_address(self.address)
        return f"https://{host}{'' if port == 443 else f':{port}'}"

    def _request(self, opener, method: str, path: str, body: Optional[dict] = None, timeout: float = 30):
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(self.base() + PREFIX + path, data=data, method=method)
        request.add_header("Origin", self.base())
        if data is not None:
            request.add_header("Content-Type", "application/json")
        try:
            return opener.open(request, timeout=timeout)
        except urllib.error.HTTPError as e:
            if e.code == 401:
                raise FleetError("Неверный логин или пароль" if path == "/login" else "Сессия на сервере закончилась, войдите снова") from None
            if e.code == 429:
                raise FleetError("Вход временно заблокирован после неудачных попыток") from None
            raise FleetError("Сервер отказал", f"{method} {path} -> {e.code}") from None
        except ssl.SSLError as e:
            raise FleetError("Сертификат сервера не прошёл проверку: положите server-ca.pem в корень флешки", str(e)) from None
        except (urllib.error.URLError, OSError) as e:
            reason = getattr(e, "reason", e)
            if isinstance(reason, ssl.SSLError):
                raise FleetError("Сертификат сервера не прошёл проверку: положите server-ca.pem в корень флешки", str(reason)) from None
            raise FleetError("Сервер парка недоступен", str(reason)) from None

    def sign_in(self, address: str, login: str, password: str) -> None:
        # Пароль не сохраняется: сессия живёт в памяти, пока открыто приложение
        jar = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=self._context()), urllib.request.HTTPCookieProcessor(jar),
                                             urllib.request.ProxyHandler({}))
        with self.lock:
            self.address = address
            with self._request(opener, "POST", "/login", {"login": login, "password": password}):
                pass
            self._opener = opener
            self.login = login

    def sign_out(self) -> None:
        with self.lock:
            self._opener = None
            self.login = ""

    def get(self, path: str) -> dict:
        if not self._opener:
            raise FleetError("Не выполнен вход на сервер парка")
        with self._request(self._opener, "GET", path) as response:
            return json.loads(response.read())

    def catalog(self) -> dict:
        return self.get("/releases")

    def ca_pem(self) -> bytes:
        if not self._opener:
            raise FleetError("Не выполнен вход на сервер парка")
        with self._request(self._opener, "GET", "/ca.pem") as response:
            return response.read()

    def download(self, what: str, sha: str, size: int, target: Path, progress: Optional[Callable[[int], None]] = None) -> None:
        # Файл каталога на флешку: сначала во временный, после сверки sha256 — под своим именем
        if not self._opener:
            raise FleetError("Не выполнен вход на сервер парка")
        tmp = target.with_name(f".{target.name}.part")
        digest = hashlib.sha256()
        done = 0
        try:
            with self._request(self._opener, "GET", f"/catalog/{what}/{sha}", timeout=120) as response, open(tmp, "wb") as out:
                while True:
                    data = response.read(CHUNK)
                    if not data:
                        break
                    out.write(data)
                    digest.update(data)
                    done += len(data)
                    if progress:
                        progress(done)
        except FleetError as e:
            tmp.unlink(missing_ok=True)
            if e.detail.endswith("-> 404"):
                raise FleetError("Сервер не отдаёт файлы приложению установки: обновите сервер парка", e.detail) from None
            raise
        except OSError as e:
            tmp.unlink(missing_ok=True)
            raise FleetError("Не удалось записать файл на флешку", str(e)) from None
        if digest.hexdigest() != sha or (size and done != size):
            tmp.unlink(missing_ok=True)
            raise FleetError("Файл с сервера пришёл повреждённым", f"sha256 {digest.hexdigest()} != {sha}")
        os.replace(tmp, target)


def release_name(tag: str, base: str) -> str:
    return f"varan-update-{tag}-{'from-' + base if base else 'full'}.tar"
