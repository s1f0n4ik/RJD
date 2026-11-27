#pragma once

#include <cstdint>
#include <iostream>
#include <vector>
#include <map>
#include <optional>
#include <string>
#include <filesystem>
#include <memory>

#include "utility/rtsp-url.h"

namespace varan {
namespace webrtc {
	class UIceServers;
}
namespace nvr {
	// Перечисления

	enum class EPipelineStatus {
		NONE = 0,
		PROBING = 1,
		INITIALIZED = 2,
		PLAYING = 3,
		STOPPED = 4,
		COUNT = 5
	};

	// Класс трубы, а не её назначение: что поток делает, решают назначения
	enum class EPilelineType {
		NONE = 0,
		CAMERA = 1,
		NV12_ENCODER = 2,
		CORRECTION = 3,
		COUNT = 4
	};

	// Назначение потока: какую ветку media-center поднимает поверх общего ствола
	enum class EStreamPurpose {
		VIEW = 0,
		RECORD = 1,
		NEURAL = 2,
		BIRDVIEW = 3,
		RTP = 4,
		COUNT = 5
	};

	inline std::string purpose_to_string(EStreamPurpose purpose) {
		switch (purpose) {
		case EStreamPurpose::VIEW:     return "view";
		case EStreamPurpose::RECORD:   return "record";
		case EStreamPurpose::NEURAL:   return "neural";
		case EStreamPurpose::BIRDVIEW: return "birdview";
		case EStreamPurpose::RTP:      return "rtp";
		default:                       return "";
		}
	}

	inline std::optional<EStreamPurpose> purpose_from_string(const std::string& name) {
		if (name == "view")     return EStreamPurpose::VIEW;
		if (name == "record")   return EStreamPurpose::RECORD;
		if (name == "neural")   return EStreamPurpose::NEURAL;
		if (name == "birdview") return EStreamPurpose::BIRDVIEW;
		if (name == "rtp")      return EStreamPurpose::RTP;
		return std::nullopt;
	}

	// Назначения потока; имена совпадают с именами модулей сборки
	struct FStreamPurposes {
		bool view = false;
		bool record = false;
		bool neural = false;
		bool birdview = false;
		bool rtp = false;

		bool has(EStreamPurpose purpose) const {
			switch (purpose) {
			case EStreamPurpose::VIEW:     return view;
			case EStreamPurpose::RECORD:   return record;
			case EStreamPurpose::NEURAL:   return neural;
			case EStreamPurpose::BIRDVIEW: return birdview;
			case EStreamPurpose::RTP:      return rtp;
			default:                       return false;
			}
		}

		void add(EStreamPurpose purpose) {
			switch (purpose) {
			case EStreamPurpose::VIEW:     view = true;     break;
			case EStreamPurpose::RECORD:   record = true;   break;
			case EStreamPurpose::NEURAL:   neural = true;   break;
			case EStreamPurpose::BIRDVIEW: birdview = true; break;
			case EStreamPurpose::RTP:      rtp = true;      break;
			default: break;
			}
		}

		bool empty() const { return !view && !record && !neural && !birdview && !rtp; }

		// Кадры нужны только потребителям, просмотр, запись и RTP идут без декода в общем стволе
		bool needs_decode() const { return neural || birdview; }

		std::vector<std::string> names() const {
			std::vector<std::string> result;
			if (view)     result.push_back("view");
			if (record)   result.push_back("record");
			if (neural)   result.push_back("neural");
			if (birdview) result.push_back("birdview");
			if (rtp)      result.push_back("rtp");
			return result;
		}

		std::string to_string() const {
			std::string result;
			for (const auto& name : names()) {
				if (!result.empty()) result += ",";
				result += name;
			}
			return result.empty() ? "none" : result;
		}
	};

	template <typename T>
	requires std::is_enum_v<T>&& requires { T::COUNT; }
	std::optional<T> int_to_count_enum(int value)
	{
		if (value < 0 ||
			value >= static_cast<int>(T::COUNT))
		{
			return std::nullopt;
		}

		return static_cast<T>(value);
	}

	// Куда и как уходит RTP-трансляция потока
	struct FRtpTarget {
		std::string host;
		int port = 0;
		// false — сжатый поток уходит как есть, true — перекодируется в H.264
		bool transcode = false;
		// Рамка перекодирования, 0 — исходный размер; больше исходного не бывает
		int width = 0;
		int height = 0;
		// кбит/с, 0 — выбирает кодек
		int bitrate = 0;
		// Потолок квантизатора 0..51, чем больше — тем сильнее сжатие; 0 — по умолчанию кодека
		int qp_max = 0;
	};

	// Камера на плате: узел V4L2, режим захвата и кодирование в H.264
	struct FV4l2Source {
		// USB — путь /dev/v4l/by-path/..., CSI — имя узла, например rkisp_mainpath
		std::string device;
		// Четвёрка V4L2: YUYV, UYVY, NV12 или MJPG
		std::string format;
		int width = 0;
		int height = 0;
		int fps = 0;
		// По часовой стрелке: 0, 90, 180 или 270
		int rotation = 0;
		// Драйвер кладёт U и V не в том порядке, что обещает формат
		bool swap_uv = false;
		// кбит/с, 0 — выбирает кодек
		int bitrate = 0;
		// Секунд между опорными кадрами
		int gop = 1;
	};

	// Последняя ошибка потока: держится между перезапусками, сбрасывается подключением
	struct FStreamFault {
		// Код из signaling_definers.h, 0 — ошибки нет
		int code = 0;
		// Первая ошибка с этим кодом, мс от эпохи
		int64_t since_ms = 0;
		// Сколько раз подряд случилась ошибка с этим кодом
		int attempts = 0;
	};

	// Общие данные пайплайна
	struct FPipelineData {
		std::string name;
		EPipelineStatus status;
		FStreamFault fault;
		EPilelineType type;
		FStreamPurposes purposes;

		int width;
		int height;
		std::string codec;
		int fps;

		std::string rtsp_url;

		bool use_udp;
		int latency;
		int reconnect_time;

		std::string record_path;
		int segment_length;

		FRtpTarget rtp;

		// Физический вход камеры и качество той же картинки
		int channel;
		int substream;
	};

	// Структуры для пайпалнов
	// Входные данные для пайплайна
	struct FPipelineConfig {
		std::string name = "unnamed";
		std::string camera_name;

		std::string rtsp_url;
		int channel = 1;
		int substream = 1;
		EPilelineType type = EPilelineType::CAMERA;
		FStreamPurposes purposes;

		int latency = 200;
		bool use_udp = false;
		int reconnect_delay = 10;

		std::filesystem::path record_path;
		int segment_length = 600;

		FRtpTarget rtp;

		// Камера на плате; пусто — поток идёт по RTSP
		std::optional<FV4l2Source> v4l2;
	};

	// Стурктуры ждля камер
	struct FCameraData {
		std::string id;

		std::string display_name;
		std::string description;

		std::string ip_adress;
		std::string port;
		std::string user;
		std::string password;

		ERtspType production;

		// Камера на плате; пусто — камера в сети, адрес выше
		std::optional<FV4l2Source> v4l2;
	};

	struct FCameraStreamsData {
		FCameraData camera;
		std::map<std::string, FPipelineData> pipelines;
	};

	struct FWebSocketOptions {
		std::string ip_adress;
		std::string port;
		// Список ICE от мастера для видеосессий владельца; nullptr — адреса по умолчанию
		std::shared_ptr<const webrtc::UIceServers> ice_servers;
	};
}// namespace nvr
}// namespace varan