import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { Modal } from '@rjd/app/Modal';
import { Select } from '@rjd/app/Select';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError } from '../api';
import { useFleet } from '../fleet';
import { crd, date, frameUrl, plural, sizeText, type FleetDetection, type FramesStorage } from '../model';
import { machineTitle } from './garland';
import { useAlive } from './parts';
import { ClassMenu } from './ClassMenu';
import { Export } from './Export';
import { usePhone } from '../mobile/Phone';
import { PhoneJournal } from '../mobile/PhoneJournal';

// Журнал парка (C3, ADR 0010): закрытые обнаружения всех машин, новые сверху. Картинка записи (C6) — главный кадр, его
// присылает машина; рамку рисует машина или, если картинка пришла без неё, портал; по миниатюре — крупно, по строке — карточка машины
const PAGE = 100;
const REFRESH_MS = 30_000;
const DAY = 86_400_000;
export const PERIODS = [
    { value: '1', label: 'за сутки' }, { value: '7', label: 'за неделю' }, { value: '30', label: 'за месяц' }, { value: '', label: 'за всё время' },
];
export const VERDICT: Record<string, { text: string; cls: string }> = {
    unverified: { text: 'не проверено', cls: 'muted' }, true: { text: 'подтверждено', cls: 'sm-ok' }, false: { text: 'ложное', cls: 'sm-warn' },
};

export interface Page { items: FleetDetection[]; total: number; classes: string[]; zones: string[]; days: number }

export function detectionTime(d: FleetDetection): string {
    const end = d.ended_at && d.ended_at - d.started_at >= 1000 ? `, ${Math.round((d.ended_at - d.started_at) / 1000)} с` : '';
    return `${date(d.started_at)} ${new Date(d.started_at).toLocaleTimeString('ru-RU')}${end}`;
}

export function ClassTag({ d }: { d: FleetDetection }) {
    return <span className="tag"><i className="sw-col" style={{ background: d.color || 'var(--fg-3)' }} />{d.class || '—'}</span>;
}

export function ZoneTag({ d }: { d: FleetDetection }) {
    if (!d.zone) return <span className="muted">вне зон</span>;
    return <span className="tag"><i className="sw-col" style={{ background: d.zone.color || 'var(--fg-3)' }} />{d.zone.name || `зона ${d.zone.id}`}</span>;
}

// Рамка записи поверх миниатюры: viewBox в пикселях картинки и обрезка как у object-fit: cover, рамка совпадает с кадром
function ThumbBox({ d, size }: { d: FleetDetection; size: [number, number] | null }) {
    if (!d.box || !size) return null;
    const [w, h] = size;
    const [x, y, bw, bh] = d.box.box;
    return (
        <svg className="sm-thumb-box" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMidYMid slice" aria-hidden="true">
            <rect x={x * w} y={y * h} width={bw * w} height={bh * h} stroke={d.color || 'var(--acc)'} />
        </svg>
    );
}

// Рамка записи с подписью «класс NN%» поверх крупной картинки: слой совпадает с картинкой, рамка — в долях кадра
function FrameBoxLayer({ d }: { d: FleetDetection }) {
    if (!d.box) return null;
    const [x, y, w, h] = d.box.box;
    const color = d.color || 'var(--acc)';
    const text = `${d.class || '—'}${d.box.confidence != null ? ` ${Math.round(d.box.confidence * 100)}%` : ''}`;
    return (
        <span className="sm-frame-rect" style={{ left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%`, borderColor: color }}>
            <span className={`sm-frame-label${y < 0.06 ? ' is-in' : ''}`} style={{ background: color }}>{text}</span>
        </span>
    );
}

// Картинка записи (C6): миниатюра открывает крупную, а не карточку машины; без картинки — место пустое
export function FrameThumb({ d, onOpen }: { d: FleetDetection; onOpen: (d: FleetDetection) => void }) {
    const [missing, setMissing] = useState(false);
    if (!d.frame || missing) return <span className="sm-thumb is-empty" aria-hidden="true"><Icon name="img" size={14} /></span>;
    return (
        <button type="button" className="sm-thumb" aria-label="Открыть картинку" onClick={e => { e.stopPropagation(); onOpen(d); }}>
            <FrameImage d={d} onMissing={() => setMissing(true)} />
        </button>
    );
}

export function FrameImage({ d, onMissing }: { d: FleetDetection; onMissing?: () => void }) {
    const [size, setSize] = useState<[number, number] | null>(null);
    const [missing, setMissing] = useState(false);
    if (!d.frame || missing) return <Icon name="img" size={24} />;
    return <>
        <img src={frameUrl(d, true)} alt="" loading="lazy" onError={() => { setMissing(true); onMissing?.(); }}
            onLoad={e => setSize([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight])} />
        <ThumbBox d={d} size={size} />
    </>;
}

export function FrameModal({ d, onClose }: { d: FleetDetection; onClose: () => void }) {
    return (
        <Modal title={`${d.class || 'Обнаружение'} · ${d.machine}`} onClose={onClose} size="mid" className="sm-frame-modal">
            <div className="modal-b">
                <span className="sm-frame-wrap"><img className="sm-frame" src={frameUrl(d)} alt="" /><FrameBoxLayer d={d} /></span>
                <div className="sm-frame-meta"><span className="src">{detectionTime(d)}</span><ClassTag d={d} /><ZoneTag d={d} />
                    <span>{d.camera || '—'}</span>
                    {d.lat != null && d.lon != null ? <span className="mono">{crd(d.lat)}, {crd(d.lon)}</span> : null}</div>
            </div>
        </Modal>
    );
}

// Где сервер хранит картинки журнала и сколько: папка на сервере или на подключённом диске, предел объёма
function StorageModal({ storage, onClose, onDone }: { storage: FramesStorage; onClose: () => void; onDone: (s: FramesStorage) => void }) {
    const toast = useToast();
    const alive = useAlive();
    const [dir, setDir] = useState(storage.dir);
    const [limit, setLimit] = useState(String(storage.limit_gb));
    const [busy, setBusy] = useState(false);
    const limitOk = /^\d{1,6}$/.test(limit.trim());
    const submit = async () => {
        setBusy(true);
        try {
            onDone(await api<FramesStorage>('/frames', { method: 'PUT', json: { dir: dir.trim(), limit_gb: Number(limit.trim()) } }));
        } catch (err) {
            toast('Не сохранено', err instanceof ApiError ? err.detail : 'Сервер не ответил', 'err');
            if (alive.current) setBusy(false);
        }
    };
    return (
        <Modal title="Хранилище картинок" onClose={onClose} className="sm-storage-modal"
            footer={<><button className="btn btn--ghost spacer" onClick={onClose}>Отмена</button>
                <button className="btn btn--acc" disabled={busy || !dir.trim() || !limitOk} onClick={() => void submit()}>Сохранить</button></>}>
            <form className="modal-b sm-form" onSubmit={e => { e.preventDefault(); if (dir.trim() && limitOk) void submit(); }}>
                <div className="sm-f"><label htmlFor="fr-dir">Папка на сервере</label>
                    <input id="fr-dir" className="inp mono" value={dir} maxLength={500} autoFocus onChange={e => setDir(e.target.value)} /></div>
                <div className="sm-disks">
                    {storage.disks.map(disk => {
                        const path = disk.path === storage.roots[0] ? storage.default : `${disk.path}/rjd-frames`;
                        return (
                            <button key={disk.path} type="button" className={`sm-disk${dir.trim() === path ? ' is-on' : ''}`} onClick={() => setDir(path)}>
                                <span className="mono">{disk.path}</span><span className="muted">свободно {sizeText(disk.free)} из {sizeText(disk.total)}</span>
                            </button>
                        );
                    })}
                </div>
                <div className="sm-f"><label htmlFor="fr-limit">Предел, ГБ</label>
                    <input id="fr-limit" className="inp num" inputMode="numeric" value={limit} onChange={e => setLimit(e.target.value)} />
                    <span className="hint">Сверх предела удаляются самые старые картинки; 0 — без предела</span></div>
                <p className="hint">Уже сохранённые картинки остаются в прежней папке.</p>
            </form>
        </Modal>
    );
}


// Сводка вверху журнала: обнаружения парка за сутки (из снимков машин), за выбранный период, классы — быстрый фильтр, хранилище
function Summary({ page, period, storage, onStorage }:
    { page: Page | null; period: string; storage: FramesStorage | null; onStorage: () => void }) {
    const { machines } = useFleet();
    const day = machines.reduce((sum, m) => sum + (m.det.day ?? 0), 0);
    const last = machines.flatMap(m => m.det.last).sort((a, b) => b.at - a.at)[0];
    const share = storage && storage.limit_gb ? Math.min(100, (storage.used / (storage.limit_gb * 2 ** 30)) * 100) : null;
    return (
        <section className="sm-dsum">
            <div className="sm-big"><small>За сутки</small><b>{day}</b><span>{last ? `последнее ${last.t}` : 'по снимкам машин'}</span></div>
            <div className="sm-big"><small>{PERIODS.find(p => p.value === period)?.label.replace(/^за /, 'За ') ?? 'За период'}</small><b>{page ? page.total : '—'}</b><span>в журнале сервера</span></div>
            <span className="sumgap" />
            {storage ? (
                <div className="sm-dstore">
                    <div className="row"><Icon name="img" size={14} />Картинки журнала
                        <span className="num">{sizeText(storage.used)}{storage.limit_gb ? ` из ${storage.limit_gb} ГБ` : ''}</span></div>
                    {share != null ? <div className="bar sm"><i className={share >= 90 ? 'is-warn' : ''} style={{ width: `${share}%` }} /></div> : null}
                    <div className="row">{storage.problem ? <span className="sm-warn">Не принимаются: {storage.problem}</span> : <span className="muted" title={storage.dir}>хранятся {page?.days ?? 365} дней</span>}
                        <button className="btn btn--sm btn--ghost" onClick={onStorage}>Хранилище</button></div>
                </div>
            ) : null}
        </section>
    );
}

export function Detections() {
    const { machines } = useFleet();
    const navigate = useNavigate();
    const [open, setOpen] = useState<FleetDetection | null>(null);
    const [storage, setStorage] = useState<FramesStorage | null>(null);
    const [editing, setEditing] = useState(false);
    const loadStorage = useCallback(() => { api<FramesStorage>('/frames').then(setStorage, () => undefined); }, []);
    useEffect(() => {
        loadStorage();
        const timer = window.setInterval(() => { if (!document.hidden) loadStorage(); }, REFRESH_MS);
        return () => window.clearInterval(timer);
    }, [loadStorage]);
    const [machine, setMachine] = useState('');
    const [period, setPeriod] = useState('7');
    const [cls, setCls] = useState('');
    const [zone, setZone] = useState('');
    const [page, setPage] = useState<Page | null>(null);
    const [more, setMore] = useState(false);
    const [failed, setFailed] = useState(false);
    // Поколение выборки: ответ прежнего фильтра не смешивается с текущим
    const generation = useRef(0);
    const load = useCallback(async (after?: FleetDetection) => {
        const mine = after ? generation.current : ++generation.current;
        const query = new URLSearchParams({ limit: String(PAGE) });
        if (machine) query.set('machine', machine);
        if (period) query.set('start', String(Date.now() - Number(period) * DAY));
        if (cls) query.set('cls', cls);
        if (zone) query.set('zone', zone);
        if (after) {
            query.set('before_at', String(after.started_at));
            query.set('before_machine', String(after.machine_id));
            query.set('before_id', String(after.id));
        }
        try {
            const body = await api<Page>(`/detections?${query}`);
            if (mine !== generation.current) return;
            setPage(prev => (after && prev ? { ...body, items: [...prev.items, ...body.items] } : body));
            setMore(body.items.length === PAGE);
            setFailed(false);
        } catch {
            if (mine === generation.current) setFailed(true);
        }
    }, [machine, period, cls, zone]);
    useEffect(() => { setPage(null); void load(); }, [load]);
    // Новые обнаружения приходят с машин постоянно: первая страница обновляется сама
    useEffect(() => {
        const timer = window.setInterval(() => { if (!document.hidden) void load(); }, REFRESH_MS);
        return () => window.clearInterval(timer);
    }, [load]);
    const items = page?.items ?? null;
    const option = (list: string[] | undefined, all: string) => [{ value: '', label: all }, ...(list ?? []).map(v => ({ value: v, label: v }))];
    const phone = usePhone();
    const dialogs = <>
        {open && <FrameModal d={open} onClose={() => setOpen(null)} />}
        {editing && storage && <StorageModal storage={storage} onClose={() => setEditing(false)}
            onDone={next => { setStorage(next); setEditing(false); }} />}
    </>;
    if (phone) return <>
        <PhoneJournal {...{ page, period, setPeriod, machine, setMachine, cls, setCls, zone, setZone, storage, failed, more, load }}
            open={setOpen} edit={setEditing} />
        {dialogs}
    </>;
    return (
        <section className="screen">
            <div className="sm-scroll">
                <div className="sm-cpage">
                    <Summary page={page} period={period} storage={storage} onStorage={() => setEditing(true)} />
                    <div className="sm-dfilters">
                        <div className="seg" role="group" aria-label="Период">
                            {PERIODS.map(p => (
                                <button key={p.value} className={period === p.value ? 'is-on' : ''} aria-pressed={period === p.value} onClick={() => setPeriod(p.value)}>
                                    {p.label.replace(/^за /, '').replace(/^./, c => c.toUpperCase())}</button>
                            ))}
                        </div>
                        <Select value={machine} onChange={setMachine} className="sm-audit-sel"
                            options={[{ value: '', label: 'Все машины' }, ...machines.map(m => ({ value: String(m.id), label: machineTitle(m) }))]} />
                        <ClassMenu value={cls} select={setCls} options={page?.classes ?? []} />
                        <Select value={zone} onChange={setZone} className="sm-audit-sel" options={option(page?.zones, 'Все зоны')} />
                        <span className="spacer" />
                        {failed ? <button className="btn btn--sm btn--ghost sm-warn" onClick={() => void load()}><Icon name="warn" size={14} />Не обновился, повторить</button> : null}
                        {page ? <span className="sm-count">{page.total} {plural(page.total, 'запись', 'записи', 'записей')}</span> : null}
                        <Export machine={machine} period={period} cls={cls} zone={zone} classes={page?.classes ?? []} zones={page?.zones ?? []} />
                    </div>
                    <section className="journal" aria-label="Журнал обнаружений">
                        <div className="sm-cp-b sm-dlist">
                            {items === null ? (failed ? <span className="muted">Журнал не загрузился</span> : <div className="skel" style={{ width: '70%' }} />)
                                : !items.length ? <span className="muted">Обнаружений нет. Машины присылают закрытые обнаружения сами; сервер хранит их {page?.days ?? 365} дней.</span>
                                    : items.map(d => {
                                        const verdict = VERDICT[d.verdict] ?? VERDICT.unverified;
                                        const end = d.ended_at && d.ended_at - d.started_at >= 1000 ? `${Math.round((d.ended_at - d.started_at) / 1000)} с` : '';
                                        return (
                                            <div key={`${d.machine_id}:${d.id}:${d.started_at}`} className="sm-drow" role="link" tabIndex={0}
                                                onClick={() => navigate(`/machines/${d.machine_id}`)} onKeyDown={e => { if (e.key === 'Enter' && e.target === e.currentTarget) navigate(`/machines/${d.machine_id}`); }}>
                                                <span className="fr" onClick={e => e.stopPropagation()}><FrameThumb d={d} onOpen={setOpen} /></span>
                                                <span className="t"><b>{new Date(d.started_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</b>
                                                    <small>{date(d.started_at)}{end ? ` · ${end}` : ''}</small></span>
                                                <span className="m"><b>{d.machine}</b><small>{d.camera || 'камера неизвестна'}</small></span>
                                                <span className="tags"><ClassTag d={d} /><ZoneTag d={d} /></span>
                                                <span className="crd">{d.lat != null && d.lon != null ? `${crd(d.lat)}, ${crd(d.lon)}` : <span className="muted">нет координат</span>}</span>
                                                <span className={`sm-verdict ${verdict.cls}`} title={d.verdict_note || undefined}>{verdict.text}</span>
                                            </div>
                                        );
                                    })}
                        </div>
                        {more && items?.length ? (
                            <div className="sm-cp-f"><span className="muted">Показано {items.length}{page ? ` из ${page.total}` : ''}</span><span className="spacer" />
                                <button className="btn btn--sm" onClick={() => void load(items[items.length - 1])}>Показать ещё {PAGE}</button></div>
                        ) : null}
                    </section>
                </div>
            </div>
            {dialogs}
        </section>
    );
}
