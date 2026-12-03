/**
 * Обнаружения технического зрения: типы и отрисовка рамок.
 *
 * Рамки приходят по сигналинг-WS сообщениями neural / neural_tracks и
 * рисуются клиентом поверх обычного потока камеры — в кадр они не врисованы
 * (в кадре они только у виртуального потока нейронки).
 */

import { getVideoContentRect } from './video-rect';

export interface Detection {
    id:          number;
    name:        string;
    color:       string;       // hex из конфига класса
    superclass:  string;
    confidence?: number;       // 0..1, опционально
    // rect: сервер шлёт либо массив [x1,y1,x2,y2], либо объект {x,y,w,h}
    rect: [number, number, number, number] | { x: number; y: number; w: number; h: number };
    /** Внешние контуры маски seg-модели: плоские [x1, y1, x2, y2, ...], нормированы к кадру */
    polygons?: number[][];
    /** Цвет метки источника; ставит клиент, когда слотов на камере больше одного */
    mark?: string;
}

export type TrackState = 'tentative' | 'confirmed' | 'lost';

/** Трек из neural_tracks (slot.cpp send_tracks). */
export interface Track {
    track_id:    number;
    class_id:    number;
    name:        string;
    color:       string;
    superclass:  string;
    confidence?: number;
    state:       TrackState;
    age?:        number;
    lost_frames?: number;
    rect: [number, number, number, number] | { x: number; y: number; w: number; h: number };
    /** Контуры только у найденного на этом кадре (lost_frames == 0) */
    polygons?: number[][];
    mark?: string;
}

/** Зона из класса на кадре (slot.cpp zones_json): маска класса цветом зоны каталога */
export interface FrameZone {
    id:       number;
    name:     string;
    color:    string;
    /** Внешние контуры маски: плоские [x1, y1, x2, y2, ...], нормированы к кадру */
    polygons: number[][];
}

const FONT_SIZE    = 12;
const FONT_FAMILY  = 'monospace';
const RECT_LINE_W  = 2;
const LABEL_PAD_H  = 2;
const LABEL_PAD_W  = 6;
const LABEL_OFFSET = -2;
const MARK_SIZE    = 6;
const FILL_ALPHA   = 0.28;
// Зона из класса: заливка как у нарисованных зон на плате, тонкий контур без подложки
const ZONE_ALPHA   = 0.2;
const ZONE_LINE_W  = 1.5;

const FALLBACK_COLORS = [
    '#f44336', '#e91e63', '#9c27b0', '#3f51b5',
    '#2196f3', '#00bcd4', '#4caf50', '#ff9800',
];

export function colorForId(id: number): string {
    return FALLBACK_COLORS[id % FALLBACK_COLORS.length];
}

// Метки источников: насыщенные и светлые, чтобы читаться на плашке любого класса
const SOURCE_MARKS = ['#ffffff', '#00e5ff', '#ffd400', '#ff4dd2', '#7cff4d', '#ff7a1a'];

// Цвет из хеша id: одинаков на всех экранах и после перезагрузки
export function markForSource(source: string): string {
    let hash = 0;
    for (let i = 0; i < source.length; i++) hash = (hash * 31 + source.charCodeAt(i)) | 0;
    return SOURCE_MARKS[Math.abs(hash) % SOURCE_MARKS.length];
}

/**
 * Рисует рамки поверх кадра. Канвас должен быть уже размечен под devicePixelRatio
 * и совпадать с элементом video. Координаты нормированы к кадру, а кадр при
 * object-fit: contain занимает не весь элемент — рамки кладутся в его прямоугольник.
 * Ничего не рисует, пока в видео нет кадра: иначе рамки повисают на чёрном.
 */
export function drawDetections(
    canvas: HTMLCanvasElement,
    video: HTMLVideoElement | null,
    detections: Detection[],
    tracks: Track[],
    zones: FrameZone[] = [],
): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return;
    if (detections.length === 0 && tracks.length === 0 && zones.length === 0) return;

    const frame = getVideoContentRect(video);
    if (!frame) return;

    const dpr = window.devicePixelRatio || 1;
    ctx.save();
    ctx.scale(dpr, dpr);

    const toPx = (rect: Detection['rect']): [number, number, number, number] => {
        const [nx1, ny1, nx2, ny2] = Array.isArray(rect)
            ? rect
            : [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h];
        const x1 = frame.x + nx1 * frame.width, y1 = frame.y + ny1 * frame.height;
        return [x1, y1, (nx2 - nx1) * frame.width, (ny2 - ny1) * frame.height];
    };

    const drawBox = (x1: number, y1: number, bw: number, bh: number, color: string, dashed: boolean) => {
        ctx.setLineDash(dashed ? [6, 4] : []);
        ctx.strokeStyle = 'rgba(0,0,0,0.5)';
        ctx.lineWidth = RECT_LINE_W + 1.5;
        ctx.strokeRect(x1, y1, bw, bh);
        ctx.strokeStyle = color;
        ctx.lineWidth = RECT_LINE_W;
        ctx.strokeRect(x1, y1, bw, bh);
        ctx.setLineDash([]);
    };

    // Контуры seg-модели: заливка цветом класса и обводка с подложкой, как у рамки
    const drawPolygons = (polygons: number[][], color: string, dashed: boolean) => {
        const path = new Path2D();
        for (const flat of polygons) {
            for (let i = 0; i + 1 < flat.length; i += 2) {
                const x = frame.x + flat[i] * frame.width, y = frame.y + flat[i + 1] * frame.height;
                if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
            }
            path.closePath();
        }
        ctx.globalAlpha = FILL_ALPHA;
        ctx.fillStyle = color;
        ctx.fill(path);
        ctx.globalAlpha = 1;
        ctx.setLineDash(dashed ? [6, 4] : []);
        ctx.strokeStyle = 'rgba(0,0,0,0.5)';
        ctx.lineWidth = RECT_LINE_W + 1.5;
        ctx.stroke(path);
        ctx.strokeStyle = color;
        ctx.lineWidth = RECT_LINE_W;
        ctx.stroke(path);
        ctx.setLineDash([]);
    };

    const drawLabel = (x1: number, y1: number, label: string, color: string, mark?: string) => {
        ctx.font = `bold ${FONT_SIZE}px ${FONT_FAMILY}`;
        const markW = mark ? MARK_SIZE + LABEL_PAD_W : 0;
        const lw = ctx.measureText(label).width + LABEL_PAD_W * 2 + markW;
        const lh = FONT_SIZE + LABEL_PAD_H * 2;
        const labelY = y1 - LABEL_OFFSET >= lh ? y1 - LABEL_OFFSET - lh : y1 + LABEL_OFFSET;
        ctx.fillStyle = color;
        ctx.fillRect(x1, labelY, lw, lh);
        if (mark) {
            const my = labelY + (lh - MARK_SIZE) / 2;
            ctx.fillStyle = 'rgba(0,0,0,0.6)';
            ctx.fillRect(x1 + LABEL_PAD_W - 1, my - 1, MARK_SIZE + 2, MARK_SIZE + 2);
            ctx.fillStyle = mark;
            ctx.fillRect(x1 + LABEL_PAD_W, my, MARK_SIZE, MARK_SIZE);
        }
        ctx.fillStyle = '#ffffff';
        ctx.textBaseline = 'top';
        ctx.textAlign = 'left';
        ctx.fillText(label, x1 + LABEL_PAD_W + markW, labelY + LABEL_PAD_H);
    };

    // Зоны из классов — под объектами: заливка и контур цветом зоны, без рамки и подписи
    for (const z of zones) {
        if (!Array.isArray(z.polygons) || !z.polygons.length) continue;
        const path = new Path2D();
        for (const flat of z.polygons) {
            for (let i = 0; i + 1 < flat.length; i += 2) {
                const x = frame.x + flat[i] * frame.width, y = frame.y + flat[i + 1] * frame.height;
                if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
            }
            path.closePath();
        }
        const color = z.color || colorForId(z.id);
        ctx.globalAlpha = ZONE_ALPHA;
        ctx.fillStyle = color;
        ctx.fill(path);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = color;
        ctx.lineWidth = ZONE_LINE_W;
        ctx.stroke(path);
    }

    for (const det of detections) {
        const [x1, y1, bw, bh] = toPx(det.rect);
        const color = det.color || colorForId(det.id);
        if (det.polygons?.length) drawPolygons(det.polygons, color, false);
        else drawBox(x1, y1, bw, bh, color, false);
        const conf = det.confidence != null ? ` ${Math.round(det.confidence * 100)}%` : '';
        drawLabel(x1, y1, (det.name || `class ${det.id}`) + conf, color, det.mark);
    }

    // tentative — пунктир без подписи, confirmed — сплошной с номером, lost — пунктир с меткой L; контур вместо рамки, если пришёл
    for (const t of tracks) {
        const [x1, y1, bw, bh] = toPx(t.rect);
        const color = t.color || colorForId(t.class_id);
        if (t.polygons?.length) drawPolygons(t.polygons, color, t.state !== 'confirmed');
        else drawBox(x1, y1, bw, bh, color, t.state !== 'confirmed');

        const clsName = t.name || `class ${t.class_id}`;
        const hasCurrent = (t.lost_frames ?? 0) === 0;
        const conf = hasCurrent && t.confidence != null ? ` ${Math.round(t.confidence * 100)}%` : '';

        if (t.state === 'confirmed') drawLabel(x1, y1, `${clsName} #${t.track_id}${conf}`, color, t.mark);
        else if (t.state === 'lost') drawLabel(x1, y1, `${clsName} L`, color, t.mark);
    }

    ctx.restore();
}
