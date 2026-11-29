# Слушатель туннелей агентов (443): только wss://…/agent; протокол — tunnel.py

import logging
import ssl
from http import HTTPStatus
from typing import Awaitable, Callable, Optional

import websockets
from websockets.server import WebSocketServerProtocol

from monitor.config import Settings

logger = logging.getLogger(__name__)

AGENT_PATH = "/agent"
MAX_FRAME = 1 << 20

Handler = Callable[[WebSocketServerProtocol], Awaitable[None]]


async def _not_ready(ws: WebSocketServerProtocol) -> None:
    await ws.close(1013, "tunnel protocol is not enabled")


class Agents:
    def __init__(self, settings: Settings, handler: Optional[Handler] = None):
        self.settings = settings
        self.handler = handler or _not_ready
        self.server = None

    async def _process_request(self, path: str, headers):
        if path.split("?", 1)[0] != AGENT_PATH:
            return HTTPStatus.NOT_FOUND, [("Content-Type", "text/plain")], b"Not found\n"
        return None

    async def _serve(self, ws: WebSocketServerProtocol) -> None:
        try:
            await self.handler(ws)
        except websockets.ConnectionClosed:
            pass
        except Exception:
            logger.exception("Agent connection from %s failed", ws.remote_address)

    async def start(self, ssl_context: ssl.SSLContext) -> None:
        self.server = await websockets.serve(
            self._serve, self.settings.bind, self.settings.agents_port, ssl=ssl_context,
            process_request=self._process_request, max_size=MAX_FRAME, ping_interval=None,
            compression=None, server_header=None,
        )
        logger.info("Agent tunnels listening on %s:%s", self.settings.bind, self.settings.agents_port)

    async def stop(self) -> None:
        if self.server:
            self.server.close()
            await self.server.wait_closed()
