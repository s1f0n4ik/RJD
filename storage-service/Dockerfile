# Наш код компилируется Cython в .so: в образ едет только скомпилированное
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

# Версия питона общая с остальными сервисами, чтобы слои базы переиспользовались
FROM python:3.12-slim

ENV DEBIAN_FRONTEND=noninteractive

# ffmpeg для склейки. docker-clean обесценивает кеш-маунт, убираем его.
# Маунт /var/cache/apt общий с остальными сервисами, поэтому пакеты
# скачиваются по сети только один раз на всю сборку.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg

WORKDIR /app

COPY requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install -r requirements.txt

COPY fonts/ ./fonts/
COPY --from=compile /compile/app/ ./app/

EXPOSE 8001

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8001"]
