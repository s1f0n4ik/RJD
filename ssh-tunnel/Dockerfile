# Версия питона общая с остальными сервисами, чтобы слои базы переиспользовались
FROM python:3.12-slim

# wstunnel — статический бинарник релиза; версия и sha256 зафиксированы (ADR 0008)
ARG WSTUNNEL_VERSION=11.1.0
ARG TARGETARCH
COPY fetch-wstunnel.py /tmp/
RUN python /tmp/fetch-wstunnel.py "$WSTUNNEL_VERSION" "$TARGETARCH" /usr/local/bin/wstunnel && rm /tmp/fetch-wstunnel.py

WORKDIR /app
COPY app/ ./app/

CMD ["python", "-m", "app"]
