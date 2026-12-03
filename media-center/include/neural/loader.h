#pragma once

#include <opencv2/opencv.hpp>
#include <memory>
#include <atomic>
#include <thread>
#include <condition_variable>
#include <filesystem>
#include <map>
#include <set>
#include <vector>
#include <chrono>

#include <boost/json.hpp>

#include "bird-view/egl-context.h"
#include "utility/frame-storage.h"

#include "neural/json-configurator.h"
#include "neural/slot.h"
#include "neural/video-stream.h"
#include "gateway/frame.h"
#include "detection/client.h"
#include "core/platform.h"

#include "logger.h"
#include "camera.h"

#include <functional>

namespace varan {
namespace neural {

	class UNeuralLoader {
	public:

		UNeuralLoader() = delete;
		UNeuralLoader(
			const std::string& ip_address,
			const std::string& port,
			std::shared_ptr<const webrtc::UIceServers> ice_servers,
			birdview::UEGLContextManager* context,
			FFrameStorage<IFrame>* storage,
			std::filesystem::path config_path,
			std::filesystem::path state_path,
			FDeviceInfo device,
			std::shared_ptr<detection::UDetectionClient> master = nullptr,
			ULogger::ELoggerLevel level = ULogger::ELoggerLevel::DEBUG
		);

		~UNeuralLoader();

		bool async_run();
		void allow_start(bool value) { m_start_allowed = value; }
		void stop_async_run();
		// Пересобирает все слоты; правка через apply_config трогает только изменённые
		bool restart();
		bool is_running() const;

		// Конфигурации
		std::vector<FNeuralExports> list_configurations() const;
		// Полный JSON конкретного конфига (для GET ?id=...).
		boost::json::value get_configuration_full(const std::string& id) const;
		// Разобранная конфигурация с диска; nullopt — нет такой
		std::optional<FConfigInfo> configuration(const std::string& id) const;

		// Видеопотоки
		std::vector<FVideoStream> list_streams() const;
		std::optional<FVideoStream> get_stream(const std::string& id) const;
		// Размер входа модели конфигурации из её описания, без описания — из файла модели с записью описания
		bool probe_model_size(const std::string& config_id, int& width, int& height);
		// Описание модели по файлу через пул NPU; nullopt — модель не открылась
		std::optional<FModelInfo> probe_model(const std::string& model_path) const;
		// Переписывает описание модели в конфигурации, если оно разошлось с загруженной
		void sync_model(const std::string& config_id, const FModelInfo& info);
		// Поток «камера как есть» с id <config>_<camera>; создаётся, если его ещё нет
		std::string ensure_camera_stream(const std::string& config_id, const std::string& camera);

		boost::json::object get_state_raw() const;
		// Часть neural пакета мастера: конфигурации, видеопотоки и слоты; пустая строка — применено
		std::string apply_config(const boost::json::value& part);
		bool reload_from_state();

		void set_sender_provider(FCameraSenderProvider provider);

		// Геттеры
		std::vector<FNeuralCoreConfig> get_active_descriptors() const;
		struct FSlotStatus {
			std::string stream_id;
			std::string config_id;
			FVideoStream video;
			// Размещение тайлов последнего тика; пустой — полотно не собиралось
			FCanvasInfo tiles;
			int canvas_width = 0;
			int canvas_height = 0;
			std::string output_id;
			std::string output_name;
			// Размер кадра в эфире, нули — вывода ещё не было
			int stream_width = 0;
			int stream_height = 0;
			bool running = false;
			// starting | running | stopping | stopped (супервизор не работает) | error
			std::string state;
			int depth = 1;
			int depth_actual = 0;
			int fps_limit = 10;
			std::string layout;
			// Пустой path — модель не загружена
			FModelInfo model;
			// 0 — ошибки нет; иначе код 6xxx и служебный текст
			int code = 0;
			std::string error;
			float infer_ms = 0.f;
			float wait_ms = 0.f;
			float lag_ms = 0.f;
			float fps = 0.f;
			float detections = 0.f;
			int tracks = 0;
			std::int64_t dropped = 0;
		};
		std::vector<FSlotStatus> get_slots() const;

		std::optional<std::string> find_camera_config(const std::string& camera_id) const;

		const FDeviceInfo& device() const { return m_device; }

	private:
		// Слот платы: дескриптор и то, на чём он стоит
		struct FSlotEntry {
			// «поток|конфигурация»; повтор пары получает «#n»
			std::string key;
			FNeuralCoreConfig desc;
			// Дескриптор, конфигурация без описания модели и видеопоток; разошлось — слот перезапускается
			std::string basis;
			// nullptr — ещё не поднят или не создался (тогда причина в code)
			std::unique_ptr<USlot> slot;
			int code = 0;
			std::string error;
		};

		// Перечитывает состояние и будит супервизор; не запущен — запускает
		bool reapply();
		// Сверяет слоты с m_active_descs: лишние и изменённые гасит, недостающие поднимает, прочие не трогает
		void reconcile();
		// Умерший на ходу слот поднимает заново, ждущий камеру пробует раз в 5 секунд
		void watch(int tick);
		// Поднимает слот записи; модель грузится вне m_loader_mutex. Только из потока супервизора
		void start_entry(size_t index);
		// Гасит слоты вне m_loader_mutex; до конца их строки видны в статусе как «stopping»
		void stop_entries(std::vector<FSlotEntry> entries);
		void stop_all();
		void supervisor_loop();
		bool load_state();
		// Запись состояния без проверок
		bool persist_state(const std::vector<FNeuralCoreConfig>& active);

		// Синхронизированное время для слотов из общего сервиса varan::time_sync;
		// пустой снимок, пока шлюз ни разу не ответил.
		gateway::FGatewayTimeGps current_synced_time() const;

		std::string make_output_id(const std::string& config_id, const std::string& stream_id) const;

		std::map<std::string, FVideoStream> read_streams() const;
		bool write_streams(const std::map<std::string, FVideoStream>& streams);

		// Создаёт слот по дескриптору; FNeuralError 6001 — конфигурации нет, 6008 — потока нет.
		// Вызывающий держит m_loader_mutex
		std::unique_ptr<USlot> make_slot(FNeuralCoreConfig desc);

	private:
		UJsonNeuralConfiguration m_json_configurator;
		std::vector<FNeuralCoreConfig> m_active_descs;
		// Номера треков всех слотов, уникальны в сессии устройства
		std::atomic<std::int64_t> m_track_ids{ 1 };
		// Слоты в порядке дескрипторов, под m_loader_mutex; состав и слоты меняет только супервизор
		std::vector<FSlotEntry> m_entries;
		// Дескрипторы слотов, которые сейчас гасятся, — для статуса
		std::vector<FNeuralCoreConfig> m_stopping;
		// Конфигурации с заменённым файлом модели: их слоты перезапускаются; под m_loader_mutex
		std::set<std::string> m_replaced_configs;
		// Супервизору сверить слоты с новым состоянием
		std::atomic<bool> m_reload{ false };
		// restart(): при сверке пересобрать все слоты
		std::atomic<bool> m_rebuild{ false };

		mutable std::mutex m_loader_mutex;
		mutable std::mutex m_streams_mutex;
		// Запись файла конфигураций: REST и супервизор
		std::mutex m_configs_mutex;
		std::thread m_supervisor;
		std::atomic<bool> m_supervisor_running{ false };
		std::atomic_bool m_start_allowed{true};
		std::mutex m_supervisor_cv_mutex;
		std::condition_variable m_supervisor_cv;

		std::string m_ip;
		std::string m_port;
		// Список ICE от мастера: слоты отдают его своим потокам полотна
		std::shared_ptr<const webrtc::UIceServers> m_ice_servers;
		birdview::UEGLContextManager* m_context;
		FFrameStorage<IFrame>* m_storage;
		ULogger::ELoggerLevel m_level;
		std::filesystem::path m_config_path;
		std::filesystem::path m_streams_path;
		std::filesystem::path m_state_path;
		FDeviceInfo m_device;
		ULogger m_logger;

		FCameraSenderProvider m_sender_provider;

		// Клиент мастера обнаружений из main; nullptr — мастер не задан
		std::shared_ptr<detection::UDetectionClient> m_master;

	};

} // namespace neural
} // namespace varan
