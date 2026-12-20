import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '@rjd/app/Icons';
import { Modal, Seg, Switch } from '@rjd/app/Modal';
import { Select } from '@rjd/app/Select';
import { useToast } from '@rjd/app/Toast';
import { API, api } from '../api';
import { useFleet } from '../fleet';
import { crd, date, frameUrl, plural, sizeText, type FleetDetection } from '../model';
import { machineTitle } from './garland';

// Выгрузка журнала (C7): какие записи — фильтры журнала и сверх них; что скачать — таблица CSV, картинки JPG или оба
// в ZIP с разметкой на кадрах. Сервер считает записи по фильтру и собирает файл потоком, браузер его только скачивает
const DAY = 86_400_000;
const PERIODS: [string, string][] = [['1', 'Сутки'], ['7', 'Неделя'], ['30', 'Месяц'], ['', 'Всё время'], ['custom', 'Интервал']];
const FORMATS = { both: 'Кадры и таблица', jpg: 'Только кадры', csv: 'Только таблица' } as const;
const MARKS = { box: 'Рамка, класс и уверенность', time: 'Дата и время', gps: 'Координаты GPS' } as const;
const VERDICTS: Record<string, string> = { true: 'подтверждено', false: 'ложное' };
const SAMPLE = 6;
// Примерно столько занимает строка таблицы
const ROW_BYTES = 180;

type Format = keyof typeof FORMATS;
type Mark = keyof typeof MARKS;
interface Filter {
    machines: string[]; classes: string[]; zone: string; camera: string; verdict: string;
    period: string; from: string; to: string; min: string; max: string; gps: boolean;
}
interface Preview {
    rows: number; frames: number; bytes: number; first: number | null; last: number | null;
    items: FleetDetection[]; sample: FleetDetection[]; cameras: string[];
}
interface Option { value: string; label: string }

const count = (n: number, a: string, b: string, c: string) => `${n} ${plural(n, a, b, c)}`;
const pad = (n: number) => String(n).padStart(2, '0');
// Значение поля datetime-local: местное время до минуты
const minute = (t: number) => new Date(t - new Date(t).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const stamp = (t: number) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
};
const slug = (s: string) => s.replace(/\s*№\s*/, '-').replace(/[\\/:*?"<>|]+/g, '').trim().replace(/\s+/g, '-');
// Имя файла — как у сервера (monitor/export.py): период записей
function fileName(p: Preview, ext: string): string {
    if (p.first == null || p.last == null) return `обнаружения.${ext}`;
    const first = date(p.first), last = date(p.last);
    const span = first === last ? last : `${first.slice(-4) === last.slice(-4) ? first.slice(0, 5) : first}–${last}`;
    return `обнаружения_${span}.${ext}`;
}

// Несколько значений: кнопка в облике селекта приложения, список с галочками поверх окна
function Multi({ all, options, value, change }: { all: string; options: Option[]; value: string[]; change: (v: string[]) => void }) {
    const [open, setOpen] = useState(false);
    const [pos, setPos] = useState<{ left: number; top: number; minWidth: number } | null>(null);
    const root = useRef<HTMLDivElement>(null);
    const button = useRef<HTMLButtonElement>(null);
    useLayoutEffect(() => {
        if (!open || !button.current) return;
        const r = button.current.getBoundingClientRect();
        setPos({ left: r.left, top: r.bottom + 5, minWidth: r.width });
    }, [open]);
    useEffect(() => {
        if (!open) return;
        const away = (e: Event) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
        document.addEventListener('mousedown', away);
        document.addEventListener('scroll', away, true);
        return () => { document.removeEventListener('mousedown', away); document.removeEventListener('scroll', away, true); };
    }, [open]);
    const label = options.filter(o => value.includes(o.value)).map(o => o.label).join(', ') || all;
    return (
        <div ref={root} className={`uisel${open ? ' is-open' : ''}`}
            onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); button.current?.focus(); } }}>
            <button ref={button} type="button" className="uisel-btn" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
                <span className="uisel-val">{label}</span>{value.length > 1 && <span className="ex-n">{value.length}</span>}
                <Icon name="chev" size={12} className="uisel-car" />
            </button>
            {open && pos && (
                <div className="uisel-pop ex-multi" style={pos}>
                    <label className="ex-chk"><input type="checkbox" checked={!value.length} onChange={() => change([])} />{all}</label>
                    {options.map(o => (
                        <label key={o.value} className="ex-chk">
                            <input type="checkbox" checked={value.includes(o.value)}
                                onChange={() => change(value.includes(o.value) ? value.filter(v => v !== o.value) : [...value, o.value])} />{o.label}
                        </label>
                    ))}
                    {!options.length && <span className="uisel-empty">Нет вариантов</span>}
                </div>
            )}
        </div>
    );
}

// Кадр так, как он ляжет в архив: рамка портала с подписью, дата и координаты внизу
function Frame({ d, marks }: { d: FleetDetection; marks: Record<Mark, boolean> }) {
    const [failed, setFailed] = useState(false);
    useEffect(() => setFailed(false), [d]);
    if (failed) return <span className="ex-frame is-empty"><Icon name="img" size={22} />Картинка не загрузилась</span>;
    const box = marks.box && d.box ? d.box : null;
    const time = marks.time ? new Date(d.started_at).toLocaleString('ru-RU') : '';
    const place = marks.gps && d.lat != null && d.lon != null ? `${crd(d.lat)}, ${crd(d.lon)}` : '';
    return (
        <span className="ex-frame">
            <img src={frameUrl(d)} alt={`${d.class || 'Обнаружение'} · ${d.machine}`} onError={() => setFailed(true)} />
            {box && (
                <span className="sm-frame-rect" style={{ left: `${box.box[0] * 100}%`, top: `${box.box[1] * 100}%`, width: `${box.box[2] * 100}%`,
                    height: `${box.box[3] * 100}%`, borderColor: d.color || 'var(--acc)' }}>
                    <span className={`sm-frame-label${box.box[1] < 0.1 ? ' is-in' : ''}`} style={{ background: d.color || 'var(--acc)' }}>
                        {d.class}{box.confidence != null ? ` ${Math.round(box.confidence * 100)}%` : ''}</span>
                </span>
            )}
            {(time || place) && <span className="ex-burn">{time ? <span>{time}</span> : <i />}{place && <span>{place}</span>}</span>}
        </span>
    );
}

export function Export({ machine, period, cls, zone, classes, zones }:
    { machine: string; period: string; cls: string; zone: string; classes: string[]; zones: string[] }) {
    const [open, setOpen] = useState(false);
    return <>
        <button className="btn ex-start" onClick={() => setOpen(true)}><Icon name="down" size={16} />Выгрузить</button>
        {open && <ExportModal {...{ machine, period, cls, zone, classes, zones }} close={() => setOpen(false)} />}
    </>;
}

function ExportModal({ machine, period, cls, zone, classes, zones, close }:
    { machine: string; period: string; cls: string; zone: string; classes: string[]; zones: string[]; close: () => void }) {
    const toast = useToast();
    const { machines } = useFleet();
    const [now] = useState(Date.now);
    const [base] = useState<Filter>(() => ({
        machines: machine ? [machine] : [], classes: cls ? [cls] : [], zone, camera: '', verdict: '', period,
        from: minute(now - (Number(period) || 30) * DAY), to: minute(now), min: '0', max: '100', gps: false,
    }));
    const [f, set] = useState<Filter>(base);
    const [format, choose] = useState<Format>('both');
    const [marks, mark] = useState<Record<Mark, boolean>>({ box: true, time: true, gps: true });
    const [index, show] = useState(0);
    const [view, setView] = useState<Preview | null>(null);
    const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
    const [retry, setRetry] = useState(0);
    const [cameras, setCameras] = useState<string[]>([]);
    const body = useRef<HTMLDivElement>(null);
    // Фокус — на тело окна: окно приложения иначе отдаёт его первому полю, «Уверенность от»
    useLayoutEffect(() => body.current?.focus(), []);
    const update = (patch: Partial<Filter>) => { set({ ...f, ...patch }); show(0); };
    const text = (key: 'from' | 'to' | 'min' | 'max') => ({ value: f[key], onChange: (e: React.ChangeEvent<HTMLInputElement>) => update({ [key]: e.target.value }) });

    const custom = f.period === 'custom';
    const from = custom ? Date.parse(f.from) : f.period ? now - Number(f.period) * DAY : null;
    const to = custom ? Date.parse(f.to) + 60_000 : null;
    const range = /^\d{1,3}$/.test(f.min) && /^\d{1,3}$/.test(f.max) && +f.max <= 100 && +f.min <= +f.max;
    const error = custom && !(from! < to!) ? 'Начало интервала позже конца' : !range ? 'Уверенность — от 0 до 100 %, «от» не больше «до»' : '';
    const query = new URLSearchParams();
    f.machines.forEach(m => query.append('machine', m));
    f.classes.forEach(c => query.append('cls', c));
    if (from != null) query.set('start', String(from));
    if (to != null) query.set('end', String(to));
    for (const key of ['zone', 'camera', 'verdict'] as const) if (f[key]) query.set(key, f[key]);
    if (range && (f.min !== '0' || f.max !== '100')) { query.set('cmin', String(+f.min)); query.set('cmax', String(+f.max)); }
    if (f.gps) query.set('gps', 'true');
    const search = query.toString();

    // Подсчёт по фильтру: после паузы в правке, ответ прежнего фильтра не перекрывает текущий
    useEffect(() => {
        if (error) return;
        let live = true;
        setState('loading');
        const timer = window.setTimeout(() => {
            api<Preview>(`/detections/export?${search}`).then(p => {
                if (!live) return;
                setView(p); setCameras(p.cameras); setState('ready');
            }, () => { if (live) setState('error'); });
        }, 250);
        return () => { live = false; window.clearTimeout(timer); };
    }, [search, error, retry]);

    const p = state === 'ready' && !error ? view : null;
    const rows = p?.rows ?? 0, frames = p?.frames ?? 0;
    const csv = format !== 'jpg', zip = format !== 'csv';
    const files = format === 'jpg' ? frames : rows;
    const d = p?.items[index] ?? p?.items[0];
    const journal = JSON.stringify(f) === JSON.stringify(base);
    const narrowed = f.min !== '0' || f.max !== '100';
    const name = p ? fileName(p, zip ? 'zip' : 'csv') : '';
    const size = sizeText((zip ? p?.bytes ?? 0 : 0) + (csv ? rows * ROW_BYTES : 0));

    const download = () => {
        const marked = (Object.keys(MARKS) as Mark[]).filter(k => marks[k]).join(',');
        const link = document.createElement('a');
        link.href = `${API}/detections/export/file?${search}${search ? '&' : ''}format=${format}&marks=${marked}&tz=${-new Date().getTimezoneOffset()}`;
        // Не переход, а скачивание: ответ с ошибкой не уводит со страницы
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
        toast('Выгрузка началась', `${name} · ход скачивания — в загрузках браузера`, 'ok');
        close();
    };

    const option = (list: string[], all: string) => [{ value: '', label: all }, ...list.map(v => ({ value: v, label: v }))];
    const filters = (
        <div className="ex-col ex-filters">
            <div className="ex-head"><h4>Какие записи</h4>
                {journal ? <span className="tag is-acc"><Icon name="check" size={12} />Как в журнале</span>
                    : <button className="btn btn--sm btn--ghost" onClick={() => { set(base); show(0); }}><Icon name="undo" size={14} />Как в журнале</button>}</div>
            <div className="sm-f"><label>Период</label>
                <Seg role="group" aria-label="Период">{PERIODS.map(([k, label]) => (
                    <button key={k} className={k === f.period ? 'is-on' : ''} aria-pressed={k === f.period} onClick={() => update({ period: k })}>{label}</button>
                ))}</Seg></div>
            {custom && <div className="ex-pair">
                <div className="sm-f"><label htmlFor="ex-from">С</label><input id="ex-from" type="datetime-local" className="inp" {...text('from')} /></div>
                <div className="sm-f"><label htmlFor="ex-to">По</label><input id="ex-to" type="datetime-local" className="inp" {...text('to')} /></div>
            </div>}
            <div className="ex-pair">
                <div className="sm-f"><label>Машины</label>
                    <Multi all="Все машины" options={machines.map(m => ({ value: String(m.id), label: machineTitle(m) }))} value={f.machines}
                        change={v => update({ machines: v })} /></div>
                <div className="sm-f"><label>Классы</label>
                    <Multi all="Все классы" options={classes.map(c => ({ value: c, label: c }))} value={f.classes} change={v => update({ classes: v })} /></div>
                <div className="sm-f"><label>Зона</label><Select value={f.zone} onChange={v => update({ zone: v })} options={option(zones, 'Все зоны')} /></div>
                <div className="sm-f"><label>Камера</label><Select value={f.camera} onChange={v => update({ camera: v })} options={option(cameras, 'Все камеры')} /></div>
                <div className="sm-f"><label>Проверка</label>
                    <Select value={f.verdict} onChange={v => update({ verdict: v })} options={[{ value: '', label: 'Любой результат' },
                        { value: 'true', label: 'Подтверждено', dot: 'ok' }, { value: 'false', label: 'Ложное', dot: 'warn' },
                        { value: 'unverified', label: 'Не проверено' }]} /></div>
                <div className="sm-f"><label>Уверенность</label>
                    <div className="ex-range">
                        <input className={`inp${range ? '' : ' is-err'}`} inputMode="numeric" aria-label="Уверенность от, %" {...text('min')} /><span>–</span>
                        <input className={`inp${range ? '' : ' is-err'}`} inputMode="numeric" aria-label="Уверенность до, %" {...text('max')} />
                        <span className="unit">%</span></div></div>
            </div>
            {narrowed && <span className="hint ex-note">Уверенность известна только у кадров, рамку на которых рисует сервер: остальные записи не попадут.</span>}
            <label className="ex-chk"><input type="checkbox" checked={f.gps} onChange={() => update({ gps: !f.gps })} />Только записи с координатами GPS</label>
        </div>
    );

    const empty = (icon: 'img' | 'list', words: string) => <span className="ex-frame is-empty"><Icon name={icon} size={22} />{words}</span>;
    const waiting = state === 'loading' ? 'Считаем записи…' : state === 'error' ? 'Кадры появятся, когда записи посчитаются' : '';
    const result = (
        <div className="ex-col ex-files">
            <div className="ex-head"><h4>Что скачать</h4></div>
            <Seg role="group" aria-label="Что скачать">{(Object.keys(FORMATS) as Format[]).map(k => (
                <button key={k} className={format === k ? 'is-on' : ''} aria-pressed={format === k} onClick={() => choose(k)}>{FORMATS[k]}</button>
            ))}</Seg>
            {zip ? <>
                {d ? <>
                    <Frame d={d} marks={marks} />
                    <div className="ex-meta">
                        <span className="ex-file" title="Имя файла в архиве">кадры/{stamp(d.started_at)}_{slug(d.machine)}_{d.id}.jpg</span>
                        {d.lat == null && <span className="tag is-warn">нет GPS</span>}
                        <span className="ex-nav">
                            <button className="icon-btn" aria-label="Предыдущий кадр" onClick={() => show((index + p!.items.length - 1) % p!.items.length)}>
                                <Icon name="chev" size={14} className="ex-back" /></button>
                            <span className="num">{index + 1} из {p!.frames > p!.items.length ? `${p!.items.length}+` : p!.frames}</span>
                            <button className="icon-btn" aria-label="Следующий кадр" onClick={() => show((index + 1) % p!.items.length)}><Icon name="chev" size={14} /></button>
                        </span>
                    </div>
                </> : empty('img', waiting || 'Под фильтры не попало ни одного кадра')}
                <div className="sm-f"><label>Нанести на кадры</label>
                    <div className="ex-marks">{(Object.keys(MARKS) as Mark[]).map(k => (
                        <Switch key={k} on={marks[k]} onToggle={on => mark({ ...marks, [k]: on })}>{MARKS[k]}</Switch>
                    ))}</div>
                    <span className="hint">Рамку, нанесённую на машине, снять нельзя. Координаты — только на кадрах, где они есть.</span></div>
            </> : p?.sample.length ? (
                <table className="ex-csv">
                    <thead><tr><th>Время</th><th>Машина</th><th>Класс</th><th>Увер.</th><th>Проверка</th></tr></thead>
                    <tbody>{p.sample.map(r => (
                        <tr key={`${r.machine_id}:${r.id}:${r.started_at}`}>
                            <td>{date(r.started_at).slice(0, 5)} {new Date(r.started_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</td>
                            <td>{r.machine}</td><td>{r.class || '—'}</td>
                            <td>{r.box?.confidence != null ? `${Math.round(r.box.confidence * 100)}%` : '—'}</td>
                            <td>{VERDICTS[r.verdict] ?? 'не проверено'}</td>
                        </tr>
                    ))}</tbody>
                    {rows > SAMPLE && <tfoot><tr><td colSpan={5}>и ещё {count(rows - SAMPLE, 'строка', 'строки', 'строк')}</td></tr></tfoot>}
                </table>
            ) : empty('list', waiting || 'Таблица будет пустой')}
            {p && files > 0 && (
                <div className="ex-tree" aria-label="Что будет в файле">
                    <div><Icon name="file" size={14} /><b>{name}</b><span>≈ {size}</span></div>
                    {zip && csv && <div><i>├</i>обнаружения.csv<span>{count(rows, 'строка', 'строки', 'строк')}</span></div>}
                    {zip && <div><i>└</i>кадры/<span>{count(frames, 'кадр', 'кадра', 'кадров')} JPG</span></div>}
                    {!zip && <div><i>└</i>время, машина, камера, класс, уверенность, зона, GPS, проверка</div>}
                </div>
            )}
        </div>
    );

    const total = error ? <span className="sm-warn">{error}</span>
        : state === 'loading' ? <span className="muted">Считаем записи…</span>
            : state === 'error' ? <span className="sm-warn ex-total"><b>Не удалось посчитать записи</b>
                <button className="btn btn--sm btn--ghost" onClick={() => setRetry(retry + 1)}><Icon name="refresh" size={14} />Повторить</button></span>
                : !files ? <span className="ex-total"><b>Ничего не найдено</b><span className="hint">Расширьте период или уберите часть фильтров</span></span>
                    : <span className="ex-total"><b>{[csv && count(rows, 'запись', 'записи', 'записей'), zip && count(frames, 'кадр', 'кадра', 'кадров')].filter(Boolean).join(' · ')}</b>
                        <span className="hint">{format === 'jpg' ? 'Один JPG на обнаружение с кадром' : format === 'csv' ? 'Одна строка на обнаружение, с кадром и без'
                            : rows > frames ? `${count(rows - frames, 'запись', 'записи', 'записей')} без кадра — только в таблице` : 'У каждой записи есть кадр'}</span></span>;

    return (
        <Modal title="Выгрузка обнаружений" onClose={close} size="wide" className="ex"
            footer={<>{total}<span className="spacer" />
                <button className="btn btn--ghost" onClick={close}>Отмена</button>
                <button className="btn btn--acc" disabled={!p || !files} onClick={download}><Icon name="down" size={16} />Скачать {zip ? 'ZIP' : 'CSV'}</button></>}>
            <div className="modal-b ex-body" tabIndex={-1} ref={body}>{filters}{result}</div>
        </Modal>
    );
}
