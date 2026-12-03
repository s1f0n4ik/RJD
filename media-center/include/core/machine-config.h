#pragma once

#include <boost/json.hpp>
#include <filesystem>
#include <functional>
#include <mutex>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "logger.h"

namespace varan {

	// Запись через tmp + fsync + rename + fsync каталога; пустая строка — успех
	std::string write_durable(const std::filesystem::path& path, const std::string& data);

	// sha256 содержимого файла в hex; пусто — файл не читается
	std::string sha256_file(const std::filesystem::path& path);

	// Файл из кэша мастера на место, если там другой; replaced — файл заменён; пустая строка — успех
	std::string place_asset(const std::filesystem::path& dst, const std::string& sha256, bool& replaced);

	// Итог захвата платы мастером: taken — плата под другим мастером; пустая error — успех
	struct FOwnerClaim {
		std::string error;
		bool taken = false;
	};

	// Применение части пакета мастера; пустая строка — успех, иначе причина отказа
	using CConfigPartApplier = std::function<std::string(const boost::json::value& part)>;

	struct FConfigApplyResult {
		bool ok = false;
		std::string error;
		std::vector<std::string> missing_assets;
	};

	// Что делает модуль, когда его часть пропала из нового пакета
	enum class EPartAbsence {
		KEEP,   // часть остаётся как была
		RESET   // applier получает null: модуль возвращается к умолчанию
	};

	// Конфигурация платы, присланная мастером пакетом с ревизией
	class UMachineConfig {
	public:
		explicit UMachineConfig(ULogger::ELoggerLevel level = ULogger::ELoggerLevel::INFO);

		// Части применяются в порядке регистрации
		void register_part(const std::string& name, CConfigPartApplier applier, EPartAbsence absence = EPartAbsence::KEEP);

		std::string revision() const;
		boost::json::object applied() const;

		// Commands and application are serialized by REST; startup finishes before REST accepts requests.
		boost::json::object hold_status() const;
		std::string set_hold(const boost::json::object& command);
		std::string check_command(const boost::json::object& command, bool starting) const;
		bool allows_start(const std::string& part) const;

		// Мастер-владелец платы: null — плата ничья и принимает команды любого мастера
		boost::json::value owner() const;
		// Захват мастером: ничья плата занимается, своя обновляет имя, чужая — только с force
		FOwnerClaim claim(const boost::json::object& command);
		std::string release(std::string_view master);
		// Команда мастера master допустима, если плата ничья или его; иначе причина отказа
		std::string check_master(std::string_view master) const;

		std::filesystem::path asset_path(const std::string& sha256) const;
		bool has_asset(const std::string& sha256) const;
		std::string put_asset(const std::string& sha256, const std::string& body);

		FConfigApplyResult apply(const boost::json::object& package);

	private:
		mutable std::mutex m_mutex;
		std::vector<std::pair<std::string, CConfigPartApplier>> m_parts;
		std::set<std::string> m_reset_parts;
		boost::json::object m_applied;
		boost::json::object m_hold;
		boost::json::value m_owner;
		ULogger m_logger;
	};

} // varan
