# Скачивает wstunnel из релиза GitHub, сверяет sha256 архива и кладёт бинарник: fetch-wstunnel.py <версия> <arch> <куда>
import hashlib
import io
import sys
import tarfile
import urllib.request
from pathlib import Path

# sha256 архивов релиза v11.1.0 (поле digest в GitHub API)
SHA256 = {
    ("11.1.0", "arm64"): "148895f957a68be39e2b65d28c5f2065b9c58c4a0cfd48c560b2b3267f398464",
    ("11.1.0", "amd64"): "512edf4e7bb64fc133522220123514868fae75b5bae4124b53e396787276aa23",
}

version, arch, target = sys.argv[1], sys.argv[2], Path(sys.argv[3])
expected = SHA256.get((version, arch))
if not expected:
    sys.exit(f"no sha256 for wstunnel {version} {arch!r}")
url = f"https://github.com/erebe/wstunnel/releases/download/v{version}/wstunnel_{version}_linux_{arch}.tar.gz"
with urllib.request.urlopen(url, timeout=120) as response:
    archive = response.read()
actual = hashlib.sha256(archive).hexdigest()
if actual != expected:
    sys.exit(f"sha256 mismatch for {url}: {actual}")
with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
    member = tar.extractfile("wstunnel")
    if member is None:
        sys.exit(f"no wstunnel binary in {url}")
    target.write_bytes(member.read())
target.chmod(0o755)
print(f"wstunnel {version} {arch}: {actual}")
