from __future__ import annotations

import logging
import threading
import time
import traceback
import uuid
from typing import Callable, Optional

logger = logging.getLogger(__name__)

LOG_LINES = 400


class Fail(Exception):
    # Отказ с текстом для монтажника: короткий, по-русски
    def __init__(self, text: str, detail: str = ""):
        super().__init__(text)
        self.text = text
        self.detail = detail


class Cancelled(Exception):
    pass


class Job:
    def __init__(self, kind: str, title: str, product: Optional[str], steps: list[str]):
        self.id = uuid.uuid4().hex[:12]
        self.kind = kind
        self.title = title
        self.product = product
        self.steps = [{"title": s, "state": "todo", "detail": ""} for s in steps]
        self.state = "running"
        self.error: Optional[str] = None
        self.result: dict = {}
        self.log: list[str] = []
        self.progress: Optional[float] = None
        self.note = ""
        self.started = time.time()
        self.finished: Optional[float] = None
        self.lock = threading.Lock()
        self.cancel_event = threading.Event()
        self.cancellable = True

    def step(self, index: int, state: str = "now", detail: str = "") -> None:
        with self.lock:
            for i, item in enumerate(self.steps):
                if i < index and item["state"] in ("todo", "now"):
                    item["state"] = "done"
            self.steps[index].update(state=state, detail=detail)
            self.progress = None
        self.write(f"== {self.steps[index]['title']}{': ' + detail if detail else ''}")

    def detail(self, index: int, detail: str) -> None:
        with self.lock:
            self.steps[index]["detail"] = detail

    def set_progress(self, value: Optional[float], note: str = "") -> None:
        with self.lock:
            self.progress = value
            self.note = note

    def write(self, line: str) -> None:
        stamp = time.strftime("%H:%M:%S")
        with self.lock:
            self.log.append(f"{stamp} {line}")
            del self.log[:-LOG_LINES]

    def check(self) -> None:
        if self.cancel_event.is_set():
            raise Cancelled()

    def view(self) -> dict:
        with self.lock:
            return {"id": self.id, "kind": self.kind, "title": self.title, "product": self.product, "steps": [dict(s) for s in self.steps],
                    "state": self.state, "error": self.error, "result": self.result, "log": list(self.log[-80:]),
                    "progress": self.progress, "note": self.note, "started": self.started, "finished": self.finished,
                    "cancellable": self.cancellable and self.state == "running"}


class Jobs:
    def __init__(self):
        self.lock = threading.Lock()
        self.items: dict[str, Job] = {}

    def busy(self, product: Optional[str]) -> Optional[Job]:
        with self.lock:
            return next((j for j in self.items.values() if j.state == "running" and product and j.product == product), None)

    def start(self, kind: str, title: str, product: Optional[str], steps: list[str], work: Callable[[Job], dict]) -> Job:
        with self.lock:
            running = next((j for j in self.items.values() if j.state == "running" and product and j.product == product), None)
            if running:
                raise Fail(f"С этим изделием уже идёт «{running.title}»")
            job = Job(kind, title, product, steps)
            self.items[job.id] = job
        threading.Thread(target=self._run, args=(job, work), name=f"job-{kind}", daemon=True).start()
        return job

    def _run(self, job: Job, work: Callable[[Job], dict]) -> None:
        try:
            result = work(job) or {}
            with job.lock:
                job.result = result
                job.state = "done"
                for item in job.steps:
                    if item["state"] in ("todo", "now"):
                        item["state"] = "done" if item["state"] == "now" else item["state"]
        except Cancelled:
            with job.lock:
                job.state = "cancelled"
                job.error = "Остановлено"
            job.write("cancelled")
        except Fail as e:
            self._failed(job, e.text, e.detail)
        except Exception as e:
            logger.exception(f"Job {job.kind} failed")
            self._failed(job, "Внутренняя ошибка приложения, подробности в журнале", f"{type(e).__name__}: {e}\n{traceback.format_exc()}")
        finally:
            with job.lock:
                job.finished = time.time()
                job.progress = None

    @staticmethod
    def _failed(job: Job, text: str, detail: str) -> None:
        with job.lock:
            job.state = "failed"
            job.error = text
            for item in job.steps:
                if item["state"] == "now":
                    item["state"] = "err"
        if detail:
            job.write(detail)
        job.write(f"failed: {text}")

    def get(self, job_id: str) -> Optional[Job]:
        with self.lock:
            return self.items.get(job_id)

    def cancel(self, job_id: str) -> bool:
        job = self.get(job_id)
        if not job or job.state != "running" or not job.cancellable:
            return False
        job.cancel_event.set()
        return True

    def recent(self) -> list[dict]:
        with self.lock:
            items = sorted(self.items.values(), key=lambda j: j.started, reverse=True)[:30]
        return [j.view() for j in items]
