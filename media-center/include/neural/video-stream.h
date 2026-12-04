#pragma once

#include <algorithm>
#include <cmath>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <vector>

#include <boost/json.hpp>
#include <opencv2/core.hpp>

#include "neural/detection.h"

namespace varan {
	class USharedGLTextureWrapper;

namespace neural {

	enum class ETileFit { LETTERBOX, STRETCH };

	// Ячейка сетки видеопотока: камера, место в сетке, окно кадра и способ вписывания
	struct FStreamTile {
		std::string camera;
		int row = 0;
		int col = 0;
		int row_span = 1;
		int col_span = 1;
		// Окно кадра источника в долях [0..1]
		cv::Rect2f crop{ 0.f, 0.f, 1.f, 1.f };
		ETileFit fit = ETileFit::LETTERBOX;
	};

	// Многоугольник зоны каталога на кадре камеры, точки в долях кадра [0..1]
	struct FZonePolygon {
		int zone = 0;
		std::vector<cv::Point2f> points;
	};

	// Многоугольники зон камер одной конфигурации: камера → многоугольники
	using FCameraZones = std::map<std::string, std::vector<FZonePolygon>>;

	// Видеопоток: полотно размером с вход модели, собранное из тайлов камер
	struct FVideoStream {
		std::string id;
		std::string name;
		// Конфигурация из старого streams.json; только читается и переносится в слоты
		std::string legacy_config_id;
		// Размер полотна; слот ставится только с моделью такого входа
		int width = 640;
		int height = 640;
		int rows = 1;
		int cols = 1;
		// Веса дорожек; пустой вектор — все по единице
		std::vector<float> row_fr;
		std::vector<float> col_fr;
		std::vector<FStreamTile> tiles;
		// Зоны по конфигурациям: конфигурация → камера → многоугольники
		std::map<std::string, FCameraZones> zones;
	};

	enum class ETileState { OK, NO_CAMERA, STALLED };

	inline const char* tile_state_str(ETileState s) {
		switch (s) {
		case ETileState::OK: return "ok";
		case ETileState::NO_CAMERA: return "no_camera";
		case ETileState::STALLED: return "stalled";
		}
		return "unknown";
	}

	// Размещение тайла на полотне за конкретный тик: ячейка, область картинки и размер источника
	struct FTilePlacement {
		std::string camera;
		cv::Rect cell;
		// Область ячейки, занятая картинкой; при letterbox уже ячейки
		cv::Rect dst;
		cv::Rect2f crop{ 0.f, 0.f, 1.f, 1.f };
		int cam_w = 0;
		int cam_h = 0;
		ETileState state = ETileState::NO_CAMERA;
		// Смен кадра камеры в секунду на тиках сборщика
		float source_fps = 0.f;
		// Кадр камеры, из которого собран тайл на этом тике
		std::shared_ptr<USharedGLTextureWrapper> frame;
	};

	inline std::vector<std::string> stream_cameras(const FVideoStream& s) {
		std::vector<std::string> out;
		for (const auto& t : s.tiles)
			if (!t.camera.empty() && std::find(out.begin(), out.end(), t.camera) == out.end())
				out.push_back(t.camera);
		return out;
	}

	// allow_empty — редактор держит сетку без тайлов, пока оператор её заполняет
	inline bool is_valid_stream(const FVideoStream& s, std::string* err = nullptr, bool allow_empty = false) {
		auto fail = [&](const std::string& m) { if (err) *err = m; return false; };
		if (s.id.empty()) return fail("stream id is empty");
		if (s.width < 1 || s.height < 1) return fail("canvas size invalid");
		if (s.rows < 1 || s.cols < 1) return fail("grid dimensions invalid");
		if (!s.row_fr.empty() && (int)s.row_fr.size() != s.rows) return fail("row_fr size differs from rows");
		if (!s.col_fr.empty() && (int)s.col_fr.size() != s.cols) return fail("col_fr size differs from cols");
		for (float f : s.row_fr) if (!(f > 0.f)) return fail("row_fr must be positive");
		for (float f : s.col_fr) if (!(f > 0.f)) return fail("col_fr must be positive");
		if (s.tiles.empty()) return allow_empty ? true : fail("stream has no tiles");

		std::vector<char> used(static_cast<size_t>(s.rows) * s.cols, 0);
		for (const auto& t : s.tiles) {
			if (t.camera.empty()) return fail("empty camera in tile");
			if (t.row < 0 || t.col < 0 || t.row_span < 1 || t.col_span < 1
				|| t.row + t.row_span > s.rows || t.col + t.col_span > s.cols)
				return fail("tile outside grid: " + t.camera);
			for (int r = t.row; r < t.row + t.row_span; ++r)
				for (int c = t.col; c < t.col + t.col_span; ++c) {
					char& u = used[static_cast<size_t>(r) * s.cols + c];
					if (u) return fail("overlapping tiles at " + std::to_string(r) + "," + std::to_string(c));
					u = 1;
				}
			const auto& k = t.crop;
			if (k.x < 0.f || k.y < 0.f || k.width <= 0.f || k.height <= 0.f
				|| k.x + k.width > 1.0001f || k.y + k.height > 1.0001f)
				return fail("crop outside frame: " + t.camera);
		}
		for (size_t i = 0; i < s.tiles.size(); ++i)
			for (size_t j = i + 1; j < s.tiles.size(); ++j) {
				const auto& a = s.tiles[i];
				const auto& b = s.tiles[j];
				if (a.camera == b.camera && a.crop == b.crop)
					return fail("duplicate tile: " + a.camera);
			}
		for (const auto& [config, cameras] : s.zones)
			for (const auto& [camera, polygons] : cameras)
				for (const auto& z : polygons) {
					if (z.zone < 1) return fail("zone id must be positive: " + config + "/" + camera);
					if (z.points.size() < 3) return fail("zone polygon needs 3 points: " + config + "/" + camera);
					for (const auto& p : z.points)
						if (p.x < 0.f || p.y < 0.f || p.x > 1.0001f || p.y > 1.0001f)
							return fail("zone point outside frame: " + config + "/" + camera);
				}
		return true;
	}

	// Границы дорожек в пикселях по весам; последняя граница ровно size
	inline std::vector<int> track_edges(int size, int count, const std::vector<float>& fr) {
		std::vector<int> edges(count + 1, 0);
		float total = 0.f;
		for (int i = 0; i < count; ++i) total += fr.empty() ? 1.f : fr[i];
		float acc = 0.f;
		for (int i = 0; i < count; ++i) {
			acc += fr.empty() ? 1.f : fr[i];
			edges[i + 1] = static_cast<int>(std::lround(size * acc / total));
		}
		edges[count] = size;
		return edges;
	}

	// Ячейки тайлов на полотне без учёта источника
	inline std::vector<FTilePlacement> place_cells(const FVideoStream& s) {
		const auto xs = track_edges(s.width, s.cols, s.col_fr);
		const auto ys = track_edges(s.height, s.rows, s.row_fr);
		std::vector<FTilePlacement> out;
		out.reserve(s.tiles.size());
		for (const auto& t : s.tiles) {
			FTilePlacement p;
			p.camera = t.camera;
			p.crop = t.crop;
			const int x0 = xs[t.col], x1 = xs[t.col + t.col_span];
			const int y0 = ys[t.row], y1 = ys[t.row + t.row_span];
			p.cell = cv::Rect(x0, y0, x1 - x0, y1 - y0);
			p.dst = p.cell;
			out.push_back(std::move(p));
		}
		return out;
	}

	// Область картинки внутри ячейки для известного размера источника
	inline cv::Rect fit_rect(const cv::Rect& cell, const cv::Rect2f& crop, int cam_w, int cam_h, ETileFit fit) {
		if (fit == ETileFit::STRETCH || cam_w <= 0 || cam_h <= 0) return cell;
		const float src_w = crop.width * cam_w;
		const float src_h = crop.height * cam_h;
		if (src_w <= 0.f || src_h <= 0.f) return cell;
		const float scale = std::min(cell.width / src_w, cell.height / src_h);
		const int w = std::max(1, static_cast<int>(src_w * scale));
		const int h = std::max(1, static_cast<int>(src_h * scale));
		return cv::Rect(cell.x + (cell.width - w) / 2, cell.y + (cell.height - h) / 2, w, h);
	}

	// Рамка и контуры полотна - пиксели кадра камеры, с обрезкой по области тайла
	inline FDetection to_camera(const FTilePlacement& p, const FDetection& d) {
		FDetection out = d;
		const float sx = p.crop.width * p.cam_w / std::max(1, p.dst.width);
		const float sy = p.crop.height * p.cam_h / std::max(1, p.dst.height);
		const float ox = p.crop.x * p.cam_w;
		const float oy = p.crop.y * p.cam_h;
		const auto mx = [&](int v) { return static_cast<int>(std::lround(ox + (std::clamp(v, p.dst.x, p.dst.x + p.dst.width) - p.dst.x) * sx)); };
		const auto my = [&](int v) { return static_cast<int>(std::lround(oy + (std::clamp(v, p.dst.y, p.dst.y + p.dst.height) - p.dst.y) * sy)); };
		out.x1_coord = mx(d.x1_coord);
		out.x2_coord = mx(d.x2_coord);
		out.y1_coord = my(d.y1_coord);
		out.y2_coord = my(d.y2_coord);
		for (auto& polygon : out.polygons)
			for (auto& pt : polygon) pt = { mx(pt.x), my(pt.y) };
		return out;
	}

	// Рамка и контуры кадра камеры - пиксели полотна; за окном тайла уходят за его край
	inline FDetection to_canvas(const FTilePlacement& p, const FDetection& d) {
		FDetection out = d;
		const float sx = p.dst.width / std::max(1.f, p.crop.width * p.cam_w);
		const float sy = p.dst.height / std::max(1.f, p.crop.height * p.cam_h);
		const float ox = p.crop.x * p.cam_w;
		const float oy = p.crop.y * p.cam_h;
		const auto mx = [&](int v) { return static_cast<int>(std::lround(p.dst.x + (v - ox) * sx)); };
		const auto my = [&](int v) { return static_cast<int>(std::lround(p.dst.y + (v - oy) * sy)); };
		out.x1_coord = mx(d.x1_coord);
		out.x2_coord = mx(d.x2_coord);
		out.y1_coord = my(d.y1_coord);
		out.y2_coord = my(d.y2_coord);
		for (auto& polygon : out.polygons)
			for (auto& pt : polygon) pt = { mx(pt.x), my(pt.y) };
		return out;
	}

	// Точки зоны в долях кадра камеры - пиксели полотна; за окном тайла уходят за его край
	inline std::vector<cv::Point> zone_to_canvas(const FTilePlacement& p, const std::vector<cv::Point2f>& points) {
		std::vector<cv::Point> out;
		out.reserve(points.size());
		const float cw = std::max(1e-6f, p.crop.width);
		const float ch = std::max(1e-6f, p.crop.height);
		for (const auto& pt : points)
			out.emplace_back(static_cast<int>(std::lround(p.dst.x + (pt.x - p.crop.x) / cw * p.dst.width)),
				static_cast<int>(std::lround(p.dst.y + (pt.y - p.crop.y) / ch * p.dst.height)));
		return out;
	}

	// Размер рамки кадра камеры в пикселях полотна (входа сети): по тайлу камеры, в окне которого центр рамки,
	// иначе по первому её тайлу; камеры нет в тайлах — {0, 0}
	inline cv::Size net_size(const std::vector<FTilePlacement>& tiles, const std::string& camera, const FDetection& d) {
		const cv::Point2f c((d.x1_coord + d.x2_coord) / 2.f, (d.y1_coord + d.y2_coord) / 2.f);
		const FTilePlacement* tile = nullptr;
		for (const auto& p : tiles) {
			if (p.state != ETileState::OK || p.camera != camera) continue;
			const cv::Rect2f window(p.crop.x * p.cam_w, p.crop.y * p.cam_h, p.crop.width * p.cam_w, p.crop.height * p.cam_h);
			if (window.contains(c)) { tile = &p; break; }
			if (!tile) tile = &p;
		}
		if (!tile) return {};
		const float sx = tile->dst.width / std::max(1.f, tile->crop.width * tile->cam_w);
		const float sy = tile->dst.height / std::max(1.f, tile->crop.height * tile->cam_h);
		return { static_cast<int>(std::lround((d.x2_coord - d.x1_coord) * sx)), static_cast<int>(std::lround((d.y2_coord - d.y1_coord) * sy)) };
	}

	// Индекс тайла, которому принадлежит рамка: по центру внутри ячейки; -1 — пустая область
	inline int tile_of(const std::vector<FTilePlacement>& tiles, const FDetection& d) {
		const cv::Point c((d.x1_coord + d.x2_coord) / 2, (d.y1_coord + d.y2_coord) / 2);
		for (size_t i = 0; i < tiles.size(); ++i)
			if (tiles[i].state == ETileState::OK && tiles[i].cell.contains(c)) return static_cast<int>(i);
		return -1;
	}

	// Доля площади рамки внутри области картинки тайла
	inline float tile_share(const FTilePlacement& p, const FDetection& d) {
		const cv::Rect box(d.x1_coord, d.y1_coord, d.x2_coord - d.x1_coord, d.y2_coord - d.y1_coord);
		return box.area() > 0 ? static_cast<float>((box & p.dst).area()) / box.area() : 0.f;
	}

	inline const char* fit_str(ETileFit f) { return f == ETileFit::STRETCH ? "stretch" : "letterbox"; }

	inline boost::json::object serialize_stream(const FVideoStream& s) {
		boost::json::object o;
		o["id"] = s.id;
		o["name"] = s.name;
		o["width"] = s.width;
		o["height"] = s.height;
		o["rows"] = s.rows;
		o["cols"] = s.cols;
		boost::json::array rf, cf;
		for (float f : s.row_fr) rf.emplace_back(static_cast<double>(f));
		for (float f : s.col_fr) cf.emplace_back(static_cast<double>(f));
		o["row_fr"] = std::move(rf);
		o["col_fr"] = std::move(cf);
		boost::json::array tiles;
		for (const auto& t : s.tiles) {
			boost::json::object to;
			to["camera"] = t.camera;
			to["row"] = t.row;
			to["col"] = t.col;
			to["row_span"] = t.row_span;
			to["col_span"] = t.col_span;
			boost::json::array crop;
			crop.emplace_back(static_cast<double>(t.crop.x));
			crop.emplace_back(static_cast<double>(t.crop.y));
			crop.emplace_back(static_cast<double>(t.crop.width));
			crop.emplace_back(static_cast<double>(t.crop.height));
			to["crop"] = std::move(crop);
			to["fit"] = fit_str(t.fit);
			tiles.push_back(std::move(to));
		}
		o["tiles"] = std::move(tiles);
		boost::json::object zones;
		for (const auto& [config, cameras] : s.zones) {
			boost::json::object by_camera;
			for (const auto& [camera, polygons] : cameras) {
				boost::json::array list;
				for (const auto& z : polygons) {
					boost::json::array flat;
					for (const auto& p : z.points) {
						flat.emplace_back(std::round(p.x * 1e4) / 1e4);
						flat.emplace_back(std::round(p.y * 1e4) / 1e4);
					}
					boost::json::object zo;
					zo["zone"] = z.zone;
					zo["points"] = std::move(flat);
					list.push_back(std::move(zo));
				}
				by_camera[camera] = std::move(list);
			}
			zones[config] = std::move(by_camera);
		}
		o["zones"] = std::move(zones);
		return o;
	}

	inline std::vector<float> parse_fr(const boost::json::value* v) {
		std::vector<float> out;
		if (!v || !v->is_array()) return out;
		for (const auto& x : v->as_array())
			if (x.is_number()) out.push_back(static_cast<float>(x.to_number<double>()));
		return out;
	}

	// Разбор объекта видеопотока; id можно передать снаружи (ключ объекта в streams.json)
	inline FVideoStream parse_stream(const boost::json::value& v, const std::string& id = {}) {
		FVideoStream s;
		s.id = id;
		if (!v.is_object()) return s;
		const auto& o = v.as_object();
		if (auto* x = o.if_contains("id"); x && x->is_string() && s.id.empty()) s.id = x->as_string().c_str();
		if (auto* x = o.if_contains("name"); x && x->is_string()) s.name = x->as_string().c_str();
		if (auto* x = o.if_contains("config_id"); x && x->is_string()) s.legacy_config_id = x->as_string().c_str();
		if (auto* x = o.if_contains("width"); x && x->is_int64()) s.width = (int)x->as_int64();
		if (auto* x = o.if_contains("height"); x && x->is_int64()) s.height = (int)x->as_int64();
		if (auto* x = o.if_contains("rows"); x && x->is_int64()) s.rows = (int)x->as_int64();
		if (auto* x = o.if_contains("cols"); x && x->is_int64()) s.cols = (int)x->as_int64();
		s.row_fr = parse_fr(o.if_contains("row_fr"));
		s.col_fr = parse_fr(o.if_contains("col_fr"));
		if (auto* ts = o.if_contains("tiles"); ts && ts->is_array()) {
			for (const auto& tv : ts->as_array()) {
				if (!tv.is_object()) continue;
				const auto& to = tv.as_object();
				FStreamTile t;
				if (auto* c = to.if_contains("camera"); c && c->is_string()) t.camera = c->as_string().c_str();
				if (auto* x = to.if_contains("row"); x && x->is_int64()) t.row = (int)x->as_int64();
				if (auto* x = to.if_contains("col"); x && x->is_int64()) t.col = (int)x->as_int64();
				if (auto* x = to.if_contains("row_span"); x && x->is_int64()) t.row_span = (int)x->as_int64();
				if (auto* x = to.if_contains("col_span"); x && x->is_int64()) t.col_span = (int)x->as_int64();
				if (auto* c = to.if_contains("crop"); c && c->is_array() && c->as_array().size() == 4) {
					const auto& a = c->as_array();
					float f[4];
					bool ok = true;
					for (int i = 0; i < 4; ++i) {
						if (!a[i].is_number()) { ok = false; break; }
						f[i] = static_cast<float>(a[i].to_number<double>());
					}
					if (ok) t.crop = cv::Rect2f(f[0], f[1], f[2], f[3]);
				}
				if (auto* f = to.if_contains("fit"); f && f->is_string() && std::string(f->as_string().c_str()) == "stretch")
					t.fit = ETileFit::STRETCH;
				s.tiles.push_back(std::move(t));
			}
		}
		if (auto* zs = o.if_contains("zones"); zs && zs->is_object()) {
			for (const auto& [config, cv] : zs->as_object()) {
				if (!cv.is_object()) continue;
				auto& cameras = s.zones[std::string(config)];
				for (const auto& [camera, lv] : cv.as_object()) {
					if (!lv.is_array()) continue;
					auto& polygons = cameras[std::string(camera)];
					for (const auto& zv : lv.as_array()) {
						if (!zv.is_object()) continue;
						const auto& zo = zv.as_object();
						FZonePolygon z;
						if (auto* x = zo.if_contains("zone"); x && x->is_int64()) z.zone = static_cast<int>(x->as_int64());
						if (auto* pts = zo.if_contains("points"); pts && pts->is_array()) {
							const auto& a = pts->as_array();
							for (size_t i = 0; i + 1 < a.size(); i += 2)
								if (a[i].is_number() && a[i + 1].is_number())
									z.points.emplace_back(static_cast<float>(a[i].to_number<double>()), static_cast<float>(a[i + 1].to_number<double>()));
						}
						polygons.push_back(std::move(z));
					}
				}
			}
		}
		return s;
	}

	// Поток «камера как есть»: один тайл на всё полотно
	inline FVideoStream stream_from_camera(const std::string& id, const std::string& camera, int width, int height)
	{
		FVideoStream s;
		s.id = id;
		s.name = camera;
		s.width = width;
		s.height = height;
		FStreamTile t;
		t.camera = camera;
		s.tiles.push_back(std::move(t));
		return s;
	}

} // namespace neural
} // namespace varan
