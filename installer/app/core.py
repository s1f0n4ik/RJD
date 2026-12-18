from __future__ import annotations

import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Optional

from app import releases, vault
from app.discovery import Scanner, group
from app.fleet import Fleet
from app.jobs import Jobs
from app.master import Master, MasterError
from app.ops.network import network_backend
from app.ssh import Board, BoardError
from app.usb import Usb

logger = logging.getLogger(__name__)

DETAILS_TTL = 20
STATIONS = ("build", "ver", "prof", "net", "srv", "chk", "wipe")


class Context:
    def __init__(self, usb: Usb):
        self.usb = usb
        self.scanner = Scanner(usb.settings().get("subnet") or None, on_choose=lambda subnet: usb.save_settings({"subnet": subnet}))
        self.jobs = Jobs()
        self.fleet = Fleet(usb.root)
        self.lock = threading.Lock()
        self.details: dict[str, dict] = {}
        # Последние удачно прочитанные сведения мастеров: ими держатся шаги, пока мастер не отвечает
        self.good: dict[str, dict] = {}
        self._pending: set[str] = set()
        self._pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="details")

    def password(self) -> str:
        return vault.board_password()

    def start(self) -> None:
        self.scanner.start()

    # ── Изделия ──

    def grouped(self) -> dict:
        snap = self.scanner.snapshot()
        groups = group(snap["boards"])
        return {**groups, "scan": {k: snap[k] for k in ("scanning", "progress", "nets", "scanned_at", "subnet", "choose", "candidates")}}

    def product(self, master_ip: str) -> Optional[dict]:
        return next((p for p in self.grouped()["products"] if p["master"] == master_ip), None)

    def product_name(self, product: dict) -> str:
        card = (self.details.get(product["master"]) or {}).get("card") or {}
        series, serial = card.get("series") or "", card.get("serial") or ""
        return f"{series} · {serial}".strip(" ·") if series or serial else f"Без карточки · {product['master']}"

    def overview(self) -> dict:
        groups = self.grouped()
        latest = releases.latest(self.usb.releases())
        products = []
        for product in groups["products"]:
            self._refresh(product)
            products.append(self.product_view(product, latest))
        return {"products": products, "new": groups["new"], "legacy": groups["legacy"], "orphans": groups["orphans"],
                "scan": groups["scan"], "latest": latest.view() if latest else None}

    def product_view(self, product: dict, latest: Optional[releases.ReleaseFile] = None) -> dict:
        latest = latest or releases.latest(self.usb.releases())
        details = self.details.get(product["master"]) or {}
        master = product["boards"][0]
        versions = {b["version"] for b in product["boards"] if b["version"]}
        behind = bool(latest and master["version"] and releases.release_key(master["version"]) < releases.release_key(latest.tag))
        job = self.jobs.busy(product["master"])
        return {**product, "name": self.product_name(product), "details": details,
                "version": master["version"], "number": master["number"],
                "version_label": releases.release_label(master["version"], master["number"]),
                "diverged": len(versions) > 1, "behind": behind,
                "route": route(product, details, behind, len(versions) > 1, self.usb.protocols(product["key"])),
                "job": job.view() if job else None}

    def _refresh(self, product: dict) -> None:
        # Сведения с мастера по SSH — в фоне и не чаще раза в 20 с
        ip = product["master"]
        with self.lock:
            known = self.details.get(ip) or {}
            fresh = time.time() - known.get("at", 0) < DETAILS_TTL and not known.get("force")
            if fresh or ip in self._pending or self.jobs.busy(ip):
                return
            self._pending.add(ip)
        self._pool.submit(self._load, product)

    def refresh_now(self, master_ip: str) -> None:
        # Перечитать при ближайшем опросе; прежние сведения остаются на экране, чтобы шаги не сбрасывались
        with self.lock:
            if master_ip in self.details:
                self.details[master_ip] = {**self.details[master_ip], "force": True}

    def _load(self, product: dict) -> None:
        ip = product["master"]
        details: dict = {"at": time.time(), "error": None}
        try:
            with Board(ip, self.password()) as board:
                master = Master(board)
                details["card"] = master.card()
                profiles = master.profiles()
                active = next((p for p in profiles.get("profiles") or [] if p["id"] == profiles.get("active")), None)
                if active:
                    version = next((v for v in active.get("versions") or [] if v["id"] == active.get("version_id")), {})
                    details["profile"] = {"id": active["id"], "name": active["name"], "version": version.get("number")}
                remote = master.remote_settings()
                manual = [r for r in remote.get("servers") or [] if r.get("source") == "manual" and r.get("enabled")]
                details["remote"] = {"enabled": bool(remote.get("enabled")), "server": manual[0]["address"] if manual else None,
                                     "install_allowed": bool(remote.get("install_allowed"))}
                if remote.get("enabled") and manual:
                    try:
                        details["remote"]["connected"] = Master.connected(master.remote_status(), manual[0]["address"])
                    except (BoardError, MasterError, OSError):
                        details["remote"]["connected"] = False
                size = board.run("stat -c %s /storage/journal/tiles/russia.mbtiles 2>/dev/null || echo 0", sudo=True, check=False).strip()
                details["maps"] = int(size) if size.isdigit() else 0
                details["static"] = _static(board)
            for member in product["boards"][1:]:
                try:
                    with Board(member["ip"], self.password()) as board:
                        details["static"] = details["static"] and _static(board)
                except BoardError:
                    details["static"] = False
        except (BoardError, MasterError, vault.VaultError) as e:
            details["error"] = ("Нет связи с мастером по SSH" if isinstance(e, BoardError) else
                                "В сборке нет пароля образа плат" if isinstance(e, vault.VaultError) else "Мастер не ответил")
            logger.warning(f"Details of {ip} failed: {e}")
        except Exception:
            logger.exception(f"Details of {ip} failed")
            details["error"] = "Сведения мастера не прочитаны"
        with self.lock:
            if details["error"]:
                # Мастер не ответил (занят, перезапуск, смена IP): шаги держатся по последним прочитанным сведениям
                previous = self.good.get(ip)
                if previous:
                    details = {**previous, "at": details["at"], "error": details["error"], "stale": True}
            else:
                self.good[ip] = details
            self.details[ip] = details
            self._pending.discard(ip)


def _static(board: Board) -> bool:
    if network_backend(board) != 'nmcli':
        return any(f' {board.ip}/' in line and 'dynamic' not in line.split()
                   for line in board.run('ip -o -4 addr show scope global').splitlines())
    out = board.run("nmcli -t -f TYPE,NAME connection show --active | grep ethernet | head -1 | cut -d: -f2- | "
                    "xargs -I{} nmcli -g ipv4.method connection show '{}'", sudo=True, check=False)
    return out.strip() == "manual"


def route(product: dict, details: dict, behind: bool, diverged: bool, protocols: list[dict]) -> dict:
    # Состояние шагов маршрута: done, warn, err, now (первый невыполненный), todo
    # Сведения прочитаны хоть раз: при неответе мастера шаги держатся по последним, ошибка показывается отдельно
    loaded = bool(details.get("at")) and (not details.get("error") or bool(details.get("stale")))
    state = {"build": "done"}
    state["ver"] = "warn" if behind or diverged else "done"
    state["prof"] = "done" if details.get("profile") else ("todo" if loaded else "unknown")
    state["net"] = "done" if details.get("static") else ("todo" if loaded else "unknown")
    remote = details.get("remote") or {}
    state["srv"] = "done" if remote.get("enabled") and remote.get("server") and details.get("maps") else ("todo" if loaded else "unknown")
    if state["srv"] == "done" and remote.get("connected") is False:
        state["srv"] = "warn"
    last = protocols[0] if protocols else None
    skipped = bool(last and last.get("skipped"))
    state["chk"] = "warn" if skipped else "done" if last and last.get("passed") else ("err" if last else "todo")
    # Очистка — по кнопке; после проверки (или её отмены) шаг не ждёт действий
    state["wipe"] = "done" if state["chk"] in ("done", "warn") else "todo"
    nxt = next((k for k in STATIONS[:-1] if state[k] in ("todo", "unknown")), None)
    if nxt and state[nxt] == "todo":
        state[nxt] = "now"
    # Изделие установлено: все шаги до проверки сделаны, проверка пройдена или отменена
    complete = all(state[k] in ("done", "warn") for k in STATIONS[:-1])
    return {"state": state, "next": nxt, "protocol": last, "skipped": skipped, "complete": complete}
