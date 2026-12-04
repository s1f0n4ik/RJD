# Собственный УЦ сервера и сертификаты: для туннелей агентов (10443) и портала с машинами (8443, 8445)

import datetime
import hashlib
import ipaddress
import json
import logging
import os
import shutil
import ssl
import tempfile
import time
from pathlib import Path
from typing import Optional

from cryptography import x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

logger = logging.getLogger(__name__)

CA_KEY, CA_PEM = "ca.key", "ca.pem"
SERVER_KEY, SERVER_PEM = "server.key", "server.pem"
# Пара заказчика для порта: указатель <роль>-custom.json на каталог поколения certs/<роль>-<время>/
CA_DAYS = 20 * 365
SERVER_DAYS = 397
RENEW_BEFORE_DAYS = 30
CN_MAX = 64


def _write(path: Path, data: bytes, private: bool) -> None:
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600 if private else 0o644)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    os.replace(tmp, path)


def _key_pem(key) -> bytes:
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())


def _spki(public_key) -> bytes:
    return public_key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)


def _now() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc)


def _cn(text: str) -> str:
    # CN ограничен 64 символами; полное имя сервера всегда в SAN
    return text if len(text) <= CN_MAX else "RJD Monitor"


def check_names(domain: str, ips: list[str]) -> None:
    if domain and (len(domain) > 253 or any(not 1 <= len(label) <= 63 for label in domain.split("."))):
        raise ValueError(f"Bad domain: {domain}")
    for ip in ips:
        ipaddress.ip_address(ip)
    if not domain and not ips:
        raise ValueError("Server certificate needs a domain or at least one IP address")


def create_ca(data_dir: Path, label: str) -> None:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, _cn(f"RJD Monitor CA {label}"))])
    now = _now()
    cert = (
        x509.CertificateBuilder()
        .subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5)).not_valid_after(now + datetime.timedelta(days=CA_DAYS))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(x509.KeyUsage(digital_signature=False, content_commitment=False, key_encipherment=False,
                                     data_encipherment=False, key_agreement=False, key_cert_sign=True, crl_sign=True,
                                     encipher_only=False, decipher_only=False), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    _write(data_dir / CA_KEY, _key_pem(key), True)
    _write(data_dir / CA_PEM, cert.public_bytes(serialization.Encoding.PEM), False)


def server_names(domain: str, ips: list[str]) -> tuple[list[str], list[str]]:
    names = [domain, f"*.{domain}"] if domain else []
    return names, [str(ipaddress.ip_address(ip)) for ip in ips]


def _load_ca(data_dir: Path):
    ca_key = serialization.load_pem_private_key((data_dir / CA_KEY).read_bytes(), password=None)
    ca_cert = x509.load_pem_x509_certificate((data_dir / CA_PEM).read_bytes())
    if _spki(ca_key.public_key()) != _spki(ca_cert.public_key()):
        raise ValueError("ca.key does not match ca.pem")
    return ca_key, ca_cert


def issue_server(data_dir: Path, domain: str, ips: list[str]) -> None:
    check_names(domain, ips)
    ca_key, ca_cert = _load_ca(data_dir)
    names, addresses = server_names(domain, ips)
    key = ec.generate_private_key(ec.SECP256R1())
    now = _now()
    san = [x509.DNSName(n) for n in names] + [x509.IPAddress(ipaddress.ip_address(a)) for a in addresses]
    cert = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, _cn((names or addresses)[0]))]))
        .issuer_name(ca_cert.subject).public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5)).not_valid_after(now + datetime.timedelta(days=SERVER_DAYS))
        .add_extension(x509.SubjectAlternativeName(san), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
        .sign(ca_key, hashes.SHA256())
    )
    # Ключ раньше сертификата: при обрыве между записями проверка пары заметит расхождение и выпустит заново
    _write(data_dir / SERVER_KEY, _key_pem(key), True)
    _write(data_dir / SERVER_PEM, cert.public_bytes(serialization.Encoding.PEM) + ca_cert.public_bytes(serialization.Encoding.PEM), False)
    logger.info("Server certificate issued for %s, valid until %s", ", ".join(names + addresses), cert.not_valid_after_utc.isoformat())


def leaf(path: Path) -> Optional[x509.Certificate]:
    try:
        return x509.load_pem_x509_certificate(path.read_bytes())
    except (OSError, ValueError):
        return None


def server_problem(data_dir: Path, domain: str, ips: list[str]) -> Optional[str]:
    # Пригоден ли выданный собственным УЦ сертификат: пара с ключом, подпись УЦ, имена, срок
    cert = leaf(data_dir / SERVER_PEM)
    if not cert:
        return "no server certificate"
    try:
        key = serialization.load_pem_private_key((data_dir / SERVER_KEY).read_bytes(), password=None)
    except (OSError, ValueError, TypeError):
        return "no server key"
    if _spki(key.public_key()) != _spki(cert.public_key()):
        return "server key does not match the certificate"
    ca_cert = leaf(data_dir / CA_PEM)
    try:
        cert.verify_directly_issued_by(ca_cert)
    except (ValueError, TypeError, InvalidSignature, AttributeError):
        return "server certificate is not issued by ca.pem"
    names, addresses = server_names(domain, ips)
    try:
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    except x509.ExtensionNotFound:
        return "no SAN"
    if set(san.get_values_for_type(x509.DNSName)) != set(names) or {str(a) for a in san.get_values_for_type(x509.IPAddress)} != set(addresses):
        return "SAN differs from server.json"
    now = _now()
    if cert.not_valid_before_utc > now:
        return "server certificate is not valid yet"
    if cert.not_valid_after_utc - now <= datetime.timedelta(days=RENEW_BEFORE_DAYS):
        return "expires soon"
    return None


def ca_problem(data_dir: Path) -> Optional[str]:
    # Сможет ли сервер продлевать свой сертификат: ключ УЦ на месте, к сертификату подходит, УЦ действует
    try:
        _, ca_cert = _load_ca(data_dir)
    except (OSError, ValueError, TypeError) as error:
        return f"CA is unusable: {error}"
    now = _now()
    if not ca_cert.not_valid_before_utc <= now < ca_cert.not_valid_after_utc:
        return "CA certificate is outside its validity period"
    return None


def renew_if_needed(data_dir: Path, domain: str, ips: list[str]) -> bool:
    # Сертификат собственного УЦ продлевается и перевыпускается сам: агенты проверяют УЦ, а не конкретный сертификат
    trouble = ca_problem(data_dir)
    if trouble:
        logger.error("Server certificate cannot be renewed: %s", trouble)
        return False
    problem = server_problem(data_dir, domain, ips)
    if not problem:
        return False
    logger.warning("Server certificate is reissued: %s", problem)
    issue_server(data_dir, domain, ips)
    return True


def _pointer(data_dir: Path, role: str) -> Path:
    return data_dir / f"{role}-custom.json"


def pair(data_dir: Path, role: str) -> tuple[Path, Path]:
    # Сертификат и ключ для порта: пара заказчика, если она установлена, иначе выданная собственным УЦ
    try:
        pointer = json.loads(_pointer(data_dir, role).read_text(encoding="utf-8"))
        cert, key = data_dir / pointer["cert"], data_dir / pointer["key"]
        if cert.exists() and key.exists():
            return cert, key
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return data_dir / SERVER_PEM, data_dir / SERVER_KEY


def pair_digest(cert: Path, key: Path) -> str:
    # Отпечаток всей загружаемой пары: смена промежуточной цепочки при прежнем сертификате тоже видна
    try:
        return hashlib.sha256(cert.read_bytes() + b"\0" + key.read_bytes()).hexdigest()
    except OSError:
        return ""


def check_custom(cert_path: Path, key_path: Path) -> tuple[bytes, bytes]:
    # Проверка пары заказчика до установки: ключ к сертификату, загрузка в TLS; результат — цепочка и ключ PEM
    certs = x509.load_pem_x509_certificates(cert_path.read_bytes())
    key = serialization.load_pem_private_key(key_path.read_bytes(), password=None)
    if _spki(certs[0].public_key()) != _spki(key.public_key()):
        raise ValueError("Certificate does not match the private key")
    chain = b"".join(c.public_bytes(serialization.Encoding.PEM) for c in certs)
    with tempfile.TemporaryDirectory() as tmp:
        (Path(tmp) / "c.pem").write_bytes(chain)
        (Path(tmp) / "k.pem").write_bytes(_key_pem(key))
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(Path(tmp) / "c.pem", Path(tmp) / "k.pem")
    return chain, _key_pem(key)


def install_custom(data_dir: Path, role: str, chain: bytes, key_pem: bytes) -> None:
    # Новое поколение в своём каталоге, затем одна атомарная замена указателя; прежние поколения удаляются
    generation = f"certs/{role}-{time.time_ns()}"
    folder = data_dir / generation
    folder.mkdir(parents=True, mode=0o700)
    _write(folder / "key.pem", key_pem, True)
    _write(folder / "cert.pem", chain, False)
    _write(_pointer(data_dir, role), json.dumps({"cert": f"{generation}/cert.pem", "key": f"{generation}/key.pem"}).encode(), False)
    for old in (data_dir / "certs").glob(f"{role}-*"):
        if old.name != folder.name:
            shutil.rmtree(old, ignore_errors=True)


def fingerprint(path: Path) -> str:
    cert = leaf(path)
    return hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest() if cert else ""
