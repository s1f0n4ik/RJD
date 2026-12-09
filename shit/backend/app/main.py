from fastapi import FastAPI, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from contextlib import asynccontextmanager
import logging

from app.config import settings
from app.routers import loaders, status, streams, auth, layouts, devices, device_proxy, archive, configurations, machine_config, neural_config, neural_view, surround, iskra
from app.routers import time as time_router
from app.routers import tests as tests_router
from app.routers import system_update as system_update_router
from app.routers import remote as remote_router
from app.services import access, system_update
from app.services.auth import load_secret
from app.services.websocket_manager import manager, websocket_endpoint
from app.services.devices import registry
from app.services.config_sync import sync as config_sync
from app.services.lifecycle import lifecycle
from app.services.runtime_state import runtime_state
from app.services.config_store import ConfigError

# Настройка логирования
logging.basicConfig(
    level=logging.DEBUG if settings.DEBUG else logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Lifecycle events"""
    logger.info(f"🚀 Starting {settings.APP_NAME}")
    load_secret()
    registry.add_listener(config_sync.on_polled)
    registry.start_polling()
    config_sync.start()
    lifecycle.start()
    yield
    await runtime_state.close()
    await lifecycle.close()
    await registry.close()
    await config_sync.close()
    logger.info("👋 Application shutdown complete")

# Создание FastAPI приложения
app = FastAPI(
    title=settings.APP_NAME,
    version=settings.APP_VERSION,
    description="API для управления RTSP камерами и нейронными загрузчиками",
    lifespan=lifespan
)

# CORS middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Пока идёт обновление системы, мастер не принимает записи: смену профиля, паспорт, реестр и остальное
@app.middleware("http")
async def system_update_lock(request: Request, call_next):
    path = request.url.path
    if request.method in ("POST", "PUT", "PATCH", "DELETE") and path.startswith("/api/") and not path.startswith("/api/update/"):
        if (await system_update.lock_state()).get("busy"):
            return JSONResponse(status_code=409, content={"detail": "System update is running"})
    return await call_next(request)

# Подключение роутеров
app.include_router(layouts.router, prefix="/api", tags=["Layouts"])
app.include_router(time_router.router, prefix="/api", tags=["Time"])
app.include_router(loaders.router, prefix="/api", tags=["Loaders"])
app.include_router(status.router, prefix="/api", tags=["Status"])
app.include_router(devices.router, prefix="/api", tags=["Devices"])
app.include_router(archive.router, prefix="/api", tags=["Archive"])
app.include_router(configurations.router, prefix="/api", tags=["Configurations"])
app.include_router(machine_config.router, prefix="/api", tags=["MachineConfig"])
app.include_router(neural_config.router, prefix="/api", tags=["NeuralConfig"])
app.include_router(neural_view.router, prefix="/api", tags=["NeuralConfig"])
app.include_router(surround.router, prefix="/api", tags=["Surround"])
app.include_router(iskra.router, prefix="/api", tags=["Iskra"])
app.include_router(tests_router.router, prefix="/api")
app.include_router(system_update_router.router, prefix="/api", tags=["SystemUpdate"])
app.include_router(remote_router.router, prefix="/api", tags=["Remote"])
app.include_router(device_proxy.router, tags=["DeviceProxy"])
app.include_router(auth.router, prefix="/auth", tags=["Auth"])
app.include_router(streams.router, tags=["Streams"])
#app.include_router(recordings.router, prefix="/api", tags=["Recordings"])

# WebSocket endpoint: класс «публичный», отказ до рукопожатия
async def public_websocket(websocket: WebSocket):
    code = access.check(websocket, access.Access.PUBLIC)
    if code:
        await websocket.close(code=4000 + code)
        return
    await websocket_endpoint(websocket)

# FastAPI-обёртка (add_api_websocket_route), а не Starlette add_websocket_route: Starlette решает оборачивать
# эндпойнт или звать как ASGI через inspect.isfunction, и скомпилированную Cython-функцию зовёт с 3 аргументами
app.add_api_websocket_route("/ws", public_websocket)

@app.get("/", tags=["Health"])
async def root():
    """Health check endpoint"""
    return {
        "status": "ok",
        "app": settings.APP_NAME,
        "version": settings.APP_VERSION
    }

@app.get("/health", tags=["Health"])
async def health_check():
    """Detailed health check"""
    from app.services.flask_client import check_flask_health

    flask_status = await check_flask_health()

    return {
        "status": "ok",
        "services": {
            "fastapi": "ok",
            "flask": "ok" if flask_status else "unavailable"
        },
        "websocket": {
            "active_connections": len(manager.active_connections)
        }
    }

@app.exception_handler(Exception)
async def global_exception_handler(request, exc):
    logger.error(f"Global exception: {exc}", exc_info=True)
    return JSONResponse(
        status_code=500,
        content={
            "detail": "Internal server error",
            "error": str(exc) if settings.DEBUG else "An error occurred"
        }
    )


@app.exception_handler(ConfigError)
async def configuration_error(request, exc):
    return JSONResponse(status_code=409, content={"detail": str(exc)})

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "app.main:app",
        host="0.0.0.0",
        port=8000,
        reload=settings.DEBUG,
        log_level="debug" if settings.DEBUG else "info"
    )
