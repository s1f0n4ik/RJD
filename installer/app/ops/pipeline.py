from __future__ import annotations

import logging
import threading

from app.jobs import Cancelled, Fail, Job, Sub
from app.ops import assemble, memtest, network, server

logger = logging.getLogger(__name__)

STEPS = ["Сборка изделия", "Постоянные адреса", "Подключение к серверу", "Карта на мастере", "Тест памяти плат"]


def plan(request: dict) -> dict:
    # Что делать после сборки, выбранное до её начала: адреса плат (старый → новый) и тест памяти
    after = request.get("after") or {}
    ips: list[str] = request["boards"]
    addresses = {ip: ((after.get("addresses") or {}).get(ip) or ip).strip() for ip in ips}
    return {"set_ip": bool(after.get("set_ip")), "addresses": addresses, "prefix": int(after.get("prefix") or 24),
            "gateway": (after.get("gateway") or "").strip(), "memtest": bool(after.get("memtest"))}


def _short(ip: str) -> str:
    return "." + ip.rsplit(".", 1)[-1]


def run(job: Job, ctx, request: dict) -> dict:
    # Сборка → адреса → сервер и карта вместе с тестом памяти. Один запуск, дальше всё идёт само
    todo = plan(request)
    ips: list[str] = request["boards"]
    master = request["master"]

    job.mark(0, "now")
    built = assemble.run(Sub(job, 0, assemble.STEPS), ctx, request)
    job.mark(0, "done", built.get("release", ""))

    boards = ips
    if todo["set_ip"]:
        job.mark(1, "now")
        # Дальше изделие отвечает уже по новым адресам: задание следует за мастером
        moved = network.run(Sub(job, 1, network.STEPS), ctx,
                            {"master": master, "addresses": todo["addresses"], "prefix": todo["prefix"], "gateway": todo["gateway"]})
        master = moved["master"]
        boards = [todo["addresses"][ip] for ip in ips]
        job.product = master
        changed = [f"{_short(old)} → {_short(new)}" for old, new in todo["addresses"].items() if old != new]
        job.mark(1, "done", ", ".join(changed) if changed else "адреса закреплены")
    else:
        job.mark(1, "skip", "не задавались")

    # Невозвратная точка пройдена; дальше отмена останавливает только оставшееся
    job.cancellable = True
    failures: dict[str, Fail] = {}
    stopped: list[Cancelled] = []
    results: dict[str, dict] = {}

    def guarded(key: str, action) -> None:
        try:
            results[key] = action() or {}
        except Cancelled as e:
            stopped.append(e)
        except Fail as e:
            failures[key] = e
        except Exception as e:
            logger.exception(f"Pipeline part {key} failed")
            failures[key] = Fail("Внутренняя ошибка приложения, подробности в журнале", f"{type(e).__name__}: {e}")

    def link_and_maps() -> None:
        job.mark(2, "now")
        if not ctx.fleet.signed_in:
            job.mark(2, "skip", "установщик не вошёл на сервер парка")
        else:
            guarded("link", lambda: server.link(Sub(job, 2, server.LINK_STEPS, detail_only=True), ctx,
                                                {"master": master, "install_allowed": True}))
            warning = results.get("link", {}).get("warning")
            if warning:
                job.mark(2, "warn", warning)
            else:
                _finish(2, "link", lambda r: "подключено")
        job.mark(3, "now")
        if not ctx.usb.maps()["tiles"]:
            job.mark(3, "skip", "на флешке нет карты")
        else:
            guarded("maps", lambda: server.copy_maps(Sub(job, 3, server.MAP_STEPS, detail_only=True), ctx, {"master": master}))
            _finish(3, "maps", lambda r: "скопирована")

    def memory() -> None:
        job.mark(4, "now")
        guarded("memtest", lambda: memtest.run(Sub(job, 4, memtest.STEPS, detail_only=True), ctx, {"boards": boards}))
        _finish(4, "memtest", memtest.summary)

    def _finish(index: int, key: str, describe) -> None:
        if key in failures:
            job.mark(index, "err", failures[key].text)
        elif key in results:
            job.mark(index, "done", describe(results[key]))

    if not todo["memtest"]:
        job.mark(4, "skip", "выключен")
    threads = [threading.Thread(target=link_and_maps, name="pipeline-server", daemon=True)]
    if todo["memtest"]:
        threads.append(threading.Thread(target=memory, name="pipeline-memtest", daemon=True))
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    if stopped:
        raise stopped[0]
    problems = [f"{name}: {fail.text}" for name, fail in ((_part(k), v) for k, v in failures.items())]
    memory_result = results.get("memtest")
    if memory_result and memory_result["failed"]:
        job.mark(4, "err", memtest.summary(memory_result))
        problems.append("тест памяти: " + ", ".join(f"{_short(ip)} — {memory_result['boards'][ip]['text']}" for ip in memory_result["failed"]))
    result = {"master": master, "boards": boards, "release": built.get("release"), "memtest": (memory_result or {}).get("boards")}
    if problems:
        # Изделие собрано; что именно не сделано — в тексте отказа и в шагах
        job.result = result
        raise Fail("Изделие собрано, но не всё выполнено: " + "; ".join(problems), "\n".join(f"{k}: {v.detail or v.text}" for k, v in failures.items()))
    return result


def _part(key: str) -> str:
    return {"link": "сервер парка", "maps": "карта", "memtest": "тест памяти"}[key]
