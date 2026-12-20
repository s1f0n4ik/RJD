import { useState } from 'react';
import { Icon } from '@rjd/app/Icons';
import { useNavigate } from 'react-router-dom';
import { useFleet } from '../fleet';
import { machineTitle } from '../screens/garland';
import { date, frameUrl, sizeText, type FleetDetection, type FramesStorage } from '../model';
import { FrameImage, PERIODS, VERDICT, type Page } from '../screens/Detections';
import { Sheet, Tool } from './Phone';
interface Props {
    page: Page | null;
    period: string;
    machine: string;
    cls: string;
    zone: string;
    setPeriod: (value: string) => void;
    setMachine: (value: string) => void;
    setCls: (value: string) => void;
    setZone: (value: string) => void;
    storage: FramesStorage | null;
    edit: (value: boolean) => void;
    open: (d: FleetDetection) => void;
    failed: boolean;
    more: boolean;
    load: (after?: FleetDetection) => Promise<void>;
}
export function PhoneJournal({
    page,
    period,
    setPeriod,
    machine,
    setMachine,
    cls,
    setCls,
    zone,
    setZone,
    storage,
    edit,
    open,
    failed,
    more,
    load,
}: Props) {
    const [sheet, setSheet] = useState<FleetDetection | 'filter' | 'storage' | 'classes' | null>(null),
        [query, search] = useState('');
    const { machines } = useFleet(),
        go = useNavigate();
    const close = () => setSheet(null),
        items = page?.items || [],
        active = [machine, cls, zone].filter(Boolean);
    const time = (d: FleetDetection) => new Date(d.started_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const day = (d: FleetDetection) => (date(d.started_at) === date(Date.now()) ? 'Сегодня' : date(d.started_at));
    const currentPeriod = PERIODS.find((p) => p.value === period)?.label;
    function filters(close: () => void) {
        return (
            <div className="ph-body">
                <label>
                    Период
                    <select value={period} onChange={(e) => setPeriod(e.target.value)}>
                        {PERIODS.map((p) => (
                            <option key={p.value} value={p.value}>
                                {p.label}
                            </option>
                        ))}
                    </select>
                </label>
                <label>
                    Машина
                    <select value={machine} onChange={(e) => setMachine(e.target.value)}>
                        <option value="">Все машины</option>
                        {machines.map((m) => (
                            <option key={m.id} value={m.id}>
                                {machineTitle(m)}
                            </option>
                        ))}
                    </select>
                </label>
                <label>
                    Зона
                    <select value={zone} onChange={(e) => setZone(e.target.value)}>
                        <option value="">Все зоны</option>
                        {page?.zones.map((z) => <option key={z}>{z}</option>)}
                    </select>
                </label>
                <label>
                    Класс
                    <button
                        className="ph-pick"
                        onClick={() => {
                            search('');
                            setSheet('classes');
                        }}
                    >
                        {cls || 'Все классы'}
                        <Icon name="chev" size={15} />
                    </button>
                </label>
                <button className="btn btn--acc" onClick={close}>
                    Показать · {page?.total ?? '…'}
                </button>
                <button
                    className="btn btn--ghost"
                    onClick={() => {
                        setPeriod('7');
                        setMachine('');
                        setCls('');
                        setZone('');
                    }}
                >
                    Сбросить фильтры
                </button>
            </div>
        );
    }
    return (
        <section className="screen ph-journal">
            <div className="ph-bar">
                <div>
                    <h1>Обнаружения</h1>
                    <p>
                        {page?.total ?? '…'} {currentPeriod}
                        {cls ? ' · ' + cls : ''}
                    </p>
                </div>
                {storage && <Tool icon="img" title="Хранилище" action={() => setSheet('storage')} />}
                <Tool icon="tune" title="Фильтры журнала" count={active.length} action={() => setSheet('filter')} />
            </div>
            <div className="ph-log">
                {failed && (
                    <button className="btn" onClick={() => void load()}>
                        Повторить загрузку
                    </button>
                )}
                {page && !items.length && (
                    <button className="btn" onClick={() => setSheet('filter')}>
                        Записей нет · Изменить фильтры
                    </button>
                )}
                {items.map((d, i) => (
                    <div className="ph-entry" key={`${d.machine_id}:${d.id}:${d.started_at}`}>
                        {(!i || day(items[i - 1]) !== day(d)) && <h2>{day(d)}</h2>}
                        <button className="ph-shot" onClick={() => setSheet(d)}>
                            <span className="ph-pic">
                                <FrameImage d={d} />
                                <time>{time(d)}</time>
                            </span>
                            <b>
                                <i style={{ background: d.color }} />
                                {d.class}
                            </b>
                            <small>
                                {d.machine} · {d.camera}
                            </small>
                        </button>
                    </div>
                ))}
                {more && (
                    <button className="btn" onClick={() => load(items.at(-1))}>
                        Показать ещё
                    </button>
                )}
            </div>
            {sheet === 'filter' && (
                <Sheet title="Фильтры журнала" close={close}>
                    {filters}
                </Sheet>
            )}
            {sheet === 'classes' && (
                <Sheet title="Класс объекта" close={() => setSheet('filter')}>
                    <div className="ph-body ph-classes">
                        <input autoFocus className="inp" placeholder="Найти класс" value={query} onChange={(e) => search(e.target.value)} />
                        <div>
                            {['', ...(page?.classes || []).filter((c) => c.toLowerCase().includes(query.toLowerCase()))].map((c) => (
                                <button
                                    key={c}
                                    aria-pressed={cls === c}
                                    onClick={() => {
                                        setCls(c);
                                        setSheet('filter');
                                    }}
                                >
                                    {c || 'Все классы'}
                                </button>
                            ))}
                        </div>
                    </div>
                </Sheet>
            )}
            {sheet === 'storage' && storage && (
                <Sheet title="Хранилище" close={close}>
                    <div className="ph-body">
                        <p>За сутки · {machines.reduce((sum, m) => sum + (m.det.day || 0), 0)} обнаружений</p>
                        {storage.problem && <p className="sm-warn">{storage.problem}</p>}
                        <p>Кадры хранятся {page?.days} дней</p>
                        <b>
                            {sizeText(storage.used)}
                            {storage.limit_gb ? ` из ${storage.limit_gb} ГБ` : ''}
                        </b>
                        <button
                            className="btn"
                            onClick={() => {
                                close();
                                edit(true);
                            }}
                        >
                            Настроить хранилище
                        </button>
                    </div>
                </Sheet>
            )}
            {typeof sheet === 'object' && sheet && (
                <Sheet title={sheet.class + ' · ' + time(sheet)} close={close}>
                    <div className="ph-body">
                        {sheet.frame && (
                            <button
                                className="ph-full"
                                aria-label="Увеличить кадр"
                                onClick={() => {
                                    close();
                                    open(sheet);
                                }}
                            >
                                <img src={frameUrl(sheet)} alt="" />
                                {sheet.box && (
                                    <i
                                        style={{
                                            borderColor: sheet.color,
                                            left: sheet.box.box[0] * 100 + '%',
                                            top: sheet.box.box[1] * 100 + '%',
                                            width: sheet.box.box[2] * 100 + '%',
                                            height: sheet.box.box[3] * 100 + '%',
                                        }}
                                    />
                                )}
                            </button>
                        )}
                        <b>
                            {sheet.machine} · {sheet.camera}
                        </b>
                        <p>
                            {day(sheet)} · {Math.round(((sheet.ended_at ?? sheet.started_at) - sheet.started_at) / 1000)} с ·{' '}
                            {sheet.zone?.name || 'Вне зон'}
                        </p>
                        <p className={VERDICT[sheet.verdict]?.cls}>
                            {VERDICT[sheet.verdict]?.text} {sheet.verdict_note}
                        </p>
                        <p className="mono">
                            {sheet.lat != null && sheet.lon != null ? `${sheet.lat.toFixed(5)}, ${sheet.lon.toFixed(5)}` : 'Нет координат'}
                        </p>
                        <button className="btn btn--acc" onClick={() => go('/machines/' + sheet.machine_id)}>
                            Карточка машины
                        </button>
                    </div>
                </Sheet>
            )}
        </section>
    );
}
