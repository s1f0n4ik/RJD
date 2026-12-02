# Агент удалённого доступа машины: ключ машины, связь с сервером, локальный HTTP
import asyncio
import logging

from app import entrance
from app.api import serve
from app.delivery import Delivery
from app.ice import Relay
from app.keys import MachineKey
from app.link import Link
from app.settings import DATA


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    key = MachineKey(DATA / "remote-key.pem")
    key.load_or_create()
    link = Link(DATA, key)
    # Релиз и профиль с сервера: предложения, файлы, команды установки
    delivery = Delivery(link)
    link.on_ctl = delivery.on_ctl

    async def on_stream(session, stream) -> None:
        # Потоки сервера: файл доставки, приложение машины и SSH-туннель
        if stream.meta.get("kind") == "file":
            await delivery.on_file(session, stream)
        else:
            await entrance.serve(session, stream)
    link.on_stream = on_stream
    server = await serve(link, key, "127.0.0.1", 8006)
    async with server:
        # Ретранслятор мастера (TCP в ЛВС машины → coturn сервера) — пока карточка принята
        await asyncio.gather(link.run(), Relay(link).run(), delivery.run())


if __name__ == "__main__":
    # Запуск модулем (python -m app); в контейнере со скомпилированным кодом main() зовёт тонкий лаунчер в CMD
    asyncio.run(main())
