#include "video_pipeline.h"
#include "signaling_definers.h"
#include "nvr/stream-error.h"
#include "utility/v4l2-devices.h"
#include <thread>

#include <gst/rtsp/gstrtsptransport.h>

UCameraPipeline::UCameraPipeline(
    const FPipelineConfig& parameters,
    std::unique_ptr<ULogger> logger,
    std::function<void(std::string)> send_callback
)
    : m_logger(std::move(logger))
    , m_parameters(std::move(parameters))
    , m_send_callback(std::move(send_callback))
{
    
}

UCameraPipeline::~UCameraPipeline() {
    teardown();
    // Закрытия, не дорванные к разрушению, не тронут мёртвый конвейер
    drain_session_closures();
    // Очищаем callback
    m_send_callback = nullptr;
}

EPipelineStatus UCameraPipeline::get_status() {
    return m_status;
}

FStreamFault UCameraPipeline::get_fault() const {
    std::lock_guard<std::mutex> lock(m_fault_mutex);
    return m_fault;
}

void UCameraPipeline::record_fault(int code) {
    const auto now_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    std::lock_guard<std::mutex> lock(m_fault_mutex);
    if (m_fault.code == code) {
        m_fault.attempts++;
    }
    else {
        m_fault = FStreamFault{ code, now_ms, 1 };
    }
    m_fault_events++;
}

void UCameraPipeline::clear_fault() {
    std::lock_guard<std::mutex> lock(m_fault_mutex);
    m_fault = FStreamFault{};
}

bool UCameraPipeline::initialize() {
    if (m_has_initialized) {
        if (m_logger) m_logger->info("inititalize(): Pipeline already initialized!");
        return true;
    }
    if (m_logger) m_logger->info("Initializing " + m_parameters.name + " pipeline..");

    const int probe_timeout = 5;   // timeout на каждый probe
    const int max_attempts = 10;   // сколько попыток сделать
    const int reconnect_delay = 2; // задержка между попытками

    for (int attempt = 1; attempt <= max_attempts; ++attempt) {
        if (m_stop_requested.load()) {
            if (m_logger) m_logger->info("initialize(): stop requested, aborting");
            return false;
        }

        if (m_logger) m_logger->info("Probe attempt " + std::to_string(attempt) + "/" + std::to_string(max_attempts));

        if (probe_video_stream(probe_timeout)) {
            // Камера ответила кадрами: прежняя причина отказа больше не верна
            clear_fault();
            m_status.store(EPipelineStatus::INITIALIZED);
            return true;
        }

        if (m_stop_requested.load()) {
            if (m_logger) m_logger->info("initialize(): stop requested after probe, aborting");
            return false;
        }

        if (m_logger) m_logger->warn("Camera stream not found, retrying in " + std::to_string(reconnect_delay) + "s...");
        {
            std::unique_lock<std::mutex> lock(m_restart_cv_mutex);
            m_restart_cv.wait_for(lock, std::chrono::seconds(reconnect_delay),
                [this] { return m_stop_requested.load(); }
            );
        }
    }

    if (m_logger) m_logger->error("Failed to detect camera stream after " + std::to_string(max_attempts) + " attempts!");
    return false;
}

bool UCameraPipeline::start() {
    std::lock_guard<std::mutex> lock(m_pipeline_mutex);

    if (!m_pipeline) {
        m_logger->error("Cannot start pipeline: pipeline is null.");
        return false;
    }

    GstStateChangeReturn ret = gst_element_set_state(m_pipeline, GST_STATE_PLAYING);
    if (ret == GST_STATE_CHANGE_FAILURE) {
        m_logger->error("Failed to set pipeline state to PLAYING.");
        return false;
    }

    m_status.store(EPipelineStatus::PLAYING);
    m_is_playing = true;
    m_logger->info("Pipeline started successfully.");
    return true;
}

void UCameraPipeline::request_stop() {
    m_stop_requested.store(true);
    m_restart_cv.notify_all();
}

bool UCameraPipeline::stop() {
    std::lock_guard<std::mutex> lock(m_pipeline_mutex);

    if (!m_pipeline) {
        m_logger->warn("Pipeline is null, nothing to stop.");
        return true;
    }

    GstStateChangeReturn ret = gst_element_set_state(m_pipeline, GST_STATE_PAUSED);
    if (ret == GST_STATE_CHANGE_FAILURE) {
        m_logger->error("Failed to set pipeline state to PAUSED.");
        return false;
    }

    m_is_playing = false;
    m_logger->info("Pipeline paused successfully.");
    clear_fault();
    m_status.store(EPipelineStatus::STOPPED);
    return true;
}

bool UCameraPipeline::teardown(bool is_blocking)
{
    // Блокируем мьютексом
    std::unique_lock<std::mutex> lock(m_teardown_mutex);
    if (m_status.load() == EPipelineStatus::NONE) {
        if (m_logger) m_logger->warn("teardown(): pipeline already destroyed!");
        return true;
    }

    // Без вариантов уничтожаем bus, чтобы он не вызвал несуществующие методы
    invalidate_bus_watch();

    // Если уничтожающий - вызываем стоп сигнал
    if (is_blocking) {
        (m_stop_requested.exchange(true));
        m_restart_cv.notify_all();

        if (m_restart_thread.joinable()) {
            m_restart_thread.join();
        }
        m_is_restarting.store(false);
    }

    teardown_prefix();

    if (!m_pipeline) {
        if (m_logger) m_logger->warn("teardown(): pipeline already destroyed or null.");
        return true;
    }

    m_is_playing = false;

    // Удаление всех сессий, отправление клиентам сообщения о закрытии; сессии забираются под мьютексом, закрываются без него
    std::map<std::string, std::unique_ptr<UWebRTCSession>> sessions;
    {
        std::lock_guard<std::mutex> sessions_lock(m_sessions_mutex);
        sessions.swap(m_webrtc_sessions);
    }
    for (const auto& [id, session] : sessions) {
        broadcast_session_closed(session->get_client_id(), varan::signaling::CODE_SESSION_RESTARTED,
            "session closed by stream teardown");
        session->teardown();
    }
    sessions.clear();
    m_tees.clear();

    // Сессии, закрытые клиентом, дорываются в главном контексте до перевода конвейера в NULL
    if (!g_main_context_is_owner(g_main_context_default())) {
        drain_session_closures();
    }

    // Останавливаем сетевые потоки
    //gst_element_send_event(m_pipeline, gst_event_new_flush_start());
    //gst_element_send_event(m_pipeline, gst_event_new_flush_stop(TRUE));

    // Переводим pipeline в NULL
    if (!m_pipeline || !GST_IS_ELEMENT(m_pipeline)) {
        if (m_logger) m_logger->error("teardown(): m_pipeline is NOT a valid GstElement! ptr="
            + std::to_string(reinterpret_cast<uintptr_t>(m_pipeline)));
        m_pipeline = nullptr;
        //return false;
    }
    else {
        GstStateChangeReturn ret = gst_element_set_state(m_pipeline, GST_STATE_NULL);
        if (ret == GST_STATE_CHANGE_FAILURE) {
            m_logger->error("teardown(): failed to initiate state change to NULL.");
        }
        else {
            m_logger->info("teardown(): pipeline reached NULL state successfully.");
        }
        gst_object_unref(m_pipeline);
        m_pipeline = nullptr;
    }

    // Очистка локальных структур
    m_probe.got_codec = false;
    m_probe.got_video_info = false;
    m_has_initialized = false;
    m_eos_sent = false;
    if (is_blocking) {
        m_stop_requested.store(false);
    }

    if (m_logger) m_logger->info("teardown(): pipeline destroyed successfully");
    m_status.store(EPipelineStatus::NONE);
    return true;
}

bool UCameraPipeline::teardown_prefix() {
    return true;
}

std::string UCameraPipeline::prepare_stop() {
    request_stop();
    stop_restart_thread();
    if (m_restart_thread.joinable()) m_restart_thread.join();
    return {};
}

std::string UCameraPipeline::finish_eos() {
    UCameraPipeline::prepare_stop();
    GstElement* pipeline = nullptr;
    // Повторный вызов после таймаута: EOS уже в конвейере и второй раз конвейер его отклонит, поэтому ждём первый
    bool resend = true;
    {
        std::lock_guard lock(m_teardown_mutex);
        if (!m_pipeline || !m_has_initialized || !m_is_playing) return {};
        if (m_finishing && m_eos_received) return {};
        resend = !(m_finishing && m_eos_sent);
        m_finishing = true;
        if (resend) m_eos_received = false;
        pipeline = GST_ELEMENT(gst_object_ref(m_pipeline));
    }
    if (resend) {
        // false возвращается и когда EOS всё же дошёл до записи (замечено на камере с зрителем WebRTC): судим по итогу ожидания
        if (!gst_element_send_event(pipeline, gst_event_new_eos()) && m_logger)
            m_logger->warn("finish_eos(): send_event(EOS) returned false, waiting for the recording anyway");
        m_eos_sent = true;
        m_eos_sent_ms = steady_now_ms();
    }
    gst_object_unref(pipeline);

    // EOS всего конвейера ждёт и ветки просмотра: пока у камеры живой зритель WebRTC, он приходит десятки секунд или совсем,
    // хотя файл записи давно закрыт. Запись закончена, когда закрыты её фрагменты
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(20);
    for (;;) {
        {
            std::unique_lock lock(m_eos_mutex);
            if (m_eos_cv.wait_for(lock, std::chrono::milliseconds(50), [this] { return m_eos_received.load(); })) {
                if (m_logger) m_logger->info("finish_eos(): EOS came back after " + std::to_string(steady_now_ms() - m_eos_sent_ms.load()) + " ms");
                return {};
            }
        }
        if (recording_finalized()) {
            if (m_logger) m_logger->info("finish_eos(): recording closed " + std::to_string(steady_now_ms() - m_eos_sent_ms.load()) + " ms after EOS, pipeline EOS still pending");
            return {};
        }
        if (std::chrono::steady_clock::now() >= deadline) break;
    }
    if (m_logger) m_logger->warn("finish_eos(): recording not closed " + std::to_string(steady_now_ms() - m_eos_sent_ms.load()) + " ms after EOS");
    log_eos_stall();
    return "recording finalization timed out";
}

int64_t UCameraPipeline::steady_now_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

// EOS записи не вернулся: перечисляем элементы, чей приёмный пад так и не получил EOS, и уровни их очередей.
// По списку видно, на какой ветке завершение застряло
void UCameraPipeline::log_eos_stall() {
    std::lock_guard lock(m_teardown_mutex);
    if (!m_pipeline || !m_logger) return;

    std::string report;
    GstIterator* elements = gst_bin_iterate_recurse(GST_BIN(m_pipeline));
    GValue item = G_VALUE_INIT;
    while (gst_iterator_next(elements, &item) == GST_ITERATOR_OK) {
        GstElement* element = GST_ELEMENT(g_value_get_object(&item));
        if (!GST_IS_BIN(element)) {
            std::string pending;
            GstIterator* sinks = gst_element_iterate_sink_pads(element);
            GValue pad_item = G_VALUE_INIT;
            while (gst_iterator_next(sinks, &pad_item) == GST_ITERATOR_OK) {
                GstPad* pad = GST_PAD(g_value_get_object(&pad_item));
                // EOS, дошедший до пада, остаётся на нём липким событием
                if (GstEvent* eos = gst_pad_get_sticky_event(pad, GST_EVENT_EOS, 0)) gst_event_unref(eos);
                else pending += std::string(" ") + GST_PAD_NAME(pad);
                g_value_reset(&pad_item);
            }
            g_value_unset(&pad_item);
            gst_iterator_free(sinks);

            if (!pending.empty()) {
                report += std::string("\n\t") + GST_ELEMENT_NAME(element) + " (" + G_OBJECT_TYPE_NAME(element) + ") without EOS on:" + pending;
                if (g_object_class_find_property(G_OBJECT_GET_CLASS(element), "current-level-buffers")) {
                    guint buffers = 0;
                    g_object_get(element, "current-level-buffers", &buffers, nullptr);
                    report += ", queued buffers=" + std::to_string(buffers);
                }
            }
        }
        g_value_reset(&item);
    }
    g_value_unset(&item);
    gst_iterator_free(elements);

    m_logger->warn("finish_eos(): elements that did not get EOS:" + (report.empty() ? std::string(" none") : report));
}

void UCameraPipeline::restart_loop() {
    if (m_logger) m_logger->info("restart_loop(): Started for " + m_parameters.name);

    while (m_is_restarting && !m_stop_requested.load()) {
        if (m_logger) m_logger->info("restart_loop(): Attempt restart #" + std::to_string(m_restart_attempts + 1));

        bool success = true;

        if (!teardown(false) && !m_stop_requested.load()) {
            if (m_logger) m_logger->error("restart_loop(): teardown() pipeline failed");
            success = false;
        }

        if (success && !initialize() && !m_stop_requested.load()) {
            if (m_logger) m_logger->error("restart_loop(): initialize() pipeline failed");
            success = false;
        }

        if (success && !start() && !m_stop_requested.load()) {
            if (m_logger) m_logger->error("restart_loop(): start() pipeline failed");
            success = false;
        }

        if (m_stop_requested.load()) {
            if (m_logger) m_logger->warn("restart_loop(): stop requested at pipeline, restart aborted");
            break;
        }

        if (success)
        {
            if (m_logger) m_logger->info("restart_loop(): Pipeline restarted successfully");

            // сброс backoff
            m_restart_attempts = 0;
            m_backoff_ms = 1000;
            m_is_restarting = false;

            return;
        }

        m_restart_attempts++;
        if (m_logger) m_logger->warn("restart_loop(): Retry in " + std::to_string(m_backoff_ms) + " ms");

        {
            std::unique_lock<std::mutex> lock(m_restart_cv_mutex);
            m_restart_cv.wait_for(lock, 
                std::chrono::milliseconds(m_backoff_ms),
                [this] {
                    if (m_logger) m_logger->warn("restart_loop(): exit from loop, stop requested!");
                    return m_stop_requested.load(); 
                }
            );
        }

        m_backoff_ms = std::min(m_backoff_ms * 2, m_max_backoff_ms);
    }

    m_logger->info("restart_loop(): Restart loop stopped");
    m_is_restarting = false;
}

void UCameraPipeline::shedule_restart() {
    if (m_stop_requested.load()) {
        m_logger->warn("shedule_restart(): skip, pipeline is destroying");
        return;
    }

    if (m_is_restarting.exchange(true)) {
        m_logger->warn("shedule_restart(): Restart already in progress");
        return;
    }

    if (m_restart_thread.joinable()) {
        m_restart_thread.join();
    }

    m_restart_thread = std::thread([this] {
        this->restart_loop();
    });
}

void UCameraPipeline::stop_restart_thread() {
    m_is_restarting = false;
}

bool UCameraPipeline::probe_video_stream(int timeout_sec) {
    if (m_stop_requested.load()) return false;
    if (m_parameters.v4l2) return probe_local_camera();

    if (m_logger) m_logger->debug("Initializing probe pipeline...");
    if (m_logger) m_logger->debug("Trying to connect to camera with rtsp: " + m_parameters.rtsp_url);
    m_status.store(EPipelineStatus::PROBING);
    const uint64_t fault_events_before = m_fault_events.load();

    auto pipeline = gst_pipeline_new("probe-pipeline");
    auto src = gst_element_factory_make("rtspsrc", nullptr);
    auto decoder = gst_element_factory_make("mppvideodec", nullptr);
    auto sink = gst_element_factory_make("fakesink", nullptr);

    if (!pipeline || !src || !decoder || !sink) {
        if (m_logger) {
            // Без имени фабрики причина неотличима: нет плагина, ABI, чёрный список реестра
            std::string missing;
            if (!pipeline) missing += " probe-pipeline";
            if (!src)      missing += " rtspsrc";
            if (!decoder)  missing += " mppvideodec";
            if (!sink)     missing += " fakesink";
            m_logger->error("Failed to create probe pipeline elements, missing:" + missing);
        }
        // Созданные элементы в bin не попали — владение осталось здесь
        if (sink)     gst_object_unref(sink);
        if (decoder)  gst_object_unref(decoder);
        if (src)      gst_object_unref(src);
        if (pipeline) gst_object_unref(pipeline);
        return false;
    }

    g_object_set(src,
        "location", m_parameters.rtsp_url.c_str(),
        "protocols", GST_RTSP_LOWER_TRANS_TCP,
        "latency", 0,
        nullptr);

    gst_bin_add_many(GST_BIN(pipeline), src, decoder, sink, nullptr);

    FProbeContext ctx{
        pipeline,
        decoder,
        sink,
        &m_probe,
        m_logger.get()
    };

    g_signal_connect(src, "pad-added", G_CALLBACK(on_rtsp_pad_added), &ctx);

    GstPad* dec_src = gst_element_get_static_pad(decoder, "src");

    gst_pad_add_probe(dec_src, GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM, on_decoder_caps, &ctx, nullptr);
    gst_object_unref(dec_src);

    // Запуск пайплайна
    m_logger->debug("Setting probe pipeline to PLAYING state...");
    gst_element_set_state(pipeline, GST_STATE_PLAYING);

    // Локальный: в поле объекта лежит наблюдатель основного конвейера
    auto probe_watch = setup_bus_watch(pipeline, true);

    // Шину читает только наблюдатель, здесь ждём готовности по таймеру
    gint64 deadline = g_get_monotonic_time() + timeout_sec * G_TIME_SPAN_SECOND;
    while (!m_probe.ready() && !m_stop_requested.load() && g_get_monotonic_time() < deadline) {
        std::unique_lock<std::mutex> lock(m_restart_cv_mutex);
        m_restart_cv.wait_for(lock, std::chrono::milliseconds(200),
            [this] { return m_stop_requested.load(); }
        );
    }

    // Снимаем до разбора трубы, чтобы наблюдатель не пережил свою шину
    probe_watch.reset();

    gst_element_set_state(pipeline, GST_STATE_NULL);
    gst_element_get_state(pipeline, nullptr, nullptr, 3 * GST_SECOND);
    gst_object_unref(pipeline);

    if (m_stop_requested.load()) {
        if (m_logger) m_logger->info("probe_video_stream(): interrupted by stop request");
        return false;
    }

    if (!m_probe.ready()) {
        if (m_logger) m_logger->warn("Probe failed: stream not ready.");
        // Шина промолчала: камера не отказала, а не ответила вовремя
        if (m_fault_events.load() == fault_events_before) {
            record_fault(varan::signaling::CODE_RTSP_TIMEOUT);
        }
        return false;
    }

    std::ostringstream oss;
    oss << "Probe succeeded:\n\tcodec=" << m_probe.codec_name << "\n\twidth=" << m_probe.width << "\n\theight=" << m_probe.height;
    if (m_logger) m_logger->info(oss.str());
    return true;
}

bool UCameraPipeline::probe_local_camera() {
    const auto& source = *m_parameters.v4l2;
    m_status.store(EPipelineStatus::PROBING);

    const auto camera = varan::nvr::find_v4l2_camera(source.device);
    if (!camera) {
        if (m_logger) m_logger->warn("probe_local_camera(): camera " + source.device + " is not found on this board");
        record_fault(varan::signaling::CODE_V4L2_NOT_FOUND);
        return false;
    }

    if (const auto error = varan::nvr::check_v4l2_mode(*camera, source); !error.empty()) {
        if (m_logger) m_logger->warn("probe_local_camera(): " + source.device + ": " + error);
        record_fault(varan::signaling::CODE_V4L2_FORMAT);
        return false;
    }

    m_v4l2_node = camera->node;
    m_sensor_rotated = false;
    if (camera->csi) {
        std::string message;
        const bool applied = varan::nvr::apply_sensor_rotation(source.rotation == 180, message);
        m_sensor_rotated = source.rotation == 180 && applied;
        if (m_logger) m_logger->info("probe_local_camera(): sensor rotation: " + message);
    }

    // YUYV и UYVY поворачивает только сенсор: кодер их не поворачивает
    if (source.rotation != 0 && !m_sensor_rotated && (source.format == "YUYV" || source.format == "UYVY")) {
        if (m_logger) m_logger->warn("probe_local_camera(): " + source.device + ": sensor did not rotate, "
            + source.format + " can't be rotated by the encoder");
        record_fault(varan::signaling::CODE_V4L2_FORMAT);
        return false;
    }

    // 90 и 270 меняют стороны кадра местами
    const bool sideways = source.rotation % 180 != 0;
    m_probe.codec_name = "H264";
    m_probe.width = sideways ? source.height : source.width;
    m_probe.height = sideways ? source.width : source.height;
    m_probe.got_codec = true;
    m_probe.got_video_info = true;

    if (m_logger) m_logger->info("probe_local_camera(): " + source.device + " is " + m_v4l2_node + ", " + source.format + " "
        + std::to_string(source.width) + "x" + std::to_string(source.height) + " at " + std::to_string(source.fps) + " fps");
    return true;
}

UCameraPipeline::FBusWatch UCameraPipeline::setup_bus_watch(GstElement* pipeline, bool use_probe_handler) {
    if (!pipeline) return {};

    auto ctx = std::make_shared<FBusWatchContext>();
    ctx->pipeline = this;
    ctx->use_probe_handler = use_probe_handler;

    // Делаем копию и передаем ее в шину. Пока жив хотя бы один источник - оно работает
    auto* ctx_holder = new std::shared_ptr<FBusWatchContext>(ctx);

    GstBus* bus = gst_element_get_bus(pipeline);
    const guint watch_id = gst_bus_add_watch_full(
        bus,
        G_PRIORITY_DEFAULT,
        +[](GstBus*, GstMessage* msg, gpointer data) -> gboolean {
            auto ctx = *static_cast<std::shared_ptr<FBusWatchContext>*>(data);
            if (!ctx) return TRUE;

            std::lock_guard<std::mutex> lock(ctx->mutex);
            auto self = ctx->pipeline;
            if (!self) return TRUE;

            auto probe_handler = ctx->use_probe_handler;

            switch (GST_MESSAGE_TYPE(msg)) {
            case GST_MESSAGE_ERROR: {
                if (self->on_branch_error(msg)) break;

                GError* err = nullptr;
                gchar* debug = nullptr;
                gst_message_parse_error(msg, &err, &debug);

                std::string err_msg = err ? err->message : "unknown";
                std::string dbg_msg = debug ? debug : "none";
                self->m_logger->error("GST ERROR: " + err_msg + " | debug: " + dbg_msg);

                // Определяем код ошибки
                const int code = !err ? varan::signaling::CODE_GST_ERROR
                                     : self->m_parameters.v4l2 ? varan::nvr::classify_v4l2_error(err_msg, dbg_msg)
                                     : varan::nvr::classify_stream_error(err_msg, dbg_msg);

                if (err) g_error_free(err);
                if (debug) g_free(debug);

                self->on_bus_error(code, err_msg, probe_handler);
                break;
            }
            case GST_MESSAGE_EOS: {
                if (self->m_finishing.load()) {
                    std::lock_guard lock(self->m_eos_mutex);
                    self->m_eos_received = true;
                    self->m_eos_cv.notify_all();
                    break;
                }
                self->m_logger->warn("GST EOS received");
                self->on_bus_error(varan::signaling::CODE_EOS, "End of stream", probe_handler);
                break;
            }
            case GST_MESSAGE_ELEMENT: {
                const GstStructure* s = gst_message_get_structure(msg);
                if (s && gst_structure_has_name(s, "GstRTSPSrcTimeout")) {
                    self->m_logger->warn("RTSP timeout detected");
                    self->on_bus_error(varan::signaling::CODE_RTSP_TIMEOUT, "RTSP connection timed out", probe_handler);
                }
                break;
            }
            default:
                break;
            }

            // Вызываем виртуальный хук для специфики подкласса
            self->on_bus_message(msg);

            return TRUE;
        },
        ctx_holder,
        [](gpointer data) {
            delete static_cast<std::shared_ptr<FBusWatchContext>*>(data);
        }
    );
    gst_object_unref(bus);

    return FBusWatch(watch_id, std::move(ctx));
}

void UCameraPipeline::invalidate_bus_watch() {
    m_bus_watch.reset();
}

void UCameraPipeline::drain_session_closures() {
    std::shared_ptr<FSessionClosures> closures;
    {
        std::lock_guard<std::mutex> sessions_lock(m_sessions_mutex);
        closures = m_closures;
    }

    // Из главного контекста отложенные закрытия не выполнятся
    const auto wait = g_main_context_is_owner(g_main_context_default())
        ? std::chrono::seconds(0) : std::chrono::seconds(5);

    {
        std::unique_lock<std::mutex> lock(closures->mutex);
        if (closures->cv.wait_for(lock, wait, [&] { return closures->pending.empty(); })) {
            return;
        }

        closures->abandoned = true;
        if (m_logger) m_logger->warn("drain_session_closures(): abandoned "
            + std::to_string(closures->pending.size() - closures->running)
            + " client session(s) waiting for main context");

        // Закрытие, начатое на самом таймауте, дожидаемся
        if (!closures->cv.wait_for(lock, std::chrono::seconds(5), [&] { return closures->running == 0; })) {
            if (m_logger) m_logger->error("drain_session_closures(): client session teardown still running after 5 s");
        }
    }

    std::lock_guard<std::mutex> sessions_lock(m_sessions_mutex);
    m_closures = std::make_shared<FSessionClosures>();
}

void UCameraPipeline::on_bus_error(int code, const std::string& description, bool is_probe) {
    broadcast_error(code, description);
    // Не рестартим
    //shedule_restart();
}

void UCameraPipeline::broadcast_session_closed(const std::string& client_id, int code,
                                              const std::string& description) {
    if (!m_send_callback) return;

    boost::json::object msg;
    msg[SIG_TYPE] = SIG_TYPE_CLOSE;
    msg[SIG_SENDER] = SIG_SENDER_CAMERA;
    msg[SIG_CAMERA] = m_parameters.camera_name;
    msg[SIG_STREAM] = m_parameters.name;
    msg[SIG_CLIENT] = client_id;
    msg[SIG_RET] = SIG_RET_FAULT;
    msg[SIG_CODE] = code;
    msg[SIG_DECRIPTION] = description;

    m_send_callback(boost::json::serialize(msg));
}

void UCameraPipeline::broadcast_error(int code, const std::string& description) {
    record_fault(code);
    if (!m_send_callback) return;

    boost::json::object msg;
    msg[SIG_TYPE] = SIG_TYPE_STREAM_ERROR;
    msg[SIG_SENDER] = SIG_SENDER_CAMERA;
    msg[SIG_CAMERA] = m_parameters.camera_name;
    msg[SIG_STREAM] = m_parameters.name;
    msg[SIG_CODE] = code;
    // Строковый код для сборок интерфейса, которые ещё не знают числовых
    msg[SIG_ERROR_CODE] = varan::signaling::legacy_stream_code(code);
    msg[SIG_DECRIPTION] = description;
    msg[SIG_RET] = SIG_RET_FAULT;

    m_send_callback(boost::json::serialize(msg));
}

const GstStructure* UCameraPipeline::extract_caps_structure(GstPadProbeInfo* info, ULogger* logger)
{
    // Проверяем тип probe
    if (!(info->type & GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM)) {
        return nullptr;
    }

    GstEvent* event = gst_pad_probe_info_get_event(info);
    if (!event || GST_EVENT_TYPE(event) != GST_EVENT_CAPS) {
        return nullptr;
    }

    GstCaps* caps = nullptr;
    gst_event_parse_caps(event, &caps);

    if (!caps || gst_caps_is_empty(caps)) {
        logger->debug("CAPS is empty.");
        return nullptr;
    }

    gchar* caps_str = gst_caps_to_string(caps);
    logger->info(std::string("Extracted caps: ") + caps_str);
    g_free(caps_str);

    return gst_caps_get_structure(caps, 0);
}

GstPadProbeReturn UCameraPipeline::on_decoder_caps(GstPad*, GstPadProbeInfo* info, gpointer user_data)
{
    auto* ctx = static_cast<FProbeContext*>(user_data);
    auto* result = ctx->result;
    auto* logger = ctx->logger;

    if (result->got_video_info) {
        return GST_PAD_PROBE_REMOVE;
    }

    const GstStructure* s = extract_caps_structure(info, logger);
    if (!s) {
        logger->debug("Decoder pad probe: no structure yet.");
        return GST_PAD_PROBE_OK;
    }

    int width = 0, height = 0;
    if (gst_structure_get_int(s, "width", &width) &&
        gst_structure_get_int(s, "height", &height))
    {
        result->width = width;
        result->height = height;
        result->got_video_info = true;
        logger->debug("Decoder pad probe: width=" + std::to_string(width) +
            " height=" + std::to_string(height));
        return GST_PAD_PROBE_REMOVE;
    }

    return GST_PAD_PROBE_OK;
}

void UCameraPipeline::on_rtsp_pad_added(GstElement*, GstPad* pad, gpointer user_data)
{
    auto* ctx = static_cast<FProbeContext*>(user_data);
    auto* result = ctx->result;
    auto* logger = ctx->logger;

    logger->debug("RTSP pad added, probing CAPS...");

    GstCaps* caps = gst_pad_get_current_caps(pad);
    if (!caps) {
        caps = gst_pad_query_caps(pad, nullptr);
    }

    if (!caps || gst_caps_is_empty(caps)) {
        logger->debug("No caps available on pad yet.");
        return;
    }

    const GstStructure* s = gst_caps_get_structure(caps, 0);

    const gchar* encoding = gst_structure_get_string(s, "encoding-name");

    if (!encoding) {
        logger->warn("Caps found but encoding-name missing.");
        gst_caps_unref(caps);
        return;
    }

    logger->debug(std::string("Detected encoding: ") + encoding);

    bool is_h264 = g_strcmp0(encoding, "H264") == 0;
    bool is_h265 = g_strcmp0(encoding, "H265") == 0;

    if (!is_h264 && !is_h265) {
        logger->warn(std::string("Unsupported codec: ") + encoding);
        gst_caps_unref(caps);
        return;
    }

    result->codec_name = encoding;
    result->got_codec = true;

    const char* depay_name = is_h264 ? "rtph264depay" : "rtph265depay";
    const char* parse_name = is_h264 ? "h264parse" : "h265parse";

    GstElement* depay = gst_element_factory_make(depay_name, nullptr);
    GstElement* parse = gst_element_factory_make(parse_name, nullptr);

    if (!depay || !parse) {
        logger->error("Failed to create depay/parse elements.");
        gst_caps_unref(caps);
        return;
    }

    logger->debug(std::string("Adding depay: ") + depay_name + ", parse: " + parse_name);
    gst_bin_add_many(GST_BIN(ctx->pipeline), depay, parse, nullptr);

    gst_element_sync_state_with_parent(depay);
    gst_element_sync_state_with_parent(parse);

    if (!gst_element_link_many(depay, parse, ctx->decoder, ctx->sink, nullptr)) {
        logger->error("Failed to link depay -> parse -> decoder -> sink");
        gst_caps_unref(caps);
        return;
    }

    GstPad* sink_pad = gst_element_get_static_pad(depay, "sink");
    if (!sink_pad) {
        logger->error("Failed to get depay sink pad.");
        gst_caps_unref(caps);
        return;
    }

    if (gst_pad_link(pad, sink_pad) != GST_PAD_LINK_OK) {
        logger->error("Failed to link RTSP pad to depay.");
    }
    else {
        logger->debug("Successfully linked RTSP pad to depay.");
    }

    gst_object_unref(sink_pad);
    gst_caps_unref(caps);
}

bool UCameraPipeline::create_webrtc_session(
    const std::string& client_id,
    const std::string& session_id,
    const std::vector<varan::webrtc::FIceServer>&,
    std::string& description,
    int& code
) {
    std::ostringstream oss_error;

    if (!m_probe.ready()) {
        oss_error << "Session cannot be created: no probing " << m_parameters.name << " pipeline!";
        description = oss_error.str();
        code = varan::signaling::CODE_SESSION_CREATE_FAILED;
        return false;
    }

    std::lock_guard<std::mutex> sessions_lock(m_sessions_mutex);
    std::lock_guard<std::mutex> closures_lock(m_closures->mutex);
    if (m_closures->pending.count(client_id)) {
        description = "Previous session of " + client_id + " is still tearing down, try again later.";
        code = varan::signaling::CODE_SESSION_CREATE_FAILED;
        return false;
    }

    auto ses_it = m_webrtc_sessions.find(session_id);
    if (ses_it != m_webrtc_sessions.end()) {
        oss_error << "Session " << session_id << " in " << m_parameters.name << " pipeline already exists!";
        description = oss_error.str();
        code = varan::signaling::CODE_SESSION_EXISTS;
        return false;
    }

    return true;
}

bool UCameraPipeline::close_webrtc_session(const std::string& session_id, std::string& description, int& code) {
    std::unique_ptr<UWebRTCSession> session;
    std::shared_ptr<FSessionClosures> closures;
    {
        std::lock_guard<std::mutex> sessions_lock(m_sessions_mutex);
        auto it = m_webrtc_sessions.find(session_id);
        if (it == m_webrtc_sessions.end()) {
            description = "Cannot close session " + session_id + ": session doesn't exist!";
            code = varan::signaling::CODE_SESSION_NOT_FOUND;
            return false;
        }

        session = std::move(it->second);
        m_webrtc_sessions.erase(it);

        // Пока сессия рвётся, новую этому клиенту не создаём: разбор и создание
        // сходятся на одном tee и мешают друг другу
        closures = m_closures;
        std::lock_guard<std::mutex> closures_lock(closures->mutex);
        closures->pending.insert(session->get_client_id());
    }
    const std::string client_id = session->get_client_id();

    bool needs_restart = session->is_timeout_triggered();

    struct FTeardownTask {
        std::shared_ptr<FSessionClosures> closures;
        std::unique_ptr<UWebRTCSession> session;
        std::string client_id;
    };

    auto* task = new FTeardownTask{
        std::move(closures),
        std::move(session),
        client_id
    };

    g_main_context_invoke(nullptr,
        [](gpointer data) -> gboolean {
            std::unique_ptr<FTeardownTask> task(static_cast<FTeardownTask*>(data));
            auto& closures = *task->closures;
            {
                std::lock_guard<std::mutex> lock(closures.mutex);
                if (closures.abandoned) {
                    // ponytail: брошенная сессия утекает вместе со ссылкой на остановленный конвейер; лечится логгером сессии в shared_ptr
                    (void)task->session.release();
                    return G_SOURCE_REMOVE;
                }
                ++closures.running;
            }
            task->session->teardown();
            task->session.reset();
            {
                std::lock_guard<std::mutex> lock(closures.mutex);
                --closures.running;
                closures.pending.erase(task->client_id);
            }
            closures.cv.notify_all();
            return G_SOURCE_REMOVE;
        },
        task
    );

    if (needs_restart) {
        description = "Session " + session_id + " closed by timeout, scheduling pipeline restart.";
        shedule_restart();
    }
    else {
        description = "Session " + session_id + " closed successfully.";
    }

    return true;
}

bool UCameraPipeline::process_webrtc_session(
    const std::string& session_id, 
    const boost::json::object& message,
    const std::string& type,
    std::string& description,
    int& code
) {
    // Сессия под мьютексом до конца обработки
    std::lock_guard<std::mutex> sessions_lock(m_sessions_mutex);
    // Проверяем есть ли сессия
    auto it_client = m_webrtc_sessions.find(session_id);
    if (it_client == m_webrtc_sessions.end()) {
        description = "Cannot process message: session " + session_id + " doesn't exist!";
        code = varan::signaling::CODE_SESSION_NOT_FOUND;
        return false;
    }
    // Сессия существует
    auto session = it_client->second.get();

    if (type == "offer" || type == "answer" || type == "ice") {
        const bool ret = type == "offer" ? session->make_offer(message, description)
            : type == "answer" ? session->create_answer(message, description)
            : session->add_ice_candidate(message, description);

        if (!ret) {
            code = varan::signaling::CODE_SESSION_NEGOTIATION;
        }
        return ret;
    }

    description = "No supported type of recieved message!";
    code = varan::signaling::CODE_UNKNOWN_MESSAGE;
    return false;
}
