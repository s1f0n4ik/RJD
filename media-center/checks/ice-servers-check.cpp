#include <boost/json/src.hpp>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <unistd.h>
#include <vector>

#include "core/machine-config.h"
#include "core/paths.h"
#include "webrtc/ice-servers.h"

namespace json = boost::json;
using namespace varan;

#define CHECK(value) do { if (!(value)) { std::fprintf(stderr, "FAIL %d: %s\n", __LINE__, #value); std::exit(1); } } while (0)

namespace {

    json::value part(const char* servers) {
        return json::parse(std::string("{\"ice_servers\": ") + servers + "}");
    }

    json::object package(const char* revision, json::object parts) {
        return {{"revision", revision}, {"parts", std::move(parts)}};
    }

}

int main() {
    webrtc::UIceServers ice(ULogger::ELoggerLevel::ERROR);

    // Пусто и null — адреса по умолчанию
    CHECK(ice.apply(json::value(nullptr)).empty() && ice.snapshot().empty());
    CHECK(ice.apply(part("[]")).empty() && ice.snapshot().empty());

    // Форма RTCIceServer: строка или массив urls, порт по умолчанию, учётные данные в %XX
    CHECK(ice.apply(part(R"([
        {"urls": "stun:stun.example"},
        {"urls": ["turn:turn.example:3478?transport=udp", "turns:turn.example"],
         "username": "1700000000:viewer", "credential": "p@ss/w:rd", "path": "direct"},
        {"urls": "turn:[2001:db8::1]:3478?transport=tcp", "username": "u", "credential": "c"}
    ])")).empty());
    auto servers = ice.snapshot();
    CHECK(servers.size() == 4);
    CHECK(!servers[0].turn && servers[0].uri == "stun://stun.example:3478");
    CHECK(servers[1].turn && servers[1].uri == "turn://1700000000%3Aviewer:p%40ss%2Fw%3Ard@turn.example:3478?transport=udp");
    CHECK(servers[2].uri == "turns://1700000000%3Aviewer:p%40ss%2Fw%3Ard@turn.example:5349");
    CHECK(servers[3].uri == "turn://u:c@[2001:db8::1]:3478?transport=tcp");
    CHECK(servers[1].label.find("viewer") == std::string::npos && servers[1].label.find("p%40") == std::string::npos);

    // Ошибка оставляет прежний список
    const std::vector<const char*> broken = {
        R"({"ice_servers": "turn:a"})",
        R"({"other": []})",
        R"({"ice_servers": [{"urls": []}]})",
        R"({"ice_servers": [{"urls": [1]}]})",
        R"({"ice_servers": [{"urls": "http://a"}]})",
        R"({"ice_servers": [{"urls": "turn:a"}]})",
        R"({"ice_servers": [{"urls": "stun:a?transport=udp"}]})",
        R"({"ice_servers": [{"urls": "turn:a?transport=sctp", "username": "u", "credential": "c"}]})",
        R"({"ice_servers": [{"urls": "stun:::1"}]})",
        R"({"ice_servers": [{"urls": "stun:a:70000"}]})",
        R"({"ice_servers": [{"urls": "stun:user@a"}]})",
    };
    for (const auto* text : broken) {
        CHECK(!ice.apply(json::parse(text)).empty());
        CHECK(ice.snapshot().size() == 4);
    }

    // Снимок не меняется, когда список заменяют
    const auto before = ice.snapshot();
    CHECK(ice.apply(part(R"([{"urls": "stun:other"}])")).empty());
    CHECK(before.size() == 4 && ice.snapshot().size() == 1);

    // Часть с EPartAbsence::RESET: пропажа из пакета — null; часть с KEEP не трогается
    char directory[] = "/tmp/ice-servers-check-XXXXXX";
    CHECK(mkdtemp(directory));
    const auto root = std::filesystem::path(directory);
    init_paths(root, root);
    UMachineConfig config(ULogger::ELoggerLevel::ERROR);
    int cameras = 0;
    std::vector<json::value> received;
    config.register_part("cameras", [&](const json::value&) { ++cameras; return std::string(); });
    config.register_part("webrtc", [&](const json::value& value) {
        received.push_back(value);
        return ice.apply(value);
    }, EPartAbsence::RESET);

    const auto turn = part(R"([{"urls": "turn:t:3478?transport=udp", "username": "u", "credential": "c"}])");
    CHECK(config.apply(package("r1", {{"cameras", json::object{}}, {"webrtc", turn}})).ok);
    CHECK(cameras == 1 && received.size() == 1 && ice.snapshot().size() == 1);

    CHECK(config.apply(package("r2", {{"cameras", json::object{}}})).ok);
    CHECK(cameras == 1 && received.size() == 2 && received.back().is_null() && ice.snapshot().empty());

    CHECK(config.apply(package("r3", {{"cameras", json::object{}}})).ok);
    CHECK(received.size() == 2);

    CHECK(config.apply(package("r4", {})).ok);
    CHECK(cameras == 1);

    // Неверная часть: пакет отклонён, ревизия и список прежние
    CHECK(!config.apply(package("r5", {{"webrtc", json::parse(R"({"ice_servers": [{"urls": "turn:t"}]})")}})).ok);
    CHECK(config.revision() == "r4" && ice.snapshot().empty());

    std::filesystem::remove_all(root);
    std::puts("ice-servers-check: OK");
    return 0;
}
