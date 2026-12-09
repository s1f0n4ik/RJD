#include "gateway/core/timesource.h"

#include <boost/json/src.hpp>

#include <cstdio>
#include <cstdlib>
#include <vector>

#define CHECK(value) do { if (!(value)) { std::fprintf(stderr, "FAIL %d: %s\n", __LINE__, #value); std::exit(1); } } while (0)

namespace gw = varan::gateway;

// Поддельные часы платы: сейчас, признак NTP, переводы и отказ в правах
static std::int64_t g_now = 0;
static bool g_synced = false;
static bool g_allowed = true;
static std::vector<std::int64_t> g_sets;

static std::int64_t fake_now() { return g_now; }
static bool fake_synced() { return g_synced; }
static bool fake_set(std::int64_t unix_ms) {
    if (!g_allowed) {
        errno = EPERM;
        return false;
    }
    g_sets.push_back(unix_ms);
    g_now = unix_ms;
    return true;
}

int main() {
    // 09.12.2026 16:23:24 МСК — время шины; плата без интернета стоит на 07.12.2026 16:17 из fake-hwclock (−48 ч)
    const std::int64_t bus = 1796822604000;
    const std::int64_t behind = bus - 173170000;

    gw::UTimeSource time;
    time.set_system_clock(fake_now, fake_synced, fake_set);

    // Невыверенные часы отстают на двое суток: первое же время КРСПС переводит их
    g_now = behind;
    time.update_time(bus, "modbus");
    CHECK(g_sets.size() == 1 && g_sets[0] == bus);

    // Дальше часы идут за шиной: расхождение в пределах секунды не трогается
    g_now = bus + 500 - 900;
    time.update_time(bus + 500, "modbus");
    CHECK(g_sets.size() == 1);

    // Расхождение ровно на пороге не переводится, больше порога — переводится (и назад тоже)
    g_now = bus + 1000 + gw::UTimeSource::SYSTEM_CLOCK_SLACK_MS;
    time.update_time(bus + 1000, "can");
    CHECK(g_sets.size() == 1);
    g_now = bus + 2000 + gw::UTimeSource::SYSTEM_CLOCK_SLACK_MS + 1;
    time.update_time(bus + 2000, "can");
    CHECK(g_sets.size() == 2 && g_sets[1] == bus + 2000);

    // Часы выверены по NTP (есть интернет): шина их не трогает при любом расхождении
    g_synced = true;
    g_now = behind;
    time.update_time(bus + 3000, "modbus");
    CHECK(g_sets.size() == 2);
    g_synced = false;

    // Нет прав на часы: перевода нет, снимок /time всё равно идёт по шине, следующая попытка повторяется
    g_allowed = false;
    g_now = behind;
    time.update_time(bus + 4000, "modbus");
    time.update_time(bus + 4500, "modbus");
    CHECK(g_sets.size() == 2);
    const auto snap = time.snapshot();
    CHECK(snap.at("source").at("time").as_string() == "modbus");
    g_allowed = true;
    time.update_time(bus + 5000, "modbus");
    CHECK(g_sets.size() == 3 && g_sets[2] == bus + 5000);

    // Без функции перевода (не Linux) часы не трогаются
    time.set_system_clock(fake_now, fake_synced, nullptr);
    g_now = behind;
    time.update_time(bus + 6000, "can");
    CHECK(g_sets.size() == 3);

    // Прыжок времени шины считается как прежде: по монотонным часам, перевод системных его не меняет
    gw::UTimeSource jumps;
    jumps.set_system_clock(fake_now, fake_synced, fake_set);
    g_now = behind;
    CHECK(jumps.update_time(bus, "can") == 0);
    CHECK(std::llabs(jumps.update_time(bus + 10000, "can") - 10000) < 1000);

    std::printf("system-clock-check: OK\n");
    return 0;
}
