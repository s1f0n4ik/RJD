from __future__ import annotations

import ctypes
import logging
import struct
import subprocess
import threading
import time
from typing import Callable, Optional

from app.web import HttpError, Unreachable, call

logger = logging.getLogger(__name__)

# Расхождение с мастером, выше которого часы платы переводятся; замер по ЛВС точнее на порядки
SLACK_NS = 500_000_000
# Сверка с мастером раз в столько секунд
EVERY = 10
# Замер дольше негоден: момент, когда мастер прочёл часы, известен с точностью до половины пути
MAX_RTT_NS = 200_000_000
STA_UNSYNC = 0x0040


def now_ns() -> int:
    return time.time_ns()


def ntp_synced() -> bool:
    # Часы выверены по NTP — тот же признак, что у шлюза и timedatectl: ядро сняло STA_UNSYNC, ошибка меньше 16 с.
    # struct timex 64-битного Linux: modes (int и выравнивание), offset, freq, maxerror, esterror (long), status (int)
    try:
        adjtimex = ctypes.CDLL(None).adjtimex
    except (OSError, AttributeError, TypeError):
        return False
    buf = ctypes.create_string_buffer(512)
    if adjtimex(buf) < 0:
        return False
    maxerror, _, status = struct.unpack_from("=qqi", buf, 24)
    return not status & STA_UNSYNC and maxerror < 16_000_000


def ntp_reachable() -> bool:
    # chrony уже получает ответы NTP, хотя ещё не выверил часы (первые секунды после появления интернета): перевод
    # в этот момент сбил бы его замеры, и ошибка в сотни мс тянулась бы минутами. Поле reach в CSV — шестое
    try:
        out = subprocess.run(["chronyc", "-n", "-c", "sources"], capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return False
    return any_reach(out)


def any_reach(sources_csv: str) -> bool:
    return any(len(f) > 5 and f[5] not in ("", "0") for f in (line.split(",") for line in sources_csv.splitlines()))


def set_ns(unix_ns: int) -> None:
    time.clock_settime_ns(time.CLOCK_REALTIME, unix_ns)


# Часы этой платы для сверки исполнителя: GET /time службы каждой платы
def snapshot() -> dict:
    return {"unix_ns": now_ns(), "synced": ntp_synced()}


# Часы исполнителя идут за мастером: без интернета у каждой платы своё время (батарейки часов нет, после включения —
# значение из образа или последнего штатного выключения), а мастер выверяет свои по шине изделия. Выверенные по NTP
# часы точнее и не трогаются, как и часы, которые chrony как раз выверяет (NTP отвечает). master() — адрес мастера
# или None, если плата сама мастер или мастера нет
class MasterClock:
    def __init__(self, master: Callable[[], Optional[str]], port: int, every: float = EVERY,
                 now: Callable[[], int] = now_ns, synced: Callable[[], bool] = ntp_synced,
                 set_clock: Callable[[int], None] = set_ns, reachable: Callable[[], bool] = ntp_reachable):
        self.master = master
        self.port = port
        self.every = every
        self.now = now
        self.synced = synced
        self.set_clock = set_clock
        self.reachable = reachable
        # Вид последней причины, по которой сверка не прошла: в лог только смена вида
        self.trouble = ""

    def start(self) -> None:
        threading.Thread(target=self.run, name="master-clock", daemon=True).start()

    def run(self) -> None:
        while True:
            try:
                self.check()
            except Exception:
                logger.exception("Master clock check failed")
            # sleep идёт по монотонным часам: перевод системных его не сбивает
            time.sleep(self.every)

    def _trouble(self, kind: str, text: str = "") -> None:
        if kind and kind != self.trouble:
            logger.warning(text)
        elif not kind and self.trouble:
            logger.info("Master clock check works again")
        self.trouble = kind

    # Одна сверка; возвращает поправку часов в нс, если часы переведены
    def check(self) -> Optional[int]:
        ip = self.master()
        if not ip or self.synced():
            self._trouble("")
            return None
        started = time.monotonic_ns()
        before = self.now()
        try:
            body = call("GET", f"http://{ip}:{self.port}/time", timeout=2)
        except (HttpError, Unreachable) as e:
            self._trouble("answer", f"Master clock: {ip} did not answer /time: {e}")
            return None
        rtt = time.monotonic_ns() - started
        master_ns = body.get("unix_ns")
        if not isinstance(master_ns, int) or isinstance(master_ns, bool):
            self._trouble("format", f"Master clock: {ip} answered /time without unix_ns")
            return None
        if rtt > MAX_RTT_NS:
            self._trouble("slow", f"Master clock: {ip} answered in {rtt / 1e6:.0f} ms, sample dropped")
            return None
        # Мастер прочёл часы примерно посередине запроса
        shift = master_ns - (before + rtt // 2)
        if abs(shift) <= SLACK_NS:
            self._trouble("")
            return None
        # Спрашивается только перед переводом: без интернета вызов chronyc раз в сверку не нужен
        if self.reachable():
            self._trouble("ntp", f"Master clock: NTP answers, chrony sets the clock ({shift / 1e9:+.3f} s from master)")
            return None
        try:
            self.set_clock(self.now() + shift)
        except OSError as e:
            self._trouble("set", f"Master clock: clock not moved by {shift / 1e9:+.3f} s: {e}")
            return None
        self._trouble("")
        logger.warning(f"Clock moved to master {ip}: {shift / 1e9:+.3f} s (rtt {rtt / 1e6:.1f} ms, "
                       f"master {'NTP-synced' if body.get('synced') else 'not NTP-synced'})")
        return shift
