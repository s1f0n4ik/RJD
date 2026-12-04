import { useEffect, useRef, useState } from 'react';

export interface Board {
    ip: string;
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

export type StationKey = 'build' | 'ver' | 'prof' | 'net' | 'srv' | 'chk' | 'wipe';
export type StationState = 'done' | 'warn' | 'err' | 'now' | 'todo' | 'unknown';

export interface Details {
    at?: number;
    error?: string | null;
    card?: { series: string; serial: string; imei: string; tz_offset_min: number };
    profile?: { id: string; name: string; version: number | null };
    remote?: { enabled: boolean; server: string | null; install_allowed: boolean };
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
    route: { state: Record<StationKey, StationState>; next: StationKey | null; protocol: { file: string; passed: boolean; at: number } | null };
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
    scan: { scanning: boolean; progress: [number, number]; nets: string[]; scanned_at: number };
    latest: ReleaseView | null;
}

export interface Place {
    key: string;
    name: string;
    modules: string[];
    cameras: string[];
}

export interface ProfileFile {
    file: string;
    source: 'standard' | 'own';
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
    settings: { subnet: string; server: string; login: string };
    releases: ReleaseView[];
    latest: ReleaseView | null;
    profiles: { standard: ProfileFile[]; own: ProfileFile[] };
    kits: { name: string; clips: string[]; expect: unknown }[];
    maps: { tiles: string | null; tiles_size: number; map: string | null };
}

export interface JobStep {
    title: string;
    state: 'todo' | 'now' | 'done' | 'err' | 'skip';
    detail: string;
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
