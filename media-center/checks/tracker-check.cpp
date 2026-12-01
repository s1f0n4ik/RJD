// Самопроверка трекера Калман + IoU на синтетических сценах: g++ -std=c++20 -Iinclude checks/tracker-check.cpp $(pkg-config --cflags --libs opencv4) -o /tmp/tracker-check && /tmp/tracker-check

#include <cstdio>
#include <cstdlib>
#include <cmath>
#include <functional>
#include <map>

#include "neural/tracker/kalman-iou-tracker.h"

using namespace varan::neural;
using clock_type = std::chrono::steady_clock;

#define CHECK(cond) do { if (!(cond)) { std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); std::exit(1); } } while (0)

static std::atomic<std::int64_t> g_ids{ 1 };
static const clock_type::time_point g_t0 = clock_type::now();

static FDetection box(float cx, float cy, int w, int h, int cls = 0, float conf = 0.9f) {
    FDetection d{};
    d.x1_coord = static_cast<int>(std::lround(cx - w / 2.f));
    d.y1_coord = static_cast<int>(std::lround(cy - h / 2.f));
    d.x2_coord = d.x1_coord + w;
    d.y2_coord = d.y1_coord + h;
    d.class_id = cls;
    d.confidence = conf;
    return d;
}

static bool has(const FTrackerUpdateResult& r, ETrackEvent e) {
    for (const auto& x : r.events) if (x.event == e) return true;
    return false;
}

struct FRun {
    UKalmanIoUTracker tracker;
    explicit FRun(const FKalmanIoUTrackerConfig& c) : tracker(c, &g_ids) {}

    FTrackerUpdateResult step(float s, const std::vector<FDetection>& dets, std::vector<cv::Rect2f> visible = {}) {
        const auto at = g_t0 + std::chrono::duration_cast<clock_type::duration>(std::chrono::duration<float>(s));
        return tracker.update(dets, FTrackerFrame{ 1920, 1080, at, std::move(visible) });
    }

    const FTrack& only() {
        CHECK(tracker.tracks().size() == 1);
        return tracker.tracks()[0];
    }
};

static FKalmanIoUTrackerConfig base() {
    FKalmanIoUTrackerConfig c;
    c.confidence = 0.5f;
    return c;
}

// Выпавшие полотна и пропуски детекций: номер держится, предсказание едет за объектом
static void dropped_and_missed() {
    FRun r(base());
    const auto x = [](float s) { return 100.f + 600.f * s; };
    std::int64_t id = -1;
    for (int k = 0; k < 50; ++k) {
        if (k >= 20 && k < 25) continue;
        const float s = k * 0.04f;
        const auto res = r.step(s, { box(x(s), 500, 100, 60) });
        CHECK(!has(res, ETrackEvent::LOST));
        if (k == 2) { CHECK(has(res, ETrackEvent::CONFIRMED)); id = r.only().id; }
        if (k > 2) CHECK(r.only().id == id && r.only().state == ETrackState::CONFIRMED);
    }
    for (int k = 50; k < 55; ++k) {
        const float s = k * 0.04f;
        const auto res = r.step(s, {});
        CHECK(has(res, ETrackEvent::LOST) == (k == 50));
        const auto& t = r.only();
        CHECK(t.state == ETrackState::LOST && t.lost_frames == k - 49);
        CHECK(std::abs((t.detection.x1_coord + t.detection.x2_coord) / 2.f - x(s)) < 10.f);
    }
    const auto res = r.step(55 * 0.04f, { box(x(55 * 0.04f), 500, 100, 60) });
    CHECK(has(res, ETrackEvent::RECOVERED) && r.only().id == id && r.only().state == ETrackState::CONFIRMED);
}

// Слабые детекции держат трек в перекрытии и не рождают новых
static void low_confidence_bridge() {
    FRun r(base());
    for (int k = 0; k < 30; ++k) {
        const float s = k * 0.04f;
        const bool occluded = k >= 10 && k < 20;
        std::vector<FDetection> dets{ box(300 + 200 * s, 500, 100, 60, 0, occluded ? 0.2f : 0.9f) };
        if (k == 15) dets.push_back(box(1500, 200, 80, 80, 0, 0.2f));
        const auto res = r.step(s, dets);
        CHECK(!has(res, ETrackEvent::LOST));
        if (k >= 2) CHECK(r.only().state == ETrackState::CONFIRMED);
    }
}

// Центр предсказания вышел из окна — трек удалён сразу, а не через max_lost_s
static void exit_window() {
    FRun r(base());
    const std::vector<cv::Rect2f> window{ cv::Rect2f(0, 0, 1000, 1080) };
    bool removed = false;
    for (int k = 0; k < 30 && !removed; ++k) {
        const float s = k * 0.04f;
        const float cx = 500 + 600 * s;
        const auto res = r.step(s, cx < 1000 ? std::vector<FDetection>{ box(cx, 500, 100, 60) } : std::vector<FDetection>{}, window);
        removed = has(res, ETrackEvent::REMOVED);
        if (removed) CHECK(k <= 23 && r.tracker.tracks().empty());
    }
    CHECK(removed);
}

// Смена класса на кадр: по суперклассу трек и класс сохраняются, по классу трек рвётся
static void class_flip() {
    auto c = base();
    c.group_of_class = { -2, -2 };
    for (const auto mode : { EMatchBy::SUPERCLASS, EMatchBy::CLASS }) {
        c.match_by = mode;
        FRun r(c);
        for (int k = 0; k < 10; ++k) r.step(k * 0.04f, { box(500, 500, 100, 100, 0) });
        const auto id = r.only().id;
        const auto res = r.step(0.4f, { box(500, 500, 100, 100, 1, 0.6f) });
        if (mode == EMatchBy::SUPERCLASS) {
            CHECK(r.only().id == id && r.only().class_id == 0 && !has(res, ETrackEvent::CREATED));
        }
        else {
            CHECK(has(res, ETrackEvent::LOST) && has(res, ETrackEvent::CREATED) && r.tracker.tracks().size() == 2);
        }
    }
}

// Кадров нового класса до смены класса трека в суперклассе; -1 — не сменился
static int flip_frames(float window, float ratio, int age, float conf = 0.9f) {
    auto c = base();
    c.group_of_class = { -2, -2 };
    c.class_window_s = window;
    c.class_switch_ratio = ratio;
    FRun r(c);
    int k = 0;
    for (; k < age; ++k) r.step(k * 0.1f, { box(500, 500, 100, 100, 0) });
    for (int n = 1; n <= 1000; ++n, ++k) {
        r.step(k * 0.1f, { box(500, 500, 100, 100, 1, conf) });
        if (r.only().class_id == 1) return n;
    }
    return -1;
}

// Смена класса в суперклассе: окно ограничивает задержку при любом возрасте трека, порог её растягивает, окно 0 копит голоса всю жизнь
static void class_window() {
    const int young = flip_frames(3.f, 1.f, 100);
    const int old = flip_frames(3.f, 1.f, 400);
    CHECK(young >= 14 && young <= 18 && old == young);
    CHECK(flip_frames(3.f, 1.f, 100, 0.6f) > young);
    const int strict = flip_frames(3.f, 2.f, 100);
    CHECK(strict > young && strict <= 31);
    CHECK(flip_frames(0.f, 1.f, 100) == 101);
}

// Потерянный трек удаляется по сроку max_lost_s
static void lost_timeout() {
    FRun r(base());
    for (int k = 0; k < 5; ++k) r.step(k * 0.04f, { box(500, 500, 100, 100) });
    for (int k = 5; k < 40; ++k) {
        const float s = k * 0.04f;
        const auto res = r.step(s, {});
        if (has(res, ETrackEvent::REMOVED)) {
            CHECK(s > 1.1f && s <= 1.25f);
            return;
        }
    }
    CHECK(false);
}

// «Движение» по накопленному сдвигу: 1 px за кадр даёт одно событие на 110 px
static void accumulated_move() {
    FRun r(base());
    int updates = 0;
    for (int k = 0; k < 150; ++k) {
        const auto res = r.step(k * 0.04f, { box(100.f + k, 500, 100, 100) });
        updates += has(res, ETrackEvent::UPDATED);
    }
    CHECK(updates == 1);
}

static bool sized(const FTrack& t, int w, int h) {
    return std::abs(t.detection.x2_coord - t.detection.x1_coord - w) <= 2 && std::abs(t.detection.y2_coord - t.detection.y1_coord - h) <= 2;
}

// Рамка вдвое крупнее трека проходит IoU, но не похожесть размеров: трек в потере с прежним размером, уверенная рождает свой трек
static void size_jump() {
    struct FJunk { int w; int h; float conf; };
    for (const auto junk : { FJunk{ 150, 90, 0.9f }, FJunk{ 167, 48, 0.2f } }) {
        for (const float gate : { 0.f, 0.5f }) {
            auto c = base();
            c.min_size_similarity = gate;
            FRun r(c);
            for (int k = 0; k < 10; ++k) r.step(k * 0.04f, { box(500, 500, 100, 60) });
            const auto id = r.only().id;
            const auto res = r.step(0.4f, { box(500, 500, junk.w, junk.h, 0, junk.conf) });
            if (gate == 0.f) {
                CHECK(!has(res, ETrackEvent::LOST) && r.only().id == id);
                continue;
            }
            CHECK(has(res, ETrackEvent::LOST) && has(res, ETrackEvent::CREATED) == (junk.conf >= 0.5f));
            const auto& t = r.tracker.tracks()[0];
            CHECK(t.id == id && t.state == ETrackState::LOST && sized(t, 100, 60));
        }
    }
}

// Слабые рамки другого размера держат трек, но размер в фильтре остаётся от уверенной
static void weak_keeps_size() {
    FRun r(base());
    for (int k = 0; k < 10; ++k) r.step(k * 0.04f, { box(500, 500, 100, 60) });
    for (int k = 10; k < 20; ++k) {
        const auto res = r.step(k * 0.04f, { box(500, 500, 130, 75, 0, 0.2f) });
        CHECK(!has(res, ETrackEvent::LOST) && r.only().state == ETrackState::CONFIRMED);
    }
    r.step(0.8f, {});
    CHECK(r.only().state == ETrackState::LOST && sized(r.only(), 100, 60));
}

// ── Старт треков по движению сцены ──

static FKalmanIoUTrackerConfig scene(bool on) {
    auto c = base();
    c.scene_motion = on;
    return c;
}

// Номер объекта сцены в поле zone: трекер его не читает, а в рамку трека оно копируется
static FDetection tagged(FDetection d, int object) {
    d.zone = object;
    return d;
}

struct FFollow { int confirmed = 0; int swaps = 0; };

// Прогон по кадрам 25 к/с: номер подтверждённого трека должен всё время держаться за одним объектом
static FFollow follow(const FKalmanIoUTrackerConfig& c, int frames, const std::function<std::vector<FDetection>(int)>& at) {
    FRun r(c);
    std::map<std::int64_t, int> owner;
    FFollow f;
    for (int k = 0; k < frames; ++k) {
        r.step(k * 0.04f, at(k));
        f.confirmed = 0;
        for (const auto& t : r.tracker.tracks()) {
            if (t.state != ETrackState::CONFIRMED) continue;
            f.confirmed++;
            CHECK(t.detection.zone != 0);
            const auto [it, added] = owner.emplace(t.id, t.detection.zone);
            if (!added && it->second != t.detection.zone) {
                f.swaps++;
                it->second = t.detection.zone;
            }
        }
    }
    return f;
}

// Группа похожих рамок 40×30 с неровными промежутками
static std::vector<FDetection> group_at(float shift) {
    static const float kGroup[][2] = { { 0, 0 }, { 70, 15 }, { 115, 0 }, { 200, 15 }, { 260, 0 }, { 330, 15 } };
    std::vector<FDetection> out;
    for (int i = 0; i < 6; ++i) out.push_back(tagged(box(300 + kGroup[i][0] + shift, 500 + kGroup[i][1], 40, 30), i + 1));
    return out;
}

// Ряд из восьми одинаковых рамок с ровным шагом 60 px
static std::vector<FDetection> row_at(float shift) {
    std::vector<FDetection> out;
    for (int i = 0; i < 8; ++i) out.push_back(tagged(box(200 + 60.f * i + shift, 500, 40, 30), i + 1));
    return out;
}

// Бесконечный ровный ряд с шагом 60 px: видна часть 100..1800 px, рамки входят слева и уходят справа
static std::vector<FDetection> stream_at(float shift) {
    std::vector<FDetection> out;
    const int first = static_cast<int>(std::ceil((100.f - shift) / 60.f));
    for (int i = first; 60.f * i + shift <= 1800.f; ++i) out.push_back(tagged(box(60.f * i + shift, 500, 40, 30), i + 10000));
    return out;
}

// Группа едет со сценой на 45 px за кадр, больше своей ширины: без режима треки перескакивают на соседей, с режимом держатся
static void scene_group() {
    const auto at = [](int k) { return group_at(45.f * k); };
    const auto off = follow(scene(false), 20, at);
    CHECK(off.swaps > 0 || off.confirmed < 6);
    const auto on = follow(scene(true), 20, at);
    CHECK(on.confirmed == 6 && on.swaps == 0);
}

// Машина стоит, рядом идёт объект того же класса: все треки на своих объектах
static void standing_walker() {
    const auto at = [](int k) {
        auto dets = group_at(0.f);
        dets.push_back(tagged(box(1500, 300 + 6.f * k, 40, 30), 100));
        return dets;
    };
    const auto on = follow(scene(true), 20, at);
    CHECK(on.confirmed == 7 && on.swaps == 0);
}

// Машина едет, объект того же класса идёт сам: группа сопоставляется по движению сцены, он — как движущийся сам
static void moving_walker() {
    const auto at = [](int k) {
        auto dets = group_at(45.f * k);
        dets.push_back(tagged(box(1700, 200 + 8.f * k, 40, 30), 100));
        return dets;
    };
    const auto on = follow(scene(true), 20, at);
    CHECK(on.confirmed == 7 && on.swaps == 0);
}

// Ровный ряд уже едет 45 px за кадр: сдвиг на шаг назад почти так же правдоподобен.
// Без режима треки перескакивают на соседей, с режимом новые треки не сопоставляются вовсе
static void periodic_refuses() {
    const auto at = [](int k) { return row_at(45.f * k); };
    const auto off = follow(scene(false), 20, at);
    CHECK(off.swaps > 0);
    const auto on = follow(scene(true), 20, at);
    CHECK(on.confirmed == 0 && on.swaps == 0);
}

// Ровный ряд трогается с места и плавно разгоняется до 45 px за кадр, новые рамки входят на скорости:
// ожидаемое движение разводит сдвиг на шаг назад, номера держатся
static void periodic_from_standstill() {
    const auto at = [](int k) {
        float shift = 0.f;
        for (int n = 1; n <= k; ++n) shift += std::min(0.3f * n, 45.f);
        return stream_at(shift);
    };
    const auto on = follow(scene(true), 200, at);
    CHECK(on.confirmed >= 20 && on.swaps == 0);
}

// Камера вдоль пути: группа разбегается от точки схода на 8 % за кадр и растёт — модель сцены с масштабом.
// Без режима треки не подтверждаются вовсе
static void perspective() {
    const auto at = [](int k) {
        static const float kRel[][2] = { { -200, 250 }, { -90, 280 }, { -20, 220 }, { 60, 300 }, { 150, 240 }, { 210, 290 } };
        const float s = std::pow(1.08f, float(k));
        std::vector<FDetection> out;
        for (int i = 0; i < 6; ++i) {
            const auto& r = kRel[i];
            out.push_back(tagged(box(960 + r[0] * s, 300 + r[1] * s, static_cast<int>(std::lround(40 * s)), static_cast<int>(std::lround(30 * s))), i + 1));
        }
        return out;
    };
    CHECK(follow(scene(false), 8, at).confirmed == 0);
    const auto on = follow(scene(true), 8, at);
    CHECK(on.confirmed == 6 && on.swaps == 0);
}

int main() {
    dropped_and_missed();
    low_confidence_bridge();
    exit_window();
    class_flip();
    class_window();
    lost_timeout();
    accumulated_move();
    size_jump();
    weak_keeps_size();
    scene_group();
    standing_walker();
    moving_walker();
    periodic_refuses();
    periodic_from_standstill();
    perspective();
    std::puts("tracker-check: OK");
    return 0;
}
