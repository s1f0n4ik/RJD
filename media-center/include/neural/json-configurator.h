#pragma once

#include <algorithm>
#include <vector>
#include <optional>

#include "tracker/tracking-types.h"
#include "tracker/tracker-registry.h"
#include "utility/json-reader.h"
#include "neural/utility.h"

namespace varan {
namespace neural {

	/*
		Конфигурация нейросети.

		{
			"<config_id>": {
				"name": "Имя",
				"fps": 25,
				"thresholds": { "nms": 0.45, "confidence": 0.5 },
				"model_path": "path/to/model.rknn",
				"tracker": {
					"type": "iou",    // Тип трекинга
					"iou_threshold": 0.5,  // Степень наложения, когда детекция попадает в трек
					"min_hits": 4,   // Сколько необходимо сопоставлений, чтобы трек стал Confirmed
					"max_lost": 8,   // Сколько дрпускается пропусков для одного трека
					"move_threshold": 0.1,  // Момент, когда разница в позиции превываешь данное значение
				},
				"classes": {
					"<class_id>": { "name", "server_id", "superclass", "color" }
				},
				"superclasses": {
					"<superclass_id>": { "name", "color" }
				}
			}
		}
	*/
	class UJsonNeuralConfiguration : public UJsonReaderBase {
	public:
		explicit UJsonNeuralConfiguration(ULogger* logger = nullptr): UJsonReaderBase(logger) {}

		// Список доступных конфигураций (id + name).
		boost::json::array list_configs() const {
			boost::json::array result;
			for (const auto& [key, val] : m_json) {
				if (!val.is_object()) continue;
				boost::json::object item;
				item["config_id"] = key;
				if (auto* n = val.as_object().if_contains("name"); n && n->is_string()) {
					item["name"] = *n;
				}
				result.push_back(std::move(item));
			}
			return result;
		}

		std::optional<FConfigInfo> load_config(const std::string& config_id) const {
			try {
				auto it = m_json.find(config_id);
				if (it == m_json.end() || !it->value().is_object()) {
					log_error("load_config(): <" + config_id + "> not found");
					return std::nullopt;
				}
				const auto& obj = it->value().as_object();

				FConfigInfo info;
				info.id = config_id;
				if (auto* v = obj.if_contains("name"); v && v->is_string())
					info.name = v->as_string().c_str();
				if (auto* v = obj.if_contains("model_path"); v && v->is_string())
					info.model_path = v->as_string().c_str();
				// Размер входа задаёт сама модель, из файла он больше не читается
				if (auto* v = obj.if_contains("fps"); v && v->is_int64())
					info.fps = static_cast<int>(v->as_int64());

				if (auto* t = obj.if_contains("thresholds"); t && t->is_object()) {
					const auto& to = t->as_object();
					if (auto* v = to.if_contains("nms"); v && v->is_number())
						info.thresholds.nms = static_cast<float>(v->to_number<double>());
					if (auto* v = to.if_contains("confidence"); v && v->is_number())
						info.thresholds.confidence = static_cast<float>(v->to_number<double>());
					if (auto* v = to.if_contains("require_mask"); v && v->is_bool())
						info.thresholds.require_mask = v->as_bool();
				}

				if (auto* sc = obj.if_contains("superclasses"); sc && sc->is_object()) {
					for (const auto& [key_str, sv] : sc->as_object()) {
						if (!sv.is_object()) continue;
						FSuperclass s;
						s.key = key_str;
						const auto& so = sv.as_object();
						if (auto* v = so.if_contains("name"); v && v->is_string())
							s.name = v->as_string().c_str();
						if (auto* v = so.if_contains("color"); v && v->is_string())
							s.color = v->as_string().c_str();
						info.superclasses.push_back(std::move(s));
					}
				}

				if (auto* zs = obj.if_contains("zones"); zs && zs->is_array()) {
					for (const auto& zv : zs->as_array()) {
						if (!zv.is_object()) continue;
						const auto& zo = zv.as_object();
						FZoneInfo z;
						if (auto* v = zo.if_contains("id"); v && v->is_int64()) z.id = static_cast<int>(v->as_int64());
						if (z.id < 1) continue;
						if (auto* v = zo.if_contains("name"); v && v->is_string()) z.name = v->as_string().c_str();
						if (auto* v = zo.if_contains("color"); v && v->is_string()) z.color = v->as_string().c_str();
						if (auto* v = zo.if_contains("threshold"); v && v->is_number())
							z.threshold = std::clamp(static_cast<float>(v->to_number<double>()), 0.f, 1.f);
						// Ключ класса строкой, как в "classes"
						if (auto* v = zo.if_contains("class"); v && v->is_string()) {
							try { z.class_id = std::stoi(std::string(v->as_string())); }
							catch (...) { z.class_id = -1; }
						}
						info.zones.push_back(std::move(z));
					}
				}
				if (auto* v = obj.if_contains("zone_enter_frames"); v && v->is_int64())
					info.zone_enter_frames = std::max(1, static_cast<int>(v->as_int64()));
				if (auto* v = obj.if_contains("zone_leave_s"); v && v->is_number())
					info.zone_leave_s = std::max(0.f, static_cast<float>(v->to_number<double>()));

				if (auto* cls = obj.if_contains("classes"); cls && cls->is_object()) {
					for (const auto& [key_str, cv] : cls->as_object()) {
						if (!cv.is_object()) continue;
						FClassInfo c;
						try { c.id = std::stoi(std::string(key_str)); }
						catch (...) { continue; }
						const auto& co = cv.as_object();
						if (auto* v = co.if_contains("name"); v && v->is_string())       c.name = v->as_string().c_str();
						if (auto* v = co.if_contains("server_id"); v && v->is_string()) c.server_id = v->as_string().c_str();
						if (auto* v = co.if_contains("superclass"); v && v->is_string()) c.superclass = v->as_string().c_str();
						if (auto* v = co.if_contains("color"); v && v->is_string())     c.color = v->as_string().c_str();
						info.classes.push_back(std::move(c));
					}
					std::sort(info.classes.begin(), info.classes.end(),
						[](const auto& a, const auto& b) { return a.id < b.id; });
				}

				// Класс зоны есть в конфигурации и не занят зоной выше; иначе зона остаётся рисуемой
				std::vector<int> taken;
				for (auto& z : info.zones) {
					if (!is_class_zone(z)) continue;
					const bool known = std::any_of(info.classes.begin(), info.classes.end(), [&](const FClassInfo& c) { return c.id == z.class_id; });
					const bool repeat = std::find(taken.begin(), taken.end(), z.class_id) != taken.end();
					if (known && !repeat) { taken.push_back(z.class_id); continue; }
					log_warn("load_config(): zone " + std::to_string(z.id) + " class " + std::to_string(z.class_id) + (known ? " is used by another zone" : " not found") + "; zone is drawn");
					z.class_id = -1;
				}

				if (auto* track_config = obj.if_contains("tracker"); track_config && track_config->is_object()) {
					auto track_object = track_config->as_object();
					if (auto* t = track_object.if_contains("type"); t && t->is_string()) {
						const std::string config_type = t->as_string().c_str();
						if (const auto* type = find_tracker_type(config_type)) {
							info.tracker_config = type->parse(track_object, info);
						}
						else {
							log_warn("load_config(): cannot load tracker config; type " + config_type + " doesn't implement!");
							info.tracker_config = nullptr;
						}
					}
					else {
						log_warn("load_config(): cannot load tracker config; no field with name type at tracker object!");
						info.tracker_config = nullptr;
					}
				}
				else {
					log_warn("load_config(): cannot load tracker config; loader will start without tracking detectionss!");
					info.tracker_config = nullptr;
				}

				return info;
			}
			catch (const std::exception& e) {
				log_error("load_config(): " + std::string(e.what()));
				return std::nullopt;
			}
		}

	protected:
		std::string class_tag() const override { return "UJsonNeuralConfiguration "; }

		const std::unordered_set<std::string>& allowed_fields() const override {
			static const std::unordered_set<std::string> fields = {
				"name", "model_path", "fps",
				"thresholds", "classes", "superclasses", "tracker", "model",
				"zones", "zone_enter_frames", "zone_leave_s"
			};
			return fields;
		}
	};

} // namespace neural
} // namespace varan