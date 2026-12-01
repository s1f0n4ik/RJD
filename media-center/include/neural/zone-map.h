#pragma once

#include <algorithm>
#include <chrono>
#include <climits>
#include <cmath>
#include <vector>

#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>

#include "neural/detection.h"
#include "neural/utility.h"
#include "neural/video-stream.h"

namespace varan {
namespace neural {

	// Место зоны в каталоге с 1; 0 и неизвестная зона — ниже всех
	inline int zone_rank(const std::vector<FZoneInfo>& catalog, int zone) {
		for (size_t i = 0; i < catalog.size(); ++i)
			if (catalog[i].id == zone) return static_cast<int>(i) + 1;
		return INT_MAX;
	}

	// Зона, которую задаёт класс; nullptr — класс не зона
	inline const FZoneInfo* class_zone(const std::vector<FZoneInfo>& catalog, int class_id) {
		for (const auto& z : catalog)
			if (is_class_zone(z) && z.class_id == class_id) return &z;
		return nullptr;
	}

	// Многоугольники видеопотока без зон-классов: старые многоугольники таких зон не учитываются
	inline std::vector<FZonePolygon> drawn_polygons(const std::vector<FZoneInfo>& catalog, const std::vector<FZonePolygon>& polygons) {
		std::vector<FZonePolygon> out;
		for (const auto& p : polygons) {
			const auto z = std::find_if(catalog.begin(), catalog.end(), [&](const FZoneInfo& c) { return c.id == p.zone; });
			if (z != catalog.end() && !is_class_zone(*z)) out.push_back(p);
		}
		return out;
	}

	// Контуры детекций классов-зон кадра как многоугольники их зон, в долях кадра
	inline void append_class_zones(std::vector<FZonePolygon>& out, const std::vector<FZoneInfo>& catalog, const std::vector<FDetection>& dets, cv::Size frame) {
		if (frame.width <= 0 || frame.height <= 0) return;
		for (const auto& d : dets) {
			const auto* z = class_zone(catalog, d.class_id);
			if (!z) continue;
			for (const auto& polygon : d.polygons) {
				FZonePolygon p{ z->id, {} };
				p.points.reserve(polygon.size());
				for (const auto& pt : polygon)
					p.points.emplace_back(static_cast<float>(pt.x) / frame.width, static_cast<float>(pt.y) / frame.height);
				out.push_back(std::move(p));
			}
		}
	}

	// Растр зон одной камеры: маска каждой зоны в уменьшенном кадре и её интегральное изображение
	class UZoneMap {
	public:
		// Длинная сторона растра в клетках
		static constexpr int kRasterSide = 640;
		// Полоса у низа рамки для зон-классов: столько высоты рамки выше нижнего края и столько же ниже
		static constexpr double kFootShare = 0.1;

		UZoneMap() = default;

		// polygons — многоугольники этой камеры в долях кадра; frame — размер кадра камеры в пикселях
		UZoneMap(const std::vector<FZoneInfo>& catalog, const std::vector<FZonePolygon>& polygons, cv::Size frame)
			: m_frame(frame)
		{
			if (frame.width <= 0 || frame.height <= 0) return;
			m_scale = std::min(1.0, static_cast<double>(kRasterSide) / std::max(frame.width, frame.height));
			m_raster = cv::Size(std::max(1, static_cast<int>(std::lround(frame.width * m_scale))),
				std::max(1, static_cast<int>(std::lround(frame.height * m_scale))));
			for (const auto& z : catalog) {
				FLayer layer{ z.id, z.threshold, is_class_zone(z), cv::Mat::zeros(m_raster, CV_8U), {} };
				bool any = false;
				for (const auto& p : polygons) {
					if (p.zone != z.id || p.points.size() < 3) continue;
					std::vector<cv::Point> shape;
					shape.reserve(p.points.size());
					for (const auto& pt : p.points)
						shape.emplace_back(static_cast<int>(std::lround(pt.x * m_raster.width)), static_cast<int>(std::lround(pt.y * m_raster.height)));
					// По одному: перекрытие двух многоугольников не должно стать дырой
					cv::fillPoly(layer.mask, std::vector<std::vector<cv::Point>>{ std::move(shape) }, cv::Scalar(1));
					any = true;
				}
				if (!any) continue;
				cv::integral(layer.mask, layer.integral, CV_32S);
				m_layers.push_back(std::move(layer));
			}
		}

		bool empty() const { return m_layers.empty(); }
		const cv::Size& frame() const { return m_frame; }

		// Зона детекции в пикселях кадра камеры: первая по каталогу, прошедшая свой порог; 0 — вне зон.
		// Нарисованная зона — доля маски или рамки внутри неё; зона-класс — доля полосы у низа рамки:
		// объект сам закрывает собой полотно, а под ногами оно видно
		int zone_of(const FDetection& d) const {
			if (m_layers.empty()) return 0;
			const cv::Rect box = raster_rect(d.x1_coord, d.y1_coord, d.x2_coord, d.y2_coord);
			const double h = d.y2_coord - d.y1_coord;
			const cv::Rect foot = raster_rect(d.x1_coord, d.y2_coord - kFootShare * h, d.x2_coord, d.y2_coord + kFootShare * h);

			// Маска детекции в клетках рамки строится, когда нужна; пустая — считается по рамке
			cv::Mat shape;
			double shape_area = 0;
			bool shaped = false;

			for (const auto& l : m_layers) {
				double inside = 0, area = 0;
				if (l.foot) {
					if (foot.empty()) continue;
					inside = sum(l.integral, foot);
					area = foot.area();
				}
				else {
					if (box.empty()) continue;
					if (!shaped) {
						shape = mask_of(d, box);
						shape_area = shape.empty() ? 0 : cv::countNonZero(shape);
						shaped = true;
					}
					if (shape.empty()) {
						inside = sum(l.integral, box);
						area = box.area();
					}
					else {
						cv::Mat both;
						cv::bitwise_and(shape, l.mask(box), both);
						inside = cv::countNonZero(both);
						area = shape_area;
					}
				}
				if (l.threshold <= 0.f ? inside > 0 : inside >= l.threshold * area) return l.id;
			}
			return 0;
		}

	private:
		struct FLayer {
			int id;
			float threshold;
			// Зона-класс: попадание считается по полосе у низа рамки
			bool foot;
			cv::Mat mask;
			cv::Mat integral;
		};

		// Прямоугольник кадра камеры в клетках растра, не меньше клетки, обрезан растром
		cv::Rect raster_rect(double x1, double y1, double x2, double y2) const {
			const int rx1 = static_cast<int>(std::floor(x1 * m_scale));
			const int ry1 = static_cast<int>(std::floor(y1 * m_scale));
			const int rx2 = std::max(rx1 + 1, static_cast<int>(std::ceil(x2 * m_scale)));
			const int ry2 = std::max(ry1 + 1, static_cast<int>(std::ceil(y2 * m_scale)));
			return cv::Rect(cv::Point(rx1, ry1), cv::Point(rx2, ry2)) & cv::Rect(0, 0, m_raster.width, m_raster.height);
		}

		static double sum(const cv::Mat& s, const cv::Rect& r) {
			return s.at<int>(r.y + r.height, r.x + r.width) - s.at<int>(r.y, r.x + r.width)
				- s.at<int>(r.y + r.height, r.x) + s.at<int>(r.y, r.x);
		}

		// Маска детекции в клетках рамки; пустая — у детекции нет контура или он весь за рамкой
		cv::Mat mask_of(const FDetection& d, const cv::Rect& box) const {
			if (d.polygons.empty()) return {};
			std::vector<std::vector<cv::Point>> local;
			local.reserve(d.polygons.size());
			for (const auto& polygon : d.polygons) {
				std::vector<cv::Point> pts;
				pts.reserve(polygon.size());
				for (const auto& p : polygon)
					pts.emplace_back(static_cast<int>(std::lround(p.x * m_scale)) - box.x, static_cast<int>(std::lround(p.y * m_scale)) - box.y);
				local.push_back(std::move(pts));
			}
			cv::Mat shape = cv::Mat::zeros(box.size(), CV_8U);
			cv::fillPoly(shape, local, cv::Scalar(1));
			if (cv::countNonZero(shape) == 0) return {};
			return shape;
		}

		// В порядке каталога: первая выше всех
		std::vector<FLayer> m_layers;
		cv::Size m_frame;
		cv::Size m_raster;
		double m_scale = 1.0;
	};

	// Устойчивая зона трека
	struct FZoneTrack {
		int zone = 0;
		// Самая низкая из зон выше текущей в непрерывной серии кадров
		int run_zone = 0;
		int run_frames = 0;
		// Последний кадр, где трек был в зоне не ниже текущей
		std::chrono::steady_clock::time_point held;
	};

	enum class EZoneStep { SAME, UP, DOWN };

	// Шаг устойчивой зоны по сырой зоне измеренного кадра: вверх — enter_frames кадров подряд, вниз — leave_s секунд без зоны не ниже текущей
	inline EZoneStep step_zone(FZoneTrack& s, int raw, std::chrono::steady_clock::time_point at,
		const std::vector<FZoneInfo>& catalog, int enter_frames, float leave_s)
	{
		const int current = zone_rank(catalog, s.zone);
		const int rank = zone_rank(catalog, raw);
		if (rank < current) {
			s.held = at;
			if (s.run_frames == 0 || rank > zone_rank(catalog, s.run_zone)) s.run_zone = raw;
			if (++s.run_frames < enter_frames) return EZoneStep::SAME;
			s.zone = s.run_zone;
			s.run_frames = 0;
			return EZoneStep::UP;
		}
		s.run_frames = 0;
		if (rank == current) {
			s.held = at;
			return EZoneStep::SAME;
		}
		if (std::chrono::duration<float>(at - s.held).count() < leave_s) return EZoneStep::SAME;
		s.zone = raw;
		s.held = at;
		return EZoneStep::DOWN;
	}

} // namespace neural
} // namespace varan
