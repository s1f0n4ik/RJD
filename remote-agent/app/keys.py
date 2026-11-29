# Ключ машины Ed25519 в remote-key.pem (0600); создаётся при первом запуске
import hashlib
import logging
import os
import time
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

logger = logging.getLogger(__name__)


def write_private(path: Path, data: bytes) -> None:
    # Запись через tmp + fsync + rename, права 0600 с момента создания
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    os.chmod(path, 0o600)


class MachineKey:
    def __init__(self, path: Path):
        self.path = path
        self._key: Ed25519PrivateKey | None = None
        self.created_at = 0.0

    def load_or_create(self) -> None:
        try:
            key = serialization.load_pem_private_key(self.path.read_bytes(), password=None)
            if not isinstance(key, Ed25519PrivateKey):
                raise ValueError("not an Ed25519 key")
            self._key = key
            os.chmod(self.path, 0o600)
            self.created_at = self.path.stat().st_mtime
            logger.info(f"Machine key loaded, {self.fingerprint}")
        except FileNotFoundError:
            self.regenerate()
        except (ValueError, TypeError) as error:
            broken = self.path.with_name(f"{self.path.name}.broken-{int(time.time())}")
            os.replace(self.path, broken)
            logger.error(f"Machine key {self.path} is unreadable ({error}), moved to {broken.name}; a new key is created")
            self.regenerate()

    def regenerate(self) -> None:
        key = Ed25519PrivateKey.generate()
        pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
        write_private(self.path, pem)
        self._key = key
        self.created_at = self.path.stat().st_mtime
        logger.info(f"New machine key created, {self.fingerprint}")

    def sign(self, data: bytes) -> bytes:
        return self._key.sign(data)

    @property
    def public_raw(self) -> bytes:
        return self._key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)

    @property
    def fingerprint(self) -> str:
        return "SHA256:" + hashlib.sha256(self.public_raw).hexdigest()
