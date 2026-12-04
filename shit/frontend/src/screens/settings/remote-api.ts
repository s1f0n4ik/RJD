// Удалённый доступ машины: настройки в remote.json, SSH-туннель и состояние агента через /api/remote
import { authHeaders } from '../../utils/auth';

export type RaState = 'off' | 'connecting' | 'wait' | 'on' | 'noconn' | 'cert' | 'disabled' | 'rejected' | 'agent_down';
export type RaSource = 'server' | 'manual' | 'default';
export type IcePath = 'direct' | 'relay';

// Адрес сервера: порядок строк — приоритет
export interface ServerRow {
    address: string;
    source: RaSource;
    enabled: boolean;
}

// Строка ICE: учётные данные приходят только у ручных строк
export interface IceRow {
    source: RaSource;
    urls: string;
    username?: string;
    credential?: string;
    path: IcePath;
    enabled: boolean;
}

// Картинки журнала на сервер парка: разрешение — исходное или вписать в формат (1920×1080 и меньше)
export type FrameSize = 'original' | '1080' | '720' | '480' | '360';
export interface FramesSettings {
    enabled: boolean;
    size: FrameSize;
    boxes: boolean;
}
export const FRAMES_DEFAULT: FramesSettings = { enabled: true, size: 'original', boxes: false };

export interface RaSettings {
    enabled: boolean;
    servers: ServerRow[];
    install_allowed: boolean;
    relay_port: number;
    ice: IceRow[];
    ssh_enabled: boolean;
    frames: FramesSettings;
}

export interface SshSettings {
    enabled: boolean;
    // Ключ туннеля — префикс пути wstunnel; создаётся при первом включении
    key: string | null;
}

export interface RaView extends Omit<RaSettings, 'ssh_enabled'> {
    // broken — файл есть, но не читается: агент не подключается, пока его не убрать или не заменить
    ca: { fingerprint: string; subject: string; not_after: string; broken?: boolean } | null;
    ssh: SshSettings;
}

// Последняя попытка агента по строке списка; result — ok или код ошибки
export interface RaAttempt {
    at: number;
    result: string;
    since: number;
}

export interface SshState {
    // nokey — туннель включён, но ключа нет (например, после восстановления из резервной копии)
    state: 'off' | 'nokey' | 'starting' | 'on' | 'error' | 'down';
    since?: number;
    listen?: string;
    connections?: { peer: string; since: number }[];
}

export interface RaStatus {
    enabled: boolean;
    state: RaState;
    error: string | null;
    server: string;
    since?: number;
    connected_at?: number | null;
    last_ok_at?: number | null;
    next_attempt_at?: number | null;
    // Загружен свой УЦ сервера; иначе проверка по публичным УЦ
    ca?: boolean;
    attempts?: Record<string, RaAttempt>;
    // Часы агента на момент ответа
    now?: number;
    key: { fingerprint: string; created_at: number } | null;
    ssh: SshState;
    // Карточка на сервере при связи, задержка до сервера, сведения, отправленные серверу
    card?: RaCard | null;
    rtt_ms?: number | null;
    sent?: RaSent | null;
    // Релиз и профиль с сервера: что предложено и как идёт доставка (B6); у агента прежней версии поля нет
    delivery?: RaDelivery | null;
}

export interface RaDeliveryItem {
    state: 'waiting' | 'downloading' | 'transferring' | 'loading' | 'delivered' | 'conflict' | 'installing' | 'installed' | 'applying' | 'applied' | 'error';
    bytes: number | null;
    size: number;
    error: string;
    tag?: string;
    key?: string;
    revision?: number;
    version?: number | null;
}

export interface RaDelivery {
    release: RaDeliveryItem | null;
    profile: RaDeliveryItem | null;
    offers: { release: { tag: string; size: number } | null; profile: { key: string; name: string; revision: number } | null };
}

// «Доставлено» в разделе: что лежит на машине с сервера и что ещё в пути
const DELIVERY_STATE: Record<RaDeliveryItem['state'], string> = {
    waiting: 'ждёт', downloading: 'скачивается', transferring: 'передаётся в службу обновлений', loading: 'загружается',
    delivered: 'доставлен', installing: 'ставится', installed: 'установлен', applying: 'применяется', applied: 'применён', error: 'ошибка',
    // C4: ревизия расходится с правками на машине; текст агента уже называет сущности
    conflict: 'конфликт',
};

const megabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 2 ** 20))} МБ`;

export function deliveryLines(d: RaDelivery | null | undefined): string[] {
    if (!d) return [];
    const lines: string[] = [];
    const describe = (item: RaDeliveryItem) => {
        const share = (item.state === 'downloading' || item.state === 'transferring') && item.size ? ` ${Math.floor((100 * (item.bytes ?? 0)) / item.size)} %` : '';
        // Причина ожидания, ошибки или отказа последней команды (установка запрещена, проверки службы обновлений)
        const why = item.error ? `: ${item.error}` : '';
        if (item.state === 'conflict' && item.error) return item.error;
        return `${DELIVERY_STATE[item.state] ?? item.state}${share}${why}`;
    };
    if (d.release) lines.push(`релиз ${d.release.tag}, ${megabytes(d.release.size)} — ${describe(d.release)}`);
    if (d.profile) {
        const name = d.offers.profile && d.offers.profile.key === d.profile.key ? `«${d.offers.profile.name}»` : d.profile.key;
        lines.push(`профиль ${name} r${d.profile.revision}${d.profile.version ? ` (v${d.profile.version})` : ''} — ${describe(d.profile)}`);
    }
    return lines;
}

export interface RaCard {
    name: string;
    host: string;
    org?: string;
    url?: string | null;
}

export interface RaSent {
    machine?: { series?: string; serial?: string; imei?: string };
    position?: { lat: number; lon: number; valid: boolean } | null;
    position_note?: string;
    profile?: { name: string; version: number | null; changed: boolean } | null;
}

// Ошибка ответа мастера: текст оператору даёт экран по коду
export class RemoteError extends Error {
    readonly status: number;

    constructor(status: number) {
        super(`HTTP ${status}`);
        this.status = status;
    }
}

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetch(`/api/remote${path}`, {
        method,
        headers: { ...authHeaders(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new RemoteError(response.status);
    return response.json() as Promise<T>;
}

export const remoteApi = {
    settings: () => call<RaView>('/settings'),
    save: (body: RaSettings & { ca_pem?: string; ca_remove?: boolean }) => call<RaView>('/settings', 'PUT', body),
    status: () => call<RaStatus>('/status'),
    check: () => call<RaStatus>('/check', 'POST'),
    regenerateKey: () => call<RaStatus>('/key/regenerate', 'POST'),
    regenerateSshKey: () => call<SshSettings>('/ssh/key/regenerate', 'POST'),
};

export type RaTone = '' | 'ok' | 'err' | 'wait';

// Состояние связи: заголовок блока и плашка верхней панели
export const RA_STATE: Record<RaState, { tone: RaTone; title: string; pill: string }> = {
    off: { tone: '', title: 'Удалённый доступ выключен', pill: '' },
    connecting: { tone: 'wait', title: 'Подключение к серверу', pill: 'сервер: подключение' },
    wait: { tone: 'wait', title: 'Ждёт подтверждения на сервере', pill: 'сервер: ждёт подтверждения' },
    on: { tone: 'ok', title: 'На связи с сервером', pill: 'сервер' },
    noconn: { tone: 'err', title: 'Нет связи с сервером', pill: 'нет связи с сервером' },
    cert: { tone: 'err', title: 'Сертификат сервера не прошёл проверку', pill: 'сертификат сервера' },
    disabled: { tone: 'err', title: 'Доступ отключён на сервере', pill: 'отключена на сервере' },
    rejected: { tone: 'err', title: 'Сервер отклонил подключение', pill: 'сервер отклонил ключ' },
    agent_down: { tone: 'err', title: 'Агент удалённого доступа не отвечает', pill: 'агент удалённого доступа' },
};

// Причина состояния от агента — коротко для оператора
export const RA_REASON: Record<string, string> = {
    no_server: 'Нет включённых адресов сервера.',
    bad_server: 'Адреса сервера записаны неверно.',
    bad_ca: 'Корневой сертификат не читается.',
    unreachable: 'Сервер не отвечает.',
    timeout: 'Сервер не ответил за 10 с.',
    refused: 'Сервер не принял агента.',
    closed: 'Сервер закрыл соединение.',
    auth: 'Сервер не принял подпись ключа машины.',
    handshake: 'Сервер принял соединение, но не завершил рукопожатие протокола.',
    version: 'Версия протокола сервера не подходит агенту.',
};
