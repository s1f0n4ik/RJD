import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { Select } from '@rjd/app/Select';
import { api } from '../api';
import { useFleet } from '../fleet';
import { crd, date, type FleetDetection } from '../model';

// Журнал парка (C3, ADR 0010): закрытые обнаружения всех машин, новые сверху. Снимки кадров остаются на машинах —
// по строке открывается карточка машины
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

export function Detections() {
    const { machines } = useFleet();
    const navigate = useNavigate();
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
                        <span className="spacer" />
                        {failed ? <button className="btn btn--sm btn--ghost sm-warn" onClick={() => void load()}><Icon name="warn" size={14} />Не обновился, повторить</button> : null}
                        <Select value={machine} onChange={setMachine} className="sm-audit-sel"
                            options={[{ value: '', label: 'все машины' }, ...machines.map(m => ({ value: String(m.id), label: m.name }))]} />
                        <Select value={period} onChange={setPeriod} className="sm-audit-sel" options={PERIODS} />
                        <Select value={cls} onChange={setCls} className="sm-audit-sel" options={option(page?.classes, 'все классы')} />
                        <Select value={zone} onChange={setZone} className="sm-audit-sel" options={option(page?.zones, 'все зоны')} />
                    </div>
                    <table className="tab">
                        <thead><tr><th>Время</th><th>Машина</th><th>Класс</th><th>Зона</th><th className="c-hide">Камера</th><th className="c-hide">Координаты</th><th>Оценка</th></tr></thead>
                        <tbody>
                            {items === null ? <tr><td colSpan={7}>{failed ? <span className="muted">Журнал не загрузился</span> : <div className="skel" style={{ width: '70%' }} />}</td></tr>
                                : !items.length ? (
                                    <tr><td colSpan={7} className="muted">
                                        Обнаружений нет. Машины присылают закрытые обнаружения сами; сервер хранит их {page?.days ?? 365} дней.
                                    </td></tr>
                                ) : items.map(d => {
                                    const verdict = VERDICT[d.verdict] ?? VERDICT.unverified;
                                    return (
                                        <tr key={`${d.machine_id}:${d.id}:${d.started_at}`} className="sm-click" onClick={() => navigate(`/machines/${d.machine_id}`)}>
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
        </section>
    );
}
