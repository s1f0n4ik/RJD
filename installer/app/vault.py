from __future__ import annotations

import hashlib
import os
import secrets
import subprocess
import sys
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

VAULT = Path(__file__).with_name("vault.bin")
_PEPPER = b"rjd-installer/vault/v1"


class VaultError(Exception):
    pass


def _key() -> bytes:
    return hashlib.sha256(_PEPPER + b"/" + __name__.encode()).digest()


def seal(password: str, path: Path = VAULT) -> None:
    # Пароль образа плат в сборку приложения: зашифрован, в открытом виде не хранится
    nonce = secrets.token_bytes(12)
    path.write_bytes(nonce + AESGCM(_key()).encrypt(nonce, password.encode("utf-8"), _PEPPER))


def board_password(path: Path = VAULT) -> str:
    # Для разработки — из окружения; в сборке — из vault.bin рядом с модулем
    if os.environ.get("RJD_BOARD_PASSWORD"):
        return os.environ["RJD_BOARD_PASSWORD"]
    if sys.platform == "darwin" and path == VAULT:
        result = subprocess.run(['/usr/bin/security', 'find-generic-password', '-s', 'rjd-boards-guard', '-w'],
                                capture_output=True, text=True)
        password = result.stdout.rstrip('\r\n')
        if result.returncode or not password:
            raise VaultError('Нет доступа к rjd-boards-guard в связке ключей macOS')
        return password
    try:
        blob = path.read_bytes()
        return AESGCM(_key()).decrypt(blob[:12], blob[12:], _PEPPER).decode("utf-8")
    except (OSError, ValueError) as e:
        raise VaultError(f"Board password is not available: {e}") from None
    except Exception as e:
        raise VaultError(f"Board password vault is damaged: {type(e).__name__}") from None
