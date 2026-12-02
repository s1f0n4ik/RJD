import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { Modal } from '@rjd/app/Modal';
import { Select } from '@rjd/app/Select';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError } from '../api';
import { useFleet } from '../fleet';
import { crd, date, frameUrl, sizeText, type FleetDetection, type FramesStorage } from '../model';
import { useAlive } from './parts';

// Журнал парка (C3, ADR 0010): закрытые обнаружения всех машин, новые сверху. Картинка записи (C6) — главный кадр с рамкой,
// его присылает машина; по миниатюре — крупно, по строке — карточка машины
const PAGE = 100;
const REFRESH_MS = 30_000;
const DAY = 86_400_000;
const PERIODS = [
    { value: '1', label: 'за сутки' }, { value: '7', label: 'за неделю' }, { value: '30', label: 'за месяц' }, { value: '', label: 'за всё время' },
];
export const VERDICT: Record<string, { text: string; cls: string }> = {
    unverified: { text: 'не проверено', cls: 'muted' }, true: { text: 'подтверждено', cls: 'sm-ok' }, false: { text: 'ложное', cls: 'sm-warn' },
};

interface Page { items: FleetDetection[]; total: number; classes: string[]; zones: string[]; days: number }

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

// Картинка записи (C6): миниатюра открывает крупную, а не карточку машины; без картинки — место пустое
export function FrameThumb({ d, onOpen }: { d: FleetDetection; onOpen: (d: FleetDetection) => void }) {
    const [missing, setMissing] = useState(false);
    if (!d.frame || missing) return <span className="sm-thumb is-empty" aria-hidden="true"><Icon name="img" size={14} /></span>;
    return (
        <button type="button" className="sm-thumb" aria-label="Открыть картинку" onClick={e => { e.stopPropagation(); onOpen(d); }}>
            <img src={frameUrl(d)} alt="" loading="lazy" onError={() => setMissing(true)} />
        </button>
    );
}

export function FrameModal({ d, onClose }: { d: FleetDetection; onClose: () => void }) {
    return (
        <Modal title={`${d.class || 'Обнаружение'} · ${d.machine}`} onClose={onClose} size="mid" className="sm-frame-modal">
            <div className="modal-b">
                <img className="sm-frame" src={frameUrl(d)} alt="" />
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

function StorageLine({ storage, onEdit }: { storage: FramesStorage | null; onEdit: () => void }) {
    if (!storage) return null;
    return (
        <span className="sm-storage">
            {storage.problem ? <span className="sm-warn" title={storage.dir}><Icon name="warn" size={14} />Картинки не принимаются: {storage.problem}</span>
                : <span className="muted" title={storage.dir}>Картинки: {sizeText(storage.used)}{storage.limit_gb ? ` из ${storage.limit_gb} ГБ` : ''}</span>}
            <button className="btn btn--sm btn--ghost" onClick={onEdit}>Хранилище</button>
        </span>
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
    return (
        <section className="screen">
            <div className="sm-scroll">
                <section className="sm-panel">
                    <div className="sm-panel-h sm-journal-h">
                        <h3>Обнаружения парка</h3>
                        {page ? <span className="muted num">{page.total}</span> : null}
                        <StorageLine storage={storage} onEdit={() => setEditing(true)} />
                        <span className="spacer" />
                        {failed ? <button className="btn btn--sm btn--ghost sm-warn" onClick={() => void load()}><Icon name="warn" size={14} />Не обновился, повторить</button> : null}
                        <Select value={machine} onChange={setMachine} className="sm-audit-sel"
                            options={[{ value: '', label: 'все машины' }, ...machines.map(m => ({ value: String(m.id), label: m.name }))]} />
                        <Select value={period} onChange={setPeriod} className="sm-audit-sel" options={PERIODS} />
                        <Select value={cls} onChange={setCls} className="sm-audit-sel" options={option(page?.classes, 'все классы')} />
                        <Select value={zone} onChange={setZone} className="sm-audit-sel" options={option(page?.zones, 'все зоны')} />
                    </div>
                    <table className="tab">
                        <thead><tr><th className="sm-thumb-col">Кадр</th><th>Время</th><th>Машина</th><th>Класс</th><th>Зона</th><th className="c-hide">Камера</th><th className="c-hide">Координаты</th><th>Оценка</th></tr></thead>
                        <tbody>
                            {items === null ? <tr><td colSpan={8}>{failed ? <span className="muted">Журнал не загрузился</span> : <div className="skel" style={{ width: '70%' }} />}</td></tr>
                                : !items.length ? (
                                    <tr><td colSpan={8} className="muted">
                                        Обнаружений нет. Машины присылают закрытые обнаружения сами; сервер хранит их {page?.days ?? 365} дней.
                                    </td></tr>
                                ) : items.map(d => {
                                    const verdict = VERDICT[d.verdict] ?? VERDICT.unverified;
                                    return (
                                        <tr key={`${d.machine_id}:${d.id}:${d.started_at}`} className="sm-click" onClick={() => navigate(`/machines/${d.machine_id}`)}>
                                            <td className="sm-thumb-col"><FrameThumb d={d} onOpen={setOpen} /></td>
                                            <td className="src">{detectionTime(d)}</td>
                                            <td className="nm">{d.machine}</td>
                                            <td><ClassTag d={d} /></td>
                                            <td><ZoneTag d={d} /></td>
                                            <td className="c-hide">{d.camera || '—'}</td>
                                            <td className="c-hide mono">{d.lat != null && d.lon != null ? `${crd(d.lat)}, ${crd(d.lon)}` : <span className="muted">нет</span>}</td>
                                            <td className={verdict.cls} title={d.verdict_note || undefined}>{verdict.text}</td>
                                        </tr>
                                    );
                                })}
                        </tbody>
                    </table>
                    {more && items?.length ? (
                        <div style={{ padding: 10, textAlign: 'center' }}>
                            <button className="btn btn--sm btn--ghost" onClick={() => void load(items[items.length - 1])}>Показать ещё</button>
                        </div>
                    ) : null}
                </section>
            </div>
            {open ? <FrameModal d={open} onClose={() => setOpen(null)} /> : null}
            {editing && storage ? <StorageModal storage={storage} onClose={() => setEditing(false)}
                onDone={next => { setStorage(next); setEditing(false); }} /> : null}
        </section>
    );
}
