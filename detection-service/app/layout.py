from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

# Склейка без времени (перекрытие) ждёт трек другой камеры не дольше этого
SIMULTANEOUS_S = 1.0
# Запас зоны в долях кадра: рамка у края зоны ещё в ней
ZONE_MARGIN = 0.08
# Точка, переведённая из кадра в кадр, совпадает с точкой другой камеры в пределах этой доли размера зоны
MAP_REACH = 0.6

Zone = list[float]


class Link(BaseModel):
    # Пара камер раскладки; у окна a — внешняя камера
    a: str = Field(min_length=1)
    b: str = Field(min_length=1)
    kind: Literal["gap", "overlap", "window"]
    on: bool = True
    # Сколько ждать объект во второй камере после ухода из первой
    time_s: float = Field(3.0, ge=0.5, le=30)
    # Зоны в долях кадра камеры: x0, y0, x1, y1
    za: Zone
    zb: Zone

    @field_validator("za", "zb")
    @classmethod
    def _zone(cls, zone: Zone) -> Zone:
        if len(zone) != 4:
            raise ValueError("zone must be [x0, y0, x1, y1]")
        x0, y0, x1, y1 = zone
        if not (0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1):
            raise ValueError("zone must lie within the frame, x0 < x1, y0 < y1")
        return zone

    @model_validator(mode="after")
    def _pair(self) -> "Link":
        if self.a == self.b:
            raise ValueError("a link joins two different cameras")
        return self

    # Зоны со стороны камеры: своя и другой камеры, другая камера
    def side(self, camera_id: str) -> tuple[Zone, Zone, str]:
        return (self.za, self.zb, self.b) if camera_id == self.a else (self.zb, self.za, self.a)


class CameraLayout(BaseModel):
    links: list[Link] = []

    @model_validator(mode="after")
    def _unique(self) -> "CameraLayout":
        pairs = [frozenset((link.a, link.b)) for link in self.links]
        if len(set(pairs)) != len(pairs):
            raise ValueError("one link per camera pair")
        return self

    # Включённые склейки камеры
    def of(self, camera_id: str) -> list[Link]:
        return [link for link in self.links if link.on and camera_id in (link.a, link.b)]

    # Сколько ждать продолжения объекта, ушедшего из камеры
    def wait_s(self, camera_id: str) -> float:
        return max((link.time_s if link.kind != "overlap" else SIMULTANEOUS_S for link in self.of(camera_id)), default=0.0)


def inside(point: tuple[float, float], zone: Zone, margin: float = ZONE_MARGIN) -> bool:
    return zone[0] - margin <= point[0] <= zone[2] + margin and zone[1] - margin <= point[1] <= zone[3] + margin


# Точка из своей зоны — в зону другой камеры; зоны одной склейки видят одно и то же место
def carry(point: tuple[float, float], own: Zone, other: Zone) -> tuple[float, float]:
    u = (point[0] - own[0]) / (own[2] - own[0])
    v = (point[1] - own[1]) / (own[3] - own[1])
    return other[0] + u * (other[2] - other[0]), other[1] + v * (other[3] - other[1])
