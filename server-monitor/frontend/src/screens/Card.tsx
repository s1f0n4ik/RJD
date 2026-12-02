import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { Modal, Switch } from '@rjd/app/Modal';
import { Select } from '@rjd/app/Select';
import { useToast } from '@rjd/app/Toast';
import { API, api, ApiError, uploadFile } from '../api';
import { DeliveryCell, errorText, InstallModal, useCatalog } from './delivery';
import { auditText } from '../audit-text';
import { useFleet } from '../fleet';
import { usePortal } from '../portal-state';
import { CARD_LABELS, compareReleases, crd, date, dotTone, dur, fileText, profileText, PROFILE_MODES, sshCaName, sshCommand, systemAllowed, versionText, when, type AuditItem, type CardFields, type FleetDetection, type Machine, type SshPass } from '../model';
import { ClassTag, FrameModal, FrameThumb, ZoneTag } from './Detections';
import { CloseButton, diskText, Drawer, ProbTags, toggleMachine, useAlive, useOpenMachine, useSerialLoad } from './parts';

// Мини-карта тянет MapLibre: отдельный кусок сборки, грузится с первой карточкой с координатами
const MiniMap = lazy(() => import('./maps').then(module => ({ default: module.MiniMap })));

function Panel({ title, end, children, extra }: { title: string; end?: ReactNode; children: ReactNode; extra?: ReactNode }) {
    return (
        <section className="sm-panel">
            <div className="sm-panel-h"><h3>{title}</h3>{end ? <span className="end">{end}</span> : null}</div>
            {extra}
            <div className="sm-panel-b">{children}</div>
        </section>
    );
}

const Kv = ({ k, v, cls = '' }: { k: string; v: ReactNode; cls?: string }) => (
    <div className="kv"><span className="k">{k}</span><span className={`v ${cls}`}>{v}</span></div>
);
const Unknown = () => <span className="muted">нет данных</span>;

// Фазы раскатки службы обновлений (updater/app/master.py)
const PHASE: Record<string, string> = {
    delivery: 'доставка на платы', install: 'установка на платы', master: 'установка на мастер', done: 'установлено',
    failed: 'не удалось', cancelled: 'отменено', rollback: 'возврат', rolled_back: 'возвращено', rollback_failed: 'возврат не удался',
};
const phaseText = (phase: string) => PHASE[phase] ?? phase;

const shortFp = (fp: string | null) => (fp ? `${fp.slice(0, 15)}…${fp.slice(-8)}` : '—');

// Ответ сервера при правке карточки — по-русски
const EDIT_ERRORS: Record<string, string> = {
    'Address name is taken': 'Имя адреса занято другой карточкой',
    'Card changed meanwhile': 'Карточку уже изменил другой администратор — откройте правку заново',
    'Machine not found': 'Карточку удалили',
    'IMEI must be 15 digits': 'IMEI — 15 цифр',
    'Card request changed meanwhile': 'Машина прислала новую правку — посмотрите её и ответьте заново',
};
const editError = (err: unknown) => err instanceof ApiError
    ? EDIT_ERRORS[err.detail] ?? (err.status === 400 && !err.detail.startsWith('Card') ? 'Имя адреса: латиница, цифры и дефис, до 63 знаков' : err.detail)
    : 'Сервер не ответил';
const sameCard = (a: CardFields, b: CardFields) => CARD_LABELS.every(([key]) => a[key] === b[key]);

function machineAddress(m: Machine, domain: string) {
    const port = window.location.port ? `:${window.location.port}` : '';
    return domain ? `${m.host}.${domain}${port}` : `${m.host}, открывается с портала`;
}

function EditDrawer({ m, onClose }: { m: Machine; onClose: () => void }) {
    const { domain, reload } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    // Машина и значения на момент открытия: на сервер уходят только поля, изменённые в этой форме, и только для этой машины
    const machineId = useRef(m.id).current;
    const start = useRef({ org: m.org, note: m.api.note, host: m.host, card: { ...m.api.identity.machine } });
    const [org, setOrg] = useState(m.org);
    const [note, setNote] = useState(m.api.note);
    const [host, setHost] = useState(m.host);
    const [card, setCard] = useState<CardFields>({ ...m.api.identity.machine });
    const [busy, setBusy] = useState(false);
    const port = window.location.port ? `:${window.location.port}` : '';
    const cardChanged = !sameCard(card, start.current.card);
    const imeiBad = !!card.imei && !/^\d{15}$/.test(card.imei.trim());
    const save = async () => {
        setBusy(true);
        try {
            // Сервер сверяет, что изменённые поля всё ещё такие, какими их видела форма
            const json: Record<string, unknown> = {};
            const expected: Record<string, string> = {};
            if (org !== start.current.org) { json.org = org; expected.org = start.current.org; }
            if (note !== start.current.note) { json.note = note; expected.note = start.current.note; }
            if (host.trim().toLowerCase() !== start.current.host) { json.host_name = host.trim().toLowerCase(); expected.host_name = start.current.host; }
            if (cardChanged) {
                const fields = Object.fromEntries(CARD_LABELS.map(([key]) => [key, card[key].trim()]));
                await api(`/machines/${machineId}/card`, { method: 'PUT', json: { card: fields, expected: start.current.card } });
            }
            if (Object.keys(expected).length) await api(`/machines/${machineId}`, { method: 'PATCH', json: { ...json, expected } });
            void reload();
            if (alive.current) onClose();
        } catch (err) {
            toast('Карточка не сохранена', editError(err), 'err');
            if (alive.current) setBusy(false);
        }
    };
    return (
        <Drawer label="Изменить карточку" onClose={onClose}>
            <div className="sm-dr-h"><div className="t"><b>Изменить карточку</b><small>{m.name}</small></div><CloseButton onClick={onClose} /></div>
            <div className="sm-dr-b">
                <div className="sm-dg-h">Карточка машины<span className="end">ведётся на сервере</span></div>
                <div className="sm-dg sm-form">
                    {CARD_LABELS.map(([key, label]) => (
                        <div className="sm-f" key={key}>
                            <label htmlFor={`card-${key}`}>{label}</label>
                            <input id={`card-${key}`} className={`inp${key === 'series' ? '' : ' mono'}`} value={card[key]}
                                maxLength={key === 'series' ? 64 : key === 'serial' ? 32 : 15} inputMode={key === 'imei' ? 'numeric' : undefined}
                                onChange={e => setCard(previous => ({ ...previous, [key]: e.target.value }))} />
                            {key === 'imei' && imeiBad ? <span className="hint sm-err">IMEI — 15 цифр</span> : null}
                        </div>
                    ))}
                    {cardChanged ? (
                        <div className="banner"><Icon name="warn" size={15} />
                            Значение запишется в паспорт машины при её следующем подключении и заменит то, что там сейчас.
                            Если машина в это время пришлёт свою правку, она придёт запросом — его можно будет принять или отклонить.
                        </div>
                    ) : m.api.card?.pending ? (
                        <div className="banner is-info"><Icon name="clock" size={15} />Прошлая правка ещё не дошла до машины.</div>
                    ) : null}
                </div>
                <div className="sm-dg-h">На сервере</div>
                <div className="sm-dg sm-form">
                    <div className="sm-f"><label htmlFor="card-org">Организация</label><input id="card-org" className="inp" value={org} maxLength={200} onChange={e => setOrg(e.target.value)} /></div>
                    <div className="sm-f"><label htmlFor="card-note">Примечание</label><textarea id="card-note" className="inp" value={note} maxLength={2000} onChange={e => setNote(e.target.value)} /></div>
                </div>
                <div className="sm-dg-h">Адрес машины</div>
                <div className="sm-dg sm-form">
                    <div className="sm-f">
                        <label htmlFor="card-host">Имя адреса</label>
                        <input id="card-host" className="inp mono" value={host} maxLength={63} onChange={e => setHost(e.target.value)} />
                        {domain ? <span className="addr">https://<b>{host}</b>.{domain}{port}/</span> : <span className="addr">Домен не задан: машина открывается с портала</span>}
                        {host.trim().toLowerCase() !== start.current.host ? <span className="hint">Старые закладки на прежнее имя перестанут открываться.</span> : null}
                    </div>
                </div>
            </div>
            <div className="sm-dr-f"><button className="btn btn--ghost" onClick={onClose}>Отмена</button><span className="spacer" /><button className="btn btn--save" disabled={busy || !host.trim() || imeiBad} onClick={() => void save()}>Сохранить</button></div>
        </Drawer>
    );
}

// Запрос на смену карточки с машины (ADR 0009): на машине до ответа действует прежнее значение
function CardRequest({ m }: { m: Machine }) {
    const { reload } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    const [busy, setBusy] = useState(false);
    const request = m.api.card?.request;
    if (!request) return null;
    const id = m.api.identity.machine;
    const changed = CARD_LABELS.filter(([key]) => request[key] !== id[key]);
    const answer = async (accept: boolean) => {
        setBusy(true);
        try {
            await api(`/machines/${m.id}/card-request`, { method: 'POST', json: { at: request.at, accept } });
            toast(accept ? 'Правка машины принята' : 'Правка машины отклонена',
                accept ? 'Карточка изменена, машина получит её при подключении' : 'На машине остаётся прежнее значение', 'ok');
            void reload();
        } catch (err) {
            toast('Ответ не сохранён', editError(err), 'err');
        }
        if (alive.current) setBusy(false);
    };
    return (
        <div className="banner is-info" style={{ marginBottom: 14, alignItems: 'flex-start' }}><Icon name="pen" size={15} />
            <div style={{ flex: 1 }}>
                <b>Машина просит изменить карточку</b> <span className="muted">· {when(request.at)}</span>
                {changed.length
                    ? changed.map(([key, label]) => <div key={key}>{label}: {id[key] || 'пусто'} → <b>{request[key] || 'пусто'}</b></div>)
                    : <div>Значения совпадают с карточкой на сервере.</div>}
                <div className="muted">Пока вы не ответили, на машине действует прежнее значение.</div>
            </div>
            <button className="btn btn--sm btn--ok" disabled={busy} onClick={() => void answer(true)}>Принять</button>
            <button className="btn btn--sm" disabled={busy} onClick={() => void answer(false)}>Отклонить</button>
        </div>
    );
}

function DeleteModal({ m, onClose }: { m: Machine; onClose: () => void }) {
    const { reload } = useFleet();
    const toast = useToast();
    const navigate = useNavigate();
    const alive = useAlive();
    const [typed, setTyped] = useState('');
    const [busy, setBusy] = useState(false);
    const remove = async () => {
        setBusy(true);
        try {
            await api(`/machines/${m.id}`, { method: 'DELETE' });
            void reload();
            if (alive.current) navigate('/machines');
        } catch (err) {
            toast('Карточка не удалена', err instanceof ApiError ? err.detail : 'Сервер не ответил', 'err');
            if (alive.current) setBusy(false);
        }
    };
    return (
        <Modal title={`Удалить карточку «${m.name}»?`} onClose={onClose} className="sm-confirm"
            footer={<><button className="btn btn--ghost spacer" onClick={onClose}>Отмена</button><button className="btn btn--err" disabled={busy || typed.trim() !== m.name} onClick={() => void remove()}>Удалить</button></>}>
            <div className="modal-b sm-form">
                <p className="modal-text" style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
                    Сервер забудет ключ машины. При следующем подключении машина появится в заявках как новая. Журнал действий сохранится.
                </p>
                <div className="sm-f"><label htmlFor="card-delete">Введите название карточки</label><input id="card-delete" className="inp" autoFocus placeholder={m.name} value={typed} onChange={e => setTyped(e.target.value)} /></div>
            </div>
        </Modal>
    );
}

// SSH через сервер: пропуск на 12 часов для этой машины после повторного ввода пароля; ключ SSH-туннеля машины —
// в её разделе «Удалённый доступ». Окно и выданный пропуск принадлежат одной машине (key={m.id} у окна)
function SshModal({ m, onClose }: { m: Machine; onClose: () => void }) {
    const toast = useToast();
    const alive = useAlive();
    const [issued, setIssued] = useState<SshPass | null>(null);
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [windows, setWindows] = useState(() => /Windows/i.test(navigator.userAgent));
    const [busy, setBusy] = useState(false);
    const off = m.api.snapshot?.ssh === false;
    const issue = async () => {
        setBusy(true);
        setError('');
        try {
            const body = await api<SshPass>(`/machines/${m.id}/ssh-pass`, { method: 'POST', json: { password } });
            if (alive.current) {
                setIssued(body);
                setPassword('');
            }
        } catch (err) {
            if (!alive.current) return;
            if (err instanceof ApiError && err.status === 403 && err.detail === 'wrong') setError('Неверный пароль');
            else if (err instanceof ApiError && err.status === 429) setError(`Слишком много попыток. Повторите через ${Number(err.body.retry_after) || 60} с`);
            else toast('Пропуск не выдан', err instanceof ApiError ? err.detail : 'Сервер не ответил', 'err');
        } finally {
            if (alive.current) setBusy(false);
        }
    };
    const command = issued ? sshCommand(issued, m.id, windows) : '';
    const copy = () => {
        void navigator.clipboard?.writeText(command).then(() => toast('Команда скопирована', '', 'ok'), () => toast('Не скопировано', 'Выделите команду и скопируйте вручную', 'err'));
    };
    return (
        <Modal title="SSH через сервер" onClose={onClose} className="sm-ssh-modal"
            footer={<><button className="btn btn--ghost spacer" onClick={onClose}>Закрыть</button>
                {issued ? <button className="btn btn--acc" onClick={copy}>Копировать команду</button>
                    : <button className="btn btn--acc" disabled={busy || off || !password} onClick={() => void issue()}>Выдать пропуск</button>}</>}>
            <div className="modal-b sm-form">
                {off ? (
                    <div className="banner is-err"><Icon name="warn" size={15} />SSH-туннель на машине выключен. Его включают на машине, в разделе «Удалённый доступ».</div>
                ) : m.api.snapshot?.ssh == null ? (
                    <div className="banner"><Icon name="warn" size={15} />Машина не сообщает, включён ли SSH-туннель. Если он выключен, подключение не пройдёт.</div>
                ) : null}
                <p className="modal-text" style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
                    Пропуск действует 12 часов, только для «{m.name}» и только пока ваша учётная запись и карточка не отключены и у машины тот же ключ.
                    Нужен <b>wstunnel</b> на вашем компьютере и ключ SSH-туннеля машины — он показан на машине, в разделе «Удалённый доступ».
                    Каждое подключение записывается в журнал.
                </p>
                {issued ? (
                    <>
                        <div className="seg" role="group" aria-label="Компьютер">
                            <button className={windows ? '' : 'is-on'} aria-pressed={!windows} onClick={() => setWindows(false)}>Linux, macOS</button>
                            <button className={windows ? 'is-on' : ''} aria-pressed={windows} onClick={() => setWindows(true)}>Windows</button>
                        </div>
                        <div className="sm-f">
                            <label htmlFor="ssh-command">Команда (до {when(issued.expires_at)})</label>
                            <textarea id="ssh-command" className="inp mono" readOnly rows={5} value={command} onFocus={e => e.currentTarget.select()} />
                            <span className="hint">Подставьте ключ туннеля машины и пользователя машины. Пропуск показан один раз.</span>
                        </div>
                        {issued.own_ca ? (
                            <p className="modal-text" style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
                                Сертификат портала выдан собственным УЦ сервера, wstunnel проверяет его по корневому сертификату.{' '}
                                <a href={`${API}/ca.pem`} download={sshCaName(issued.server)}>Скачать ca.pem</a>{' '}
                                {windows
                                    ? 'и установите его в «Доверенные корневые центры сертификации» текущего пользователя, как для браузера.'
                                    : <>и сохраните как <code>~/.{sshCaName(issued.server)}</code>.</>}
                            </p>
                        ) : null}
                    </>
                ) : (
                    <div className="sm-f">
                        <label htmlFor="ssh-password">Ваш пароль на сервере</label>
                        <input id="ssh-password" className="inp" type="password" autoComplete="current-password" autoFocus value={password}
                            onChange={e => { setPassword(e.target.value); setError(''); }}
                            onKeyDown={e => { if (e.key === 'Enter' && password && !busy && !off) void issue(); }} />
                        {error ? <span className="hint sm-err">{error}</span> : <span className="hint">Пропуск — переносимый секрет, поэтому пароль вводится ещё раз.</span>}
                    </div>
                )}
            </div>
        </Modal>
    );
}

// Версия машины в шапке: номер выпуска (у выпусков без номера — дата и коммит), предыдущая (куда откатит служба
// обновлений), отзыв выпуска или новый релиз для неё
function HeadVersion({ m }: { m: Machine }) {
    if (!m.ver) return null;
    const v = m.api.version;
    const offer = m.api.release;
    const newer = offer && !offer.missing && compareReleases(m.ver, offer.tag) < 0 ? offer : null;
    return (
        <div className="ver" title={m.ver}>
            <small>Версия</small>
            <span className="row">
                <b className="num">{versionText(m.ver, v?.number)}</b>
                {v?.recalled != null ? <span className="tag is-err" title={v.recalled || undefined}>отозвана</span>
                    : newer ? <span className="tag is-acc">есть {versionText(newer.tag, newer.version)}</span> : null}
            </span>
            {v?.prev ? <small>предыдущая {versionText(v.prev, v.prev_number)}</small> : null}
        </div>
    );
}

// Откат на предыдущую версию с сервера: штатный общий откат службы обновлений машины, без скачивания
function RevertModal({ m, version, prev, onClose }: { m: Machine; version: string; prev: string; onClose: () => void }) {
    const { reload } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    const [busy, setBusy] = useState(false);
    const run = async () => {
        setBusy(true);
        try {
            await api(`/machines/${m.id}/revert`, { method: 'POST', json: { version } });
            toast('Команда отката отправлена', 'Машина проверит разрешение и запустит штатный откат; ход — в строке «Обновление»', 'ok');
        } catch (err) {
            toast('Откат не запущен', errorText(err), 'err');
        }
        void reload();
        if (alive.current) onClose();
    };
    return (
        <Modal title={`Откатить «${m.name}» на ${versionText(prev, m.api.version?.prev_number)}?`} onClose={onClose} className="sm-confirm"
            footer={<><button className="btn btn--ghost spacer" onClick={onClose}>Отмена</button>
                <button className="btn btn--err" disabled={busy} onClick={() => void run()}>Откатить</button></>}>
            <div className="modal-b"><p className="modal-text" style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
                Служба обновлений машины вернёт все платы на предыдущую версию — образы ещё на машине, скачивать ничего не нужно.
                Во время отката службы перезапускаются, видео и обнаружения прервутся. Чтобы машина не получила {versionText(version, m.api.version?.number)} снова,
                отзовите этот выпуск на экране «Обновления».
            </p></div>
        </Modal>
    );
}

// Файл прямо на эту машину (решение 01.12.2026): мимо каталога, другим машинам не предлагается. После доставки обновление
// ставится, профиль и веса применяются сразу, если на машине разрешена установка с сервера
interface DirectView {
    release: { tag: string; version: string; base: string; size: number; uploaded_at: number; uploaded_by: string } | null;
    profile: { key: string; name: string; revision: number; note: string; uploaded_at: number; uploaded_by: string } | null;
    base: { key: string; name: string; revision: number } | null;
    configs: { key: string; file: string; described: boolean }[];
}
type DirectKind = 'release' | 'profile' | 'weights';
const DIRECT_LABEL: Record<DirectKind, string> = { release: 'Обновление', profile: 'Профиль', weights: 'Веса' };
const DIRECT_ACCEPT: Record<DirectKind, string> = { release: '.tar', profile: '.varan,.zip', weights: '.rjdm' };

function DirectPanel({ m }: { m: Machine }) {
    const { reload, updatedAt } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    const [bump, setBump] = useState(0);
    const loaded = useSerialLoad(`direct:${m.id}`, () => api<DirectView>(`/machines/${m.id}/direct`), `${updatedAt}:${bump}`);
    const view = loaded.data;
    const input = useRef<HTMLInputElement>(null);
    const [kind, setKind] = useState<DirectKind>('release');
    const [share, setShare] = useState<{ kind: DirectKind; value: number } | null>(null);
    const described = (view?.configs ?? []).filter(c => c.described);
    const [config, setConfig] = useState('');
    const chosen = described.some(c => c.key === config) ? config : described[0]?.key ?? '';
    const pick = (next: DirectKind) => {
        setKind(next);
        // Окно выбора открывается до перерисовки: фильтр файлов — сразу на элементе
        if (input.current) {
            input.current.accept = DIRECT_ACCEPT[next];
            input.current.click();
        }
    };
    const send = async (file: File | undefined) => {
        if (!file) return;
        setShare({ kind, value: 0 });
        try {
            const query = kind === 'weights' ? `?config=${encodeURIComponent(chosen)}` : '';
            await uploadFile(`/machines/${m.id}/direct/${kind}${query}`, file, s => { if (alive.current) setShare({ kind, value: s }); });
            toast(`${DIRECT_LABEL[kind]} залит${kind === 'weights' ? 'ы' : ''} на «${m.name}»`,
                m.install ? 'Машина скачает файл сама и сразу его установит' : 'Машина скачает файл, но установит только когда на ней разрешат установку с сервера', 'ok');
        } catch (err) {
            toast(`${DIRECT_LABEL[kind]} не залит${kind === 'weights' ? 'ы' : ''}`, errorText(err), 'err');
        } finally {
            if (alive.current) setShare(null);
            if (input.current) input.current.value = '';
            setBump(n => n + 1);
            void reload();
        }
    };
    const cancel = async (what: 'release' | 'profile') => {
        try {
            await api(`/machines/${m.id}/direct/${what}`, { method: 'DELETE' });
        } catch (err) {
            toast('Не снято', errorText(err), 'err');
        }
        setBump(n => n + 1);
        void reload();
    };
    const d = m.api.delivery;
    const button = (what: DirectKind, disabled = false) => (
        <button className="btn btn--sm" disabled={share !== null || disabled} onClick={() => pick(what)}>
            <Icon name="up" size={14} />{share?.kind === what ? (share.value < 1 ? `${Math.floor(share.value * 100)} %` : 'Проверка…') : DIRECT_LABEL[what]}
        </button>
    );
    return (
        <Panel title="Залить на машину">
            {m.install === false ? <div className="banner is-err" style={{ marginBottom: 8 }}><Icon name="warn" size={15} />
                На машине установка с сервера запрещена: файл доставится, но не установится.</div> : null}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingBottom: 8 }}>
                {button('release')}
                {button('profile')}
                {button('weights', !view?.base || !described.length)}
                <input ref={input} type="file" hidden accept={DIRECT_ACCEPT[kind]} onChange={e => void send(e.target.files?.[0])} />
            </div>
            {view?.base && described.length > 1 ? (
                <div className="sm-f"><label>Конфигурация для весов</label>
                    <Select value={chosen} options={described.map(c => ({ value: c.key, label: c.key, hint: c.file }))} onChange={setConfig} className="sm-prof-sel" /></div>
            ) : null}
            <span className="hint">{!view ? '' : !view.base
                ? 'Веса — только когда профиль машины с сервера: сначала залейте профиль.'
                : described.length ? `Веса уйдут в «${view.base.name}» r${view.base.revision}${described.length === 1 ? `, конфигурация ${described[0].key}` : ''}; доставится только .rjdm.`
                    : 'В профиле машины нет весов с описанием .rjdm.'}</span>
            {view?.release ? <Kv k="Обновление" v={<>{versionText(view.release.tag, view.release.version)}{' '}
                {d?.release && d.release.tag === view.release.tag ? <DeliveryCell what="release" d={d.release} /> : <span className="muted">ждёт машину</span>}{' '}
                <button className="btn btn--sm btn--ghost" onClick={() => void cancel('release')}>Снять</button></>} /> : null}
            {view?.profile ? <Kv k={view.profile.note.startsWith('веса') ? 'Веса' : 'Профиль'} v={<>«{view.profile.name}» r{view.profile.revision}{' '}
                {d?.profile && d.profile.key === view.profile.key && d.profile.revision === view.profile.revision ? <DeliveryCell what="profile" d={d.profile} />
                    : <span className="muted">ждёт машину</span>}{' '}
                <button className="btn btn--sm btn--ghost" onClick={() => void cancel('profile')}>Снять</button></>} /> : null}
        </Panel>
    );
}

// Обновления (B6): версия, доставка текущего релиза, установка с сервера, ход и последняя ошибка службы обновлений
function UpdatesPanel({ m }: { m: Machine }) {
    const { reload } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    // Предмет подтверждения — на момент нажатия: сменившийся тем временем релиз не подменяет подтверждённый
    const [asking, setAsking] = useState<{ sha256: string; tag: string } | null>(null);
    const [busy, setBusy] = useState(false);
    const s = m.api.snapshot;
    const d = m.api.delivery?.release;
    const offer = m.api.release;
    const prev = m.api.version?.prev ?? null;
    const [reverting, setReverting] = useState(false);
    const auto = !!m.api.auto_update;
    const ready = !!d && d.state === 'delivered' && m.state === 'on' && !!m.install;
    // Автообновление (C2): по умолчанию выключено; ставит доставленный релиз без кнопки, если машина разрешает установку
    const toggleAuto = async (on: boolean) => {
        setBusy(true);
        try {
            await api(`/machines/${m.id}/auto-update`, { method: 'PUT', json: { on } });
            void reload();
        } catch (err) {
            toast('Автообновление не изменено', err instanceof ApiError ? err.detail : 'Сервер не ответил', 'err');
        }
        if (alive.current) setBusy(false);
    };
    return (
        <Panel title="Обновления" end={<Switch on={auto} disabled={busy} onToggle={next => void toggleAuto(next)}>Автообновление</Switch>}>
            {auto ? (
                <div className={`banner${m.install === false ? ' is-err' : ' is-info'}`} style={{ marginBottom: 8 }}><Icon name={m.install === false ? 'warn' : 'clock'} size={15} />
                    {m.install === false
                        ? 'Автообновление включено, но на машине установка с сервера запрещена: релиз только доставляется.'
                        : 'Доставленный релиз ставится сразу, без кнопки. Видео и обнаружения на машине прервутся на время установки.'}
                </div>
            ) : null}
            <Kv k="Версия" v={m.ver ? <>{versionText(m.ver, m.api.version?.number)} <span className="muted">{m.ver}</span></> : '—'} />
            {prev ? <Kv k="Предыдущая" v={<>{versionText(prev, m.api.version?.prev_number)}{' '}
                <button className="btn btn--sm btn--ghost" disabled={m.state !== 'on' || !m.install || !!s?.update.phase}
                    title={m.state !== 'on' ? 'Машина не на связи' : !m.install ? 'На машине установка с сервера запрещена' : s?.update.phase ? 'Идёт обновление' : undefined}
                    onClick={() => setReverting(true)}>Откатить</button></>} /> : null}
            {m.api.version?.recalled != null ? <Kv k="Выпуск" cls="sm-err" v={`отозван${m.api.version.recalled ? `: ${m.api.version.recalled}` : ''}${prev
                ? m.install ? ' — машина откатится на предыдущую версию сама' : ' — откат не начнётся, пока на машине запрещена установка с сервера' : ''}`} /> : null}
            {reverting && prev ? <RevertModal m={m} version={m.ver} prev={prev} onClose={() => setReverting(false)} /> : null}
            {offer && compareReleases(m.ver, offer.tag) < 0 ? (offer.missing
                ? <Kv k="Релиз" cls="sm-err" v={`${offer.tag}: нет файла для версии этой машины — загрузите полный файл или дельту от ${m.ver || 'её версии'}`} />
                : <Kv k="Релиз" v={<>{offer.tag} <span className="muted">{fileText(offer)}</span></>} />) : null}
            <Kv k="Доставка" v={d ? <><DeliveryCell what="release" d={d} /> <span className="muted">{d.tag}</span></> : <span className="muted">нет новых</span>} />
            {d?.error && d.state !== 'waiting' && d.state !== 'error' ? <Kv k="Установка" cls="sm-warn" v={d.error} /> : null}
            <Kv k="Установка с сервера" cls={m.install ? '' : 'muted'} v={m.install == null ? 'нет данных' : m.install ? 'разрешена на машине' : 'запрещена на машине'} />
            {s?.update.phase ? <Kv k="Обновление" v={`${phaseText(s.update.phase)}${s.update.target ? `, ${s.update.target}` : ''}`} /> : null}
            {s?.update.last_error ? <Kv k="Последняя ошибка" cls="sm-warn" v={s.update.last_error.text || phaseText(s.update.last_error.phase)} /> : null}
            {ready ? <div style={{ paddingTop: 10 }}><button className="btn btn--sm btn--acc" onClick={() => setAsking({ sha256: d.sha256, tag: d.tag })}>Установить {d.tag}</button></div> : null}
            {asking ? <InstallModal machines={[m]} what="release" expected={{ sha256: asking.sha256 }} title={`Установить ${asking.tag} на «${m.name}»?`}
                onClose={() => setAsking(null)} /> : null}
        </Panel>
    );
}

// Профиль: действующий на машине, режим «Профили с сервера» (C4), назначение на карточке (профиль сервера или действующий)
// и закреплённая ревизия, ревизия, на которой основан профиль машины, доставка, конфликт и применение
function ProfilePanel({ m }: { m: Machine }) {
    const { updatedAt, reload } = useFleet();
    const toast = useToast();
    const catalog = useCatalog(updatedAt);
    // Предмет подтверждения — на момент нажатия
    const [asking, setAsking] = useState<{ sha256: string; key: string; revision: number | null; name: string } | null>(null);
    const [saving, setSaving] = useState(false);
    const profile = m.profile;
    const d = m.api.delivery?.profile;
    const applied = m.api.delivery?.applied;
    const assigned = m.api.profile_key ?? '';
    const mode = m.api.profile_mode ?? 'off';
    const pinned = m.api.profile_revision ?? null;
    const known = catalog.data?.profiles ?? [];
    const offered = known.find(p => p.key === (d?.key ?? ''));
    const options = [{ value: '', label: 'Действующий на машине' },
        ...known.map(p => ({ value: p.key, label: p.name, hint: `r${p.revision}` })),
        ...(assigned && !known.some(p => p.key === assigned) ? [{ value: assigned, label: assigned, muted: true }] : [])];
    // Ревизия назначенного профиля: последняя допустимая или закреплённая (откат); недопустимые для версии машины — бледные
    const target = known.find(p => p.key === (assigned || profile.id || ''));
    const revisions = [{ value: '', label: 'Последняя допустимая' },
        ...(assigned ? target?.revisions ?? [] : []).map(r => ({ value: String(r.revision), label: `r${r.revision}`,
            hint: r.weights_only ? 'только веса' : r.note || undefined, muted: !systemAllowed(r, m.ver) }))];
    const allowed = target?.revisions.filter(r => (!assigned || pinned == null || r.revision === pinned) && systemAllowed(r, m.ver)) ?? [];
    const save = async (path: string, json: object, failed: string) => {
        setSaving(true);
        try {
            await api(`/machines/${m.id}/${path}`, { method: 'PUT', json });
            void reload();
        } catch (err) {
            toast(failed, errorText(err), 'err');
        } finally {
            setSaving(false);
        }
    };
    const assign = (key: string, revision: number | null = null) => {
        if (key === assigned && revision === pinned) return;
        void save('profile', { key: key || null, revision: key ? revision : null }, 'Профиль не назначен');
    };
    const ready = !!d && d.state === 'delivered' && m.state === 'on' && !!m.install;
    return (
        <Panel title="Профиль">
            {mode === 'apply' ? (
                <div className={`banner${m.install === false ? ' is-err' : ' is-info'}`} style={{ marginBottom: 8 }}><Icon name={m.install === false ? 'warn' : 'clock'} size={15} />
                    {m.install === false
                        ? 'Профили применяются без кнопки, но на машине установка с сервера запрещена: ревизии только доставляются.'
                        : 'Доставленная ревизия применяется сразу. Правки на машине сохраняются; если они расходятся с ревизией — ничего не меняется.'}
                </div>
            ) : null}
            <Kv k="Действующий" v={profileText(profile)} />
            <Kv k="Состояние" cls={profile.changed ? 'sm-warn' : ''}
                v={profile.changed ? (profile.version ? `изменён после v${profile.version}` : 'изменён') : profile.version ? `совпадает с v${profile.version}` : '—'} />
            {applied ? <Kv k="Основан на" cls={applied.modified ? 'sm-warn' : ''}
                v={`«${known.find(p => p.key === applied.key)?.name ?? applied.key}» r${applied.revision}${applied.modified ? ', есть правки на машине' : ''}`} /> : null}
            <div className="kv"><span className="k">Профили с сервера</span><span className="v">
                <Select value={mode} options={PROFILE_MODES.map(o => ({ value: o.value, label: o.label, hint: o.hint }))}
                    onChange={value => { if (value !== mode) void save('profile-mode', { mode: value }, 'Режим не изменён'); }}
                    disabled={saving || m.state === 'disabled'} className="sm-prof-sel" />
            </span></div>
            {mode !== 'off' ? <>
                <div className="kv"><span className="k">Профиль</span><span className="v">
                    <Select value={assigned} options={options} onChange={key => assign(key)} disabled={saving || m.state === 'disabled'} className="sm-prof-sel" />
                </span></div>
                {assigned ? <div className="kv"><span className="k">Ревизия</span><span className="v">
                    <Select value={pinned == null ? '' : String(pinned)} options={revisions} onChange={value => assign(assigned, value ? Number(value) : null)}
                        disabled={saving || m.state === 'disabled'} className="sm-prof-sel" />
                </span></div> : null}
                {target && !allowed.length ? <Kv k="Доставка" cls="sm-warn"
                    v={m.ver ? `нет ревизии, допустимой для версии системы ${m.ver}` : 'версия системы машины неизвестна: доставляются только ревизии без границ'} /> : null}
            </> : null}
            {d ? <Kv k="Доставка" v={<><DeliveryCell what="profile" d={d} />{' '}
                <span className="muted">{offered ? `«${offered.name}» ` : ''}r{d.revision}{d.version ? ` → v${d.version}` : ''}</span></>} /> : null}
            {d?.state === 'conflict' ? <Kv k="Конфликт" cls="sm-err"
                v={<>{(d.conflicts ?? []).join(', ') || 'правки на машине'}<span className="muted"> · профиль меняют в приложении машины</span></>} /> : null}
            {d?.error && d.state !== 'waiting' && d.state !== 'error' && d.state !== 'conflict' ? <Kv k="Применение" cls="sm-warn" v={d.error} /> : null}
            {ready ? <div style={{ paddingTop: 10 }}><button className="btn btn--sm btn--acc"
                onClick={() => setAsking({ sha256: d.sha256, key: d.key, revision: d.revision, name: offered?.name ?? d.key })}>Применить r{d.revision}</button></div> : null}
            {asking ? <InstallModal machines={[m]} what="profile" expected={{ sha256: asking.sha256, key: asking.key, revision: asking.revision }}
                onClose={() => setAsking(null)} title={`Применить профиль «${asking.name}» r${asking.revision} на «${m.name}»?`} /> : null}
        </Panel>
    );
}

// Последние обнаружения машины — из журнала парка (C3): цвет класса и зона, полный список — на экране «Обнаружения»
function DetectionsPanel({ m, day }: { m: Machine; day: number | null }) {
    const navigate = useNavigate();
    const { updatedAt } = useFleet();
    const loaded = useSerialLoad(`det:${m.id}`, () => api<{ items: FleetDetection[] }>(`/detections?machine=${m.id}&limit=8`).then(body => body.items), updatedAt);
    const items = loaded.data;
    const [open, setOpen] = useState<FleetDetection | null>(null);
    return (
        <Panel title="Обнаружения" end={`за сутки: ${day ?? 'нет данных'}`}>
            <div className="sm-list">
                {items === null ? <div className="sm-li muted">{loaded.error ? 'Журнал не загрузился' : 'Загрузка…'}</div>
                    : !items.length ? <div className="sm-li muted">Машина ещё не прислала обнаружений</div>
                        : items.map(d => (
                            <div key={`${d.id}:${d.started_at}`} className="sm-li sm-li-det">
                                <FrameThumb d={d} onOpen={setOpen} />
                                <span className="tm">{when(d.started_at)}</span>
                                <span className="w"><span><ClassTag d={d} /> {d.zone ? <ZoneTag d={d} /> : null}</span>
                                    <small>{d.camera}{d.lat != null && d.lon != null ? ` · ${crd(d.lat)}, ${crd(d.lon)}` : ''}</small></span>
                            </div>
                        ))}
            </div>
            <div style={{ paddingTop: 8 }}><button className="btn btn--sm btn--ghost" onClick={() => navigate('/detections')}>Все обнаружения парка</button></div>
            {open ? <FrameModal d={open} onClose={() => setOpen(null)} /> : null}
        </Panel>
    );
}

// Журнал машины: результат привязан к машине; при частых событиях идёт одно чтение и одно повторное
type Log = { id: number; items: AuditItem[] | null; error: boolean };

function Columns({ m, log }: { m: Machine; log: Log }) {
    const { domain } = useFleet();
    const s = m.api.snapshot;
    const on = m.state === 'on';
    const id = m.api.identity.machine;
    const note = s?.position_note || m.api.identity.position_note;
    const disks = s?.disks ?? [];
    const c1 = (
        <>
            <Panel title="Связь" end={on && m.ping != null ? `задержка ${m.ping} мс` : undefined}>
                <Kv k="Состояние" cls={on ? 'sm-ok' : ''} v={on ? `на связи ${dur(m.link)}` : m.state === 'off' ? `нет связи ${m.api.last_seen_at ? dur(m.link) : ''}`.trim() : 'отключена на сервере'} />
                <Kv k="Последний адрес" v={m.ip || '—'} />
                <Kv k="Туннель" v={on ? 'TLS, ключ подтверждён' : '—'} />
                {m.api.connected_at ? <Kv k="Подключилась" v={when(m.api.connected_at)} /> : null}
            </Panel>
            <Panel title="Карточка машины" end={m.api.card?.pending ? <span className="sm-warn">ждёт машину</span> : 'на сервере'}>
                {CARD_LABELS.map(([key, label]) => {
                    const passport = m.api.card?.pending ? m.api.card.passport[key] : id[key];
                    return (
                        <Kv key={key} k={label} v={<>
                            {id[key] || <span className="muted">{key === 'imei' ? 'нет' : 'не заполнен'}</span>}
                            {passport !== id[key] ? <span className="muted"> · в паспорте машины: {passport || 'пусто'}</span> : null}
                        </>} />
                    );
                })}
                <Kv k="Имя хоста" v={m.api.identity.host || '—'} />
            </Panel>
            <Panel title="На сервере">
                <Kv k="Организация" v={m.org || <span className="muted">не указана</span>} />
                <Kv k="Адрес машины" v={machineAddress(m, domain)} />
                <Kv k="Примечание" v={m.api.note || <span className="muted">нет</span>} />
            </Panel>
            <Panel title="Ключ машины">
                <Kv k="Отпечаток" v={<span className="sm-fp" title={m.api.key_fp ?? ''}>{shortFp(m.api.key_fp)}</span>} />
                <Kv k="Подтвердил" v={m.api.key_by && m.api.key_at ? `${date(m.api.key_at)}, ${m.api.key_by}` : <span className="muted">неизвестно</span>} />
            </Panel>
        </>
    );
    const c2 = (
        <>
            <Panel title="Положение" extra={m.pos ? <Suspense fallback={<div className="sm-mini" />}><MiniMap lat={m.pos.lat} lon={m.pos.lon} stale={m.pos.stale} /></Suspense> : null}>
                {m.pos ? <>
                    <Kv k="Координаты" v={`${crd(m.pos.lat)}, ${crd(m.pos.lon)}`} />
                    <Kv k="Получены" cls={m.pos.stale ? 'sm-warn' : ''}
                        v={`${m.pos.age == null ? 'время неизвестно' : `${dur(m.pos.age)} назад`}${m.pos.stale ? ', устарели' : ''}`} />
                    <Kv k="Источник" v="шлюз" />
                </> : <Kv k="Координаты" cls="sm-warn" v={`не приходили${note ? `: ${note}` : ''}`} />}
            </Panel>
            <Panel title="Система" end={m.ver ? versionText(m.ver, m.api.version?.number) : undefined}>
                {m.boards.length ? (
                    <table className="sm-boards"><tbody>
                        {m.boards.map(b => (
                            <tr key={b.name}><td><b>{b.name}</b></td><td>{b.role}</td><td className={`r ${!on ? 'muted' : b.on ? 'sm-ok' : 'sm-err'}`}>{!on ? '—' : b.on ? 'на связи' : 'нет связи'}</td></tr>
                        ))}
                    </tbody></table>
                ) : null}
                <Kv k="Видеопотоки" cls={m.cams?.lost.length ? 'sm-err' : ''} v={m.cams
                    ? `${m.cams.on}/${m.cams.all}${m.cams.all - m.cams.on - m.cams.lost.length > 0 ? `, неизвестно: ${m.cams.all - m.cams.on - m.cams.lost.length}` : ''}`
                    : <Unknown />} />
                {m.cams?.lost.length ? <div className="sm-li"><span className="w sm-err">нет потока: {m.cams.lost.join(', ')}</span></div> : null}
                {disks.length ? disks.map((d, i) => (
                    <Kv key={i} k={i ? '' : 'Диск'} cls={d.used_pct >= 90 ? 'sm-warn' : ''}
                        v={`${diskText(d.used_pct)}, ${d.volume}${disks.some(x => x.board !== d.board) ? ` (${d.board})` : ''}${d.writing ? ', запись' : ''}`} />
                )) : <Kv k="Диск" v={<Unknown />} />}
                {s?.services.filter(x => !x.ok).map((x, i) => <div key={i} className="sm-li"><span className="w sm-err">{x.text}</span></div>)}
            </Panel>
            <ProfilePanel m={m} />
        </>
    );
    const day = m.det.day;
    const c3 = (
        <>
            <DetectionsPanel m={m} day={day} />
            <UpdatesPanel m={m} />
            <DirectPanel m={m} />
            <Panel title="Журнал действий">
                <div className="sm-list">
                    {log.id !== m.id || log.items === null ? <div className="sm-li muted">{log.error ? 'Журнал не загрузился' : 'Загрузка…'}</div>
                        : log.items.length
                            ? log.items.slice(0, 12).map(a => <div key={a.id} className="sm-li"><span className="tm">{when(a.at)}</span><span className="w">{a.server ? '' : `${a.actor}: `}{auditText(a)}</span></div>)
                            : <div className="sm-li muted">Записей нет</div>}
                    {log.id === m.id && log.items !== null && log.error ? <div className="sm-li sm-warn">Журнал не обновился, показана прежняя выдача</div> : null}
                </div>
            </Panel>
        </>
    );
    return <div className="sm-cols"><div className="sm-col">{c1}</div><div className="sm-col">{c2}</div><div className="sm-col">{c3}</div></div>;
}

export function Card() {
    const { machines, loaded, error, stale, updatedAt, reload } = useFleet();
    const params = useParams();
    const [search, setSearch] = useSearchParams();
    const navigate = useNavigate();
    const toast = useToast();
    const open = useOpenMachine();
    const id = Number(params.id);
    const m = machines.find(x => x.id === id);
    const loaded_log = useSerialLoad(String(id), () => api<{ items: AuditItem[] }>(`/audit?machine=${id}&limit=50`).then(body => body.items), updatedAt);
    const log: Log = { id, items: loaded_log.data, error: loaded_log.error };
    const mode = search.get('edit') ? 'edit' : search.get('delete') ? 'delete' : search.get('ssh') ? 'ssh' : '';
    // Сюда приводит переход на машину, которая не ответила (входной прокси сервера)
    const failedOpen = search.get('open') === 'failed';
    const close = () => setSearch({}, { replace: true });
    const { setCrumb } = usePortal();
    // Хлебные крошки: «Машины › название карточки»
    useEffect(() => { setCrumb(m?.name); }, [m?.name, setCrumb]);
    useEffect(() => () => setCrumb(undefined), [setCrumb]);
    if (!m) {
        return (
            <section className="screen"><div className="sm-scroll">
                {loaded && !error
                    ? <div className="empty"><Icon name="file" size={34} /><b>Карточки нет</b><p>Её удалили, или адрес набран с ошибкой.</p>
                        <button className="btn" onClick={() => navigate('/machines')}>К машинам</button></div>
                    : error
                        ? <div className="empty"><Icon name="warn" size={34} /><b>Список машин не загрузился</b><p>Сервер не ответил: {error}.</p>
                            <button className="btn" onClick={() => void reload()}>Повторить</button></div>
                        : <div className="sm-panel"><div style={{ padding: 16 }}><div className="skel" style={{ width: '50%' }} /></div></div>}
            </div></section>
        );
    }
    const snapshotAt = m.api.snapshot_at;
    return (
        <section className="screen">
            <div className="sm-head">
                <button className="back" onClick={() => navigate('/machines')}><Icon name="chev" size={12} />Машины</button>
                <i className={`dot ${dotTone(m)}`} />
                <div className="nm"><b>{m.name}</b><small className="seps">{m.series ? <span>{m.series}</span> : null}{m.serial ? <span>№ {m.serial}</span> : null}{m.org ? <span>{m.org}</span> : null}</small></div>
                <HeadVersion m={m} />
                <div className="acts">
                    <button className="btn btn--acc" disabled={m.state !== 'on'} onClick={() => void open(m)}>Открыть машину</button>
                    <button className="btn" disabled={m.state === 'disabled'} onClick={() => setSearch({ ssh: '1' }, { replace: true })}>SSH</button>
                    <button className="btn" onClick={() => setSearch({ edit: '1' }, { replace: true })}>Изменить</button>
                    {m.state === 'disabled'
                        ? <button className="btn btn--ok" onClick={() => void toggleMachine(m, reload, toast)}>Включить</button>
                        : <button className="btn" onClick={() => void toggleMachine(m, reload, toast)}>Отключить</button>}
                    <button className="btn btn--ghost sm-err" onClick={() => setSearch({ delete: '1' }, { replace: true })}><Icon name="trash" size={15} />Удалить</button>
                </div>
            </div>
            <div className={`sm-with-drawer${mode === 'edit' ? ' has-dr' : ''}`}>
                <div className={`sm-scroll${error || stale ? ' sm-stale' : ''}`}>
                    {error || stale ? (
                        <div className="banner is-err" style={{ marginBottom: 14 }}><Icon name="warn" size={15} />
                            Данные не обновляются{updatedAt ? `, показаны на ${when(updatedAt)}` : ''}.
                            <button className="btn btn--sm" onClick={() => void reload()}>Повторить</button>
                        </div>
                    ) : null}
                    {m.state === 'disabled' ? (
                        <div className="banner" style={{ marginBottom: 14 }}><Icon name="lock" size={15} />
                            Карточка отключена. Машина получает отказ при подключении. Данные — на момент отключения.
                        </div>
                    ) : m.state === 'off' ? (
                        <div className="banner is-info" style={{ marginBottom: 14 }}><Icon name="clock" size={15} />
                            {failedOpen ? 'Машина не открылась. ' : ''}
                            Нет связи{m.api.last_seen_at ? ` ${dur(m.link)}` : ''}.{snapshotAt ? ` Ниже последний снимок состояния от ${when(snapshotAt)}.` : ' Снимков состояния ещё не было.'}
                        </div>
                    ) : failedOpen ? (
                        <div className="banner is-err" style={{ marginBottom: 14 }}><Icon name="warn" size={15} />
                            Машина не открылась: она на связи, но её приложение не ответило.
                            <button className="btn btn--sm" onClick={() => void open(m)}>Открыть ещё раз</button>
                        </div>
                    ) : null}
                    <CardRequest m={m} />
                    <ProbTags m={m} style={{ padding: '0 0 14px' }} />
                    <Columns m={m} log={log} />
                </div>
                {mode === 'edit' ? <EditDrawer key={m.id} m={m} onClose={close} /> : null}
            </div>
            {mode === 'delete' ? <DeleteModal key={m.id} m={m} onClose={close} /> : null}
            {mode === 'ssh' ? <SshModal key={m.id} m={m} onClose={close} /> : null}
        </section>
    );
}
