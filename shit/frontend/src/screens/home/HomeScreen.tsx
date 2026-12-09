import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../app/Icons';
import { canOpen, isAdmin, useNav, useRole } from '../../app/role';
import { useSystem } from '../../app/SystemContext';
import { AdminHome } from './AdminHome';
import { EASE_OUT, reducedMotion } from '../../app/motion';
import { useNeuralStatus, type NeuralDeviceStatus } from '../../app/neuralStatus';
import { describeError } from '../../components/webrtc/error-codes';
import type { SlotState, SlotStatus } from '../../features/neural/api/types';
import { detClass } from '../../features/neural/components/journal/DetectionRow';
import { fmtTime } from '../../features/neural/components/journal/format';
import { useCameraNames } from '../../features/neural/components/journal/useCameraNames';
import { useClassResolver } from '../../features/neural/components/journal/useClassResolver';
import { connState, PILL_LABEL } from '../../features/krsps/components/ModuleBits';
import type { GwModbusModule, GwStatus } from '../../features/krsps/types';
import { humanizeError } from '../../features/krsps/utils/errors';
import type { Device } from '../../services/devices';
import type { ActiveProfile, CPPCamera } from '../../types';
import { isProbeCamera } from '../../utils/probeFilter';
import { cameraStatus } from '../cameras/model';
import { KIND_TITLE, machineImage, machineKind } from '../configurations/machine-kind';
import { deviceMetrics, formatBytes, formatPair, lastSeenTime, netParts, sinceLabel, uptimeLabel } from '../devices/model';
import { MODULE_LABEL as KRSPS_LABEL } from '../krsps/sections';
import { usePools, type Pool } from '../settings/pool';
import { useHourDetections, useKrspsStatus, useLastDetections, useNow } from './useHomeData';
import './home.css';

const DISK_POLL_MS = 20_000;
// Строка неисправности сворачивается столько же, сколько идёт её анимация в home.css
const LEAVE_MS = 280;
// Время от АС КРСПС старше этого считается устаревшим, как в шлюзе
const TIME_STALE_MS = 15_000;

type Tone = 'ok' | 'warn' | 'err' | 'off' | 'wait';
type Sys = 'dev' | 'st' | 'cam' | 'kr' | 'nn' | 'det';

/** Неисправность для списка «Требует внимания»; since — unix ms начала, если оно известно */
interface Fault {
    key: string;
    sys: Sys;
    tone: 'err' | 'warn';
    title: string;
    short: string;
    since?: number;
}

/** Ячейка табло: значение, единица, подпись — только когда что-то не так */
interface Cell {
    tone: Tone;
    value: string;
    unit?: string;
    word?: boolean;
    note?: string;
}

const SYSTEMS: Array<{ id: Sys; label: string }> = [
    { id: 'dev', label: 'Устройства' },
    { id: 'st', label: 'Накопители' },
    { id: 'cam', label: 'Камеры' },
    { id: 'kr', label: 'АС КРСПС' },
    { id: 'nn', label: 'Слоты техзрения' },
    { id: 'det', label: 'Обнаружения' },
];

const RANK: Record<Tone, number> = { err: 3, warn: 2, ok: 1, off: 0, wait: 0 };
const worst = (tones: Tone[]): Tone => tones.reduce<Tone>((a, t) => (RANK[t] > RANK[a] ? t : a), 'ok');

// 1 камера · 2 камеры · 5 камер
const plural = (n: number, one: string, few: string, many: string) => {
    const mod10 = n % 10, mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
};

// «а», «а и б», «а, б и в»
const andList = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} и ${items[items.length - 1]}`);

const ru = (v: number, digits = 1) => v.toFixed(digits).replace('.', ',');

// Сколько прошло: до минуты секунды с десятой, до часа минуты и секунды, дальше часы и минуты
const ago = (ms: number) => {
    if (ms < 60_000) return `${ru(ms / 1000)} с`;
    if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} мин ${Math.floor((ms % 60_000) / 1000)} с`;
    return `${Math.floor(ms / 3_600_000)} ч ${Math.floor((ms % 3_600_000) / 60_000)} мин`;
};

// Давность неисправности в списке: 40 с · 7 мин · 3 ч 20 мин
const duration = (ms: number) => {
    const min = Math.floor(Math.max(0, ms) / 60_000);
    if (min < 1) return `${Math.max(1, Math.floor(ms / 1000))} с`;
    if (min < 60) return `${min} мин`;
    return `${Math.floor(min / 60)} ч ${min % 60} мин`;
};

const clock = (ms: number) => new Date(ms).toLocaleTimeString('ru-RU');

const cameraName = (c: CPPCamera) => c.display_name || c.id;

// Состояние слота: у прежней платы поля state нет, оно выводится из running и code
const slotState = (s: SlotStatus): SlotState => s.state ?? (s.running ? 'running' : s.code !== 0 ? 'error' : 'starting');

// Слот называется камерами своего полотна; список видеопотоков наблюдателю закрыт
function slotName(s: SlotStatus, cameras: CPPCamera[]): string {
    const names = s.tiles.map(t => {
        const camera = cameras.find(c => c.id === t.camera);
        return camera ? cameraName(camera) : t.camera;
    });
    return names.length ? names.join(' + ') : s.stream_id;
}

const slotKey = (deviceId: string, s: SlotStatus) => `slot-${deviceId}-${s.stream_id}-${s.config_id}`;

// Состояние камеры в тонах главной; камера молчащей платы — следствие неисправности платы
function cameraLine(c: CPPCamera): { tone: Tone; label: string; fault: string } {
    if (c.offline) return { tone: 'err', label: 'плата не отвечает', fault: `dev-${c.device_id}` };
    const status = cameraStatus(c);
    const tone: Tone = status.tone === 'ok' || status.tone === 'warn' || status.tone === 'err' ? status.tone : 'off';
    return { tone, label: status.label, fault: tone === 'ok' ? '' : `cam-${c.id}` };
}

// Ведущий Modbus — единственный модуль, у которого есть «на связи» со стороны АС КРСПС
const modbusOf = (status: GwStatus | null | undefined) =>
    status?.modules.find(m => m.transport === 'modbus') as GwModbusModule | undefined;

// ── Неисправности: первопричина вместе со следствиями, сначала неисправности, внутри — свежие ──
interface FaultInput {
    devices: Device[];
    cameras: CPPCamera[];
    pools: Record<string, Pool | null>;
    poolErrors: Record<string, boolean>;
    neural: NeuralDeviceStatus[] | null | undefined;
    hasNeural: boolean;
    krsps: GwStatus | null | undefined;
    hasKrsps: boolean;
    journalDown: boolean;
}

function collectFaults(input: FaultInput): Fault[] {
    const { devices, cameras, pools, poolErrors, neural, krsps } = input;
    const out: Fault[] = [];
    const online = new Set(devices.filter(d => d.status === 'online').map(d => d.id));

    // Плата не отвечает: её камеры, техзрение и запись — следствия, отдельными строками они не идут
    for (const d of devices) {
        if (online.has(d.id)) continue;
        const own = cameras.filter(c => c.device_id === d.id).map(c => `«${cameraName(c)}»`);
        out.push({
            key: `dev-${d.id}`, sys: 'dev', tone: 'err',
            title: `${d.name} не отвечает`,
            short: own.length ? `без потока ${andList(own)}` : 'нет связи с платой',
            since: d.last_seen ? d.last_seen * 1000 : undefined,
        });
    }

    for (const d of devices) {
        if (!online.has(d.id)) continue;
        const pool = pools[d.id];
        if (pool === null || (pool && poolErrors[d.id])) {
            out.push({ key: `st-${d.id}`, sys: 'st', tone: 'warn', title: `Хранилище «${d.name}» не отвечает`, short: 'занятость дисков неизвестна' });
        }
        if (!pool) continue;
        // Запись по кругу — штатный режим: в список она не попадает, пометка остаётся в блоке
        if (pool.summary.state === 'stuck') {
            out.push({ key: `st-${d.id}`, sys: 'st', tone: 'err', title: `Накопитель «${d.name}»: писать некуда`, short: 'запись архива остановлена' });
        }
        for (const v of pool.volumes) {
            if (v.state === 'online' || !v.enabled) continue;
            out.push({
                key: `vol-${d.id}-${v.id}`, sys: 'st', tone: 'warn',
                title: v.state === 'readonly' ? `Диск «${v.name}» только для чтения` : `Диск «${v.name}» не подключён`,
                short: [d.name, v.records_bytes > 0 && `${formatBytes(v.records_bytes)} архива`].filter(Boolean).join(', '),
            });
        }
    }

    for (const c of cameras) {
        if (c.offline) continue;
        const line = cameraLine(c);
        if (line.tone === 'err') {
            out.push({ key: line.fault, sys: 'cam', tone: 'err', title: `Камера «${cameraName(c)}» без потока`, short: line.label });
        } else if (line.tone === 'warn') {
            out.push({ key: line.fault, sys: 'cam', tone: 'warn', title: `Камера «${cameraName(c)}» работает не полностью`, short: cameraStatus(c).detail ?? line.label });
        }
    }

    if (input.hasNeural && neural === null) {
        out.push({ key: 'nn-down', sys: 'nn', tone: 'err', title: 'Техническое зрение не отвечает', short: 'состояние слотов неизвестно' });
    }
    for (const entry of neural ?? []) {
        if (entry.state === 'offline') {
            if (!online.has(entry.device_id)) continue;
            out.push({ key: `nn-${entry.device_id}`, sys: 'nn', tone: 'err', title: `Техзрение на «${entry.device_name}» не отвечает`, short: 'состояние слотов неизвестно' });
            continue;
        }
        if (entry.state === 'no_module') {
            out.push({ key: `nn-${entry.device_id}`, sys: 'nn', tone: 'warn', title: `На «${entry.device_name}» нет модуля техзрения`, short: 'слоты платы не запустятся' });
            continue;
        }
        for (const s of entry.slots ?? []) {
            if (slotState(s) !== 'error') continue;
            out.push({
                key: slotKey(entry.device_id, s), sys: 'nn', tone: 'err',
                title: `Слот техзрения «${slotName(s, cameras)}» остановлен`,
                short: `ошибка ${s.code}: ${describeError({ code: s.code }).text.toLowerCase()}`,
            });
        }
    }

    if (input.hasKrsps) {
        if (krsps === null) {
            out.push({ key: 'kr-down', sys: 'kr', tone: 'err', title: 'Шлюз АС КРСПС не отвечает', short: 'обмен с АС КРСПС неизвестен' });
        }
        for (const m of krsps?.modules ?? []) {
            if (connState(m) === 'err') {
                out.push({ key: `kr-${m.id}`, sys: 'kr', tone: 'err', title: `${KRSPS_LABEL[m.id] ?? m.title}: нет связи`, short: humanizeError(m.connection.error) });
            }
        }
        const modbus = modbusOf(krsps);
        if (modbus && !modbus.master.online && modbus.master.age_ms >= 0) {
            const waiting = modbus.queue.visible;
            out.push({
                key: 'kr-master', sys: 'kr', tone: 'err',
                title: 'АС КРСПС не в сети',
                short: waiting ? `${waiting} ${plural(waiting, 'запись ждёт', 'записи ждут', 'записей ждут')} чтения` : `запросов нет ${ago(modbus.master.age_ms)}`,
                since: Date.now() - modbus.master.age_ms,
            });
        }
    }

    if (input.journalDown) {
        out.push({ key: 'det-journal', sys: 'det', tone: 'warn', title: 'Журнал обнаружений не отвечает', short: 'последние обнаружения неизвестны' });
    }

    return out
        .map((f, i) => ({ f, i }))
        .sort((a, b) => RANK[b.f.tone] - RANK[a.f.tone] || (b.f.since ?? 0) - (a.f.since ?? 0) || a.i - b.i)
        .map(({ f }) => f);
}

// ── Анимации списков ──

// Пропавшие элементы ещё LEAVE_MS живут на прежнем месте с флагом leaving: сворачиваются, а не исчезают
function usePresence<T>(items: T[], keyOf: (item: T) => string): Array<{ item: T; leaving: boolean }> {
    const [gone, setGone] = useState<Array<{ item: T; at: number }>>([]);
    const previous = useRef(items);

    useEffect(() => {
        const keys = new Set(items.map(keyOf));
        const left = previous.current.flatMap((item, at) => (keys.has(keyOf(item)) ? [] : [{ item, at }]));
        previous.current = items;
        if (!left.length) {
            setGone(list => (list.some(g => keys.has(keyOf(g.item))) ? list.filter(g => !keys.has(keyOf(g.item))) : list));
            return;
        }
        const ids = new Set(left.map(g => keyOf(g.item)));
        setGone(list => [...list.filter(g => !keys.has(keyOf(g.item)) && !ids.has(keyOf(g.item))), ...left]);
        window.setTimeout(() => setGone(list => list.filter(g => !ids.has(keyOf(g.item)))), LEAVE_MS);
    }, [items, keyOf]);

    const keys = new Set(items.map(keyOf));
    const out = items.map(item => ({ item, leaving: false }));
    for (const g of [...gone].sort((a, b) => a.at - b.at)) {
        if (!keys.has(keyOf(g.item))) out.splice(Math.min(g.at, out.length), 0, { item: g.item, leaving: true });
    }
    return out;
}

// Строки с data-key переезжают на новое место плавно, когда меняется порядок
function useFlip(box: RefObject<HTMLElement>, order: string) {
    const tops = useRef(new Map<string, number>());
    useLayoutEffect(() => {
        const root = box.current;
        if (!root) return;
        const next = new Map<string, number>();
        root.querySelectorAll<HTMLElement>(':scope > [data-key]').forEach(el => {
            const key = el.dataset.key ?? '';
            next.set(key, el.offsetTop);
            const was = tops.current.get(key);
            if (was === undefined || reducedMotion()) return;
            const dy = was - el.offsetTop;
            if (Math.abs(dy) > 1) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 320, easing: EASE_OUT });
        });
        tops.current = next;
    }, [box, order]);
}

// Момент, когда пропала связь с сервером: всё на экране — данные на это время
function useLostAt(lost: boolean): number | null {
    const [at, setAt] = useState<number | null>(null);
    useEffect(() => setAt(lost ? Date.now() : null), [lost]);
    return at;
}

const faultKey = (f: Fault) => f.key;

// Переход из табло или списка к блоку: прокрутка, рамка блока, подсветка затронутых строк
function goTo(sys: Sys, fault?: string) {
    const block = document.getElementById(`home-${sys}`);
    if (!block) return;
    const calm = reducedMotion();
    block.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'nearest' });
    if (calm) return;
    block.animate([{ borderColor: 'rgba(104,165,255,.8)', offset: 0 }, { borderColor: 'rgba(104,165,255,.8)', offset: 0.3 }], { duration: 1400, easing: EASE_OUT });
    if (!fault) return;
    block.querySelectorAll<HTMLElement>(`[data-fault="${fault}"]`).forEach(row =>
        row.animate([{ backgroundColor: 'rgba(104,165,255,.14)', offset: 0 }], { duration: 1700, easing: EASE_OUT }));
}

// ── Части экрана ──

const rise = (i: number) => ({ '--i': i } as CSSProperties);

function Skeleton({ rows }: { rows: number }) {
    return (
        <div className="hm-skel">
            {Array.from({ length: rows }, (_, i) => (
                <div key={i} className="hm-sk-row">
                    <span className="skel" style={{ width: `${[62, 48, 70, 55][i % 4]}%` }} />
                    <span className="skel" style={{ width: `${[34, 44, 26, 38][i % 4]}%` }} />
                </div>
            ))}
        </div>
    );
}

function None({ title, text, mute }: { title: string; text?: string; mute?: boolean }) {
    return (
        <div className={`card-none${mute ? ' is-mute' : ''}`}>
            <b>{title}</b>
            {text && <span>{text}</span>}
        </div>
    );
}

function Block({ id, title, tone, link, i, children }: { id: Sys | 'prof'; title: string; tone: Tone; link?: ReactNode; i: number; children: ReactNode }) {
    const bad = tone === 'err' || tone === 'warn';
    return (
        <section className="card hm-blk hm-rise" id={`home-${id}`} style={rise(i)}>
            <div className="card-h">
                {bad && <span className={`hm-dot ${tone}`} />}
                <h3>{title}</h3>
                {link}
            </div>
            <div className="card-b">{children}</div>
        </section>
    );
}

const more = (to: string, label: string, state?: unknown) => (
    <Link className="eyebrow home-lnk hm-lnk" to={to} state={state}>{label} ›</Link>
);

function FaultList({ faults, now }: { faults: Fault[]; now: number }) {
    const rows = usePresence(faults, faultKey);
    const list = useRef<HTMLDivElement>(null);
    useFlip(list, rows.map(r => r.item.key).join('|'));
    if (!rows.length) return null;
    const closing = rows.every(r => r.leaving);
    return (
        <div className={`hm-faults-w${closing ? ' is-leaving' : ''}`}>
            <div className="card hm-faults">
                <div className="card-h">
                    <h3>Требует внимания</h3>
                    <span className="hm-n">{faults.length || ''}</span>
                </div>
                <div className="hm-flist" ref={list}>
                    {rows.map(({ item: f, leaving }) => (
                        <div key={f.key} data-key={f.key} className={`hm-fault${leaving ? ' is-leaving' : ''}`}>
                            <div className="hm-fault-c">
                                <button type="button" className="hm-fault-row" disabled={leaving} onClick={() => goTo(f.sys, f.key)}>
                                    <span className={`hm-dot ${f.tone}`} />
                                    <span className="t">
                                        <b>{f.title}</b>
                                        <span className="d">{f.short}</span>
                                    </span>
                                    {f.since !== undefined && <time>{duration(now - f.since)}</time>}
                                </button>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

// Подписи показателей устройства
const METRIC_LABEL: Record<string, string> = { cpu: 'ЦП', mem: 'ОЗУ', temp: '°C', ping: 'Откл.' };

function DeviceRow({ device }: { device: Device }) {
    const offline = device.status !== 'online';
    const net = netParts(device);
    const platform = device.telemetry?.platform;
    return (
        <div className={`home-dev${offline ? ' is-off' : ''}`} data-fault={`dev-${device.id}`}>
            <div className="home-dev-h">
                <span className={`hm-dot ${offline ? 'err' : 'ok'}`} />
                <b>{device.name}</b>
                <span className="home-dev-ip">{device.ip}</span>
                {!offline && <span className="home-dev-r">{uptimeLabel(device.telemetry?.uptime_sec)}</span>}
            </div>
            {offline ? (
                <span className="home-dev-off seps">
                    <span>не в сети {sinceLabel(device.last_seen)}</span>
                    <span>последний ответ {lastSeenTime(device.last_seen)}</span>
                </span>
            ) : (
                <>
                    <div className="home-dev-m">
                        {deviceMetrics(device).filter(m => m.key in METRIC_LABEL).map(m => (
                            <div className="home-met" key={m.key}>
                                <span className="home-met-k">{METRIC_LABEL[m.key]}</span>
                                <span className="bar sm">
                                    <i className={m.tone === 'dim' ? '' : `is-${m.tone}`} style={{ width: `${m.pct}%` }} />
                                </span>
                                <span className={`home-met-v${m.tone === 'warn' || m.tone === 'err' ? ` is-${m.tone}` : ''}`}>
                                    {m.key === 'mem' && m.tone !== 'dim' ? `${Math.round(m.pct)} %` : m.value}
                                </span>
                            </div>
                        ))}
                    </div>
                    <div className="home-dev-h">
                        <span className="home-dev-net">
                            {net ? (
                                <>
                                    <span className="net-rx">↓ {net.rx}</span> <span className="net-tx">↑ {net.tx}</span> Мбит/с
                                </>
                            ) : '—'}
                        </span>
                        {platform?.label && (
                            <span className="home-dev-r seps">
                                <span>{platform.label}</span>
                                {platform.npu_cores > 0 && <span>NPU {platform.npu_cores}</span>}
                            </span>
                        )}
                    </div>
                </>
            )}
        </div>
    );
}

function DiskRow({ device, pool, stale }: { device: Device; pool: Pool | null | undefined; stale: boolean }) {
    if (pool === undefined) {
        return (
            <div className="disk">
                <div className="disk-h"><b>{device.name}</b></div>
                <span className="skel" style={{ display: 'block', height: 8 }} />
            </div>
        );
    }
    if (pool === null) {
        return (
            <div className="disk is-warn" data-fault={`st-${device.id}`}>
                <div className="disk-h"><b>{device.name}</b><span className="num">—</span></div>
                <div className="disk-sub"><span className="is-st">хранилище не отвечает</span></div>
            </div>
        );
    }
    const s = pool.summary;
    const share = (bytes: number) => (s.total_bytes ? Math.max(0, (bytes / s.total_bytes) * 100) : 0);
    const other = Math.max(0, s.used_bytes - s.records_bytes - s.journal_bytes);
    // Состояние пула считает служба: кольцо — жёлтая пометка, писать некуда — красная
    const tone = stale ? ' is-warn' : s.state === 'stuck' ? ' is-err' : s.state === 'ring' ? ' is-warn' : '';
    const note = stale ? 'нет связи, последние данные' : s.state === 'stuck' ? 'писать некуда' : s.state === 'ring' ? 'удаляются старые записи' : '';
    return (
        <div className={`disk${tone}`} data-fault={`st-${device.id}`}>
            <div className="disk-h">
                <b>{device.name}</b>
                <span className="num">{formatPair(s.used_bytes, s.total_bytes)}</span>
            </div>
            {note && <div className="disk-sub"><span className="is-st">{note}</span></div>}
            <div className="bar bar--split">
                <i className="dk-ar" style={{ width: `${share(s.records_bytes)}%` }} />
                <i className="dk-jr" style={{ width: `${share(s.journal_bytes)}%` }} />
                <i className="dk-ot" style={{ width: `${share(other)}%` }} />
            </div>
            {pool.volumes.filter(v => v.state !== 'online' && v.enabled).map(v => (
                <div key={v.id} className={`disk-off${v.state === 'readonly' ? ' is-ro' : ''}`} data-fault={`vol-${device.id}-${v.id}`}>
                    <Icon name={v.state === 'readonly' ? 'lock' : 'unlink'} size={13} />
                    <span>«{v.name}» {v.state === 'readonly' ? 'только для чтения' : 'не подключён'}</span>
                    {v.records_bytes > 0 && <span className="num">{formatBytes(v.records_bytes)} архива</span>}
                </div>
            ))}
        </div>
    );
}

function CameraList({ cameras }: { cameras: CPPCamera[] }) {
    const rows = useMemo(() => cameras
        .map((c, i) => ({ c, i, line: cameraLine(c) }))
        .sort((a, b) => RANK[b.line.tone] - RANK[a.line.tone] || a.i - b.i), [cameras]);
    const list = useRef<HTMLDivElement>(null);
    useFlip(list, rows.map(r => r.c.id).join('|'));
    return (
        <div className="hm-cams" ref={list}>
            {rows.map(({ c, line }) => (
                <div key={c.id} data-key={c.id} data-fault={line.fault || undefined} className={`hm-cam is-${line.tone}`}>
                    <span className={`hm-dot ${line.tone}`} />
                    <span className="nm">
                        {cameraName(c)}
                        {c.device_name && <span className="where">{c.device_name}</span>}
                    </span>
                    <span className="st">{line.tone === 'ok' ? '' : line.label}</span>
                </div>
            ))}
        </div>
    );
}

function Tile({ cap, value, tone, sub, fault }: { cap: string; value: string; tone?: 'err' | 'warn' | ''; sub?: string; fault?: string }) {
    return (
        <div className={`hm-tile${tone ? ` is-${tone}` : ''}`} data-fault={fault}>
            <span className="c">{cap}</span>
            <b>{value}</b>
            {sub && <span className="s">{sub}</span>}
        </div>
    );
}

function KrspsTiles({ status }: { status: GwStatus }) {
    if (!status.modules.length) return <None title="В конфигурации нет модулей" mute />;
    return (
        <div className="hm-tiles">
            {status.modules.flatMap(m => {
                const st = connState(m);
                const port = (
                    <Tile
                        key={`${m.id}-port`}
                        cap={m.transport === 'modbus' ? 'Порт' : KRSPS_LABEL[m.id] ?? m.title}
                        value={PILL_LABEL[st]}
                        tone={st === 'err' ? 'err' : st === 'wait' ? 'warn' : ''}
                        sub={st === 'err' ? humanizeError(m.connection.error) : ''}
                        fault={`kr-${m.id}`}
                    />
                );
                if (m.transport !== 'modbus') return [port];
                const mb = m as unknown as GwModbusModule;
                const { master, queue, time } = mb;
                const waiting = queue.visible;
                const heard = time.age_ms >= 0;
                const stale = heard && time.age_ms > TIME_STALE_MS;
                return [
                    <Tile
                        key={`${m.id}-master`}
                        cap="Ведущий"
                        value={master.online ? 'На связи' : master.age_ms >= 0 ? 'Не в сети' : 'Не опрашивала'}
                        tone={!master.online && master.age_ms >= 0 ? 'err' : ''}
                        sub={!master.online && master.age_ms >= 0 ? ago(master.age_ms) : ''}
                        fault="kr-master"
                    />,
                    <Tile
                        key={`${m.id}-queue`}
                        cap="Очередь записей"
                        value={waiting ? `${waiting} ждут чтения` : 'Пуста'}
                        tone={waiting && !master.online ? 'warn' : ''}
                        fault="kr-master"
                    />,
                    port,
                    <Tile
                        key={`${m.id}-time`}
                        cap="Время АС КРСПС"
                        value={heard ? clock(time.unix_s * 1000) : 'Не приходило'}
                        tone={stale ? 'warn' : ''}
                        sub={stale ? `${ago(time.age_ms)} назад` : ''}
                    />,
                ];
            })}
        </div>
    );
}

const SLOT_STATE: Partial<Record<SlotState, string>> = { starting: 'запуск', stopping: 'остановка', stopped: 'остановлен' };

function NeuralBoards({ entries, cameras }: { entries: NeuralDeviceStatus[]; cameras: CPPCamera[] }) {
    if (!entries.length) return <None title="Слотов нет" text="Техническое зрение не назначено ни одной плате." mute />;
    return (
        <div className="hm-nbs">
            {entries.map(entry => (
                <div key={entry.device_id} className="hm-nb" data-fault={entry.state === 'ok' ? undefined : entry.state === 'offline' ? `dev-${entry.device_id}` : `nn-${entry.device_id}`}>
                    <div className="hm-nb-h">
                        {entry.device_name}
                        {entry.state === 'offline' && <span className="bad">не отвечает</span>}
                        {entry.state === 'no_module' && <span className="warn">нет модуля</span>}
                    </div>
                    {entry.state === 'ok' && (
                        <div className="hm-nb-b">
                            {(entry.slots ?? []).map(s => {
                                const state = slotState(s);
                                const tone = state === 'running' ? 'ok' : state === 'error' ? 'err' : 'off';
                                return (
                                    <div key={slotKey(entry.device_id, s)} className="hm-slot" data-fault={slotKey(entry.device_id, s)}>
                                        <span className={`hm-dot ${tone}`} />
                                        <span className="nm">{slotName(s, cameras)}</span>
                                        {state === 'running' ? (
                                            <>
                                                <span className="num">{ru(s.fps)} к/с</span>
                                                <span className="num">{Math.round(s.infer_ms)} мс</span>
                                            </>
                                        ) : (
                                            <span className={`st${state === 'error' ? ' is-err' : ''}`}>{state === 'error' ? `ошибка ${s.code}` : SLOT_STATE[state]}</span>
                                        )}
                                    </div>
                                );
                            })}
                            {!entry.slots?.length && <div className="hm-slot is-none"><span /><span className="nm">слотов нет</span></div>}
                        </div>
                    )}
                </div>
            ))}
        </div>
    );
}

function ProfileCard({ profile, gatewayId }: { profile: ActiveProfile | null | undefined; gatewayId?: string }) {
    if (profile === undefined) {
        return (
            <div className="hm-pf">
                <span className="skel" style={{ width: 150, height: 46 }} />
                <span className="t">
                    <span className="skel" style={{ display: 'block', width: 110, height: 13 }} />
                    <span className="skel" style={{ display: 'block', width: 150, height: 10, marginTop: 8 }} />
                </span>
            </div>
        );
    }
    if (profile === null) return <div className="hm-pf is-none"><span className="t"><b>Не выбран</b></span></div>;
    // Тип машины по интеграции профиля; бэкенд до 1.0.5 её не шлёт — тогда по активной конфигурации шлюза
    const kind = machineKind(profile.integration ?? gatewayId ?? '');
    const machine = [profile.machine?.series, profile.machine?.serial && `№ ${profile.machine.serial}`].filter(Boolean).join(' ');
    const saved = profile.saved_at ? new Date(profile.saved_at * 1000).toLocaleDateString('ru-RU') : '';
    return (
        <div className="hm-pf">
            <img src={machineImage(kind)} alt={`${KIND_TITLE[kind]}, вид сбоку`} className={kind === 'rsm' || kind === 'iskra' ? '' : 'is-plan'} />
            <span className="t">
                <b>{profile.name}</b>
                {machine && <span>{machine}</span>}
                {profile.version ? <span>версия {profile.version}{saved && ` от ${saved}`}</span> : null}
            </span>
        </div>
    );
}

// ── Экран ──

// Администратор видит прежнюю главную с плитками разделов, остальные роли — состояние подсистем
export function HomeScreen() {
    return isAdmin(useRole()) ? <AdminHome /> : <ObserverHome />;
}

function ObserverHome() {
    const role = useRole();
    const admin = isAdmin(role);
    const nav = useNav(role);
    const { connected, lost, cameras: allCameras, devices: allDevices, activeProfile, gateway } = useSystem();
    // Плата под другим мастером — не устройство этой машины; пробные камеры мастера — не камеры
    const devices = useMemo(() => allDevices.filter(d => d.status !== 'foreign'), [allDevices]);
    const cameras = useMemo(() => allCameras.filter(c => !isProbeCamera(cameraName(c))), [allCameras]);
    const opens = (to: string) => nav.some(item => item.to === to);
    const hasKrsps = opens('/krsps');
    const hasNeural = opens('/neural');

    const { pools, errors: poolErrors } = usePools(devices, DISK_POLL_MS);
    const neural = useNeuralStatus();
    const krsps = useKrspsStatus(hasKrsps);
    const { items: detections, available: journalUp, loaded: journalLoaded } = useLastDetections(5);
    const hour = useHourDetections();
    const { resolve } = useClassResolver();
    const { cameraName: journalCamera } = useCameraNames();
    const now = useNow(10_000);
    const lostAt = useLostAt(lost);

    const journalDown = journalLoaded && !journalUp;
    const faults = useMemo(
        () => collectFaults({ devices, cameras, pools, poolErrors, neural, hasNeural, krsps, hasKrsps, journalDown }),
        [devices, cameras, pools, poolErrors, neural, hasNeural, krsps, hasKrsps, journalDown],
    );
    const toneOf = (sys: Sys) => worst(faults.filter(f => f.sys === sys).map(f => f.tone));

    // ── Табло ──
    const online = devices.filter(d => d.status === 'online');
    const offline = devices.filter(d => d.status !== 'online');
    const cameraLines = cameras.map(cameraLine);
    const dead = cameraLines.filter(l => l.tone === 'err').length;
    const partial = cameraLines.filter(l => l.tone === 'warn').length;
    const loadedPools = devices.map(d => pools[d.id]).filter((p): p is Pool => !!p);
    const storageFault = faults.find(f => f.sys === 'st');
    const modbus = modbusOf(krsps);
    const neuralEntries = neural ?? [];
    const slots = neuralEntries.flatMap(e => (e.state === 'ok' ? e.slots ?? [] : []));
    const running = slots.filter(s => slotState(s) === 'running').length;
    const failed = slots.filter(s => slotState(s) === 'error').length;
    const silentBoards = neuralEntries.filter(e => e.state === 'offline').length;

    const cells: Record<Sys, Cell> = {
        dev: devices.length ? {
            tone: offline.length ? 'err' : 'ok',
            value: `${online.length}/${devices.length}`, unit: 'в сети',
            note: offline.length ? `${offline.map(d => d.name).join(', ')} ${offline.length > 1 ? 'не отвечают' : 'не отвечает'}` : undefined,
        } : { tone: 'off', value: '—', note: 'устройства не добавлены' },
        st: loadedPools.length ? {
            tone: toneOf('st'),
            value: formatPair(loadedPools.reduce((n, p) => n + p.summary.used_bytes, 0), loadedPools.reduce((n, p) => n + p.summary.total_bytes, 0)),
            note: storageFault ? storageFault.title : undefined,
        } : devices.some(d => pools[d.id] === undefined) ? { tone: 'wait', value: '' } : {
            tone: devices.length ? 'warn' : 'off', value: '—', note: devices.length ? 'хранилище не отвечает' : 'устройств нет',
        },
        cam: cameras.length ? {
            tone: dead ? 'err' : partial ? 'warn' : 'ok',
            value: `${cameras.length - dead - partial}/${cameras.length}`, unit: 'в работе',
            note: dead ? `${dead} без потока` : partial ? `${partial} не полностью` : undefined,
        } : { tone: 'off', value: '—', note: 'камеры не добавлены' },
        kr: !hasKrsps ? { tone: 'off', value: '—', note: 'не настроена' }
            : krsps === undefined ? { tone: 'wait', value: '' }
            : krsps === null ? { tone: 'err', value: 'Не отвечает', word: true, note: 'шлюз не отвечает' }
            : modbus ? (
                modbus.master.online ? { tone: toneOf('kr'), value: 'На связи', word: true }
                : modbus.master.age_ms >= 0 ? { tone: 'err', value: 'Не в сети', word: true, note: `${ago(modbus.master.age_ms)} без запросов` }
                : { tone: toneOf('kr') === 'ok' ? 'off' : toneOf('kr'), value: 'Не опрашивала', word: true }
            ) : {
                tone: toneOf('kr'),
                value: krsps.modules.every(m => connState(m) === 'ok') ? 'На связи' : 'Нет связи', word: true,
                note: faults.find(f => f.sys === 'kr')?.short,
            },
        nn: !hasNeural ? { tone: 'off', value: '—', note: 'не назначено' }
            : neural === undefined ? { tone: 'wait', value: '' }
            : neural === null ? { tone: 'err', value: '—', note: 'модуль не отвечает' }
            : {
                tone: toneOf('nn'),
                value: `${running}/${slots.length}`, unit: 'в работе',
                note: [
                    failed && `${failed} с ошибкой`,
                    silentBoards && `${silentBoards} ${plural(silentBoards, 'плата молчит', 'платы молчат', 'плат молчат')}`,
                ].filter(Boolean).join(', ') || undefined,
            },
        det: journalDown ? { tone: 'warn', value: '—', note: 'журнал не отвечает' }
            : hour === undefined ? { tone: 'wait', value: '' }
            : { tone: 'ok', value: hour === null ? '—' : String(hour), unit: 'за час' },
    };

    // ── Вердикт ──
    const errs = faults.filter(f => f.tone === 'err').length;
    const warns = faults.length - errs;
    const verdict: { tone: Tone; text: string; note?: string } = lost
        ? { tone: 'err', text: 'Нет связи с сервером', note: lostAt ? `данные на ${clock(lostAt)}` : undefined }
        : !connected ? { tone: 'wait', text: 'Опрашиваю устройства и службы…' }
        : faults.length ? {
            tone: errs ? 'err' : 'warn',
            text: [
                errs && `${errs} ${plural(errs, 'неисправность', 'неисправности', 'неисправностей')}`,
                warns && `${warns} ${plural(warns, 'предупреждение', 'предупреждения', 'предупреждений')}`,
            ].filter(Boolean).join(', '),
        }
        : activeProfile === null ? { tone: 'off', text: 'Профиль машины не выбран' }
        : { tone: 'ok', text: 'Все подсистемы работают штатно' };

    const blockTone = (sys: Sys): Tone => (lost ? 'off' : cells[sys].tone);

    return (
        <section className={`screen home${lost ? ' is-stale' : ''}`}>
            <div className="scroll">
                <div className="hm-head hm-rise" style={rise(0)}>
                    <h1>Общее состояние</h1>
                    <p className={`hm-verdict is-${verdict.tone}`} key={verdict.text}>
                        <span className={`hm-dot ${verdict.tone}`} />
                        <b>{verdict.text}</b>
                        {verdict.note && <span>{verdict.note}</span>}
                    </p>
                </div>

                {lost && (
                    <div className="banner" style={{ marginBottom: 18 }}>
                        <Icon name="warn" size={16} />
                        Нет связи с сервером. Показаны последние полученные данные.
                    </div>
                )}

                {activeProfile === null && (
                    <div className="banner is-info" style={{ marginBottom: 18 }}>
                        <Icon name="kit" size={16} />
                        <span>
                            <b>Профиль не выбран.</b> Камеры, отображение и модули откроются после выбора профиля машины.
                        </span>
                        {canOpen('/profiles', role)
                            ? <Link className="btn btn--acc btn--sm" to="/profiles">Выбрать профиль</Link>
                            : <span style={{ marginLeft: 'auto' }}>Профиль выбирает администратор</span>}
                    </div>
                )}

                <div className="hm-board hm-rise" style={rise(1)}>
                    {SYSTEMS.map(({ id, label }) => {
                        const cell = cells[id];
                        const tone = lost ? 'off' : cell.tone;
                        const note = lost ? (lostAt ? `на ${clock(lostAt)}` : undefined) : tone === 'ok' ? undefined : cell.note;
                        return (
                            <button key={id} type="button" className={`hm-cell is-${tone}`} onClick={() => goTo(id)}>
                                <span className="k"><span className={`hm-dot ${tone}`} />{label}</span>
                                {cell.tone === 'wait' ? (
                                    <span className="v"><span className="skel" style={{ width: 74, height: 20, margin: '2px 0' }} /></span>
                                ) : (
                                    <span className={`v${cell.word ? ' is-word' : ''}`} key={cell.value}>
                                        {cell.value}
                                        {cell.unit && <small>{cell.unit}</small>}
                                    </span>
                                )}
                                {note && <span className="s">{note}</span>}
                            </button>
                        );
                    })}
                </div>

                {!lost && <FaultList faults={faults} now={now} />}

                <div className="hm-grid">
                    <div className="hm-col">
                        <Block id="dev" title="Устройства" tone={blockTone('dev')} i={2} link={opens('/devices') && more('/devices', 'Устройства')}>
                            {devices.length === 0 ? (
                                <None title="Устройства не добавлены" text="Ни одно вычислительное устройство не подключено." />
                            ) : (
                                [...devices].sort((a, b) => Number(a.status === 'online') - Number(b.status === 'online')).map(d => <DeviceRow key={d.id} device={d} />)
                            )}
                        </Block>
                        <Block id="st" title="Накопители" tone={blockTone('st')} i={5} link={canOpen('/settings/storage', role) && more('/settings/storage', 'Хранилище')}>
                            {devices.length === 0
                                ? <None title="Накопителей нет" text="Накопители появятся вместе с устройствами." mute />
                                : devices.map(d => <DiskRow key={d.id} device={d} pool={pools[d.id]} stale={!!poolErrors[d.id] && !!pools[d.id]} />)}
                        </Block>
                    </div>

                    <div className="hm-col">
                        <Block id="cam" title="Камеры" tone={blockTone('cam')} i={3} link={opens('/cameras') && more('/cameras', 'Камеры')}>
                            {cameras.length === 0 ? (
                                <None
                                    title="Камеры не добавлены"
                                    text={activeProfile === null
                                        ? (admin ? 'Камеры добавляются после выбора профиля машины.' : 'Камеры появятся, когда администратор выберет профиль машины.')
                                        : undefined}
                                    mute
                                />
                            ) : <CameraList cameras={cameras} />}
                        </Block>
                        <Block id="kr" title="АС КРСПС" tone={blockTone('kr')} i={6} link={hasKrsps && more('/krsps', 'Подробнее')}>
                            {!hasKrsps ? <None title="Не настроена" text="В действующем профиле нет обмена с АС КРСПС." mute />
                                : krsps === undefined ? <Skeleton rows={2} />
                                : krsps === null ? <None title="Шлюз не отвечает" text="Состояние обмена с АС КРСПС неизвестно." />
                                : <KrspsTiles status={krsps} />}
                        </Block>
                    </div>

                    <div className="hm-col">
                        <Block id="prof" title="Профиль" tone="ok" i={4} link={opens('/profiles') && more('/profiles', 'Профили')}>
                            <ProfileCard profile={activeProfile} gatewayId={gateway?.id} />
                        </Block>
                        <Block id="nn" title="Техническое зрение" tone={blockTone('nn')} i={7} link={admin && hasNeural && more('/neural/inference', 'Инференс')}>
                            {!hasNeural ? <None title="Не назначено" text="В действующем профиле нет технического зрения." mute />
                                : neural === undefined ? <Skeleton rows={3} />
                                : neural === null ? <None title="Модуль не отвечает" text="Состояние слотов неизвестно." />
                                : <NeuralBoards entries={neuralEntries} cameras={cameras} />}
                        </Block>
                        <Block
                            id="det"
                            title="Обнаружения"
                            tone={blockTone('det')}
                            i={8}
                            link={canOpen('/neural/journal', role) && hasNeural && more('/neural/journal', 'Журнал')}
                        >
                            {journalDown ? <None title="Журнал не отвечает" text="Последние обнаружения появятся, когда журнал снова ответит." />
                                : !journalLoaded ? <Skeleton rows={4} />
                                : detections.length === 0 ? <None title="Обнаружений пока не было" mute />
                                : (
                                    <div className="hm-dets">
                                        {detections.map(item => {
                                            const cls = detClass(item, resolve);
                                            return (
                                                <Link className="home-det" key={item.id} to="/neural/journal" state={{ open: item.id }}>
                                                    <span className="home-det-t">{fmtTime(item.started_at)}</span>
                                                    <span className="home-det-c">{journalCamera(item.camera_id)}</span>
                                                    <span className="hm-cls"><i style={{ background: cls.color }} />{cls.name}</span>
                                                </Link>
                                            );
                                        })}
                                    </div>
                                )}
                        </Block>
                    </div>
                </div>
            </div>
        </section>
    );
}
