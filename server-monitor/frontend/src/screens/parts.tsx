import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { reducedMotion } from '@rjd/app/motion';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError } from '../api';
import { useFleet } from '../fleet';
import {
    activeGroups, DET, emptyFilters, facetValues, FACETS, LINKS, optCount, PROB, visible,
    type FacetKey,
} from '../filters';
import { crd, dur, plural, versionText, type Machine } from '../model';
import { usePortal } from '../portal-state';

const EASE = 'cubic-bezier(.2,.8,.2,1)';

export function animate(el: Element | null, frames: Keyframe[], options: KeyframeAnimationOptions) {
    if (!el || reducedMotion() || !el.animate) return null;
    return el.animate(frames, { easing: EASE, ...options });
}

export const countText = (shown: number, all: number) => shown === all ? `${all} ${plural(all, 'машина', 'машины', 'машин')}` : `${shown} из ${all}`;

// Шторка справа: появляется сдвигом, принимает фокус, закрывается по Escape и возвращает фокус туда, откуда открыта
export function Drawer({ children, label, onClose }: { children: ReactNode; label: string; onClose: () => void }) {
    const ref = useRef<HTMLElement>(null);
    const close = useRef(onClose);
    close.current = onClose;
    useEffect(() => {
        const el = ref.current;
        const opener = document.activeElement as HTMLElement | null;
        animate(el, [{ opacity: 0, transform: 'translateX(16px)' }, { opacity: 1, transform: 'none' }], { duration: 220 });
        (el?.querySelector<HTMLElement>('input, textarea, .row-item, .sm-dr-f .btn') ?? el)?.focus();
        const key = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !document.querySelector('.overlay')) close.current();
        };
        document.addEventListener('keydown', key);
        return () => {
            document.removeEventListener('keydown', key);
            if (opener?.isConnected) opener.focus();
        };
    }, []);
    return <aside className="sm-drawer" ref={ref} role="dialog" aria-label={label} tabIndex={-1}>{children}</aside>;
}

// Кнопка «закрыть» шторки или окна с доступным именем
export const CloseButton = ({ onClick }: { onClick: () => void }) => (
    <button className="icon-btn" aria-label="Закрыть" onClick={onClick}><Icon name="x" size={15} /></button>
);

// Последовательная загрузка выборки (журнал карточки, тревоги): одно чтение за раз, новые поводы копятся в одно повторное;
// смена выборки (key) — новое поколение, ответ прежней не показывается
export function useSerialLoad<T>(key: string, load: () => Promise<T>, trigger: unknown) {
    const [state, setState] = useState<{ key: string; data: T | null; error: boolean }>({ key, data: null, error: false });
    const running = useRef<string | null>(null);
    const again = useRef(false);
    const current = useRef(key);
    const loader = useRef(load);
    current.current = key;
    loader.current = load;
    useEffect(() => {
        const run = async (): Promise<void> => {
            if (running.current === current.current) {
                again.current = true;
                return;
            }
            const mine = current.current;
            running.current = mine;
            again.current = false;
            try {
                const data = await loader.current();
                if (current.current === mine) setState({ key: mine, data, error: false });
            } catch {
                if (current.current === mine) setState(prev => (prev.key === mine ? { ...prev, error: true } : { key: mine, data: null, error: true }));
            } finally {
                if (running.current === mine) running.current = null;
                if (again.current && current.current === mine) void run();
            }
        };
        void run();
    }, [key, trigger]);
    return state.key === key ? state : { key, data: null as T | null, error: false };
}

// Защита от позднего ответа: действие после await выполняется, только пока форма на экране
export function useAlive() {
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => { alive.current = false; };
    }, []);
    return alive;
}

// ── Куски про машину ──

function LinkText({ m }: { m: Machine }) {
    if (m.state === 'on') return <><span className="sm-ok">на связи</span><span className="num muted">{dur(m.link)}</span></>;
    if (m.state === 'off') return <><span>нет связи</span><span className="num muted">{m.link ? dur(m.link) : '—'}</span></>;
    return <span className="muted">отключена на сервере</span>;
}

function PosText({ m }: { m: Machine }) {
    if (!m.pos) return <span className="sm-warn">нет координат</span>;
    return (
        <>
            <span className={`num${m.pos.stale ? ' muted' : ''}`}>{crd(m.pos.lat)}, {crd(m.pos.lon)}</span>
            <span className={`num${m.pos.stale ? ' sm-warn' : ' muted'}`}>{m.pos.age == null ? 'время неизвестно' : dur(m.pos.age)}</span>
        </>
    );
}

// Версия системы: номер выпуска (у выпусков без номера — дата и коммит); отозванный выпуск — красным
function VerText({ m }: { m: Machine }) {
    if (!m.ver) return null;
    const recalled = m.api.version?.recalled != null;
    return <span className={`num${recalled ? ' sm-err' : ''}`} title={recalled ? `выпуск отозван${m.api.version?.recalled ? `: ${m.api.version.recalled}` : ''}` : m.ver}>
        {versionText(m.ver, m.api.version?.number)}{recalled ? ' · отозвана' : ''}</span>;
}

function SysText({ m }: { m: Machine }) {
    if (m.state !== 'on' || !m.cams) return <span className="seps"><VerText m={m} /><span className="muted">нет данных</span></span>;
    const boardsOn = m.boards.filter(b => b.on).length;
    // Красным — только подтверждённо пропавшие потоки; неизвестные (плата не отвечает) не считаются отказом
    return (
        <span className="seps">
            <VerText m={m} />
            <span>платы <span className={`num${boardsOn < m.boards.length ? ' sm-err' : ''}`}>{boardsOn}/{m.boards.length}</span></span>
            <span>видео <span className={`num${m.cams.lost.length ? ' sm-err' : ''}`}>{m.cams.on}/{m.cams.all}</span></span>
        </span>
    );
}

function DetText({ m }: { m: Machine }) {
    if (m.det.day == null) return <span className="muted">нет данных</span>;
    if (!m.det.day) return <span className="num muted">0</span>;
    return <><span className="num">{m.det.day}</span>{m.det.last[0] ? <span className="muted">последнее {m.det.last[0].t}</span> : null}</>;
}

// Заполнение: порог — по точному значению, на экране — округлённое
export const diskText = (pct: number) => `${(Math.round(pct * 10) / 10).toString().replace('.', ',')} %`;

export function Kvs({ m }: { m: Machine }) {
    return (
        <dl className="sm-kvs">
            <dt>Связь</dt><dd><LinkText m={m} /></dd>
            <dt>Положение</dt><dd><PosText m={m} /></dd>
            <dt>Профиль</dt>
            <dd>
                <span>{m.profile.name || '—'}</span>
                {m.profile.version ? <span className="num muted">v{m.profile.version}</span> : null}
                {m.profile.changed ? <span className="sm-warn">изменён</span> : null}
            </dd>
            <dt>Система</dt><dd><SysText m={m} /></dd>
            <dt>Диск</dt>
            <dd>
                {m.disk == null ? <span className="muted">нет данных</span> : <>
                    <div className="bar sm"><i className={m.disk >= 90 ? 'is-warn' : ''} style={{ width: `${Math.min(100, m.disk)}%` }} /></div>
                    <span className={`num${m.disk >= 90 ? ' sm-warn' : ''}`}>{diskText(m.disk)}</span>
                </>}
            </dd>
            <dt>Обнаружения</dt><dd><DetText m={m} /></dd>
        </dl>
    );
}

export function ProbTags({ m, style }: { m: Machine; style?: React.CSSProperties }) {
    if (!m.problems.length) return null;
    return <div className="sm-probs" style={style}>{m.problems.map((p, i) => <span key={i} className={`tag is-${p.tone}`}>{p.t}</span>)}</div>;
}

// ── Открыть машину ──

export function useOpenMachine() {
    const toast = useToast();
    return async (m: Machine) => {
        // Вкладка открывается сразу по нажатию (иначе браузер её заблокирует), адрес — после ответа сервера
        const tab = window.open('about:blank', '_blank');
        try {
            const { url } = await api<{ url: string }>(`/machines/${m.id}/open`, { method: 'POST' });
            if (tab) {
                tab.opener = null;
                tab.location.href = url;
            } else {
                window.location.assign(url);
            }
        } catch (err) {
            tab?.close();
            toast('Машина не открылась', err instanceof ApiError ? err.detail : 'Сервер не ответил', 'err');
        }
    };
}

// Отключение и включение карточки: одна операция за раз на машину, повторное нажатие до ответа ничего не шлёт
const toggling = new Set<number>();
export async function toggleMachine(m: Machine, reload: () => Promise<void>, toast: ReturnType<typeof useToast>) {
    if (toggling.has(m.id)) return;
    toggling.add(m.id);
    try {
        await api(`/machines/${m.id}/${m.state === 'disabled' ? 'enable' : 'disable'}`, { method: 'POST' });
        await reload();
    } catch (err) {
        toast('Не получилось', err instanceof ApiError ? err.detail : 'Сервер не ответил', 'err');
    } finally {
        toggling.delete(m.id);
    }
}

// ── Всплывающее меню ──

export function Pop({ anchor, onClose, children }: { anchor: HTMLElement; onClose: () => void; children: ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    // Актуальный обработчик закрытия — через ref: перерисовка родителя не перезапускает подписки и не уводит фокус
    const close = useRef(onClose);
    close.current = onClose;
    const [pos, setPos] = useState<{ left: number; top: number; origin: string; maxHeight: number }>({ left: 0, top: 0, origin: 'top left', maxHeight: 0 });
    useLayoutEffect(() => {
        const r = anchor.getBoundingClientRect();
        const width = ref.current?.offsetWidth ?? 200, height = ref.current?.scrollHeight ?? 160;
        const right = r.left + width > window.innerWidth - 8;
        const below = window.innerHeight - r.bottom - 12, above = r.top - 12;
        const up = height > below && above > below;
        setPos({
            left: Math.max(8, right ? r.right - width : r.left), top: up ? Math.max(8, r.top - 4 - Math.min(height, above)) : r.bottom + 4,
            origin: `${up ? 'bottom' : 'top'} ${right ? 'right' : 'left'}`, maxHeight: Math.max(120, up ? above : below),
        });
        ref.current?.querySelector<HTMLElement>('button:not([disabled])')?.focus();
    }, [anchor]);
    useEffect(() => {
        const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) close.current(); };
        const key = (e: KeyboardEvent) => {
            if (e.key === 'Escape') close.current();
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                const items = [...(ref.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])];
                const at = items.indexOf(document.activeElement as HTMLElement);
                items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
                e.preventDefault();
            }
        };
        // Меню привязано к строке: прокрутка списка или смена размера окна его закрывают; прокрутка самого меню — нет
        const away = (e: Event) => { if (!(e.target instanceof Node && ref.current?.contains(e.target))) close.current(); };
        document.addEventListener('mousedown', down);
        document.addEventListener('keydown', key);
        window.addEventListener('resize', away);
        document.addEventListener('scroll', away, true);
        return () => {
            document.removeEventListener('mousedown', down);
            document.removeEventListener('keydown', key);
            window.removeEventListener('resize', away);
            document.removeEventListener('scroll', away, true);
            // Фокус — обратно на кнопку вызова, только при настоящем закрытии меню
            if (anchor.isConnected) anchor.focus();
        };
    }, [anchor]);
    return (
        <div ref={ref} className="sm-pop" role="menu" style={{ position: 'fixed', left: pos.left, top: pos.top, transformOrigin: pos.origin, maxHeight: pos.maxHeight || undefined, overflowY: 'auto' }}
            onClick={() => close.current()}>{children}</div>
    );
}

export function MachineMenu({ m, anchor, onClose }: { m: Machine; anchor: HTMLElement; onClose: () => void }) {
    const navigate = useNavigate();
    const toast = useToast();
    const { reload } = useFleet();
    const open = useOpenMachine();
    const toggle = () => toggleMachine(m, reload, toast);
    // Подключения — первыми: ради них меню открывают чаще всего; SSH — окно большой карточки (?ssh=1)
    return (
        <Pop anchor={anchor} onClose={onClose}>
            <button disabled={m.state !== 'on'} onClick={() => void open(m)}><Icon name="full" size={14} />Удалённое подключение
                {m.state !== 'on' ? <span className="n">нет связи</span> : null}</button>
            <button disabled={m.state === 'disabled'} onClick={() => navigate(`/machines/${m.id}?ssh=1`)}><Icon name="link" size={14} />Подключение по SSH</button>
            <div className="sep" />
            <button onClick={() => navigate(`/machines/${m.id}`)}><Icon name="file" size={14} />Открыть карточку<span className="n">2× клик</span></button>
            <button onClick={() => navigate(`/machines/${m.id}?edit=1`)}><Icon name="pen" size={14} />Изменить</button>
            <button onClick={() => void toggle()}><Icon name="lock" size={14} />{m.state === 'disabled' ? 'Включить' : 'Отключить'}</button>
            <div className="sep" />
            <button className="is-err" onClick={() => navigate(`/machines/${m.id}?delete=1`)}><Icon name="trash" size={14} />Удалить</button>
        </Pop>
    );
}

// ── Строка поиска и меню фильтра ──

function RadioGroup({ k, label, opts }: { k: 'link' | 'prob' | 'det'; label: string; opts: [string, string][] }) {
    const { machines, filters, setFilters } = useFleet();
    return (
        <div className="sm-fg">
            <h4>{label}</h4>
            {opts.map(([v, l]) => (
                <button key={v} className={`sm-fi is-radio${filters[k] === v ? ' is-on' : ''}`} onClick={() => setFilters(f => ({ ...f, [k]: v }))}>
                    <span className="box"><i /></span><span className="t">{l}</span><span className="n">{optCount(filters, machines, k, v)}</span>
                </button>
            ))}
        </div>
    );
}

function FacetGroup({ k }: { k: FacetKey }) {
    const { machines, filters, setFilters } = useFleet();
    const sel = filters[k];
    const toggle = (v: string) => setFilters(f => {
        const next = new Set(f[k]);
        if (next.has(v)) next.delete(v); else next.add(v);
        return { ...f, [k]: next };
    });
    return (
        <div className="sm-fg">
            <h4>{FACETS[k].label}<button hidden={!sel.size} onClick={() => setFilters(f => ({ ...f, [k]: new Set() }))}>сбросить</button></h4>
            {facetValues(k, machines).map(v => {
                const n = optCount(filters, machines, k, v);
                return (
                    <button key={v} className={`sm-fi${sel.has(v) ? ' is-on' : ''}${n ? '' : ' is-zero'}`} onClick={() => toggle(v)}>
                        <span className="box"><Icon name="check" size={11} /></span><span className="t">{v}</span><span className="n">{n}</span>
                    </button>
                );
            })}
        </div>
    );
}

function FilterMenu({ anchor, bar, onClose }: { anchor: HTMLElement; bar: HTMLElement; onClose: () => void }) {
    const { machines, filters, setFilters } = useFleet();
    const ref = useRef<HTMLDivElement>(null);
    const [pos, setPos] = useState({ left: 0, top: 0 });
    useLayoutEffect(() => {
        // Отсчёт — от контейнера меню: экран у обычной строки поиска, парящая панель — у экрана машин
        const box = (ref.current?.offsetParent ?? bar.closest('.screen'))?.getBoundingClientRect();
        const r = anchor.getBoundingClientRect(), b = bar.getBoundingClientRect();
        setPos({ left: r.left - (box?.left ?? 0), top: b.bottom - (box?.top ?? 0) - 6 });
        animate(ref.current, [{ opacity: 0, transform: 'translateY(-6px) scale(.985)' }, { opacity: 1, transform: 'none' }], { duration: 200 });
    }, [anchor, bar]);
    useEffect(() => {
        const down = (e: MouseEvent) => {
            const target = e.target as Node;
            if (!ref.current?.contains(target) && !bar.querySelector('.sm-fbtn')?.contains(target)) onClose();
        };
        const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
        document.addEventListener('mousedown', down);
        document.addEventListener('keydown', key);
        return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
    }, [bar, onClose]);
    const shown = visible(filters, machines).length;
    return (
        <div ref={ref} className="sm-fmenu" style={{ left: pos.left, top: pos.top }}>
            <div className="sm-fmenu-b">
                <div className="col"><RadioGroup k="link" label="Связь" opts={LINKS} /><RadioGroup k="prob" label="Неполадки" opts={PROB} /></div>
                <div className="col"><RadioGroup k="det" label="Обнаружения за сутки" opts={DET} /><FacetGroup k="series" /><FacetGroup k="profile" /></div>
                <div className="col"><FacetGroup k="org" /></div>
            </div>
            <div className="sm-fmenu-f">
                <button className="sm-reset" disabled={!activeGroups(filters)} onClick={() => setFilters(f => ({ ...emptyFilters(), q: f.q }))}>Сбросить всё</button>
                <span className="spacer" />
                <span className="sm-count">показано {shown} из {machines.length}</span>
                <button className="btn btn--sm btn--acc" onClick={onClose}>Готово</button>
            </div>
        </div>
    );
}

export function SearchBar({ kind, onSwitch }: { kind: 'cards' | 'map'; onSwitch: () => void }) {
    const { machines, filters, setFilters } = useFleet();
    const [open, setOpen] = useState(false);
    const barRef = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLLabelElement>(null);
    const { pills } = usePortal();
    const n = activeGroups(filters);
    const shown = visible(filters, machines).length;
    // Экран машин без верхней планки: поиск и счётчики парят над плитками двумя островками
    if (kind === 'cards') return (
        <div className="sm-float" ref={barRef}>
            <div className="sm-isle">
                <label className="fld sm-search" ref={searchRef}>
                    <Icon name="search" size={14} />
                    <input className="sm-fld-in" value={filters.q} placeholder="Название, номер, организация"
                        onChange={e => { const q = e.target.value; setFilters(f => ({ ...f, q })); }} />
                </label>
                <button className={`btn sm-fbtn${n ? ' is-on' : ''}${open ? ' is-open' : ''}`} aria-expanded={open} onClick={() => setOpen(v => !v)}>
                    <Icon name="tune" size={15} />Фильтр<span className="n" hidden={!n}>{n}</span>
                </button>
                <span className="sm-count">{countText(shown, machines.length)}</span>
            </div>
            <span className="spacer" />
            <div className="sm-isle">
                {pills}
                <button className="btn btn--sm" onClick={onSwitch}><Icon name="map" size={14} />Карта</button>
            </div>
            {open && barRef.current && searchRef.current ? <FilterMenu anchor={searchRef.current} bar={barRef.current} onClose={() => setOpen(false)} /> : null}
        </div>
    );
    return (
        <div className="filters sm-bar" ref={barRef}>
            <label className="fld sm-search" ref={searchRef}>
                <Icon name="search" size={14} />
                <input className="sm-fld-in" value={filters.q} placeholder="Название, номер, организация"
                    onChange={e => { const q = e.target.value; setFilters(f => ({ ...f, q })); }} />
            </label>
            <button className={`btn sm-fbtn${n ? ' is-on' : ''}${open ? ' is-open' : ''}`} aria-expanded={open} onClick={() => setOpen(v => !v)}>
                <Icon name="tune" size={15} />Фильтр<span className="n" hidden={!n}>{n}</span>
            </button>
            <span className="sm-count">{countText(shown, machines.length)}</span>
            <span className="spacer" />
            {kind === 'map'
                ? <button className="btn btn--sm" onClick={onSwitch}><Icon name="grid" size={14} />Карточки</button>
                : <button className="btn btn--sm" onClick={onSwitch}><Icon name="map" size={14} />Карта</button>}
            {open && barRef.current && searchRef.current ? <FilterMenu anchor={searchRef.current} bar={barRef.current} onClose={() => setOpen(false)} /> : null}
        </div>
    );
}

