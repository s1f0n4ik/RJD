from __future__ import annotations

import base64
import http.client
import json
import logging
import shlex
import socket
import threading
import time
from typing import IO, Callable, Optional

import paramiko

logger = logging.getLogger(__name__)

# Пользователь чистого образа 5 Max (orangepi переименован при запечатывании)
USER = "guard"
CONNECT_TIMEOUT = 10
CHUNK = 1 << 20


class BoardError(Exception):
    pass


class CommandError(BoardError):
    def __init__(self, command: str, code: int, output: str):
        super().__init__(f"Command failed with code {code}: {command}\n{output[-2000:]}")
        self.code = code
        self.output = output


class _ChannelConnection(http.client.HTTPConnection):
    # HTTP к службе платы через SSH-канал direct-tcpip: порт на ноутбуке не открывается
    def __init__(self, transport: paramiko.Transport, port: int, timeout: float):
        super().__init__("127.0.0.1", port, timeout=timeout)
        self._transport = transport

    def connect(self) -> None:
        try:
            channel = self._transport.open_channel("direct-tcpip", ("127.0.0.1", self.port), ("127.0.0.1", 0), timeout=self.timeout)
        except (paramiko.SSHException, OSError) as e:
            raise ConnectionRefusedError(f"Board port {self.port} is closed: {e}") from None
        channel.settimeout(self.timeout)
        self.sock = channel


class Board:
    def __init__(self, ip: str, password: str, user: str = USER):
        self.ip = ip
        self.user = user
        self._password = password
        self._client: Optional[paramiko.SSHClient] = None
        self._lock = threading.Lock()

    def __enter__(self) -> "Board":
        self.connect()
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def connect(self) -> None:
        with self._lock:
            if self._client and self._client.get_transport() and self._client.get_transport().is_active():
                return
            client = paramiko.SSHClient()
            # Ключ хоста платы из образа пересоздаётся при первой загрузке, сверять его не с чем
            client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            try:
                client.connect(self.ip, username=self.user, password=self._password, timeout=CONNECT_TIMEOUT,
                               banner_timeout=30, auth_timeout=20, allow_agent=False, look_for_keys=False)
            except paramiko.AuthenticationException:
                raise BoardError(f"{self.ip}: wrong board password") from None
            except (paramiko.SSHException, OSError) as e:
                raise BoardError(f"{self.ip}: SSH connection failed: {e}") from None
            client.get_transport().set_keepalive(15)
            self._client = client

    def close(self) -> None:
        with self._lock:
            if self._client:
                self._client.close()
                self._client = None

    @property
    def transport(self) -> paramiko.Transport:
        self.connect()
        return self._client.get_transport()

    def run(self, command: str, sudo: bool = False, timeout: float = 120, check: bool = True,
            line: Optional[Callable[[str], None]] = None, stdin: Optional[bytes] = None) -> str:
        # Команда в bash; sudo получает пароль образа через stdin, вывод stdout и stderr — общий
        wrapped = f"bash -c {shlex.quote(command)}"
        if sudo:
            wrapped = f"sudo -k -S -p '' {wrapped}"
        channel = self.transport.open_session()
        channel.settimeout(timeout)
        channel.set_combine_stderr(True)
        channel.exec_command(wrapped)
        if sudo:
            channel.sendall((self._password + "\n").encode())
        if stdin:
            channel.sendall(stdin)
        channel.shutdown_write()
        chunks: list[bytes] = []
        pending = b""
        deadline = time.monotonic() + timeout
        try:
            while True:
                if time.monotonic() > deadline:
                    raise BoardError(f"{self.ip}: command timed out after {timeout:.0f}s: {command[:120]}")
                data = channel.recv(65536)
                if not data:
                    break
                chunks.append(data)
                if line:
                    pending += data
                    *lines, pending = pending.split(b"\n")
                    for item in lines:
                        line(item.decode("utf-8", "replace").rstrip("\r"))
        except socket.timeout:
            raise BoardError(f"{self.ip}: command timed out after {timeout:.0f}s: {command[:120]}") from None
        code = channel.recv_exit_status()
        channel.close()
        if line and pending:
            line(pending.decode("utf-8", "replace"))
        output = b"".join(chunks).decode("utf-8", "replace")
        if check and code != 0:
            raise CommandError(command[:200], code, output)
        return output

    def read_file(self, path: str, sudo: bool = True) -> bytes:
        out = self.run(f"base64 -w0 {shlex.quote(path)}", sudo=sudo)
        return base64.b64decode(out.strip())

    def write_file(self, path: str, data: bytes, mode: str = "0644", sudo: bool = True) -> None:
        # Запись через временный файл и mv: файл появляется целиком
        tmp = f"/tmp/rjd-installer-{int(time.time() * 1000)}"
        with self.transport.open_sftp_client() as sftp:
            with sftp.open(tmp, "wb") as f:
                f.write(data)
        self.run(f"install -m {mode} {shlex.quote(tmp)} {shlex.quote(path)} && rm -f {shlex.quote(tmp)}", sudo=sudo)

    def put_stream(self, source: IO[bytes], size: int, remote: str, progress: Optional[Callable[[int], None]] = None,
                   offset: int = 0) -> None:
        # offset — докачка: удалённый файл уже содержит столько первых байт, источник читается с того же места.
        # Обрыв SSH (в том числе «Corrupted MAC» на долгой передаче) приходит как BoardError
        done = offset
        try:
            with self.transport.open_sftp_client() as sftp:
                with sftp.open(remote, "ab" if offset else "wb") as f:
                    f.set_pipelined(True)
                    source.seek(offset)
                    while True:
                        data = source.read(CHUNK)
                        if not data:
                            break
                        f.write(data)
                        done += len(data)
                        if progress:
                            progress(done)
        except (EOFError, OSError, paramiko.SSHException) as e:
            raise BoardError(f"{self.ip}: upload of {remote} broke at {done} of {size} bytes: {type(e).__name__} {e}") from None
        if done != size:
            raise BoardError(f"{self.ip}: upload of {remote} ended at {done} of {size} bytes")

    def http(self, port: int, method: str, path: str, body: Optional[object] = None, headers: Optional[dict] = None,
             timeout: float = 30, raw: Optional[bytes] = None) -> tuple[int, object]:
        # Запрос к службе платы на 127.0.0.1:<port>; ответ JSON или текст
        conn = _ChannelConnection(self.transport, port, timeout)
        sent = dict(headers or {})
        data = raw
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            sent.setdefault("Content-Type", "application/json")
        try:
            conn.request(method, path, body=data, headers=sent)
            response = conn.getresponse()
            payload = response.read()
        except (OSError, http.client.HTTPException) as e:
            raise BoardError(f"{self.ip}: {method} :{port}{path} failed: {e}") from None
        finally:
            conn.close()
        try:
            return response.status, json.loads(payload) if payload else None
        except ValueError:
            return response.status, payload.decode("utf-8", "replace")

    def http_stream(self, port: int, method: str, path: str, source: IO[bytes], size: int, headers: dict,
                    progress: Optional[Callable[[int], None]] = None, timeout: float = 600) -> tuple[int, object]:
        # Большое тело потоком: файл выпуска в службу обновления мастера
        conn = _ChannelConnection(self.transport, port, timeout)
        try:
            conn.putrequest(method, path)
            for key, value in {**headers, "Content-Length": str(size)}.items():
                conn.putheader(key, value)
            conn.endheaders()
            done = 0
            while True:
                data = source.read(CHUNK)
                if not data:
                    break
                conn.send(data)
                done += len(data)
                if progress:
                    progress(done)
            response = conn.getresponse()
            payload = response.read()
        except (OSError, http.client.HTTPException) as e:
            raise BoardError(f"{self.ip}: {method} :{port}{path} failed: {e}") from None
        finally:
            conn.close()
        try:
            return response.status, json.loads(payload) if payload else None
        except ValueError:
            return response.status, payload.decode("utf-8", "replace")
