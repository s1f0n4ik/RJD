#include "gateway/core/iskra-integration.h"

#include <cstdio>
#include <cstdlib>

#define CHECK(value) do { if (!(value)) { std::fprintf(stderr, "FAIL %d: %s\n", __LINE__, #value); std::exit(1); } } while (0)

namespace gw = varan::gateway;

static std::vector<std::uint16_t> values(const std::vector<gw::FStateRegister>& regs) {
    std::vector<std::uint16_t> out;
    for (const auto& r : regs) {
        out.push_back(r.value);
    }
    return out;
}

int main() {
    // Ответ мастера /api/iskra/state: устройство 2 не в сети, мороз на первом, пароль у камеры 3; модель первого от 04.12.2026,
    // у второго модель без даты
    const auto body = boost::json::parse(R"({"data": {"overall": 2,
        "devices": [{"name": "Борт 1", "state": 1, "code": "ok", "text": "норма", "temperature": -5, "disk": 37,
                     "model_days": 9834, "model_text": "модель от 04.12.2026"},
                    {"name": "Борт 2", "state": 2, "code": "offline", "text": "не в сети", "temperature": 0, "disk": 0,
                     "model_days": 0, "model_text": "у модели нет даты"}],
        "cameras": [{"name": "Передняя дальняя", "camera_id": "c1", "state": 1, "code": "ok", "text": "норма"},
                    {"name": "Передняя ближняя", "camera_id": "c2", "state": 1, "code": "ok", "text": "норма"},
                    {"name": "Левая боковая", "camera_id": "c3", "state": 4, "code": "rtsp_auth", "text": "ошибка пароля"},
                    {"name": "Правая боковая", "camera_id": "", "state": 7, "code": "unassigned", "text": "не закреплена в профиле"}]}})");
    std::vector<gw::FStateRegister> regs;
    CHECK(gw::iskra_state::parse(body, regs));
    CHECK(regs.size() == gw::iskra_state::COUNT);
    CHECK(gw::iskra_state::COUNT == 13);
    CHECK((values(regs) == std::vector<std::uint16_t>{ 2, 1, 0xFFFB, 37, 2, 0, 0, 1, 1, 4, 7, 9834, 0 }));
    CHECK(regs[11].label == "устройство 1 · версия модели" && regs[11].ok && regs[11].reason[1] == "модель от 04.12.2026");
    CHECK(regs[12].label == "устройство 2 · версия модели" && !regs[12].ok && regs[12].reason[0] == "Борт 2");
    CHECK(regs[0].label == "общее" && !regs[0].ok && regs[0].code == "problems");
    CHECK(regs[2].label == "устройство 1 · температура, °C" && regs[2].ok && regs[2].reason[1] == "-5 °C");
    CHECK(!regs[5].ok && regs[5].reason[1] == "нет данных");
    CHECK(regs[9].label == "камера 3 · Левая боковая" && regs[9].code == "rtsp_auth");
    CHECK((regs[10].reason == std::vector<std::string>{ "—", "не закреплена в профиле" }));

    // Не та форма — не разобрано; молчание мастера — все нули с причиной
    CHECK(!gw::iskra_state::parse(boost::json::parse(R"({"data": {"overall": 1, "devices": [], "cameras": []}})"), regs));
    CHECK(!gw::iskra_state::parse(boost::json::parse("[]"), regs));
    const auto silent = gw::iskra_state::unpolled("HTTP 503");
    CHECK(silent.size() == gw::iskra_state::COUNT);
    CHECK((values(silent) == std::vector<std::uint16_t>(gw::iskra_state::COUNT, 0)));
    CHECK(silent[0].error == "HTTP 503" && silent[0].reason[0] == "мастер недоступен");
    CHECK(gw::iskra_state::unpolled("")[0].reason[0] == "не опрошено");
    std::puts("gateway iskra-state-check: OK");
}
