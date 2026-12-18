# Сборка приложения установки в папку для флешки: python build.py [--out DIR]; пароль образа — RJD_BOARD_PASSWORD_BUILD или вопрос
from __future__ import annotations

import argparse
import getpass
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
NODE = Path(os.environ.get("LOCALAPPDATA", "")) / "most" / "tools" / "node-24.22.0"
NAME = "Установка"
FOLDERS = ["Выпуски", "Профили/Стандартные", "Профили/Свои", "Профили/Проверка", "Ролики", "Карты", "Протоколы"]
MAC = sys.platform == "darwin"
TOOLS = ["ffmpeg", "mediamtx"] if MAC else ["ffmpeg.exe", "mediamtx.exe"]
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
    if MAC:
        work.mkdir(parents=True, exist_ok=True)
        icons = work / 'RJD.iconset'
        icons.mkdir(exist_ok=True)
        svg = HERE.parent / 'shit/frontend/public/favicon.svg'
        for size in (16, 32, 128, 256, 512):
            for scale, suffix in ((1, ''), (2, '@2x')):
                px = str(size * scale)
                run(['sips', '-s', 'format', 'png', '-z', px, px, str(svg), '--out', str(icons / f'icon_{size}x{size}{suffix}.png')], work)
        run(['iconutil', '-c', 'icns', str(icons)], work)
        platform_args = ['--osx-bundle-identifier', 'ru.varan.installer', '--icon', str(work / 'RJD.icns'),
                         '--hidden-import', 'webview.platforms.cocoa']
    else:
        platform_args = ['--add-data', f"{HERE / 'app' / 'vault.bin'}{os.pathsep}app",
                         '--hidden-import', 'webview.platforms.edgechromium', '--hidden-import', 'clr']
    PyInstaller.__main__.run([
        str(HERE / "app" / "main.py"), "--name", NAME, "--noconfirm", "--windowed", "--onedir",
        "--paths", str(HERE), "--distpath", str(work / "dist"), "--workpath", str(work / "build"), "--specpath", str(work),
        "--add-data", f"{HERE / 'ui' / 'dist'}{os.pathsep}ui",
        "--collect-submodules", "app", *platform_args,
    ])
    built = work / "dist" / (f"{NAME}.app" if MAC else NAME)
    if MAC:
        run(['plutil', '-replace', 'NSLocalNetworkUsageDescription', '-string',
             'Поиск плат стенда и установка ПО по локальной сети.', str(built / 'Contents/Info.plist')], work)
        run(['codesign', '--force', '--sign', '-', str(built)], work)
    return built


def layout(built: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    if MAC:
        target = out / built.name
        # Finder может открыть промежуточную .app с пустыми папками рядом.
        if built.resolve() != target.resolve():
            if target.is_dir() and not target.is_symlink():
                shutil.rmtree(target)
            elif target.is_symlink():
                target.unlink()
            shutil.move(str(built), str(target))
    else:
        if (out / '_internal').is_dir():
            shutil.rmtree(out / '_internal')
        shutil.copytree(built, out, dirs_exist_ok=True)
    for folder in FOLDERS:
        (out / folder).mkdir(parents=True, exist_ok=True)
    tools = out / "tools"
    tools.mkdir(exist_ok=True)
    missing = []
    for name in TOOLS:
        source = HERE / "tools" / name
        if source.is_file():
            if MAC:
                # У программ Homebrew часто режим 0555. Заменяем файл целиком.
                tmp = tools / f'.{name}.new'
                tmp.unlink(missing_ok=True)
                shutil.copy2(source, tmp)
                tmp.replace(tools / name)
            else:
                shutil.copy2(source, tools / name)
        else:
            missing.append(name)
    text = README
    if MAC:
        text = text.replace('Установка.exe', 'Установка.app').replace('\\', '/')
        text += '\nПароль guard берётся из связки ключей этого Mac (служба rjd-boards-guard).\n'
    (out / "Прочти.txt").write_text(text, encoding="utf-8")
    print(f"\nready: {out}")
    if missing:
        print(f"WARNING: no {', '.join(missing)} in installer/tools: the check will not stream reference clips")


def windows_kit(out: Path) -> None:
    # Только исходники и тот же ui/dist, что в приложении. Без vault.bin и данных стенда.
    archive = out / 'RJD-Windows-build.zip'
    tmp = archive.with_suffix('.zip.tmp')
    with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED) as kit:
        for name in ('build.py', 'build-windows.cmd', 'requirements.txt', 'README.md', 'UPDATE-WINDOWS.md', 'checks/core-check.py'):
            kit.write(HERE / name, 'RJD-Windows/' + name)
        kit.writestr('RJD-Windows/tools/', '')
        for pattern in ('app/**/*.py', 'ui/dist/**/*', 'tools/ffmpeg.exe', 'tools/mediamtx.exe'):
            for path in sorted(HERE.glob(pattern)):
                if path.is_file() and not path.is_symlink():
                    kit.write(path, 'RJD-Windows/' + path.relative_to(HERE).as_posix())
    tmp.replace(archive)
    print(f'Windows build kit: {archive}')


def main() -> int:
    parser = argparse.ArgumentParser(description="build the installer folder for a USB stick")
    parser.add_argument("--out", type=Path, default=HERE / "dist" / "RJD-Установка")
    parser.add_argument("--skip-ui", action="store_true")
    parser.add_argument("--windows-kit", action="store_true", help="also package Windows sources with the same compiled UI")
    parser.add_argument("--keep-vault", action="store_true", help="use the already sealed app/vault.bin, do not ask for the password")
    args = parser.parse_args()
    if not args.skip_ui:
        build_ui()
    if not MAC and not (args.keep_vault and (HERE / "app" / "vault.bin").is_file()):
        seal_password()
    work = HERE / "build"
    built = build_exe(work)
    layout(built, args.out)
    if args.windows_kit or (MAC and (args.out / 'RJD-Windows-build.zip').is_file()):
        windows_kit(args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
