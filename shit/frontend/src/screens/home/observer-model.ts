// Главная наблюдателя: неисправности, табло и вердикт. Одна модель на рабочее место и телефон
import { useEffect, useMemo, useState } from 'react';
import { isAdmin, useNav, useRole } from '../../app/role';
import { useSystem } from '../../app/SystemContext';
import { useNeuralStatus, type NeuralDeviceStatus } from '../../app/neuralStatus';
import { describeError } from '../../components/webrtc/error-codes';
import type { SlotState, SlotStatus } from '../../features/neural/api/types';
import { connState } from '../../features/krsps/components/ModuleBits';
import type { GwModbusModule, GwStatus } from '../../features/krsps/types';
import { humanizeError } from '../../features/krsps/utils/errors';
import type { Device } from '../../services/devices';
import type { CPPCamera } from '../../types';
import { isProbeCamera } from '../../utils/probeFilter';
import { cameraStatus } from '../cameras/model';
import { formatBytes, formatPair } from '../devices/model';
import { MODULE_LABEL as KRSPS_LABEL } from '../krsps/sections';
import { usePools, type Pool } from '../settings/pool';
import { useHourDetections, useKrspsStatus, useLastDetections, useNow } from './useHomeData';

const DISK_POLL_MS = 20_000;
// Время от АС КРСПС старше этого считается устаревшим, как в шлюзе
export const TIME_STALE_MS = 15_000;

export type Tone = 'ok' | 'warn' | 'err' | 'off' | 'wait';
export type Sys = 'dev' | 'st' | 'cam' | 'kr' | 'nn' | 'det';

/** Неисправность для списка «Требует внимания»; since — unix ms начала, если оно известно */
export interface Fault {
    key: string;
    sys: Sys;
    tone: 'err' | 'warn';
    title: string;
    short: string;
    since?: number;
}

/** Ячейка табло: значение, единица, подпись — только когда что-то не так */
export interface Cell {
    tone: Tone;
    value: string;
    unit?: string;
    word?: boolean;
    note?: string;
}

export const SYSTEMS: Array<{ id: Sys; label: string }> = [
    { id: 'dev', label: 'Устройства' },
    { id: 'st', label: 'Накопители' },
    { id: 'cam', label: 'Камеры' },
    { id: 'kr', label: 'АС КРСПС' },
    { id: 'nn', label: 'Слоты техзрения' },
    { id: 'det', label: 'Обнаружения' },
];

export const RANK: Record<Tone, number> = { err: 3, warn: 2, ok: 1, off: 0, wait: 0 };
const worst = (tones: Tone[]): Tone => tones.reduce<Tone>((a, t) => (RANK[t] > RANK[a] ? t : a), 'ok');

// 1 камера · 2 камеры · 5 камер
export const plural = (n: number, one: string, few: string, many: string) => {
    const mod10 = n % 10, mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
};

// «а», «а и б», «а, б и в»
const andList = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} и ${items[items.length - 1]}`);

export const ru = (v: number, digits = 1) => v.toFixed(digits).replace('.', ',');

// Сколько прошло: до минуты секунды с десятой, до часа минуты и секунды, дальше часы и минуты
export const ago = (ms: number) => {
    if (ms < 60_000) return `${ru(ms / 1000)} с`;
    if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} мин ${Math.floor((ms % 60_000) / 1000)} с`;
    return `${Math.floor(ms / 3_600_000)} ч ${Math.floor((ms % 3_600_000) / 60_000)} мин`;
};

// Давность неисправности в списке: 40 с · 7 мин · 3 ч 20 мин
export const duration = (ms: number) => {
    const min = Math.floor(Math.max(0, ms) / 60_000);
    if (min < 1) return `${Math.max(1, Math.floor(ms / 1000))} с`;
    if (min < 60) return `${min} мин`;
    return `${Math.floor(min / 60)} ч ${min % 60} мин`;
};

export const clock = (ms: number) => new Date(ms).toLocaleTimeString('ru-RU');

export const cameraName = (c: CPPCamera) => c.display_name || c.id;

// Состояние слота: у прежней платы поля state нет, оно выводится из running и code
export const slotState = (s: SlotStatus): SlotState => s.state ?? (s.running ? 'running' : s.code !== 0 ? 'error' : 'starting');

// Слот называется камерами своего полотна; список видеопотоков наблюдателю закрыт
export function slotName(s: SlotStatus, cameras: CPPCamera[]): string {
    const names = s.tiles.map(t => {
        const camera = cameras.find(c => c.id === t.camera);
        return camera ? cameraName(camera) : t.camera;
    });
    return names.length ? names.join(' + ') : s.stream_id;
}

export const slotKey = (deviceId: string, s: SlotStatus) => `slot-${deviceId}-${s.stream_id}-${s.config_id}`;

// Состояние камеры в тонах главной; камера молчащей платы — следствие неисправности платы
export function cameraLine(c: CPPCamera): { tone: Tone; label: string; fault: string } {
    if (c.offline) return { tone: 'err', label: 'плата не отвечает', fault: `dev-${c.device_id}` };
    const status = cameraStatus(c);
    const tone: Tone = status.tone === 'ok' || status.tone === 'warn' || status.tone === 'err' ? status.tone : 'off';
    return { tone, label: status.label, fault: tone === 'ok' ? '' : `cam-${c.id}` };
}

// Ведущий Modbus — единственный модуль, у которого есть «на связи» со стороны АС КРСПС
export const modbusOf = (status: GwStatus | null | undefined) =>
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

// Момент, когда пропала связь с сервером: всё на экране — данные на это время
function useLostAt(lost: boolean): number | null {
    const [at, setAt] = useState<number | null>(null);
    useEffect(() => setAt(lost ? Date.now() : null), [lost]);
    return at;
}

/** Данные, неисправности, табло и вердикт главной наблюдателя */
export function useObserverHome() {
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

    return {
        role, admin, opens, hasKrsps, hasNeural, lost, lostAt, activeProfile, gateway, devices, cameras,
        pools, poolErrors, neural, neuralEntries, krsps, modbus, detections, journalLoaded, journalDown, now,
        faults, cells, verdict,
    };
}

export type ObserverHomeModel = ReturnType<typeof useObserverHome>;
