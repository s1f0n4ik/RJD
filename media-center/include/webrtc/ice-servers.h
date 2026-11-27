#pragma once

#include <mutex>
#include <string>
#include <vector>

#include <boost/json.hpp>

#include "logger.h"

namespace varan {
namespace webrtc {

	// ICE-сервер в виде, который понимает webrtcbin
	struct FIceServer {
		// stun://host:port или turn(s)://user:pass@host:port?transport=udp|tcp
		std::string uri;
		// Схема, host:port и транспорт без учётных данных: для лога
		std::string label;
		bool turn = false;
	};

	// Список ICE-серверов от мастера, часть «webrtc» пакета.
	// Пустой список — сессии берут адреса по умолчанию из UWebRTCSession
	class UIceServers {
	public:
		explicit UIceServers(ULogger::ELoggerLevel level = ULogger::ELoggerLevel::INFO);

		// {"ice_servers": [{"urls", "username", "credential"}]} в форме RTCIceServer браузера;
		// null или пустой список — возврат к адресам по умолчанию.
		// Пустая строка — успех; при ошибке остаётся прежний список
		std::string apply(const boost::json::value& part);

		// Копия для новой сессии: смена списка не трогает открытые сессии
		std::vector<FIceServer> snapshot() const;

	private:
		mutable std::mutex m_mutex;
		std::vector<FIceServer> m_servers;
		ULogger m_logger;
	};

} // namespace webrtc
} // namespace varan
