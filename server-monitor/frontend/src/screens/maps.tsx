// Офлайн-карта портала (тайлы и стиль с сервера): точки машин, группы с кольцом долей, подписи без наложений, окно машины.
// Маркеры — кнопки (клавиатура: Tab, Enter, пробел); окно показывает машину по номеру из текущего списка
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { reducedMotion } from '@rjd/app/motion';
import { API } from '../api';
import { tone, type Machine } from '../model';
import { animate } from './parts';

const EASE_IN = 'cubic-bezier(.4,0,1,1)';
// Радиус группировки точек на экране, пикселей
const CLUSTER_PX = 46;
const MAX_ZOOM = 16;
const TONE_ORDER = ['err', 'warn', 'ok', 'off'] as const;

type Placed = Machine & { pos: NonNullable<Machine['pos']> };

// Стиль читается заново для каждой карты: после выхода и нового входа старый ответ не используется
async function mapStyle(): Promise<maplibregl.StyleSpecification> {
    const response = await fetch(`${API}/map/style.json`, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error(`map style: HTTP ${response.status}`);
    return response.json();
}

type MapError = { error?: { status?: number; message?: string; url?: string }; sourceId?: string; tile?: unknown };
// Ошибка после загрузки карты: нет доступа (сессия) или временный отказ тайла — карта остаётся, показывается повтор;
// отсутствующий спрайт (иконки) — не отказ. Ошибка до события load (стиль не прочитан или не прошёл проверку) — карта недоступна
const accessLost = (event: MapError) => event.error?.status === 401 || event.error?.status === 403;
const spriteMissing = (event: MapError) => /sprite/i.test(event.error?.url ?? event.error?.message ?? '');

export async function makeMap(el: HTMLElement, opts: { center?: [number, number]; zoom?: number; interactive?: boolean }) {
    const style = await mapStyle();
    if (!el.isConnected) return null;
    const interactive = opts.interactive !== false;
    const map = new maplibregl.Map({
        container: el, style, center: opts.center ?? [45, 57.5], zoom: opts.zoom ?? 4, attributionControl: false, interactive, maxZoom: MAX_ZOOM,
        transformRequest: url => (url.startsWith('/') ? { url: window.location.origin + url } : undefined),
    });
    // Подпись OpenStreetMap (ODbL) у большой карты — в легенде экрана, без бейджа под парящими островками
    if (interactive) map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    else map.addControl(new maplibregl.AttributionControl({ customAttribution: '© OpenStreetMap', compact: true }), 'bottom-right');
    return map;
}

const rankOf = (m: Machine) => ({ err: 0, warn: 1, ok: 2, off: m.state === 'off' ? 3 : 4 })[tone(m)];
// Доступное имя ставится после Marker.addTo: MapLibre при добавлении перезаписывает aria-label своим «Map marker»
const labelOf = (el: HTMLElement) => { if (el.dataset.label) el.setAttribute('aria-label', el.dataset.label); };
const stateText = (m: Machine) => (m.state === 'on' ? (m.problems.length ? `неполадки: ${m.problems.length}` : 'на связи') : m.state === 'off' ? 'нет связи' : 'отключена');

function singleMarker(m: Placed, onPick: (id: number, el: HTMLElement) => void) {
    const root = document.createElement('button');
    root.type = 'button';
    root.className = 'sm-mk-wrap';
    root.dataset.rank = String(rankOf(m));
    root.dataset.ids = String(m.id);
    root.dataset.label = `${m.name}, ${stateText(m)}`;
    const inner = document.createElement('div');
    inner.className = `sm-mk ${tone(m)}${m.pos.stale ? ' is-stale' : ''}`;
    inner.append(document.createElement('i'));
    const label = document.createElement('span');
    label.textContent = m.name;
    inner.append(label);
    root.append(inner);
    root.addEventListener('click', e => { e.stopPropagation(); onPick(m.id, root); });
    return new maplibregl.Marker({ element: root, anchor: 'left', offset: [-7, 0] }).setLngLat([m.pos.lon, m.pos.lat]);
}

function clusterMarker(group: Placed[], map: maplibregl.Map, onList: (ids: number[], el: HTMLElement, at: [number, number]) => void) {
    const lon = group.reduce((s, m) => s + m.pos.lon, 0) / group.length;
    const lat = group.reduce((s, m) => s + m.pos.lat, 0) / group.length;
    let acc = 0;
    const stops = TONE_ORDER.map(t => [t, group.filter(m => tone(m) === t).length] as const).filter(([, n]) => n)
        .map(([t, n]) => { const a = acc; acc += n / group.length * 100; return `var(--${t === 'off' ? 'fg-3' : t}) ${a}% ${acc}%`; }).join(',');
    const root = document.createElement('button');
    root.type = 'button';
    root.className = 'sm-cl-wrap';
    root.title = group.map(m => m.name).join('\n');
    root.dataset.ids = group.map(m => m.id).join(',');
    root.dataset.label = `Группа: ${group.length} ${group.length < 5 ? 'машины' : 'машин'} — ${group.map(m => m.name).join(', ')}`;
    const circle = document.createElement('div');
    circle.className = 'sm-cl';
    circle.style.setProperty('--sz', `${30 + Math.min(16, group.length * 3)}px`);
    circle.style.background = `conic-gradient(${stops})`;
    const count = document.createElement('b');
    count.textContent = String(group.length);
    circle.append(count);
    root.append(circle);
    root.addEventListener('click', e => {
        e.stopPropagation();
        // Увеличение разделяет группу — приблизить; не разделяет (одно депо, предел масштаба) — список машин группы
        const bounds = new maplibregl.LngLatBounds();
        group.forEach(m => bounds.extend([m.pos.lon, m.pos.lat]));
        const camera = map.cameraForBounds(bounds, { padding: 120, maxZoom: MAX_ZOOM });
        const target = camera?.zoom ?? map.getZoom();
        const spread = bounds.getNorthEast().distanceTo(bounds.getSouthWest());
        if (spread < 1 || target <= map.getZoom() + 0.25) onList(group.map(m => m.id), root, [lon, lat]);
        else map.fitBounds(bounds, { padding: 120, maxZoom: MAX_ZOOM, duration: reducedMotion() ? 0 : 750 });
    });
    return new maplibregl.Marker({ element: root, anchor: 'center' }).setLngLat([lon, lat]);
}

interface Ctx {
    map: maplibregl.Map;
    marks: Map<string, maplibregl.Marker>;
    list: Placed[];
    onPick: (id: number, el: HTMLElement) => void;
    onList: (ids: number[], el: HTMLElement, at: [number, number]) => void;
    done: boolean;
    // Группы последней пересборки: окно открытой группы сверяется с ними
    groups: Placed[][];
    // Пересчёт подписей после анимации появления: размеры — конечные, без масштабирования
    settle: number;
    // После пересборки (фильтр, масштаб, данные): окно открытой группы сверяется с новыми группами
    onRegroup: () => void;
}

function groupsOf(ctx: Ctx): Placed[][] {
    const pts = ctx.list.map(m => ({ m, p: ctx.map.project([m.pos.lon, m.pos.lat]) })).sort((a, b) => rankOf(a.m) - rankOf(b.m) || a.m.id - b.m.id);
    const used = new Set<number>(), out: Placed[][] = [];
    for (const a of pts) {
        if (used.has(a.m.id)) continue;
        const members = pts.filter(b => !used.has(b.m.id) && Math.hypot(a.p.x - b.p.x, a.p.y - b.p.y) <= CLUSTER_PX);
        members.forEach(b => used.add(b.m.id));
        out.push(members.map(b => b.m));
    }
    return out;
}

// Подписи не закрывают ни группы, ни точки других машин; важные машины подписываются первыми
function declutter(ctx: Ctx) {
    const els = [...ctx.marks.values()].map(mk => mk.getElement());
    const singles = els.filter(el => el.classList.contains('sm-mk-wrap')).sort((a, b) => Number(a.dataset.rank) - Number(b.dataset.rank));
    singles.forEach(el => el.firstElementChild?.classList.remove('no-label'));
    const hit = (r: DOMRect, p: DOMRect) => !(r.right + 4 < p.left || r.left > p.right + 4 || r.bottom + 2 < p.top || r.top > p.bottom + 2);
    const placed = els.filter(el => el.classList.contains('sm-cl-wrap')).map(el => el.getBoundingClientRect())
        .concat(singles.map(el => el.querySelector('i')!.getBoundingClientRect()));
    for (const el of singles) {
        const span = el.querySelector('span');
        if (!span?.textContent) continue;
        const r = span.getBoundingClientRect();
        if (placed.some(p => hit(r, p))) el.firstElementChild?.classList.add('no-label');
        else placed.push(r);
    }
}

// Ключ маркера — всё, что он показывает: состав, координаты, тон, состояние, число неполадок, устаревание, подпись
const markKey = (group: Placed[]) => group.map(m => `${m.id}:${tone(m)}:${m.state}:${m.problems.length}:${m.pos.stale}:${m.pos.lat}:${m.pos.lon}:${m.name}`).sort().join(',');

function recluster(ctx: Ctx) {
    if (ctx.done) return;
    const next = new Map<string, maplibregl.Marker>();
    ctx.groups = groupsOf(ctx);
    for (const group of ctx.groups) {
        const key = markKey(group);
        let mk = ctx.marks.get(key);
        if (!mk) {
            mk = group.length === 1 ? singleMarker(group[0], ctx.onPick) : clusterMarker(group, ctx.map, ctx.onList);
            mk.addTo(ctx.map);
            labelOf(mk.getElement());
            const inner = mk.getElement().firstElementChild;
            const ids = new Set(group.map(m => String(m.id)));
            const fromKey = [...ctx.marks.keys()].find(k => k.split(',').some(part => ids.has(part.split(':')[0])));
            if (fromKey && !reducedMotion()) {
                const a = ctx.map.project(ctx.marks.get(fromKey)!.getLngLat()), b = ctx.map.project(mk.getLngLat());
                animate(inner, [{ transform: `translate(${a.x - b.x}px,${a.y - b.y}px) scale(.85)`, opacity: 0.3 }, { transform: 'none', opacity: 1 }], { duration: 320 });
            } else {
                animate(inner, [{ transform: 'scale(.6)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 220 });
            }
        }
        next.set(key, mk);
    }
    for (const [key, mk] of ctx.marks) {
        if (next.has(key)) continue;
        const a = animate(mk.getElement().firstElementChild, [{ opacity: 1 }, { opacity: 0, transform: 'scale(.7)' }], { duration: 140, easing: EASE_IN, fill: 'forwards' });
        if (a) a.onfinish = () => mk.remove(); else mk.remove();
    }
    ctx.marks = next;
    declutter(ctx);
    window.clearTimeout(ctx.settle);
    ctx.settle = window.setTimeout(() => { if (!ctx.done) declutter(ctx); }, reducedMotion() ? 0 : 360);
    ctx.onRegroup();
}

type Opened = { kind: 'machine'; id: number; box: HTMLDivElement; from: HTMLElement } | { kind: 'group'; ids: number[]; box: HTMLDivElement; from: HTMLElement };

export function FleetMap({ list, popup, groupList, onError, onNotice }: {
    list: Machine[];
    popup: (m: Machine) => ReactNode;
    groupList: (machines: Machine[], pick: (m: Machine) => void) => ReactNode;
    // Карта не загрузилась (стиль); временный отказ части карты после загрузки — onNotice
    onError: () => void;
    onNotice: (text: string) => void;
}) {
    const el = useRef<HTMLDivElement>(null);
    const ctxRef = useRef<Ctx | null>(null);
    const listRef = useRef<Placed[]>([]);
    const [opened, setOpened] = useState<Opened | null>(null);
    const popupRef = useRef<maplibregl.Popup | null>(null);
    // Камеру по парку ставит первый непустой список; после действий оператора камера не прыгает
    const fitted = useRef(false);
    const moved = useRef(false);
    listRef.current = list.filter((m): m is Placed => !!m.pos);

    const fit = (ctx: Ctx) => {
        if (fitted.current || moved.current || !ctx.list.length) return;
        fitted.current = true;
        const bounds = new maplibregl.LngLatBounds();
        ctx.list.forEach(m => bounds.extend([m.pos.lon, m.pos.lat]));
        ctx.map.fitBounds(bounds, { padding: { top: 60, bottom: 70, left: 50, right: 150 }, maxZoom: 8, duration: 0 });
        ctx.map.setZoom(ctx.map.getZoom() - 0.5);
    };

    useEffect(() => {
        let map: maplibregl.Map | null = null;
        let cancelled = false;
        const frames = new Set<number>();
        const frame = (fn: () => void) => {
            const id = requestAnimationFrame(() => { frames.delete(id); if (!cancelled) fn(); });
            frames.add(id);
        };
        const show = (at: [number, number], from: HTMLElement, make: (box: HTMLDivElement) => Opened) => {
            popupRef.current?.remove();
            const box = document.createElement('div');
            const item = make(box);
            const ids = from.dataset.ids ?? '';
            popupRef.current = new maplibregl.Popup({ className: 'sm-popup', closeButton: false, offset: 14, maxWidth: 'none', focusAfterOpen: false })
                .setLngLat(at).setDOMContent(box).addTo(map!);
            popupRef.current.on('close', () => {
                setOpened(cur => (cur?.box === box ? null : cur));
                // Содержимое окна к этому моменту уже удалено: фокус ушёл на body — возвращается на действующий маркер тех же машин
                if (!document.activeElement || document.activeElement === document.body || box.contains(document.activeElement)) {
                    const target = el.current?.querySelector<HTMLElement>(`[data-ids="${ids}"]`) ?? (from.isConnected ? from : null);
                    target?.focus();
                }
            });
            setOpened(item);
        };
        makeMap(el.current!, {}).then(created => {
            if (!created || cancelled) { created?.remove(); return; }
            map = created;
            const ctx: Ctx = {
                map: created, marks: new Map(), list: listRef.current, done: false, groups: [], settle: 0, onRegroup: () => regroup.current(),
                onPick: (id, from) => {
                    const m = listRef.current.find(x => x.id === id);
                    if (m) show([m.pos.lon, m.pos.lat], from, box => ({ kind: 'machine', id, box, from }));
                },
                onList: (ids, from, at) => show(at, from, box => ({ kind: 'group', ids, box, from })),
            };
            ctxRef.current = ctx;
            let ready = false;
            created.on('load', () => { ready = true; });
            created.on('error', (event: MapError) => {
                if (cancelled || spriteMissing(event)) return;
                if (!ready) onError();
                else if (accessLost(event)) void fetch(`${API}/me`, { credentials: 'same-origin' }).then(answer => { if (answer.status === 401) window.location.reload(); });
                else onNotice('Часть карты не загрузилась');
            });
            // Камеру двигал оператор (мышь, колесо, кнопки, клавиатура) — первая выдача её уже не переставит
            created.on('movestart', (event: { originalEvent?: unknown }) => { if (event.originalEvent) moved.current = true; });
            created.on('zoom', () => frame(() => recluster(ctx)));
            created.on('moveend', () => recluster(ctx));
            fit(ctx);
            frame(() => recluster(ctx));
        }).catch(() => { if (!cancelled) onError(); });
        return () => {
            cancelled = true;
            frames.forEach(cancelAnimationFrame);
            if (ctxRef.current) {
                ctxRef.current.done = true;
                window.clearTimeout(ctxRef.current.settle);
                ctxRef.current.marks.forEach(mk => mk.remove());
            }
            popupRef.current?.remove();
            map?.remove();
            ctxRef.current = null;
        };
    }, [onError, onNotice]);

    // Новый список после фильтра или обновления данных: точки и группы пересобираются, камера — по первому непустому
    const ids = listRef.current.map(m => markKey([m])).join(',');
    useEffect(() => {
        const ctx = ctxRef.current;
        if (!ctx) return;
        ctx.list = listRef.current;
        fit(ctx);
        recluster(ctx);
    }, [ids]);
    // Окно следует за машиной; машина исчезла — окно закрывается. Окно группы — пока группа та же по составу
    const regroup = useRef<() => void>(() => undefined);
    regroup.current = () => {
        if (!opened) return;
        if (opened.kind === 'machine') {
            const m = listRef.current.find(x => x.id === opened.id);
            if (!m) popupRef.current?.remove();
            else popupRef.current?.setLngLat([m.pos.lon, m.pos.lat]);
            return;
        }
        const same = (ctxRef.current?.groups ?? []).some(g => g.length === opened.ids.length && g.every(m => opened.ids.includes(m.id)));
        if (!same) popupRef.current?.remove();
    };
    useEffect(() => regroup.current(), [list, opened, ids]);
    // Клавиатура: фокус — в окно после вставки содержимого, Escape закрывает
    useEffect(() => {
        if (!opened) return;
        const frame = requestAnimationFrame(() => opened.box.querySelector<HTMLElement>('button:not([disabled])')?.focus());
        const key = (e: KeyboardEvent) => { if (e.key === 'Escape') popupRef.current?.remove(); };
        document.addEventListener('keydown', key);
        return () => { cancelAnimationFrame(frame); document.removeEventListener('keydown', key); };
    }, [opened]);

    let content: ReactNode = null;
    if (opened?.kind === 'machine') {
        const m = list.find(x => x.id === opened.id);
        content = m ? popup(m) : null;
    } else if (opened?.kind === 'group') {
        const members = list.filter(m => opened.ids.includes(m.id));
        content = groupList(members, m => {
            const placed = listRef.current.find(x => x.id === m.id);
            if (placed) ctxRef.current?.onPick(m.id, opened.from);
        });
    }
    return (
        <>
            <div ref={el} style={{ position: 'absolute', inset: 0 }} />
            {opened && content ? createPortal(content, opened.box) : null}
        </>
    );
}

export function MiniMap({ lat, lon, stale = false, className = 'sm-mini' }: { lat: number; lon: number; stale?: boolean; className?: string }) {
    const el = useRef<HTMLDivElement>(null);
    const [broken, setBroken] = useState(false);
    useEffect(() => {
        let map: maplibregl.Map | null = null;
        let cancelled = false;
        setBroken(false);
        makeMap(el.current!, { center: [lon, lat], zoom: 10.5, interactive: false }).then(created => {
            if (!created || cancelled) { created?.remove(); return; }
            map = created;
            let ready = false;
            created.on('load', () => { ready = true; });
            created.on('error', (event: MapError) => { if (!cancelled && !ready && !spriteMissing(event)) setBroken(true); });
            const root = document.createElement('div');
            root.className = 'sm-mk-wrap';
            root.innerHTML = `<div class="sm-mk ok${stale ? ' is-stale' : ''}"><i></i><span></span></div>`;
            new maplibregl.Marker({ element: root, anchor: 'left', offset: [-7, 0] }).setLngLat([lon, lat]).addTo(created);
        }).catch(() => { if (!cancelled) setBroken(true); });
        return () => { cancelled = true; map?.remove(); };
    }, [lat, lon, stale]);
    return (
        <div ref={el} className={className} style={{ position: 'relative' }}>
            {broken ? <div className="muted" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: 12 }}>Карта недоступна</div> : null}
        </div>
    );
}
