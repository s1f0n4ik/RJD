from pydantic_settings import BaseSettings
from typing import Optional

class Settings(BaseSettings):
    """Конфигурация приложения"""

    # FastAPI settings
    APP_NAME: str = "Video Processor API"
    APP_VERSION: str = "1.0.0"
    DEBUG: bool = True

    # Media Center (C++)
    MEDIA_CENTER_URL: str = "http://192.168.1.102:7777"
    MEDIA_CENTER_TIMEOUT: int = 10

    # Устройства (media-center'ы): реестр на томе, порты сервисов, опрос
    DEVICES_FILE: str = "/data/devices.json"
    DEVICE_MC_PORT: int = 7777
    DEVICE_SIGNALING_PORT: int = 8765
    DEVICE_STORAGE_PORT: int = 8001
    DEVICE_POLL_INTERVAL: float = 5.0
    # Переопределение подсетей скана через запятую; пусто — /24 своих IP
    DEVICE_SCAN_SUBNETS: str = ""

    # Шлюз CAN/WS: источник единого времени изделия, живёт на хосте мастера
    GATEWAY_URL: str = "http://127.0.0.1:9090"
    GATEWAY_TIMEOUT: float = 3.0
    # Мастер обнаружений: правила, по которым он работает
    DETECTION_URL: str = "http://127.0.0.1:8003"

    # Секрет подписи токенов входа: свой на каждой машине, создаётся при первом старте
    AUTH_SECRET_FILE: str = "/data/auth-secret"

    # Удалённый доступ: настройки машины и список ICE от сервера (его пишет агент)
    REMOTE_SETTINGS_FILE: str = "/data/remote.json"
    # Состояние связи агента удалённого доступа (пишет агент)
    REMOTE_STATE_FILE: str = "/data/remote-state.json"
    REMOTE_ICE_FILE: str = "/data/remote-ice.json"
    REMOTE_CA_FILE: str = "/data/remote-ca.pem"
    # Агент удалённого доступа: локальный HTTP на хосте мастера
    REMOTE_AGENT_URL: str = "http://127.0.0.1:8006"
    # SSH через wstunnel: переключатель и ключ пишет FastAPI, состояние — контейнер ssh-tunnel
    SSH_TUNNEL_FILE: str = "/data/ssh-tunnel.json"
    SSH_TUNNEL_SECRET_FILE: str = "/data/ssh-tunnel-secret"
    SSH_TUNNEL_STATE_FILE: str = "/data/ssh-tunnel-state.json"

    # Конфигурация машины: профили, паспорта и их файлы по sha256
    CONFIG_DB: str = "/data/config.db"
    CONFIG_ASSETS_DIR: str = "/data/assets"

    # Служба обновления системы на хосте мастера (update-master)
    UPDATE_MASTER_URL: str = "http://127.0.0.1:8005"

    # Flask integration
    FLASK_BASE_URL: str = "http://localhost:5000"
    FLASK_TIMEOUT: int = 30

    # WebSocket
    WS_HEARTBEAT_INTERVAL: int = 30
    WS_BROADCAST_INTERVAL: float = 1.0

    # Loaders constraints
    MAX_LOADERS: int = 3
    AVAILABLE_ENDPOINTS: list = ["/neural_1", "/neural_2", "/neural_3"]

    # Models
    MODELS_PATH: str = "./models"

    # CORS
    CORS_ORIGINS: list = [
        "http://localhost:3000",
        "http://localhost",
        "http://192.168.1.102:3000",
        "http://192.168.1.102",
    ]

    class Config:
        env_file = ".env"
        case_sensitive = True

settings = Settings()
