# Локальный HTTP агента: GET /status, POST /check, POST /key/regenerate
import asyncio
import json
import logging

from app.keys import MachineKey
from app.link import Link

logger = logging.getLogger(__name__)

READ_TIMEOUT_S = 5
MAX_BODY = 65536
REASONS = {200: "OK", 400: "Bad Request", 404: "Not Found", 405: "Method Not Allowed", 500: "Internal Server Error"}


def route(method: str, path: str, link: Link, key: MachineKey) -> tuple[int, dict]:
    routes = {"/status": "GET", "/check": "POST", "/key/regenerate": "POST"}
    if path not in routes:
        return 404, {"error": "not found"}
    if method != routes[path]:
        return 405, {"error": "method not allowed"}
    if path == "/check":
        link.wake()
    elif path == "/key/regenerate":
        key.regenerate()
        link.drop()
    return 200, link.snapshot()


async def serve(link: Link, key: MachineKey, host: str, port: int) -> asyncio.AbstractServer:
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            request = await asyncio.wait_for(reader.readline(), READ_TIMEOUT_S)
            method, path, _ = request.decode("latin-1").split(" ", 2)
            length = 0
            while True:
                header = await asyncio.wait_for(reader.readline(), READ_TIMEOUT_S)
                if header in (b"\r\n", b"\n", b""):
                    break
                name, _, value = header.decode("latin-1").partition(":")
                if name.strip().lower() == "content-length":
                    length = int(value.strip() or 0)
            if length:
                await asyncio.wait_for(reader.readexactly(min(length, MAX_BODY)), READ_TIMEOUT_S)
            status, body = route(method.upper(), path.split("?", 1)[0], link, key)
        except (ValueError, asyncio.TimeoutError, asyncio.IncompleteReadError):
            status, body = 400, {"error": "bad request"}
        except OSError as error:
            logger.error(f"Request failed: {error}")
            status, body = 500, {"error": "internal error"}
        payload = json.dumps(body).encode()
        head = f"HTTP/1.1 {status} {REASONS[status]}\r\nContent-Type: application/json\r\nContent-Length: {len(payload)}\r\nConnection: close\r\n\r\n"
        try:
            writer.write(head.encode("latin-1") + payload)
            await writer.drain()
        finally:
            writer.close()

    server = await asyncio.start_server(handle, host, port)
    logger.info(f"Local API on http://{host}:{port}")
    return server
