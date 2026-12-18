import { useEffect, useRef, useState } from 'react';

export interface Board {
    ip: string;
    mac: string | null;
    // Та же плата отвечает и на этих адресах
    aliases: string[];
    roles: string[];
    version: string | null;
    number: string | null;
    owner: { id: string; name: string } | null;
    master_ip: string | null;
    model: string | null;
    supported: boolean;
    disk_free: number | null;
    disk_total: number | null;
    busy: boolean;
    legacy: boolean;
    fresh: boolean;
}

export function masterFirst(boards: Board[], master: string): Board[] {
    return [...boards].sort((a, b) => Number(b.ip === master) - Number(a.ip === master));
}

export type StationKey = 'build' | 'ver' | 'prof' | 'net' | 'srv' | 'chk' | 'wipe';
export type StationState = 'done' | 'warn' | 'err' | 'now' | 'todo' | 'unknown';

export interface Details {
    at?: number;
    error?: string | null;
    // Мастер не ответил: остальные поля — последние прочитанные
    stale?: boolean;
    card?: { series: string; serial: string; imei: string; tz_offset_min: number };
    profile?: { id: string; name: string; version: number | null };
    remote?: { enabled: boolean; server: string | null; install_allowed: boolean; connected?: boolean };
    maps?: number;
    static?: boolean;
}

export interface Product {
    key: string;
    master: string;
    boards: Board[];
    name: string;
    details: Details;
    version: string | null;
    number: string | null;
    version_label: string;
    diverged: boolean;
    behind: boolean;
    route: {
        state: Record<StationKey, StationState>; next: StationKey | null;
        protocol: { file: string; passed: boolean; at: number; skipped: boolean } | null;
        // Проверку отменили: шаг жёлтый, очистка пропущена
        skipped: boolean;
        // Все шаги до проверки сделаны, проверка пройдена или отменена
        complete: boolean;
    };
    job: Job | null;
}

export interface ReleaseView {
    name: string;
    tag: string;
    base: string;
    number: string;
    label: string;
    base_label: string | null;
    kind: 'full' | 'delta';
    size: number;
}

export interface Overview {
    products: Product[];
    new: Board[];
    legacy: Board[];
    orphans: Board[];
    scan: {
        scanning: boolean; progress: [number, number]; nets: string[]; scanned_at: number;
        // Подсеть стенда; null — общий обход всех подсетей ноутбука
        subnet: string | null;
        // Обход не нашёл единственной подсети с платами: выбирает пользователь
        choose: boolean;
        candidates: SubnetCandidate[];
    };
    latest: ReleaseView | null;
}

export interface SubnetCandidate {
    net: string;
    // Адрес ноутбука в этой подсети; null — подсеть задана вручную
    address: string | null;
    adapter: string;
    virtual: boolean;
    // Плат в подсети по последнему общему обходу
    boards: number;
}

export interface Place {
    key: string;
    name: string;
    modules: string[];
    cameras: string[];
    // Место платы-мастера: по отметке в файле, единственное место или «мастер» в имени
    master: boolean;
}

// Ядра конфигурации мастера (как в его окне «Новый профиль»); '' — свободная, без АС КРСПС
export const CORES = [
    { id: 'rsm-2000', title: 'РСМ-2000', sub: 'CAN: типы и опасности обнаружений, номера камер' },
    { id: 'kzt', title: 'КЖТ', sub: 'Modbus: навесное и грузы в рабочей зоне' },
    { id: 'iskra', title: 'Страж', sub: 'Modbus: запись 28163, коды и зоны' },
    { id: '', title: 'Свободная', sub: 'Без АС КРСПС: камеры, тех. зрение, 360, запись и отображения' },
] as const;

export interface ProfileFile {
    file: string;
    // empty — не файл: пустой профиль, который мастер создаёт сам на ядре core
    source: 'standard' | 'own' | 'empty';
    core?: string;
    ok: boolean;
    error: string | null;
    server: { key: string; name: string; revision: number } | null;
    id?: string;
    name?: string;
    version?: number;
    integration?: string;
    places?: Place[];
    cameras?: number;
    neural?: string[];
}

export interface UsbInfo {
    root: string;
    free: number;
    settings: { subnet: string; server: string; login: string; auto_places: boolean; set_ip: boolean; memtest: boolean };
    releases: ReleaseView[];
    latest: ReleaseView | null;
    profiles: { standard: ProfileFile[]; own: ProfileFile[] };
    kits: { name: string; clips: string[]; expect: unknown }[];
    maps: { tiles: string | null; tiles_size: number; map: string | null };
}

export interface JobStep {
    title: string;
    state: 'todo' | 'now' | 'done' | 'warn' | 'err' | 'skip';
    detail: string;
    children?: JobStep[];
    progress?: number | null;
    note?: string;
}

export interface Job {
    id: string;
    kind: string;
    title: string;
    product: string | null;
    steps: JobStep[];
    state: 'running' | 'done' | 'failed' | 'cancelled';
    error: string | null;
    result: Record<string, any>;
    log: string[];
    progress: number | null;
    note: string;
    started: number;
    finished: number | null;
    cancellable: boolean;
}

export class ApiError extends Error {}

export async function call<T>(path: string, body?: unknown, method?: string): Promise<T> {
    let response: Response;
    try {
        response = await fetch(path, {
            method: method || (body === undefined ? 'GET' : 'POST'),
            headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    } catch {
        throw new ApiError('Приложение не отвечает');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiError(data.error || 'Запрос не выполнен');
    return data as T;
}

export async function uploadProfile(file: File): Promise<ProfileFile> {
    const response = await fetch('/api/profiles/own', {
        method: 'POST', headers: { 'X-File-Name': encodeURIComponent(file.name) }, body: file,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiError(data.error || 'Файл не загружен');
    return data as ProfileFile;
}

export type UsbKind = 'release' | 'profile';

export function usbKind(name: string): UsbKind | null {
    const lower = name.toLowerCase();
    return lower.endsWith('.tar') ? 'release' : lower.endsWith('.varan') ? 'profile' : null;
}

// Файл на флешку: выпуск .tar или свой профиль .varan. XHR, а не fetch — ради хода передачи полного выпуска
export function uploadUsbFile(file: File, onProgress: (share: number) => void): Promise<ReleaseView | ProfileFile> {
    const kind = usbKind(file.name);
    return new Promise((resolve, reject) => {
        if (!kind) {
            reject(new ApiError('Не тот файл: нужен выпуск .tar или профиль .varan'));
            return;
        }
        const xhr = new XMLHttpRequest();
        xhr.open('POST', kind === 'release' ? '/api/releases' : '/api/profiles/own');
        xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
        xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
        xhr.onload = () => {
            let data: any = {};
            try { data = JSON.parse(xhr.responseText); } catch { /* ответ не JSON — ниже общая ошибка */ }
            if (xhr.status >= 200 && xhr.status < 300) resolve(data);
            else reject(new ApiError(data.error || 'Файл не загружен'));
        };
        xhr.onerror = () => reject(new ApiError('Приложение не отвечает'));
        xhr.send(file);
    });
}

// Опрос ручки с паузой между ответами
export function usePoll<T>(path: string | null, ms: number): { data: T | null; error: string | null; reload: () => void } {
    const [data, setData] = useState<T | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        if (!path) return;
        let timer = 0;
        const run = async () => {
            try {
                const value = await call<T>(path);
                if (!alive.current) return;
                setData(value);
                setError(null);
            } catch (e) {
                if (alive.current) setError((e as Error).message);
            }
            if (alive.current) timer = window.setTimeout(run, ms);
        };
        run();
        return () => {
            alive.current = false;
            window.clearTimeout(timer);
        };
    }, [path, ms, tick]);
    return { data, error, reload: () => setTick(t => t + 1) };
}

export function useJob(id: string | null): Job | null {
    const [job, setJob] = useState<Job | null>(null);
    useEffect(() => {
        if (!id) {
            setJob(null);
            return;
        }
        let alive = true;
        let timer = 0;
        const run = async () => {
            try {
                const value = await call<Job>(`/api/job?id=${id}`);
                if (!alive) return;
                setJob(value);
                if (value.state !== 'running') return;
            } catch {
                // Связь с приложением пропала на миг: следующий опрос
            }
            if (alive) timer = window.setTimeout(run, 1000);
        };
        run();
        return () => {
            alive = false;
            window.clearTimeout(timer);
        };
    }, [id]);
    return job;
}

export function gb(bytes: number | null | undefined): string {
    if (!bytes) return '0 ГБ';
    return `${(bytes / 2 ** 30).toFixed(bytes >= 10 * 2 ** 30 ? 0 : 1).replace('.', ',')} ГБ`;
}

export function mb(bytes: number): string {
    return bytes >= 2 ** 30 ? gb(bytes) : `${Math.max(1, Math.round(bytes / 2 ** 20))} МБ`;
}

export function short(ip: string): string {
    return '.' + ip.split('.').pop();
}

export function roleText(roles: string[]): string {
    if (roles.includes('master') && roles.includes('minion')) return 'мастер + исполнитель';
    if (roles.includes('master')) return 'мастер';
    if (roles.includes('minion')) return 'исполнитель';
    return 'без роли';
}
