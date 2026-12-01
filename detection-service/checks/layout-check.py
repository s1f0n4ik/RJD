import os
import tempfile
from pathlib import Path

temporary = tempfile.TemporaryDirectory(prefix="detection-layout-")
os.environ["JOURNAL_DIR"] = temporary.name

import detection_ingress_pb2 as pb
from app.journal import Journal, now_ms
from app.layout import CameraLayout
from app.lifecycle import Lifecycle
from app.master import Master

# Камеры: плата и размер кадра; разрешения разные — раскладка работает в долях кадра
CAMERAS = {"left": ("board-a", 1280, 960), "front": ("board-b", 1920, 1080), "far": ("board-b", 2688, 1520),
           "right": ("board-c", 1280, 960)}
LAYOUT = {"links": [
    {"a": "left", "b": "front", "kind": "gap", "time_s": 3, "za": [0.86, 0, 1, 1], "zb": [0, 0, 0.14, 1]},
    {"a": "front", "b": "right", "kind": "overlap", "za": [0.91, 0, 1, 1], "zb": [0, 0, 0.09, 1]},
    {"a": "front", "b": "far", "kind": "window", "time_s": 3, "za": [0.32, 0.1, 0.75, 0.43], "zb": [0, 0, 1, 1]},
]}


def main():
    journal = Journal(Path(temporary.name))
    journal.open()
    master = Master(journal)
    master.start()
    master.set_active("rsm-2000")
    sent = []
    master.outbox.sender = sent.append
    master.set_layout(CameraLayout.model_validate(LAYOUT))
    numbers, sessions = {}, {"board-a": 1, "board-b": 1, "board-c": 1}
    t0 = now_ms()

    # Полный такт камеры: треки (номер, класс, центр в долях кадра); пустой — все треки камеры пропали
    def tick(camera, at, *tracks):
        device, width, height = CAMERAS[camera]
        numbers[device] = numbers.get(device, 0) + 1
        records = [pb.TrackRecord(track_id=track_id, state=pb.TRACK_STATE_CONFIRMED, class_id=0, class_name=name,
                                  box=[int(u * width) - 20, int(v * height) - 40, 40, 80])
                   for track_id, name, u, v in tracks]
        master.handle(pb.DeviceMessage(packet=pb.Packet(
            id=numbers[device], device_id=device, session=sessions[device], config_id="model", camera_id=camera,
            ts=t0 + at, width=width, height=height, tracks=records)))

    def detection_of(camera, track_id):
        device = CAMERAS[camera][0]
        return master.rules.tracks[(device, sessions[device], track_id)].detection

    def opened():
        return master.rules.opened_total

    confirmed = lambda: sum(1 for m in sent if m.request.event == pb.TRACK_EVENT_CONFIRMED)

    # Стык: ушёл из левой через правый край — появился у левого края передней через секунду
    tick("left", 0, (1, "person", 0.95, 0.5))
    tick("left", 100, (1, "person", 0.96, 0.5))
    tick("left", 200)
    tick("front", 1200, (5, "person", 0.05, 0.5))
    person = detection_of("front", 5)
    assert opened() == 1 and person.cameras == {"left", "front"}, (opened(), person.cameras)
    assert confirmed() == 1, "one object, one gateway event"
    assert {row[0] for row in journal_cameras(journal, person.id)} == {"left", "front"}

    # Стык позже времени склейки — новый объект
    tick("left", 2000, (2, "worker", 0.95, 0.5))
    tick("left", 2100)
    tick("front", 6000, (6, "worker", 0.05, 0.5))
    assert opened() == 3 and detection_of("front", 6).cameras == {"front"}

    # Не у края зоны — тоже новый объект
    tick("left", 6100, (3, "bike", 0.95, 0.5))
    tick("left", 6200)
    tick("front", 6700, (7, "bike", 0.5, 0.5))
    assert opened() == 5

    # Перекрытие: передняя ведёт объект у правого края, правая видит его у левого — одновременно
    tick("front", 7000, (8, "car", 0.95, 0.5))
    tick("right", 7100, (20, "car", 0.045, 0.52))
    car = detection_of("right", 20)
    assert opened() == 6 and car is detection_of("front", 8) and car.cameras == {"front", "right"}

    # Перезапуск правой платы: обнаружение машины живёт на передней
    sessions["board-c"] = 2
    tick("right", 7200)
    assert car.id in master.rules.detections and car.tracks == {("board-b", 1, 8)}

    # Два кандидата в зоне — не склеивается
    tick("front", 8000, (9, "truck", 0.95, 0.3), (10, "truck", 0.95, 0.7))
    tick("right", 8100, (21, "truck", 0.045, 0.5))
    assert opened() == 9 and detection_of("right", 21).cameras == {"right"}

    # Окно: передняя видит объект в окне, дальняя — его же крупно
    tick("front", 9000, (11, "dog", 0.5, 0.25))
    tick("far", 9100, (30, "dog", 0.42, 0.45))
    assert opened() == 10 and detection_of("far", 30) is detection_of("front", 11)

    # Окно: дальняя потеряла объект у нижнего края, ближняя подхватила под окном
    tick("far", 10000, (31, "cat", 0.5, 0.95))
    tick("far", 10100)
    tick("front", 11000, (12, "cat", 0.5, 0.45))
    assert opened() == 11 and detection_of("front", 12).cameras == {"far", "front"}

    # Ждущее обнаружение живёт время склейки, а не паузу сшивки (2 с)
    tick("left", 12000, (4, "horse", 0.95, 0.5))
    tick("left", 12100)
    tick("front", 14800, (13, "horse", 0.05, 0.5))
    assert opened() == 12 and detection_of("front", 13).cameras == {"left", "front"}

    # Без раскладки — как раньше: камеры не склеиваются
    master.set_layout(CameraLayout())
    tick("left", 16000, (40, "cow", 0.95, 0.5))
    tick("left", 16100)
    tick("front", 16500, (41, "cow", 0.05, 0.5))
    assert opened() == 14

    # Раскладка приходит пакетом профиля; ошибка в зоне — отказ
    executor = Lifecycle(master, Path(temporary.name) / "executor.json")
    executor.apply({"revision": "r1", "transition_id": "", "active": "rsm-2000", "rules": {}, "layout": LAYOUT})
    assert len(master.layout.links) == 3 and len(master.rules.layout.links) == 3
    broken = {"links": [{**LAYOUT["links"][0], "za": [0.9, 0, 0.8, 1]}]}
    try:
        executor.apply({"revision": "r2", "transition_id": "", "active": "rsm-2000", "rules": {}, "layout": broken})
    except ValueError:
        pass
    else:
        raise AssertionError("broken zone accepted")
    executor.apply({"revision": "r3", "transition_id": "", "active": "rsm-2000", "rules": {}})
    assert master.layout.links == []

    journal.close()
    print("detection layout-check: OK")


def journal_cameras(journal, detection_id):
    journal.commit()
    return journal.conn.execute("SELECT DISTINCT camera_id FROM tracks WHERE detection_id = ?", [detection_id]).fetchall()


main()
