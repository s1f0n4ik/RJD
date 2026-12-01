from fastapi import APIRouter

from app.services import iskra_state

router = APIRouter()


@router.get("/iskra/state")
async def get_iskra_state():
    """Состояние Искры для регистров АС КРСПС: общий флаг, устройства 1–2, камеры битов 1–4."""
    return {"data": await iskra_state.collect()}
