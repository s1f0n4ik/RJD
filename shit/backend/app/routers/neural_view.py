from typing import Optional

from fastapi import APIRouter

from app.routers import neural_config
from app.services.access import PUBLIC

# Чтение конфигураций нейросетей, их классов и суперклассов — всем ролям: журнал и главная наблюдателя
# подписывают обнаружения именем и цветом класса. Те же данные с платы (/d/{id}/mc/neural/...) открыты и раньше.
# Ответы собирает neural_config; там же правка конфигураций и остальные маршруты техзрения — только администратору
router = APIRouter(dependencies=PUBLIC)


@router.get("/neural/configurations")
async def get_configurations(id: Optional[str] = None):
    return {"data": await neural_config.configurations_data(id)}


@router.get("/neural/classes")
def get_classes(config_id: str):
    return {"data": neural_config.classes_data(config_id)}


@router.get("/neural/superclasses")
def get_superclasses(config_id: str):
    return {"data": neural_config.superclasses_data(config_id)}
