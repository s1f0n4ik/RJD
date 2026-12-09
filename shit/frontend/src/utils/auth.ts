// Режим сборки: true — логин требуется на все маршруты, включая / и /kiosk.
export const FULL_AUTH = import.meta.env.VITE_FULL_AUTH === 'true';

// Конец сессии ЛВС на часах браузера, мс; подпись не проверяется — гейт фронтовый, проверять нечем. exp машина пишет
// по своим часам, а без интернета они отстают на годы (у платы нет батарейки часов, NTP недоступен): сравнение exp с
// часами браузера молча отбрасывало свежий токен. Поэтому срок — от входа: сейчас + (exp − iat); токен без iat
// (прежний бэкенд) — по exp; 0 — не токен
export const tokenDeadline = (token: string): number => {
    const parts = token.split('.');
    if (parts.length !== 3) return 0;
    try {
        const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
        if (typeof payload.exp !== 'number') return 0;
        return typeof payload.iat === 'number' ? Date.now() + (payload.exp - payload.iat) * 1000 : payload.exp * 1000;
    } catch {
        return 0;
    }
};
const EXPIRES = 'expires';

export interface AuthPolicy {
    entrance: 'lan' | 'remote';
    login_required: boolean;
}

// Вход, через который открыто приложение; известен после ответа /auth/policy
let policy: AuthPolicy = { entrance: 'lan', login_required: false };
const REQUEST_TIMEOUT_MS = 8_000;

export const authPolicy = (): AuthPolicy => policy;

export interface Session {
    token: string;
    role: string;
    username: string;
}

// Удалённый вход: сессия — HttpOnly-cookie машины, в памяти вкладки — только роль и имя. Сервер парка без домена открывает
// все машины с одного адреса, и общий localStorage отдал бы токен одной машины другой
let remote: Session | null = null;
// Номер сессии удалённого входа в этой вкладке: меняется при входе и выходе
let remoteMark = 0;
const REMOTE_TOKEN = 'cookie';

const isRemote = () => policy.entrance === 'remote';

export const currentSession = (): Session | null => {
    if (isRemote()) return remote;
    const token = localStorage.getItem('token');
    // Сессия, сохранённая до появления срока на часах браузера, без него: вход заново
    if (!token || Number(localStorage.getItem(EXPIRES)) <= Date.now()) return null;
    return { token, role: localStorage.getItem('role') ?? 'viewer', username: localStorage.getItem('username') ?? '' };
};

// Метка сессии: в ЛВС — сам токен из общего для вкладок localStorage, на удалённом входе — номер в этой вкладке.
// Ответ на запрос прежней сессии новую не стирает
export const sessionMark = (): string => (isRemote() ? `remote:${remoteMark}` : `lan:${localStorage.getItem('token') ?? ''}`);

// Заголовок входа для ручек, проверяющих роль: только в ЛВС; удалённый вход несёт cookie машины
export const authHeaders = (): Record<string, string> => {
    if (isRemote()) return {};
    const token = localStorage.getItem('token');
    return token ? { Authorization: `Bearer ${token}` } : {};
};

// mark — метка сессии, к которой относится сброс: сменившуюся с тех пор сессию сброс не трогает. true — сессия сброшена
export const clearStoredSession = (mark?: string): boolean => {
    if (mark !== undefined && mark !== sessionMark()) return false;
    if (isRemote()) {
        remote = null;
        remoteMark += 1;
        return true;
    }
    localStorage.removeItem('token');
    localStorage.removeItem('role');
    localStorage.removeItem('username');
    localStorage.removeItem(EXPIRES);
    return true;
};

export const storeSession = (token: string, role: string, username: string) => {
    if (isRemote()) {
        remote = { token: REMOTE_TOKEN, role, username };
        remoteMark += 1;
        return;
    }
    localStorage.setItem('token', token);
    localStorage.setItem('role', role);
    localStorage.setItem('username', username);
    localStorage.setItem(EXPIRES, String(tokenDeadline(token)));
};

// Вход и выход по очереди между вкладками этого адреса: ответ выхода, начатого до входа в другой вкладке, браузер применил
// бы уже после входа и стёр бы новую cookie. Web Locks есть только на https (удалённый вход); в ЛВС — без очереди
const SESSION_LOCK = 'rjd-session';

export function withSessionLock<T>(fn: () => Promise<T>): Promise<T> {
    const locks = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { locks?: LockManager }).locks;
    return locks ? (locks.request(SESSION_LOCK, fn) as Promise<T>) : fn();
}

// Ответы входного прокси сервера парка (удалённый вход): X-Monitor-Portal — адрес портала, куда уйти: вход (401, сессия
// сервера кончилась) или список машин (409, машина не выбрана). X-Monitor-Machine — номер карточки машины, к которой ушёл
// запрос: без домена выбор машины общий для вкладок браузера, и вкладка, открытая для другой машины, перезагружается
export const PORTAL_HEADER = 'X-Monitor-Portal';
export const MACHINE_HEADER = 'X-Monitor-Machine';
let leaving = false;
let machineId = '';

interface Answer {
    status: number;
    headers: { get(name: string): string | null };
}

const leave = (go: () => void) => {
    if (leaving) return;
    leaving = true;
    go();
};

// true — ответ от прокси, а не от машины: приложение уходит на портал или перезагружается
export function portalAnswer(response: Answer): boolean {
    // Номер карточки ставит только прокси (в ЛВС его нет): первый ответ называет машину вкладки, другой номер — машина
    // сменилась или прокси отказал запросу этой вкладки (409); свой 409 машины несёт номер этой же машины
    const selected = response.headers.get(MACHINE_HEADER);
    if (selected) {
        if (!machineId) machineId = selected;
        else if (selected !== machineId) {
            leave(() => window.location.reload());
            return true;
        }
    }
    if (response.status !== 401 && response.status !== 409) return false;
    const target = response.headers.get(PORTAL_HEADER);
    if (!target) return false;
    let url: URL;
    try {
        url = new URL(target, window.location.href);
    } catch {
        return false;
    }
    if (url.protocol !== 'https:') return false;
    if (response.status === 401) url.searchParams.set('next', window.location.href);
    leave(() => window.location.assign(url.href));
    return true;
}

// Заголовок с номером машины, для которой открыта вкладка (удалённый вход, номер уже известен)
export const machineHeaders = (): Record<string, string> => (machineId ? { [MACHINE_HEADER]: machineId } : {});

// Запрос с чтением тела в одном сроке: тело, остановившееся после заголовков, тоже прерывается
async function timed<T>(path: string, read: (res: Response) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
        return await read(await fetch(path, { signal: controller.signal }));
    } finally {
        window.clearTimeout(timer);
    }
}

// null — вход не определён (бэкенд не ответил, ответил ошибкой или не по контракту): приложение не считает себя в ЛВС,
// а повторяет запрос; ответ прокси уводит на портал
export async function loadAuthPolicy(): Promise<AuthPolicy | null> {
    try {
        const body = await timed('/auth/policy', async res => (portalAnswer(res) || !res.ok ? null : await res.json()));
        const entrance = body?.entrance;
        const required = body?.login_required;
        if ((entrance !== 'lan' && entrance !== 'remote') || typeof required !== 'boolean' || (entrance === 'remote' && !required)) return null;
        policy = { entrance, login_required: required };
        if (entrance === 'remote') {
            // Токен удалённого входа прежних сборок: на общем адресе сервера он мог остаться от другой машины
            localStorage.removeItem('token');
            localStorage.removeItem('role');
            localStorage.removeItem('username');
            localStorage.removeItem(EXPIRES);
        }
        return policy;
    } catch {
        return null;
    }
}

// Удалённый вход: чья сессия в cookie машины — по ответу /auth/me. true — сессия есть, false — нужен вход, null — не определено
export async function restoreRemoteSession(): Promise<boolean | null> {
    try {
        const body = await timed('/auth/me', async res => {
            if (portalAnswer(res)) return undefined;
            if (res.status === 401) return null;
            return res.ok ? await res.json() : undefined;
        });
        if (body === null) {
            remote = null;
            remoteMark += 1;
            return false;
        }
        if (typeof body?.username !== 'string' || typeof body?.role !== 'string') return null;
        remote = { token: REMOTE_TOKEN, role: body.role, username: body.username };
        remoteMark += 1;
        return true;
    } catch {
        return null;
    }
}

// Событие потери сессии: 401 на удалённом входе или при сохранённом токене; detail — метка потерянной сессии
export const SESSION_LOST = 'rjd:session-lost';

// done — машина подтвердила выход (204: обработчик машины стёр cookie сессии); changed — выход прошёл, но сессия уже другая
// (вход в другой вкладке): её надо перечитать; failed — ответа машины нет, сессия не тронута, выход нужно повторить;
// portal — закончилась сессия сервера парка, сначала вход на портал
export type LogoutResult = 'done' | 'changed' | 'failed' | 'portal';

export function logout(): Promise<LogoutResult> {
    return withSessionLock(async () => {
        const mark = sessionMark();
        let res: Response;
        try {
            res = await fetch('/auth/logout', { method: 'POST' });
        } catch {
            return 'failed';
        }
        if (portalAnswer(res)) return 'portal';
        if (res.status !== 204) return 'failed';
        return clearStoredSession(mark) ? 'done' : 'changed';
    });
}

// Ответы всех запросов приложения: номер машины и отказы прокси; 401 и 403 машины, кроме самого входа. На удалённом входе
// запросы к своему адресу несут номер машины, для которой открыта вкладка
export function watchAuthResponses(onForbidden: () => void): void {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
        const started = sessionMark();
        const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
        const own = url.origin === window.location.origin;
        const machine = own ? machineHeaders() : {};
        if (Object.keys(machine).length) {
            const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
            Object.entries(machine).forEach(([key, value]) => headers.set(key, value));
            init = { ...init, headers };
        }
        const response = await original(input, init);
        if (!own || portalAnswer(response)) return response;
        if (response.status !== 401 && response.status !== 403) return response;
        if (url.pathname.startsWith('/auth/')) return response;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        // 401 запроса, начатого до нового входа или выхода (в том числе в другой вкладке), к текущей сессии не относится
        if (response.status === 401 && started === sessionMark() && (isRemote() || localStorage.getItem('token'))) {
            window.dispatchEvent(new CustomEvent(SESSION_LOST, { detail: started }));
        }
        if (response.status === 403 && method !== 'GET' && method !== 'HEAD') onForbidden();
        return response;
    };
}
