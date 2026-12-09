import { useEffect, useMemo, useState } from 'react';
import { useSystem } from '../../app/SystemContext';
import { storagePath, type Device } from '../../services/devices';
import { journalApi } from '../../features/neural/api/journal';
import type { JournalDetection } from '../../features/neural/api/journal-types';
import { wallNow } from '../../features/neural/components/journal/format';
import { krspsApi } from '../../features/krsps/api/client';
import type { GwStatus } from '../../features/krsps/types';
import { sameJson } from '../../utils/same-json';

/** Диск устройства как его отдаёт storage-service; null — служба не ответила. */
export interface DiskState {
    path: string;
    total_bytes: number;
    used_bytes: number;
    records_bytes: number;
    /** Кадры и база журнала обнаружений; резерв — их лимиты, 0 без нейронного модуля */
    journal_bytes: number;
    journal_reserve_bytes: number;
    total_gb: number;
    used_gb: number;
    free_gb: number;
    records_gb: number;
    used_percent: number;
    max_used_percent: number;
}

const DISK_POLL_MS = 20_000;
const JOURNAL_POLL_MS = 15_000;

/** Диски всех устройств: ключ — id устройства. */
export function useDisks(devices: Device[]) {
    const [disks, setDisks] = useState<Record<string, DiskState | null>>({});

    const ids = devices.map(d => d.id).join(',');
    useEffect(() => {
        if (!ids) return;
        let alive = true;

        const load = async () => {
            const result: Record<string, DiskState | null> = {};
            await Promise.all(ids.split(',').map(async id => {
                try {
                    const res = await fetch(storagePath(id, '/api/recordings/disk'));
                    if (!res.ok) throw new Error(String(res.status));
                    result[id] = await res.json();
                } catch {
                    result[id] = null;
                }
            }));
            if (alive) setDisks(result);
        };

        load();
        const timer = window.setInterval(load, DISK_POLL_MS);
        return () => { alive = false; window.clearInterval(timer); };
    }, [ids]);

    return disks;
}

// Последние обнаружения журнала мастера; мастер не ответил — блок на экран не попадает
export function useLastDetections(limit = 4) {
    const [items, setItems] = useState<JournalDetection[]>([]);
    const [available, setAvailable] = useState(false);
    // Первый ответ журнала получен, каким бы он ни был
    const [loaded, setLoaded] = useState(false);

    useEffect(() => {
        let alive = true;

        const load = async () => {
            try {
                const res = await journalApi.list({}, { limit });
                if (alive) { setItems(res.detections ?? []); setAvailable(true); }
            } catch {
                if (alive) { setAvailable(false); setItems([]); }
            }
            if (alive) setLoaded(true);
        };

        load();
        const timer = window.setInterval(load, JOURNAL_POLL_MS);
        return () => { alive = false; window.clearInterval(timer); };
    }, [limit]);

    return { items, available, loaded };
}

const KRSPS_POLL_MS = 3000;
const HOUR_MS = 3_600_000;

/** Модули шлюза АС КРСПС для блока главной: undefined — ответа ещё не было, null — шлюз не ответил.
 *  Опрос идёт, только пока enabled: без АС КРСПС в системе спрашивать некого. */
export function useKrspsStatus(enabled: boolean): GwStatus | null | undefined {
    const [status, setStatus] = useState<GwStatus | null | undefined>(undefined);

    useEffect(() => {
        if (!enabled) {
            setStatus(undefined);
            return undefined;
        }
        let alive = true;
        const load = async () => {
            const next = await krspsApi.getStatus().catch(() => null);
            if (alive) setStatus(previous => (sameJson(previous, next) ? previous : next));
        };
        void load();
        const timer = window.setInterval(() => void load(), KRSPS_POLL_MS);
        return () => { alive = false; window.clearInterval(timer); };
    }, [enabled]);

    return status;
}

/** Обнаружений за последний час по журналу; null — журнал не ответил. Время журнала настенное: граница — wallNow() */
export function useHourDetections(): number | null | undefined {
    const [count, setCount] = useState<number | null | undefined>(undefined);

    useEffect(() => {
        let alive = true;
        const load = async () => {
            try {
                const res = await journalApi.list({ tFrom: wallNow() - HOUR_MS }, { limit: 1 });
                if (alive) setCount(res.total);
            } catch {
                if (alive) setCount(null);
            }
        };
        void load();
        const timer = window.setInterval(() => void load(), JOURNAL_POLL_MS);
        return () => { alive = false; window.clearInterval(timer); };
    }, []);

    return count;
}

/** Текущее время с шагом ms: давность в строках обновляется и без новых данных */
export function useNow(ms: number): number {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), ms);
        return () => window.clearInterval(timer);
    }, [ms]);
    return now;
}

/** Сводка шлюза КРСПС для плитки: null — шлюз не ответил. */
export interface GatewaySummary {
    // Активная интеграция шлюза; нет у бэкенда старше этого поля
    id?: string;
    modules: number;
    connected: number;
}

// Сводка приходит в общем состоянии системы по WebSocket
export function useGatewayStatus(): GatewaySummary | null {
    return useSystem().gateway ?? null;
}

/** Сводка слотов техзрения по всем платам с neural */
export interface NeuralSummary {
    devices: number;
    // Платы, ответившие слотами
    ok: number;
    slots: number;
    running: number;
    failed: number;
    offline: number;
    missing: number;
}

// undefined — ответа ещё не было, null — мастер не ответил
export function useNeuralSummary(): NeuralSummary | null | undefined {
    return useSystem().neural;
}

const plural = (n: number, one: string, few: string, many: string) => {
    const mod10 = n % 10, mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
};

/** Подпись плитки техзрения: части с нулём не пишутся */
export function neuralSummaryParts(s: NeuralSummary | null | undefined): string[] {
    if (!s) return ['модуль не отвечает'];
    if (!s.devices) return ['модуль не назначен'];
    const parts = [
        s.running ? `${s.running} ${plural(s.running, 'слот', 'слота', 'слотов')} в работе` : '',
        s.failed ? `${s.failed} с ошибкой` : '',
        s.offline ? `${s.offline} ${plural(s.offline, 'плата', 'платы', 'плат')} не в сети` : '',
        s.missing ? `${s.missing} без модуля` : '',
    ].filter(Boolean);
    return parts.length ? parts : [s.slots ? 'обработка остановлена' : 'слотов нет'];
}

/** Плитка гаснет, только если не ответила ни одна плата */
export const neuralSummaryOff = (s: NeuralSummary | null | undefined) => !s || !s.devices || !s.ok;

/** Сводка вывода 360 для плитки: null — устройство модуля не ответило */
export interface LinkerSummary {
    running: boolean;
    viewMode: string;
    /** Оба вида идут своими потоками */
    dualOutput: boolean;
}

export function useLinkerStatus(): LinkerSummary | null | undefined {
    const raw = useSystem().linker;
    // undefined — сводки ещё не было, null — устройство модуля не ответило
    return useMemo(() => (raw
        ? { running: raw.running, viewMode: raw.view_mode, dualOutput: raw.dual_output }
        : raw), [raw]);
}
