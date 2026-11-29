# Агент удалённого доступа машины: ключ машины, связь с сервером, локальный HTTP
import asyncio
import logging

from app import entrance
from app.api import serve
from app.ice import Relay
from app.keys import MachineKey
from app.link import Link
from app.settings import DATA


async def main() -> None:
    key = MachineKey(DATA / "remote-key.pem")
    key.load_or_create()
    link = Link(DATA, key)
    # Потоки сервера: приложение машины и SSH-туннель
    link.on_stream = entrance.serve
    server = await serve(link, key, "127.0.0.1", 8006)
    async with server:
        # Ретранслятор мастера (TCP в ЛВС машины → coturn сервера) — пока карточка принята
        await asyncio.gather(link.run(), Relay(link).run())


logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
asyncio.run(main())
