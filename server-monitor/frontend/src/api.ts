// Запросы к API портала: 401 — сессия кончилась, приложение возвращается к входу

export const API = '/_monitor/api';

export interface Admin {
    id: number;
    login: string;
    name: string;
    created_at: number;
    last_login_at: number | null;
    disabled: boolean;
}

export class ApiError extends Error {
    constructor(public status: number, public detail: string, public body: Record<string, unknown> = {}) {
        super(detail);
    }
}

let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void) => { onUnauthorized = fn; };

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
    const { json, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (json !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetch(API + path, { credentials: 'same-origin', ...rest, headers, body: json !== undefined ? JSON.stringify(json) : rest.body });
    if (response.status === 401 && path !== '/login') onUnauthorized();
    const text = await response.text();
    const body = text ? (() => { try { return JSON.parse(text); } catch { return { detail: text }; } })() : {};
    if (!response.ok) throw new ApiError(response.status, typeof body.detail === 'string' ? body.detail : `HTTP ${response.status}`, body);
    return body as T;
}
