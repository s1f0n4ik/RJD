# Слияние профиля (C4, глоссарий «Слияние профиля»): рабочее состояние машины и новая ревизия сервера от общей базы —
# ревизии, на которой основан профиль. Сравниваются целые сущности: изменённая с одной стороны берётся с этой стороны,
# по-разному с обеих — конфликт. У конфигурации нейросети веса (файл модели) сравниваются отдельно от остального тела,
# и в них всегда берётся ревизия сервера (ADR 0011)
from typing import Any

from app.services.config_store import canon

WEIGHT_FIELDS = ("model_file", "_assets")
Ref = tuple[str, str]
_ABSENT = object()


def split(kind: str, body: Any) -> tuple[Any, dict]:
    # Тело без весов и сами веса; у прочих видов весов нет
    if kind != "neural_config" or not isinstance(body, dict):
        return body, {}
    return {k: v for k, v in body.items() if k not in WEIGHT_FIELDS}, {k: body[k] for k in WEIGHT_FIELDS if k in body}


def _same(a: Any, b: Any) -> bool:
    if a is _ABSENT or b is _ABSENT:
        return a is b
    return canon(a) == canon(b)


def merge(base: dict[Ref, Any], local: dict[Ref, Any], theirs: dict[Ref, Any]) -> tuple[dict[Ref, Any], list[Ref]]:
    result: dict[Ref, Any] = {}
    conflicts: list[Ref] = []
    for ref in sorted(set(base) | set(local) | set(theirs)):
        kind = ref[0]
        b, mine, server = (side.get(ref, _ABSENT) for side in (base, local, theirs))
        rest = [x if x is _ABSENT else split(kind, x)[0] for x in (b, mine, server)]
        if _same(rest[1], rest[2]) or _same(rest[1], rest[0]):
            chosen = server
        elif _same(rest[2], rest[0]):
            chosen = mine
        else:
            conflicts.append(ref)
            continue
        if chosen is _ABSENT:
            continue
        if chosen is mine and server is not _ABSENT:
            # Своё тело, веса — сервера
            body, _ = split(kind, mine)
            chosen = {**body, **split(kind, server)[1]} if kind == "neural_config" and isinstance(body, dict) else mine
        result[ref] = chosen
    return result, conflicts


def only_weights(before: dict[Ref, Any], after: dict[Ref, Any]) -> bool:
    # Отличаются только веса конфигураций нейросети: такое применяется без смены профиля
    if set(before) != set(after):
        return False
    return all(_same(split(ref[0], before[ref])[0], split(ref[0], after[ref])[0]) for ref in before)
