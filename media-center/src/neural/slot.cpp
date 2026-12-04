#include "neural/slot.h"
#include "neural/draw-detections.h"

#include "signaling_definers.h"

#include "neural/tracker/tracker-registry.h"
#include "neural/postprocess.h"
#include "neural/utility.h"

#include <opencv2/imgcodecs.hpp>

#include <stdexcept>
#include <chrono>
#include <cmath>
#include <algorithm>

namespace {
    std::int64_t now_ms() {
        return std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
    }
}

namespace varan {
namespace neural {

    USlot::USlot(
        const FConfigInfo& config,
        const FNeuralCoreConfig& core_config,
        const FVideoStream& video,
        birdview::UEGLContextManager* context,
        FFrameStorage<IFrame>* storage,
        std::atomic<std::int64_t>* track_ids,
        FCameraSenderProvider sender_provider,
        std::shared_ptr<const webrtc::UIceServers> ice_servers,
        gateway::FGatewayTimeProvider time_provider,
        detection::UDetectionClient* master,
        ULogger::ELoggerLevel level)
        : m_config(config)
        , m_video(video)
        , m_depth(std::max(1, core_config.depth))
        , m_fps_limit(std::max(1, core_config.fps))
        , m_image_events(event_mask_from_types(core_config.image_mask))
        , m_image_zone_up(std::find(core_config.image_mask.begin(), core_config.image_mask.end(), IMAGE_ZONE_UP) != core_config.image_mask.end())
        , m_class_zones(std::any_of(config.zones.begin(), config.zones.end(), is_class_zone))
        , m_context(context)
        , m_storage(storage)
        , m_track_ids(track_ids)
        , m_level(level)
        , m_logger("Slot:" + config.id + "/" + video.id, level)
        , m_sender_provider(std::move(sender_provider))
        , m_time_provider(std::move(time_provider))
        , m_master(master)
    {
        for (const auto& cam : stream_cameras(m_video))
            m_trackers[cam] = make_tracker();

        // Стриминг включается только если у дескриптора задан блок streaming
        if (core_config.streaming) {
            m_streaming_enabled = true;
            m_stream_name = core_config.streaming->name;
            m_stream_id = core_config.streaming->id;
            m_stream_ip = core_config.streaming->ip;
            m_stream_port = core_config.streaming->port;
        }
        m_ice_servers = std::move(ice_servers);
    }

    USlot::~USlot() {
        stop();
    }

    std::shared_ptr<IDetectionTracker> USlot::make_tracker() const {
        const auto& cfg = m_config.tracker_config;
        const auto* type = cfg ? find_tracker_type(cfg->type) : nullptr;
        return type ? type->make(*cfg, m_track_ids) : nullptr;
    }

    FCameraMessageSender& USlot::sender_for(const std::string& camera) {
        std::lock_guard<std::mutex> lk(m_senders_mutex);
        auto it = m_senders.find(camera);
        if (it == m_senders.end())
            it = m_senders.emplace(camera, m_sender_provider ? m_sender_provider(camera) : FCameraMessageSender{}).first;
        return it->second;
    }

    bool USlot::is_running() const {
        return m_composer && m_composer->is_running();
    }

    FCanvasInfo USlot::tiles() const {
        return m_composer ? m_composer->tiles() : FCanvasInfo{};
    }

    bool USlot::ensure_classifier() {
        // Вызывающий ДОЛЖЕН держать m_resource_mutex.
        if (m_classifier) return true;
        // Трекеру со вторым проходом нужны и слабые детекции
        const auto& tracker = m_config.tracker_config;
        const float confidence = tracker && tracker->min_confidence > 0.f
            ? std::min(tracker->min_confidence, m_config.thresholds.confidence)
            : m_config.thresholds.confidence;
        try {
            m_classifier = std::make_unique<Classifier>(
                m_config.model_path,
                m_config.classes,
                m_config.thresholds.nms,
                confidence,
                m_depth,
                &m_logger
            );
        }
        catch (const FNeuralError& e) {
            set_error(e.code, e.what());
            return false;
        }
        catch (const std::exception& e) {
            set_error(signaling::CODE_NEURAL_INIT, e.what());
            return false;
        }
        return true;
    }

    void USlot::set_error(int code, const std::string& message) {
        m_logger.error("slot " + m_config.id + ": [" + std::to_string(code) + "] " + message);
        std::lock_guard<std::mutex> lk(m_error_mutex);
        m_error_code.store(code);
        m_error = message;
    }

    std::string USlot::error() const {
        std::lock_guard<std::mutex> lk(m_error_mutex);
        return m_error;
    }

    int USlot::depth_actual() const {
        std::lock_guard<std::mutex> lk(m_resource_mutex);
        return m_classifier ? m_classifier->depth_actual() : 0;
    }

    std::string USlot::model_layout() const {
        std::lock_guard<std::mutex> lk(m_resource_mutex);
        return m_classifier ? m_classifier->layout() : std::string();
    }

    const FModelInfo* USlot::model_info() const {
        std::lock_guard<std::mutex> lk(m_resource_mutex);
        return m_classifier ? &m_classifier->info() : nullptr;
    }

    bool USlot::ensure_streamer(int width, int height) {
        // Вызывающий ДОЛЖЕН держать m_resource_mutex.
        if (m_streamer) return true;

        if (m_stream_id.empty() || m_stream_ip.empty() || m_stream_port.empty()) {
            m_logger.error("ensure_streamer(): stream_id/ip/port not set");
            return false;
        }

        try {
            m_streamer = std::make_unique<UVirtualCamera>(
                m_stream_id, FWebSocketOptions{ m_stream_ip, m_stream_port, m_ice_servers }, m_logger.get_level());
            if (!m_streamer->set_parameters(width, height, 10))
                throw std::runtime_error("set_parameters failed");
            if (!m_streamer->initialize())
                throw std::runtime_error("initialize failed");
            if (!m_streamer->start())
                throw std::runtime_error("start failed");

            // Отображаемое имя стрима, если задано
            if (!m_stream_name.empty())
                m_streamer->update_metadata(m_stream_name, "");

            m_stream_width.store(width);
            m_stream_height.store(height);

            m_logger.info("ensure_streamer(): started stream_id=" + m_stream_id +
                (m_stream_name.empty() ? "" : " name=" + m_stream_name));
        }
        catch (const std::exception& e) {
            set_error(signaling::CODE_NEURAL_STREAMER, std::string("ensure_streamer(): ") + e.what());
            m_streamer.reset();
            return false;
        }
        return true;
    }

    bool USlot::start() {
        {
            std::lock_guard<std::mutex> lk(m_resource_mutex);
            if (!ensure_classifier()) return false;
            const auto& info = m_classifier->info();
            if (info.input_width > 0 && info.input_height > 0 && (info.input_width != m_video.width || info.input_height != m_video.height)) {
                set_error(signaling::CODE_NEURAL_SIZE, "model expects " + std::to_string(info.input_width) + "x" + std::to_string(info.input_height) +
                    ", stream canvas is " + std::to_string(m_video.width) + "x" + std::to_string(m_video.height));
                return false;
            }
        }

        const auto cameras = stream_cameras(m_video);
        if (cameras.empty()) {
            set_error(signaling::CODE_NEURAL_CAMERA, "no cameras in stream " + m_video.id);
            return false;
        }
        std::string missing;
        int present = 0;
        for (const auto& cam : cameras) {
            if (m_storage && m_storage->is_exists(cam)) ++present;
            else missing += (missing.empty() ? "" : ", ") + cam;
        }
        if (present == 0) {
            set_error(signaling::CODE_NEURAL_CAMERA, "no cameras in storage: " + missing);
            return false;
        }
        if (!missing.empty()) m_logger.warn("start(): cameras not in storage yet: " + missing);

        // Фоновый воркер кадров поднимаем до обработки: он снимает кодирование
        // JPEG и запись файлов с потока инференса.
        if (!m_frame_running.exchange(true)) {
            m_frame_thread = std::thread(&USlot::frame_worker, this);
        }

        m_infer_seq = 0;
        m_next_seq = 1;
        m_pending.clear();
        m_fps_window = std::chrono::steady_clock::now();
        m_fps_count = 0;
        if (!m_infer_running.exchange(true)) {
            for (int i = 0; i < m_depth; ++i)
                m_infer_threads.emplace_back(&USlot::infer_worker, this);
        }

        // Полотно ровно под вход модели: леттербокс в классификаторе вырождается в копию
        int width = 640;
        int height = 640;
        {
            std::lock_guard<std::mutex> lk(m_resource_mutex);
            const auto& info = m_classifier->info();
            if (info.input_width > 0 && info.input_height > 0) {
                width = info.input_width;
                height = info.input_height;
            }
        }
        m_canvas_width.store(width);
        m_canvas_height.store(height);

        m_composer = std::make_unique<UCanvasComposer>(
            m_context, m_storage, width, height, m_video,
            [this](cv::Mat rgba, FCanvasInfo tiles) { on_canvas(std::move(rgba), std::move(tiles)); },
            m_level, "Canvas<" + m_config.id + "/" + m_video.id + ">");
        if (!m_composer->start(m_fps_limit)) {
            m_composer.reset();
            set_error(signaling::CODE_NEURAL_CANVAS, "canvas composer didn't start");
            return false;
        }

        // Камера могла появиться после неудачного старта — ошибка снята
        {
            std::lock_guard<std::mutex> lk(m_error_mutex);
            m_error_code.store(0);
            m_error.clear();
        }

        m_logger.info("start(): slot=" + m_config.id +
            " stream=" + m_video.id +
            " canvas=" + std::to_string(width) + "x" + std::to_string(height) +
            " tiles=" + std::to_string(m_video.tiles.size()) +
            " fps<=" + std::to_string(m_fps_limit) +
            " depth=" + std::to_string(m_depth) + "/" + std::to_string(depth_actual()) +
            " layout=" + model_layout() +
            " output=" + m_stream_id);
        return true;
    }

    void USlot::stop() {
        if (m_composer) {
            m_composer->stop();
            m_composer.reset();
        }

        if (m_infer_running.exchange(false)) {
            m_infer_cv.notify_all();
            for (auto& t : m_infer_threads) if (t.joinable()) t.join();
            m_infer_threads.clear();
            std::lock_guard<std::mutex> lk(m_infer_mutex);
            m_infer_queue.clear();
        }

        bool frame_was_running = false;
        {
            // Флаг меняется под мьютексом воркера
            std::lock_guard<std::mutex> lk(m_frame_mutex);
            frame_was_running = m_frame_running.exchange(false);
        }
        if (frame_was_running) {
            m_frame_cv.notify_all();
            if (m_frame_thread.joinable()) m_frame_thread.join();
        }

        // Теперь безопасно освобождаем ресурсы.
        std::lock_guard<std::mutex> lk(m_resource_mutex);
        if (m_streamer) {
            try { m_streamer->stop(); }
            catch (...) {}
            m_streamer.reset();
            // Размер принадлежал выводу, которого больше нет
            m_stream_width.store(0);
            m_stream_height.store(0);
        }
        m_classifier.reset();

        std::lock_guard<std::mutex> dl(m_deliver_mutex);
        for (auto& [cam, tracker] : m_trackers) if (tracker) tracker->reset();
        m_pending.clear();
        m_camera_lag.clear();
        m_zone_maps.clear();
        m_zone_tracks.clear();
    }

    const UZoneMap* USlot::zone_map(const std::string& camera, const cv::Size& size, const std::vector<FDetection>& zone_dets) {
        if (m_config.zones.empty()) return nullptr;
        auto it = m_zone_maps.find(camera);
        // Нарисованные зоны меняются только с размером кадра, зоны-классы — каждый кадр
        if (m_class_zones || it == m_zone_maps.end() || it->second.frame() != size) {
            std::vector<FZonePolygon> polygons;
            if (const auto by_config = m_video.zones.find(m_config.id); by_config != m_video.zones.end())
                if (const auto cam = by_config->second.find(camera); cam != by_config->second.end())
                    polygons = drawn_polygons(m_config.zones, cam->second);
            append_class_zones(polygons, m_config.zones, zone_dets, size);
            it = m_zone_maps.insert_or_assign(camera, UZoneMap(m_config.zones, polygons, size)).first;
        }
        return it->second.empty() ? nullptr : &it->second;
    }

    std::vector<FDetection> USlot::take_zone_detections(std::vector<FDetection>& dets) const {
        std::vector<FDetection> zone_dets;
        if (!m_class_zones) return zone_dets;
        std::erase_if(dets, [&](FDetection& d) {
            if (!class_zone(m_config.zones, d.class_id)) return false;
            if (!d.polygons.empty() && d.confidence >= m_config.thresholds.confidence) zone_dets.push_back(std::move(d));
            return true;
        });
        return zone_dets;
    }

    bool USlot::update_zones(const std::vector<FTrack>& tracks, std::chrono::steady_clock::time_point at) {
        bool up = false;
        for (const auto& t : tracks) {
            // Пробный трек живёт сырой зоной, в потере зона заморожена
            if (t.id < 0 || t.lost_frames > 0) continue;
            auto [it, fresh] = m_zone_tracks.try_emplace(t.id);
            auto& s = it->second;
            if (fresh) {
                s.zone = t.detection.zone;
                s.held = at;
                continue;
            }
            const int before = s.zone;
            const auto step = step_zone(s, t.detection.zone, at, m_config.zones, m_config.zone_enter_frames, m_config.zone_leave_s);
            if (step == EZoneStep::SAME) continue;
            up = up || step == EZoneStep::UP;
            m_logger.debug("Zone: track=" + std::to_string(t.id) + " " + std::to_string(before) + " -> " + std::to_string(s.zone));
        }
        return up;
    }

    int USlot::track_zone(const FTrack& t) const {
        if (t.id >= 0)
            if (const auto it = m_zone_tracks.find(t.id); it != m_zone_tracks.end()) return it->second.zone;
        return t.detection.zone;
    }

    inline std::string serialize_detection(const FDetection& d) {
        std::ostringstream ss;
        ss << std::fixed << std::setprecision(3);
        ss << "Detection{"
            << " bbox=("
            << d.x1_coord << ", "
            << d.y1_coord << ", "
            << d.x2_coord << ", "
            << d.y2_coord << "),"
            << " confidence=" << d.confidence
            << ", class_id=" << d.class_id
            << " }";
        return ss.str();
    }

    // Контуры в нормированных координатах кадра плоскими массивами [x1, y1, x2, y2, ...]
    static boost::json::array polygons_json(const std::vector<std::vector<cv::Point>>& polygons, float img_w, float img_h) {
        const auto norm = [](int v, float size) { return std::round(v / static_cast<double>(size) * 1e4) / 1e4; };
        boost::json::array out;
        for (const auto& polygon : polygons) {
            boost::json::array flat;
            flat.reserve(polygon.size() * 2);
            for (const auto& p : polygon) {
                flat.emplace_back(norm(p.x, img_w));
                flat.emplace_back(norm(p.y, img_h));
            }
            out.push_back(std::move(flat));
        }
        return out;
    }

    // Зоны-классы кадра для плеера: контуры масок по зонам каталога с цветом и именем зоны; зоны без масок не попадают
    static boost::json::array zones_json(const std::vector<FZoneInfo>& catalog, const std::vector<FDetection>& zone_dets, float img_w, float img_h) {
        boost::json::array out;
        if (img_w <= 0 || img_h <= 0) return out;
        for (const auto& z : catalog) {
            if (!is_class_zone(z)) continue;
            std::vector<std::vector<cv::Point>> polygons;
            for (const auto& d : zone_dets)
                if (d.class_id == z.class_id) polygons.insert(polygons.end(), d.polygons.begin(), d.polygons.end());
            if (polygons.empty()) continue;
            boost::json::object o;
            o["id"] = z.id;
            o["name"] = z.name;
            o["color"] = z.color;
            o["polygons"] = polygons_json(polygons, img_w, img_h);
            out.push_back(std::move(o));
        }
        return out;
    }

    void USlot::send_detections(const std::string& camera, const std::vector<FDetection>& detections, const std::vector<FDetection>& zone_dets, const cv::Size& resolution, float lag_ms) {
        auto& sender = sender_for(camera);
        if (!sender) return;

        const float img_w = static_cast<float>(resolution.width);
        const float img_h = static_cast<float>(resolution.height);

        boost::json::array dets_arr;
        for (const auto& det : detections) {
            std::string superclass_key;
            std::string class_name;
            std::string class_color;

            for (const auto& cls : m_config.classes) {
                if (cls.id == det.class_id) {
                    class_name = cls.name;
                    superclass_key = cls.superclass;
                    class_color = cls.color;
                    break;
                }
            }

            boost::json::object d;
            d["id"] = det.class_id;
            d["name"] = class_name;
            d["color"] = class_color;
            d["superclass"] = superclass_key;
            d["confidence"] = det.confidence;

            boost::json::array rect;
            rect.emplace_back(img_w > 0 ? det.x1_coord / img_w : 0.0f);
            rect.emplace_back(img_h > 0 ? det.y1_coord / img_h : 0.0f);
            rect.emplace_back(img_w > 0 ? det.x2_coord / img_w : 0.0f);
            rect.emplace_back(img_h > 0 ? det.y2_coord / img_h : 0.0f);
            d["rect"] = std::move(rect);
            if (!det.polygons.empty() && img_w > 0 && img_h > 0) d["polygons"] = polygons_json(det.polygons, img_w, img_h);

            dets_arr.push_back(std::move(d));
        }

        boost::json::object meta;
        meta["detections"] = std::move(dets_arr);
        if (auto zones = zones_json(m_config.zones, zone_dets, img_w, img_h); !zones.empty()) meta["zones"] = std::move(zones);
        meta["source"] = source_id();
        meta["source_name"] = source_name();
        meta["lag_ms"] = lag_ms;
        meta["fps"] = m_fps.load();

        const std::string msg = make_socket_message("neural", true, nullptr, nullptr, &meta);
        sender(msg);
    }

    void USlot::send_tracks(const std::string& camera, const std::vector<FTrack>& tracks, const std::vector<FDetection>& zone_dets,
        const cv::Size& resolution, float lag_ms)
    {
        auto& sender = sender_for(camera);
        if (!sender) return;

        const float img_w = static_cast<float>(resolution.width);
        const float img_h = static_cast<float>(resolution.height);

        boost::json::array tracks_arr;
        for (const auto& t : tracks) {
            // Ищем метаданные класса
            std::string superclass_key, class_name, class_color;
            for (const auto& cls : m_config.classes) {
                if (cls.id == t.class_id) {
                    class_name = cls.name;
                    superclass_key = cls.superclass;
                    class_color = cls.color;
                    break;
                }
            }

            boost::json::object obj;
            obj["track_id"] = t.id;
            obj["class_id"] = t.class_id;
            obj["name"] = class_name;
            obj["color"] = class_color;
            obj["superclass"] = superclass_key;
            obj["confidence"] = t.confidence;
            obj["state"] = track_state_str(t.state);
            obj["age"] = t.age;
            obj["lost_frames"] = t.lost_frames;

            // Нормализованные координаты [x1, y1, x2, y2]
            boost::json::array rect;
            rect.emplace_back(img_w > 0 ? t.detection.x1_coord / img_w : 0.0f);
            rect.emplace_back(img_h > 0 ? t.detection.y1_coord / img_h : 0.0f);
            rect.emplace_back(img_w > 0 ? t.detection.x2_coord / img_w : 0.0f);
            rect.emplace_back(img_h > 0 ? t.detection.y2_coord / img_h : 0.0f);
            obj["rect"] = std::move(rect);
            // Контуры только у найденного на этом кадре: в потере остаётся рамка
            if (t.lost_frames == 0 && !t.detection.polygons.empty() && img_w > 0 && img_h > 0)
                obj["polygons"] = polygons_json(t.detection.polygons, img_w, img_h);

            tracks_arr.push_back(std::move(obj));
        }

        boost::json::object meta;
        meta["tracks"] = std::move(tracks_arr);
        if (auto zones = zones_json(m_config.zones, zone_dets, img_w, img_h); !zones.empty()) meta["zones"] = std::move(zones);
        meta["source"] = source_id();
        meta["source_name"] = source_name();
        meta["lag_ms"] = lag_ms;
        meta["fps"] = m_fps.load();

        const std::string msg = make_socket_message("neural_tracks", true, nullptr, nullptr, &meta);
        sender(msg);
    }

    // Логирование событий, прошедших маску трекера filter_events
    void USlot::log_events(const std::vector<FTrackEventRecord>& events) {
        for (const auto& e : events) {
            std::ostringstream ss;
            ss << "Event: " << track_event_str(e.event)
                << " track=" << e.track.id
                << " class=" << e.track.class_id
                << " conf=" << std::fixed << std::setprecision(2) << e.track.confidence
                << " bbox=("
                << e.track.detection.x1_coord << ","
                << e.track.detection.y1_coord << ","
                << e.track.detection.x2_coord << ","
                << e.track.detection.y2_coord << ")";
            m_logger.debug(ss.str());
        }
    }

    gateway::FGatewayDetection USlot::make_gateway_detection(int class_id, double confidence, const FDetection& det) const {
        gateway::FGatewayDetection g;
        g.cid = class_id;
        g.cf = confidence;

        for (const auto& cls : m_config.classes) {
            if (cls.id == class_id) {
                g.cls = cls.name;
                if (!cls.superclass.empty()) g.scls = cls.superclass;
                break;
            }
        }
        if (g.scls) {
            const auto& sc = m_config.superclasses;
            const auto it = std::find_if(sc.begin(), sc.end(), [&](const auto& s) { return s.key == *g.scls; });
            g.scid = static_cast<int>(it - sc.begin());
        }

        // Пиксельные координаты x, y, w, h — как ждёт протокол шлюза.
        const int x1 = static_cast<int>(std::lround(det.x1_coord));
        const int y1 = static_cast<int>(std::lround(det.y1_coord));
        const int x2 = static_cast<int>(std::lround(det.x2_coord));
        const int y2 = static_cast<int>(std::lround(det.y2_coord));
        g.box = { x1, y1, std::max(0, x2 - x1), std::max(0, y2 - y1) };
        return g;
    }

    // Пакет мастеру: все треки камеры за такт с их событием и удалённые в такте, рамки в пикселях кадра камеры
    detection::FPacket USlot::make_packet(const std::string& camera, const cv::Size& resolution, const std::vector<FTrack>& tracks,
        const std::vector<FTrackEventRecord>& events, const gateway::FGatewayTimeGps& time_gps,
        const std::vector<FTilePlacement>& tiles) const
    {
        detection::FPacket packet;
        packet.video_id = m_video.id;
        packet.config_id = config_id();
        packet.camera_id = camera;
        packet.time_gps = time_gps;
        packet.width = resolution.width;
        packet.height = resolution.height;

        const auto record = [this, &tiles, &camera](const FTrack& t, std::optional<ETrackEvent> event) {
            detection::FTrackRecord r{ std::max<std::int64_t>(t.id, 0), event, t.state,
                make_gateway_detection(t.class_id, t.confidence, t.detection) };
            // Размер во входе сети: по нему мастер судит, мог ли объект быть различим (правило СИЗ Искры)
            const cv::Size net = net_size(tiles, camera, t.detection);
            r.net_w = net.width;
            r.net_h = net.height;
            const int zone = track_zone(t);
            const int rank = zone_rank(m_config.zones, zone);
            if (rank != INT_MAX) {
                r.zone_id = zone;
                r.zone_priority = rank;
                r.zone_name = m_config.zones[rank - 1].name;
            }
            return r;
        };
        const auto same_box = [](const FDetection& a, const FDetection& b) {
            return a.x1_coord == b.x1_coord && a.y1_coord == b.y1_coord && a.x2_coord == b.x2_coord && a.y2_coord == b.y2_coord;
        };

        packet.tracks.reserve(tracks.size() + events.size());
        for (const auto& t : tracks) packet.tracks.push_back(record(t, std::nullopt));

        for (const auto& e : events) {
            // Удалённого трека в списке уже нет — он идёт отдельной записью с последней рамкой
            if (e.event == ETrackEvent::REMOVED) {
                packet.tracks.push_back(record(e.track, e.event));
                continue;
            }
            for (std::size_t i = 0; i < tracks.size(); ++i) {
                auto& r = packet.tracks[i];
                if (r.event) continue;
                // Пробный трек без номера узнаётся по рамке
                const bool match = e.track.id >= 0 ? tracks[i].id == e.track.id : tracks[i].id < 0 && same_box(tracks[i].detection, e.track.detection);
                if (match) {
                    r.event = e.event;
                    break;
                }
            }
        }
        return packet;
    }

    void USlot::enqueue_frame(FFrameTask task) {
        bool dropped = false;
        {
            std::lock_guard<std::mutex> lk(m_frame_mutex);
            if (m_frame_queue.size() >= kFrameQueue) {
                m_frame_queue.pop_front();
                dropped = true;
            }
            m_frame_queue.push_back(std::move(task));
        }

        if (dropped) m_logger.warn("frame queue overflow: oldest image dropped");
        m_frame_cv.notify_one();
    }

    void USlot::frame_worker() {
        while (true) {
            std::deque<FFrameTask> batch;
            {
                std::unique_lock<std::mutex> lk(m_frame_mutex);
                m_frame_cv.wait(lk, [this] { return !m_frame_queue.empty() || !m_frame_running.load(); });
                if (!m_frame_running.load() && m_frame_queue.empty()) break;
                batch.swap(m_frame_queue);
            }
            for (const auto& task : batch) process_frame_task(task);
        }
    }

    void USlot::process_frame_task(const FFrameTask& task) {
        if (task.rgb.empty()) return;

        cv::Mat bgr;
        cv::cvtColor(task.rgb, bgr, cv::COLOR_RGB2BGR);

        // Мастеру — чистый кадр камеры без рамок и подписей
        if (task.image_id && m_master) {
            std::vector<uchar> buf;
            const std::vector<int> params{ cv::IMWRITE_JPEG_QUALITY, 85 };
            if (cv::imencode(".jpg", bgr, buf, params)) {
                m_master->send_image(task.image_id, std::string(buf.begin(), buf.end()), task.width, task.height);
            }
            else {
                m_logger.warn("master: jpeg encode failed, image " + std::to_string(task.image_id) + " dropped");
            }
        }
    }

    void USlot::on_canvas(cv::Mat rgba, FCanvasInfo tiles) {
        if (rgba.empty()) return;

        // Синхронизированное время шлюза, иначе локальные часы
        gateway::FGatewayTimeGps time_gps = m_time_provider ? m_time_provider() : gateway::FGatewayTimeGps{};
        if (time_gps.unix_ms == 0) time_gps.unix_ms = now_ms();

        // Сборщик не ждёт NPU: полотно либо встаёт в очередь, либо теряется
        {
            std::lock_guard<std::mutex> lk(m_infer_mutex);
            if (static_cast<int>(m_infer_queue.size()) >= m_depth) {
                m_dropped.fetch_add(1);
                return;
            }
            m_infer_queue.push_back({ ++m_infer_seq, std::move(rgba), std::move(tiles), std::chrono::steady_clock::now(), time_gps });
        }
        m_infer_cv.notify_one();
    }

    namespace {
        // Экспоненциальное сглаживание метрик статуса
        void ema(std::atomic<float>& value, float sample) {
            const float old = value.load();
            value.store(old == 0.f ? sample : old * 0.9f + sample * 0.1f);
        }

        // Рамка с меньшей долей площади в своём тайле склеена моделью через шов тайлов
        constexpr float kMinTileShare = 0.9f;

        bool has_area(const FDetection& d) {
            return d.x2_coord > d.x1_coord && d.y2_coord > d.y1_coord;
        }

        // Рамка и контуры, вписанные в область тайла; false — рамка целиком за окном
        bool clip_to(const cv::Rect& r, FDetection& d) {
            d.x1_coord = std::clamp(d.x1_coord, r.x, r.x + r.width);
            d.x2_coord = std::clamp(d.x2_coord, r.x, r.x + r.width);
            d.y1_coord = std::clamp(d.y1_coord, r.y, r.y + r.height);
            d.y2_coord = std::clamp(d.y2_coord, r.y, r.y + r.height);
            for (auto& polygon : d.polygons)
                for (auto& p : polygon) p = { std::clamp(p.x, r.x, r.x + r.width), std::clamp(p.y, r.y, r.y + r.height) };
            return has_area(d);
        }
    }

    void USlot::infer_worker() {
        while (true) {
            FInferJob job;
            {
                std::unique_lock<std::mutex> lk(m_infer_mutex);
                m_infer_cv.wait(lk, [this] { return !m_infer_queue.empty() || !m_infer_running.load(); });
                if (!m_infer_running.load()) break;
                job = std::move(m_infer_queue.front());
                m_infer_queue.pop_front();
            }

            const auto started = std::chrono::steady_clock::now();
            ema(m_wait_ms, std::chrono::duration<float, std::milli>(started - job.enqueued).count());

            FInferred inferred;
            inferred.rgb = job.rgb;
            inferred.tiles = std::move(job.tiles);
            inferred.time_gps = job.time_gps;
            inferred.at = job.enqueued;
            inferred.result = m_classifier->classify(job.rgb);

            ema(m_infer_ms, std::chrono::duration<float, std::milli>(std::chrono::steady_clock::now() - started).count());
            auto& dets = inferred.result.detections;
            if (m_config.thresholds.require_mask && m_classifier->segmentation())
                std::erase_if(dets, [](const FDetection& d) { return d.polygons.empty(); });
            if (inferred.tiles) {
                const auto& tiles = *inferred.tiles;
                std::erase_if(dets, [&](const FDetection& d) {
                    const int i = tile_of(tiles, d);
                    return i >= 0 && tile_share(tiles[i], d) < kMinTileShare;
                });
            }
            ema(m_det_count, static_cast<float>(std::count_if(dets.begin(), dets.end(),
                [this](const FDetection& d) { return d.confidence >= m_config.thresholds.confidence; })));
            deliver(job.seq, std::move(inferred));
        }
    }

    void USlot::deliver(std::int64_t seq, FInferred inferred) {
        std::lock_guard<std::mutex> lk(m_deliver_mutex);
        m_pending.emplace(seq, std::move(inferred));

        // Отдаём подряд всё, что уже досчиталось; дыра в номерах ждёт свой кадр
        while (!m_pending.empty() && m_pending.begin()->first == m_next_seq) {
            auto& ready = m_pending.begin()->second;
            process_inferred(ready.rgb, ready);
            m_pending.erase(m_pending.begin());
            ++m_next_seq;

            ++m_fps_count;
            const auto now = std::chrono::steady_clock::now();
            const float elapsed = std::chrono::duration<float>(now - m_fps_window).count();
            if (elapsed >= 1.f) {
                m_fps.store(m_fps_count / elapsed);
                m_fps_count = 0;
                m_fps_window = now;
            }
        }
    }

    void USlot::process_inferred(cv::Mat rgb_pixels, FInferred& inferred) {
        auto& result = inferred.result;
        static const std::vector<FTilePlacement> no_tiles;
        const auto& tiles = inferred.tiles ? *inferred.tiles : no_tiles;

        // Рамка полотна принадлежит тайлу по центру и переводится в кадр своей камеры
        std::map<std::string, std::vector<FDetection>> by_camera;
        std::map<std::string, cv::Size> resolution;
        std::map<std::string, SPGLTextureWrapper> source;
        std::map<std::string, int> tile_count;
        // Окна камеры, которые видит модель, в пикселях кадра камеры
        std::map<std::string, std::vector<cv::Rect2f>> visible;
        for (const auto& t : tiles) {
            if (t.state != ETileState::OK) continue;
            ++tile_count[t.camera];
            resolution[t.camera] = cv::Size(t.cam_w, t.cam_h);
            source[t.camera] = t.frame;
            visible[t.camera].emplace_back(t.crop.x * t.cam_w, t.crop.y * t.cam_h, t.crop.width * t.cam_w, t.crop.height * t.cam_h);
            by_camera[t.camera];
        }
        for (const auto& d : result.detections) {
            const int i = tile_of(tiles, d);
            if (i < 0) continue;
            FDetection cam = to_camera(tiles[i], d);
            if (has_area(cam)) by_camera[tiles[i].camera].push_back(std::move(cam));
        }

        // Отставание от выхода кадра камеры из декодера до отправки рамок, сглаженное по камере
        float slot_lag = 0.f;
        const auto lag_of = [&](const std::string& camera) {
            float& lag = m_camera_lag[camera];
            const auto it = source.find(camera);
            if (it != source.end() && it->second && it->second->arrived != std::chrono::steady_clock::time_point{}) {
                const float sample = std::chrono::duration<float, std::milli>(std::chrono::steady_clock::now() - it->second->arrived).count();
                lag = lag == 0.f ? sample : lag * 0.9f + sample * 0.1f;
            }
            slot_lag = std::max(slot_lag, lag);
            return lag;
        };

        int total_tracks = 0;
        for (auto& [camera, dets] : by_camera) {
            // Одна камера в нескольких тайлах даёт дубли в зоне перекрытия
            if (tile_count[camera] > 1) dets = apply_nms(dets, m_config.thresholds.nms);
            const cv::Size& size = resolution[camera];
            const auto zone_dets = take_zone_detections(dets);
            if (const auto* zones = zone_map(camera, size, zone_dets))
                for (auto& d : dets) d.zone = zones->zone_of(d);

            auto& tracker = m_trackers[camera];
            if (tracker) {
                auto update_result = tracker->update(dets, FTrackerFrame{ size.width, size.height, inferred.at, visible[camera] });
                if (update_result.has_events()) log_events(update_result.events);
                const bool zone_up = update_zones(tracker->tracks(), inferred.at);

                // Такт уходит мастеру, пока у камеры есть треки или в нём удалён последний
                if (!tracker->tracks().empty() || update_result.has_events()) {
                    const bool want_image = m_composer && ((m_image_zone_up && zone_up) || std::any_of(update_result.events.begin(), update_result.events.end(),
                        [this](const FTrackEventRecord& e) { return event_matches_mask(e.event, m_image_events); }));

                    std::uint64_t image_id = 0;
                    if (m_master) {
                        auto packet = make_packet(camera, size, tracker->tracks(), update_result.events, inferred.time_gps, tiles);
                        if (want_image) image_id = packet.image_id = m_master->reserve_image_id();
                        m_master->send_packet(std::move(packet));
                    }

                    if (image_id) {
                        FFrameTask task;
                        task.camera = camera;
                        task.image_id = image_id;
                        m_composer->request_snapshot(source[camera], [this, task = std::move(task)](cv::Mat shot) mutable {
                            if (shot.empty()) return;
                            task.rgb = std::move(shot);
                            task.width = task.rgb.cols;
                            task.height = task.rgb.rows;
                            enqueue_frame(std::move(task));
                        });
                    }
                }

                for (const auto& e : update_result.events)
                    if (e.event == ETrackEvent::REMOVED) m_zone_tracks.erase(e.track.id);

                send_tracks(camera, tracker->tracks(), zone_dets, size, lag_of(camera));
                total_tracks += static_cast<int>(tracker->tracks().size());
            }
            else {
                send_detections(camera, dets, zone_dets, size, lag_of(camera));
            }
        }
        m_track_count.store(total_tracks);
        m_lag_ms.store(slot_lag);

        if (m_streaming_enabled) {
            std::vector<FDetection> draw_dets;
            std::vector<EBoxStyle> draw_styles;

            // Зоны-классы — заливкой и контуром цветом зоны под рамками, в пределах своего тайла
            if (m_class_zones) {
                for (const auto& d : result.detections) {
                    const auto* z = class_zone(m_config.zones, d.class_id);
                    if (!z || d.polygons.empty() || d.confidence < m_config.thresholds.confidence) continue;
                    const int i = tile_of(tiles, d);
                    const cv::Rect clip = i >= 0 ? cv::Rect(tiles[i].dst) : cv::Rect(0, 0, rgb_pixels.cols, rgb_pixels.rows);
                    for (const auto& polygon : d.polygons) draw_zone(rgb_pixels, clip, polygon, hex_to_rgb(z->color));
                }
            }

            const bool with_tracker = !m_trackers.empty() && m_trackers.begin()->second;
            if (with_tracker) {
                // Треки живут в кадре камеры и рисуются в каждом её тайле
                for (const auto& t : tiles) {
                    if (t.state != ETileState::OK) continue;
                    auto it = m_trackers.find(t.camera);
                    if (it == m_trackers.end() || !it->second) continue;
                    for (const auto& tr : it->second->tracks()) {
                        // Найденный подтверждённый — сплошной, пробный — пунктир, с пропусками — пунктир с подписью
                        EBoxStyle style = EBoxStyle::DASHED_LABELED;
                        if (tr.state == ETrackState::TENTATIVE) style = EBoxStyle::DASHED;
                        else if (tr.state == ETrackState::CONFIRMED && tr.lost_frames == 0) style = EBoxStyle::SOLID;
                        FDetection d = to_canvas(t, tr.detection);
                        if (tr.lost_frames != 0) d.polygons.clear();
                        if (!clip_to(t.dst, d)) continue;
                        draw_dets.push_back(std::move(d));
                        draw_styles.push_back(style);
                    }
                }
            }
            else {
                draw_dets = std::move(result.detections);
                if (m_class_zones) std::erase_if(draw_dets, [this](const FDetection& d) { return class_zone(m_config.zones, d.class_id) != nullptr; });
            }

            draw_detections_grouped(rgb_pixels, draw_dets, m_config.classes, m_config.superclasses, draw_styles);

            std::lock_guard<std::mutex> lk(m_resource_mutex);
            if (ensure_streamer(rgb_pixels.cols, rgb_pixels.rows)) {
                m_streamer->push_frame(std::move(rgb_pixels), inferred.at);
            }
        }
    }

} // namespace neural
} // namespace varan