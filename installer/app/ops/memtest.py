from __future__ import annotations

import logging
import re
import shlex
import threading
from collections import Counter

from app.jobs import Cancelled, Fail, Job
from app.ssh import Board, BoardError

logger = logging.getLogger(__name__)

STEPS = ["Тест памяти memtester"]
# Половина свободной памяти платы, не больше 2 ГБ: службы не останавливаются, плата не уходит в своп
MAX_MB = 2048
MIN_MB = 64
# Тестов в одном проходе memtester 4.5; по числу готовых считается ход
TESTS_IN_LOOP = 17
RUN_TIMEOUT = 3 * 3600
EXIT_MARK = "MEMTEST-EXIT"
TEST_LINE = re.compile(r"^ {2}([A-Za-z][A-Za-z0-9 \-]*?)\s*:")
SIZE_COMMAND = "awk '/MemAvailable/{v=int($2/2048); print (v>%d?%d:v)}' /proc/meminfo" % (MAX_MB, MAX_MB)
FIND_COMMAND = "command -v memtester || ls /usr/local/bin/memtester 2>/dev/null"


def clean(raw: str) -> str:
    # memtester рисует ход тестов забоем: «setting 1» и столько же \b. Забой стирает символ, остаётся итог строки
    out: list[str] = []
    for char in raw:
        if char == "\b":
            if out:
                out.pop()
        elif char != "\r":
            out.append(char)
    return "".join(out).rstrip()


class Report:
    # Разбор вывода memtester по строкам одной платы
    def __init__(self) -> None:
        self.test = ""
        self.passed = 0
        self.failures: Counter[str] = Counter()
        self.first: dict[str, str] = {}
        self.exit_code: int | None = None

    def feed(self, raw: str) -> str | None:
        # Возвращает текст для журнала, если строка важная: тест пройден, первая ошибка теста, код выхода
        line = clean(raw)
        found = TEST_LINE.match(line)
        if found:
            self.test = found.group(1).strip()
        if EXIT_MARK in line:
            tail = line.rsplit(EXIT_MARK, 1)[1].strip()
            self.exit_code = int(tail) if tail.isdigit() else -1
            return None
        if "FAILURE" in line:
            message = "FAILURE" + line.split("FAILURE", 1)[1]
            self.failures[self.test] += 1
            if self.test not in self.first:
                self.first[self.test] = message
                return f"{self.test or 'тест'}: {message}"
            return None
        if found and line.endswith("ok"):
            self.passed += 1
            return f"{self.test}: ok"
        return None

    @property
    def errors(self) -> int:
        return sum(self.failures.values())

    def verdict(self) -> tuple[bool, str]:
        if self.errors:
            tests = ", ".join(f"{name or 'тест'} — {n}" for name, n in self.failures.items())
            return False, f"ошибки памяти: {self.errors} ({tests})"
        if self.exit_code is None:
            return False, "тест оборвался: код выхода не получен"
        if self.exit_code == 1:
            return False, "memtester не смог выделить и заблокировать память"
        if self.exit_code != 0:
            return False, f"memtester завершился с кодом {self.exit_code}"
        return True, "память исправна"


def _test_board(job: Job, ctx, ip: str, state: dict, lock: threading.Lock) -> dict:
    result = {"ip": ip, "ok": False, "mb": 0, "text": "", "errors": 0, "failures": {}}
    board = Board(ip, ctx.password())
    try:
        try:
            board.connect()
            found = board.run(FIND_COMMAND, check=False).strip().splitlines()
            if not found:
                result["text"] = "на плате нет memtester"
                return result
            size = board.run(SIZE_COMMAND, check=False).strip()
            mb = int(size) if size.isdigit() else 0
            if mb < MIN_MB:
                result["text"] = f"мало свободной памяти для теста: {mb} МБ"
                return result
            result["mb"] = mb
            job.write(f"{ip}: memtester {found[0]}, {mb} MB, one loop")
            report = Report()

            def on_line(raw: str) -> None:
                job.check()
                note = report.feed(raw)
                if note:
                    job.write(f"{ip}: {note}")
                with lock:
                    state[ip] = report.passed
                    done = sum(state.values()) / (TESTS_IN_LOOP * len(state))
                    job.set_progress(min(done, 1.0), "Память: " + ", ".join(f".{k.rsplit('.', 1)[-1]} {v} из {TESTS_IN_LOOP}" for k, v in state.items()))

            command = f"{shlex.quote(found[0])} {mb}M 1; echo \"{EXIT_MARK} $?\""
            try:
                board.run(command, sudo=True, timeout=RUN_TIMEOUT, check=False, line=on_line)
            except (Cancelled, BoardError):
                # Обрыв или отмена: memtester не должен остаться на плате и держать память
                try:
                    with Board(ip, ctx.password()) as other:
                        other.run("pkill -x memtester", sudo=True, check=False, timeout=20)
                except BoardError:
                    pass
                raise
            result["ok"], result["text"] = report.verdict()
            result["errors"] = report.errors
            result["failures"] = dict(report.failures)
            return result
        except BoardError as e:
            result["text"] = "связь с платой потеряна во время теста"
            logger.warning(f"Memtest of {ip} lost the board: {e}")
            return result
    finally:
        board.close()


def run(job: Job, ctx, request: dict) -> dict:
    # Все платы одновременно, по одному проходу memtester; ошибки платы не прерывают остальные
    ips: list[str] = request["boards"]
    job.step(0)
    state = {ip: 0 for ip in ips}
    lock = threading.Lock()
    results: dict[str, dict] = {}
    errors: list[BaseException] = []

    def work(ip: str) -> None:
        try:
            results[ip] = _test_board(job, ctx, ip, state, lock)
        except BaseException as e:
            errors.append(e)

    threads = [threading.Thread(target=work, args=(ip,), name=f"memtest-{ip}", daemon=True) for ip in ips]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    for e in errors:
        if isinstance(e, Cancelled):
            raise e
    for e in errors:
        raise Fail("Тест памяти прерван внутренней ошибкой", f"{type(e).__name__}: {e}")
    for ip in ips:
        job.write(f"{ip}: {'OK' if results[ip]['ok'] else 'FAIL'} {results[ip]['text']}")
    failed = [ip for ip in ips if not results[ip]["ok"]]
    return {"boards": results, "failed": failed}


def summary(result: dict) -> str:
    # Строка итога для подписи шага: «.2 исправна, .3 — ошибки памяти: 12»
    parts = []
    for ip, row in result["boards"].items():
        short = "." + ip.rsplit(".", 1)[-1]
        parts.append(f"{short} исправна" if row["ok"] else f"{short} — {row['text']}")
    return "; ".join(parts)
