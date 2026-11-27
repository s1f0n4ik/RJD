#include "webrtc/ice-servers.h"

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <optional>

namespace json = boost::json;

namespace varan {
namespace webrtc {

	namespace {

		constexpr const char* DEFAULT_PORT = "3478";
		constexpr const char* DEFAULT_TLS_PORT = "5349";

		// Учётные данные в URI: всё, кроме unreserved из RFC 3986, — %XX; webrtcbin раскодирует сам
		std::string escape_userinfo(const std::string& value) {
			std::string result;
			for (const unsigned char c : value) {
				if (std::isalnum(c) || c == '-' || c == '.' || c == '_' || c == '~') {
					result += static_cast<char>(c);
					continue;
				}
				char hex[4];
				std::snprintf(hex, sizeof(hex), "%%%02X", c);
				result += hex;
			}
			return result;
		}

		std::string text_field(const json::object& entry, const char* name) {
			const auto* value = entry.if_contains(name);
			return value && value->is_string() ? std::string(value->as_string()) : std::string();
		}

		// host[:port]; IPv6 — в квадратных скобках
		bool valid_endpoint(const std::string& value, bool& has_port) {
			if (value.empty()) return false;
			const bool bracketed = value.front() == '[';
			const auto close = bracketed ? value.find(']') : std::string::npos;
			if (bracketed && (close == std::string::npos || close == 1)) return false;

			const auto colon = bracketed
				? (close + 1 < value.size() ? close + 1 : std::string::npos)
				: value.find(':');
			if (colon != std::string::npos && value[colon] != ':') return false;

			const auto host = value.substr(0, colon);
			const auto host_ok = std::all_of(host.begin(), host.end(), [bracketed](unsigned char c) {
				return std::isalnum(c) || c == '.' || c == '-' || (bracketed && (c == '[' || c == ']' || c == ':'));
			});
			if (host.empty() || !host_ok) return false;

			has_port = colon != std::string::npos;
			if (!has_port) return true;
			const auto port = value.substr(colon + 1);
			if (port.empty() || port.size() > 5
				|| !std::all_of(port.begin(), port.end(), [](unsigned char c) { return std::isdigit(c); })) return false;
			const int number = std::stoi(port);
			return number >= 1 && number <= 65535;
		}

		// "stun:host:port", "turn:host:port?transport=udp" из RTCIceServer браузера — в URI webrtcbin
		std::optional<FIceServer> parse_url(
			const std::string& url,
			const std::string& username,
			const std::string& credential,
			std::string& error
		) {
			const auto colon = url.find(':');
			const auto scheme = colon == std::string::npos ? std::string() : url.substr(0, colon);
			if (scheme != "stun" && scheme != "turn" && scheme != "turns") {
				error = "unsupported ICE url <" + url + ">: expected stun:, turn: or turns:";
				return std::nullopt;
			}

			auto endpoint = url.substr(colon + 1);
			if (endpoint.rfind("//", 0) == 0) endpoint.erase(0, 2);

			std::string query;
			if (const auto mark = endpoint.find('?'); mark != std::string::npos) {
				query = endpoint.substr(mark);
				endpoint.erase(mark);
			}
			const bool stun = scheme == "stun";
			if (!query.empty() && (stun || (query != "?transport=udp" && query != "?transport=tcp"))) {
				error = "invalid ICE url <" + url + ">: only ?transport=udp|tcp is allowed and only for TURN";
				return std::nullopt;
			}

			bool has_port = false;
			if (!valid_endpoint(endpoint, has_port)) {
				error = "invalid ICE url <" + url + ">: expected host[:port]";
				return std::nullopt;
			}
			if (!has_port) endpoint += std::string(":") + (scheme == "turns" ? DEFAULT_TLS_PORT : DEFAULT_PORT);

			FIceServer server;
			server.turn = !stun;
			server.label = scheme + " " + endpoint + query;
			if (stun) {
				server.uri = "stun://" + endpoint;
				return server;
			}
			if (username.empty() || credential.empty()) {
				error = "TURN url <" + url + "> needs username and credential";
				return std::nullopt;
			}
			server.uri = scheme + "://" + escape_userinfo(username) + ":" + escape_userinfo(credential) + "@" + endpoint + query;
			return server;
		}

		std::string parse_list(const json::value& part, std::vector<FIceServer>& servers) {
			if (part.is_null()) return {};

			const auto* list = part.is_object() ? part.as_object().if_contains("ice_servers") : nullptr;
			if (!list || !list->is_array()) return "ice_servers must be an array";

			for (const auto& item : list->as_array()) {
				if (!item.is_object()) return "ICE server must be an object";
				const auto& entry = item.as_object();

				std::vector<std::string> urls;
				const auto* value = entry.if_contains("urls");
				if (value && value->is_string()) {
					urls.emplace_back(value->as_string());
				}
				else if (value && value->is_array()) {
					for (const auto& url : value->as_array()) {
						if (!url.is_string()) return "ICE server urls must be strings";
						urls.emplace_back(url.as_string());
					}
				}
				if (urls.empty()) return "ICE server has no urls";

				const auto username = text_field(entry, "username");
				const auto credential = text_field(entry, "credential");
				for (const auto& url : urls) {
					std::string error;
					auto server = parse_url(url, username, credential, error);
					if (!server) return error;
					servers.push_back(std::move(*server));
				}
			}
			return {};
		}

	} // namespace

	UIceServers::UIceServers(ULogger::ELoggerLevel level)
		: m_logger("WebRTC ICE", level)
	{}

	std::string UIceServers::apply(const json::value& part) {
		std::vector<FIceServer> servers;
		if (auto error = parse_list(part, servers); !error.empty()) return error;

		std::string summary;
		for (const auto& server : servers) {
			summary += (summary.empty() ? "" : ", ") + server.label;
		}
		{
			std::lock_guard lock(m_mutex);
			m_servers = std::move(servers);
		}
		m_logger.info(summary.empty()
			? "apply(): no ICE servers from master, sessions use built-in defaults"
			: "apply(): ICE servers from master for new sessions: " + summary);
		return {};
	}

	std::vector<FIceServer> UIceServers::snapshot() const {
		std::lock_guard lock(m_mutex);
		return m_servers;
	}

} // namespace webrtc
} // namespace varan
