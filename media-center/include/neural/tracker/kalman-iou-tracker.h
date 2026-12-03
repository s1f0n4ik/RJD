#pragma once

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <deque>
#include <map>
#include <optional>
#include <utility>
#include <vector>

#include <opencv2/core.hpp>

#include "tracker-interface.h"

namespace varan {
namespace neural {

    enum class EMatchBy { CLASS, SUPERCLASS };

    // Параметры трекера Калман + IoU
    struct FKalmanIoUTrackerConfig : public FTrackerConfig {
        EMatchBy match_by = EMatchBy::SUPERCLASS;
        float iou_threshold = 0.3f;       // минимальный IoU с предсказанной рамкой для уверенных детекций
        float min_size_similarity = 0.5f; // минимальная похожесть размеров с последней уверенной рамкой трека; 0 — без проверки
        float low_confidence = 0.1f;      // нижний порог слабых детекций второго прохода
        float low_iou_threshold = 0.5f;   // минимальный IoU для слабых детекций
        int   min_hits = 3;               // совпадений до подтверждения
        float max_lost_s = 1.0f;          // секунд в потере до удаления
        float class_window_s = 3.0f;      // окно голосов за класс трека в группе, с; 0 — голоса копятся весь срок жизни трека
        float class_switch_ratio = 1.0f;  // во сколько раз вес нового класса в окне должен превысить вес текущего для смены
        float move_threshold = 0.05f;     // накопленный сдвиг центра в долях диагонали кадра для UPDATED
        float std_position = 0.05f;       // шум положения в долях размера рамки
        float std_velocity = 0.00625f;    // шум скорости в долях размера рамки
        float confidence = 0.5f;          // основной порог уверенности конфигурации
        // Старт треков по движению сцены: новый трек без своей скорости ищется с раздутыми рамками —
        // сначала как движущийся вместе со всеми детекциями кадра, затем как движущийся сам
        bool  scene_motion = false;
        float start_inflate = 2.0f;       // во сколько раз раздуваются рамки при сопоставлении нового трека
        int   scene_min_pairs = 3;        // согласных пар детекций соседних кадров, чтобы принять движение сцены
        float scene_margin = 1.5f;        // во сколько раз лучшая модель сцены должна набрать больше пар, чем другая
        float scene_radius = 0.25f;       // поиск пар между кадрами в долях диагонали кадра
        std::vector<int> group_of_class;  // группа сопоставления по номеру класса; -1 — сам класс
    };

    // Фильтр рамки: состояние [cx, cy, w, h, vcx, vcy, vw, vh], постоянная скорость, шумы от размера рамки
    class UKalmanBoxFilter {
    public:
        // Шумы заданы на шаг 1/30 с, как в ByteTrack
        static constexpr float STEPS_PER_SECOND = 30.f;

        UKalmanBoxFilter(const FDetection& box, float std_position, float std_velocity)
            : m_sp(std_position)
            , m_sv(std_velocity)
        {
            const auto z = measure(box);
            for (int i = 0; i < 4; ++i) m_x(i) = z(i);
            const float w = z(2), h = z(3);
            const float s[8] = { 2 * m_sp * w, 2 * m_sp * h, 2 * m_sp * w, 2 * m_sp * h,
                10 * m_sv * w, 10 * m_sv * h, 10 * m_sv * w, 10 * m_sv * h };
            for (int i = 0; i < 8; ++i) m_p(i, i) = s[i] * s[i];
        }

        // dt в секундах; freeze_size обнуляет скорость ширины и высоты
        void predict(float dt, bool freeze_size) {
            if (freeze_size) m_x(6) = m_x(7) = 0.f;
            const float steps = dt * STEPS_PER_SECOND;
            auto f = cv::Matx<float, 8, 8>::eye();
            for (int i = 0; i < 4; ++i) f(i, i + 4) = steps;
            const float w = m_x(2), h = m_x(3);
            const float s[8] = { m_sp * w, m_sp * h, m_sp * w, m_sp * h, m_sv * w, m_sv * h, m_sv * w, m_sv * h };
            auto q = cv::Matx<float, 8, 8>::zeros();
            for (int i = 0; i < 8; ++i) q(i, i) = s[i] * s[i] * steps;
            m_x = f * m_x;
            m_p = f * m_p * f.t() + q;
        }

        void update(const FDetection& box) {
            const float w = m_x(2), h = m_x(3);
            correct<4>(measure(box), { m_sp * w, m_sp * h, m_sp * w, m_sp * h });
        }

        // Только центр: размер и скорость его изменения не меняются
        void update_center(const FDetection& box) {
            const auto z = measure(box);
            correct<2>(cv::Matx<float, 2, 1>(z(0), z(1)), { m_sp * m_x(2), m_sp * m_x(3) });
        }

        // Текущая оценка рамки
        FDetection box() const {
            const float w = std::max(1.f, m_x(2));
            const float h = std::max(1.f, m_x(3));
            FDetection d{};
            d.x1_coord = static_cast<int>(std::lround(m_x(0) - w / 2));
            d.y1_coord = static_cast<int>(std::lround(m_x(1) - h / 2));
            d.x2_coord = static_cast<int>(std::lround(m_x(0) + w / 2));
            d.y2_coord = static_cast<int>(std::lround(m_x(1) + h / 2));
            return d;
        }

        // Заново от рамки со скоростью центра за шаг: первая скорость нового трека
        void restart(const FDetection& box, cv::Point2f velocity) {
            *this = UKalmanBoxFilter(box, m_sp, m_sv);
            m_x(4) = velocity.x;
            m_x(5) = velocity.y;
        }

    private:
        // Коррекция по первым N компонентам состояния с шумом измерения s
        template <int N> void correct(const cv::Matx<float, N, 1>& z, const float (&s)[N]) {
            auto hm = cv::Matx<float, N, 8>::zeros();
            for (int i = 0; i < N; ++i) hm(i, i) = 1.f;
            auto r = cv::Matx<float, N, N>::zeros();
            for (int i = 0; i < N; ++i) r(i, i) = s[i] * s[i];
            const cv::Matx<float, 8, N> k = m_p * hm.t() * (hm * m_p * hm.t() + r).inv(cv::DECOMP_CHOLESKY);
            m_x += k * (z - hm * m_x);
            m_p = (cv::Matx<float, 8, 8>::eye() - k * hm) * m_p;
        }

        static cv::Matx<float, 4, 1> measure(const FDetection& d) {
            return cv::Matx<float, 4, 1>((d.x1_coord + d.x2_coord) * 0.5f, (d.y1_coord + d.y2_coord) * 0.5f,
                float(d.x2_coord - d.x1_coord), float(d.y2_coord - d.y1_coord));
        }

        float m_sp;
        float m_sv;
        cv::Matx<float, 8, 1> m_x = cv::Matx<float, 8, 1>::zeros();
        cv::Matx<float, 8, 8> m_p = cv::Matx<float, 8, 8>::zeros();
    };

    // Движение сцены между соседними кадрами: p' = s·p + t; s — масштаб от перспективы, 1 у камеры вбок
    struct FSceneMotion {
        float s = 1.f;
        cv::Point2f t{ 0.f, 0.f };
        cv::Point2f apply(cv::Point2f p) const { return p * s + t; }
    };

    // Трекер Калман + IoU: сопоставление с предсказанной рамкой в два прохода — уверенные, затем слабые детекции
    class UKalmanIoUTracker : public IDetectionTracker {
    public:
        UKalmanIoUTracker(const FKalmanIoUTrackerConfig& config, std::atomic<std::int64_t>* track_ids)
            : m_config(config)
            , m_track_ids(track_ids)
        {
            m_event_mask = config.event_mask;
        }

        FTrackerUpdateResult update(const std::vector<FDetection>& detections, int frame_width, int frame_height) override {
            return update(detections, FTrackerFrame{ .width = frame_width, .height = frame_height, .at = clock::now() });
        }

        FTrackerUpdateResult update(const std::vector<FDetection>& detections, const FTrackerFrame& frame) override {
            std::vector<FTrackEventRecord> events;

            const float dt = m_last == clock::time_point{} ? 0.f : std::max(0.f, seconds(frame.at - m_last));
            m_last = frame.at;
            m_dt = dt;
            for (auto& t : m_state) {
                t.filter.predict(dt, t.out.state == ETrackState::LOST);
                t.out.age++;
            }

            std::vector<int> high;
            std::vector<int> low;
            for (int d = 0; d < static_cast<int>(detections.size()); ++d) {
                if (detections[d].confidence >= m_config.confidence) high.push_back(d);
                else if (detections[d].confidence >= m_config.low_confidence) low.push_back(d);
            }

            std::vector<bool> matched(m_state.size(), false);
            auto fresh = match(detections, high, matched, m_config.iou_threshold, true, frame, events);
            if (m_config.scene_motion) fresh = start_by_scene(detections, high, fresh, matched, frame, events);
            match(detections, low, matched, m_config.low_iou_threshold, false, frame, events);

            // Несопоставленный трек идёт по предсказанию, подтверждённый сразу становится потерянным
            for (size_t i = 0; i < m_state.size(); ++i) {
                if (matched[i]) continue;
                auto& o = m_state[i].out;
                o.lost_frames++;
                FDetection predicted = m_state[i].filter.box();
                predicted.class_id = o.class_id;
                predicted.confidence = o.confidence;
                o.detection = std::move(predicted);
                if (o.state == ETrackState::CONFIRMED) {
                    o.state = ETrackState::LOST;
                    events.push_back({ ETrackEvent::LOST, o });
                }
            }

            // Пробный трек живёт до первого пропуска, потерянный — до срока или выхода центра из видимых окон
            std::erase_if(m_state, [&](const FKalmanTrack& t) {
                const auto& o = t.out;
                if (o.lost_frames == 0) return false;
                if (o.state == ETrackState::TENTATIVE) return true;
                const bool gone = seconds(frame.at - t.seen) > m_config.max_lost_s || !visible(frame, o.detection);
                if (gone) events.push_back({ ETrackEvent::REMOVED, o });
                return gone;
            });

            for (int d : fresh) {
                const auto& det = detections[d];
                FKalmanTrack t{ FTrack{}, UKalmanBoxFilter(det, m_config.std_position, m_config.std_velocity), {}, frame.at, det, size_of(det) };
                auto& o = t.out;
                o.detection = det;
                o.class_id = det.class_id;
                o.confidence = det.confidence;
                o.age = 1;
                o.hits = 1;
                t.votes.push_back({ frame.at, det.class_id, det.confidence });
                if (m_config.min_hits <= 1) {
                    o.state = ETrackState::CONFIRMED;
                    o.id = m_track_ids->fetch_add(1);
                    events.push_back({ ETrackEvent::CONFIRMED, o });
                }
                else {
                    o.state = ETrackState::TENTATIVE;
                    events.push_back({ ETrackEvent::CREATED, o });
                }
                m_state.push_back(std::move(t));
            }

            if (m_config.scene_motion) m_prev = samples(detections, high);

            m_tracks.clear();
            for (const auto& t : m_state) m_tracks.push_back(t.out);
            return filter_events(std::move(events));
        }

        const std::vector<FTrack>& tracks() const override {
            return m_tracks;
        }

        void reset() override {
            m_state.clear();
            m_tracks.clear();
            m_last = {};
            m_prev.clear();
            m_scene.reset();
        }

    private:
        using clock = std::chrono::steady_clock;

        struct FVote {
            clock::time_point at;
            int class_id;
            float confidence;
        };

        struct FKalmanTrack {
            FTrack out;
            UKalmanBoxFilter filter;
            // Голоса за класс в пределах окна class_window_s
            std::deque<FVote> votes;
            clock::time_point seen;
            // Рамка последнего подтверждения или «Движения»
            FDetection anchor;
            // Ширина и высота последней уверенной рамки — образец для проверки размеров
            cv::Size2f size;
        };

        static cv::Size2f size_of(const FDetection& d) {
            return { float(d.x2_coord - d.x1_coord), float(d.y2_coord - d.y1_coord) };
        }

        // Произведение отношений меньшего к большему по ширине и по высоте
        static float size_similarity(const cv::Size2f& a, const cv::Size2f& b) {
            const auto ratio = [](float x, float y) { return std::max(x, y) > 0.f ? std::min(x, y) / std::max(x, y) : 0.f; };
            return ratio(a.width, b.width) * ratio(a.height, b.height);
        }

        static float seconds(clock::duration d) {
            return std::chrono::duration<float>(d).count();
        }

        static float box_iou(const FDetection& a, const FDetection& b) {
            const float ix1 = float(std::max(a.x1_coord, b.x1_coord));
            const float iy1 = float(std::max(a.y1_coord, b.y1_coord));
            const float ix2 = float(std::min(a.x2_coord, b.x2_coord));
            const float iy2 = float(std::min(a.y2_coord, b.y2_coord));
            if (ix1 >= ix2 || iy1 >= iy2) return 0.f;
            const float inter = (ix2 - ix1) * (iy2 - iy1);
            const float u = float(a.x2_coord - a.x1_coord) * float(a.y2_coord - a.y1_coord)
                + float(b.x2_coord - b.x1_coord) * float(b.y2_coord - b.y1_coord) - inter;
            return u > 0 ? inter / u : 0.f;
        }

        static cv::Point2f center(const FDetection& d) {
            return { (d.x1_coord + d.x2_coord) * 0.5f, (d.y1_coord + d.y2_coord) * 0.5f };
        }

        // Центр рамки внутри одного из видимых окон; без окон — внутри кадра
        static bool visible(const FTrackerFrame& frame, const FDetection& d) {
            const cv::Point2f c = center(d);
            if (frame.visible.empty()) return cv::Rect2f(0.f, 0.f, float(frame.width), float(frame.height)).contains(c);
            return std::any_of(frame.visible.begin(), frame.visible.end(), [&](const cv::Rect2f& r) { return r.contains(c); });
        }

        int group(int class_id) const {
            const auto& g = m_config.group_of_class;
            const bool by_superclass = m_config.match_by == EMatchBy::SUPERCLASS;
            if (by_superclass && class_id >= 0 && class_id < static_cast<int>(g.size()) && g[class_id] != -1) return g[class_id];
            return class_id;
        }

        // Текущий класс держится, пока вес другого класса в окне не превысит его вес в class_switch_ratio раз
        int voted_class(const std::deque<FVote>& votes, int current) const {
            std::map<int, float> sums;
            for (const auto& v : votes) sums[v.class_id] += v.confidence;
            const auto best = std::max_element(sums.begin(), sums.end(), [](const auto& a, const auto& b) { return a.second < b.second; });
            const auto held = sums.find(current);
            const float held_weight = held == sums.end() ? 0.f : held->second;
            return best->second > held_weight * std::max(1.f, m_config.class_switch_ratio) ? best->first : current;
        }

        // Жадное сопоставление по убыванию IoU с предсказанной рамкой; strong — проход уверенных детекций; возвращает несопоставленные детекции
        std::vector<int> match(const std::vector<FDetection>& dets, const std::vector<int>& pool, std::vector<bool>& matched,
            float threshold, bool strong, const FTrackerFrame& frame, std::vector<FTrackEventRecord>& events)
        {
            struct FCandidate { float iou; size_t t; int d; };
            std::vector<FCandidate> candidates;
            for (size_t t = 0; t < m_state.size(); ++t) {
                if (matched[t] || (!strong && m_state[t].out.state == ETrackState::TENTATIVE)) continue;
                // Новый трек без своей скорости ждёт прохода по движению сцены: его старое место мог занять сосед
                if (m_config.scene_motion && is_new(m_state[t])) continue;
                const FDetection predicted = m_state[t].filter.box();
                const int track_group = group(m_state[t].out.class_id);
                for (int d : pool) {
                    if (group(dets[d].class_id) != track_group) continue;
                    if (size_similarity(m_state[t].size, size_of(dets[d])) < m_config.min_size_similarity) continue;
                    const float iou = box_iou(predicted, dets[d]);
                    if (iou >= threshold) candidates.push_back({ iou, t, d });
                }
            }
            std::sort(candidates.begin(), candidates.end(), [](const FCandidate& a, const FCandidate& b) { return a.iou > b.iou; });

            std::vector<bool> used(dets.size(), false);
            for (const auto& c : candidates) {
                if (matched[c.t] || used[c.d]) continue;
                matched[c.t] = true;
                used[c.d] = true;
                hit(m_state[c.t], dets[c.d], strong, frame, events);
            }

            std::vector<int> rest;
            for (int d : pool) if (!used[d]) rest.push_back(d);
            return rest;
        }

        // Уверенная детекция обновляет всю рамку фильтра и образец размера, слабая — только центр
        void hit(FKalmanTrack& t, const FDetection& det, bool strong, const FTrackerFrame& frame, std::vector<FTrackEventRecord>& events) {
            if (strong) {
                t.filter.update(det);
                t.size = size_of(det);
            }
            else t.filter.update_center(det);
            t.seen = frame.at;
            t.votes.push_back({ frame.at, det.class_id, det.confidence });
            if (m_config.class_window_s > 0.f)
                while (seconds(frame.at - t.votes.front().at) > m_config.class_window_s) t.votes.pop_front();

            auto& o = t.out;
            o.class_id = voted_class(t.votes, o.class_id);
            o.detection = det;
            o.detection.class_id = o.class_id;
            o.confidence = det.confidence;
            o.hits++;
            o.lost_frames = 0;

            if (o.state == ETrackState::TENTATIVE && o.hits >= m_config.min_hits) {
                o.state = ETrackState::CONFIRMED;
                o.id = m_track_ids->fetch_add(1);
                t.anchor = det;
                events.push_back({ ETrackEvent::CONFIRMED, o });
            }
            else if (o.state == ETrackState::LOST) {
                o.state = ETrackState::CONFIRMED;
                events.push_back({ ETrackEvent::RECOVERED, o });
            }
            else if (o.state == ETrackState::CONFIRMED) {
                const cv::Point2f shift = center(det) - center(t.anchor);
                const float diag = std::hypot(float(frame.width), float(frame.height));
                if (diag > 0 && std::hypot(shift.x, shift.y) / diag > m_config.move_threshold) {
                    t.anchor = det;
                    events.push_back({ ETrackEvent::UPDATED, o });
                }
            }
        }

        // ── Старт треков по движению сцены ──

        // Уверенная детекция кадра для оценки движения сцены
        struct FSample {
            cv::Point2f c;
            cv::Size2f size;
            int group;
        };

        // Мало детекций для оценки, спорная модель, модель найдена
        enum class EScene { FEW, AMBIGUOUS, FOUND };

        // Проб модели сцены на кадр: через одну — перенос по одной паре и перенос с масштабом по двум
        static constexpr int kSceneTries = 200;
        // Детекций кадра в оценке не больше этого числа, самые уверенные
        static constexpr size_t kMaxSamples = 64;
        // Масштаб сцены за кадр вне пределов — случайное сочетание пар, а не перспектива
        static constexpr float kMinSceneScale = 0.8f;
        static constexpr float kMaxSceneScale = 1.25f;
        // Модели разные, если расходятся больше чем на полрамки; продолжение ожидаемого движения — ближе четверти рамки
        static constexpr float kApart = 0.5f;
        static constexpr float kNear = 0.25f;
        // Второй кандидат нового трека не ближе этой доли от лучшего, иначе пара спорная
        static constexpr float kUniqueRatio = 0.5f;

        static float extent(const cv::Size2f& s) {
            return std::sqrt(s.width * s.height);
        }

        // Новый трек: пробный с одним совпадением, своей скорости ещё нет
        static bool is_new(const FKalmanTrack& t) {
            return t.out.state == ETrackState::TENTATIVE && t.out.hits == 1;
        }

        static FDetection box_at(cv::Point2f c, float w, float h, FDetection d) {
            d.x1_coord = static_cast<int>(std::lround(c.x - w / 2));
            d.y1_coord = static_cast<int>(std::lround(c.y - h / 2));
            d.x2_coord = static_cast<int>(std::lround(c.x + w / 2));
            d.y2_coord = static_cast<int>(std::lround(c.y + h / 2));
            return d;
        }

        // Рамка, перенесённая моделью сцены: центр по модели, размер в её масштабе
        static FDetection moved(const FDetection& d, const FSceneMotion& m) {
            const cv::Size2f s = size_of(d);
            return box_at(m.apply(center(d)), s.width * m.s, s.height * m.s, d);
        }

        static FDetection inflated(const FDetection& d, float k) {
            const cv::Size2f s = size_of(d);
            return box_at(center(d), s.width * k, s.height * k, d);
        }

        std::vector<FSample> samples(const std::vector<FDetection>& dets, const std::vector<int>& idx) const {
            std::vector<int> order = idx;
            if (order.size() > kMaxSamples) {
                std::partial_sort(order.begin(), order.begin() + kMaxSamples, order.end(),
                    [&](int a, int b) { return dets[a].confidence > dets[b].confidence; });
                order.resize(kMaxSamples);
            }
            std::vector<FSample> out;
            out.reserve(order.size());
            for (int d : order) out.push_back({ center(dets[d]), size_of(dets[d]), group(dets[d].class_id) });
            return out;
        }

        // Пары «прошлый → текущий кадр», согласные с моделью: одна группа, центр не дальше полрамки от места по модели; один к одному
        std::vector<std::pair<int, int>> agreeing(const FSceneMotion& m, const std::vector<FSample>& cur) const {
            struct FPair { float dist; int i; int j; };
            std::vector<FPair> pairs;
            for (int i = 0; i < static_cast<int>(m_prev.size()); ++i) {
                const auto& p = m_prev[i];
                const cv::Point2f at = m.apply(p.c);
                const float tol = 0.5f * m.s * extent(p.size);
                for (int j = 0; j < static_cast<int>(cur.size()); ++j) {
                    if (cur[j].group != p.group) continue;
                    const float dist = static_cast<float>(cv::norm(cur[j].c - at));
                    if (dist <= tol) pairs.push_back({ dist, i, j });
                }
            }
            std::sort(pairs.begin(), pairs.end(), [](const FPair& a, const FPair& b) { return a.dist < b.dist; });
            std::vector<bool> used_i(m_prev.size(), false);
            std::vector<bool> used_j(cur.size(), false);
            std::vector<std::pair<int, int>> out;
            for (const auto& p : pairs) {
                if (used_i[p.i] || used_j[p.j]) continue;
                used_i[p.i] = true;
                used_j[p.j] = true;
                out.emplace_back(p.i, p.j);
            }
            return out;
        }

        int agreeing_count(const FSceneMotion& m, const std::vector<FSample>& cur) const {
            return static_cast<int>(agreeing(m, cur).size());
        }

        // Модель по согласным с ней парам методом наименьших квадратов; одна пара — только перенос
        FSceneMotion refine(FSceneMotion m, const std::vector<FSample>& cur) const {
            const auto pairs = agreeing(m, cur);
            if (pairs.empty()) return m;
            cv::Point2f mp(0.f, 0.f), mq(0.f, 0.f);
            for (const auto& [i, j] : pairs) {
                mp += m_prev[i].c;
                mq += cur[j].c;
            }
            const float n = static_cast<float>(pairs.size());
            mp *= 1.f / n;
            mq *= 1.f / n;
            float num = 0.f, den = 0.f;
            for (const auto& [i, j] : pairs) {
                const cv::Point2f a = m_prev[i].c - mp;
                const cv::Point2f b = cur[j].c - mq;
                num += a.dot(b);
                den += a.dot(a);
            }
            m.s = pairs.size() > 1 && den > 1.f ? std::clamp(num / den, kMinSceneScale, kMaxSceneScale) : 1.f;
            m.t = mq - mp * m.s;
            return m;
        }

        // Расхождение моделей на центрах прошлого кадра в долях среднего размера рамки
        float apart(const FSceneMotion& a, const FSceneMotion& b) const {
            float diff = 0.f, size = 0.f;
            for (const auto& p : m_prev) {
                diff += static_cast<float>(cv::norm(a.apply(p.c) - b.apply(p.c)));
                size += extent(p.size);
            }
            return size > 0.f ? diff / size : 0.f;
        }

        // Сколько помнится последнее найденное движение сцены
        float scene_memory_s() const {
            return std::max(1.f, m_config.max_lost_s);
        }

        // Ожидаемое движение сцены: последнее найденное с поправкой на длительность кадра; давно не было — стоянка
        FSceneMotion expected(const FTrackerFrame& frame) const {
            if (!m_scene || m_scene_dt <= 0.f || seconds(frame.at - m_scene_at) > scene_memory_s()) return {};
            const float k = m_dt / m_scene_dt;
            return { 1.f + (m_scene->s - 1.f) * k, m_scene->t * k };
        }

        // Движение сцены по уверенным детекциям соседних кадров: пробы моделей по случайным парам, побеждает собравшая
        // больше согласных пар. Спорный выбор решает продолжение ожидаемого движения, иначе отказ
        EScene estimate(const std::vector<FSample>& cur, const FTrackerFrame& frame, FSceneMotion& found) {
            const float radius = m_config.scene_radius * std::hypot(float(frame.width), float(frame.height));
            std::vector<std::pair<int, int>> candidates;
            std::vector<bool> paired(m_prev.size(), false);
            for (int i = 0; i < static_cast<int>(m_prev.size()); ++i) {
                for (int j = 0; j < static_cast<int>(cur.size()); ++j) {
                    if (cur[j].group != m_prev[i].group) continue;
                    if (cv::norm(cur[j].c - m_prev[i].c) > radius) continue;
                    if (size_similarity(m_prev[i].size, cur[j].size) < m_config.min_size_similarity) continue;
                    candidates.emplace_back(i, j);
                    paired[i] = true;
                }
            }
            const int min_pairs = std::max(1, m_config.scene_min_pairs);
            if (std::count(paired.begin(), paired.end(), true) < min_pairs) return EScene::FEW;

            const FSceneMotion prior = expected(frame);
            struct FTry { FSceneMotion m; int n; };
            std::vector<FTry> tries;
            const auto add = [&](const FSceneMotion& m) { tries.push_back({ m, agreeing_count(m, cur) }); };
            add(FSceneMotion{});
            add(prior);
            const int n = static_cast<int>(candidates.size());
            for (int k = 0; k < kSceneTries; ++k) {
                const auto [i1, j1] = candidates[m_rng.uniform(0, n)];
                FSceneMotion m;
                m.t = cur[j1].c - m_prev[i1].c;
                if (k % 2) {
                    // Вторая пара других объектов задаёт и масштаб
                    const auto [i2, j2] = candidates[m_rng.uniform(0, n)];
                    const float span = static_cast<float>(cv::norm(m_prev[i2].c - m_prev[i1].c));
                    if (i1 == i2 || j1 == j2 || span < 1.f) continue;
                    m.s = static_cast<float>(cv::norm(cur[j2].c - cur[j1].c)) / span;
                    if (m.s < kMinSceneScale || m.s > kMaxSceneScale) continue;
                    m.t = (cur[j1].c + cur[j2].c - (m_prev[i1].c + m_prev[i2].c) * m.s) * 0.5f;
                }
                add(m);
            }

            // Лучшая модель — больше согласных пар, при равенстве ближе к ожидаемой
            const auto better = [&](const FTry& a, const FTry& b) {
                return a.n != b.n ? a.n > b.n : apart(a.m, prior) < apart(b.m, prior);
            };
            FTry best = *std::min_element(tries.begin(), tries.end(), better);
            best.m = refine(best.m, cur);
            best.n = agreeing_count(best.m, cur);
            if (best.n < min_pairs) return EScene::AMBIGUOUS;

            // Сильнейшая из моделей, заметно отличных от лучшей
            const FTry* rival = nullptr;
            for (const auto& t : tries)
                if (apart(t.m, best.m) > kApart && (!rival || better(t, *rival))) rival = &t;
            if (!rival || best.n >= m_config.scene_margin * rival->n) {
                found = best.m;
                return EScene::FOUND;
            }

            // Спорные модели: принимается та, что продолжает ожидаемое движение
            FTry other{ refine(rival->m, cur), 0 };
            other.n = agreeing_count(other.m, cur);
            const bool best_near = apart(best.m, prior) <= kNear;
            const bool other_near = apart(other.m, prior) <= kNear;
            if (best_near == other_near) return EScene::AMBIGUOUS;
            const FTry& pick = best_near ? best : other;
            if (pick.n < min_pairs) return EScene::AMBIGUOUS;
            found = pick.m;
            return EScene::FOUND;
        }

        // Новые треки: сначала как движущиеся со сценой, затем как движущиеся сами. При спорном движении сцены
        // новые треки не сопоставляются: лучше пересоздать трек, чем отдать ему соседа
        std::vector<int> start_by_scene(const std::vector<FDetection>& dets, const std::vector<int>& high, std::vector<int> pool,
            std::vector<bool>& matched, const FTrackerFrame& frame, std::vector<FTrackEventRecord>& events)
        {
            const auto cur = samples(dets, high);
            FSceneMotion scene;
            EScene state = m_prev.empty() ? EScene::FEW : estimate(cur, frame, scene);
            if (state == EScene::FOUND) {
                m_scene = scene;
                m_scene_dt = m_dt;
                m_scene_at = frame.at;
            }
            // Детекций мало для оценки: движение берётся из недавнего прошлого
            else if (state == EScene::FEW && m_scene && seconds(frame.at - m_scene_at) <= scene_memory_s()) {
                scene = expected(frame);
                state = EScene::FOUND;
            }
            if (state == EScene::FOUND) pool = start_new(dets, pool, matched, scene, frame, events);
            if (state != EScene::AMBIGUOUS) pool = start_new(dets, pool, matched, FSceneMotion{}, frame, events);
            return pool;
        }

        // Новые треки по гипотезе движения m: раздутые рамки, принимается только взаимно лучшая пара без близкого второго кандидата
        std::vector<int> start_new(const std::vector<FDetection>& dets, const std::vector<int>& pool, std::vector<bool>& matched,
            const FSceneMotion& m, const FTrackerFrame& frame, std::vector<FTrackEventRecord>& events)
        {
            std::vector<size_t> fresh;
            for (size_t t = 0; t < m_state.size(); ++t)
                if (!matched[t] && is_new(m_state[t])) fresh.push_back(t);
            if (fresh.empty() || pool.empty()) return pool;

            const float k = std::max(1.f, m_config.start_inflate);
            std::vector<std::vector<float>> score(fresh.size(), std::vector<float>(pool.size(), 0.f));
            for (size_t a = 0; a < fresh.size(); ++a) {
                const auto& track = m_state[fresh[a]].out;
                const FDetection predicted = moved(track.detection, m);
                const int track_group = group(track.class_id);
                for (size_t b = 0; b < pool.size(); ++b) {
                    const auto& det = dets[pool[b]];
                    if (group(det.class_id) != track_group) continue;
                    if (size_similarity(size_of(predicted), size_of(det)) < m_config.min_size_similarity) continue;
                    const float iou = box_iou(inflated(predicted, k), inflated(det, k));
                    if (iou >= m_config.iou_threshold) score[a][b] = iou;
                }
            }

            std::vector<bool> used(pool.size(), false);
            for (size_t a = 0; a < fresh.size(); ++a) {
                size_t b = 0;
                for (size_t x = 1; x < pool.size(); ++x) if (score[a][x] > score[a][b]) b = x;
                const float s = score[a][b];
                if (s <= 0.f || used[b]) continue;
                // Близкий второй кандидат у трека или у детекции — пара спорная
                bool unique = true;
                for (size_t x = 0; x < pool.size() && unique; ++x) if (x != b && score[a][x] >= kUniqueRatio * s) unique = false;
                for (size_t y = 0; y < fresh.size() && unique; ++y) if (y != a && score[y][b] >= kUniqueRatio * s) unique = false;
                if (!unique) continue;
                used[b] = true;
                matched[fresh[a]] = true;
                start(m_state[fresh[a]], dets[pool[b]], frame, events);
            }

            std::vector<int> rest;
            for (size_t b = 0; b < pool.size(); ++b) if (!used[b]) rest.push_back(pool[b]);
            return rest;
        }

        // Второе совпадение нового трека: фильтр заново со скоростью от рождения до этой детекции
        void start(FKalmanTrack& t, const FDetection& det, const FTrackerFrame& frame, std::vector<FTrackEventRecord>& events) {
            const float steps = m_dt * UKalmanBoxFilter::STEPS_PER_SECOND;
            const cv::Point2f v = steps > 0.f ? (center(det) - center(t.out.detection)) * (1.f / steps) : cv::Point2f(0.f, 0.f);
            t.filter.restart(det, v);
            hit(t, det, true, frame, events);
        }

    private:
        FKalmanIoUTrackerConfig m_config;
        std::vector<FKalmanTrack> m_state;
        // Зеркало внешней части треков для tracks()
        std::vector<FTrack> m_tracks;
        clock::time_point m_last;
        // Длительность текущего кадра, с
        float m_dt = 0.f;
        // Уверенные детекции прошлого кадра для оценки движения сцены
        std::vector<FSample> m_prev;
        // Последнее найденное движение сцены, длительность и время его кадра
        std::optional<FSceneMotion> m_scene;
        float m_scene_dt = 0.f;
        clock::time_point m_scene_at;
        // Пробы моделей сцены воспроизводимы от запуска к запуску
        cv::RNG m_rng{ 0x5eed };
        // Счётчик номеров треков загрузчика, общий для всех слотов
        std::atomic<std::int64_t>* m_track_ids;
    };

} // namespace neural
} // namespace varan
