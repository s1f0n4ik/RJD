import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { call, short, type Board, type Job, type JobStep, type StationKey, type StationState } from './api';

const PATHS: Record<string, string> = {
    usb: '<path d="M7 3h10v7H7z"/><path d="M5 10h14v8a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3z"/><path d="M10 6h1M13 6h1"/>',
    pkg: '<path d="M12 3 4 7v10l8 4 8-4V7z"/><path d="m4 7 8 4 8-4M12 11v10"/>',
    srv: '<rect x="4" y="4" width="16" height="6" rx="1.5"/><rect x="4" y="14" width="16" height="6" rx="1.5"/><path d="M8 7h.01M8 17h.01"/>',
    led: '<circle cx="12" cy="11" r="4"/><path d="M12 2v2M4.2 4.2l1.4 1.4M2 11h2M20 11h2M18.4 5.6l1.4-1.4M10 19h4M10.5 22h3"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    back: '<path d="M15 6l-6 6 6 6"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
    play: '<path d="M7 5v14l12-7z"/>',
    board: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2"/>',
    lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4"/>',
    chev: '<path d="m9 6 6 6-6 6"/>',
    swap: '<path d="M7 4 3 8l4 4M3 8h13M17 12l4 4-4 4M21 16H8"/>',
};

export function Ico({ name, className = 'ico' }: { name: string; className?: string }) {
    return <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round"
        strokeLinejoin="round" dangerouslySetInnerHTML={{ __html: PATHS[name] || '' }} />;
}

export interface SelectOption {
    value: string;
    label: string;
    // Пояснение мелким текстом под подписью
    hint?: string;
    disabled?: boolean;
}

// Селект как в интерфейсе мастера: нативный список рисует Windows, светлым и не в стиле — попап свой.
// Позиция fixed от кнопки: его не режут прокручиваемые тела окон, у нижней кромки он открывается вверх
export function Select({ value, options, onChange, display, placeholder, className, invalid, title }: {
    value: string; options: SelectOption[]; onChange: (value: string) => void; display?: ReactNode; placeholder?: string;
    className?: string; invalid?: boolean; title?: string;
}) {
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(-1);
    const [pos, setPos] = useState<{ left: number; minWidth: number; maxWidth: number; top?: number; bottom?: number } | null>(null);
    const root = useRef<HTMLDivElement>(null);
    const btn = useRef<HTMLButtonElement>(null);
    const selected = options.find(o => o.value === value) || null;

    useLayoutEffect(() => {
        const rect = btn.current?.getBoundingClientRect();
        if (!open || !rect) return;
        const below = window.innerHeight - rect.bottom;
        const up = below < 240 && rect.top > below;
        setPos({ left: rect.left, minWidth: rect.width, maxWidth: Math.max(rect.width, Math.min(360, window.innerWidth - rect.left - 8)),
            ...(up ? { bottom: window.innerHeight - rect.top + 5 } : { top: rect.bottom + 5 }) });
    }, [open]);
    useEffect(() => {
        if (!open) return;
        const down = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
        const close = () => setOpen(false);
        const scroll = (e: Event) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
        document.addEventListener('mousedown', down);
        window.addEventListener('resize', close);
        document.addEventListener('scroll', scroll, true);
        return () => {
            document.removeEventListener('mousedown', down);
            window.removeEventListener('resize', close);
            document.removeEventListener('scroll', scroll, true);
        };
    }, [open]);

    const show = () => { setActive(options.findIndex(o => o.value === value)); setOpen(true); };
    const pick = (o: SelectOption) => {
        if (o.disabled) return;
        onChange(o.value);
        setOpen(false);
        btn.current?.focus();
    };
    const move = (delta: number) => {
        let next = active;
        for (let i = 0; i < options.length; i++) {
            next = (next + delta + options.length) % options.length;
            if (!options[next].disabled) break;
        }
        setActive(next);
    };
    const key = (e: React.KeyboardEvent) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (open) move(e.key === 'ArrowDown' ? 1 : -1); else show();
        } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (!open) show(); else if (options[active]) pick(options[active]);
        } else if (e.key === 'Escape' && open) {
            // Escape закрывает только список, не окно вокруг
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            setOpen(false);
        }
    };
    return <div ref={root} className={`uisel ${open ? 'is-open' : ''} ${invalid ? 'is-err' : ''} ${className || ''}`} onKeyDown={key}>
        <button ref={btn} type="button" className="uisel-btn" title={title} aria-haspopup="listbox" aria-expanded={open}
            onClick={() => open ? setOpen(false) : show()}>
            <span className="uisel-val">{display ?? (selected ? selected.label : <span className="muted">{placeholder || '—'}</span>)}</span>
            <Ico name="chev" className="ico uisel-car" />
        </button>
        {open && pos && <div className={`uisel-pop ${pos.bottom !== undefined ? 'is-up' : ''}`} role="listbox"
            style={{ left: pos.left, minWidth: pos.minWidth, maxWidth: pos.maxWidth, top: pos.top, bottom: pos.bottom }}>
            {options.map((o, i) => <div key={o.value} role="option" aria-selected={o.value === value}
                className={`uisel-opt ${o.value === value ? 'is-selected' : ''} ${i === active ? 'is-active' : ''} ${o.disabled ? 'is-disabled' : ''}`}
                onMouseEnter={() => !o.disabled && setActive(i)} onMouseDown={e => e.preventDefault()} onClick={() => pick(o)}>
                <span className="lbl"><span className="lbl-t">{o.label}</span></span>
                {o.hint && <span className="hint-t">{o.hint}</span>}
            </div>)}
        </div>}
    </div>;
}

export const STATIONS: { key: StationKey; name: string }[] = [
    { key: 'build', name: 'Сборка' }, { key: 'ver', name: 'Версия' }, { key: 'prof', name: 'Профиль' }, { key: 'net', name: 'Сеть' },
    { key: 'srv', name: 'Сервер и карты' }, { key: 'chk', name: 'Проверка' }, { key: 'wipe', name: 'Очистка' },
];

export function Route({ state }: { state: Record<StationKey, StationState> }) {
    return <div className="route">
        {STATIONS.map(s => <div key={s.key} className={`st is-${state[s.key] === 'unknown' ? 'todo' : state[s.key]}`} title={s.name}><i />{s.name}</div>)}
    </div>;
}

export function Modal({ title, wide, mid, onClose, children, footer }: {
    title: ReactNode; wide?: boolean; mid?: boolean; onClose?: () => void; children: ReactNode; footer?: ReactNode;
}) {
    useEffect(() => {
        if (!onClose) return;
        const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', key);
        return () => window.removeEventListener('keydown', key);
    }, [onClose]);
    return <div className="overlay">
        <div className={`modal ${wide ? 'modal--wide' : mid ? 'modal--mid' : ''}`} role="dialog" aria-modal="true">
            <div className="modal-h"><h3>{title}</h3>{onClose && <button className="x" onClick={onClose} aria-label="Закрыть"><Ico name="x" /></button>}</div>
            <div className="modal-b">{children}</div>
            {footer && <div className="modal-f">{footer}</div>}
        </div>
    </div>;
}

export function Banner({ kind, icon, children, action }: { kind: 'info' | 'err' | 'warn'; icon?: string; children: ReactNode; action?: ReactNode }) {
    return <div className={`banner ${kind === 'warn' ? '' : `is-${kind}`}`} style={{ marginBottom: 12 }}>
        {icon && <Ico name={icon} />}<span>{children}</span>{action}
    </div>;
}

const STEP_MARK: Record<string, string> = { done: '✓', warn: '!', err: '✕', skip: '–' };

function JobStage({ step, index }: { step: JobStep; index: number }) {
    const { state, title, detail, children, progress, note } = step;
    const [open, setOpen] = useState(false);
    const active = state === 'now';
    useEffect(() => setOpen(active || state === 'err'), [active, state]);
    const mark = <span className="n">{STEP_MARK[state] || index + 1}</span>;
    const label = <span className="t">{title}{detail && (!children || !active || !open) && <span className="job-detail"> · {detail}</span>}</span>;
    if (!children?.length) return <li className={`is-${state}`}><div className="job-row">{mark}{label}</div></li>;
    const count = children.filter(s => s.state !== 'todo' && s.state !== 'now').length;
    return <li className={`is-${state}`}>
        <button type="button" className="job-row" aria-expanded={open} onClick={() => setOpen(v => !v)}>
            {mark}{label}<span className="job-count">{count} / {children.length}</span><Ico name="chev" />
        </button>
        <div className={`job-fold${open ? ' is-open' : ''}`} aria-hidden={!open}>
            <div><ol className="job-branch">
                {children.map((s, i) => <li key={i} className={`is-${s.state}`}>
                    <span className="job-node">{STEP_MARK[s.state]}</span>
                    <div>{s.title}{s.detail && !(s.state === 'warn' && s.detail === detail) && <span className="job-detail"> · {s.detail}</span>}
                        {active && s.state === 'now' && <>
                            {progress != null && <div className="bar sm"><i style={{ width: `${Math.round(progress * 100)}%` }} /></div>}
                            {note && <div className="job-detail">{note}</div>}
                        </>}
                    </div>
                </li>)}
            </ol></div>
        </div>
    </li>;
}

export function JobPanel({ job, onClose }: { job: Job; onClose?: () => void }) {
    const [log, setLog] = useState(false);
    const running = job.state === 'running';
    const warning = job.state === 'done' && job.steps.some(s => s.state === 'warn');
    return <div className="card job">
        <div className="card-h">
            {running ? <span className="spin" /> : <span className={`dot ${warning ? 'warn' : job.state === 'done' ? 'ok' : 'err'}`} />}
            <h3>{job.title}</h3>
            <span role="status" className={warning ? 'tag is-warn' : 'eyebrow'}>{running ? 'идёт' : warning ? 'Готово с предупреждением' : job.state === 'done' ? 'готово' : job.state === 'cancelled' ? 'остановлено' : 'не получилось'}</span>
        </div>
        <div className="card-b">
            <ol className="job-steps">
                {job.steps.map((s, i) => <JobStage key={`${job.id}-${i}`} step={s} index={i} />)}
            </ol>
            {running && !job.steps.some(s => s.children) && (job.progress !== null || job.note) && <div style={{ marginTop: 12 }}>
                {job.progress !== null && <div className="bar sm"><i style={{ width: `${Math.round(job.progress * 100)}%` }} /></div>}
                {job.note && <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>{job.note}</div>}
            </div>}
            {job.error && job.state !== 'running' && <div style={{ marginTop: 12 }}><Banner kind={job.state === 'cancelled' ? 'warn' : 'err'} icon="x">{job.error}</Banner></div>}
            {log && <pre className="job-log">{job.log.join('\n')}</pre>}
        </div>
        <div className="card-f">
            <button className="btn btn--sm btn--ghost" onClick={() => setLog(v => !v)}>{log ? 'Скрыть журнал' : 'Журнал'}</button>
            {running && job.cancellable && <button className="btn btn--sm btn--err spacer" onClick={() => call('/api/job/cancel', { id: job.id })}>Остановить</button>}
            {!running && onClose && <button className="btn btn--sm spacer" onClick={onClose}>Закрыть</button>}
        </div>
    </div>;
}

export function BlinkButton({ ip, label }: { ip: string; label?: boolean }) {
    const [state, setState] = useState<'idle' | 'on' | 'err'>('idle');
    const blink = async () => {
        setState('on');
        try {
            await call('/api/blink', { ip });
            window.setTimeout(() => setState('idle'), 4000);
        } catch {
            setState('err');
            window.setTimeout(() => setState('idle'), 3000);
        }
    };
    const title = state === 'err' ? 'Плата не мигнула' : 'Мигнуть светодиодами платы';
    if (label) return <button className="btn btn--sm btn--ghost" onClick={blink} title={title}>
        <Ico name="led" className={`ico ${state === 'on' ? 'is-lit' : state === 'err' ? 'is-bad' : ''}`} />Мигнуть</button>;
    return <button className="icon-btn" onClick={e => { e.stopPropagation(); blink(); }} title={title} aria-label={title}>
        <Ico name="led" className={`ico ${state === 'on' ? 'is-lit' : state === 'err' ? 'is-bad' : ''}`} /></button>;
}

export function boardLine(b: Board): string {
    const disk = b.disk_total ? `${Math.round(b.disk_total / 1e9)} ГБ` : '';
    return [b.model || 'плата', disk && `диск ${disk}`, b.number || b.version ? `версия ${b.number || b.version}` : '',
        b.aliases.length ? `ещё ${b.aliases.length === 1 ? 'адрес' : 'адреса'} ${b.aliases.map(short).join(', ')}` : ''].filter(Boolean).join(' · ');
}
