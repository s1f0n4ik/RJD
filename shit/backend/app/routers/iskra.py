from fastapi import APIRouter

from app.services import iskra_state
from app.services.access import PUBLIC

router = APIRouter()


# Читает шлюз Искры, как /api/neural/status — шлюз КЖТ: в локальной сети без входа
@router.get("/iskra/state", dependencies=PUBLIC)
async def get_iskra_state():
    """Состояние Искры для регистров АС КРСПС: общий флаг, устройства 1–2, камеры битов 1–4."""
    return {"data": await iskra_state.collect()}
