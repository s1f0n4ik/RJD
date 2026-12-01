import { Fragment, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react';
import { Icon } from '../../app/Icons';
import { useSystem } from '../../app/SystemContext';
import { useDeviceClock } from '../../app/useDeviceClock';
import { lightestStream } from '../../mobile/CamerasScreen';
import { signalingWsUrl } from '../../services/devices';
import { wsUrl } from '../../utils/constants';
import { CellPlayer } from '../live/CellPlayer';
import { cameraToWallSource, faultOf } from '../live/sources';
import {
    BAND_H,
    BAND_W,
    MIN_ZONE,
    SCREEN_W,
    bounds,
    closeRing,
    defaultCx,
    drawShifts,
    gapCut,
    openRing,
    placedOf,
    rectOf,
    seamCenter,
    seamsOf,
    withLinks,
    wrapX,
    zoneRects,
    type CameraLayout,
    type LayoutScreen,
    type Rect,
    type Seam,
    type Zone,
} from './camera-layout-model';
import type { SaveState } from './MappingPage';
import '../surround/surround.css';
import '../surround/configurator.css';
import './camera-layout.css';

// Камера тех. зрения профиля на раскладке
export interface LayoutCamera {
    id: string;
    name: string;
    ip: string;
    // Цвет опознания и его подложка
    color: string;
    bg: string;
    // Пропорции нового экрана: ширина / высота кадра; нет в профиле — по живой камере
    aspect?: number;
    // Самый лёгкий смотрибельный поток, «640×480 · подпоток 2»; нет в профиле — по живой камере
    view: string;
}

const ZOOMS = [1, 1.4, 2, 2.8];
const SNAP = 12;
const KIND = { overlap: 'Перекрытие', gap: 'Стык', window: 'Окно' } as const;
const ARROW = { overlap: '↔', gap: '→', window: '⊃' } as const;
const OVERLAYS = { name: false, time: false, stats: false, sources: false };
const NOOP = () => undefined;

const plural = (v: number, one: string, few: string, many: string) =>
    v % 10 === 1 && v % 100 !== 11 ? one : v % 10 >= 2 && v % 10 <= 4 && (v % 100 < 10 || v % 100 >= 20) ? few : many;
const seamCount = (n: number) => `${n} ${plural(n, 'склейка', 'склейки', 'склеек')}`;
const points = (list: [number, number][]) => list.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

interface View extends Rect {
    scale: number;
}

type Drag =
    | { mode: 'pan'; x0: number; cx0: number; moved: boolean }
    | { mode: 'move'; id: string; k: number; dx: number; dy: number; view: View }
    | { mode: 'size'; id: string; k: number; view: View }
    | { mode: 'pin'; key: string; part: string; edge: string; k: number; view: View }
    | { mode: 'new'; id: string; view: View };

const SAVE_TEXT = (save: SaveState) =>
    save.state === 'saving' ? 'Сохранение…' : save.state === 'error' ? 'Не сохранено' : save.state === 'saved' ? 'Сохранено' : '';

// «Профили → Раскладка камер»: лента экранов, склейки швами прямо на ней, правка раскладки отдельным режимом
export function CameraLayoutPage({ layout, cameras, lock, save, onChange }: {
    layout: CameraLayout;
    cameras: LayoutCamera[];
    // Почему раскладку нельзя менять; пусто — можно
    lock: string;
    save: SaveState;
    onChange: (layout: CameraLayout) => void;
}) {
    const { cameras: liveCameras } = useSystem();
    const { unixMs } = useDeviceClock();
    const ids = useMemo(() => cameras.map((c) => c.id), [cameras]);
    // Чего нет в профиле, берётся у живой камеры: пропорции кадра и самый лёгкий поток
    const byId = useMemo(() => new Map(cameras.map((c) => {
        const live = liveCameras.find((x) => x.id === c.id);
        const streams = Object.values(live?.streams ?? {}).filter((x) => x.width > 0 && x.height > 0);
        const main = [...streams].sort((a, b) => b.width - a.width)[0];
        const key = live ? lightestStream(live) : undefined;
        const light = key ? live?.streams[key] : undefined;
        const view = c.view || (light ? `${light.width > 0 ? `${light.width}×${light.height} · ` : ''}подпоток ${light.substream}` : '');
        return [c.id, { ...c, aspect: c.aspect ?? (main ? main.width / main.height : undefined), view }];
    })), [cameras, liveCameras]);
    const editable = !lock;
    const hasCameras = cameras.length > 0;

    const [draft, setDraft] = useState<CameraLayout | null>(null);
    const [live, setLive] = useState<CameraLayout | null>(null);
    const [mode, setMode] = useState<'scheme' | 'video'>('scheme');
    const [side, setSide] = useState(true);
    const [sel, setSel] = useState<string | null>(null);
    const [seam, setSeam] = useState<string | null>(null);
    const [popNew, setPopNew] = useState(0);
    const [hover, setHover] = useState<string | null>(null);
    const [zoom, setZoom] = useState(1);
    const [cx, setCx] = useState<number | null>(null);
    const [box, setBox] = useState({ w: 0, h: 0 });
    const [dragging, setDragging] = useState(false);
    const zoomBefore = useRef(1);
    const stageRef = useRef<HTMLDivElement>(null);
    const topRef = useRef<SVGSVGElement>(null);
    const drag = useRef<Drag | null>(null);
    const popRef = useRef<HTMLDivElement>(null);

    const edit = draft !== null;
    const L = draft ?? live ?? layout;
    const placed = placedOf(L, ids);
    const seams = useMemo(() => (edit ? [] : seamsOf(L, ids)), [edit, L, ids]);

    useEffect(() => {
        const stage = stageRef.current;
        if (!stage) return;
        const observer = new ResizeObserver(() => setBox({ w: stage.clientWidth, h: stage.clientHeight }));
        observer.observe(stage);
        return () => observer.disconnect();
    }, [side, hasCameras]);

    // Видимая область: ширина по масштабу, высота по холсту; незамкнутая лента не уезжает за края
    const b = bounds(L, ids);
    const computeView = (): View => {
        const vw = BAND_W / ZOOMS[zoom];
        const vh = box.w > 0 && box.h > 0 ? (vw * box.h) / box.w : BAND_H;
        let center = cx ?? defaultCx(L, ids);
        if (!L.ring) center = Math.max(b.x, Math.min(b.x + b.w, center));
        return { x: center - vw / 2, y: b.y + b.h / 2 - vh / 2, w: vw, h: vh, scale: box.w > 0 ? box.w / vw : 1 };
    };
    const current = drag.current;
    const view = current && current.mode !== 'pan' ? current.view : computeView();
    const px = (v: number) => v / view.scale;
    const viewBox = `${view.x} ${view.y} ${view.w} ${view.h}`;
    const shifts = drawShifts(L);
    // Ближайшая к середине вида копия экрана на кольце
    const nearK = (x: number) => (L.ring ? Math.round((view.x + view.w / 2 - x) / L.ring_w) * L.ring_w : 0);

    const svgPoint = (clientX: number, clientY: number) => {
        const svg = topRef.current;
        const matrix = svg?.getScreenCTM();
        if (!svg || !matrix) return { x: 0, y: 0 };
        const point = svg.createSVGPoint();
        point.x = clientX;
        point.y = clientY;
        const p = point.matrixTransform(matrix.inverse());
        return { x: p.x, y: p.y };
    };

    const setScreens = (next: CameraLayout) => setDraft(next);
    const putScreen = (base: CameraLayout, id: string, screen: LayoutScreen | null): CameraLayout => {
        const screens = { ...base.screens };
        if (screen) screens[id] = screen;
        else delete screens[id];
        return { ...base, screens };
    };
    const newScreen = (camera: LayoutCamera, x?: number, y?: number): LayoutScreen => {
        const h = SCREEN_W / (camera.aspect || 4 / 3);
        return { x: Math.round(x ?? wrapX(L, (cx ?? defaultCx(L, ids)) - SCREEN_W / 2)), y: Math.round(y ?? b.y + b.h / 2 - h / 2), w: SCREEN_W, h: Math.round(h) };
    };

    // Притяжение краёв к соседям, в пикселях экрана
    const snap = (id: string, s: LayoutScreen, x: number, y: number): [number, number] => {
        let bx: number | null = null, by: number | null = null;
        const near = (best: number | null, d: number) => (Math.abs(d) < px(SNAP) && (best === null || Math.abs(d) < Math.abs(best)) ? d : best);
        const ks = L.ring ? [...shifts, -2 * L.ring_w] : [0];
        for (const [other, o] of placed) {
            if (other === id) continue;
            for (const k of ks) {
                const R = rectOf(o, k);
                for (const [m, t] of [[x, R.x + R.w], [x, R.x], [x + s.w, R.x], [x + s.w, R.x + R.w]]) bx = near(bx, t - m);
                for (const [m, t] of [[y, R.y + R.h], [y, R.y], [y + s.h, R.y], [y + s.h, R.y + R.h]]) by = near(by, t - m);
            }
        }
        return [x + (bx ?? 0), y + (by ?? 0)];
    };

    // Последнее состояние для обработчиков окна
    const latest = useRef({ L, view, ids, layout, live, draft, byId, onChange, snap, newScreen });
    latest.current = { L, view, ids, layout, live, draft, byId, onChange, snap, newScreen };

    useEffect(() => {
        const move = (e: PointerEvent) => {
            const d = drag.current;
            if (!d) return;
            const { L: l, view: v, snap: snapTo, newScreen: fresh } = latest.current;
            if (d.mode === 'pan') {
                d.moved ||= Math.abs(e.clientX - d.x0) > 3;
                setCx(wrapX(l, d.cx0 - (e.clientX - d.x0) / v.scale));
                return;
            }
            const p = svgPoint(e.clientX, e.clientY);
            if (d.mode === 'new') {
                const stage = stageRef.current?.getBoundingClientRect();
                const inside = !!stage && e.clientX >= stage.left && e.clientX <= stage.right && e.clientY >= stage.top && e.clientY <= stage.bottom;
                const camera = latest.current.byId.get(d.id);
                if (!camera) return;
                const base = latest.current.draft ?? l;
                if (!inside) {
                    setScreens(putScreen(base, d.id, null));
                    return;
                }
                const s = fresh(camera);
                setScreens(putScreen(base, d.id, { ...s, x: Math.round(wrapX(l, p.x - s.w / 2)), y: Math.round(p.y - s.h / 2) }));
                setSel(d.id);
                return;
            }
            if (d.mode === 'move' || d.mode === 'size') {
                const base = latest.current.draft;
                const s = base?.screens[d.id];
                if (!base || !s) return;
                if (d.mode === 'move') {
                    const [x, y] = snapTo(d.id, s, p.x + d.dx, p.y + d.dy);
                    setScreens(putScreen(base, d.id, { ...s, x: Math.round(wrapX(base, x)), y: Math.round(Math.max(-BAND_H, Math.min(2 * BAND_H, y))) }));
                } else {
                    const w = Math.round(Math.max(50, Math.min(560, p.x - (s.x + d.k))));
                    setScreens(putScreen(base, d.id, { ...s, w, h: Math.round((w * s.h) / s.w) }));
                }
                return;
            }
            const base = latest.current.live ?? latest.current.layout;
            const t = seamsOf(base, latest.current.ids).find((x) => x.key === d.key);
            if (!t) return;
            const z = zoneRects(base, t).find((x) => x.part === d.part);
            if (!z) return;
            const { R, lim } = z;
            const f: Zone = { ...t.zone[d.part] };
            const u = (p.x - d.k - R.x) / R.w, w = (p.y - R.y) / R.h;
            const lx0 = (lim.x - R.x) / R.w, lx1 = (lim.x + lim.w - R.x) / R.w, ly0 = (lim.y - R.y) / R.h, ly1 = (lim.y + lim.h - R.y) / R.h;
            if (d.edge === 'l') f.x0 = Math.max(lx0, Math.min(f.x1 - MIN_ZONE, u));
            if (d.edge === 'r') f.x1 = Math.min(lx1, Math.max(f.x0 + MIN_ZONE, u));
            if (d.edge === 't') f.y0 = Math.max(ly0, Math.min(f.y1 - MIN_ZONE, w));
            if (d.edge === 'b') f.y1 = Math.min(ly1, Math.max(f.y0 + MIN_ZONE, w));
            const own = base.seams[t.key] ?? { on: t.on, time_s: t.time_s };
            setLive({ ...base, seams: { ...base.seams, [t.key]: { ...own, zones: { kind: t.kind, z: { ...t.zone, [d.part]: f } } } } });
        };
        const up = () => {
            const d = drag.current;
            if (!d) return;
            drag.current = null;
            setDragging(false);
            if (d.mode === 'pan') {
                if (!d.moved) {
                    setSel(null);
                    setSeam(null);
                }
                return;
            }
            if (d.mode === 'pin') {
                const { live: next, ids: list, onChange: commit } = latest.current;
                if (next) commit(withLinks(next, list));
                setLive(null);
            }
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        return () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
        };
    }, []);

    // Колесо сдвигает ленту, с Ctrl — масштаб
    useEffect(() => {
        const stage = stageRef.current;
        if (!stage) return;
        const wheel = (e: WheelEvent) => {
            if (!(e.target as Element).closest('.rl-stage')) return;
            e.preventDefault();
            if (e.ctrlKey) {
                setZoom((z) => Math.max(0, Math.min(ZOOMS.length - 1, z + (e.deltaY < 0 ? 1 : -1))));
                return;
            }
            const { L: l, view: v } = latest.current;
            setCx(wrapX(l, v.x + v.w / 2 + (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) / v.scale));
        };
        stage.addEventListener('wheel', wheel, { passive: false });
        return () => stage.removeEventListener('wheel', wheel);
    }, [side, hasCameras]);

    const start = (e: ReactPointerEvent, next: Drag) => {
        e.preventDefault();
        e.stopPropagation();
        drag.current = next;
        setDragging(true);
    };
    const frozen = (): View => ({ ...view });

    // ── Действия ──
    const startEdit = () => {
        zoomBefore.current = zoom;
        setDraft(structuredClone(layout));
        setSeam(null);
        setSel(null);
        setZoom(0);
        setCx(null);
    };
    const finishEdit = (saveIt: boolean) => {
        if (saveIt && draft) onChange(withLinks(draft, ids));
        setDraft(null);
        setSel(null);
        setZoom(zoomBefore.current);
        setCx(null);
    };
    const changeSeam = (key: string, patch: Partial<{ on: boolean; time_s: number; zones: undefined }>) => {
        const t = seams.find((x) => x.key === key);
        if (!t) return;
        const own = layout.seams[key] ?? { on: t.on, time_s: t.time_s };
        const next = { ...own, ...patch };
        if ('zones' in patch) delete next.zones;
        onChange(withLinks({ ...layout, seams: { ...layout.seams, [key]: next } }, ids));
    };
    const pickSeam = (key: string | null) => {
        setSeam(key);
        if (key) setPopNew((n) => n + 1);
    };
    const pickCamera = (id: string) => {
        const next = sel === id ? null : id;
        setSel(next);
        setSeam(null);
        const s = L.screens[id];
        if (next && s && placed.some(([p]) => p === id)) setCx(wrapX(L, s.x + s.w / 2));
    };
    const place = (camera: LayoutCamera) => {
        if (!draft) return;
        setDraft(putScreen(draft, camera.id, newScreen(camera)));
        setSel(camera.id);
    };

    // ── Шов ──
    const seamSvg = (t: Seam) => {
        const rs = zoneRects(L, t);
        const on = seam === t.key, hot = hover === t.key;
        const dim = (seam || hover) && !on && !hot;
        const [cxs, cys] = seamCenter(L, t);
        const label = !t.on ? 'выкл.' : t.kind === 'gap' ? `до ${t.time_s} с` : t.kind === 'overlap' ? '↔' : `окно · до ${t.time_s} с`;
        const st = px(9), amp = px(7);
        let thread: ReactElement;
        if (t.kind === 'gap') {
            const [A, B] = [rs[0].r, rs[1].r];
            const list: [number, number][] = [];
            const gs = px(14);
            if (t.axis === 'x') {
                const left = A.x < B.x;
                let ax = left ? A.x + A.w : A.x, bx = left ? B.x : B.x + B.w;
                if (Math.abs(bx - ax) < 2 * amp) {
                    const m = (ax + bx) / 2, d = left ? 1 : -1;
                    ax = m - amp * d;
                    bx = m + amp * d;
                }
                for (let y = Math.max(A.y, B.y) + st, i = 0; y <= Math.min(A.y + A.h, B.y + B.h) - st; y += gs, i++) list.push([i % 2 ? bx : ax, y]);
            } else {
                const up = A.y < B.y;
                let ay = up ? A.y + A.h : A.y, by = up ? B.y : B.y + B.h;
                if (Math.abs(by - ay) < 2 * amp) {
                    const m = (ay + by) / 2, d = up ? 1 : -1;
                    ay = m - amp * d;
                    by = m + amp * d;
                }
                for (let x = Math.max(A.x, B.x) + st, i = 0; x <= Math.min(A.x + A.w, B.x + B.w) - st; x += gs, i++) list.push([x, i % 2 ? by : ay]);
            }
            thread = <polyline className="rl-thread" points={points(list)} />;
        } else if (t.kind === 'overlap') {
            const r = rs[0].r, mid = r.x + r.w / 2, a = Math.min(amp, r.w / 3);
            const list: [number, number][] = [];
            for (let y = r.y + st, i = 0; y <= r.y + r.h - st; y += st, i++) list.push([mid + (i % 2 ? a : -a), y]);
            thread = <polyline className="rl-thread" points={points(list)} />;
        } else {
            const r = rs[0].r;
            thread = <rect className="rl-thread is-frame" x={r.x} y={r.y} width={r.w} height={r.h} rx={px(3)} style={{ strokeDasharray: `${px(1)} ${px(7)}` }} />;
        }
        const pw = px(label.length * 7.4 + 18), ph = px(22);
        return (
            <g
                key={t.key}
                className={`rl-seam is-${t.kind}${on ? ' is-sel' : ''}${hot ? ' is-hot' : ''}${dim ? ' is-dim' : ''}${t.on ? '' : ' is-off'}`}
                onPointerEnter={() => setHover(t.key)}
                onPointerLeave={() => setHover((h) => (h === t.key ? null : h))}
                onPointerDown={(e) => {
                    e.stopPropagation();
                    pickSeam(seam === t.key ? null : t.key);
                }}
            >
                {rs.map((z) => (
                    <rect key={z.part} className="rl-zone" x={z.r.x} y={z.r.y} width={z.r.w} height={z.r.h} rx={px(2)} style={{ strokeDasharray: `${px(3)} ${px(3)}` }} />
                ))}
                {thread}
                <g className="rl-pill">
                    <rect x={cxs - pw / 2} y={cys - ph / 2} width={pw} height={ph} rx={ph / 2} />
                    <text x={cxs} y={cys + px(4.5)} textAnchor="middle" fontSize={px(12.5)}>{label}</text>
                </g>
                {editable && rs.map((z) => {
                    const r = z.r, l = px(28), th = px(7);
                    const edges: [string, number, number, 'v' | 'h'][] = [
                        ['l', r.x, r.y + r.h / 2, 'v'], ['r', r.x + r.w, r.y + r.h / 2, 'v'], ['t', r.x + r.w / 2, r.y, 'h'], ['b', r.x + r.w / 2, r.y + r.h, 'h'],
                    ];
                    return edges.map(([edge, x, y, o]) => (
                        <rect
                            key={`${z.part}-${edge}`}
                            className={`rl-pin is-${o}`}
                            x={o === 'v' ? x - th / 2 : x - l / 2}
                            y={o === 'v' ? y - l / 2 : y - th / 2}
                            width={o === 'v' ? th : l}
                            height={o === 'v' ? l : th}
                            rx={th / 2}
                            onPointerDown={(e) => {
                                const g = (e.currentTarget.closest('g[data-k]') as SVGGElement | null)?.dataset.k;
                                if (seam !== t.key) pickSeam(t.key);
                                start(e, { mode: 'pin', key: t.key, part: z.part, edge, k: Number(g ?? 0), view: frozen() });
                            }}
                        >
                            <title>Потяните, чтобы изменить рабочую зону</title>
                        </rect>
                    ));
                })}
            </g>
        );
    };

    // ── Экран камеры: верхний слой — подписи, рамка, инструменты ──
    const tileTop = (id: string, s: LayoutScreen, k: number) => {
        const camera = byId.get(id);
        if (!camera) return null;
        const r = rectOf(s, k);
        const picked = sel === id;
        const wide = r.w * view.scale > 240;
        const capW = Math.min(r.w - px(12), px(camera.name.length * 7.6 + 26));
        return (
            <g key={`${id}:${k}`} className={`rl-tile${picked ? (edit ? ' is-sel' : ' is-focus') : ''}`} style={{ ['--c' as string]: camera.color }}>
                <rect
                    className="rl-tile-hit"
                    x={r.x}
                    y={r.y}
                    width={r.w}
                    height={r.h}
                    onPointerDown={(e) => {
                        if (!edit) {
                            e.stopPropagation();
                            setSel(picked ? null : id);
                            setSeam(null);
                            return;
                        }
                        if (!editable) return;
                        const p = svgPoint(e.clientX, e.clientY);
                        setSel(id);
                        start(e, { mode: 'move', id, k, dx: s.x + k - p.x, dy: s.y - p.y, view: frozen() });
                    }}
                />
                {mode === 'scheme' && (
                    <text className="rl-tile-res" x={r.x + r.w / 2} y={r.y + r.h / 2 + px(4)} textAnchor="middle" fontSize={px(11.5)}>
                        {camera.view || camera.ip}
                    </text>
                )}
                <rect className="rl-tile-edge" x={r.x} y={r.y} width={r.w} height={r.h} rx={px(3)} />
                <g className="rl-tile-cap">
                    <rect x={r.x + px(6)} y={r.y + px(6)} width={capW} height={px(23)} rx={px(5)} />
                    <circle cx={r.x + px(16)} cy={r.y + px(17.5)} r={px(3.5)} />
                    <text x={r.x + px(24)} y={r.y + px(22)} fontSize={px(13)}>{camera.name}</text>
                </g>
                {mode === 'video' && camera.view && (
                    <text className="rl-tile-live" x={r.x + r.w - px(8)} y={r.y + r.h - px(9)} textAnchor="end" fontSize={px(11)}>
                        {wide || !camera.view.includes('×') ? camera.view : camera.view.split(' · ')[0]}
                    </text>
                )}
                {s.flip && (
                    <text className="rl-tile-flip" x={r.x + px(8)} y={r.y + r.h - px(9)} fontSize={px(11)}>{wide ? '↻ перевёрнута' : '↻'}</text>
                )}
                {edit && picked && editable && (
                    <>
                        <g className="rl-tool" onPointerDown={(e) => e.stopPropagation()} onClick={() => draft && setDraft(putScreen(draft, id, { ...s, flip: !s.flip }))}>
                            <rect x={r.x + r.w - px(62)} y={r.y + px(8)} width={px(26)} height={px(26)} rx={px(6)} />
                            <text x={r.x + r.w - px(49)} y={r.y + px(26)} textAnchor="middle" fontSize={px(15)}>↻</text>
                            <title>Камера перевёрнута</title>
                        </g>
                        <g className="rl-tool" onPointerDown={(e) => e.stopPropagation()} onClick={() => { if (draft) setDraft(putScreen(draft, id, null)); setSel(null); }}>
                            <rect x={r.x + r.w - px(32)} y={r.y + px(8)} width={px(26)} height={px(26)} rx={px(6)} />
                            <text x={r.x + r.w - px(19)} y={r.y + px(26)} textAnchor="middle" fontSize={px(15)}>×</text>
                            <title>Убрать с раскладки</title>
                        </g>
                        <circle
                            className="rl-grip"
                            cx={r.x + r.w}
                            cy={r.y + r.h}
                            r={px(8)}
                            onPointerDown={(e) => start(e, { mode: 'size', id, k, view: frozen() })}
                        >
                            <title>Размер экрана</title>
                        </circle>
                    </>
                )}
            </g>
        );
    };

    // Кнопка кольца в правке: замкнуть под правым экраном, разомкнуть у шва замыкания
    const ringButton = () => {
        if (!edit || !editable || placed.length < 2) return null;
        const pill = (x: number, y: number, text: string, open: boolean) => {
            const w = px(text.length * 7.4 + 18), h = px(22);
            return (
                <g className={`rl-ringbtn${open ? ' is-open' : ''}`} onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => { if (draft) { setDraft(open ? openRing(draft, ids) : closeRing(draft, ids)); if (open) setCx(null); } }}>
                    <rect x={x - w / 2} y={y - h / 2} width={w} height={h} rx={h / 2} />
                    <text x={x} y={y + px(4.5)} textAnchor="middle" fontSize={px(12.5)}>{text}</text>
                </g>
            );
        };
        if (!L.ring) {
            const last = placed.map(([, s]) => rectOf(s)).sort((p, q) => q.x + q.w - (p.x + p.w))[0];
            const text = '⟲ Замкнуть в кольцо';
            return pill(last.x + last.w - px(text.length * 7.4 + 18) / 2, last.y + last.h + px(26), text, false);
        }
        const text = 'Разомкнуть здесь', w = px(text.length * 7.4 + 18);
        const cut = gapCut(L, ids);
        const x = Math.max(view.x + w / 2 + px(10), Math.min(view.x + view.w - w / 2 - px(10), cut + nearK(cut)));
        return pill(x, b.y + b.h + px(26), text, true);
    };

    // ── Видео: самый лёгкий поток в каждом экране; плееры не пересоздаются при сдвиге ленты ──
    const videoCells = () =>
        [...placed]
            .sort((p, q) => q[1].w * q[1].h - p[1].w * p[1].h)
            .map(([id, s]) => {
                const k = nearK(s.x + s.w / 2);
                const style = { left: (s.x + k - view.x) * view.scale, top: (s.y - view.y) * view.scale, width: s.w * view.scale, height: s.h * view.scale };
                const camera = liveCameras.find((c) => c.id === id);
                const source = camera ? cameraToWallSource(camera) : null;
                const key = camera ? lightestStream(camera) : undefined;
                return (
                    <div key={id} className="rl-vid" style={style}>
                        {camera && source && !source.offline && source.viewStreams.length > 0 ? (
                            <CellPlayer
                                cameraId={id}
                                cameraName={camera.display_name || id}
                                signalingUrl={source.deviceId ? signalingWsUrl(source.deviceId, `/client/${id}`) : wsUrl(`/signaling/client/${id}`)}
                                streamKey={key}
                                fault={faultOf(source, key)}
                                canDetect={false}
                                canCorrect={false}
                                corrected={false}
                                onCorrectedChange={NOOP}
                                showDetections={false}
                                onDetectionsChange={NOOP}
                                overlays={OVERLAYS}
                                deviceTimeMs={unixMs}
                                collectStats={false}
                                controls="none"
                            />
                        ) : (
                            <span className="rl-vid-none">{camera && source?.offline ? 'устройство не в сети' : 'нет видео'}</span>
                        )}
                    </div>
                );
            });

    // ── Карта всей ленты ──
    const map = () => {
        if (!placed.length) return null;
        const y0 = b.y - 20, y1 = b.y + b.h + 20;
        const [sx0, sw] = L.ring ? [0, L.ring_w] : [b.x - 40, b.w + 80];
        const vx = L.ring ? wrapX(L, view.x) : view.x;
        return (
            <div className="hud hud-bl rl-map" title="Вся раскладка — нажмите, чтобы перейти">
                <svg
                    viewBox={`${sx0} ${y0} ${sw} ${y1 - y0}`}
                    preserveAspectRatio="none"
                    onPointerDown={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        setCx(sx0 + ((e.clientX - r.left) / r.width) * sw);
                    }}
                >
                    {placed.map(([id, s]) => (L.ring ? [0, -L.ring_w] : [0]).map((k) => {
                        const r = rectOf(s, k);
                        return <rect key={`${id}:${k}`} x={r.x} y={r.y} width={r.w} height={r.h} style={{ fill: byId.get(id)?.color }} />;
                    }))}
                    {seams.map((t) => {
                        const m = wrapX(L, seamCenter(L, t)[0]);
                        return <line key={t.key} className={`rl-map-seam${t.on ? '' : ' is-off'}`} x1={m} y1={y0} x2={m} y2={y1} />;
                    })}
                    {(L.ring ? [vx, vx - L.ring_w] : [vx]).map((x) => (
                        <rect key={x} className="rl-map-view" x={x} y={y0} width={view.w} height={y1 - y0} />
                    ))}
                </svg>
            </div>
        );
    };

    // ── Карточка шва у его ярлыка ──
    const picked = seam && !edit ? seams.find((t) => t.key === seam) : undefined;
    const popStyle = (() => {
        if (!picked) return undefined;
        let [x, y] = seamCenter(L, picked);
        x += nearK(x);
        const sx = (x - view.x) * view.scale, sy = (y - view.y) * view.scale;
        const pw = 290, ph = popRef.current?.offsetHeight ?? 150;
        return {
            left: Math.max(8, Math.min(box.w - pw - 8, sx - pw / 2)),
            top: sy + 22 + ph < box.h - 8 ? sy + 22 : Math.max(8, sy - 22 - ph),
        };
    })();

    const camsButton = !side && (
        <>
            <span className="hud-sep" />
            <button type="button" className="hud-btn" data-tip="Показать список камер" onClick={() => setSide(true)}>
                <Icon name="cam" size={14} />Камеры <span className="hud-n">{cameras.length}</span>
            </button>
        </>
    );
    const saveText = SAVE_TEXT(save);

    // ── Панель «Камеры» по мотиву конфигуратора 360 ──
    const camRow = (camera: LayoutCamera) => {
        const on = placed.some(([id]) => id === camera.id);
        const open = sel === camera.id;
        const mine = on ? seams.filter((t) => t.a === camera.id || t.b === camera.id) : [];
        const grab = edit && !on && editable;
        const s = L.screens[camera.id];
        return (
            <div key={camera.id} className={`camrow${open ? ' is-open' : ''}${on ? '' : ' is-out'}`} style={{ ['--cam' as string]: camera.color }}>
                <div
                    className={`zrow${open ? ' is-sel' : ''}${grab ? ' is-grab' : ''}`}
                    onClick={(e) => { if (!(e.target as Element).closest('button')) pickCamera(camera.id); }}
                    onPointerDown={(e) => {
                        if (!grab || (e.target as Element).closest('button')) return;
                        start(e, { mode: 'new', id: camera.id, view: frozen() });
                    }}
                >
                    <span className="cam-icon" style={{ background: camera.bg, color: camera.color }}><Icon name="cam" size={12} /></span>
                    <span className="nm"><b>{camera.name}</b><i>{camera.ip || camera.id}</i></span>
                    {on && !edit && <span className="key">{mine.length ? seamCount(mine.length) : 'без склеек'}</span>}
                    {edit && editable && (on ? (
                        <button className="icon-btn x" aria-label="Убрать с раскладки" data-tip="Убрать с раскладки"
                            onClick={() => { if (draft) setDraft(putScreen(draft, camera.id, null)); setSel(null); }}>
                            <Icon name="x" size={12} />
                        </button>
                    ) : (
                        <button className="icon-btn rl-add" aria-label="Поставить на раскладку" data-tip="Поставить на раскладку · или перетащите на холст" onClick={() => place(camera)}>
                            <Icon name="plus" size={12} />
                        </button>
                    ))}
                </div>
                <div className="camrow-edit">
                    <div className="camrow-edit-in rl-open">
                        <div className="rl-kv"><span>Видео</span><b>{camera.view || 'нет смотрибельного потока'}</b></div>
                        {on && !edit && (
                            <div className="rl-kv">
                                <span>Склейки</span>
                                {mine.length ? (
                                    <div className="rl-chips">
                                        {mine.map((t) => (
                                            <button key={t.key} type="button" className={`rl-chip${seam === t.key ? ' is-on' : ''}${t.on ? '' : ' is-off'}`}
                                                onClick={() => {
                                                    const next = seam === t.key ? null : t.key;
                                                    pickSeam(next);
                                                    if (next) setCx(wrapX(L, seamCenter(L, t)[0]));
                                                }}>
                                                <b>{ARROW[t.kind]}</b>{byId.get(t.a === camera.id ? t.b : t.a)?.name}<em>{t.kind === 'overlap' ? '' : `до ${t.time_s} с`}</em>
                                            </button>
                                        ))}
                                    </div>
                                ) : (
                                    <b className="rl-muted">нет — экран ни с кем не соприкасается</b>
                                )}
                            </div>
                        )}
                        {edit && on && editable && s ? (
                            <button type="button" role="switch" className={`sw${s.flip ? ' is-on' : ''}`} aria-checked={!!s.flip}
                                onClick={() => draft && setDraft(putScreen(draft, camera.id, { ...s, flip: !s.flip }))}>
                                <i />Кадр перевёрнут
                            </button>
                        ) : s?.flip && on ? (
                            <div className="rl-kv"><span>Кадр</span><b>перевёрнут</b></div>
                        ) : null}
                    </div>
                </div>
            </div>
        );
    };
    const full = cameras.map((c) => byId.get(c.id) ?? c);
    const onList = full.filter((c) => placed.some(([id]) => id === c.id));
    const offList = full.filter((c) => !placed.some(([id]) => id === c.id));

    if (!cameras.length)
        return (
            <div className="lb-empty lb-empty-stage">
                <Icon name="cam" size={40} />
                <h2>В профиле нет камер технического зрения</h2>
                <p>Раскладка нужна камерам, которые обрабатывает нейросеть. Добавьте камеры в профиль и поставьте их в видеопотоки слотов.</p>
            </div>
        );

    const empty = !edit && !placed.length;
    return (
        <div className={`rl sv-conf${edit ? ' is-edit' : ''}${mode === 'video' ? ' is-video' : ''}${dragging ? ' is-dragging' : ''}`}>
            <div className="rl-stage-wrap" ref={stageRef}>
                {empty ? (
                    <div className="rl-empty">
                        <div className="hud hud-card">
                            <Icon name="layers" size={28} />
                            <b>Камеры ещё не разложены</b>
                            <span>Разложите экраны камер так, как камеры видят мир друг относительно друга. Из раскладки получатся склейки — места, где объект переходит из камеры в камеру. Пока раскладки нет, объекты склеиваются только внутри своей камеры.</span>
                            {editable && <button type="button" className="hud-btn is-acc" onClick={startEdit}><Icon name="pen" size={14} />Разложить камеры</button>}
                        </div>
                    </div>
                ) : (
                    <>
                        <svg className="rl-stage rl-base" viewBox={viewBox} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
                            <defs>
                                <pattern id="rl-dots" x="0" y="0" width={px(24)} height={px(24)} patternUnits="userSpaceOnUse">
                                    <circle cx={px(1)} cy={px(1)} r={px(1)} />
                                </pattern>
                            </defs>
                            <rect
                                className="rl-floor"
                                x={view.x - BAND_W}
                                y={view.y - BAND_H}
                                width={view.w + 2 * BAND_W}
                                height={view.h + 2 * BAND_H}
                                onPointerDown={(e) => start(e, { mode: 'pan', x0: e.clientX, cx0: view.x + view.w / 2, moved: false })}
                            />
                            <rect className="rl-dots" x={view.x - BAND_W} y={view.y - BAND_H} width={view.w + 2 * BAND_W} height={view.h + 2 * BAND_H} />
                            {mode === 'scheme' && shifts.map((k) => placed.map(([id, s]) => {
                                const r = rectOf(s, k);
                                return <rect key={`${id}:${k}`} className="rl-tile-b" x={r.x} y={r.y} width={r.w} height={r.h} rx={px(3)} />;
                            }))}
                        </svg>
                        {mode === 'video' && <div className="rl-video">{videoCells()}</div>}
                        <svg ref={topRef} className="rl-stage rl-top" viewBox={viewBox} preserveAspectRatio="xMidYMid meet" aria-label="Раскладка камер">
                            {shifts.map((k) => (
                                <Fragment key={k}>
                                    {[...placed].sort((p, q) => q[1].w * q[1].h - p[1].w * p[1].h).map(([id, s]) => tileTop(id, s, k))}
                                </Fragment>
                            ))}
                            {!edit && shifts.map((k) => (
                                <g key={k} data-k={k} transform={`translate(${k} 0)`}>{seams.map(seamSvg)}</g>
                            ))}
                            {ringButton()}
                        </svg>
                        <div className="hud hud-tl">
                            <div className="hud-seg" role="group" aria-label="Что показывать на экранах">
                                <button type="button" className={mode === 'scheme' ? 'is-on' : ''} onClick={() => setMode('scheme')}>Схема</button>
                                <button type="button" className={mode === 'video' ? 'is-on' : ''} onClick={() => setMode('video')}><Icon name="play" size={12} />Видео</button>
                            </div>
                            {!edit && (
                                <>
                                    <span className="hud-sep" />
                                    <span className="hud-t">{seams.length ? seamCount(seams.length) : 'склеек нет'}{L.ring ? ' · кольцо' : ''}</span>
                                </>
                            )}
                        </div>
                        {edit ? (
                            <div className="hud hud-tr hud-edit">
                                <span className="hud-dot" />
                                <span className="hud-t"><b>Правка раскладки</b></span>
                                <button type="button" className="hud-btn" onClick={() => finishEdit(false)}>Отмена</button>
                                <button type="button" className="hud-btn is-acc" onClick={() => finishEdit(true)}><Icon name="check" size={14} />Сохранить</button>
                                {camsButton}
                            </div>
                        ) : (
                            <div className="hud hud-tr">
                                {saveText && (
                                    <>
                                        <span className={`hud-t${save.state === 'error' ? ' is-err' : save.state === 'saved' ? ' is-ok' : ''}`} data-tip={save.state === 'error' ? save.error : undefined}>
                                            {save.state === 'saved' && <Icon name="check" size={14} />}{saveText}
                                        </span>
                                        <span className="hud-sep" />
                                    </>
                                )}
                                {editable ? (
                                    <button type="button" className="hud-btn" onClick={startEdit}><Icon name="pen" size={14} />Изменить раскладку</button>
                                ) : (
                                    <span className="hud-t" data-tip={lock}><Icon name="lock" size={14} />Только просмотр</span>
                                )}
                                {camsButton}
                            </div>
                        )}
                        {map()}
                        <div className="hud hud-br" role="group" aria-label="Масштаб">
                            <button type="button" className="hud-ic" aria-label="Мельче" data-tip="Мельче" disabled={zoom === 0} onClick={() => setZoom((z) => Math.max(0, z - 1))}>
                                <Icon name="minus" size={14} />
                            </button>
                            <span className="hud-t num">{Math.round(ZOOMS[zoom] * 100)} %</span>
                            <button type="button" className="hud-ic" aria-label="Крупнее" data-tip="Крупнее" disabled={zoom === ZOOMS.length - 1}
                                onClick={() => setZoom((z) => Math.min(ZOOMS.length - 1, z + 1))}>
                                <Icon name="plus" size={14} />
                            </button>
                            <span className="hud-sep" />
                            <button type="button" className="hud-btn" data-tip="Показать всю раскладку" onClick={() => { setZoom(0); setCx(null); }}>Вся лента</button>
                        </div>
                        {picked && (
                            <div key={popNew} ref={popRef} className="rl-pop is-new" style={popStyle} role="dialog" aria-label="Склейка">
                                <div className="rl-pop-h">
                                    <span className="rl-kind">{KIND[picked.kind]}</span>
                                    <button type="button" className="icon-btn rl-pop-x" aria-label="Закрыть" onClick={() => setSeam(null)}><Icon name="x" size={14} /></button>
                                </div>
                                <div className="rl-pop-pair">
                                    <span><i style={{ ['--c' as string]: byId.get(picked.a)?.color }} />{byId.get(picked.a)?.name}</span>
                                    <em>{ARROW[picked.kind]}</em>
                                    <span><i style={{ ['--c' as string]: byId.get(picked.b)?.color }} />{byId.get(picked.b)?.name}</span>
                                </div>
                                <div className="rl-pop-row">
                                    <button type="button" role="switch" className={`sw${picked.on ? ' is-on' : ''}`} aria-checked={picked.on} disabled={!editable}
                                        onClick={() => changeSeam(picked.key, { on: !picked.on })}>
                                        <i />Склеивать
                                    </button>
                                    {picked.kind === 'overlap' ? (
                                        <span className="rl-pop-t">видят одновременно</span>
                                    ) : (
                                        <label className="rl-pop-time" data-tip="Сколько ждать появления объекта во второй камере после ухода из первой">
                                            <span>ждать до</span>
                                            <span className="rl-pop-in">
                                                <input
                                                    key={`${picked.key}:${picked.time_s}`}
                                                    className="tf-in"
                                                    type="number"
                                                    defaultValue={picked.time_s}
                                                    min={0.5}
                                                    max={30}
                                                    step={0.5}
                                                    disabled={!picked.on || !editable}
                                                    onBlur={(e) => {
                                                        const v = Number(e.target.value);
                                                        if (Number.isFinite(v) && v !== picked.time_s) changeSeam(picked.key, { time_s: Math.max(0.5, Math.min(30, v)) });
                                                    }}
                                                    onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                                                />
                                                <em>с</em>
                                            </span>
                                        </label>
                                    )}
                                </div>
                                {picked.custom && editable && (
                                    <button type="button" className="rl-pop-reset" onClick={() => changeSeam(picked.key, { zones: undefined })}>Вернуть зону по раскладке</button>
                                )}
                            </div>
                        )}
                    </>
                )}
            </div>
            {side && (
                <aside className="mod-side rl-side">
                    <div className="blk-h">
                        <h3>На раскладке</h3>
                        <span className="eyebrow spacer">{onList.length}</span>
                        <button type="button" className="icon-btn rl-hide" aria-label="Скрыть список камер" data-tip="Скрыть список" onClick={() => setSide(false)}>
                            <Icon name="chev" size={14} />
                        </button>
                    </div>
                    <div className={`blk-b list${onList.length ? '' : ' is-empty'}`}>{onList.map(camRow)}</div>
                    {!onList.length && <p className="rl-side-none">Пока ни одной камеры.</p>}
                    <div className="blk-h">
                        <h3>Не на раскладке</h3>
                        <span className="eyebrow spacer">{offList.length}</span>
                    </div>
                    <div className={`blk-b list${offList.length ? '' : ' is-empty'}`}>{offList.map(camRow)}</div>
                    {offList.length ? (
                        edit && editable && <p className="rl-side-hint">Перетащите камеру на холст или нажмите «+».</p>
                    ) : (
                        <p className="rl-side-none">Все камеры профиля на раскладке.</p>
                    )}
                </aside>
            )}
        </div>
    );
}

