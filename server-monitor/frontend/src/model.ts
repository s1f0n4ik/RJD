// Данные портала: ответы API и вид машины для экранов (как в макете), форматирование

export interface Position { lat: number; lon: number; valid: boolean; age_ms: number | null }
export interface Profile { name: string; version: number | null; changed: boolean }
export interface Identity {
    machine: { series: string; serial: string; imei: string };
    position: Position | null;
    position_note: string;
    profile: Profile | null;
    host: string;
    tag: string;
    boards: number | null;
    cameras: number | null;
}
export interface Snapshot {
    position: Position | null;
    position_note?: string;
    boards: { id: string; name: string; role: string; online: boolean }[];
    // stream: null — неизвестно (плата не отвечает)
    cameras: { name: string; stream: boolean | null }[];
    services: { name: string; ok: boolean; text: string }[];
    disks: { board: string; volume: string; used_pct: number; writing: boolean }[];
    profile: Profile | null;
    version: string;
    update: { phase: string | null; target: string | null; last_error: { phase: string; board: string; text: string } | null };
    detections: { day: number | null; last: { at: number | null; class: string; camera: string; lat?: number; lon?: number }[] };
    install_allowed: boolean;
    // SSH-туннель машины: включён, выключен; null или нет поля — неизвестно (агент прежней версии)
    ssh?: boolean | null;
}

// Пропуск SSH через сервер, как его выдаёт портал
export interface SshPass { pass: string; expires_at: number; server: string; path: string; host_name: string; own_ca: boolean }
export const SSH_KEY_PLACEHOLDER = '<ключ туннеля машины>';
export const SSH_USER_PLACEHOLDER = '<пользователь>';

// Устойчивый короткий хеш (FNV-1a, 32 бита): различает адреса, которые после замены разделителей совпали бы
const fnv = (text: string) => {
    let hash = 0x811c9dc5;
    for (const ch of text) hash = Math.imul(hash ^ (ch.codePointAt(0) ?? 0), 0x01000193) >>> 0;
    return hash.toString(16).padStart(8, '0');
};

// Имя портала по его адресу (хост и порт): читаемая часть и хеш точного адреса
export const portalId = (server: string) => {
    const canonical = server.trim().toLowerCase();
    return `${canonical.replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '')}-${fnv(canonical)}`;
};

// Имя, под которым SSH запоминает ключ хоста: своё для каждой машины каждого портала (подключение идёт на localhost)
export const sshAlias = (server: string, machineId: number) => `rjd-m${machineId}-${portalId(server)}`;
// Файл корневого сертификата портала у администратора: свой для каждого портала
export const sshCaName = (server: string) => `rjd-monitor-${portalId(server)}.pem`;

// Команда SSH через сервер. wstunnel проверяет сертификат и имя портала (--tls-verify-certificate); при собственном УЦ
// сервера на Linux и macOS — по ca.pem из SSL_CERT_FILE, в Windows — по УЦ в доверенных корневых (как для браузера).
// Пропуск — значение заголовка без пробела: команда не зависит от кавычек оболочки
export function sshCommand(p: SshPass, machineId: number, windows: boolean): string {
    const env = p.own_ca && !windows ? `env SSL_CERT_FILE=$HOME/.${sshCaName(p.server)} ` : '';
    const proxy = `${env}wstunnel client --tls-verify-certificate -P ${p.path}/${SSH_KEY_PLACEHOLDER} -H X-Monitor-Pass:${p.pass}`
        + ` -L stdio://%h:%p wss://${p.server}`;
    return `ssh -o HostKeyAlias=${sshAlias(p.server, machineId)} -o ProxyCommand="${proxy}" ${SSH_USER_PLACEHOLDER}@localhost`;
}
export interface Problem { t: string; tone: 'err' | 'warn' }
export interface ApiMachine {
    id: number;
    name: string;
    identity: Identity;
    org: string;
    note: string;
    host_name: string;
    state: 'on' | 'off' | 'disabled';
    key_fp: string | null;
    // Кто и когда подтвердил действующий ключ (заведение карточки или привязка)
    key_by: string;
    key_at: number | null;
    created_by: string;
    created_at: number;
    connected_at: number | null;
    last_seen_at: number | null;
    ip: string;
    rtt_ms: number | null;
    snapshot: Snapshot | null;
    snapshot_at: number | null;
    problems: Problem[];
}
export interface ApiRequest {
    id: number;
    key_fp: string;
    identity: Identity;
    name: string;
    host: string;
    tag: string;
    ip: string;
    first_seen_at: number;
    last_seen_at: number;
    state: 'wait' | 'rejected';
    online: boolean;
    suggested_host: string;
    match: { id: number; name: string } | null;
}
export interface AuditItem { id: number; at: number; actor: string; server: boolean; action: string; machine_id: number | null; details: Record<string, unknown> }

// Машина в виде для экранов: поля и смыслы макета
export interface Machine {
    id: number;
    api: ApiMachine;
    name: string;
    series: string;
    serial: string;
    org: string;
    host: string;
    state: 'on' | 'off' | 'disabled';
    link: number;
    ping: number | null;
    ip: string;
    // age — давность точки (мс) или null, если неизвестна; stale — устарела (не GPS-фикс или старше часа), как считает сервер
    pos: { lat: number; lon: number; age: number | null; valid: boolean; stale: boolean } | null;
    profile: { name: string; version: number | null; changed: boolean };
    boards: { name: string; role: string; on: boolean }[];
    // on — потоки идут, lost — подтверждённо нет потока, остальные — неизвестно (плата не отвечает)
    cams: { on: number; all: number; lost: string[] } | null;
    // Наибольшее заполнение тома, без округления (порог сравнивается с точным значением)
    disk: number | null;
    ver: string;
    // Разрешена ли установка с сервера; null — снимка нет
    install: boolean | null;
    // day — за сутки (null — неизвестно); last — последние, если их удалось прочитать
    det: { day: number | null; last: { t: string; cls: string; cam: string; at: number }[] };
    problems: Problem[];
}

export const SEC = 1e3, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
// Положение старше часа — устаревшее (как POSITION_STALE_MS сервера)
export const POSITION_STALE_MS = HOUR;

export function dur(ms: number): string {
    if (ms < MIN) return `${Math.max(0, Math.round(ms / SEC))} с`;
    if (ms < HOUR) return `${Math.round(ms / MIN)} мин`;
    if (ms < DAY) { const h = Math.floor(ms / HOUR), m = Math.round((ms % HOUR) / MIN); return m ? `${h} ч ${m} мин` : `${h} ч`; }
    const d = Math.floor(ms / DAY), h = Math.round((ms % DAY) / HOUR);
    return h ? `${d} сут ${h} ч` : `${d} сут`;
}
export const crd = (v: number) => v.toFixed(5);
export const plural = (n: number, a: string, b: string, c: string) => { const m = n % 100, k = n % 10; return m > 10 && m < 20 ? c : k === 1 ? a : k >= 2 && k <= 4 ? b : c; };
const pad = (n: number) => String(n).padStart(2, '0');
// Время события: сегодня — ЧЧ:ММ, иначе ДД.ММ ЧЧ:ММ
export function when(ms: number | null | undefined, now = Date.now()): string {
    if (!ms) return '—';
    const d = new Date(ms), today = new Date(now);
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return d.toDateString() === today.toDateString() ? hm : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${hm}`;
}
// Время из журнала машины — её настенное время, записанное как UTC (detection-service, overlay.wall): без перевода в пояс браузера.
// Календарь машины браузеру неизвестен, поэтому дата выводится всегда
export function wallWhen(ms: number | null | undefined): string {
    if (!ms) return '—';
    const d = new Date(ms);
    return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
export const date = (ms: number) => { const d = new Date(ms); return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`; };
export const shortVer = (v: string) => v && v.length > 10 ? `${v.slice(8, 10)}.${v.slice(5, 7)} ${v.slice(-7)}` : v || '—';
export const profileText = (p: { name: string; version: number | null }) => p.name ? `${p.name}${p.version ? ` v${p.version}` : ''}` : '—';

export function toMachine(api: ApiMachine, now = Date.now()): Machine {
    const s = api.snapshot;
    const identity = api.identity || ({} as Identity);
    // Давность точки из снимка растёт от времени снимка; у точки из сведений заявки время получения неизвестно
    const fromSnapshot = !!s?.position;
    const position = s?.position ?? identity.position ?? null;
    const profile = s?.profile ?? identity.profile ?? null;
    const lost = (s?.cameras ?? []).filter(c => c.stream === false).map(c => c.name);
    const live = (s?.cameras ?? []).filter(c => c.stream === true).length;
    const disks = (s?.disks ?? []).map(d => d.used_pct).filter(v => typeof v === 'number');
    // Из снимка давность растёт от времени снимка; из сведений заявки известна лишь нижняя граница — переданный возраст
    const age = position && position.age_ms != null
        ? position.age_ms + (fromSnapshot && api.snapshot_at ? Math.max(0, now - api.snapshot_at) : 0)
        : null;
    const since = api.state === 'on' ? api.connected_at : api.last_seen_at;
    return {
        id: api.id,
        api,
        name: api.name,
        series: identity.machine?.series ?? '',
        serial: identity.machine?.serial ?? '',
        org: api.org,
        host: api.host_name,
        state: api.state,
        link: since ? Math.max(0, now - since) : 0,
        ping: api.rtt_ms,
        ip: api.ip,
        pos: position ? { lat: position.lat, lon: position.lon, valid: position.valid, age, stale: !position.valid || (age != null && age > POSITION_STALE_MS) } : null,
        profile: profile ? { name: profile.name, version: profile.version, changed: profile.changed } : { name: '', version: null, changed: false },
        boards: (s?.boards ?? []).map(b => ({ name: b.name, role: b.role, on: b.online })),
        cams: s ? { on: live, all: s.cameras.length, lost } : null,
        disk: disks.length ? Math.max(...disks) : null,
        ver: s?.version || identity.tag || '',
        install: s ? s.install_allowed : null,
        det: {
            day: s?.detections?.day ?? null,
            last: (s?.detections?.last ?? []).map(d => ({ t: wallWhen(d.at), cls: d.class, cam: d.camera, at: d.at ?? 0 })),
        },
        problems: api.problems,
    };
}

// Тон машины для цвета и порядка: критичные, прочие, на связи без неполадок, нет связи, отключённые
export const hasErr = (m: Machine) => m.problems.some(p => p.tone === 'err');
export const tone = (m: Machine) => m.state === 'disabled' || m.state === 'off' ? 'off' : hasErr(m) ? 'err' : m.problems.length ? 'warn' : 'ok';
export const dotTone = (m: Machine) => m.state === 'on' ? 'ok' : '';
const rank = (m: Machine) => ({ err: 0, warn: 1, ok: 2, off: m.state === 'off' ? 3 : 4 })[tone(m)];
export const sorted = (list: Machine[]) => [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'ru'));
