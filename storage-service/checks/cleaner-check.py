import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services import cleaner as module


def main() -> None:
    forgotten: list[str] = []
    module.index.forget_files = lambda paths: forgotten.extend(paths)
    module.storage.remove_empty_subdirs = lambda root: 0

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        # Индекс помнит три файла, которых уже нет, а за ними — настоящие
        missing = [str(root / f"cam_2026-11-27_10-13-{s:02d}.mp4") for s in (9, 11, 13)]
        real = []
        for s in (15, 17):
            path = root / f"cam_2026-11-27_10-16-{s:02d}.mp4"
            path.write_bytes(b"x" * 1000)
            real.append(str(path))

        # Освободить нужно 1500 байт: пропавшие забываются, настоящие удаляются, пока не хватит
        module.StorageCleaner._free([(p, "internal") for p in missing + real], {"internal": 1500}, [root])
        assert forgotten[:2] == real and set(forgotten[2:]) == set(missing), forgotten
        assert not any(Path(p).exists() for p in real)

        # Все кандидаты пропали: проход всё равно чистит индекс, иначе он застревает на них навсегда
        forgotten.clear()
        module.StorageCleaner._free([(p, "internal") for p in missing], {"internal": 1500}, [root])
        assert sorted(forgotten) == sorted(missing), forgotten

    # Проходы подряд от 99 % до нижнего порога 81 %, по 3 % за проход; ниже верхнего порога не начинается
    disk = {"used": 99}
    passes: list[int] = []

    def free(candidates, need, roots):
        passes.append(need["internal"])
        disk["used"] -= 3
        return len(candidates)

    module.pool.internal_entry = lambda: {"id": "internal", "high": 90, "low": 81}
    module.internal_usage = lambda fresh=False: {"total": 100, "used": disk["used"], "free": 100 - disk["used"]}
    module.index.oldest_files = lambda limit, need: [("x.mp4", "internal")]
    cleaner = module.StorageCleaner()
    cleaner._free = free
    cleaner._check_internal()
    assert len(passes) == 6 and disk["used"] == 81, (passes, disk)
    passes.clear()
    disk["used"] = 88
    cleaner._check_internal()
    assert passes == [] and disk["used"] == 88

    # Проход ничего не удалил: удалять нечего, цикл не крутится вхолостую
    calls: list[int] = []
    cleaner._free = lambda candidates, need, roots: calls.append(1) or 0
    disk["used"] = 99
    cleaner._check_internal()
    assert calls == [1], calls
    print("cleaner-check: OK")


main()
