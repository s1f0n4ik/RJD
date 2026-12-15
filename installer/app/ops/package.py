from __future__ import annotations

import logging
import shlex
import tarfile
from typing import Optional

from app.jobs import Fail, Job
from app.releases import ReleaseFile
from app.ssh import Board, BoardError, CommandError

logger = logging.getLogger(__name__)

INSTALL_ROOT = "/home/guard/varan-install"
MC_DEFAULTS = "/etc/default/media-center"
INSTALL_TIMEOUT = 1200


def loaded_tags(board: Board) -> set[str]:
    # Теги образов varan/* и базы varan-base/* (чистый образ хранит базу 1.0.0 под varan-base), загруженных на плате:
    # по ним видно, от какого выпуска плата может принять дельту
    out = board.run("docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep -E '^varan(-base)?/' || true", sudo=True)
    return {line.split(":", 1)[1] for line in out.split() if ":" in line}


def has_images(board: Board, release: ReleaseFile, role: str) -> bool:
    names = [image.get("name") for image in (release.manifest.get("images") or {}).get(role) or [] if isinstance(image, dict)]
    if not names:
        return False
    quoted = " ".join(shlex.quote(n) for n in names if n)
    return board.run(f"docker image inspect {quoted} >/dev/null 2>&1 && echo yes || echo no", sudo=True).strip() == "yes"


def package_dir(release: ReleaseFile) -> str:
    return f"{INSTALL_ROOT}/{release.tag}"


def send(job: Job, board: Board, release: ReleaseFile, roles: list[str], label: str) -> str:
    # Части выпуска для ролей платы — прямо из файла на флешке; образы, уже загруженные на плате, не передаются
    target = package_dir(release)
    parts = [p for p in release.manifest["parts"] if p["role"] == "all" or p["role"] in roles]
    skip = {f"{role}/images.tar.gz" for role in roles if has_images(board, release, role)}
    parts = [p for p in parts if p["path"] not in skip]
    total = sum(p["size"] for p in parts) or 1
    board.run(f"mkdir -p {shlex.quote(target)}/minion {shlex.quote(target)}/master && chown -R {board.user}: {shlex.quote(INSTALL_ROOT)}", sudo=True)
    board.write_file(f"{target}/manifest.json", _manifest_bytes(release), sudo=False)
    sent = 0
    wanted = {p["path"]: p for p in parts}
    with tarfile.open(release.path, "r:") as tar:
        for member in tar:
            part = wanted.get(member.name)
            if not part:
                continue
            job.check()
            source = tar.extractfile(member)
            base = sent

            def progress(done: int, base=base) -> None:
                job.set_progress((base + done) / total, f"{label}: {member.name}")

            board.put_stream(source, member.size, f"{target}/{member.name}", progress)
            sent += member.size
    if skip:
        job.write(f"{board.ip}: images already loaded, skipped {', '.join(sorted(skip))}")
    _verify(board, target, parts)
    board.run(f"chmod +x {shlex.quote(target)}/*/install.sh {shlex.quote(target)}/*/rollback.sh 2>/dev/null || true")
    return target


def _manifest_bytes(release: ReleaseFile) -> bytes:
    with tarfile.open(release.path, "r:") as tar:
        first = tar.next()
        data = tar.extractfile(first) if first else None
        return data.read() if data else b"{}"


def _verify(board: Board, target: str, parts: list[dict]) -> None:
    names = " ".join(shlex.quote(p["path"]) for p in parts)
    out = board.run(f"cd {shlex.quote(target)} && sha256sum {names}", timeout=600)
    got = {line.split()[1].lstrip("*"): line.split()[0] for line in out.splitlines() if len(line.split()) >= 2}
    bad = [p["path"] for p in parts if got.get(p["path"]) != p["sha256"]]
    if bad:
        raise Fail(f"Плата {board.ip}: файлы выпуска повреждены при передаче", f"sha256 mismatch: {bad}")


def mc_args(master_ip: Optional[str], modules: list[str], local: bool) -> str:
    # Флаги ядра: на мастере адрес мастера — 127.0.0.1
    target = "127.0.0.1" if local or not master_ip else master_ip
    mods = ",".join(m for m in ("birdview", "neural") if m in modules) or "birdview,neural"
    return (f"--rest-port=7777 --signaling-ip=127.0.0.1 --signaling-port=8765 --varan-root=/var/lib/varan --modules={mods} "
            f"--gateway-ip={target} --gateway-port=50051 --detection-ip={target} --detection-port=50052")


def write_mc_flags(board: Board, args: str) -> None:
    content = f"# Флаги ядра, записаны приложением установки\nMC_ARGS=\"{args}\"\n"
    board.write_file(MC_DEFAULTS, content.encode("utf-8"), sudo=True)


def read_mc_args(board: Board) -> str:
    return board.run(f"sed -n 's/^MC_ARGS=//p' {MC_DEFAULTS} 2>/dev/null | tail -1", sudo=True, check=False).strip().strip("'\"")


def install_updater(board: Board, target: str) -> None:
    board.run(f"dpkg -i {shlex.quote(target)}/updater.deb", sudo=True, timeout=300)


def install_role(job: Job, board: Board, target: str, role: str) -> None:
    def line(text: str) -> None:
        if text.strip():
            job.write(f"{board.ip} {role}: {text}")

    try:
        board.run(f"cd {shlex.quote(target)}/{role} && VARAN_UNATTENDED=1 ./install.sh", sudo=True, timeout=INSTALL_TIMEOUT, line=line)
    except CommandError as e:
        last = [l for l in e.output.splitlines() if l.strip()][-1:] or [""]
        raise Fail(f"Плата {board.ip}: установка роли {'мастера' if role == 'master' else 'исполнителя'} не прошла",
                   f"install.sh {role} exited with {e.code}: {last[0]}") from None
    except BoardError as e:
        raise Fail(f"Плата {board.ip}: связь пропала во время установки", str(e)) from None


def cleanup(board: Board, target: str) -> None:
    board.run(f"rm -rf {shlex.quote(target)}", sudo=True, check=False)
