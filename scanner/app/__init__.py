# Скомпилированные Cython-методы на Pydantic-моделях имеют тип cython_function_or_method, а не FunctionType,
# поэтому Pydantic v2 принимает их за поля без аннотации. Помечаем такой тип игнорируемым в моделях.
# Пакетный __init__ исполняется раньше модулей с моделями, поэтому патч встаёт до их построения.
import pydantic._internal._model_construction as _mc


class _CyMeta(type):
    def __instancecheck__(cls, obj):
        return type(obj).__name__ == "cython_function_or_method"


class _CyFunc(metaclass=_CyMeta):
    pass


if not getattr(_mc, "_cy_ignore_patched", False):
    _orig = _mc.default_ignored_types
    _mc.default_ignored_types = lambda: _orig() + (_CyFunc,)
    _mc._cy_ignore_patched = True
