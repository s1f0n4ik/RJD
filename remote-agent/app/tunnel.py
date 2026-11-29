# Протокол туннеля (tunnel-protocol.md): кадры поверх WebSocket, потоки с окнами, управляющие сообщения вне очереди.
# Копия модуля — server-monitor/backend/monitor/tunnel.py; совместимость копий проверяет tests/tunnel-compat-check.py

import asyncio
import json
import logging
import struct
from collections import deque
from typing import Awaitable, Callable, Optional

logger = logging.getLogger(__name__)

HEADER = struct.Struct(">IBB")
CREDIT = struct.Struct(">I")
CTL, OPEN, DATA, WINDOW, CLOSE = range(5)
VERSION = 1
# Окно каждого направления потока и шаг возврата кредита
WINDOW_SIZE = 256 * 1024
CREDIT_STEP = 64 * 1024
CHUNK = 64 * 1024
CTL_MAX = 256 * 1024
# Наибольшее сообщение WebSocket: заголовок и управляющее сообщение либо кусок данных
MAX_FRAME = HEADER.size + max(CTL_MAX, CHUNK)
MAX_STREAMS = 256
META_MAX = 4096
REASON_MAX = 120
# Очередь отправки соединения. Данные потоков ждут места до DATA_QUEUE_MAX; сверх него — только последний кусок
# и кадры закрытия (по одному на поток). Выше жёсткого предела очередь не растёт: туннель закрывается.
# У управления свой резерв; периодические сообщения объединяются по ключу
DATA_QUEUE_MAX = 1024 * 1024
DATA_QUEUE_LIMIT = DATA_QUEUE_MAX + HEADER.size + CHUNK + MAX_STREAMS * (HEADER.size + 2 * REASON_MAX + 16)
CTL_QUEUE_MAX = 1024 * 1024


class ProtocolError(Exception):
    pass


def pack(stream_id: int, kind: int, payload: bytes = b"", flags: int = 0) -> bytes:
    return HEADER.pack(stream_id, kind, flags) + payload


def unpack(frame: bytes) -> tuple[int, int, int, bytes]:
    if len(frame) < HEADER.size:
        raise ProtocolError("frame shorter than its header")
    stream_id, kind, flags = HEADER.unpack_from(frame)
    return stream_id, kind, flags, frame[HEADER.size:]


def encode(message: dict) -> bytes:
    # Строгий JSON: NaN и бесконечность другая сторона не прочтёт
    return json.dumps(message, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


class Stream:
    # Поток туннеля с интерфейсом пары asyncio StreamReader/StreamWriter: read, at_eof, write, drain, close, is_closing
    def __init__(self, mux: "Mux", stream_id: int, meta: dict):
        self.mux = mux
        self.id = stream_id
        self.meta = meta
        self._buffer = bytearray()
        self._eof = False
        self._closed = False
        self._readable = asyncio.Event()
        self._out = bytearray()
        # Отправка: сколько ещё можно поставить в очередь и сколько уже ушло в WebSocket без подтверждения
        self._window = WINDOW_SIZE
        self._in_flight = 0
        # Приём: сколько другая сторона вправе прислать — по кредиту, который ей действительно отправлен
        self._granted = WINDOW_SIZE
        self._window_open = asyncio.Event()
        self._window_open.set()
        # Прочитано, но кредит ещё не возвращён
        self._consumed = 0
        self.reason = ""
        self._done = asyncio.Event()

    def feed(self, data) -> None:
        if len(data) > self._granted:
            raise ProtocolError(f"stream {self.id} exceeded its window")
        self._granted -= len(data)
        self._buffer += data
        self._readable.set()

    def feed_eof(self) -> None:
        self._eof = True
        self._readable.set()

    def _grant(self, size: int) -> None:
        self._granted += size

    def _sent(self, size: int) -> None:
        self._in_flight += size

    async def read(self, n: int = -1) -> bytes:
        while not self._buffer and not self._eof:
            self._readable.clear()
            await self._readable.wait()
        if not self._buffer:
            return b""
        size = len(self._buffer) if n < 0 else min(n, len(self._buffer))
        data = bytes(self._buffer[:size])
        del self._buffer[:size]
        self._consumed += size
        if self._consumed >= CREDIT_STEP and not self._closed:
            credit, self._consumed = self._consumed, 0
            # Новое место другая сторона займёт только после того, как кредит до неё ушёл
            self.mux.credit(self.id, credit, lambda granted=credit: self._grant(granted))
        return data

    def at_eof(self) -> bool:
        return self._eof and not self._buffer

    def write(self, data: bytes) -> None:
        if self._closed:
            raise ConnectionResetError(f"stream {self.id} is closed")
        self._out += data

    async def drain(self) -> None:
        while self._out:
            if self._closed:
                raise ConnectionResetError(f"stream {self.id} is closed")
            if self._window <= 0:
                self._window_open.clear()
                await self._window_open.wait()
                continue
            await self.mux.data_room(self)
            if self._closed:
                raise ConnectionResetError(f"stream {self.id} is closed")
            size = min(len(self._out), self._window, CHUNK)
            chunk = bytes(self._out[:size])
            del self._out[:size]
            self._window -= size
            self.mux.send_data(pack(self.id, DATA, chunk), lambda sent=size: self._sent(sent))

    def add_window(self, size: int) -> None:
        # Подтверждение не больше того, что действительно ушло другой стороне и ещё не подтверждено
        if size <= 0 or size > self._in_flight:
            raise ProtocolError(f"stream {self.id} got credit {size} for data it did not send")
        self._in_flight -= size
        self._window += size
        self._window_open.set()

    def _wake(self) -> None:
        self.feed_eof()
        self._window_open.set()
        self._done.set()
        # Писатель, ждущий места в очереди соединения, узнаёт о закрытии сразу
        self.mux._room.set()

    def close(self, reason: str = "") -> None:
        if self._closed:
            return
        self._closed = True
        self.mux.close_stream(self.id, reason)
        self._wake()

    def remote_closed(self, reason: str) -> None:
        self.reason = reason
        self._closed = True
        self._wake()

    def is_closing(self) -> bool:
        return self._closed

    async def wait_closed(self) -> None:
        # Поток закрыт этой или другой стороной, либо соединение туннеля оборвалось
        await self._done.wait()

    def get_extra_info(self, name: str, default=None):
        return default


# Обработчик управляющего сообщения и открытия потока противоположной стороной
CtlHandler = Callable[[dict], Awaitable[None]]
OpenHandler = Callable[[Stream], Awaitable[None]]
# Допуск потока при разборе кадра OPEN: пустая строка — принят, иначе причина отказа
AdmitHandler = Callable[[Stream], str]
AfterSend = Optional[Callable[[], None]]


class Mux:
    # Мультиплексор поверх WebSocket: ws.send(bytes), ws.recv() → bytes, ws.close(); потоки нечётные у сервера, чётные у агента
    def __init__(self, ws, server_side: bool, on_ctl: CtlHandler, on_open: Optional[OpenHandler] = None,
                 admit: Optional[AdmitHandler] = None):
        self.ws = ws
        self.server_side = server_side
        self.on_ctl = on_ctl
        self.on_open = on_open
        self.admit = admit
        self.streams: dict[int, Stream] = {}
        self._next_id = 1 if server_side else 2
        # Управление: [ключ, кадр, после отправки]; сообщение с ключом заменяет ещё не отправленное с тем же ключом
        self._ctl: deque[list] = deque()
        self._keyed: dict[str, list] = {}
        self._ctl_bytes = 0
        # Данные: (кадр, после отправки)
        self._data: deque[tuple] = deque()
        self._data_bytes = 0
        self._wake = asyncio.Event()
        self._room = asyncio.Event()
        self._room.set()
        # Очередь отправки пуста: закрывать туннель можно, не теряя последних кадров
        self._idle = asyncio.Event()
        self._idle.set()
        self._sending = False
        # Часть поставленного не ушла: отправка сорвалась, туннель закрыт раньше или кадр пришёл в закрытый туннель
        self._lost = False
        self._sender: Optional[asyncio.Task] = None
        self._closer: Optional[asyncio.Future] = None
        self._tasks: set[asyncio.Task] = set()
        self.closed = False
        self.close_reason = ""

    def _queue(self, frame: bytes, urgent: bool, key: Optional[str] = None, after: AfterSend = None) -> bool:
        # False — кадр не поставлен: туннель закрыт или переполнен (тогда он закрывается)
        if self.closed or self._closer:
            self._lost = True
            return False
        if urgent:
            entry = self._keyed.get(key) if key else None
            total = self._ctl_bytes + len(frame) - (len(entry[1]) if entry else 0)
            if total > CTL_QUEUE_MAX:
                self.fail("control queue overflow: the other side does not read")
                return False
            self._ctl_bytes = total
            if entry is not None:
                entry[1], entry[2] = frame, after
            else:
                entry = [key, frame, after]
                self._ctl.append(entry)
                if key:
                    self._keyed[key] = entry
        else:
            if self._data_bytes + len(frame) > DATA_QUEUE_LIMIT:
                self.fail("data queue overflow: the other side does not read")
                return False
            self._data.append((frame, after))
            self._data_bytes += len(frame)
            if self._data_bytes >= DATA_QUEUE_MAX:
                self._room.clear()
        self._idle.clear()
        self._wake.set()
        return True

    def send_ctl(self, message: dict, key: Optional[str] = None) -> bool:
        # Управляющие кадры идут вне очереди потоков: сигнал «на связи» не стоит за видео.
        # Периодические сообщения (сигнал, снимок) передают key: в очереди остаётся только последнее
        payload = encode(message)
        if len(payload) > CTL_MAX:
            raise ValueError(f"control message {message.get('t')!r} is {len(payload)} bytes, limit {CTL_MAX}")
        return self._queue(pack(0, CTL, payload), True, key)

    def send_data(self, frame: bytes, after: AfterSend = None) -> bool:
        return self._queue(frame, False, after=after)

    async def data_room(self, stream: Optional[Stream] = None) -> None:
        # Обратное давление: поток ждёт, пока очередь данных соединения не освободится или он сам не закроется
        while self._data_bytes >= DATA_QUEUE_MAX and not self.closed and not (stream and stream._closed):
            self._room.clear()
            await self._room.wait()

    def credit(self, stream_id: int, size: int, after: AfterSend = None) -> None:
        self._queue(pack(stream_id, WINDOW, CREDIT.pack(size)), True, after=after)

    def close_stream(self, stream_id: int, reason: str = "") -> None:
        if self.streams.pop(stream_id, None) is not None:
            self._send_close(stream_id, reason)

    def _send_close(self, stream_id: int, reason: str) -> None:
        self._queue(pack(stream_id, CLOSE, encode({"reason": reason[:REASON_MAX]}) if reason else b""), False)

    def open(self, meta: dict) -> Stream:
        if self.closed or self._closer:
            raise ConnectionResetError("tunnel is closed")
        if len(self.streams) >= MAX_STREAMS:
            raise ConnectionResetError(f"tunnel already has {MAX_STREAMS} streams")
        if self._data_bytes >= DATA_QUEUE_MAX:
            raise ConnectionResetError("tunnel send queue is full")
        payload = encode(meta)
        if len(payload) > META_MAX:
            raise ValueError(f"stream meta is {len(payload)} bytes, limit {META_MAX}")
        stream_id = self._next_id
        self._next_id += 2
        stream = Stream(self, stream_id, meta)
        self.streams[stream_id] = stream
        self.send_data(pack(stream_id, OPEN, payload))
        return stream

    async def _send_loop(self) -> None:
        try:
            while True:
                if self._ctl:
                    key, frame, after = self._ctl.popleft()
                    if key:
                        self._keyed.pop(key, None)
                    self._ctl_bytes -= len(frame)
                elif self._data:
                    frame, after = self._data.popleft()
                    self._data_bytes -= len(frame)
                    if self._data_bytes < DATA_QUEUE_MAX:
                        self._room.set()
                else:
                    self._idle.set()
                    self._wake.clear()
                    await self._wake.wait()
                    continue
                self._sending = True
                await self.ws.send(frame)
                self._sending = False
                if after:
                    after()
        except asyncio.CancelledError:
            raise
        except Exception as error:
            self.fail(f"send failed: {type(error).__name__}: {error}")

    def fail(self, reason: str) -> None:
        # Туннель неисправен: WebSocket закрывается, run() возвращается, ожидающие flush() получают отказ
        if self.closed or self._closer:
            return
        self._lost = True
        self.close_reason = reason
        # Соединение уже закрыто другой стороной — обычный конец, а не неисправность
        logger.log(logging.INFO if getattr(self.ws, "closed", False) else logging.WARNING, "Tunnel closed: %s", reason)
        self._idle.set()
        self._room.set()
        self._closer = asyncio.ensure_future(self._close_ws())

    async def _close_ws(self) -> None:
        try:
            await self.ws.close()
        except Exception:
            pass

    async def flush(self, timeout: float = 2.0) -> bool:
        # True — всё поставленное в очередь ушло в WebSocket; False — срок вышел, отправка сорвалась или туннель закрыт
        if self._lost:
            return False
        try:
            await asyncio.wait_for(self._idle.wait(), timeout)
        except asyncio.TimeoutError:
            return False
        return not self._lost

    def spawn(self, coroutine) -> asyncio.Task:
        task = asyncio.create_task(coroutine)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def run(self) -> None:
        # Читает кадры до закрытия WebSocket (обычный конец туннеля) или сбоя отправки;
        # ошибка протокола закрывает туннель и выходит наружу
        self._sender = asyncio.create_task(self._send_loop())
        try:
            while True:
                try:
                    message = await self.ws.recv()
                except ProtocolError:
                    raise
                except Exception as error:
                    if not self.close_reason:
                        self.close_reason = f"{type(error).__name__}: {error}"
                    return
                if isinstance(message, str):
                    raise ProtocolError("text frame in the tunnel")
                if len(message) < HEADER.size:
                    raise ProtocolError("frame shorter than its header")
                stream_id, kind, flags = HEADER.unpack_from(message)
                # Без копии полезной нагрузки: кадр уже ограничен MAX_FRAME
                await self._dispatch(stream_id, kind, flags, memoryview(message)[HEADER.size:])
        finally:
            self.shutdown()

    @staticmethod
    def _json(payload):
        return json.loads(str(payload, "utf-8"))

    async def _dispatch(self, stream_id: int, kind: int, flags: int, payload) -> None:
        if kind == CTL:
            if stream_id != 0:
                raise ProtocolError("control frame on a stream")
            if len(payload) > CTL_MAX:
                raise ProtocolError(f"control message is {len(payload)} bytes, limit {CTL_MAX}")
            try:
                message = self._json(payload)
            except ValueError as error:
                raise ProtocolError(f"control frame is not JSON: {error}")
            if not isinstance(message, dict):
                raise ProtocolError("control message is not an object")
            await self.on_ctl(message)
        elif kind == OPEN:
            own_parity = 1 if self.server_side else 0
            if stream_id == 0 or stream_id % 2 == own_parity or stream_id in self.streams:
                raise ProtocolError(f"bad stream id {stream_id} in open")
            if len(self.streams) >= MAX_STREAMS:
                self._send_close(stream_id, "too many streams")
                return
            try:
                meta = self._json(payload) if len(payload) <= META_MAX else None
            except ValueError:
                meta = None
            stream = Stream(self, stream_id, meta if isinstance(meta, dict) else {})
            self.streams[stream_id] = stream
            if not self.on_open or not isinstance(meta, dict):
                stream.close("not accepted")
                return
            # Допуск — здесь же, по порядку кадров: управляющие кадры, пришедшие после OPEN, на решение не влияют
            refused = self.admit(stream) if self.admit else ""
            if refused:
                stream.close(refused)
                return
            self.spawn(self._serve(stream))
        elif kind == DATA:
            stream = self.streams.get(stream_id)
            if stream is None:
                return
            try:
                stream.feed(payload)
            except ProtocolError as error:
                logger.warning("%s", error)
                stream.close("window exceeded")
        elif kind == WINDOW:
            stream = self.streams.get(stream_id)
            if stream is not None and len(payload) == CREDIT.size:
                try:
                    stream.add_window(CREDIT.unpack(payload)[0])
                except ProtocolError as error:
                    logger.warning("%s", error)
                    stream.close("bad credit")
        elif kind == CLOSE:
            stream = self.streams.pop(stream_id, None)
            if stream is not None:
                reason = ""
                if payload:
                    try:
                        reason = str(self._json(payload).get("reason", ""))[:REASON_MAX]
                    except (ValueError, AttributeError):
                        reason = ""
                stream.remote_closed(reason)
        else:
            logger.info("Unknown tunnel frame type %s skipped", kind)

    async def _serve(self, stream: Stream) -> None:
        try:
            await self.on_open(stream)
        except Exception:
            logger.exception("Tunnel stream %s failed", stream.id)
        finally:
            stream.close()

    def shutdown(self) -> None:
        if self.closed:
            return
        self.closed = True
        if self._ctl or self._data or self._sending:
            self._lost = True
        self._ctl.clear()
        self._keyed.clear()
        self._data.clear()
        self._ctl_bytes = self._data_bytes = 0
        self._idle.set()
        self._room.set()
        if self._sender:
            self._sender.cancel()
        for task in list(self._tasks):
            task.cancel()
        for stream in list(self.streams.values()):
            stream.remote_closed("tunnel closed")
        self.streams.clear()


# Закрытие сокета ждёт отправки буфера не дольше этого
PIPE_CLOSE_S = 5


async def pipe(stream: Stream, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    # Поток туннеля ↔ сокет: обе стороны с обратным давлением; конец любой стороны закрывает обе. Закрытие потока другой
    # стороной завершает передачу, даже когда обе половины ждут сокет (служба не читает и молчит)
    async def up() -> None:
        while True:
            data = await stream.read(CHUNK)
            if not data:
                return
            writer.write(data)
            await writer.drain()

    async def down() -> None:
        while True:
            data = await reader.read(CHUNK)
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
            await asyncio.wait_for(writer.wait_closed(), PIPE_CLOSE_S)
        except asyncio.TimeoutError:
            writer.transport.abort()
        except asyncio.CancelledError:
            # Туннель закрылся целиком, пока шло закрытие: сокет обрывается сразу, отмена идёт дальше
            writer.transport.abort()
            raise
        except OSError:
            # В том числе ssl.SSLError
            pass
