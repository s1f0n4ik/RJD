import { sameJson } from '../utils/same-json';

/**
 * Реестр устройств и маршрутизация запросов.
 *
 * Мастер — чистый веб-стек; каждый media-center (со своим сигналингом и
 * storage-service) — отдельное устройство. Все обращения к устройству идут
 * через backend-прокси /d/{deviceId}/{service}/... — этот модуль строит пути.
 *
 * Кэш загружается при старте приложения (см. main.tsx) и обновляется
 * страницей настроек устройств.
 */

export interface DeviceTelemetry {
    hostname?: string;
    version?: string;
    uptime_sec?: number;
    platform?: { platform: string; label: string; mode: string; npu_cores: number; max_streams: number };
    cpu?: { cores: number; load_1: number; load_5: number; load_15: number; percent?: number };
    memory?: { total_bytes?: number; available_bytes?: number };
    temperature?: Array<{ zone: string; celsius: number }>;
    network?: Array<{ iface: string; rx_bytes: number; tx_bytes: number }>;
    disks?: Array<{ label: string; path: string; available: boolean; total_bytes?: number; free_bytes?: number }>;
}

// Мастер, под которым плата: id его платы, имя (машина и хост) и время захвата, мс
export interface BoardOwner {
    id: string;
    name: string;
    since: number;
}

export interface Device {
    id: string;
    ip: string;
    name: string;
    modules: string[];
    // foreign — плата под другим мастером: этот мастер ей не управляет
    status: 'online' | 'offline' | 'unknown' | 'foreign';
    owner?: BoardOwner | null;
    last_seen: number | null;
    telemetry: DeviceTelemetry | null;
    // RTT опроса /system/info, считает backend
    ping_ms: number | null;
    // Скорость сети по дельтам счётчиков, считает backend
    net_rx_bps: number | null;
    net_tx_bps: number | null;
}

export interface RoutingTable {
    birdview: string | null;
    neural: string | null;
    krsps: string | null;
    cameras: string | null;
}

export const EMPTY_ROUTING: RoutingTable = { birdview: null, neural: null, krsps: null, cameras: null };

// В кэш попадают только известные слоты: старый бэкенд шлёт ещё camera_types
const pickRouting = (raw?: Partial<RoutingTable> | null): RoutingTable => {
    const result = { ...EMPTY_ROUTING };
    for (const slot of Object.keys(EMPTY_ROUTING) as Array<keyof RoutingTable>) {
        result[slot] = raw?.[slot] ?? null;
    }
    return result;
};

export interface DevicePassport {
    id: string;
    ip: string;
    hostname?: string;
    version?: string;
    modules: string[];
    known: boolean;
    // Под другим мастером: добавить можно только «Забрать плату»
    owner?: BoardOwner | null;
    // Что плата умеет для мастера: config.read, config.hold, owner
    capabilities?: string[] | null;
}

// Устройство активного профиля: missing — профиль его помнит, а в машине его нет
export interface ProfileDevice {
    name: string;
    missing: boolean;
}

// Переименования при взятии платы в профиль: занятые id камер и ключи получили свободные
export interface Renamed {
    kind: string;
    from: string;
    to: string;
}

// Итог добавления: ошибка загрузки профиля и переименования
export interface UseResult {
    error: string | null;
    renamed: Renamed[];
}

export interface ScanResult {
    id: string;
    ip: string;
    hostname?: string;
    version?: string;
    modules: string[];
    known: boolean;
    owner?: BoardOwner | null;
}

// ── Кэш ──

let devicesCache: Device[] = [];
let routingCache: RoutingTable = { ...EMPTY_ROUTING };
// null — профиль не загружен, undefined — бэкенд о них не сообщает
let profileDevicesCache: Record<string, ProfileDevice> | null | undefined;
let devicesRequest = 0;
let appliedDevicesRequest = 0;

// Обрыв связи браузер называет «Failed to fetch», пустой ответ — statusText по-английски; оператору — по-русски
const send = (url: string, init?: RequestInit): Promise<Response> =>
    fetch(url, init).catch((error: unknown) => {
        throw error instanceof DOMException && error.name === 'AbortError' ? error : new Error('Нет связи с мастером — проверьте сеть');
    });

async function json<T>(res: Response): Promise<T> {
    if (!res.ok) {
        // Оператор видит причину без кода HTTP
        let detail = res.status >= 500 ? 'мастер не ответил' : 'запрос отклонён';
        try {
            const body = await res.json();
            const reason = body?.detail ?? body?.error;
            if (typeof reason === 'string' && reason) detail = reason;
        } catch { /* тело не JSON */ }
        throw new Error(detail);
    }
    return res.json() as Promise<T>;
}

const applyProfileDevices = (next: Record<string, ProfileDevice> | null | undefined) => {
    if (next !== undefined && !sameJson(profileDevicesCache, next)) profileDevicesCache = next;
};

export async function loadDevices(signal?: AbortSignal): Promise<{ devices: Device[]; routing: RoutingTable }> {
    const request = ++devicesRequest;
    const data = await send('/api/devices', { signal })
        .then(json<{ devices: Device[]; routing: RoutingTable; profile_devices?: Record<string, ProfileDevice> | null }>);
    if (request > appliedDevicesRequest) {
        appliedDevicesRequest = request;
        const devices = data.devices ?? [];
        const routing = pickRouting(data.routing);
        if (!sameJson(devicesCache, devices)) devicesCache = devices;
        if (!sameJson(routingCache, routing)) routingCache = routing;
        applyProfileDevices(data.profile_devices);
    }
    return { devices: devicesCache, routing: routingCache };
}

// Реестр из WebSocket-состояния: счётчики запросов не трогаем, ответ правки по REST остаётся новее
export function applyDevices(
    devices: Device[],
    routing?: Partial<RoutingTable> | null,
    profileDevices?: Record<string, ProfileDevice> | null,
): void {
    const nextRouting = pickRouting(routing);
    if (!sameJson(devicesCache, devices)) devicesCache = devices;
    if (!sameJson(routingCache, nextRouting)) routingCache = nextRouting;
    applyProfileDevices(profileDevices);
}

export const getDevices = (): Device[] => devicesCache;
export const getRouting = (): RoutingTable => routingCache;
export const getProfileDevices = (): Record<string, ProfileDevice> | null | undefined => profileDevicesCache;

// ── Построение путей ──

const devicePath = (deviceId: string, service: 'mc' | 'storage' | 'signaling', path: string) =>
    `/d/${encodeURIComponent(deviceId)}/${service}${path.startsWith('/') ? path : `/${path}`}`;

/** REST media-center конкретного устройства: /d/{id}/mc/camera и т.п. */
export const mcPath = (deviceId: string, path: string) => devicePath(deviceId, 'mc', path);

/** storage-service конкретного устройства: записи, журнал, диск. */
export const storagePath = (deviceId: string, path: string) => devicePath(deviceId, 'storage', path);

/** WebSocket сигналинга устройства — с ws/wss по протоколу страницы. */
export const signalingWsUrl = (deviceId: string, path: string): string => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${devicePath(deviceId, 'signaling', path)}`;
};

/** Устройство, на которое таблица маршрутизации назначила модуль. */
export function moduleDeviceId(module: 'birdview' | 'neural'): string {
    const deviceId = routingCache[module];
    if (!deviceId) {
        throw new Error(`Модуль «${module}» не назначен ни одному устройству — настройте маршрутизацию`);
    }
    return deviceId;
}

/** Устройство по умолчанию для новых камер; null — маршрут не задан. */
export const defaultCameraDeviceId = (): string | null => routingCache.cameras;

/** REST media-center устройства, назначенного модулю: /linker/*, /neural/*. */
export const modulePath = (module: 'birdview' | 'neural', path: string) =>
    mcPath(moduleDeviceId(module), path);

/** Сигналинг устройства модуля birdview: потоки линкера, калибратор. */
export const birdviewSignalingUrl = (path: string) =>
    signalingWsUrl(moduleDeviceId('birdview'), path);

// ── API страницы настроек ──

export const devicesApi = {
    load: loadDevices,

    scan(): Promise<{ found: ScanResult[] }> {
        return send('/api/devices/scan', { method: 'POST' }).then(json<{ found: ScanResult[] }>);
    },

    // conflicts — id камер устройства, занятые на других; duplicates — его камеры, уже добавленные на других
    probe(ip: string): Promise<{ device: DevicePassport; conflicts?: string[]; duplicates?: string[] }> {
        return send('/api/devices/probe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ip }),
        }).then(json<{ device: DevicePassport; conflicts?: string[]; duplicates?: string[] }>);
    },

    async poll(deviceId: string): Promise<Device> {
        const data = await send(`/api/devices/${encodeURIComponent(deviceId)}/poll`, {
            method: 'POST',
        }).then(json<{ device: Device }>);
        appliedDevicesRequest = ++devicesRequest;
        devicesCache = devicesCache.map(d => (d.id === deviceId ? data.device : d));
        return data.device;
    },

    // force — забрать плату у другого мастера после подтверждения оператора; use — новое устройство профиля или вместо отсутствующего
    async add(device: {
        id: string; ip: string; name: string; modules: string[]; force?: boolean;
        use: 'new' | 'replace'; replace?: string | null;
    }): Promise<UseResult> {
        const data = await send('/api/devices', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(device),
        }).then(json<{ transition_error?: string | null; renamed?: Renamed[] }>);
        await loadDevices();
        return { error: data.transition_error ?? null, renamed: data.renamed ?? [] };
    },

    // «Забрать плату»: добавленная плата под другим мастером переходит к этому; ответ — ошибка загрузки профиля или null
    async claim(deviceId: string): Promise<string | null> {
        const data = await send(`/api/devices/${encodeURIComponent(deviceId)}/claim`, { method: 'POST' })
            .then(json<{ transition_error?: string | null }>);
        await loadDevices();
        return data.transition_error ?? null;
    },

    async rename(deviceId: string, name: string): Promise<void> {
        await send(`/api/devices/${encodeURIComponent(deviceId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name }),
        }).then(json);
        await loadDevices();
    },

    // «Удалить»: устройство уходит из загруженного профиля и останавливается; ответ — предупреждение об остановке или null
    async remove(deviceId: string): Promise<string | null> {
        const data = await send(`/api/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' })
            .then(json<{ transition_error?: string | null }>);
        await loadDevices();
        return data.transition_error ?? null;
    },

    async saveRouting(routing: RoutingTable): Promise<void> {
        await send('/api/devices/routing', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(routing),
        }).then(json);
        await loadDevices();
    },
};
