#pragma once 

#include <mutex>
#include <chrono>
#include <atomic>
#include <optional>
#include <unordered_map>
#include <condition_variable>
#include <map>
#include <iostream>
#include <string>
#include <functional>
#include <thread>
#include <memory>
#include <utility>
#include <filesystem>

#include <gst/gst.h>
#include <gst/video/video.h>
#include <gst/app/gstappsink.h>
#include <gst/app/gstappsrc.h>
#include <gst/webrtc/webrtc.h>

#include <gst/gl/gl.h>
#include <gst/gl/gstglcontext.h>
#include <gst/gl/gstgldisplay.h>
#include <gst/gl/egl/gstgldisplay_egl.h>

#include <opencv2/opencv.hpp>

#include "webrtc_session.h"
#include "logger.h"
#include "utility/data-structs.h"
#include "utility/frames.h"
#include "bird-view/egl-context.h"

using namespace varan::nvr;
using namespace varan;

namespace varan {
namespace archive {
	class USegmentWriter;
}
}

class UCameraPipeline {
protected:
	struct FProbeResult {
		std::string codec_name;
		int width = 0;
		int height = 0;

		std::atomic<bool> got_codec{ false };
		std::atomic<bool> got_video_info{ false };

		bool ready() const {
			return got_codec && got_video_info;
		}
	};

	struct FProbeContext {
		GstElement* pipeline;
		GstElement* decoder;
		GstElement* sink;
		FProbeResult* result;
		ULogger* logger;
	};

	struct FBusWatchContext {
		std::mutex mutex;
		UCameraPipeline* pipeline;
		bool use_probe_handler;
	};

	// Закрытия сессий, отложенные в главный контекст; задачи держат его дольше конвейера
	struct FSessionClosures {
		std::mutex mutex;
		// Будится, когда закрытие завершилось
		std::condition_variable cv;
		// Клиенты, чьи сессии ещё не дорваны
		std::set<std::string> pending;
		// Закрытий, выполняющихся прямо сейчас
		size_t running = 0;
		// Конвейер не дождался: не начатые закрытия сессию не трогают
		bool abandoned = false;
	};

	// Владелец наблюдателя за шиной, снимается вместе с областью видимости
	// У пробной трубы локальный, у основного конвейера поле объекта
	class FBusWatch {
	public:
		FBusWatch() = default;

		FBusWatch(guint id, std::shared_ptr<FBusWatchContext> ctx)
			: m_id(id)
			, m_ctx(std::move(ctx))
		{}

		FBusWatch(const FBusWatch&) = delete;
		FBusWatch& operator=(const FBusWatch&) = delete;

		FBusWatch(FBusWatch&& other) noexcept { swap(other); }

		FBusWatch& operator=(FBusWatch&& other) noexcept {
			if (this != &other) {
				reset();
				swap(other);
			}
			return *this;
		}

		~FBusWatch() { reset(); }

		void reset() {
			if (m_ctx) {
				std::lock_guard<std::mutex> lock(m_ctx->mutex);
				// После этой строки колбэк уже не тронет мёртвый объект
				m_ctx->pipeline = nullptr;
			}

			if (m_id) {
				g_source_remove(m_id);
				m_id = 0;
			}

			m_ctx.reset();
		}

		explicit operator bool() const { return m_id != 0; }

	private:
		void swap(FBusWatch& other) noexcept {
			std::swap(m_id, other.m_id);
			m_ctx.swap(other.m_ctx);
		}

		guint m_id = 0;
		std::shared_ptr<FBusWatchContext> m_ctx;
	};

public:
	UCameraPipeline(
		const FPipelineConfig& parameters,
		std::unique_ptr<ULogger> logger,
		std::function<void(std::string)> send_callback
	);
	virtual ~UCameraPipeline();

	virtual bool initialize();

	virtual bool start();

	bool stop();

	bool teardown(bool is_stop = true);

	virtual bool teardown_prefix();

	void request_stop();
	virtual std::string prepare_stop();

	void stop_restart_thread();

	void shedule_restart();

	// Создание сессии
	virtual bool create_webrtc_session(
		const std::string& client_id,
		const std::string& session_id,
		const std::vector<varan::webrtc::FIceServer>& ice_servers,
		std::string& description,
		int& code
	);

	virtual bool close_webrtc_session(const std::string& session_id, std::string& description, int& code);

	// Обработка функций внутри сессии (передача кандидатов, контракта и тд)
	virtual bool process_webrtc_session(
		const std::string& session_id,
		const boost::json::object& message,
		const std::string& type,
		std::string& description,
		int& code
	);

	virtual FPipelineData get_pipeline_data() = 0;

	EPipelineStatus get_status();

	// Последняя ошибка потока; code == 0, если подключение в порядке
	FStreamFault get_fault() const;

	virtual EPilelineType get_type() = 0;

	const varan::nvr::FStreamPurposes& get_purposes() const { return m_parameters.purposes; }

	virtual void set_segment_writer(std::shared_ptr<varan::archive::USegmentWriter> writer) { return; }

	// Ключ потока: stream_N или correction
	const std::string& get_stream_key() const { return m_parameters.name; }

	bool has_webrtc_session(const std::string& session_id) const {
		std::lock_guard<std::mutex> lock(m_sessions_mutex);
		return m_webrtc_sessions.count(session_id) > 0;
	}

	size_t webrtc_session_count() const {
		std::lock_guard<std::mutex> lock(m_sessions_mutex);
		return m_webrtc_sessions.size();
	}

protected:
	// Пробный запуск для получения основных данных по камере
	// timeout по секундам
	bool probe_video_stream(int timeout = 5);

	// Проба камеры на плате: устройство на месте, режим поддержан, поворот 180 у CSI отдан сенсору
	bool probe_local_camera();

	virtual void restart_loop();

	// Возвращает владельца: у кого он лежит, тот и снимает
	[[nodiscard]] FBusWatch setup_bus_watch(GstElement* pipeline, bool use_probe_handler = false);

	// Ошибка ветки, которую подкласс разбирает сам; true — конвейер не перезапускается
	virtual bool on_branch_error(GstMessage*) { return false; }

	// Логика для обработки ошибок; code — числовой код из signaling_definers.h
	virtual void on_bus_error(int code, const std::string& description, bool is_probe = false);
	// для сецифичной работы pipeline
	virtual void on_bus_message(GstMessage* msg) = 0;

	// Запоминает ошибку потока и рассылает её зрителям
	void broadcast_error(int code, const std::string& description);

	void record_fault(int code);
	void clear_fault();

	// Прощание с клиентом, чью сессию уничтожает не он сам
	void broadcast_session_closed(const std::string& client_id, int code, const std::string& description);

	// Првоверка шины на существуюший пайплайн
	void invalidate_bus_watch();

	// Ждёт закрытий, отложенных в главный контекст; не дождавшись, бросает не начатые
	void drain_session_closures();

protected:
	GstElement* m_pipeline = nullptr;
	std::string finish_eos();
	// Файлы записи закрыты; у потока без записи нечего ждать, кроме EOS конвейера
	virtual bool recording_finalized() { return false; }
	// Отчёт в лог, когда EOS записи не вернулся: какие элементы его не получили
	void log_eos_stall();
	static int64_t steady_now_ms();
	std::atomic<int64_t> m_eos_sent_ms{ 0 };
	std::atomic_bool m_finishing{false};
	std::atomic_bool m_eos_received{false};
	// EOS уже отправлен в конвейер: повторная отправка отклоняется, остаётся ждать
	std::atomic_bool m_eos_sent{false};
	std::mutex m_eos_mutex;
	std::condition_variable m_eos_cv;

	// Наблюдатель за шиной основного конвейера. У пробника свой, локальный
	FBusWatch m_bus_watch;

	// Словарь веток, которые есть в пайплайне
	// Ключ - название ветки
	std::map<std::string, GstElement*> m_tees;

	std::mutex m_pipeline_mutex;
	std::mutex m_teardown_mutex;
	// Защищает m_webrtc_sessions и указатель m_closures
	mutable std::mutex m_sessions_mutex;
	// Состояние закрытий; после брошенных закрытий заменяется свежим
	std::shared_ptr<FSessionClosures> m_closures = std::make_shared<FSessionClosures>();
	// Словарь сессий webrtcbin
	// Ключ - клиент, с которым установлена сессия
	// Ключ — идентификатор сессии
	std::map<std::string, std::unique_ptr<UWebRTCSession>> m_webrtc_sessions;

	// параметры самого pipeline
	FPipelineConfig m_parameters;
	// параметры каметры
	FProbeResult m_probe;

	// Узел /dev/videoN камеры на плате, найденный пробой
	std::string m_v4l2_node;
	// Поворот 180 сделал сенсор: кодер и GPU кадр не крутят
	bool m_sensor_rotated = false;

	std::function<void(std::string)> m_send_callback;

	std::atomic<bool> m_has_initialized{false};
	std::atomic<bool> m_is_playing{false};
	std::atomic<EPipelineStatus> m_status{ EPipelineStatus::NONE };

	// Ошибка потока читается из REST, пишется из шины
	mutable std::mutex m_fault_mutex;
	FStreamFault m_fault;
	// Счётчик записанных ошибок: проба по нему отличает тишину от ошибки
	std::atomic<uint64_t> m_fault_events{ 0 };

	// Поток для рестарта
	std::thread m_restart_thread;
	std::atomic<bool> m_is_restarting{false};
	int m_restart_attempts{0};
	int m_max_restart_attempts{0}; // 0 = бесконечно
	int m_backoff_ms{1000};        // стартовая задержка 1 сек
	int m_max_backoff_ms{30000};   // максимум 30 сек

	std::atomic<bool> m_stop_requested{ false };
	std::mutex        m_restart_cv_mutex;
	std::condition_variable m_restart_cv;

	std::unique_ptr<ULogger> m_logger;

private: 
	// Получение капса из декодера
	static GstPadProbeReturn on_decoder_caps(GstPad*, GstPadProbeInfo* info, gpointer user_data);

	// Поулчение Энкодера и динамическое добавление parse и depay 
	static void on_rtsp_pad_added(GstElement*, GstPad* pad, gpointer user_data);

	// Извлечение caps
	static const GstStructure* extract_caps_structure(GstPadProbeInfo* info, ULogger* logger);
};

struct FGstGLContext {
	EGLDisplay root_display = EGL_NO_DISPLAY;
	varan::birdview::FEGLContext shared_context;
	GstContext* display = nullptr;
	GstContext* app = nullptr;
	bool is_initialized{false};
};

class UCameraStreamPipeline : public UCameraPipeline {

	enum class EBranchType { DECODER, RECORD, RTP };

	struct FPipelineBranch {
		using elements_map = std::vector<std::pair<std::string, GstElement*>>;
		elements_map elements;

		GstPad* tee_pad = nullptr;
		std::atomic<bool> is_deployed = false;
		EBranchType type;
		std::string name;

		FPipelineBranch(EBranchType t, std::string name_) : type(t), name(name_) {}

		GstElement* get_element(const std::string& name) {
			for (const auto& pair_element : elements) {
				if (pair_element.first == name) {
					return pair_element.second;
				}
			}
			return nullptr;
		}

		void add_element(std::string name, GstElement* element) {
			elements.push_back(std::pair<std::string, GstElement*>(name, element));
		}
	};

public:
	UCameraStreamPipeline(
		const FPipelineConfig& parameters,
		std::unique_ptr<ULogger> logger,
		std::function<void(std::string)> send_callback,
		varan::birdview::UEGLContextManager* gl_context_manager = nullptr,
		CFrameMover dma_callback = nullptr
	);

	~UCameraStreamPipeline() override;
	std::string prepare_stop() override;
	bool recording_finalized() override;

	virtual bool initialize() override;

	virtual bool teardown_prefix() override;

	virtual bool create_webrtc_session(
		const std::string& client_id,
		const std::string& session_id,
		const std::vector<varan::webrtc::FIceServer>& ice_servers,
		std::string& description,
		int& code
	) override;

	virtual FPipelineData get_pipeline_data() override;

	virtual EPilelineType get_type() override;

	// Индекс архива нужен только этой трубе: она и держит ветку записи
	void set_segment_writer(std::shared_ptr<varan::archive::USegmentWriter> writer) override;

protected:

	virtual void on_bus_error(int code, const std::string& description, bool probe_handler = false);
	virtual void on_bus_message(GstMessage* msg);
	bool on_branch_error(GstMessage* msg) override;

private:

	// Каталог записей и том пула для очередного сегмента; пустой том — без пула
	struct FRecordRoot {
		std::filesystem::path path;
		std::string volume_id;
		// Метка тома пула; пусто — без пула
		std::filesystem::path marker;
	};

	// Куда писать очередной сегмент; пусто — цель пула недоступна и запись ждёт
	std::optional<FRecordRoot> resolve_record_root();

	void create_gst_gl_context(varan::birdview::UEGLContextManager* gl_context_manager);

	bool create_decoder_branch(GstElement* tee);

	// Вход камеры на плате до input_queue; возвращает tee сырых кадров, nullptr — вход не собрался
	GstElement* create_local_input(GstElement* input_queue);

	bool create_record_branch(GstElement* tee);

	bool create_rtp_branch(GstElement* tee);

	// Открытие фрагмента из format-location-full: строка индекса мимо шины; lag_ms — насколько первый кадр старше текущего момента
	void on_fragment_opened(const std::string& path, const FRecordRoot& root, std::int64_t lag_ms);

	// Закрытие фрагмента по сообщению шины; duration_ns — длина фрагмента от сплитера
	void on_fragment_closed(const char* location, std::uint64_t duration_ns);

	// Причина, по которой прервалась запись текущего фрагмента
	void mark_fragment_error(const std::string& error);

	void set_timer_check_record_branch();

	// Сторож камеры на плате: без кадров от v4l2src дольше порога конвейер перезапускается
	void set_timer_v4l2_watch();

	bool destroy_branch(FPipelineBranch& branch);

	void destroy_gst_gl_context();

	static GstFlowReturn on_new_sample_dma(GstElement* sink, gpointer user_data);

	static GstFlowReturn on_new_sample_gl_texture(GstElement* sink, gpointer user_data);

	static float get_disk_usage(const std::string path, ULogger* logger);

private:

	FGstGLContext m_gl_context;

	FPipelineBranch m_record_branch;

	// Писатель индекса сегментов; пусто — записи в базу нет, файлы пишутся как раньше
	std::shared_ptr<varan::archive::USegmentWriter> m_segment_writer;
	guint m_timer_check_record_id = 0;

	guint m_timer_v4l2_watch_id = 0;
	// Последний кадр от v4l2src, мкс монотонных часов
	std::atomic<gint64> m_v4l2_last_frame_us{0};

	// С какого момента цель пула недоступна, мкс монотонных часов; 0 — доступна
	std::atomic<gint64> m_target_lost_us{0};
	// Фрагмент от format-location до сообщения о его закрытии
	struct FFragment {
		std::string volume_id;
		// Метка тома; пусто — запись без пула
		std::filesystem::path marker;
		// Время первого кадра фрагмента: от него считается конец
		std::int64_t first_mono_ms = 0;
		std::int64_t first_wall_ms = 0;
		// Начало строки индекса; конец не может быть раньше
		std::int64_t start_mono_ms = 0;
	};
	std::mutex m_fragment_mutex;
    std::condition_variable m_fragment_cv;
	std::unordered_map<std::string, FFragment> m_fragments;
	// Последний открытый фрагмент
	std::string m_current_fragment;

	FPipelineBranch m_decoder_branch;

	FPipelineBranch m_rtp_branch;

	CFrameMover m_dma_sender;

	std::mutex m_branch_mutex;
};

class UNV12EncodingPipeline : public UCameraPipeline {
public:
	using UCameraPipeline::UCameraPipeline;

	~UNV12EncodingPipeline() override;

	// captured — время снятия кадра для PTS; пустое — метку ставит appsrc в момент подачи
	void push_frame(cv::Mat frame, std::chrono::steady_clock::time_point captured = {});

	// Кадр RGBA в dma-buf без копии; release зовётся, когда кодек отпустил буфер
	void push_dmabuf(int fd, size_t size, int stride, std::function<void()> release);

	void set_stream_size(int width, int height, int fps);

	std::optional<cv::Mat> get_cached_frame();

	virtual bool initialize() override;

	virtual bool teardown_prefix() override;

	virtual bool create_webrtc_session(
		const std::string& client_id,
		const std::string& session_id,
		const std::vector<varan::webrtc::FIceServer>& ice_servers,
		std::string& description,
		int& code
	) override;

	virtual FPipelineData get_pipeline_data() override;

	virtual EPilelineType get_type() override;

protected:

	virtual void on_bus_error(int code, const std::string& description, bool probe_handler = false);
	virtual void on_bus_message(GstMessage* msg);

private:
	GstElement* m_appsrc = nullptr;
	std::mutex m_appsrc_mutex;
	// Обёртка чужих дескрипторов dma-buf в GstMemory, создаётся при первом кадре
	GstAllocator* m_dmabuf_allocator = nullptr;

	guint64 m_frame_count = 0;

	cv::Mat m_cached_frame;
	std::mutex m_cached_mutex;

	// Размер кадра в потоке: всегда выровненный, его требует кодек
	int m_width = 800;
	int m_height = 600;
	// Размер, который запросил вызывающий. Кадры такого размера тоже
	// принимаются и дополняются до выровненного
	int m_src_width = 800;
	int m_src_height = 600;
	int m_fps = 15;

	std::atomic<bool> m_is_set{false};
};
