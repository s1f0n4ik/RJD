# Версия питона общая с остальными сервисами, чтобы слои базы переиспользовались.
# Наш код компилируется Cython в .so; заглушки gRPC из proto генерируются при сборке и остаются .py (машинно-сгенерированы).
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

# Заглушки gRPC из proto в корень приложения
COPY proto/ ./proto/
RUN python -m grpc_tools.protoc -I proto --python_out=. --grpc_python_out=. proto/detection-ingress.proto proto/frame-ingress.proto

COPY fonts/ ./fonts/
COPY --from=compile /compile/app/ ./app/

EXPOSE 8003 50052

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8003"]
