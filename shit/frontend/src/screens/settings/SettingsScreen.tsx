import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import { Icon } from '../../app/Icons';
import { Modal, Switch, isModalOpen } from '../../app/Modal';
import { useSystem } from '../../app/SystemContext';
import { useToast } from '../../app/Toast';
import { reducedMotion } from '../../app/motion';
import type { Device } from '../../services/devices';
import { formatBytes } from '../devices/model';
import {
    MAX_HIGH, MIN_GAP, MIN_HIGH, MIN_LOW, STOP_PERCENT, disksLabel, poolApi, usePools,
    type Pool, type PoolVolume, type UnsuitableDisk, type VolumePatch,
} from './pool';
import GeneralSection from './GeneralSection';
import { isSettingsSection } from './sections';
import UpdateSection from './UpdateSection';
import RemoteSection from './RemoteSection';
import './settings.css';

const POLL_MS = 5000;
// Раскрытие настроек диска и бег чисел порогов
const EXPAND_MS = 200;
const COUNT_MS = 240;
const SAVED_MS = 400;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Время записей — настенное время изделия, как в архиве
const wall = (ms: number) => new Date(ms).toLocaleString('ru-RU', {
    timeZone: 'UTC', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
}).replace(',', '');

// Момент, когда диск видели подключённым, — настоящие unix ms службы
const seen = (ms: number | null) => (ms === null ? '—' : new Date(ms).toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
}).replace(',', ''));

const depth = (v: PoolVolume) => (v.segment_count && v.first_ms !== null && v.last_ms !== null
    ? `${wall(v.first_ms)} — ${wall(v.last_ms)}`
    : 'записей нет');

const percentOf = (used: number | null | undefined, total: number | null | undefined) =>
    (total ? Math.round((used ?? 0) / total * 100) : 0);
const usedPercent = (v: PoolVolume) => percentOf(v.used_bytes, v.total_bytes);

const share = (bytes: number, total: number) => Math.max(0, Math.min(100, bytes / total * 100));
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

// fuseblk в каталоге носителей монтирует только varan-media, и это exFAT (storage-service volumes.py)
const FS_NAMES: Record<string, string> = { ntfs: 'NTFS', ntfs3: 'NTFS', vfat: 'FAT32', msdos: 'FAT', exfat: 'exFAT', fuseblk: 'exFAT' };
const fsName = (fstype: string) => FS_NAMES[fstype] ?? fstype;
const baseName = (path: string) => path.split('/').filter(Boolean).pop() ?? path;

const percentText = (n: number) => String(n).replace('.', ',');
const percentLabel = (n: number) => `${percentText(n)} %`;

// Ключ раскрытой строки: том устройства или неподходящий диск по пути
const volumeKey = (deviceId: string, id: string) => `${deviceId}:${id}`;
const unsuitableKey = (deviceId: string, path: string) => `${deviceId}:unsuitable:${path}`;

type Mark = 'hi' | 'lo';

/** Пороги в правке: один диск за раз, до «Применить» живут только здесь. */
interface ThresholdEdit {
    key: string;
    high: number;
    low: number;
}

// Верхний ниже нижнего + 5 тянет нижний за собой
function moveMark(edit: ThresholdEdit, mark: Mark, percent: number): ThresholdEdit {
    if (mark === 'lo') return { ...edit, low: clamp(percent, MIN_LOW, edit.high - MIN_GAP) };
    const high = clamp(percent, MIN_HIGH, MAX_HIGH);
    return { ...edit, high, low: Math.min(edit.low, high - MIN_GAP) };
}

export default function SettingsScreen() {
    const { section = '' } = useParams();
    if (!isSettingsSection(section)) return <Navigate to="/settings/storage" replace />;
    if (section === 'remote') return <RemoteSection />;
    if (section === 'general') return <GeneralSection />;
    return section === 'update' ? <UpdateSection /> : <StorageSection />;
}

function VolumeTag({ v }: { v: PoolVolume }) {
    if (v.state === 'offline') return <span className="tag st-t-off">не подключён</span>;
    if (v.state === 'readonly') return <span className="tag is-warn">только чтение</span>;
    if (!v.enabled) return <span className="tag">выключен</span>;
    if (v.writing) return <span className="tag is-acc"><i className="dot acc" />пишется</span>;
    return v.internal ? null : <span className="tag">подключён</span>;
}

function PoolPill({ pool }: { pool: Pool }) {
    const { state, writing } = pool.summary;
    if (state === 'stuck') return <span className="pill err"><span className="dot" />писать некуда</span>;
    if (state === 'ring') {
        return (
            <span className="pill warn">
                <span className="dot" />
                <span className="seps">{writing && <span>«{writing}»</span>}<span>удаляются старые</span></span>
            </span>
        );
    }
    return writing ? <span className="pill ok"><span className="dot" />пишется на «{writing}»</span> : null;
}

const dotTone = (pool: Pool) => (pool.summary.state === 'stuck' ? 'err' : pool.summary.state === 'ring' ? 'warn' : 'ok');

// Число бежит от прежнего значения к новому и вспыхивает; текст ставим сами, мимо React
function Count({ value, format, className }: { value: number; format: (n: number) => string; className?: string }) {
    const ref = useRef<HTMLElement>(null);
    const shown = useRef<number | null>(null);
    const formatRef = useRef(format);
    formatRef.current = format;

    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return undefined;
        const fmt = formatRef.current;
        const from = shown.current;
        shown.current = value;
        if (from === null || from === value || reducedMotion()) {
            el.textContent = fmt(value);
            return undefined;
        }
        el.classList.remove('is-bump');
        void el.offsetWidth;
        el.classList.add('is-bump');
        // Время — по performance.now(): метка кадра бывает раньше вызова
        const start = performance.now();
        let raf = 0;
        const step = () => {
            const p = Math.min(1, (performance.now() - start) / COUNT_MS);
            el.textContent = fmt(p < 1 ? Math.round(from + (value - from) * (1 - (1 - p) ** 3)) : value);
            if (p < 1) raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
        // Итог — и по таймеру: кадры фоновой вкладки могут не прийти
        const done = window.setTimeout(() => { cancelAnimationFrame(raf); el.textContent = fmt(value); }, COUNT_MS + 40);
        return () => {
            cancelAnimationFrame(raf);
            clearTimeout(done);
            el.textContent = fmt(value);
        };
    }, [value]);

    return <b ref={ref} className={className} />;
}

// Настройки под строкой: высота раскрывается, содержимое живёт, только пока раскрыто
function Expand({ open, children }: { open: boolean; children: React.ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    const [mounted, setMounted] = useState(open);
    const [shown, setShown] = useState(open);

    // Содержимое легло в DOM свёрнутым — пересчёт раскладки фиксирует 0fr, затем раскрываем
    useLayoutEffect(() => {
        if (!open) return;
        if (!mounted) { setMounted(true); return; }
        if (!shown) {
            void ref.current?.offsetHeight;
            setShown(true);
        }
    }, [open, mounted, shown]);

    useEffect(() => {
        if (open) return undefined;
        setShown(false);
        if (reducedMotion()) {
            setMounted(false);
            return undefined;
        }
        const timer = window.setTimeout(() => setMounted(false), EXPAND_MS + 20);
        return () => clearTimeout(timer);
    }, [open]);

    return <div ref={ref} className={`st-bw${shown ? ' is-open' : ''}`}><div>{mounted && children}</div></div>;
}

function StorageSection() {
    const { devices } = useSystem();
    const toast = useToast();
    const { pools, errors, put, reload } = usePools(devices, POLL_MS);

    const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
    const [edit, setEdit] = useState<ThresholdEdit | null>(null);
    const [saved, setSaved] = useState<string | null>(null);
    const [forgetting, setForgetting] = useState<{ deviceId: string; v: PoolVolume } | null>(null);

    const toggle = (key: string) => {
        setOpen(prev => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
        // Свёрнутый диск бросает свою правку порогов
        if (edit?.key === key) setEdit(null);
    };

    // Esc отменяет правку порогов, следующий — сворачивает все диски; модалкам уступает
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape' || isModalOpen()) return;
            if (edit) setEdit(null);
            else setOpen(new Set());
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [edit]);

    useEffect(() => {
        if (!saved) return undefined;
        const timer = window.setTimeout(() => setSaved(null), SAVED_MS);
        return () => clearTimeout(timer);
    }, [saved]);

    // Правка применяется сразу; ответ — свежий снимок пула
    const apply = async (deviceId: string, action: () => Promise<Pool>, fail: string) => {
        try {
            put(deviceId, await action());
        } catch (e) {
            toast(fail, message(e), 'err');
            void reload();
        }
    };

    const actions = (deviceId: string): VolumeActions => ({
        update: (id, patch) => apply(deviceId, () => poolApi.update(deviceId, id, patch), 'Не удалось сохранить'),
        reorder: ids => void apply(deviceId, () => poolApi.reorder(deviceId, ids), 'Порядок записи не сохранён'),
        // Пороги видны новыми сразу, ответ службы их подтверждает
        saveThresholds: (v, high, low) => {
            const pool = pools[deviceId];
            if (pool) put(deviceId, { ...pool, volumes: pool.volumes.map(x => (x.id === v.id ? { ...x, high, low } : x)) });
            setEdit(null);
            setSaved(volumeKey(deviceId, v.id));
            void apply(deviceId, () => poolApi.update(deviceId, v.id, { high, low }), 'Пороги не сохранены');
        },
        forget: v => setForgetting({ deviceId, v }),
    });

    const forget = async () => {
        const target = forgetting;
        setForgetting(null);
        if (!target) return;
        try {
            const { removed } = await poolApi.forget(target.deviceId, target.v.id);
            const key = volumeKey(target.deviceId, target.v.id);
            setOpen(prev => new Set([...prev].filter(k => k !== key)));
            toast(`Диск «${target.v.name}» забыт`, `Удалено из индекса сегментов: ${removed}`, 'ok');
        } catch (e) {
            toast('Диск не забыт', message(e), 'err');
        }
        void reload();
    };

    if (!devices.length) {
        return (
            <section className="screen mod-screen st-screen">
                <div className="notice">
                    <Icon name="warn" className="ico" />
                    <h2>Устройства не добавлены</h2>
                </div>
            </section>
        );
    }

    return (
        <section className="screen mod-screen st-screen">
            <div className="st-scroll">
                {devices.map(d => (
                    <DevicePanel
                        key={d.id}
                        device={d}
                        pool={pools[d.id]}
                        stale={!!errors[d.id]}
                        open={open}
                        onToggle={toggle}
                        edit={edit}
                        onEdit={setEdit}
                        saved={saved}
                        actions={actions(d.id)}
                        onRetry={() => void reload()}
                    />
                ))}
            </div>

            {forgetting && (
                <Modal
                    title={`Забыть «${forgetting.v.name}»?`}
                    className="modal--confirm"
                    onClose={() => setForgetting(null)}
                    footer={(
                        <>
                            <button type="button" className="btn btn--ghost spacer" onClick={() => setForgetting(null)}>Отмена</button>
                            <button type="button" className="btn btn--err" onClick={() => void forget()}>
                                <Icon name="trash" size={15} />
                                Забыть
                            </button>
                        </>
                    )}
                >
                    <div className="modal-b">
                        <div className="kv"><span className="k">Сегментов</span><span className="v">{forgetting.v.segment_count.toLocaleString('ru-RU')}</span></div>
                        <div className="kv"><span className="k">Архив</span><span className="v">{formatBytes(forgetting.v.records_bytes)}</span></div>
                        <div className="kv"><span className="k">Глубина</span><span className="v">{depth(forgetting.v)}</span></div>
                        <div className="kv"><span className="k">Был подключён</span><span className="v">{seen(forgetting.v.seen_ms)}</span></div>
                    </div>
                </Modal>
            )}
        </section>
    );
}

interface VolumeActions {
    update: (id: string, patch: VolumePatch) => Promise<void>;
    reorder: (ids: string[]) => void;
    saveThresholds: (v: PoolVolume, high: number, low: number) => void;
    forget: (v: PoolVolume) => void;
}

interface PanelProps {
    device: Device;
    // undefined — ещё грузится; null — служба хранения не ответила ни разу
    pool: Pool | null | undefined;
    stale: boolean;
    open: ReadonlySet<string>;
    onToggle: (key: string) => void;
    edit: ThresholdEdit | null;
    onEdit: EditSetter;
    saved: string | null;
    actions: VolumeActions;
    onRetry: () => void;
}

type EditSetter = React.Dispatch<React.SetStateAction<ThresholdEdit | null>>;

const COLUMNS = <div className="st-r is-head"><span /><span>№</span><span>Диск</span><span>Занято</span><span>Архив устройства</span><span>Состояние</span><span /></div>;

// Устройство — своя панель: заголовок с состоянием пула, шапка колонок, диски
function DevicePanel({ device, pool, stale, open, onToggle, edit, onEdit, saved, actions, onRetry }: PanelProps) {
    const dot = pool === undefined ? '' : !pool || stale ? ' warn' : ` ${dotTone(pool)}`;

    return (
        <section className="st-dev">
            <header className="st-dh">
                <span className="st-who">
                    <i className={`dot${dot}`} />
                    <h3>{device.name}</h3>
                    <span className="st-addr">{device.ip}</span>
                </span>
                {pool && (
                    <span className="seps">
                        <span>{disksLabel(pool.summary.disk_count)}</span>
                        <span>{formatBytes(pool.summary.total_bytes)}</span>
                        <span>свободно {formatBytes(pool.summary.free_bytes)}</span>
                        {pool.unsuitable.length > 0 && <span className="st-bad-n">{pool.unsuitable.length} не подходит</span>}
                    </span>
                )}
                <span className="st-end">{pool && <PoolPill pool={pool} />}</span>
            </header>

            {pool && stale && (
                <div className="banner is-err st-stale" role="status">
                    <Icon name="warn" size={15} />
                    Служба хранения не отвечает. Показаны последние данные.
                </div>
            )}

            {pool === undefined && <Skeleton />}

            {pool === null && (
                <div className="st-dead">
                    <Icon name="warn" size={16} />
                    Служба хранения не отвечает, данных о дисках нет.
                    <button type="button" className="btn btn--sm" onClick={onRetry}>
                        <Icon name="refresh" size={14} />
                        Повторить
                    </button>
                </div>
            )}

            {pool && (
                <>
                    {COLUMNS}
                    <VolumeTable
                        deviceId={device.id}
                        pool={pool}
                        open={open}
                        onToggle={onToggle}
                        edit={edit}
                        onEdit={onEdit}
                        saved={saved}
                        actions={actions}
                    />
                    {pool.unsuitable.map(u => {
                        const key = unsuitableKey(device.id, u.path);
                        return <UnsuitableRow key={key} u={u} isOpen={open.has(key)} onToggle={() => onToggle(key)} />;
                    })}
                </>
            )}
        </section>
    );
}

function Skeleton() {
    return (
        <>
            {['w80', 'w60'].map(w => (
                <div key={w} className="st-r is-sk" aria-hidden="true">
                    <span /><span />
                    <span className="st-nm"><i className={`st-sk ${w}`} /><i className="st-sk w40" /></span>
                    <span className="st-use"><i className="st-sk" /></span>
                    <span className="st-arc"><i className="st-sk w60" /></span>
                    <span /><span />
                </div>
            ))}
        </>
    );
}

// Строка раскрывается нажатием или Enter/пробелом, когда фокус на ней самой
const rowKeys = (onToggle: () => void) => (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    onToggle();
};

interface TableProps {
    deviceId: string;
    pool: Pool;
    open: ReadonlySet<string>;
    onToggle: (key: string) => void;
    edit: ThresholdEdit | null;
    onEdit: EditSetter;
    saved: string | null;
    actions: VolumeActions;
}

// Тома в порядке записи: внутренний первым и на месте, внешние перетаскиваются за ручку
function VolumeTable({ deviceId, pool, open, onToggle, edit, onEdit, saved, actions }: TableProps) {
    const externals = pool.volumes.filter(v => !v.internal).map(v => v.id);
    const byId = new Map(pool.volumes.map(v => [v.id, v]));

    // Строка перетаскивается, только пока нажата её ручка
    const [armed, setArmed] = useState<string | null>(null);
    const [drag, setDrag] = useState<{ id: string; order: string[] } | null>(null);

    const order = drag?.order ?? externals;
    const rows = [
        ...pool.volumes.filter(v => v.internal),
        ...order.map(id => byId.get(id)).filter((v): v is PoolVolume => !!v),
    ];

    const dragOver = (overId: string) => {
        if (!drag || overId === drag.id || !order.includes(overId)) return;
        const next = order.filter(id => id !== drag.id);
        next.splice(order.indexOf(overId), 0, drag.id);
        setDrag({ ...drag, order: next });
    };

    const dragEnd = () => {
        if (drag && drag.order.join() !== externals.join()) actions.reorder(drag.order);
        setDrag(null);
        setArmed(null);
    };

    return (
        <>
            {rows.map(v => {
                const key = volumeKey(deviceId, v.id);
                const isOpen = open.has(key);
                const own = edit?.key === key ? edit : null;
                // Сдвиги считаются от актуальной правки: быстрые нажатия не теряются
                const move = (mark: Mark, percent: number) =>
                    onEdit(prev => (prev?.key === key ? moveMark(prev, mark, percent) : prev));
                const step = (mark: Mark, delta: number) =>
                    onEdit(prev => (prev?.key === key ? moveMark(prev, mark, (mark === 'hi' ? prev.high : prev.low) + delta) : prev));
                const commit = () => { if (own) actions.saveThresholds(v, own.high, own.low); };
                const n = order.indexOf(v.id) + 1;

                return (
                    <Fragment key={v.id}>
                        <div
                            className={`st-r${isOpen ? ' is-open' : ''}${v.state === 'offline' ? ' is-off' : ''}`
                                + `${!v.enabled ? ' is-dis' : ''}${drag?.id === v.id ? ' is-drag' : ''}`}
                            role="button"
                            tabIndex={0}
                            aria-expanded={isOpen}
                            draggable={armed === v.id}
                            onDragStart={e => {
                                e.dataTransfer.effectAllowed = 'move';
                                e.dataTransfer.setData('text/plain', v.id);
                                setDrag({ id: v.id, order: externals });
                            }}
                            onDragOver={e => { if (drag) { e.preventDefault(); dragOver(v.id); } }}
                            onDragEnd={dragEnd}
                            onClick={() => onToggle(key)}
                            onKeyDown={rowKeys(() => onToggle(key))}
                        >
                            {v.internal ? (
                                <span className="st-lock" data-tip="Встроенная память пишется первой"><Icon name="lock" size={13} /></span>
                            ) : (
                                <span
                                    className="st-grip"
                                    data-tip="Перетащить: порядок записи"
                                    onPointerDown={() => {
                                        setArmed(v.id);
                                        window.addEventListener('pointerup', () => setArmed(null), { once: true });
                                    }}
                                    onClick={e => e.stopPropagation()}
                                >
                                    <Icon name="grip" size={14} />
                                </span>
                            )}
                            {v.internal ? <span /> : <span className="st-no">{n}</span>}
                            <span className="st-nm"><b>{v.name}</b><small>{v.path ?? ''}</small></span>
                            <span className="st-use">
                                <Meter
                                    v={v}
                                    high={own?.high}
                                    low={own?.low}
                                    onMove={own ? move : undefined}
                                    onStep={step}
                                    onCommit={commit}
                                />
                                {own ? (
                                    <span className="st-sc">
                                        <span className="is-lo" style={{ left: `max(${own.low}%, 34px)` }}>{percentLabel(own.low)}</span>
                                        <span className="is-hi" style={{ left: `min(${own.high}%, calc(100% - 34px))` }}>{percentLabel(own.high)}</span>
                                    </span>
                                ) : (
                                    <span className="t">
                                        {v.total_bytes ? (
                                            <>
                                                <span className="st-lg"><i />архив устройства</span>
                                                <span className="st-lg"><i className="is-oth" />прочее</span>
                                                <span className="seps">
                                                    <span>{usedPercent(v)} %</span>
                                                    <span>{formatBytes(v.used_bytes)} из {formatBytes(v.total_bytes)}</span>
                                                </span>
                                            </>
                                        ) : <span>последний раз {seen(v.seen_ms)}</span>}
                                    </span>
                                )}
                            </span>
                            <span className="st-arc">
                                <b>{v.segment_count ? formatBytes(v.records_bytes) : '—'}</b>
                                <small>{depth(v)}</small>
                            </span>
                            <span><VolumeTag v={v} /></span>
                            <span className="st-chev"><Icon name="chev" size={13} /></span>
                        </div>
                        <Expand open={isOpen}>
                            <VolumeBand
                                deviceId={deviceId}
                                v={v}
                                position={v.internal ? null : { n, of: externals.length }}
                                edit={own}
                                saved={saved === key}
                                onStartEdit={() => onEdit({ key, high: v.high, low: v.low })}
                                onApply={commit}
                                onCancel={() => onEdit(null)}
                                onUpdate={patch => actions.update(v.id, patch)}
                                onForget={() => actions.forget(v)}
                            />
                        </Expand>
                    </Fragment>
                );
            })}
        </>
    );
}

interface MeterProps {
    v: PoolVolume;
    high?: number;
    low?: number;
    // Правка порогов: метки на полосе тянут мышью, пальцем и стрелками
    onMove?: (mark: Mark, percent: number) => void;
    onStep?: (mark: Mark, delta: number) => void;
    onCommit?: () => void;
}

// Полоса тома: записи устройства, прочее занятое и пороги
function Meter({ v, high = v.high, low = v.low, onMove, onStep, onCommit }: MeterProps) {
    const track = useRef<HTMLDivElement>(null);
    const dragging = useRef<Mark | null>(null);
    const [held, setHeld] = useState(false);

    if (!v.total_bytes) return <div className="st-m is-none" />;

    const used = v.used_bytes ?? 0;
    const rec = share(v.records_bytes, v.total_bytes);
    const other = share(Math.max(0, used - v.records_bytes), v.total_bytes);
    const tone = v.writing ? (usedPercent(v) >= high ? ' is-full' : ' is-writing')
        : v.state === 'readonly' ? ' is-ro' : !v.enabled ? ' is-dis' : '';
    const editing = !!onMove;

    const at = (x: number) => {
        const r = track.current!.getBoundingClientRect();
        return Math.round((x - r.left) / r.width * 100);
    };

    // Нажатие по метке берёт её, по полосе — подзывает ближайшую
    const down = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!onMove) return;
        e.preventDefault();
        e.stopPropagation();
        const handle = (e.target as HTMLElement).closest<HTMLElement>('[data-mark]');
        const percent = at(e.clientX);
        const mark: Mark = handle
            ? handle.dataset.mark as Mark
            : Math.abs(percent - high) <= Math.abs(percent - low) ? 'hi' : 'lo';
        e.currentTarget.setPointerCapture(e.pointerId);
        dragging.current = mark;
        setHeld(true);
        if (!handle) onMove(mark, percent);
    };

    const up = () => {
        const mark = dragging.current;
        dragging.current = null;
        setHeld(false);
        if (mark) track.current?.querySelector<HTMLElement>(`[data-mark="${mark}"]`)?.focus({ preventScroll: true });
    };

    const keys = (mark: Mark) => (e: React.KeyboardEvent<HTMLSpanElement>) => {
        if (!onMove) return;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            e.stopPropagation();
            onStep?.(mark, (e.shiftKey ? 5 : 1) * (e.key === 'ArrowRight' ? 1 : -1));
        } else if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            onCommit?.();
        }
    };

    return (
        <div
            ref={track}
            className={`st-m${tone}${editing ? ' is-edit' : ''}${held ? ' is-dragging' : ''}`}
            onPointerDown={editing ? down : undefined}
            onPointerMove={editing ? e => { if (dragging.current) onMove!(dragging.current, at(e.clientX)); } : undefined}
            onPointerUp={editing ? up : undefined}
            onPointerCancel={editing ? up : undefined}
            onClick={editing ? e => e.stopPropagation() : undefined}
        >
            <i className="st-rec" style={{ width: `${rec}%` }} />
            <i className="st-oth" style={{ left: `${rec}%`, width: `${other}%` }} />
            <i className="st-lo" style={{ left: `${low}%` }} />
            <i className="st-hi" style={{ left: `${high}%` }} />
            {editing && (
                <>
                    <i className="st-zone" style={{ left: `${low}%`, width: `${high - low}%` }} />
                    <span
                        className="st-h is-lo"
                        data-mark="lo"
                        role="slider"
                        tabIndex={0}
                        aria-label="Удаление до"
                        aria-valuemin={MIN_LOW}
                        aria-valuemax={high - MIN_GAP}
                        aria-valuenow={low}
                        style={{ left: `${low}%` }}
                        onKeyDown={keys('lo')}
                    />
                    <span
                        className="st-h is-hi"
                        data-mark="hi"
                        role="slider"
                        tabIndex={0}
                        aria-label="Начало удаления"
                        aria-valuemin={MIN_HIGH}
                        aria-valuemax={MAX_HIGH}
                        aria-valuenow={high}
                        style={{ left: `${high}%` }}
                        onKeyDown={keys('hi')}
                    />
                </>
            )}
        </div>
    );
}

interface BandProps {
    deviceId: string;
    v: PoolVolume;
    // Место в порядке записи внешнего тома; у встроенного — null
    position: { n: number; of: number } | null;
    edit: ThresholdEdit | null;
    saved: boolean;
    onStartEdit: () => void;
    onApply: () => void;
    onCancel: () => void;
    onUpdate: (patch: VolumePatch) => Promise<void>;
    onForget: () => void;
}

// Настройки диска под строкой: диск, пороги очистки, архив этого устройства
function VolumeBand({ deviceId, v, position, edit, saved, onStartEdit, onApply, onCancel, onUpdate, onForget }: BandProps) {
    const toast = useToast();

    // Черновик названия живёт, пока поле в работе; опрос его не перетирает
    const [name, setName] = useState<string | null>(null);
    const [foreign, setForeign] = useState<Array<{ device_id: string; bytes: number }>>([]);
    const [clearing, setClearing] = useState<{ device_id: string; bytes: number } | null>(null);

    // Чужие архивы считаются обходом каталога — один раз на раскрытие диска
    const attached = !v.internal && v.state !== 'offline';
    useEffect(() => {
        if (!attached) { setForeign([]); return undefined; }
        let alive = true;
        poolApi.foreign(deviceId, v.id)
            .then(result => { if (alive) setForeign(result.devices); })
            .catch(() => { if (alive) setForeign([]); });
        return () => { alive = false; };
    }, [deviceId, v.id, attached]);

    const commitName = () => {
        if (name === null) return;
        const next = name.trim();
        setName(null);
        if (next !== v.custom_name) void onUpdate({ name: next });
    };

    const clear = async () => {
        const target = clearing;
        setClearing(null);
        if (!target) return;
        try {
            await poolApi.clearForeign(deviceId, v.id, target.device_id);
            setForeign(list => list.filter(f => f.device_id !== target.device_id));
            toast('Архив удалён', `${target.device_id} · ${formatBytes(target.bytes)}`, 'ok');
        } catch (e) {
            toast('Архив не удалён', message(e), 'err');
        }
    };

    const high = edit ? edit.high : v.high;
    const low = edit ? edit.low : v.low;
    const total = v.total_bytes;
    const abs = (percent: number) => (total ? formatBytes(total * percent / 100) : '—');

    return (
        <div className="st-band">
            <div className="st-bc">
                <h5>Диск</h5>
                <div className="st-fgrid">
                    {!v.internal && (
                        <>
                            <label htmlFor={`st-name-${v.id}`}>Название</label>
                            <input
                                id={`st-name-${v.id}`}
                                className="inp inp--text"
                                value={name ?? v.custom_name}
                                placeholder={v.custom_name ? '' : v.name}
                                maxLength={64}
                                onChange={e => setName(e.target.value)}
                                onBlur={commitName}
                                onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                            />
                            <label>Запись</label>
                            <Switch on={v.enabled} onToggle={on => void onUpdate({ enabled: on })}>{null}</Switch>
                        </>
                    )}
                    <label>Ёмкость</label>
                    <span className="ro">{total ? formatBytes(total) : '—'}</span>
                    <label>Путь</label>
                    <span className="ro" title={v.path ?? undefined}>{v.path ?? '—'}</span>
                    <label>Порядок записи</label>
                    <span className="ro">{position ? `${position.n} из ${position.of}` : 'первый, всегда'}</span>
                </div>
                {v.internal && (
                    <p className="st-hint"><Icon name="lock" size={12} />Встроенную память нельзя выключить и переименовать.</p>
                )}
            </div>

            <div className={`st-bc${saved ? ' is-saved' : ''}`}>
                {/* Заголовок и кнопки — первая строка той же сетки, что и числа: правый край общий */}
                <div className="st-thv">
                    <h5 className="st-thh">Пороги очистки</h5>
                    <span className="st-tha">
                        {total ? (edit ? (
                            <>
                                <button type="button" className="st-mini is-acc" onClick={onApply} autoFocus>
                                    <Icon name="check" size={14} />
                                    Применить
                                </button>
                                <button type="button" className="st-mini" onClick={onCancel}>Отмена</button>
                            </>
                        ) : (
                            <button type="button" className="st-mini" onClick={onStartEdit}>Изменить</button>
                        )) : null}
                    </span>

                    <span className="l"><i className="is-hi" />Начало удаления</span>
                    <Count className="p is-hi" value={high} format={percentLabel} />
                    <Count className="a" value={high} format={abs} />

                    <span className="l"><i className="is-lo" />Удаление до</span>
                    <Count className="p" value={low} format={percentLabel} />
                    <Count className="a" value={low} format={abs} />

                    <span className="l"><i />Остановка записи</span>
                    <b className="p is-dim">{STOP_PERCENT} %</b>
                    <b className="a">{abs(STOP_PERCENT)}</b>
                </div>
                {!total && <p className="st-hint">Пороги меняются, когда диск подключён.</p>}
            </div>

            <div className="st-bc">
                <h5>Архив этого устройства</h5>
                <div>
                    <div className="kv"><span className="k">Объём</span><span className="v">{v.segment_count ? formatBytes(v.records_bytes) : '—'}</span></div>
                    <div className="kv"><span className="k">Сегментов</span><span className="v">{v.segment_count.toLocaleString('ru-RU')}</span></div>
                    <div className="kv"><span className="k">Глубина</span><span className="v">{depth(v)}</span></div>
                    {v.state === 'offline' && (
                        <div className="kv"><span className="k">Был подключён</span><span className="v">{seen(v.seen_ms)}</span></div>
                    )}
                </div>

                {foreign.length > 0 && (
                    <>
                        <h5>Чужие архивы <span className="st-addr">{foreign.length}</span></h5>
                        {foreign.map(f => (
                            <div key={f.device_id} className="st-fr">
                                <Icon name="dev" size={14} />
                                <b>{f.device_id}</b>
                                <span className="num">{formatBytes(f.bytes)}</span>
                                <button
                                    type="button"
                                    className="icon-btn is-err"
                                    data-tip={`Удалить архив ${f.device_id}`}
                                    onClick={() => setClearing(f)}
                                >
                                    <Icon name="trash" size={14} />
                                </button>
                            </div>
                        ))}
                    </>
                )}

                {v.state === 'offline' && (
                    <button type="button" className="btn btn--err btn--sm st-forget" onClick={onForget}>
                        <Icon name="trash" size={14} />
                        Забыть диск
                    </button>
                )}
            </div>

            {clearing && (
                <Modal
                    title={`Удалить архив ${clearing.device_id}?`}
                    className="modal--confirm"
                    onClose={() => setClearing(null)}
                    footer={(
                        <>
                            <button type="button" className="btn btn--ghost spacer" onClick={() => setClearing(null)}>Отмена</button>
                            <button type="button" className="btn btn--err" onClick={() => void clear()}>
                                <Icon name="trash" size={15} />
                                Удалить
                            </button>
                        </>
                    )}
                >
                    <div className="modal-b">
                        <div className="kv"><span className="k">Диск</span><span className="v">{v.name}</span></div>
                        <div className="kv"><span className="k">Объём</span><span className="v">{formatBytes(clearing.bytes)}</span></div>
                    </div>
                </Modal>
            )}
        </div>
    );
}

// Подключённый диск, на который писать нельзя: обычная строка с ошибкой в конце списка
function UnsuitableRow({ u, isOpen, onToggle }: { u: UnsuitableDisk; isOpen: boolean; onToggle: () => void }) {
    const bad = u.reason === 'fs';
    const total = u.total_bytes ?? null;
    const fs = fsName(u.fstype);

    return (
        <>
            <div
                className={`st-r is-bad${isOpen ? ' is-open' : ''}`}
                role="button"
                tabIndex={0}
                aria-expanded={isOpen}
                onClick={onToggle}
                onKeyDown={rowKeys(onToggle)}
            >
                <span className={`st-bad-i${bad ? '' : ' is-warn'}`} data-tip="Запись на диск невозможна"><Icon name="warn" size={14} /></span>
                <span />
                <span className="st-nm"><b>{baseName(u.path)}</b><small>{u.path}</small></span>
                <span className="st-use">
                    {total ? (
                        <div className="st-m is-bad"><i className="st-oth" style={{ left: 0, width: `${share(u.used_bytes ?? 0, total)}%` }} /></div>
                    ) : <div className="st-m is-none" />}
                    <span className="t">
                        {total ? (
                            <span className="seps">
                                <span>{percentOf(u.used_bytes, total)} %</span>
                                <span>{formatBytes(u.used_bytes)} из {formatBytes(total)}</span>
                            </span>
                        ) : <span>объём неизвестен</span>}
                    </span>
                </span>
                <span className="st-arc"><b>—</b><small>{bad ? `${fs} — не поддерживается` : 'метка не записана'}</small></span>
                <span>{bad ? <span className="tag is-err">не подходит</span> : <span className="tag is-warn">только чтение</span>}</span>
                <span className="st-chev"><Icon name="chev" size={13} /></span>
            </div>
            <Expand open={isOpen}>
                <div className="st-band">
                    <div className="st-bc">
                        <h5>Диск</h5>
                        <div className="st-fgrid">
                            <label>Ёмкость</label>
                            <span className="ro">{total ? formatBytes(total) : '—'}</span>
                            <label>Путь</label>
                            <span className="ro" title={u.path}>{u.path}</span>
                            <label>Файловая система</label>
                            <span className="ro">{fs}</span>
                        </div>
                    </div>
                    <div className={`st-bc st-why${bad ? '' : ' is-warn'}`}>
                        <h5><Icon name="warn" size={14} />Почему сюда не пишется</h5>
                        {bad ? (
                            <>
                                <p>На диске файловая система <b>{fs}</b>. Архив пишется на exFAT и ext4.</p>
                                <p className="st-hint">
                                    Отформатируйте диск в exFAT на компьютере и подключите снова — он встанет в конец порядка записи.
                                    Данные на диске при форматировании пропадут.
                                </p>
                            </>
                        ) : (
                            <>
                                <p>Не удалось записать на диск служебную метку: он подключён <b>только для чтения</b>.</p>
                                <p className="st-hint">Проверьте диск на ошибки на компьютере или снимите защиту от записи и подключите снова.</p>
                            </>
                        )}
                    </div>
                </div>
            </Expand>
        </>
    );
}
