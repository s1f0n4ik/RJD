# Один процесс, общий цикл asyncio: внутренний портал (uvicorn), входной прокси и слушатель агентов

import asyncio
import logging
import os
import ssl

import uvicorn

from monitor import ca, turn
from monitor import front as front_module
from monitor.agents import Agents
from monitor.app import create_app
from monitor.config import Settings
from monitor.db import Database
from monitor.front import Front

logger = logging.getLogger(__name__)
CERT_CHECK_S = 3600


def tls_context(settings: Settings, role: str) -> ssl.SSLContext:
    cert, key = ca.pair(settings.data_dir, role)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(cert, key)
    return context


class Monitor:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.db = Database(settings.db_path)
        self.contexts: dict[str, ssl.SSLContext] = {}
        # Отпечаток сертификата, который сейчас отдаёт каждый слушатель
        self.loaded: dict[str, str] = {}

    def load_certs(self) -> None:
        # Новые рукопожатия идут уже с обновлённым сертификатом, открытые соединения не рвутся;
        # слушатель, который не перечитал файл, попробует снова на следующей проверке
        for role in ("portal", "agents"):
            cert, key = ca.pair(self.settings.data_dir, role)
            current = ca.pair_digest(cert, key)
            if self.loaded.get(role) == current:
                continue
            try:
                if role in self.contexts:
                    self.contexts[role].load_cert_chain(cert, key)
                else:
                    self.contexts[role] = tls_context(self.settings, role)
                self.loaded[role] = current
            except (OSError, ssl.SSLError, ValueError):
                if role not in self.contexts:
                    raise
                logger.exception("Certificate reload for %s failed", role)

    async def cert_loop(self) -> None:
        while True:
            await asyncio.sleep(CERT_CHECK_S)
            try:
                ca.renew_if_needed(self.settings.data_dir, self.settings.domain, self.settings.ips)
            except Exception:
                logger.exception("Certificate renewal failed")
            self.load_certs()

    async def run(self) -> None:
        settings = self.settings
        if not (settings.data_dir / "server.json").exists():
            raise SystemExit(f"Server is not initialised: run `python -m monitor init` (data: {settings.data_dir})")
        self.db.migrate()
        ca.renew_if_needed(settings.data_dir, settings.domain, settings.ips)
        turn.render(settings, os.environ.get("MONITOR_TURN_EXTERNAL_IP", "").strip())
        self.load_certs()
        app = create_app(settings, self.db)
        server = uvicorn.Server(uvicorn.Config(
            app, host="127.0.0.1", port=settings.internal_port, http="h11", lifespan="off", access_log=False,
            proxy_headers=False, server_header=False, log_config=None,
            # Простой внутреннего соединения дольше, чем у входного прокси: прокси не берёт уже закрытое
            timeout_keep_alive=front_module.IDLE_S + 45,
        ))
        front = Front(settings, self.db)
        agents = Agents(settings)
        await front.start(self.contexts["portal"])
        await agents.start(self.contexts["agents"])
        certs = asyncio.create_task(self.cert_loop())
        try:
            await server.serve()
        finally:
            certs.cancel()
            await front.stop()
            await agents.stop()
