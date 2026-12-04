# Версия питона общая с остальными сервисами, чтобы слои базы переиспользовались.
# Наш код компилируется Cython в .so: в образ едет только скомпилированное (защита кода на машинах заказчика).
FROM python:3.12 AS compile
RUN pip install --no-cache-dir "cython>=3.0" setuptools
WORKDIR /compile
COPY app/ ./app/
# COMPILE=0 — сборка для проверки правок на плате разработки: код едет исходниками, без Cython. Выпуск собирается с 1
ARG COMPILE=1
RUN if [ "$COMPILE" = 0 ]; then exit 0; fi \
    && find app -name '*.py' -print0 | xargs -0 cythonize -i -3 -X annotation_typing=False \
    && find app -name '*.py' -delete \
    && find app -name '*.c' -delete \
    && find app -name '*.pyc' -delete \
    && find app -type d -name __pycache__ -exec rm -rf {} + \
    && find app -name '*.so' -exec strip {} +

FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install -r requirements.txt

# Шрифт подписи на картинках журнала парка (C6): кириллица в именах классов
COPY fonts/ ./fonts/
COPY --from=compile /compile/app/ ./app/

# Точка входа дёргается явно: импорт скомпилированного app.__main__ и вызов main()
CMD ["python", "-c", "import asyncio; from app.__main__ import main; asyncio.run(main())"]
