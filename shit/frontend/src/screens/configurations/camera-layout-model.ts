// Раскладка камер профиля: экраны на ленте, склейки между ними и то, что уходит мастеру обнаружений

export type SeamKind = 'gap' | 'overlap' | 'window';

// Прямоугольник экрана на ленте; свой, не из разрешения камеры — раскладке всё равно, какое оно
export interface LayoutScreen {
    x: number;
    y: number;
    w: number;
    h: number;
    flip?: boolean;
}

// Зона в долях кадра экрана
export interface Zone {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
}

export interface SeamSettings {
    on: boolean;
    time_s: number;
    // Рабочая зона, потянутая руками; действует, пока вид склейки тот же
    zones?: { kind: SeamKind; z: Record<string, Zone> };
}

// Склейка для мастера: зоны в долях кадра камеры как она его видит
export interface LayoutLink {
    a: string;
    b: string;
    kind: SeamKind;
    on: boolean;
    time_s: number;
    za: number[];
    zb: number[];
}

export interface CameraLayout {
    ring: boolean;
    ring_w: number;
    screens: Record<string, LayoutScreen>;
    seams: Record<string, SeamSettings>;
    links: LayoutLink[];
}

export interface Rect {
    x: number;
    y: number;
    w: number;
    h: number;
}

export interface Seam {
    key: string;
    kind: SeamKind;
    // У окна a — внешний экран
    a: string;
    b: string;
    // Сдвиг экрана b по кольцу
    kb: number;
    axis?: 'x' | 'y';
    zone: Record<string, Zone>;
    custom: boolean;
    on: boolean;
    time_s: number;
}

export const EMPTY_LAYOUT: CameraLayout = { ring: false, ring_w: 0, screens: {}, seams: {}, links: [] };
// Ширина ленты при «Вся лента» и высота холста в единицах
export const BAND_W = 1200;
export const BAND_H = 620;
export const SCREEN_W = 260;
// Зазор, который ещё стык; общая часть краёв соседей; доля площади окна; полоса стыка; наименьшая зона
const GAP_MAX = 100;
const MIN_SHARE = 0.2;
const WIN_SHARE = 0.9;
const EDGE = 0.14;
export const MIN_ZONE = 0.04;
// Зазор стыка, которым замыкается кольцо
const RING_GAP = 80;
export const DEFAULT_TIME_S = 3;

export const layoutOf = (value: unknown): CameraLayout => {
    const v = (value ?? {}) as Partial<CameraLayout>;
    return {
        ring: !!v.ring,
        ring_w: Number(v.ring_w) || 0,
        screens: v.screens ?? {},
        seams: v.seams ?? {},
        links: v.links ?? [],
    };
};

export const pairKey = (a: string, b: string) => [a, b].sort().join('|');
export const rectOf = (s: LayoutScreen, k = 0): Rect => ({ x: s.x + k, y: s.y, w: s.w, h: s.h });
const area = (r: Rect) => r.w * r.h;

export function inter(a: Rect, b: Rect): Rect | null {
    const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
    const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
    return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

export const toLocal = (R: Rect, r: Rect): Zone => ({ x0: (r.x - R.x) / R.w, y0: (r.y - R.y) / R.h, x1: (r.x + r.w - R.x) / R.w, y1: (r.y + r.h - R.y) / R.h });
export const fromLocal = (R: Rect, f: Zone): Rect => ({ x: R.x + f.x0 * R.w, y: R.y + f.y0 * R.h, w: (f.x1 - f.x0) * R.w, h: (f.y1 - f.y0) * R.h });

// Сдвиги кольца: для поиска соседей и для рисования копий
export const ringShifts = (l: CameraLayout) => (l.ring ? [-l.ring_w, 0, l.ring_w] : [0]);
export const drawShifts = (l: CameraLayout) => (l.ring ? [-l.ring_w, 0, l.ring_w, 2 * l.ring_w] : [0]);
export const wrapX = (l: CameraLayout, x: number) => (l.ring ? ((x % l.ring_w) + l.ring_w) % l.ring_w : x);

// Экраны камер профиля; экраны пропавших камер остаются в данных, но не участвуют
export function placedOf(l: CameraLayout, ids: string[]): [string, LayoutScreen][] {
    return ids.filter((id) => l.screens[id]).map((id) => [id, l.screens[id]]);
}

export function bounds(l: CameraLayout, ids: string[]): Rect {
    const rs = placedOf(l, ids).map(([, s]) => rectOf(s));
    if (!rs.length) return { x: 0, y: BAND_H / 3, w: BAND_W, h: BAND_H / 3 };
    const x0 = Math.min(...rs.map((r) => r.x)), y0 = Math.min(...rs.map((r) => r.y));
    return { x: x0, y: y0, w: Math.max(...rs.map((r) => r.x + r.w)) - x0, h: Math.max(...rs.map((r) => r.y + r.h)) - y0 };
}

type Relation = Omit<Seam, 'key' | 'custom' | 'on' | 'time_s' | 'zone'> & { z: Record<string, Zone> };

// Как связаны два экрана: окно, перекрытие, стык или никак
function relate(l: CameraLayout, ids: string[], a: string, b: string): Relation | null {
    const A = rectOf(l.screens[a]);
    let best: (Relation & { d: number }) | null = null;
    for (const k of ringShifts(l)) {
        const B = rectOf(l.screens[b], k);
        const i = inter(A, B);
        if (i) {
            if (area(i) >= WIN_SHARE * Math.min(area(A), area(B)))
                return area(A) >= area(B)
                    ? { kind: 'window', a, b, kb: k, z: { r: toLocal(A, B) } }
                    : { kind: 'window', a: b, b: a, kb: -k, z: { r: toLocal(rectOf(l.screens[b]), rectOf(l.screens[a], -k)) } };
            return { kind: 'overlap', a, b, kb: k, z: { r: toLocal(A, i) } };
        }
        const dx = Math.max(B.x - (A.x + A.w), A.x - (B.x + B.w));
        const dy = Math.max(B.y - (A.y + A.h), A.y - (B.y + B.h));
        let g: { d: number; axis: 'x' | 'y'; band: Rect; ra: Rect; rb: Rect } | null = null;
        if (dx >= 0 && dy < 0) {
            const y0 = Math.max(A.y, B.y), y1 = Math.min(A.y + A.h, B.y + B.h);
            if (y1 - y0 < MIN_SHARE * Math.min(A.h, B.h)) continue;
            const r = B.x > A.x;
            g = {
                d: dx, axis: 'x', band: { x: r ? A.x + A.w : B.x + B.w, y: y0, w: dx, h: y1 - y0 },
                ra: { x: r ? A.x + A.w * (1 - EDGE) : A.x, y: y0, w: A.w * EDGE, h: y1 - y0 },
                rb: { x: r ? B.x : B.x + B.w * (1 - EDGE), y: y0, w: B.w * EDGE, h: y1 - y0 },
            };
        } else if (dy >= 0 && dx < 0) {
            const x0 = Math.max(A.x, B.x), x1 = Math.min(A.x + A.w, B.x + B.w);
            if (x1 - x0 < MIN_SHARE * Math.min(A.w, B.w)) continue;
            const d = B.y > A.y;
            g = {
                d: dy, axis: 'y', band: { x: x0, y: d ? A.y + A.h : B.y + B.h, w: x1 - x0, h: dy },
                ra: { x: x0, y: d ? A.y + A.h * (1 - EDGE) : A.y, w: x1 - x0, h: A.h * EDGE },
                rb: { x: x0, y: d ? B.y : B.y + B.h * (1 - EDGE), w: x1 - x0, h: B.h * EDGE },
            };
        }
        if (!g || g.d > GAP_MAX || covered(l, ids, g.band, [a, b])) continue;
        if (!best || g.d < best.d) best = { kind: 'gap', a, b, kb: k, axis: g.axis, d: g.d, z: { ra: toLocal(A, g.ra), rb: toLocal(B, g.rb) } };
    }
    if (!best) return null;
    const { d: _d, ...relation } = best;
    return relation;
}

// Зазор закрыт третьим экраном: объект пройдёт через ту камеру
function covered(l: CameraLayout, ids: string[], r: Rect, skip: string[]): boolean {
    return placedOf(l, ids).some(([id, s]) => !skip.includes(id) && ringShifts(l).some((k) => {
        const i = inter(r, rectOf(s, k));
        return !!i && area(i) > 0.5 * area(r);
    }));
}

export function seamsOf(l: CameraLayout, ids: string[]): Seam[] {
    const list = placedOf(l, ids).map(([id]) => id);
    const out: Seam[] = [];
    for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
            const r = relate(l, ids, list[i], list[j]);
            if (!r) continue;
            const key = pairKey(r.a, r.b);
            const own = l.seams[key];
            const custom = !!own?.zones && own.zones.kind === r.kind;
            const { z, ...rest } = r;
            out.push({ ...rest, key, zone: custom ? own!.zones!.z : z, custom, on: own?.on ?? true, time_s: own?.time_s ?? DEFAULT_TIME_S });
        }
    return out;
}

// Зоны шва на ленте и пределы, за которые их не вытянуть
export function zoneRects(l: CameraLayout, t: Seam): { part: string; r: Rect; R: Rect; lim: Rect }[] {
    const RA = rectOf(l.screens[t.a]), RB = rectOf(l.screens[t.b], t.kb);
    if (t.kind === 'gap') return [
        { part: 'ra', r: fromLocal(RA, t.zone.ra), R: RA, lim: RA },
        { part: 'rb', r: fromLocal(RB, t.zone.rb), R: RB, lim: RB },
    ];
    return [{ part: 'r', r: fromLocal(RA, t.zone.r), R: RA, lim: t.kind === 'overlap' ? inter(RA, RB) ?? RA : RA }];
}

export function seamCenter(l: CameraLayout, t: Seam): [number, number] {
    const rs = zoneRects(l, t);
    if (t.kind === 'gap') {
        const [A, B] = [rs[0].r, rs[1].r];
        const mx = t.axis === 'x' ? (Math.min(A.x + A.w, B.x + B.w) + Math.max(A.x, B.x)) / 2 : (Math.max(A.x, B.x) + Math.min(A.x + A.w, B.x + B.w)) / 2;
        const my = t.axis === 'x' ? (Math.max(A.y, B.y) + Math.min(A.y + A.h, B.y + B.h)) / 2 : (Math.min(A.y + A.h, B.y + B.h) + Math.max(A.y, B.y)) / 2;
        return [mx, my];
    }
    const r = rs[0].r;
    return t.kind === 'window' ? [r.x + r.w / 2, r.y + r.h] : [r.x + r.w / 2, r.y + r.h / 2];
}

const clamp01 = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 10000) / 10000;
// Доли экрана → доли кадра: перевёрнутая камера видит кадр повёрнутым на 180°
function frameZone(f: Zone, flip?: boolean): number[] {
    const z = flip ? { x0: 1 - f.x1, x1: 1 - f.x0, y0: 1 - f.y1, y1: 1 - f.y0 } : f;
    return [clamp01(z.x0), clamp01(z.y0), clamp01(z.x1), clamp01(z.y1)];
}

// Склейки для мастера обнаружений
export function linksOf(l: CameraLayout, ids: string[]): LayoutLink[] {
    return seamsOf(l, ids).map((t) => {
        const A = l.screens[t.a], B = l.screens[t.b];
        const base = { a: t.a, b: t.b, kind: t.kind, on: t.on, time_s: t.time_s };
        if (t.kind === 'gap') return { ...base, za: frameZone(t.zone.ra, A.flip), zb: frameZone(t.zone.rb, B.flip) };
        if (t.kind === 'window') return { ...base, za: frameZone(t.zone.r, A.flip), zb: [0, 0, 1, 1] };
        const r = fromLocal(rectOf(A), t.zone.r);
        return { ...base, za: frameZone(t.zone.r, A.flip), zb: frameZone(toLocal(rectOf(B, t.kb), r), B.flip) };
    });
}

// Раскладка к записи: склейки пересчитаны, настройки исчезнувших склеек убраны
export function withLinks(l: CameraLayout, ids: string[]): CameraLayout {
    const keys = new Set(seamsOf(l, ids).map((t) => t.key));
    const seams = Object.fromEntries(Object.entries(l.seams).filter(([key]) => keys.has(key)));
    const next = { ...l, seams };
    return { ...next, links: linksOf(next, ids) };
}

// Самый длинный пустой участок кольца — шов замыкания
export function gapCut(l: CameraLayout, ids: string[]): number {
    const screens = placedOf(l, ids).map(([, s]) => s);
    const R = l.ring_w, step = 5, n = Math.max(1, Math.floor(R / step));
    const busy = Array.from({ length: n }, (_, i) => screens.some((s) => [0, R].some((k) => i * step + k >= s.x && i * step + k <= s.x + s.w)));
    let best = { len: 0, end: 0 }, run = 0;
    for (let i = 0; i < 2 * n; i++) {
        if (busy[i % n]) {
            run = 0;
            continue;
        }
        run++;
        if (run > best.len && run <= n) best = { len: run, end: i };
    }
    return wrapX(l, (best.end - best.len / 2) * step);
}

// Замкнуть: последний экран стыкуется с первым через RING_GAP
export function closeRing(l: CameraLayout, ids: string[]): CameraLayout {
    const b = bounds(l, ids);
    const screens = Object.fromEntries(Object.entries(l.screens).map(([id, s]) => [id, { ...s, x: s.x - b.x }]));
    return { ...l, screens, ring: true, ring_w: b.w + RING_GAP };
}

// Разомкнуть на шве замыкания
export function openRing(l: CameraLayout, ids: string[]): CameraLayout {
    const cut = gapCut(l, ids);
    const moved = Object.fromEntries(Object.entries(l.screens).map(([id, s]) => [id, s.x + s.w / 2 < cut ? { ...s, x: s.x + l.ring_w } : s]));
    const open = { ...l, screens: moved, ring: false, ring_w: 0 };
    const b = bounds(open, ids);
    return { ...open, screens: Object.fromEntries(Object.entries(moved).map(([id, s]) => [id, { ...s, x: s.x - b.x }])) };
}

export function defaultCx(l: CameraLayout, ids: string[]): number {
    if (!placedOf(l, ids).length) return BAND_W / 2;
    if (l.ring) return wrapX(l, gapCut(l, ids) + l.ring_w / 2);
    const b = bounds(l, ids);
    return b.x + b.w / 2;
}
