# Потоки сервера к машине: entrance — удалённый вход приложения (nginx 127.0.0.1:8090), ssh — wstunnel машины
# (127.0.0.1:1668, TLS со своим сертификатом), только пока SSH-туннель включён в разделе «Удалённый доступ»
import asyncio
import json
import logging
import ssl
from pathlib import Path

from app import tunnel

logger = logging.getLogger(__name__)

ENTRANCE = ("127.0.0.1", 8090)
SSH = ("127.0.0.1", 1668)
CONNECT_S = 10
CLOSE_S = 5
READ = 64 * 1024


def ssh_enabled(data: Path) -> bool:
    try:
        return json.loads((data / "ssh-tunnel.json").read_text(encoding="utf-8")).get("enabled") is True
    except (OSError, ValueError, AttributeError):
        return False


def local_tls() -> ssl.SSLContext:
    # wstunnel машины слушает со своим самоподписанным сертификатом; соединение не выходит за пределы машины
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    return context


async def serve(session, stream: tunnel.Stream) -> None:
    target = stream.meta.get("target")
    if stream.meta.get("kind") != "tcp":
        stream.close("unknown kind")
        return
    try:
        if target == "entrance":
            reader, writer = await asyncio.wait_for(asyncio.open_connection(*ENTRANCE, limit=READ), CONNECT_S)
        elif target == "ssh":
            if not ssh_enabled(session.link.data):
                stream.close("ssh tunnel is off")
                return
            reader, writer = await asyncio.wait_for(asyncio.open_connection(*SSH, ssl=local_tls(), limit=READ), CONNECT_S)
        else:
            stream.close("unknown target")
            return
    except (OSError, asyncio.TimeoutError, ssl.SSLError) as error:
        logger.warning(f"Local {target} is unavailable: {error}")
        stream.close(f"{target} unavailable")
        return
    await pipe(stream, reader, writer)


async def pipe(stream: tunnel.Stream, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    # Обе стороны с обратным давлением; конец любой стороны закрывает обе. Закрытие потока сервером завершает передачу,
    # даже когда обе половины ждут локальный сокет (служба не читает загрузку и молчит)
    async def up() -> None:
        while True:
            data = await stream.read(READ)
            if not data:
                return
            writer.write(data)
            await writer.drain()

    async def down() -> None:
        while True:
            data = await reader.read(READ)
            if not data:
                return
            stream.write(data)
            await stream.drain()

    tasks = [asyncio.create_task(up()), asyncio.create_task(down()), asyncio.create_task(stream.wait_closed())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        stream.close()
        writer.close()
        try:
            await asyncio.gather(*tasks, return_exceptions=True)
            # Закрытие ждёт отправки буфера: служба, которая не читает, не держит сокет — он обрывается
            await asyncio.wait_for(writer.wait_closed(), CLOSE_S)
        except asyncio.TimeoutError:
            writer.transport.abort()
        except asyncio.CancelledError:
            # Туннель закрылся целиком, пока шло закрытие: сокет обрывается сразу, отмена идёт дальше
            writer.transport.abort()
            raise
        except (OSError, ssl.SSLError):
            pass
