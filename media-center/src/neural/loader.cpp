#include "neural/loader.h"
#include "core/machine-config.h"
#include "core/paths.h"
#include "core/time-sync.h"
#include "neural/npu-pool.h"
#include "signaling_definers.h"

#include <algorithm>
#include <fstream>
#include <sstream>
#include <set>
#include <map>
#include <cstdlib>
#include <utility>

namespace varan {
namespace neural {

    UNeuralLoader::UNeuralLoader(
        const std::string& ip_address,
        const std::string& port,
        std::shared_ptr<const webrtc::UIceServers> ice_servers,
        birdview::UEGLContextManager* context,
        FFrameStorage<IFrame>* storage,
        std::filesystem::path config_path,
        std::filesystem::path state_path,
        FDeviceInfo device,
        std::shared_ptr<detection::UDetectionClient> master,
        ULogger::ELoggerLevel level)
        : m_ip(ip_address), m_port(port)
        , m_ice_servers(std::move(ice_servers))
        , m_context(context), m_storage(storage), m_level(level)
        , m_config_path(std::move(config_path))
        , m_streams_path(varan::paths().neural.streams)
        , m_state_path(std::move(state_path))
        , m_device(std::move(device))
        , m_master(std::move(master))
        , m_logger("NeuralLoader", level)
        , m_json_configurator(&m_logger)
    {
        load_state();
    }

    UNeuralLoader::~UNeuralLoader() { stop_async_run(); }

    gateway::FGatewayTimeGps UNeuralLoader::current_synced_time() const {
        if (!time_sync::synced()) {
            return {};
        }
        return time_sync::now();
    }

    std::string UNeuralLoader::make_output_id(const std::string& config_id, const std::string& stream_id) const {
        return "stream_" + config_id + "_" + stream_id;
    }

    // Первая камера из старых полей дескриптора: camera_layout (single / tiles / regions) или camera_matrix
    static std::string legacy_first_camera(const boost::json::object& eo) {
        if (auto* cl = eo.if_contains("camera_layout"); cl && cl->is_object()) {
            const auto& o = cl->as_object();
            if (auto* s = o.if_contains("single"); s && s->is_string() && !s->as_string().empty())
                return s->as_string().c_str();
            for (const char* key : { "tiles", "regions" }) {
                auto* arr = o.if_contains(key);
                if (!arr || !arr->is_array()) continue;
                for (const auto& t : arr->as_array()) {
                    if (!t.is_object()) continue;
                    if (auto* c = t.as_object().if_contains("camera"); c && c->is_string() && !c->as_string().empty())
                        return c->as_string().c_str();
                }
            }
        }
        if (auto* cm = eo.if_contains("camera_matrix"); cm && cm->is_array()) {
            for (const auto& row : cm->as_array()) {
                if (!row.is_array()) continue;
                for (const auto& c : row.as_array())
                    if (c.is_string() && !c.as_string().empty()) return c.as_string().c_str();
            }
        }
        return {};
    }

    std::map<std::string, FVideoStream> UNeuralLoader::read_streams() const {
        std::map<std::string, FVideoStream> out;
        try {
            if (!std::filesystem::exists(m_streams_path)) return out;
            std::ifstream f(m_streams_path);
            std::stringstream ss; ss << f.rdbuf();
            auto v = boost::json::parse(ss.str());
            if (!v.is_object()) return out;
            for (const auto& [id, val] : v.as_object())
                out[std::string(id)] = parse_stream(val, std::string(id));
        }
        catch (const std::exception& e) {
            m_logger.error("read_streams(): " + std::string(e.what()));
        }
        return out;
    }

    bool UNeuralLoader::write_streams(const std::map<std::string, FVideoStream>& streams) {
        try {
            boost::json::object obj;
            for (const auto& [id, s] : streams) obj[id] = serialize_stream(s);
            std::filesystem::create_directories(m_streams_path.parent_path());
            std::ostringstream oss;
            pretty_print(oss, obj);
            std::ofstream f(m_streams_path);
            f << oss.str();
            return true;
        }
        catch (const std::exception& e) {
            m_logger.error("write_streams(): " + std::string(e.what()));
            return false;
        }
    }

    std::string UNeuralLoader::ensure_camera_stream(const std::string& config_id, const std::string& camera) {
        const std::string id = config_id + "_" + camera;
        std::lock_guard<std::mutex> lk(m_streams_mutex);
        auto streams = read_streams();
        if (streams.count(id)) return id;
        int width = 640, height = 640;
        probe_model_size(config_id, width, height);
        streams[id] = stream_from_camera(id, camera, width, height);
        write_streams(streams);
        m_logger.info("ensure_camera_stream(): created stream '" + id + "' for " + config_id + " on " + camera);
        return id;
    }

    std::vector<FVideoStream> UNeuralLoader::list_streams() const {
        std::lock_guard<std::mutex> lk(m_streams_mutex);
        std::vector<FVideoStream> out;
        for (auto& [id, s] : read_streams()) out.push_back(std::move(s));
        return out;
    }

    std::optional<FVideoStream> UNeuralLoader::get_stream(const std::string& id) const {
        std::lock_guard<std::mutex> lk(m_streams_mutex);
        auto streams = read_streams();
        auto it = streams.find(id);
        if (it == streams.end()) return std::nullopt;
        return it->second;
    }

    // Описание модели в записи конфигурации
    static boost::json::object model_json(const FModelInfo& info) {
        boost::json::object o;
        o["file"] = std::filesystem::path(info.path).filename().string();
        o["input_width"] = info.input_width;
        o["input_height"] = info.input_height;
        o["class_count"] = info.class_count;
        o["layout"] = info.layout;
        o["quantized"] = info.quantized;
        o["weight_bytes"] = static_cast<std::int64_t>(info.weight_bytes);
        return o;
    }

    std::optional<FModelInfo> UNeuralLoader::probe_model(const std::string& model_path) const {
        try {
            // Модель уже загруженного слота берётся из общей группы пула без нового rknn_init
            auto handle = UNpuPool::instance().attach(model_path, 1, nullptr);
            const auto& info = handle->info();
            if (info.input_width <= 0 || info.input_height <= 0) return std::nullopt;
            return info;
        }
        catch (const std::exception& e) {
            m_logger.warn("probe_model(): " + model_path + ": " + e.what());
            return std::nullopt;
        }
    }

    bool UNeuralLoader::probe_model_size(const std::string& config_id, int& width, int& height) {
        const auto full = get_configuration_full(config_id);
        if (!full.is_object()) return false;
        const auto& o = full.as_object();
        if (auto* m = o.if_contains("model"); m && m->is_object()) {
            const auto* w = m->as_object().if_contains("input_width");
            const auto* h = m->as_object().if_contains("input_height");
            if (w && h && w->is_int64() && h->is_int64() && w->as_int64() > 0 && h->as_int64() > 0) {
                width = static_cast<int>(w->as_int64());
                height = static_cast<int>(h->as_int64());
                return true;
            }
        }
        const auto* path = o.if_contains("model_path");
        if (!path || !path->is_string()) return false;
        const auto info = probe_model(path->as_string().c_str());
        if (!info) return false;
        sync_model(config_id, *info);
        width = info->input_width;
        height = info->input_height;
        return true;
    }

    void UNeuralLoader::sync_model(const std::string& config_id, const FModelInfo& info) {
        std::lock_guard<std::mutex> lk(m_configs_mutex);
        try {
            if (!std::filesystem::exists(m_config_path)) return;
            std::ifstream f(m_config_path);
            std::stringstream ss; ss << f.rdbuf();
            f.close();
            auto v = boost::json::parse(ss.str());
            if (!v.is_object()) return;
            auto* entry = v.as_object().if_contains(config_id);
            if (!entry || !entry->is_object()) return;
            auto model = model_json(info);
            if (auto* old = entry->as_object().if_contains("model"); old && old->is_object() && old->as_object() == model) return;
            entry->as_object()["model"] = std::move(model);
            std::ofstream out(m_config_path);
            out << boost::json::serialize(v);
            m_logger.info("sync_model(): '" + config_id + "' model description updated");
        }
        catch (const std::exception& e) {
            m_logger.error("sync_model(): " + std::string(e.what()));
        }
    }

    // Загрузка текущего состояния с файла
    bool UNeuralLoader::load_state() {
        try {
            if (!std::filesystem::exists(m_state_path)) return false;
            std::ifstream f(m_state_path);
            std::stringstream ss; ss << f.rdbuf();
            auto v = boost::json::parse(ss.str());

            if (!v.is_array()) return false;

            const auto streams = [this] {
                std::lock_guard<std::mutex> lk(m_streams_mutex);
                return read_streams();
            }();
            bool migrated = false;

            std::vector<FNeuralCoreConfig> parsed;
            for (const auto& entry : v.as_array()) {
                if (!entry.is_object()) continue;
                const auto& eo = entry.as_object();

                FNeuralCoreConfig d;
                if (auto* c = eo.if_contains("stream_id"); c && c->is_string())
                    d.stream_id = c->as_string().c_str();
                if (auto* c = eo.if_contains("config_id"); c && c->is_string())
                    d.config_id = c->as_string().c_str();

                // Старое состояние: конфигурация + камера → поток «камера как есть»
                if (d.stream_id.empty() && !d.config_id.empty()) {
                    const std::string camera = legacy_first_camera(eo);
                    if (camera.empty()) continue;
                    d.stream_id = ensure_camera_stream(d.config_id, camera);
                    migrated = true;
                }
                else if (auto it = streams.find(d.stream_id); it == streams.end())
                    m_logger.warn("load_state(): stream '" + d.stream_id + "' not found, slot will fail with 6008");
                else if (d.config_id.empty()) {
                    // Слот старого формата берёт конфигурацию своего потока
                    d.config_id = it->second.legacy_config_id;
                    migrated = true;
                }

                // Старое поле cores игнорируется: ядра раздаёт драйвер
                if (auto* c = eo.if_contains("depth"); c && c->is_int64())
                    d.depth = std::max(1, (int)c->as_int64());

                // Доп параметры
                if (auto* c = eo.if_contains("fps"); c && c->is_int64())
                    d.fps = (int)c->as_int64();
                if (auto* c = eo.if_contains("streaming"); c && c->is_object()) {
                    const auto& st_o = c->as_object();
                    bool enabled = true;
                    if (auto* e = st_o.if_contains("enabled"); e && e->is_bool()) enabled = e->as_bool();
                    if (enabled) {
                        FStreamingDesc stream_desc;
                        if (auto* s = st_o.if_contains("name"); s && s->is_string())
                            stream_desc.name = s->as_string().c_str();
                        if (auto* s = st_o.if_contains("id"); s && s->is_string())
                            stream_desc.id = s->as_string().c_str();
                        d.streaming = std::move(stream_desc);
                    }
                }
                read_event_masks(eo, d);

                if (!d.stream_id.empty())
                    parsed.push_back(std::move(d));
            }

            {
                std::lock_guard<std::mutex> lk(m_loader_mutex);
                m_active_descs = parsed;
                m_logger.info("load_state(): " + std::to_string(m_active_descs.size()) + " slot(s)");
            }
            if (migrated) {
                m_logger.info("load_state(): legacy state migrated, rewriting " + m_state_path.string());
                persist_state(parsed);
            }
            return true;
        }
        catch (const std::exception& e) {
            m_logger.error("load_state(): " + std::string(e.what()));
            return false;
        }
    }

    bool UNeuralLoader::reload_from_state() { return load_state(); }

    // Дескриптор слота в виде записи файла состояния
    static boost::json::object desc_json(const FNeuralCoreConfig& d) {
        boost::json::object entry;
        entry["stream_id"] = d.stream_id;
        entry["config_id"] = d.config_id;
        entry["depth"] = d.depth;
        entry["fps"] = d.fps;
        if (d.streaming) {
            boost::json::object st;
            st["enabled"] = true;
            st["name"] = d.streaming->name;
            if (!d.streaming->id.empty()) st["id"] = d.streaming->id;
            entry["streaming"] = std::move(st);
        }
        write_event_masks(entry, d);
        return entry;
    }

    bool UNeuralLoader::persist_state(const std::vector<FNeuralCoreConfig>& resolved) {
        try {
            boost::json::array arr;
            for (const auto& d : resolved) arr.push_back(desc_json(d));

            std::filesystem::create_directories(m_state_path.parent_path());
            std::ostringstream oss;
            pretty_print(oss, arr);

            std::ofstream f(m_state_path);
            f << oss.str();
        }
        catch (const std::exception& e) {
            m_logger.error("persist_state(): " + std::string(e.what()));
            return false;
        }

        {
            std::lock_guard<std::mutex> lk(m_loader_mutex);
            m_active_descs = resolved;
        }
        m_logger.info("persist_state(): " + std::to_string(resolved.size()) + " entries");
        return true;
    }

    // вывод список конфигурации
    std::vector<FNeuralExports> UNeuralLoader::list_configurations() const {
        std::vector<FNeuralExports> result;
        try {
            if (!std::filesystem::exists(m_config_path)) return result;
            std::ifstream f(m_config_path);
            std::stringstream ss; ss << f.rdbuf();
            auto v = boost::json::parse(ss.str());
            if (!v.is_object()) return result;

            for (const auto& [id, val] : v.as_object()) {
                if (!val.is_object()) continue;
                FNeuralExports info;
                info.id = id;
                if (auto* n = val.as_object().if_contains("name"); n && n->is_string())
                    info.name = n->as_string().c_str();
                else info.name = info.id;
                if (auto* m = val.as_object().if_contains("model"); m && m->is_object())
                    info.model = *m;
                result.push_back(std::move(info));
            }
        }
        catch (...) {}
        return result;
    }

    boost::json::value UNeuralLoader::get_configuration_full(const std::string& id) const {
        try {
            if (!std::filesystem::exists(m_config_path)) return boost::json::value(nullptr);
            std::ifstream f(m_config_path);
            std::stringstream ss; ss << f.rdbuf();
            auto v = boost::json::parse(ss.str());
            if (!v.is_object()) return boost::json::value(nullptr);

            auto it = v.as_object().find(id);
            if (it == v.as_object().end()) return boost::json::value(nullptr);
            return it->value();
        }
        catch (...) {
            return boost::json::value(nullptr);
        }
    }

    std::optional<FConfigInfo> UNeuralLoader::configuration(const std::string& id) const {
        UJsonNeuralConfiguration configurator;
        if (!configurator.read(m_config_path)) return std::nullopt;
        return configurator.load_config(id);
    }

    static boost::json::value read_json_file(const std::filesystem::path& path) {
        try {
            std::ifstream f(path);
            if (!f) return nullptr;
            std::stringstream ss; ss << f.rdbuf();
            return boost::json::parse(ss.str());
        }
        catch (...) {
            return nullptr;
        }
    }

    static std::string pretty(const boost::json::value& value) {
        std::ostringstream oss;
        pretty_print(oss, value);
        return oss.str();
    }

    // На чём стоит слот: дескриптор, конфигурация и видеопоток. Описание модели не входит —
    // его дописывает в конфигурацию сам слот после загрузки
    static std::string slot_basis(const FNeuralCoreConfig& d, const boost::json::object& configs,
        const std::map<std::string, FVideoStream>& streams) {
        boost::json::object basis;
        basis["slot"] = desc_json(d);
        if (const auto* c = configs.if_contains(d.config_id); c && c->is_object()) {
            auto config = c->as_object();
            config.erase("model");
            basis["config"] = std::move(config);
        }
        if (const auto it = streams.find(d.stream_id); it != streams.end())
            basis["stream"] = serialize_stream(it->second);
        return boost::json::serialize(basis);
    }

    void UNeuralLoader::reconcile() {
        const auto configs_v = [this] {
            std::lock_guard<std::mutex> lk(m_configs_mutex);
            if (!m_json_configurator.read(m_config_path))
                m_logger.warn("reconcile(): cannot read " + m_config_path.string());
            return read_json_file(m_config_path);
        }();
        const boost::json::object configs = configs_v.is_object() ? configs_v.as_object() : boost::json::object{};
        const auto streams = [this] {
            std::lock_guard<std::mutex> lk(m_streams_mutex);
            return read_streams();
        }();

        std::vector<FSlotEntry> gone;
        {
            std::lock_guard<std::mutex> lk(m_loader_mutex);
            const bool rebuild = m_rebuild.exchange(false);
            const auto replaced = std::exchange(m_replaced_configs, {});
            std::map<std::string, int> pairs;
            std::vector<FSlotEntry> next;
            size_t kept = 0;
            for (const auto& d : m_active_descs) {
                FSlotEntry entry;
                const std::string pair = d.stream_id + "|" + d.config_id;
                const int n = ++pairs[pair];
                entry.key = n == 1 ? pair : pair + "#" + std::to_string(n);
                entry.desc = d;
                entry.basis = slot_basis(d, configs, streams);
                const auto old = std::find_if(m_entries.begin(), m_entries.end(),
                    [&](const FSlotEntry& e) { return e.key == entry.key; });
                if (old != m_entries.end() && old->basis == entry.basis && !rebuild && !replaced.count(d.config_id)) {
                    next.push_back(std::move(*old));
                    m_entries.erase(old);
                    ++kept;
                }
                else next.push_back(std::move(entry));
            }
            // От прежних остались лишние и изменённые слоты
            for (auto& e : m_entries) {
                m_stopping.push_back(e.desc);
                gone.push_back(std::move(e));
            }
            m_entries = std::move(next);
            m_logger.info("reconcile(): " + std::to_string(kept) + " kept, " + std::to_string(gone.size()) + " to stop, "
                + std::to_string(m_entries.size() - kept) + " to start");
        }
        // Прежний слот гасится до нового: у них общий вывод и ядра NPU
        stop_entries(std::move(gone));

        // Пришло новое состояние — недоподнятые слоты доберёт следующий проход
        for (size_t i = 0; m_supervisor_running.load() && !m_reload.load(); ++i) {
            {
                std::lock_guard<std::mutex> lk(m_loader_mutex);
                if (i >= m_entries.size()) break;
                if (m_entries[i].slot || m_entries[i].code != 0) continue;
            }
            start_entry(i);
        }
    }

    void UNeuralLoader::start_entry(size_t index) {
        std::unique_ptr<USlot> slot;
        std::string key;
        {
            std::lock_guard<std::mutex> lk(m_loader_mutex);
            auto& e = m_entries[index];
            key = e.key;
            try {
                slot = make_slot(e.desc);
            }
            catch (const FNeuralError& err) {
                m_logger.error("slot " + key + ": [" + std::to_string(err.code) + "] " + err.what());
                e.code = err.code;
                e.error = err.what();
                return;
            }
            catch (const std::exception& err) {
                m_logger.error("slot " + key + ": " + err.what());
                e.code = signaling::CODE_NEURAL_INIT;
                e.error = err.what();
                return;
            }
        }
        // Модель грузится в NPU секунды: статус тем временем отвечает «starting»
        try {
            slot->start();
            if (const auto* info = slot->model_info()) sync_model(slot->config_id(), *info);
        }
        catch (const std::exception& err) {
            m_logger.error("slot " + key + ": start: " + err.what());
            slot.reset();
            std::lock_guard<std::mutex> lk(m_loader_mutex);
            m_entries[index].code = signaling::CODE_NEURAL_INIT;
            m_entries[index].error = err.what();
            return;
        }
        std::lock_guard<std::mutex> lk(m_loader_mutex);
        m_entries[index].slot = std::move(slot);
    }

    void UNeuralLoader::stop_entries(std::vector<FSlotEntry> entries) {
        if (entries.empty()) return;
        for (auto& e : entries) {
            if (!e.slot) continue;
            m_logger.info("slot " + e.key + ": stopping");
            e.slot->stop();
        }
        entries.clear();
        std::lock_guard<std::mutex> lk(m_loader_mutex);
        m_stopping.clear();
    }

    void UNeuralLoader::stop_all() {
        std::vector<FSlotEntry> entries;
        {
            std::lock_guard<std::mutex> lk(m_loader_mutex);
            entries.swap(m_entries);
            for (const auto& e : entries) m_stopping.push_back(e.desc);
        }
        stop_entries(std::move(entries));
    }

    void UNeuralLoader::watch(int tick) {
        // Слот с ошибкой старта поднимать бессмысленно, его правит оператор. Исключение — камера (6006):
        // она появляется в хранилище позже слота или после своего перезапуска
        std::vector<size_t> died;
        {
            std::lock_guard<std::mutex> lk(m_loader_mutex);
            for (size_t i = 0; i < m_entries.size(); ++i) {
                const auto& slot = m_entries[i].slot;
                if (!slot || slot->is_running()) continue;
                if (slot->error_code() == 0) died.push_back(i);
                else if (slot->error_code() == signaling::CODE_NEURAL_CAMERA && tick % 5 == 0) slot->start();
            }
        }
        for (const size_t i : died) {
            if (!m_supervisor_running.load() || m_reload.load()) return;
            std::unique_ptr<USlot> slot;
            {
                std::lock_guard<std::mutex> lk(m_loader_mutex);
                m_logger.warn("slot " + m_entries[i].key + " died, restarting");
                slot = std::move(m_entries[i].slot);
            }
            slot->stop();
            slot.reset();
            start_entry(i);
        }
    }

    std::unique_ptr<USlot> UNeuralLoader::make_slot(FNeuralCoreConfig desc) {
        auto video = get_stream(desc.stream_id);
        if (!video) throw FNeuralError(signaling::CODE_NEURAL_NO_STREAM, "no stream: " + desc.stream_id);
        if (desc.config_id.empty())
            throw FNeuralError(signaling::CODE_NEURAL_NO_CONFIG, "slot has no configuration: " + desc.stream_id);
        auto cfg = m_json_configurator.load_config(desc.config_id);
        if (!cfg) throw FNeuralError(signaling::CODE_NEURAL_NO_CONFIG, "no configuration: " + desc.config_id);

        // Мастер получает все события трекера; маска снимка проверяется в слоте
        if (cfg->tracker_config) {
            cfg->tracker_config->event_mask = EVENT_ALL;
        }

        if (stream_cameras(*video).empty()) {
            throw FNeuralError(signaling::CODE_NEURAL_CAMERA, "no cameras in stream: " + desc.stream_id);
        }

        // Стриминг: подставляем адрес сигналинг-сервера и генерируем
        // id вывода, если они не заданы явно в дескрипторе.
        if (desc.streaming) {
            auto& st = *desc.streaming;
            if (st.ip.empty())   st.ip = m_ip;
            if (st.port.empty()) st.port = m_port;
            if (st.id.empty())   st.id = make_output_id(desc.config_id, desc.stream_id);
        }

        gateway::FGatewayTimeProvider time_provider = [this]() { return current_synced_time(); };

        m_logger.info("slot " + desc.config_id + ": master=" + (m_master ? "on" : "off"));

        return std::make_unique<USlot>(
            cfg.value(),
            desc,
            *video,
            m_context,
            m_storage,
            &m_track_ids,
            m_sender_provider,
            m_ice_servers,
            std::move(time_provider),
            m_master.get(),
            m_level
        );
    }

    // Фкнкции управления
    bool UNeuralLoader::async_run() {
        if (!m_start_allowed) return false;
        if (m_supervisor_running.exchange(true)) return false;
        // Первый проход супервизора поднимает слоты по состоянию
        m_reload.store(true);
        // Клиент шлюза общий на процесс — его жизненным циклом владеет main
        m_supervisor = std::thread(&UNeuralLoader::supervisor_loop, this);
        return true;
    }

    void UNeuralLoader::stop_async_run() {
        if (!m_supervisor_running.exchange(false)) return;
        m_supervisor_cv.notify_all();
        if (m_supervisor.joinable()) m_supervisor.join();
        stop_all();
    }

    bool UNeuralLoader::is_running() const { return m_supervisor_running.load(); }

    void UNeuralLoader::set_sender_provider(FCameraSenderProvider provider) {
        std::lock_guard<std::mutex> lk(m_loader_mutex);
        m_sender_provider = std::move(provider);
    }

    bool UNeuralLoader::reapply() {
        reload_from_state();
        if (!m_supervisor_running.load()) return async_run();
        m_reload.store(true);
        m_supervisor_cv.notify_all();
        return true;
    }

    bool UNeuralLoader::restart() {
        m_rebuild.store(true);
        return reapply();
    }

    std::optional<std::string> UNeuralLoader::find_camera_config(const std::string& camera_id) const {
        const auto streams = [this] {
            std::lock_guard<std::mutex> lk(m_streams_mutex);
            return read_streams();
        }();
        std::lock_guard<std::mutex> lk(m_loader_mutex);
        for (const auto& desc : m_active_descs) {
            auto it = streams.find(desc.stream_id);
            if (it == streams.end()) continue;
            for (const auto& cam : stream_cameras(it->second))
                if (cam == camera_id) return desc.config_id;
        }
        return std::nullopt;
    }

    std::vector<FNeuralCoreConfig> UNeuralLoader::get_active_descriptors() const {
        std::lock_guard<std::mutex> lk(m_loader_mutex);
        return m_active_descs;
    }

    std::vector<UNeuralLoader::FSlotStatus> UNeuralLoader::get_slots() const {
        std::lock_guard<std::mutex> lk(m_loader_mutex);
        // Строка из дескриптора: слот ещё не поднят, не создался или гасится
        const auto from_desc = [](const FNeuralCoreConfig& d, const char* state) {
            FSlotStatus status;
            status.stream_id = d.stream_id;
            status.config_id = d.config_id;
            status.depth = d.depth;
            status.fps_limit = d.fps;
            status.state = state;
            return status;
        };
        std::vector<FSlotStatus> result;
        // Гасимые — первыми: при повторе пары читатель без state берёт последнюю строку, живую
        for (const auto& d : m_stopping) result.push_back(from_desc(d, "stopping"));
        // Супервизор не работает: слоты в состоянии есть, но не поднимаются
        if (!m_supervisor_running.load() && m_entries.empty() && m_stopping.empty()) {
            for (const auto& d : m_active_descs) result.push_back(from_desc(d, "stopped"));
            return result;
        }
        for (const auto& e : m_entries) {
            const auto& s = e.slot;
            if (!s) {
                auto status = from_desc(e.desc, e.code != 0 ? "error" : "starting");
                status.code = e.code;
                status.error = e.error;
                result.push_back(std::move(status));
                continue;
            }
            FSlotStatus status;
            status.stream_id = s->video_id();
            status.config_id = s->config_id();
            status.video = s->video();
            status.tiles = s->tiles();
            status.canvas_width = s->canvas_width();
            status.canvas_height = s->canvas_height();
            status.output_id = s->stream_id();
            status.output_name = s->stream_name();
            status.stream_width = s->stream_width();
            status.stream_height = s->stream_height();
            status.running = s->is_running();
            status.depth = s->depth();
            status.depth_actual = s->depth_actual();
            status.fps_limit = s->fps_limit();
            status.layout = s->model_layout();
            if (const auto* info = s->model_info()) status.model = *info;
            status.code = s->error_code();
            status.error = s->error();
            status.infer_ms = s->infer_ms();
            status.wait_ms = s->wait_ms();
            status.lag_ms = s->lag_ms();
            status.fps = s->fps();
            status.detections = s->detections();
            status.tracks = s->tracks();
            status.dropped = s->dropped();
            // Не работает без ошибки — умер на ходу, супервизор поднимет его заново
            status.state = status.running ? "running" : status.code != 0 ? "error" : "starting";
            result.push_back(std::move(status));
        }
        return result;
    }

    // Супервизор: сверяет слоты с состоянием по его изменению, в остальное время следит за работающими.
    // Без слотов просто ждёт нового состояния
    void UNeuralLoader::supervisor_loop() {
        using namespace std::chrono;
        m_logger.info("supervisor: started");
        int tick = 0;
        while (m_supervisor_running.load()) {
            try {
                if (m_reload.exchange(false)) {
                    reconcile();
                    continue;
                }
                {
                    std::unique_lock<std::mutex> lk(m_supervisor_cv_mutex);
                    m_supervisor_cv.wait_for(lk, seconds(1),
                        [this] { return !m_supervisor_running.load() || m_reload.load(); });
                }
                if (m_supervisor_running.load() && !m_reload.load()) watch(++tick);
            }
            catch (const std::exception& e) {
                m_logger.error("supervisor: " + std::string(e.what()));
            }
        }
        m_logger.info("supervisor: exiting");
    }

    std::string UNeuralLoader::apply_config(const boost::json::value& part) {
        if (!part.is_object()) return "neural must be an object";
        const auto& p = part.as_object();
        const auto* configs_v = p.if_contains("configurations");
        const auto* streams_v = p.if_contains("streams");
        const auto* slots_v = p.if_contains("slots");
        if (!configs_v || !configs_v->is_object() || !streams_v || !streams_v->is_object() || !slots_v || !slots_v->is_array())
            return "neural needs configurations, streams and slots";

        const auto current_v = read_json_file(m_config_path);
        const boost::json::object current = current_v.is_object() ? current_v.as_object() : boost::json::object{};
        boost::json::object configs;
        // Файл модели заменён при том же имени: слоты конфигурации перезапускаются
        std::set<std::string> replaced_configs;
        for (const auto& [key, v] : configs_v->as_object()) {
            const std::string id(key);
            if (!v.is_object()) return "configuration <" + id + "> must be an object";
            auto entry = v.as_object();
            const auto* file = entry.if_contains("model_file");
            if (!file || !file->is_string()) return "configuration <" + id + "> has no model_file";
            const std::string name(file->as_string());
            if (name.empty() || name.find('/') != std::string::npos || name == "." || name == "..")
                return "configuration <" + id + ">: bad model file name <" + name + ">";
            std::string sha;
            if (const auto* assets = entry.if_contains("_assets"); assets && assets->is_object())
                if (const auto* s = assets->as_object().if_contains(name); s && s->is_string()) sha = s->as_string().c_str();
            if (sha.empty()) return "configuration <" + id + "> has no file for <" + name + ">";

            bool replaced = false;
            if (auto error = place_asset(paths().neural.models / name, sha, replaced); !error.empty()) return error;
            if (replaced) replaced_configs.insert(id);
            entry.erase("model_file");
            entry.erase("_assets");
            const auto model_path = (paths().neural.models / name).string();
            entry["model_path"] = model_path;
            // Описание модели остаётся, пока файл модели тот же
            if (const auto* old = current.if_contains(id); old && old->is_object() && !replaced) {
                const auto& oo = old->as_object();
                const auto* op = oo.if_contains("model_path");
                if (op && op->is_string() && op->as_string() == model_path)
                    if (const auto* m = oo.if_contains("model")) entry["model"] = *m;
            }
            // Новая или заменённая модель читается сразу, без ожидания слота
            if (!entry.contains("model"))
                if (const auto info = probe_model(model_path)) entry["model"] = model_json(*info);
            configs[id] = std::move(entry);
        }

        boost::json::object streams_now, streams_new;
        for (const auto& [key, v] : streams_v->as_object()) {
            const std::string id(key);
            const auto stream = parse_stream(v, id);
            std::string err;
            if (!is_valid_stream(stream, &err)) return "stream <" + id + ">: " + err;
            streams_new[id] = serialize_stream(stream);
        }
        {
            std::lock_guard<std::mutex> lk(m_streams_mutex);
            for (const auto& [id, s] : read_streams()) streams_now[id] = serialize_stream(s);
        }

        const auto slots_now = read_json_file(m_state_path);
        const bool configs_changed = configs != current;
        const bool streams_changed = streams_new != streams_now;
        const bool slots_changed = !slots_now.is_array() || slots_now.as_array() != slots_v->as_array();

        if (configs_changed) {
            std::lock_guard<std::mutex> lk(m_configs_mutex);
            if (auto error = write_durable(m_config_path, boost::json::serialize(configs)); !error.empty()) return error;
        }
        if (streams_changed) {
            std::lock_guard<std::mutex> lk(m_streams_mutex);
            if (auto error = write_durable(m_streams_path, pretty(streams_new)); !error.empty()) return error;
        }
        if (slots_changed) {
            if (auto error = write_durable(m_state_path, pretty(*slots_v)); !error.empty()) return error;
        }

        m_logger.info("apply_config(): configurations " + std::string(configs_changed ? "changed" : "unchanged")
            + ", streams " + (streams_changed ? "changed" : "unchanged")
            + ", slots " + (slots_changed ? "changed" : "unchanged"));
        if (!configs_changed && !streams_changed && !slots_changed && replaced_configs.empty()) return {};
        {
            std::lock_guard<std::mutex> lk(m_loader_mutex);
            m_replaced_configs.insert(replaced_configs.begin(), replaced_configs.end());
        }
        // Супервизор сверит слоты с новым состоянием и тронет только изменённые
        reapply();
        return {};
    }

} // namespace neural
} // namespace varan
