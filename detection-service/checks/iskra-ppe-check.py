import os
import tempfile
from pathlib import Path

temporary = tempfile.TemporaryDirectory(prefix="detection-iskra-ppe-", ignore_cleanup_errors=True)
os.environ["JOURNAL_DIR"] = temporary.name

import detection_ingress_pb2 as pb
from app.journal import Journal, now_ms
from app.master import Master

# Конфигурация Искры: человек, жилет, легковая; правило СИЗ — человек 0, жилет 1, порог 16×16 и 70%
PERSON, VEST, CAR = 0, 1, 3
NAMES = {PERSON: "person", VEST: "vest", CAR: "car"}


def main():
    journal = Journal(Path(temporary.name))
    journal.open()
    master = Master(journal)
    master.start()
    master.set_active("iskra")
    sent = []
    master.outbox.sender = sent.append
    number = 0

    def track(track_id, class_id, box, net=None, event=pb.TRACK_EVENT_UNSPECIFIED):
        state = pb.TRACK_STATE_CONFIRMED if track_id else pb.TRACK_STATE_TENTATIVE
        return pb.TrackRecord(track_id=track_id, state=state, event=event, class_id=class_id, class_name=NAMES[class_id],
                              box=box, net_size=net or [])

    def tick(*tracks, camera="front", config="model"):
        nonlocal number
        number += 1
        master.handle(pb.DeviceMessage(packet=pb.Packet(id=number, device_id="board", session=1, config_id=config,
                                                        camera_id=camera, ts=now_ms(), width=1920, height=1080,
                                                        tracks=list(tracks))))

    settings = master.rules.settings.model_dump()
    # Старые настройки с потолком записи читаются: поле больше не действует
    settings["modbus"]["ceiling_s"] = 30
    settings["table"]["models"] = {"model": {"classes": {}, "superclasses": {}, "ppe": {"person": PERSON, "vest": VEST}}}
    saved = master.save_rules("iskra", settings)["settings"]
    assert "ceiling_s" not in saved["modbus"], saved["modbus"]
    assert saved["table"]["models"]["model"]["ppe"] == {
        "person": 0, "vest": 1, "cell": 16, "overlap": 70, "code_in": 2, "code_out": 3, "code_unknown": 1,
    }, saved["table"]["models"]["model"]["ppe"]

    big, small = [20, 20], [10, 10]
    tick(
        # 1 — в жилете 2; 3 — крупный без жилета; 4 — мелкий без жилета
        track(1, PERSON, [0, 0, 60, 120], big), track(2, VEST, [10, 20, 30, 30], [10, 10]),
        track(3, PERSON, [200, 0, 60, 120], big),
        track(4, PERSON, [400, 0, 20, 40], small),
        # Жилет 7 целиком в людях 5 и 6: засчитывается меньшему 5
        track(5, PERSON, [600, 0, 50, 100], big), track(6, PERSON, [600, 0, 80, 120], big), track(7, VEST, [610, 20, 20, 20]),
        # Старый media-center без размера во входе сети
        track(8, PERSON, [800, 0, 60, 120]),
        # Неподтверждённый жилет в человеке 9 не считается
        track(9, PERSON, [1000, 0, 60, 120], big), track(0, VEST, [1010, 20, 30, 30]),
        # Жилет 10 входит в человека 11 наполовину — меньше 70%
        track(11, PERSON, [1200, 0, 60, 120], big), track(10, VEST, [1250, 20, 20, 20]),
        # Легковая — по таблице классов, id + 1
        track(12, CAR, [1400, 500, 200, 100], [60, 30]),
    )
    # Человек 13: жилет в первом такте, трек рвётся и продолжается треком 14 — итог за обнаружением
    tick(track(13, PERSON, [0, 600, 60, 120], small), track(15, VEST, [10, 620, 30, 30]), camera="back")
    tick(track(13, PERSON, [0, 600, 60, 120], small, pb.TRACK_EVENT_REMOVED), camera="back")
    tick(track(14, PERSON, [5, 600, 60, 120], small), camera="back")
    # Человек 4 подошёл ближе, но крупным так и не стал; человек 16 стал крупным позже
    tick(track(4, PERSON, [400, 0, 22, 44], [15, 15]), track(16, PERSON, [1600, 0, 20, 40], small))
    tick(track(16, PERSON, [1600, 0, 40, 80], [16, 16]))

    # Пока обнаружения открыты, в АС КРСПС ничего не уходит
    assert not sent, [s.request.record.code for s in sent]

    master.rules.close_all("check")
    journal.commit()
    tracks = {row["track_no"]: row["detection_id"] for row in journal.conn.execute("SELECT track_no, detection_id FROM tracks")}
    codes = {s.request.dets[0].detection_id: s.request.record.code for s in sent}
    code = {track_no: codes.get(tracks[track_no]) for track_no in tracks}
    expected = {1: 2, 3: 3, 4: 1, 5: 2, 6: 3, 8: 1, 9: 3, 11: 3, 12: 4, 13: 2, 14: 2, 16: 3,
                # Жилеты в АС КРСПС не уходят
                2: None, 7: None, 10: None, 15: None}
    assert code == expected, {k: (code[k], expected.get(k)) for k in code if code[k] != expected.get(k)}
    assert len(sent) == 11, len(sent)

    ppe = {row["track_no"]: (row["ppe"], row["ppe_vest_id"]) for row in journal.conn.execute(
        "SELECT t.track_no, d.ppe, d.ppe_vest_id FROM tracks t JOIN detections d ON d.id = t.detection_id")}
    assert ppe[1] == ("in", tracks[2]) and ppe[5] == ("in", tracks[7]) and ppe[13] == ("in", tracks[15]), ppe
    assert ppe[3] == ("out", None) and ppe[4] == ("unknown", None) and ppe[8] == ("unknown", None), ppe
    assert ppe[12] == (None, None) and ppe[2] == (None, None), ppe

    # Правило не настроено — человек уходит по таблице классов, как раньше
    settings["table"]["models"]["model"]["ppe"] = {"person": PERSON, "vest": None}
    master.save_rules("iskra", settings)
    sent.clear()
    tick(track(20, PERSON, [0, 0, 60, 120], big), track(21, VEST, [10, 20, 30, 30]))
    master.rules.close_all("check")
    assert sorted(s.request.record.code for s in sent) == [1, 2], [s.request.record.code for s in sent]

    journal.close()
    print("iskra-ppe-check: ok")


if __name__ == "__main__":
    main()
