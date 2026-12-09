import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../app/Icons';
import { Modal, Seg, Switch } from '../../app/Modal';
import { Select } from '../../app/Select';
import { useToast } from '../../app/Toast';
import { EASE_OUT, reducedMotion } from '../../app/motion';
import { reloadIceConfig } from '../../components/webrtc/WebRTCManager';
import { sameJson } from '../../utils/same-json';
import {
    FRAMES_DEFAULT, RA_REASON, RA_STATE, RemoteError, deliveryLines, remoteApi,
    type FrameSize, type FramesSettings, type IcePath, type RaAttempt, type RaSent, type RaSettings, type RaSource, type RaStatus, type RaTone, type RaView, type ServerRow, type SshState,
} from './remote-api';
import './remote.css';

const STATUS_MS = 5000;
const MOVE_MS = 160;
// Пределы мастера (routers/remote.py): больше строк он не примет
const MAX_SERVERS = 20;
const MAX_ICE = 40;
const SCHEMES = ['stun:', 'turn:', 'turns:'];
const SOURCE: Record<RaSource, { label: string; tone: string }> = {
    server: { label: 'от сервера', tone: ' is-ok' },
    manual: { label: 'вручную', tone: ' is-acc' },
    default: { label: 'по умолчанию', tone: '' },
};
const PATHS = [{ value: 'direct', label: 'напрямую' }, { value: 'relay', label: 'ретранслятор мастера' }];
const PATH_TEXT: Record<IcePath, string> = { direct: 'напрямую', relay: 'ретранслятор мастера' };
// SSH через wstunnel: туннель только к SSH мастера (ADR 0008)
const SSH_PORT = 1668;
const SSH_USER = 'orangepi';
const KEY_MASK = '•'.repeat(32);
// Разрешение картинок журнала: кадр вписывается в формат, меньший не увеличивается
const FRAME_SIZES: { value: FrameSize; label: string; tip: string }[] = [
    { value: 'original', label: 'Исходное', tip: 'Кадр как есть, без пережатия' },
    { value: '1080', label: '1080p', tip: 'Вписать в 1920×1080' },
    { value: '720', label: '720p', tip: 'Вписать в 1280×720' },
    { value: '480', label: '480p', tip: 'Вписать в 854×480' },
    { value: '360', label: '360p', tip: 'Вписать в 640×360' },
];

let lastId = 0;
const nextId = () => ++lastId;

interface SrvRow extends ServerRow {
    id: number;
}

interface IceFormRow {
    id: number;
    source: RaSource;
    urls: string;
    username: string;
    credential: string;
    path: IcePath;
    enabled: boolean;
}

interface Form {
    enabled: boolean;
    servers: SrvRow[];
    install_allowed: boolean;
    relay_port: string;
    ice: IceFormRow[];
    ssh_enabled: boolean;
    frames: FramesSettings;
}

interface CaFile {
    name: string;
    pem: string;
}

const toForm = (view: RaView): Form => ({
    enabled: view.enabled,
    servers: view.servers.map(row => ({ ...row, id: nextId() })),
    install_allowed: view.install_allowed,
    relay_port: String(view.relay_port),
    ice: view.ice.map(row => ({
        id: nextId(), source: row.source, urls: row.urls, username: row.username ?? '', credential: row.credential ?? '',
        path: row.path, enabled: row.enabled,
    })),
    ssh_enabled: view.ssh.enabled,
    frames: { ...FRAMES_DEFAULT, ...view.frames },
});

// Пауза после ввода в поле, затем правка уходит на мастер
const AUTOSAVE_MS = 800;

type SaveState = { state: 'idle' } | { state: 'saving' } | { state: 'saved'; at: number } | { state: 'error'; why: string };

// Значения мастера с id строк формы по месту: строки не пересоздаются, поле ввода не теряет фокус
const keepIds = (current: Form, fresh: Form): Form => ({
    ...fresh,
    servers: fresh.servers.map((row, i) => ({ ...row, id: current.servers[i]?.id ?? row.id })),
    ice: fresh.ice.map((row, i) => ({ ...row, id: current.ice[i]?.id ?? row.id })),
});

const toSettings = (form: Form): RaSettings => ({
    enabled: form.enabled,
    servers: form.servers.map(row => ({ address: row.address.trim(), source: row.source, enabled: row.enabled })),
    install_allowed: form.install_allowed,
    relay_port: Number(form.relay_port),
    // У STUN логина и пароля нет: оставшиеся от прежнего TURN не уходят на мастер
    ice: form.ice.map(row => (row.source === 'manual'
        ? {
            source: row.source, urls: row.urls.trim(),
            ...(row.username && !isStun(row.urls) ? { username: row.username } : {}),
            ...(row.credential && !isStun(row.urls) ? { credential: row.credential } : {}),
            path: row.path, enabled: row.enabled,
        }
        : { source: row.source, urls: row.urls, path: row.path, enabled: row.enabled })),
    ssh_enabled: form.ssh_enabled,
    frames: form.frames,
});

function validIpv6(host: string): boolean {
    if (!/^[0-9a-fA-F:.]+$/.test(host)) return false;
    try {
        return new URL(`http://[${host}]/`).hostname.length > 0;
    } catch {
        return false;
    }
}

const validPort = (port: string | undefined) => !port || (Number(port) >= 1 && Number(port) <= 65535);

// host[:port]; IPv6 — в квадратных скобках
function validServer(value: string): boolean {
    const match = /^(?:\[([^\]]+)\]|([^\s:/@?#\\[\]]+))(?::(\d{1,5}))?$/.exec(value.trim());
    return !!match && (match[1] === undefined || validIpv6(match[1])) && validPort(match[3]);
}

// monitor.example и monitor.example:443 — один адрес для агента
function endpoint(value: string): string {
    const match = /^(?:\[([^\]]+)\]|([^\s:/@?#\\[\]]+))(?::(\d{1,5}))?$/.exec(value.trim());
    return match ? `${(match[1] ?? match[2]).toLowerCase()}:${Number(match[3] ?? 443)}` : value.trim().toLowerCase();
}

// stun:хост[:порт], turn:хост[:порт][?transport=udp|tcp] — как разбирают мастер и media-center
function validIceUrl(url: string): boolean {
    const match = /^(stun|turns?):(?:\/\/)?([^?]+)(?:\?transport=(udp|tcp))?$/.exec(url);
    if (!match || (match[1] === 'stun' && match[3])) return false;
    const endpoint = /^(?:\[([^\]]+)\]|([A-Za-z0-9.-]+))(?::(\d{1,5}))?$/.exec(match[2]);
    return !!endpoint && (endpoint[1] === undefined || validIpv6(endpoint[1])) && validPort(endpoint[3]);
}

const isStun = (url: string) => url.trim().startsWith('stun:');
const iceType = (url: string) => (isStun(url) ? 'STUN' : url.trim().startsWith('turns:') ? 'TURNS' : 'TURN');

// Поле → причина отказа; пусто — можно сохранять
function validate(form: Form): Record<string, string> {
    const errors: Record<string, string> = {};
    form.servers.forEach(row => {
        if (row.source !== 'manual') return;
        const address = row.address.trim();
        if (!address) errors[`srv-${row.id}`] = 'Укажите адрес сервера';
        else if (!validServer(address)) errors[`srv-${row.id}`] = 'Адрес сервера записан неверно';
        else if (form.servers.some(other => other.id !== row.id && endpoint(other.address) === endpoint(address))) {
            errors[`srv-${row.id}`] = 'Такой адрес уже есть в списке';
        }
    });
    if (form.enabled && !form.servers.some(row => row.enabled)) errors.servers = 'Включите хотя бы один адрес сервера';
    const port = Number(form.relay_port);
    if (!/^\d+$/.test(form.relay_port) || port < 1 || port > 65535) errors.port = 'Порт ретранслятора — от 1 до 65535';
    form.ice.forEach(row => {
        if (row.source !== 'manual') return;
        const url = row.urls.trim();
        if (!SCHEMES.some(scheme => url.startsWith(scheme) && url.length > scheme.length)) {
            errors[`url-${row.id}`] = 'Адрес ICE-сервера начинается с stun:, turn: или turns:';
        }
        else if (!validIceUrl(url)) {
            errors[`url-${row.id}`] = 'Адрес записан неверно: хост[:порт 1–65535], у TURN можно ?transport=udp или tcp';
        }
        else if (!isStun(url) && (!row.username || !row.credential)) {
            errors[`cred-${row.id}`] = 'Для TURN нужны логин и пароль';
        }
    });
    if (!form.ice.some(row => row.enabled)) errors.ice = 'Включите хотя бы один ICE-сервер';
    return errors;
}

// SHA256 5C:1E:07:B2:…:9A:20
function caShort(fingerprint: string): string {
    const parts = fingerprint.split(':');
    return `SHA256 ${parts.slice(0, 4).join(':')}:…:${parts.slice(-2).join(':')}`;
}

// SHA256:7f3a91c2…0b4ec21d
function keyShort(fingerprint: string): string {
    const hex = fingerprint.replace(/^SHA256:/, '');
    return `SHA256:${hex.slice(0, 8)}…${hex.slice(-8)}`;
}

function ago(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds} с назад`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} мин назад`;
    if (seconds < 86400) return `${Math.round(seconds / 3600)} ч назад`;
    return `${Math.round(seconds / 86400)} дн назад`;
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

function stateText(status: RaStatus, enabledServers: number): string {
    const since = status.since ? ` с ${hhmm(status.since)}` : '';
    if (status.state === 'off') return 'Агент не подключается к серверу.';
    if (status.state === 'agent_down') return 'Служба remote-agent на мастере не запущена.';
    if (status.state === 'connecting') {
        return status.connected_at ? `Соединение с ${status.server} установлено, ждём ответа сервера.` : `Идёт попытка связи с ${status.server}.`;
    }
    if (status.state === 'cert') {
        return status.ca
            ? 'Сервер предъявил сертификат, не подписанный загруженным корневым. Связь не устанавливается.'
            : 'Сертификат сервера не подписан доверенным УЦ или выдан на другое имя. Связь не устанавливается.';
    }
    if (status.state === 'wait') {
        return `Подключено к ${status.server}. Сервер получил вид и номер машины, положение и профиль. Когда администратор сервера заведёт карточку, связь установится сама.`;
    }
    if (status.state === 'on') {
        const rtt = status.rtt_ms != null ? `, задержка ${status.rtt_ms} мс` : '';
        return `${status.connected_at ? `С ${hhmm(status.connected_at)}` : 'На связи'}${rtt}.${typeof status.card?.name === 'string' && status.card.name ? ` Карточка на сервере: «${status.card.name}».` : ''}`;
    }
    if (status.state === 'disabled') return 'Администратор сервера отключил карточку этой машины. Повтор раз в 10 минут.';
    if (status.state === 'rejected') return 'Этот ключ уже подключён к серверу из другого места.';
    if (status.error === 'closed') return 'Сервер закрыл соединение. Снова с первого адреса.';
    if (['unreachable', 'timeout', 'refused'].includes(status.error ?? '')) {
        return enabledServers > 1 ? `Ни один из ${enabledServers} включённых адресов не отвечает${since}.` : `Сервер не отвечает${since}.`;
    }
    return RA_REASON[status.error ?? ''] ?? '';
}

const ATTEMPT: Record<string, (attempt: RaAttempt) => string> = {
    unreachable: attempt => `не отвечает с ${hhmm(attempt.since)}`,
    timeout: attempt => `не отвечает с ${hhmm(attempt.since)}`,
    cert: attempt => `сертификат не прошёл проверку, ${hhmm(attempt.at)}`,
    refused: attempt => `не принял агента, ${hhmm(attempt.at)}`,
    closed: attempt => `оборвал связь в ${hhmm(attempt.at)}`,
    handshake: attempt => `не завершил рукопожатие, ${hhmm(attempt.at)}`,
    version: attempt => `другая версия протокола, ${hhmm(attempt.at)}`,
    bad_server: attempt => `адрес записан неверно, ${hhmm(attempt.at)}`,
};

// Последняя попытка агента по строке: текст и цвет
function attemptCell(row: SrvRow, saved: boolean, status: RaStatus | null): [string, string] {
    if (!row.enabled) return ['выключен', ''];
    if (!saved) return ['новый', ''];
    const attempt = status?.attempts?.[row.address.trim()];
    if (!status || status.state === 'off' || status.state === 'agent_down' || !attempt) return ['не опрашивался', ''];
    if (attempt.result === 'ok') {
        if (status.connected_at && attempt.at === status.connected_at) {
            return status.state === 'wait' ? ['подключено, ждёт подтверждения', 'is-wait'] : ['подключено', 'is-ok'];
        }
        return [`отвечал в ${hhmm(attempt.at)}`, ''];
    }
    return [ATTEMPT[attempt.result]?.(attempt) ?? 'не подключился', 'is-err'];
}

// Что машина отправила серверу для заявки: вид и номер, положение, профиль
function SentKvs({ sent }: { sent: RaSent }) {
    const machine = [sent.machine?.series, sent.machine?.serial ? `№${sent.machine.serial}` : ''].filter(Boolean).join(' ');
    const place = sent.position ? `${sent.position.lat.toFixed(5)}, ${sent.position.lon.toFixed(5)}` : sent.position_note || 'нет';
    const profile = sent.profile ? `${sent.profile.name}${sent.profile.version ? ` v${sent.profile.version}` : ''}` : 'нет';
    return (
        <>
            <div className="kv"><span className="k">Машина</span><span className="v">{machine || 'карточка машины не заполнена'}</span></div>
            <div className="kv"><span className="k">Положение</span><span className="v">{place}</span></div>
            <div className="kv"><span className="k">Профиль</span><span className="v">{profile}</span></div>
        </>
    );
}

function CardKvs({ status }: { status: RaStatus }) {
    return (
        <>
            <div className="kv"><span className="k">Задержка</span><span className="v">{status.rtt_ms != null ? `${status.rtt_ms} мс` : '—'}</span></div>
            <div className="kv"><span className="k">Карточка</span><span className="v">{typeof status.card?.name === 'string' && status.card.name ? `«${status.card.name}»` : '—'}</span></div>
            {/* Статус приходит от агента по сети: адрес показывается, только если это строка */}
            {typeof status.card?.url === 'string' && status.card.url
                ? <div className="kv"><span className="k">Адрес машины</span><span className="v">{status.card.url.replace(/^https:\/\//, '').replace(/\/$/, '')}</span></div> : null}
        </>
    );
}

function sshView(ssh: SshState | undefined): { tone: RaTone; title: string; text: string } {
    if (!ssh) return { tone: '', title: 'Состояние неизвестно', text: '' };
    if (ssh.state === 'down') return { tone: 'err', title: 'Служба ssh-tunnel не отвечает', text: '' };
    if (ssh.state === 'starting') return { tone: 'wait', title: 'SSH-туннель запускается', text: '' };
    if (ssh.state === 'error') return { tone: 'err', title: 'SSH-туннель не запустился', text: 'Новая попытка через 5 с.' };
    if (ssh.state === 'nokey') return { tone: 'err', title: 'Нет ключа туннеля', text: 'Создайте новый ключ туннеля.' };
    if (ssh.state !== 'on') return { tone: '', title: 'SSH-туннель выключен', text: '' };
    const connections = [...(ssh.connections ?? [])].sort((a, b) => a.since - b.since);
    const first = connections[0];
    const now = !first ? 'Подключений сейчас нет.'
        : connections.length === 1 ? `Подключений сейчас: 1, с ${first.peer} с ${hhmm(first.since)}.`
            : `Подключений сейчас: ${connections.length}, первое с ${first.peer} с ${hhmm(first.since)}.`;
    return { tone: 'ok', title: `SSH-туннель слушает ${ssh.listen ?? `0.0.0.0:${SSH_PORT}`}`, text: `${now} Работает и без связи с сервером.` };
}

// По http в ЛВС буфер обмена браузера недоступен: тогда копирует скрытое поле
async function copyText(text: string): Promise<boolean> {
    if (navigator.clipboard && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // ниже — запасной путь
        }
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const done = document.execCommand('copy');
    area.remove();
    return done;
}

function StateBlock({ tone, title, text }: { tone: RaTone; title: string; text: string }) {
    return (
        <div className={`ra-state${tone ? ` is-${tone}` : ''}`}>
            <i className={`dot${tone === 'wait' ? ' acc' : tone ? ` ${tone}` : ''}`} />
            <span className="t"><b>{title}</b>{text && <span>{text}</span>}</span>
        </div>
    );
}

// Ход сохранения на лету — как у «Словарей и соответствий»; invalid — причина, по которой правка не уходит
function SavePill({ save, pending, invalid, onRetry }: { save: SaveState; pending: boolean; invalid: string; onRetry: () => void }) {
    if (invalid) {
        return <span className="pill err ra-save" role="status" data-tip={invalid}><span className="dot" />Не сохранено — исправьте поле</span>;
    }
    if (save.state === 'error') {
        return (
            <span className="ra-save">
                <span className="ra-save-why">{save.why}</span>
                <span className="pill err" role="status"><span className="dot" />Не сохранено</span>
                <button type="button" className="btn btn--sm" onClick={onRetry}><Icon name="refresh" size={13} />Повторить</button>
            </span>
        );
    }
    if (save.state === 'saving' || pending) {
        return <span className="pill ra-save" role="status"><span className="spin" />Сохранение…</span>;
    }
    if (save.state === 'saved') {
        const at = new Date(save.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        return <span className="pill ok ra-save" role="status"><span className="dot" />Сохранено в {at}</span>;
    }
    return <span className="pill ra-save" role="status"><span className="dot" />Изменения сохраняются сразу</span>;
}

export default function RemoteSection() {
    const toast = useToast();
    const [view, setView] = useState<RaView | null>(null);
    const [form, setForm] = useState<Form | null>(null);
    const [base, setBase] = useState<Form | null>(null);
    const [caFile, setCaFile] = useState<CaFile | null>(null);
    const [caRemove, setCaRemove] = useState(false);
    const [status, setStatus] = useState<RaStatus | null>(null);
    // Часы агента на момент ответа: сроки считаются от них, а не от часов браузера
    const [statusAt, setStatusAt] = useState(0);
    const [loadFailed, setLoadFailed] = useState(false);
    const [save, setSave] = useState<SaveState>({ state: 'idle' });
    const [checking, setChecking] = useState(false);
    const [askKey, setAskKey] = useState(false);
    const [askSshKey, setAskSshKey] = useState(false);
    const [keyShown, setKeyShown] = useState(false);
    // Строка адреса перетаскивается, только пока нажата её ручка
    const [armed, setArmed] = useState<number | null>(null);
    const [drag, setDrag] = useState<number | null>(null);
    const [focusNew, setFocusNew] = useState<number | null>(null);
    const fileRef = useRef<HTMLInputElement>(null);
    const serversRef = useRef<HTMLTableSectionElement>(null);
    const tops = useRef(new Map<number, number>());
    const refocus = useRef<number | null>(null);

    const accept = useCallback((next: RaView) => {
        const fresh = toForm(next);
        setView(next);
        setForm(fresh);
        setBase(fresh);
    }, []);

    const load = useCallback(() => {
        setLoadFailed(false);
        remoteApi.settings().then(accept).catch(() => setLoadFailed(true));
    }, [accept]);

    const showStatus = useCallback((next: RaStatus) => {
        setStatus(previous => (sameJson(previous, next) ? previous : next));
        setStatusAt(next.now ?? Date.now());
    }, []);

    const refreshStatus = useCallback(() => {
        remoteApi.status().then(showStatus).catch(() => undefined);
    }, [showStatus]);

    useEffect(() => { load(); }, [load]);

    // ── Сохранение на лету: правка уходит на мастер сама, поля ввода — после паузы в наборе ──
    // Пауза перед сохранением следующей правки: у полей ввода — AUTOSAVE_MS, у переключателей и списков — сразу
    const delay = useRef(0);
    // Сохранения идут по одному; неудачное тело повторно само не уходит — только после правки или «Повторить»
    const inFlight = useRef(false);
    const failed = useRef<string | null>(null);
    const [settled, setSettled] = useState(0);
    // Отложенное сохранение: при уходе со страницы уходит сразу
    const pending = useRef<(() => void) | null>(null);

    const persist = useCallback(async (sent: Form, ca: CaFile | null, remove: boolean) => {
        const body = toSettings(sent);
        const key = JSON.stringify([body, ca?.pem ?? '', remove]);
        inFlight.current = true;
        setSave({ state: 'saving' });
        try {
            const next = await remoteApi.save({ ...body, ...(ca ? { ca_pem: ca.pem } : {}), ...(remove ? { ca_remove: true } : {}) });
            const fresh = toForm(next);
            failed.current = null;
            setView(next);
            setBase(fresh);
            // Форму не трогали, пока шло сохранение: она принимает значения мастера, строки остаются теми же (фокус не теряется)
            setForm(current => (current && sameJson(toSettings(current), body) ? keepIds(current, fresh) : current));
            if (ca) setCaFile(current => (current === ca ? null : current));
            if (remove) setCaRemove(false);
            reloadIceConfig();
            refreshStatus();
            setSave({ state: 'saved', at: Date.now() });
        }
        catch (error) {
            failed.current = key;
            const why = error instanceof RemoteError && (error.status === 400 || error.status === 422)
                ? 'Мастер не принял значения: проверьте адреса, сертификат и список ICE'
                : 'Мастер не ответил';
            setSave({ state: 'error', why });
            // Плашка в заголовке может быть за прокруткой: о сбое — и всплывающим сообщением, раз на попытку
            toast('Настройки не сохранены', why, 'err');
        }
        finally {
            inFlight.current = false;
            setSettled(n => n + 1);
        }
    }, [refreshStatus, toast]);

    useEffect(() => {
        pending.current = null;
        if (!form || !base || inFlight.current) return;
        const changed = !!caFile || caRemove || !sameJson(toSettings(form), toSettings(base));
        if (!changed || Object.keys(validate(form)).length) return;
        if (failed.current === JSON.stringify([toSettings(form), caFile?.pem ?? '', caRemove])) return;
        // Запускается один раз: по таймеру, при уходе из поля или со страницы — что раньше
        const run = () => {
            if (pending.current !== run) return;
            pending.current = null;
            void persist(form, caFile, caRemove);
        };
        pending.current = run;
        const timer = window.setTimeout(run, delay.current);
        return () => window.clearTimeout(timer);
    }, [form, base, caFile, caRemove, settled, persist]);

    useEffect(() => () => pending.current?.(), []);

    const retry = () => {
        failed.current = null;
        delay.current = 0;
        setSettled(n => n + 1);
    };

    // Ушли из поля — правка уходит сразу, без паузы
    const flush = () => pending.current?.();

    useEffect(() => {
        refreshStatus();
        const timer = window.setInterval(refreshStatus, STATUS_MS);
        return () => window.clearInterval(timer);
    }, [refreshStatus]);

    // Строки адресов плавно переезжают на новые места; ручка после перестановки остаётся в фокусе
    const order = form?.servers.map(row => row.id).join(',') ?? '';
    useLayoutEffect(() => {
        const body = serversRef.current;
        if (!body) return;
        const next = new Map<number, number>();
        for (const tr of Array.from(body.rows)) {
            const id = Number(tr.dataset.id);
            const was = tops.current.get(id);
            next.set(id, tr.offsetTop);
            if (was !== undefined && was !== tr.offsetTop && id !== drag && !reducedMotion()) {
                tr.animate([{ transform: `translateY(${was - tr.offsetTop}px)` }, { transform: 'none' }], { duration: MOVE_MS, easing: EASE_OUT });
            }
        }
        tops.current = next;
        if (refocus.current !== null) {
            body.querySelector<HTMLElement>(`[data-grip="${refocus.current}"]`)?.focus();
            refocus.current = null;
        }
        // Только при перестановке строк: остальные правки формы позиций не меняют
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [order]);

    if (loadFailed) {
        return (
            <section className="screen mod-screen ra-screen">
                <div className="notice" role="alert">
                    <Icon name="warn" className="ico" />
                    <h2>Настройки удалённого доступа не загрузились</h2>
                    <p>Мастер не ответил. Проверьте, что он в сети, и повторите.</p>
                    <button type="button" className="btn" onClick={load}><Icon name="refresh" size={14} />Повторить</button>
                </div>
            </section>
        );
    }
    if (!view || !form || !base) return <section className="screen mod-screen ra-screen" />;

    const errors = validate(form);
    const firstError = Object.values(errors)[0] ?? '';
    const dirty = !!caFile || caRemove || !sameJson(toSettings(form), toSettings(base));
    // wait — пауза перед сохранением: у полей ввода, пока печатают; остальное уходит сразу
    const patch = (change: Partial<Form>, wait = 0) => {
        delay.current = wait;
        setForm({ ...form, ...change });
    };
    const patchServer = (id: number, change: Partial<SrvRow>, wait = 0) =>
        patch({ servers: form.servers.map(row => (row.id === id ? { ...row, ...change } : row)) }, wait);
    const patchIce = (id: number, change: Partial<IceFormRow>, wait = 0) =>
        patch({ ice: form.ice.map(row => (row.id === id ? { ...row, ...change } : row)) }, wait);
    // Ошибки по группам: под таблицей адресов и под таблицей ICE
    const serverError = errors.servers ?? form.servers.map(row => errors[`srv-${row.id}`]).find(Boolean);
    const iceError = errors.ice ?? form.ice.map(row => errors[`url-${row.id}`] ?? errors[`cred-${row.id}`]).find(Boolean);

    const moveServer = (id: number, to: number) => {
        const from = form.servers.findIndex(row => row.id === id);
        if (from < 0 || to === from || to < 0 || to >= form.servers.length) return;
        const next = [...form.servers];
        const [row] = next.splice(from, 1);
        next.splice(to, 0, row);
        patch({ servers: next });
    };

    const gripKey = (event: KeyboardEvent, id: number, index: number) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        refocus.current = id;
        moveServer(id, index + (event.key === 'ArrowUp' ? -1 : 1));
    };

    const addServer = () => {
        const id = nextId();
        setFocusNew(id);
        patch({ servers: [...form.servers, { id, address: '', source: 'manual', enabled: true }] });
    };

    // Ручные строки ICE стоят после строк сервера и перед строками по умолчанию
    const addIce = () => {
        const id = nextId();
        const at = form.ice.filter(row => row.source !== 'default').length;
        const row: IceFormRow = { id, source: 'manual', urls: '', username: '', credential: '', path: 'direct', enabled: true };
        setFocusNew(id);
        patch({ ice: [...form.ice.slice(0, at), row, ...form.ice.slice(at)] });
    };

    const check = async () => {
        setChecking(true);
        try {
            showStatus(await remoteApi.check());
            window.setTimeout(refreshStatus, 1500);
        }
        catch {
            toast('Связь не проверена', 'Мастер не ответил', 'err');
        }
        finally {
            setChecking(false);
        }
    };

    const regenerate = async () => {
        setAskKey(false);
        try {
            showStatus(await remoteApi.regenerateKey());
            toast('Создан новый ключ машины', '', 'ok');
        }
        catch {
            toast('Ключ не создан', 'Агент удалённого доступа не отвечает', 'err');
        }
    };

    // Ключ туннеля не входит в форму: правки раздела остаются как есть
    const regenerateSsh = async () => {
        setAskSshKey(false);
        try {
            const ssh = await remoteApi.regenerateSshKey();
            setView({ ...view, ssh });
            toast('Создан новый ключ туннеля', '', 'ok');
        }
        catch {
            toast('Ключ туннеля не создан', 'Мастер не ответил', 'err');
        }
    };

    const copy = async (text: string, what: string) => {
        if (await copyText(text)) toast(`${what} скопирован${what === 'Ключ' ? '' : 'а'}`, '', 'ok');
        else toast('Не скопировано', 'Выделите текст и скопируйте вручную', 'err');
    };

    const pickCa = async (file: File | undefined) => {
        if (fileRef.current) fileRef.current.value = '';
        if (!file) return;
        const pem = await file.text();
        if (!pem.includes('-----BEGIN CERTIFICATE-----')) {
            toast('Файл не принят', 'Нужен сертификат в формате PEM', 'err');
            return;
        }
        setCaFile({ name: file.name, pem });
        setCaRemove(false);
    };

    const state = status ? RA_STATE[status.state] : null;
    const enabledServers = view.servers.filter(row => row.enabled).length;
    const savedServer = (row: SrvRow) => view.servers.some(saved => saved.source === row.source && saved.address === row.address.trim());
    const ssh = sshView(status?.ssh);
    const sshKey = view.ssh.key;
    const host = window.location.hostname;
    // HostKeyAlias: ключ хоста записывается под адресом мастера, а не под общим для всех машин localhost
    const sshCommand = (key: string) =>
        `ssh -o HostKeyAlias=${host} -o ProxyCommand="wstunnel client -P ${key} -L stdio://%h:%p wss://${host}:${SSH_PORT}" ${SSH_USER}@localhost`;
    const caLoaded = !!view.ca && !caRemove;

    return (
        <section className="screen mod-screen ra-screen">
            <div className="ra-body">
                <div className="ra-split">
                    <div className="ra-side">
                        <div className="ra-groups">
                            <div className="ra-gh">Состояние</div>
                            <div className="ra-g">
                                {status && state
                                    ? <StateBlock tone={state.tone} title={state.title} text={stateText(status, enabledServers)} />
                                    : <StateBlock tone="" title="Состояние неизвестно" text="" />}
                            </div>
                            <div className="ra-g">
                                <div>
                                    {status?.state === 'off' ? (
                                        <div className="kv">
                                            <span className="k">Адресов в списке</span>
                                            <span className="v">{view.servers.length}, включено {enabledServers}</span>
                                        </div>
                                    ) : (
                                        <div className="kv"><span className="k">Сервер</span><span className="v">{status?.server || '—'}</span></div>
                                    )}
                                    {status?.connected_at ? (
                                        <div className="kv">
                                            <span className="k">Соединено</span>
                                            <span className="v">{ago(statusAt - status.connected_at).replace(' назад', '')}</span>
                                        </div>
                                    ) : (
                                        <div className="kv">
                                            <span className="k">Последняя связь</span>
                                            <span className="v">{status?.last_ok_at ? ago(statusAt - status.last_ok_at) : '—'}</span>
                                        </div>
                                    )}
                                    {status?.state === 'wait' && status.sent ? <SentKvs sent={status.sent} /> : null}
                                    {status?.state === 'on' ? <CardKvs status={status} /> : null}
                                    {status?.next_attempt_at ? (
                                        <div className="kv">
                                            <span className="k">Следующая попытка</span>
                                            <span className="v">через {Math.max(0, Math.round((status.next_attempt_at - statusAt) / 1000))} с</span>
                                        </div>
                                    ) : null}
                                </div>
                                <div>
                                    <button type="button" className="btn btn--sm" onClick={check} disabled={!view.enabled || checking}>
                                        <Icon name="refresh" size={14} />Проверить связь
                                    </button>
                                </div>
                            </div>

                            <div className="ra-gh">SSH-туннель</div>
                            <div className="ra-g">
                                <StateBlock {...ssh} />
                                {view.ssh.enabled && sshKey && (
                                    <div className="ra-cmd-wrap">
                                        <div className="ra-cmd-h">
                                            <span>Подключение по SSH</span>
                                            <button type="button" className="btn btn--sm btn--ghost" onClick={() => void copy(sshCommand(sshKey), 'Команда')}>
                                                Копировать
                                            </button>
                                        </div>
                                        <code className="ra-cmd">{sshCommand(keyShown ? sshKey : KEY_MASK)}</code>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>

                    <div className="ra-main">
                        <div className="ra-groups">
                            <div className="ra-gh">
                                Подключение к серверу
                                <SavePill
                                    save={save.state === 'error' && !dirty ? { state: 'idle' } : save}
                                    pending={dirty && !firstError}
                                    invalid={dirty ? firstError : ''}
                                    onRetry={retry}
                                />

                            </div>
                            <div className="ra-g">
                                <div className="ra-line">
                                    <span className="k">Удалённый доступ</span>
                                    <span className="v">
                                        <Seg>
                                            <button type="button" className={form.enabled ? '' : 'is-on'} onClick={() => patch({ enabled: false })}>Выключен</button>
                                            <button type="button" className={form.enabled ? 'is-on' : ''} onClick={() => patch({ enabled: true })}>Включён</button>
                                        </Seg>
                                    </span>
                                </div>
                                <table className="ra-ice ra-tbl">
                                    <colgroup>
                                        <col style={{ width: 56 }} /><col /><col style={{ width: 128 }} /><col style={{ width: 168 }} />
                                        <col style={{ width: 48 }} /><col style={{ width: 38 }} />
                                    </colgroup>
                                    <thead>
                                        <tr><th className="n">№</th><th>Адрес сервера</th><th>Источник</th><th>Последняя попытка</th><th className="c">Вкл.</th><th /></tr>
                                    </thead>
                                    <tbody ref={serversRef}>
                                        {form.servers.map((row, index) => {
                                            const [attempt, tone] = attemptCell(row, savedServer(row), status);
                                            const error = errors[`srv-${row.id}`];
                                            return (
                                                <tr
                                                    key={row.id}
                                                    data-id={row.id}
                                                    className={`${row.enabled ? '' : 'is-off'}${drag === row.id ? ' is-drag' : ''}`}
                                                    draggable={armed === row.id}
                                                    onDragStart={e => {
                                                        e.dataTransfer.effectAllowed = 'move';
                                                        e.dataTransfer.setData('text/plain', String(row.id));
                                                        setDrag(row.id);
                                                    }}
                                                    onDragOver={e => {
                                                        if (drag === null) return;
                                                        e.preventDefault();
                                                        if (drag !== row.id) moveServer(drag, index);
                                                    }}
                                                    onDrop={e => { if (drag !== null) e.preventDefault(); }}
                                                    onDragEnd={() => { setDrag(null); setArmed(null); }}
                                                >
                                                    <td className="n">
                                                        <span
                                                            className="ra-grip"
                                                            tabIndex={0}
                                                            data-grip={row.id}
                                                            data-tip="Перетащите или нажмите ↑/↓, чтобы изменить приоритет"
                                                            aria-label={`Приоритет ${index + 1}`}
                                                            onPointerDown={() => {
                                                                setArmed(row.id);
                                                                window.addEventListener('pointerup', () => setArmed(null), { once: true });
                                                            }}
                                                            onKeyDown={e => gripKey(e, row.id, index)}
                                                        >
                                                            <Icon name="grip" size={14} />
                                                        </span>
                                                        <span className="ra-num">{index + 1}</span>
                                                    </td>
                                                    <td className="m">
                                                        {row.source === 'manual' ? (
                                                            <input
                                                                className={`inp inp--text ra-in${error ? ' is-err' : ''}`}
                                                                value={row.address}
                                                                placeholder="хост:порт"
                                                                aria-label="Адрес сервера"
                                                                data-tip={error}
                                                                autoFocus={focusNew === row.id}
                                                                onChange={e => patchServer(row.id, { address: e.target.value }, AUTOSAVE_MS)}
                                                                onBlur={flush}
                                                            />
                                                        ) : <span className="ra-addr">{row.address}</span>}
                                                    </td>
                                                    <td><span className={`tag${SOURCE[row.source].tone}`}>{SOURCE[row.source].label}</span></td>
                                                    <td className={`ra-att${tone ? ` ${tone}` : ''}`}>{attempt}</td>
                                                    <td className="c"><Switch on={row.enabled} onToggle={on => patchServer(row.id, { enabled: on })}>{null}</Switch></td>
                                                    <td className="c">
                                                        {row.source === 'manual' && (
                                                            <button
                                                                type="button"
                                                                className="btn btn--sm btn--ghost ra-del"
                                                                aria-label="Удалить адрес"
                                                                onClick={() => patch({ servers: form.servers.filter(other => other.id !== row.id) })}
                                                            >
                                                                <Icon name="x" size={14} />
                                                            </button>
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                        {!form.servers.length && <tr><td colSpan={6} className="ra-ice-empty">Список пуст</td></tr>}
                                    </tbody>
                                </table>
                                <div className="ra-under">
                                    <button type="button" className="btn btn--sm" disabled={form.servers.length >= MAX_SERVERS} onClick={addServer}>
                                        <Icon name="plus" size={14} />Добавить адрес
                                    </button>
                                    {serverError && <span className="ra-err">{serverError}</span>}
                                </div>
                                <div className="ra-line">
                                    <span className="k">Корневой сертификат</span>
                                    <span className="v">
                                        {caFile ? (
                                            <>
                                                <span className="ra-fp">новый: {caFile.name}</span>
                                                <span className="spacer" />
                                                <button type="button" className="btn btn--sm btn--ghost" onClick={() => setCaFile(null)}>Убрать</button>
                                            </>
                                        ) : caLoaded && view.ca ? (
                                            <>
                                                {view.ca.broken
                                                    ? <span className="ra-fp is-err">повреждён, связь не устанавливается</span>
                                                    : <span className="ra-fp" data-tip={view.ca.fingerprint}>{caShort(view.ca.fingerprint)}</span>}
                                                <span className="spacer" />
                                                <button type="button" className="btn btn--sm btn--ghost" onClick={() => setCaRemove(true)}>Убрать</button>
                                            </>
                                        ) : (
                                            <>
                                                <span>не загружен</span>
                                                <span className="spacer" />
                                            </>
                                        )}
                                        <button type="button" className="btn btn--sm" onClick={() => fileRef.current?.click()}>
                                            <Icon name="file" size={14} />{caFile || caLoaded ? 'Заменить' : 'Загрузить'}
                                        </button>
                                        <input ref={fileRef} type="file" accept=".pem,.crt,.cer" hidden onChange={e => void pickCa(e.target.files?.[0])} />
                                    </span>
                                </div>
                            </div>

                            <div className="ra-gh">Установка с сервера</div>
                            <div className="ra-g">
                                <div className="ra-line">
                                    <span className="k">Установка с сервера</span>
                                    <span className="v">
                                        <Seg>
                                            <button type="button" className={form.install_allowed ? '' : 'is-on'} onClick={() => patch({ install_allowed: false })}>Запрещена</button>
                                            <button type="button" className={form.install_allowed ? 'is-on' : ''} onClick={() => patch({ install_allowed: true })}>Разрешена</button>
                                        </Seg>
                                    </span>
                                </div>
                                <div className="ra-line">
                                    <span className="k">Доставлено</span>
                                    <span className="v seps">
                                        {deliveryLines(status?.delivery).length
                                            ? deliveryLines(status?.delivery).map(line => <span key={line}>{line}</span>)
                                            : <span>нет</span>}
                                    </span>
                                </div>
                            </div>

                            <div className="ra-gh">Видео через сервер</div>
                            <div className="ra-g">
                                <table className="ra-ice ra-tbl">
                                    <colgroup>
                                        <col style={{ width: 128 }} /><col style={{ width: 52 }} /><col /><col style={{ width: 190 }} />
                                        <col style={{ width: 48 }} /><col style={{ width: 38 }} />
                                    </colgroup>
                                    <thead>
                                        <tr><th>Источник</th><th>Тип</th><th>Адрес</th><th>Путь</th><th className="c">Вкл.</th><th /></tr>
                                    </thead>
                                    <tbody>
                                        {form.ice.map(row => {
                                            const urlError = errors[`url-${row.id}`];
                                            const credError = errors[`cred-${row.id}`];
                                            return (
                                                <tr key={row.id} className={row.enabled ? '' : 'is-off'}>
                                                    <td><span className={`tag${SOURCE[row.source].tone}`}>{SOURCE[row.source].label}</span></td>
                                                    <td>{iceType(row.urls)}</td>
                                                    <td className="m">
                                                        {row.source === 'manual' ? (
                                                            <>
                                                                <input
                                                                    className={`inp inp--text ra-in${urlError ? ' is-err' : ''}`}
                                                                    value={row.urls}
                                                                    placeholder="turn:хост:3478?transport=udp"
                                                                    aria-label="Адрес ICE-сервера"
                                                                    data-tip={urlError}
                                                                    autoFocus={focusNew === row.id}
                                                                    onChange={e => patchIce(row.id, { urls: e.target.value }, AUTOSAVE_MS)}
                                                                    onBlur={flush}
                                                                />
                                                                {!isStun(row.urls) && (
                                                                    <span className="ra-cred">
                                                                        <input
                                                                            className={`inp inp--text ra-in${credError && !row.username ? ' is-err' : ''}`}
                                                                            value={row.username}
                                                                            placeholder="логин"
                                                                            aria-label="Логин"
                                                                            data-tip={credError && !row.username ? credError : undefined}
                                                                            autoComplete="off"
                                                                            onChange={e => patchIce(row.id, { username: e.target.value }, AUTOSAVE_MS)}
                                                                            onBlur={flush}
                                                                        />
                                                                        <input
                                                                            className={`inp inp--text ra-in${credError && !row.credential ? ' is-err' : ''}`}
                                                                            type="password"
                                                                            value={row.credential}
                                                                            placeholder="пароль"
                                                                            aria-label="Пароль"
                                                                            data-tip={credError && !row.credential ? credError : undefined}
                                                                            autoComplete="new-password"
                                                                            onChange={e => patchIce(row.id, { credential: e.target.value }, AUTOSAVE_MS)}
                                                                            onBlur={flush}
                                                                        />
                                                                    </span>
                                                                )}
                                                            </>
                                                        ) : <span className="ra-addr">{row.urls}</span>}
                                                    </td>
                                                    <td>
                                                        {row.source === 'manual'
                                                            ? <Select value={row.path} options={PATHS} onChange={value => patchIce(row.id, { path: value as IcePath })} />
                                                            : PATH_TEXT[row.path]}
                                                    </td>
                                                    <td className="c"><Switch on={row.enabled} onToggle={on => patchIce(row.id, { enabled: on })}>{null}</Switch></td>
                                                    <td className="c">
                                                        {row.source === 'manual' && (
                                                            <button
                                                                type="button"
                                                                className="btn btn--sm btn--ghost ra-del"
                                                                aria-label="Удалить ICE-сервер"
                                                                onClick={() => patch({ ice: form.ice.filter(other => other.id !== row.id) })}
                                                            >
                                                                <Icon name="x" size={14} />
                                                            </button>
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                                <div className="ra-under">
                                    <button type="button" className="btn btn--sm" disabled={form.ice.length >= MAX_ICE} onClick={addIce}>
                                        <Icon name="plus" size={14} />Добавить ICE-сервер
                                    </button>
                                    {iceError && <span className="ra-err">{iceError}</span>}
                                </div>
                                <div className="ra-line">
                                    <span className="k">Ретранслятор мастера</span>
                                    <span className="v">
                                        <input
                                            className={`inp ra-port${errors.port ? ' is-err' : ''}`}
                                            value={form.relay_port}
                                            inputMode="numeric"
                                            aria-label="Порт ретранслятора"
                                            data-tip={errors.port}
                                            onChange={e => patch({ relay_port: e.target.value.trim() }, AUTOSAVE_MS)}
                                            onBlur={flush}
                                        />
                                        <span className="unit">TCP</span>
                                        {errors.port && <span className="ra-err">{errors.port}</span>}
                                    </span>
                                </div>
                            </div>

                            <div className="ra-gh">SSH через wstunnel</div>
                            <div className="ra-g">
                                <div className="ra-line">
                                    <span className="k">Туннель</span>
                                    <span className="v">
                                        <Seg>
                                            <button type="button" className={form.ssh_enabled ? '' : 'is-on'} onClick={() => patch({ ssh_enabled: false })}>Выключен</button>
                                            <button type="button" className={form.ssh_enabled ? 'is-on' : ''} onClick={() => patch({ ssh_enabled: true })}>Включён</button>
                                        </Seg>
                                    </span>
                                </div>
                                {form.ssh_enabled && (
                                    <>
                                        <div className="ra-line">
                                            <span className="k">Ключ доступа</span>
                                            <span className="v">
                                                <span className="ra-keybox">{sshKey ? (keyShown ? sshKey : KEY_MASK) : '—'}</span>
                                                <button type="button" className="btn btn--sm" disabled={!sshKey} onClick={() => setKeyShown(!keyShown)}>
                                                    {keyShown ? 'Скрыть' : 'Показать'}
                                                </button>
                                                <button type="button" className="btn btn--sm" disabled={!sshKey} onClick={() => sshKey && void copy(sshKey, 'Ключ')}>
                                                    Копировать
                                                </button>
                                            </span>
                                        </div>
                                        <div className="ra-line">
                                            <span className="k" />
                                            <span className="v">
                                                <button type="button" className="btn btn--sm btn--err" onClick={() => setAskSshKey(true)}>
                                                    Создать новый ключ туннеля
                                                </button>
                                            </span>
                                        </div>
                                    </>
                                )}
                            </div>

                            <div className="ra-gh">Картинки журнала на сервер</div>
                            <div className="ra-g">
                                <div className="ra-line">
                                    <span className="k">Отправка</span>
                                    <span className="v">
                                        <Seg>
                                            <button type="button" className={form.frames.enabled ? '' : 'is-on'} onClick={() => patch({ frames: { ...form.frames, enabled: false } })}>Выключена</button>
                                            <button type="button" className={form.frames.enabled ? 'is-on' : ''} onClick={() => patch({ frames: { ...form.frames, enabled: true } })}>Включена</button>
                                        </Seg>
                                    </span>
                                </div>
                                {form.frames.enabled && (
                                    <>
                                        <div className="ra-line">
                                            <span className="k">Разрешение</span>
                                            <span className="v">
                                                <Seg>
                                                    {FRAME_SIZES.map(size => (
                                                        <button key={size.value} type="button" data-tip={size.tip} className={form.frames.size === size.value ? 'is-on' : ''}
                                                            onClick={() => patch({ frames: { ...form.frames, size: size.value } })}>{size.label}</button>
                                                    ))}
                                                </Seg>
                                            </span>
                                        </div>
                                        <div className="ra-line">
                                            <span className="k">Рамка объекта</span>
                                            <span className="v">
                                                <Seg>
                                                    <button type="button" className={form.frames.boxes ? '' : 'is-on'} onClick={() => patch({ frames: { ...form.frames, boxes: false } })}>Не рисовать</button>
                                                    <button type="button" className={form.frames.boxes ? 'is-on' : ''} onClick={() => patch({ frames: { ...form.frames, boxes: true } })}>Рисовать на кадре</button>
                                                </Seg>
                                            </span>
                                        </div>
                                    </>
                                )}
                                <p className="hint ra-frames-hint">
                                    {form.frames.enabled
                                        ? 'Главный кадр каждого обнаружения уходит на сервер, когда нет удалённого подключения и обновления. Без рамки на кадре её рисует сервер на своих превью.'
                                        : 'Сервер получает обнаружения без картинок. После включения машина дошлёт кадры, которые ещё есть в журнале, начиная с новых.'}
                                </p>
                            </div>

                            <div className="ra-gh">Ключ машины</div>
                            <div className="ra-g">
                                <div className="ra-line">
                                    <span className="k">Ключ машины</span>
                                    <span className="v">
                                        <span className="ra-fp" data-tip={status?.key?.fingerprint}>
                                            {status?.key
                                                ? `${keyShort(status.key.fingerprint)}, создан ${new Date(status.key.created_at).toLocaleDateString('ru-RU')}`
                                                : '—'}
                                        </span>
                                        <span className="spacer" />
                                        <button type="button" className="btn btn--sm btn--err" disabled={!status?.key} onClick={() => setAskKey(true)}>
                                            Создать новый ключ
                                        </button>
                                    </span>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {askKey && (
                <Modal
                    title="Создать новый ключ машины?"
                    className="modal--confirm"
                    onClose={() => setAskKey(false)}
                    footer={(
                        <>
                            <button type="button" className="btn btn--ghost spacer" onClick={() => setAskKey(false)}>Отмена</button>
                            <button type="button" className="btn btn--err" onClick={() => void regenerate()}>Создать ключ</button>
                        </>
                    )}
                >
                    <div className="modal-b">
                        <p className="ra-modal-p">Сервер увидит машину как новую заявку: прежняя карточка её больше не узнает.</p>
                    </div>
                </Modal>
            )}

            {askSshKey && (
                <Modal
                    title="Создать новый ключ туннеля?"
                    className="modal--confirm"
                    onClose={() => setAskSshKey(false)}
                    footer={(
                        <>
                            <button type="button" className="btn btn--ghost spacer" onClick={() => setAskSshKey(false)}>Отмена</button>
                            <button type="button" className="btn btn--err" onClick={() => void regenerateSsh()}>Создать ключ</button>
                        </>
                    )}
                >
                    <div className="modal-b">
                        <p className="ra-modal-p">Подключения со старым ключом оборвутся, команду ssh нужно будет скопировать заново.</p>
                    </div>
                </Modal>
            )}
        </section>
    );
}
