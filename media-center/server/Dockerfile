# Наш код компилируется Cython в .so: в образ едет только скомпилированное
FROM python:3.12 AS compile
RUN pip install --no-cache-dir "cython>=3.0" setuptools
WORKDIR /compile
COPY server.py .
RUN cythonize -i -3 -X annotation_typing=False server.py \
    && rm server.py \
    && find . -name '*.c' -delete \
    && find . -name '*.so' -exec strip {} +

# Версия питона общая с остальными сервисами, чтобы слои базы переиспользовались
FROM python:3.12-slim

WORKDIR /app

# Копируем и устанавливаем зависимости
COPY requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install -r requirements.txt

# Скомпилированный сервер
COPY --from=compile /compile/server*.so ./

# Порт для WebSocket
EXPOSE 8765

# Запуск signaling сервера (вход уже под if __name__ — зовём main() явно)
CMD ["python", "-c", "import asyncio; from server import main; asyncio.run(main())"]
