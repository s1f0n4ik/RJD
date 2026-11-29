# Сервер парка: контекст сборки — корень репозитория, портал берёт стили и компоненты из shit/frontend
FROM node:20-alpine AS portal
WORKDIR /src/server-monitor/frontend
COPY server-monitor/frontend/package.json server-monitor/frontend/package-lock.json server-monitor/frontend/.npmrc ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY shit/frontend/src /src/shit/frontend/src
COPY shit/frontend/public/fonts /src/shit/frontend/public/fonts
COPY server-monitor/frontend/ ./
RUN npm run build

# Версия питона общая с остальными сервисами, чтобы слои базы переиспользовались
FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
COPY server-monitor/backend/requirements.txt .
RUN --mount=type=cache,target=/root/.cache/pip pip install -r requirements.txt
COPY server-monitor/backend/monitor ./monitor
COPY server-monitor/backend/tests ./tests
COPY server-monitor/coturn/turnserver.conf ./coturn/turnserver.conf
COPY --from=portal /src/server-monitor/frontend/dist ./static
ENV MONITOR_STATIC=/app/static MONITOR_DATA=/var/lib/monitor MONITOR_TURN_TEMPLATE=/app/coturn/turnserver.conf
ENTRYPOINT ["python", "-m", "monitor"]
CMD ["serve"]
