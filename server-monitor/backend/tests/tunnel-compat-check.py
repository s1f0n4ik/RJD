# Совместимость копий протокола туннеля: monitor/tunnel.py (сервер) и remote-agent/app/tunnel.py (агент)
# друг против друга через пару WebSocket в памяти: управление, потоки с точным эхом, окна и кредит, приоритет
# и объединение управления на приостановленном транспорте, обратное давление данных, сбой отправки, пределы размеров

import asyncio
import importlib.util
import os
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
AGENT_TUNNEL = BACKEND.parent.parent / "remote-agent" / "app" / "tunnel.py"
sys.path.insert(0, str(BACKEND))

from monitor import tunnel as server_tunnel  # noqa: E402


def load_agent_tunnel():
    spec = importlib.util.spec_from_file_location("agent_tunnel", AGENT_TUNNEL)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Pipe:
    # Половина пары WebSocket в памяти: send кладёт в очередь другой стороны, recv читает свою, close будит recv
    def __init__(self):
        self.inbox: asyncio.Queue = asyncio.Queue()
        self.peer: "Pipe" = None

    async def send(self, frame: bytes) -> None:
        await self.peer.inbox.put(frame)

    async def recv(self) -> bytes:
        frame = await self.inbox.get()
        if frame is None:
            raise ConnectionError("closed")
        return frame

    async def close(self) -> None:
        await self.inbox.put(None)


class Gate:
    # Транспорт, который пишет только при открытой заслонке: порядок отправки виден в sent
    def __init__(self, fail_after: int = -1):
        self.open = asyncio.Event()
        self.sent: list[bytes] = []
        self.fail_after = fail_after
        self.closed = asyncio.Event()

    async def send(self, frame: bytes) -> None:
        await self.open.wait()
        if len(self.sent) == self.fail_after:
            raise ConnectionError("link broke while sending")
        self.sent.append(frame)

    async def recv(self) -> bytes:
        await self.closed.wait()
        raise ConnectionError("closed")

    async def close(self) -> None:
        self.closed.set()


async def noop(_):
    return None


async def pair_check(server_module, agent_module) -> None:
    a, b = Pipe(), Pipe()
    a.peer, b.peer = b, a
    server_ctl, agent_ctl = [], []
    opened: asyncio.Queue = asyncio.Queue()
    agent_streams = []

    async def on_server_ctl(message):
        server_ctl.append(message)

    async def on_agent_ctl(message):
        agent_ctl.append(message)

    async def on_agent_open(stream):
        # Агент: эхо, как поток entrance
        agent_streams.append(stream)
        await opened.put(stream.meta)
        try:
            while True:
                data = await stream.read(65536)
                if not data:
                    break
                stream.write(data)
                await stream.drain()
        except ConnectionResetError:
            pass

    server = server_module.Mux(a, server_side=True, on_ctl=on_server_ctl)
    agent = agent_module.Mux(b, server_side=False, on_ctl=on_agent_ctl, on_open=on_agent_open)
    tasks = [asyncio.create_task(server.run()), asyncio.create_task(agent.run())]
    server.send_ctl({"t": "hello", "v": 1})
    agent.send_ctl({"t": "auth", "key": "x"})
    await asyncio.sleep(0.05)
    assert server_ctl == [{"t": "auth", "key": "x"}] and agent_ctl == [{"t": "hello", "v": 1}], (server_ctl, agent_ctl)
    # Поток от сервера: 2 МБ туда и точное эхо обратно при окне 256 КБ; буферы открытых потоков не больше окна
    stream = server.open({"kind": "tcp", "target": "entrance"})
    assert stream.id % 2 == 1
    blob = os.urandom(2 * 1024 * 1024)
    echoed = bytearray()
    peak = 0
    feed = stream.feed

    def measured(data):
        # Размер буфера — в момент приёма кадра, до чтения
        nonlocal peak
        feed(data)
        peak = max(peak, len(stream._buffer))
    stream.feed = measured

    async def reader():
        while len(echoed) < len(blob):
            data = await stream.read(65536)
            if not data:
                break
            echoed.extend(data)
    read_task = asyncio.create_task(reader())
    for i in range(0, len(blob), 100_000):
        stream.write(blob[i:i + 100_000])
        await asyncio.wait_for(stream.drain(), 10)
    assert await asyncio.wait_for(opened.get(), 5) == {"kind": "tcp", "target": "entrance"}
    await asyncio.wait_for(read_task, 10)
    # Лишний хвост после эха: подождать и убедиться, что сверх отправленного ничего не пришло
    await asyncio.sleep(0.2)
    assert bytes(echoed) == blob and not stream._buffer, (len(echoed), len(blob), len(stream._buffer))
    assert peak <= server_module.WINDOW_SIZE, peak
    assert not stream.is_closing() and agent_streams and not agent_streams[0].is_closing()
    # Закрытие публичным close(): агент видит конец потока, его половина закрывается, у сервера поток убран
    stream.close()
    await asyncio.sleep(0.1)
    assert agent_streams[0].is_closing() and stream.id not in server.streams and not agent.streams, agent.streams
    # Поток агента (чётный id) и отказ без обработчика открытия на сервере
    rejected = agent.open({"kind": "tcp", "target": "turn"})
    assert rejected.id % 2 == 0
    await asyncio.sleep(0.1)
    assert rejected.is_closing() and rejected.reason == "not accepted", rejected.reason
    # Кадр неизвестного типа пропускается, ошибка протокола (текст) закрывает туннель
    await b.inbox.put(server_module.pack(0, 9, b""))
    await asyncio.sleep(0.05)
    assert not agent.closed
    await b.inbox.put("text")
    await asyncio.sleep(0.05)
    assert agent.closed
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def order_check(module) -> None:
    # Управление вне очереди данных и объединение по ключу: на FIFO-модели порядок был бы DATA, DATA, DATA, CTL
    gate = Gate()
    mux = module.Mux(gate, server_side=True, on_ctl=noop)
    run = asyncio.create_task(mux.run())
    for n in range(3):
        mux.send_data(module.pack(1, module.DATA, bytes([n])))
    await asyncio.sleep(0.01)
    # Первый кусок данных уже в отправке; следом три снимка с одним ключом и сигнал
    for n in range(3):
        mux.send_ctl({"t": "snapshot", "n": n}, key="snapshot")
    mux.send_ctl({"t": "heartbeat"}, key="heartbeat")
    gate.open.set()
    assert await mux.flush(2)
    kinds = [(frame[4], frame[6:]) for frame in gate.sent]
    assert [k for k, _ in kinds] == [module.DATA, module.CTL, module.CTL, module.DATA, module.DATA], kinds
    assert kinds[1][1] == b'{"t":"snapshot","n":2}' and kinds[2][1] == b'{"t":"heartbeat"}', kinds
    run.cancel()
    await asyncio.gather(run, return_exceptions=True)


async def window_check(module) -> None:
    # Кредит: место, освобождённое чтением, другая сторона занимает только после возврата кредита
    mux = module.Mux(Gate(), server_side=True, on_ctl=noop)
    stream = module.Stream(mux, 1, {})
    stream.feed(b"x" * module.WINDOW_SIZE)
    await stream.read(1000)
    try:
        stream.feed(b"y" * 1000)
        raise AssertionError("window overrun accepted")
    except module.ProtocolError:
        pass
    # Прочитано на шаг кредита — кредит вернулся, и столько же можно прислать снова
    await stream.read(module.CREDIT_STEP)
    try:
        stream.feed(b"z" * 1000)
        raise AssertionError("credit counted before it was sent")
    except module.ProtocolError:
        pass
    gate = mux.ws
    run = asyncio.create_task(mux.run())
    gate.open.set()
    assert await mux.flush(2) and gate.sent and gate.sent[-1][4] == module.WINDOW
    stream.feed(b"z" * (module.CREDIT_STEP + 1000))
    run.cancel()
    await asyncio.gather(run, return_exceptions=True)
    # Подтверждение данных, ещё стоящих в очереди, — ошибка; после отправки — принимается
    stalled = module.Mux(Gate(), server_side=True, on_ctl=noop)
    sending = asyncio.create_task(stalled.run())
    sender = stalled.open({"n": 1})
    sender.write(b"q" * 5000)
    await sender.drain()
    try:
        sender.add_window(5000)
        raise AssertionError("credit for queued data accepted")
    except module.ProtocolError:
        pass
    stalled.ws.open.set()
    assert await stalled.flush(2)
    sender.add_window(5000)
    assert sender._window == module.WINDOW_SIZE and sender._in_flight == 0
    sending.cancel()
    await asyncio.gather(sending, return_exceptions=True)


async def backpressure_check(module) -> None:
    # Очередь данных соединения ограничена: при стоящем транспорте писатели ждут места
    gate = Gate()
    mux = module.Mux(gate, server_side=True, on_ctl=noop)
    run = asyncio.create_task(mux.run())
    streams = [mux.open({"n": n}) for n in range(6)]

    async def fill(stream):
        stream.write(b"d" * module.WINDOW_SIZE)
        await stream.drain()
    writers = [asyncio.create_task(fill(s)) for s in streams]
    await asyncio.sleep(0.05)
    assert mux._data_bytes <= module.DATA_QUEUE_MAX + module.CHUNK + 64, mux._data_bytes
    assert not all(w.done() for w in writers), "writers did not wait for queue room"
    gate.open.set()
    await asyncio.wait_for(asyncio.gather(*writers), 5)
    assert await mux.flush(2)
    assert sum(len(f) - module.HEADER.size for f in gate.sent if f[4] == module.DATA) == 6 * module.WINDOW_SIZE
    run.cancel()
    await asyncio.gather(run, return_exceptions=True)


async def budget_check(module) -> None:
    # B2R2-03: служебные кадры потоков и замена управляющего сообщения не обходят пределы очереди
    gate = Gate()
    mux = module.Mux(gate, server_side=True, on_ctl=noop)
    run = asyncio.create_task(mux.run())
    first = mux.open({"n": 0})
    first.write(b"d" * module.WINDOW_SIZE)
    await first.drain()
    # Четыре окна по 256 КБ — ровно предел очереди данных: писатели не ждут, очередь полна
    fillers = [mux.open({"n": n}) for n in range(1, 4)]
    for stream in fillers:
        stream.write(b"d" * module.WINDOW_SIZE)
        await stream.drain()
    # Очередь данных полна: новый поток не открывается, вместо роста очереди — явный отказ
    try:
        mux.open({"n": 99})
        raise AssertionError("stream opened over a full send queue")
    except ConnectionResetError:
        pass
    # Закрытия идут в резерв и не выходят за жёсткий предел
    for stream in fillers:
        stream.close("bye")
    assert mux._data_bytes <= module.DATA_QUEUE_LIMIT and not mux._closer
    # Поток OPEN от другой стороны при переполненной очереди: отказы закрытием в пределах резерва, сверх — туннель закрыт
    for n in range(2 * module.MAX_STREAMS):
        await mux._dispatch(2 * n + 2, module.OPEN, 0, memoryview(b"[]"))
        if mux._closer:
            break
    assert mux._data_bytes <= module.DATA_QUEUE_LIMIT, mux._data_bytes
    run.cancel()
    await asyncio.gather(run, return_exceptions=True)
    # Замена сообщения с тем же ключом проверяет новый итог управляющей очереди
    keyed = module.Mux(Gate(), server_side=True, on_ctl=noop)
    small = {"t": "snapshot", "x": "a" * 10}
    keyed.send_ctl(small, key="snapshot")
    for n in range(module.CTL_QUEUE_MAX // module.CTL_MAX):
        keyed.send_ctl({"t": "other", "n": n, "x": "b" * (module.CTL_MAX - 64)})
    assert not keyed.send_ctl({"t": "snapshot", "x": "c" * (module.CTL_MAX - 64)}, key="snapshot")
    assert keyed._closer and keyed._ctl_bytes <= module.CTL_QUEUE_MAX
    await asyncio.sleep(0)


async def close_wakes_check(module) -> None:
    # B2R2-04: закрытие потока будит его писателя, ждущего места в общей очереди
    gate = Gate()
    mux = module.Mux(gate, server_side=True, on_ctl=noop)
    run = asyncio.create_task(mux.run())
    streams = [mux.open({"n": n}) for n in range(6)]

    async def fill(stream):
        stream.write(b"d" * module.WINDOW_SIZE)
        await stream.drain()
    writers = [asyncio.create_task(fill(s)) for s in streams]
    await asyncio.sleep(0.05)
    waiting = [s for s, w in zip(streams, writers) if not w.done()]
    assert waiting, "no writer waits for queue room"
    target = waiting[-1]
    target.close("stop")
    task = writers[streams.index(target)]
    try:
        await asyncio.wait_for(task, 1)
        raise AssertionError("closed writer finished without an error")
    except ConnectionResetError:
        pass
    for writer in writers:
        writer.cancel()
    run.cancel()
    await asyncio.gather(run, *writers, return_exceptions=True)


async def failure_check(module) -> None:
    # Сбой отправки завершает run(), будит ожидающих flush() и не выдаётся за доставку
    gate = Gate(fail_after=1)
    gate.open.set()
    mux = module.Mux(gate, server_side=True, on_ctl=noop)
    run = asyncio.create_task(mux.run())
    mux.send_ctl({"t": "state", "state": "disabled"})
    mux.send_ctl({"t": "after"})
    delivered = await mux.flush(2)
    await asyncio.wait_for(run, 2)
    assert not delivered and mux.closed and "send failed" in mux.close_reason, (delivered, mux.close_reason)
    # B2R2-06: после чистого закрытия отправка — явный отказ, flush() не подтверждает доставку
    clean = module.Mux(Gate(), server_side=True, on_ctl=noop)
    clean.shutdown()
    assert clean.send_ctl({"t": "late"}) is False and not await clean.flush(0.1)
    # Размеры: управляющее сообщение больше предела и нестрогий JSON не уходят
    other = module.Mux(Gate(), server_side=True, on_ctl=noop)
    for bad in ({"t": "big", "x": "a" * module.CTL_MAX}, {"t": "nan", "x": float("nan")}):
        try:
            other.send_ctl(bad)
            raise AssertionError(f"{bad['t']} message accepted")
        except ValueError:
            pass
    assert module.MAX_FRAME == module.HEADER.size + module.CTL_MAX


async def main() -> None:
    agent_tunnel = load_agent_tunnel()
    await pair_check(server_tunnel, agent_tunnel)
    await pair_check(agent_tunnel, server_tunnel)
    for module in (server_tunnel, agent_tunnel):
        await order_check(module)
        await window_check(module)
        await backpressure_check(module)
        await budget_check(module)
        await close_wakes_check(module)
        await failure_check(module)
    # Копии модуля совпадают телом (заголовочный комментарий у каждой свой)
    body = lambda path: path.read_text(encoding="utf-8").split("\n", 2)[2]  # noqa: E731
    assert body(BACKEND / "monitor" / "tunnel.py") == body(AGENT_TUNNEL), "tunnel copies differ"
    print("tunnel-compat-check: OK")


asyncio.run(main())
