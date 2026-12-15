# Сборка приложения установки в папку для флешки: python build.py [--out DIR]; пароль образа — RJD_BOARD_PASSWORD_BUILD или вопрос
from __future__ import annotations

import argparse
import getpass
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
NODE = Path(os.environ.get("LOCALAPPDATA", "")) / "most" / "tools" / "node-24.22.0"
NAME = "Установка"
FOLDERS = ["Выпуски", "Профили/Стандартные", "Профили/Свои", "Профили/Проверка", "Ролики", "Карты", "Протоколы"]
TOOLS = ["ffmpeg.exe", "mediamtx.exe"]
README = """RJD · Установка

Запуск: Установка.exe. Права администратора не нужны.

Выпуски\\              файлы varan-update-*.tar (полный и разница)
Профили\\Стандартные\\  профили .varan, обновляются с сервера парка
Профили\\Свои\\         свои профили .varan
Профили\\Проверка\\     тестовые профили комплексной проверки (адрес камер — RJD_CHECK_HOST)
Ролики\\<набор>\\        эталонные ролики и expect.json для проверки
Карты\\tiles\\russia.mbtiles, Карты\\map\\   карта журнала
Протоколы\\            протоколы проверок
server-ca.pem         сертификат УЦ сервера парка, если он свой
"""


def run(command: list[str], cwd: Path, env: dict | None = None) -> None:
    print("$", " ".join(command), flush=True)
    subprocess.run(command, cwd=cwd, check=True, env=env)


def build_ui() -> None:
    env = {**os.environ, "PATH": f"{NODE}{os.pathsep}{os.environ.get('PATH', '')}"}
    npm = str(NODE / "npm.cmd") if (NODE / "npm.cmd").is_file() else "npm"
    if not (HERE / "ui" / "node_modules").is_dir():
        run([npm, "install", "--no-audit", "--no-fund"], HERE / "ui", env)
    run([npm, "run", "build"], HERE / "ui", env)


def seal_password() -> None:
    sys.path.insert(0, str(HERE))
    from app import vault
    password = os.environ.get("RJD_BOARD_PASSWORD_BUILD") or getpass.getpass("Пароль образа плат: ")
    if not password:
        sys.exit("board password is required")
    vault.seal(password)


def build_exe(work: Path) -> Path:
    import PyInstaller.__main__
    PyInstaller.__main__.run([
        str(HERE / "app" / "main.py"), "--name", NAME, "--noconfirm", "--windowed", "--onedir",
        "--paths", str(HERE), "--distpath", str(work / "dist"), "--workpath", str(work / "build"), "--specpath", str(work),
        "--add-data", f"{HERE / 'ui' / 'dist'}{os.pathsep}ui",
        "--add-data", f"{HERE / 'app' / 'vault.bin'}{os.pathsep}app",
        "--collect-submodules", "app", "--hidden-import", "webview.platforms.edgechromium", "--hidden-import", "clr",
    ])
    return work / "dist" / NAME


def layout(built: Path, out: Path) -> None:
    if out.exists():
        for item in (built.name, "_internal", f"{NAME}.exe"):
            target = out / item
            if target.is_dir():
                shutil.rmtree(target)
    out.mkdir(parents=True, exist_ok=True)
    for item in built.iterdir():
        target = out / item.name
        if item.is_dir():
            shutil.copytree(item, target, dirs_exist_ok=True)
        else:
            shutil.copy2(item, target)
    for folder in FOLDERS:
        (out / folder).mkdir(parents=True, exist_ok=True)
    tools = out / "tools"
    tools.mkdir(exist_ok=True)
    missing = []
    for name in TOOLS:
        source = HERE / "tools" / name
        if source.is_file():
            shutil.copy2(source, tools / name)
        else:
            missing.append(name)
    (out / "Прочти.txt").write_text(README, encoding="utf-8")
    print(f"\nready: {out}")
    if missing:
        print(f"WARNING: no {', '.join(missing)} in installer/tools: the check will not stream reference clips")


def main() -> int:
    parser = argparse.ArgumentParser(description="build the installer folder for a USB stick")
    parser.add_argument("--out", type=Path, default=HERE / "dist" / "RJD-Установка")
    parser.add_argument("--skip-ui", action="store_true")
    parser.add_argument("--keep-vault", action="store_true", help="use the already sealed app/vault.bin, do not ask for the password")
    args = parser.parse_args()
    if not args.skip_ui:
        build_ui()
    if not (args.keep_vault and (HERE / "app" / "vault.bin").is_file()):
        seal_password()
    work = HERE / "build"
    built = build_exe(work)
    layout(built, args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
