#pragma once

#include <cerrno>
#include <ctime>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <mutex>
#include <cstdint>

#if defined(__linux__)
#include <sys/timex.h>
#include <time.h>
#endif

#include <boost/json.hpp>

#include "gateway/utility/clock.h"
#include "gateway/utility/log.h"
#include "gateway/core/message.h"

namespace varan {
    namespace gateway {

        // Точка входа времени и GPS для остальных сервисов. Источник — стороннее
        // устройство (Садко) на шине CAN: модуль CAN зовёт update_time/update_gps
        // на каждое его сообщение. Пока по шине ничего не пришло, отдаются
        // серверные часы и заглушка координат.
        //
        // Время от Садко приходит с точностью до секунды раз в 0,5 с. Хранить его
        // как есть нельзя — между сообщениями оно стояло бы на месте, и два кадра
        // подряд получили бы одну метку. Поэтому запоминаем момент приёма по
        // монотонным часам и при выдаче добавляем то, что натикало с тех пор:
        // время остаётся временем Садко, но идёт непрерывно.
        //
        // Серверные часы бывают двух сортов: выверенные по NTP (источник "ntp",
        // время верное) и невыверенные (источник "server": после загрузки платы
        // без батарейки часов они идут от последнего сохранённого значения).
        //
        // Невыверенные часы платы встают по шине: без интернета плата после
        // включения отстаёт на дни (значение сохраняется только при штатном
        // выключении, а в образе — момент его сборки), а по системным часам
        // живут бэкенд, журналы и логи. Часы ядра общие для всех контейнеров,
        // шлюз запущен привилегированным. Выверенные по NTP часы точнее шины
        // (секунда) и не трогаются.
        //
        // По шине время идёт в UTC; наружу снимок отдаётся уже сдвинутым на
        // настроенный пользователем пояс — потребители (media-center, панель)
        // используют его как есть и о поясах не думают.
        //
        // snapshot_struct() — единый источник данных; snapshot() (REST) и gRPC
        // GetTime форматируют один и тот же снимок под свой транспорт.
        class UTimeSource {
        public:
            // Координаты считаются достоверными, только пока сообщения идут:
            // Садко шлёт их раз в 0,5 с, так что двухсекундная тишина — это уже
            // потеря связи, а не пауза.
            static constexpr std::int64_t GPS_STALE_MS = 2000;
            // Расхождение нового времени с ожидаемым, выше которого модуль пишет прыжок в лог
            static constexpr std::int64_t TIME_JUMP_MS = 2000;
            // Расхождение системных часов с шиной, выше которого невыверенные часы переводятся: время шины — до секунды
            static constexpr std::int64_t SYSTEM_CLOCK_SLACK_MS = 2000;

            // Системные часы для проверки: сейчас, выверены ли по NTP, перевод (nullptr — часы не переводятся)
            void set_system_clock(std::int64_t (*now)(), bool (*synced)(), bool (*set)(std::int64_t unix_ms)) {
                std::lock_guard<std::mutex> lock(m_system_mutex);
                m_system_now = now;
                m_system_synced = synced;
                m_system_set = set;
            }

            void set_tz_offset_min(int minutes) {
                std::lock_guard<std::mutex> lock(m_mutex);
                m_tz_offset_min = minutes;
            }

            int tz_offset_min() const {
                std::lock_guard<std::mutex> lock(m_mutex);
                return m_tz_offset_min;
            }

            // source — подпись источника в /time: "can" | "modbus"; возвращает прыжок: новое минус ожидаемое, 0 — первое значение
            std::int64_t update_time(std::int64_t unix_ms, const char* source = "can") {
                std::int64_t jump = 0;
                {
                    std::lock_guard<std::mutex> lock(m_mutex);
                    const std::int64_t mono = mono_ms();
                    jump = m_has_can_time ? unix_ms - (m_can_unix_ms + (mono - m_can_time_mono)) : 0;
                    m_can_unix_ms = unix_ms;
                    m_can_time_mono = mono;
                    m_has_can_time = true;
                    m_time_source = source;
                }
                align_system_clock(unix_ms, source);
                return jump;
            }

            // Прыжок для лога: величина, новое и ожидаемое время в UTC
            static std::string jump_text(std::int64_t unix_ms, std::int64_t jump) {
                char buf[24];
                std::snprintf(buf, sizeof(buf), "%+.1f s", jump / 1000.0);
                return std::string(buf) + ", new " + iso_with_offset(unix_ms, 0) + ", expected " +
                    iso_with_offset(unix_ms - jump, 0);
            }

            // stale_ms — тишина, после которой координаты недостоверны
            void update_gps(double lat, double lon, double speed, const char* source = "can",
                std::int64_t stale_ms = GPS_STALE_MS) {
                std::lock_guard<std::mutex> lock(m_mutex);
                m_lat = lat;
                m_lon = lon;
                m_speed = speed;
                m_gps_mono = mono_ms();
                m_has_can_gps = true;
                m_gps_source = source;
                m_gps_stale_ms = stale_ms;
            }

            FTimeGpsSnapshot snapshot_struct() const {
                std::lock_guard<std::mutex> lock(m_mutex);

                FTimeGpsSnapshot s;
                const std::int64_t utc_ms = m_has_can_time
                    ? m_can_unix_ms + (mono_ms() - m_can_time_mono)
                    : now_ms();
                s.unix_ms = utc_ms + static_cast<std::int64_t>(m_tz_offset_min) * 60000;
                s.tz_offset_min = m_tz_offset_min;
                s.can_time = m_has_can_time;
                s.ntp_time = !m_has_can_time && ntp_synced();

                if (m_has_can_gps) {
                    s.lat = m_lat;
                    s.lon = m_lon;
                    s.speed = m_speed;
                    s.alt = 0.0;      // Садко высоту не передаёт
                    s.sats = 0;       // и число спутников тоже
                    s.course = 0.0;
                    s.valid = (mono_ms() - m_gps_mono) <= m_gps_stale_ms;
                }
                // Шина молчит: координат нет, valid=false, поля нулевые
                return s;
            }

            boost::json::object snapshot() const {
                const FTimeGpsSnapshot s = snapshot_struct();

                // Источник времени берём из самого снимка — он единый для REST и gRPC
                std::string time_src = "server";
                std::string gps_src;
                std::int64_t gps_age = -1;
                {
                    std::lock_guard<std::mutex> lock(m_mutex);
                    if (s.can_time) {
                        time_src = m_time_source;
                    }
                    else if (s.ntp_time) {
                        time_src = "ntp";
                    }
                    gps_src = m_has_can_gps ? m_gps_source : "none";
                    if (m_has_can_gps) {
                        gps_age = mono_ms() - m_gps_mono;
                    }
                }

                boost::json::object gps;
                gps["lat"] = s.lat;
                gps["lon"] = s.lon;
                gps["alt"] = s.alt;
                gps["valid"] = s.valid;
                gps["sats"] = s.sats;
                gps["speed"] = s.speed;
                gps["course"] = s.course;
                if (gps_age >= 0) {
                    gps["age_ms"] = gps_age;
                }

                boost::json::object source;
                source["time"] = time_src;
                source["gps"] = gps_src;

                boost::json::object o;
                o["unix_ms"] = s.unix_ms;
                o["unix_s"] = s.unix_ms / 1000;
                o["tz_offset_min"] = s.tz_offset_min;
                o["iso"] = iso_with_offset(s.unix_ms, s.tz_offset_min);
                o["gps"] = std::move(gps);
                o["source"] = std::move(source);
                return o;
            }

        private:
            // Невыверенные часы платы — на время шины, если разошлись больше SYSTEM_CLOCK_SLACK_MS. После перевода ядро
            // ставит STA_UNSYNC: часы остаются невыверенными и дальше идут за шиной, пока их не выверит NTP
            void align_system_clock(std::int64_t unix_ms, const char* source) {
                std::lock_guard<std::mutex> lock(m_system_mutex);
                if (!m_system_set) return;
                const std::int64_t was = m_system_now();
                const std::int64_t shift = unix_ms - was;
                if (std::llabs(shift) <= SYSTEM_CLOCK_SLACK_MS || m_system_synced()) return;
                char by[24];
                std::snprintf(by, sizeof(by), "%+.1f s", shift / 1000.0);
                if (!m_system_set(unix_ms)) {
                    // Нет прав на часы — в лог один раз, попытки идут дальше
                    if (!m_system_failed) {
                        ULog::error("time", std::string("System clock not moved to ") + source + " time (" + by + "): " +
                            std::strerror(errno));
                    }
                    m_system_failed = true;
                    return;
                }
                m_system_failed = false;
                ULog::warn("time", std::string("System clock moved to ") + source + " time: " + by + ", new " +
                    iso_with_offset(unix_ms, 0) + ", was " + iso_with_offset(was, 0));
            }

#if defined(__linux__)
            // Перевод часов ядра; нужен CAP_SYS_TIME
            static bool set_system_ms(std::int64_t unix_ms) {
                timespec ts{};
                ts.tv_sec = static_cast<std::time_t>(unix_ms / 1000);
                ts.tv_nsec = static_cast<long>(unix_ms % 1000) * 1000000L;
                return clock_settime(CLOCK_REALTIME, &ts) == 0;
            }
#endif

            // Часы сервера выверены по NTP — тот же признак, что у timedatectl: ядро сняло STA_UNSYNC, ошибка меньше 16 с
            static bool ntp_synced() {
#if defined(__linux__)
                timex tx{};
                if (adjtimex(&tx) < 0) return false;
                return !(tx.status & STA_UNSYNC) && tx.maxerror < 16'000'000;
#else
                return false;
#endif
            }

            // ms уже сдвинуты на пояс — форматируем gmtime и дописываем офсет
            static std::string iso_with_offset(std::int64_t ms, int tz_offset_min) {
                const std::time_t t = static_cast<std::time_t>(ms / 1000);
                std::tm tm{};
#if defined(_WIN32)
                gmtime_s(&tm, &t);
#else
                gmtime_r(&t, &tm);
#endif
                char buf[32];
                std::strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%S", &tm);

                const int abs_min = tz_offset_min < 0 ? -tz_offset_min : tz_offset_min;
                char suffix[8];
                std::snprintf(suffix, sizeof(suffix), "%c%02d:%02d",
                    tz_offset_min < 0 ? '-' : '+', abs_min / 60, abs_min % 60);
                return std::string(buf) + suffix;
            }

        private:
            mutable std::mutex m_mutex;

            // Пояс выдачи, минуты от UTC. Дефолт — МСК; правится по REST
            int m_tz_offset_min = 180;

            bool m_has_can_time = false;
            std::int64_t m_can_unix_ms = 0;   // время из последнего сообщения Садко
            std::int64_t m_can_time_mono = 0; // монотонный момент его приёма

            bool m_has_can_gps = false;
            double m_lat = 0.0;
            double m_lon = 0.0;
            double m_speed = 0.0;
            std::int64_t m_gps_mono = 0;

            std::string m_time_source = "can";
            std::string m_gps_source = "can";
            std::int64_t m_gps_stale_ms = GPS_STALE_MS;

            // Системные часы: подменяются проверкой; вне Linux не переводятся
            std::mutex m_system_mutex;
            std::int64_t (*m_system_now)() = now_ms;
            bool (*m_system_synced)() = ntp_synced;
#if defined(__linux__)
            bool (*m_system_set)(std::int64_t) = set_system_ms;
#else
            bool (*m_system_set)(std::int64_t) = nullptr;
#endif
            bool m_system_failed = false;
        };

    } // namespace gateway
} // namespace varan
