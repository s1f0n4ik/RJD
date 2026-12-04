from __future__ import annotations

import argparse
import logging
import logging.handlers
import sys
import time
import webbrowser
from pathlib import Path

from app.core import Context
from app.usb import Usb
from app.web import Api, serve

logger = logging.getLogger("installer")
TITLE = "RJD · Установка"


def static_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent)) / "ui"
    return Path(__file__).resolve().parent.parent / "ui" / "dist"


def setup_logging(root: Path) -> None:
    folder = root / "Журнал"
    folder.mkdir(parents=True, exist_ok=True)
    handler = logging.handlers.RotatingFileHandler(folder / "installer.log", maxBytes=5 << 20, backupCount=3, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    logging.basicConfig(level=logging.INFO, handlers=[handler, logging.StreamHandler()])
    logging.getLogger("paramiko").setLevel(logging.WARNING)


def main() -> int:
    parser = argparse.ArgumentParser(description="RJD installer")
    parser.add_argument("--root", type=Path, help="USB root folder (releases, profiles, protocols)")
    parser.add_argument("--browser", action="store_true", help="open the UI in the default browser instead of a window")
    parser.add_argument("--serve", action="store_true", help="only serve the UI, open nothing")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()

    usb = Usb(args.root)
    setup_logging(usb.root)
    ctx = Context(usb)
    ctx.start()
    httpd = serve(Api(ctx), static_dir(), port=args.port)
    url = f"http://127.0.0.1:{httpd.server_address[1]}/"
    logger.info(f"Installer UI at {url}, USB root {usb.root}")

    if args.browser or args.serve:
        if args.browser:
            webbrowser.open(url)
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            return 0
    import webview
    webview.create_window(TITLE, url, width=1280, height=800, min_size=(1100, 700), background_color="#11141a")
    webview.start(private_mode=False, storage_path=str(usb.root / "Журнал" / "webview"))
    ctx.scanner.stop()
    httpd.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
