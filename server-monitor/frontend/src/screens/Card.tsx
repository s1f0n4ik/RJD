import { Fragment, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Icon, type IconName } from '@rjd/app/Icons';
import { reducedMotion } from '@rjd/app/motion';
import { Modal, Switch } from '@rjd/app/Modal';
import { Select } from '@rjd/app/Select';
import { useToast } from '@rjd/app/Toast';
import { API, api, ApiError, uploadFile } from '../api';
import { DeliveryCell, errorText, InstallModal, useCatalog } from './delivery';
import { auditText } from '../audit-text';
import { useFleet } from '../fleet';
import { usePhone } from '../mobile/Phone';
import { usePortal } from '../portal-state';
import { CARD_LABELS, compareReleases, crd, date, deliveryText, dur, FRAME_SIZE_TEXT, isProgress, percent, PROFILE_MODES, sshCaName, sshCommand, systemAllowed, versionText, when, type AuditItem, type CardFields, type FleetDetection, type Machine, type SshPass } from '../model';
import { FrameModal, FrameThumb } from './Detections';
import { artFor, garland, LinkText, machineTitle, Title, unknownWhy, type SlotKey } from './garland';
import { animate, CloseButton, diskText, Drawer, Pop, toggleMachine, useAlive, useOpenMachine, useSerialLoad } from './parts';

// Большая карточка (макет .most/previews/machine-card): паспорт с главным, «Требует внимания» с действиями и вкладки по задачам

// Мини-карта тянет MapLibre: отдельный кусок сборки, грузится с первой карточкой с координатами
const MiniMap = lazy(() => import('./maps').then(module => ({ default: module.MiniMap })));

// Панель карточки: заголовок, строка о том, зачем она, содержимое и действия внизу
function CPanel({ id, title, desc, end, foot, className = '', children }:
    { id?: string; title: string; desc?: string; end?: ReactNode; foot?: ReactNode; className?: string; children: ReactNode }) {
    return (
        <section className={`sm-cp ${className}`} id={id}>
            <div className="sm-cp-h"><h3>{title}</h3>{end ? <span className="end">{end}</span> : null}</div>
            {desc ? <p className="sm-cp-d">{desc}</p> : null}
            <div className="sm-cp-b">{children}</div>
            {foot ? <div className="sm-cp-f">{foot}</div> : null}
        </section>
    );
}

// Строки «название — значение»; третий элемент — класс значения
const Rows = ({ rows }: { rows: [string, ReactNode, string?][] }) => (
    <dl className="sm-rows">{rows.map(([k, v, cls], i) => <Fragment key={i}><dt>{k}</dt><dd className={cls}>{v}</dd></Fragment>)}</dl>
);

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
        <Item tone="warn" icon="pen" title={<>Машина просит изменить карточку <span className="muted">· {when(request.at)}</span></>}
            text={<>{changed.length
                ? changed.map(([key, label], i) => <span key={key}>{i ? '; ' : ''}{label}: {id[key] || 'пусто'} → <b>{request[key] || 'пусто'}</b></span>)
                : 'Значения совпадают с карточкой на сервере'}. Пока вы не ответили, на машине действует прежнее значение.</>}>
            <button className="btn btn--sm btn--ok" disabled={busy} onClick={() => void answer(true)}>Принять</button>
            <button className="btn btn--sm" disabled={busy} onClick={() => void answer(false)}>Отклонить</button>
        </Item>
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

// Залить вручную — одной полосой: что залито сейчас и кнопки выбора файла. На телефоне — только залитое и «Снять»:
// файлы заливают с компьютера
function DirectStrip({ m }: { m: Machine }) {
    const phone = usePhone();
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
    const weightsOff = !view?.base ? 'Веса — только когда профиль машины с сервера: сначала залейте профиль'
        : !described.length ? 'В профиле машины нет весов с описанием .rjdm' : '';
    const button = (what: DirectKind, why = '') => (
        <button className="btn btn--sm" disabled={share !== null || !!why} title={why || undefined} onClick={() => pick(what)}>
            <Icon name="up" size={14} />{share?.kind === what ? (share.value < 1 ? `${Math.floor(share.value * 100)} %` : 'Проверка…') : DIRECT_LABEL[what]}
        </button>
    );
    return (
        <section className="sm-cp sm-strip wide" id="sec-direct">
            <div className="sm-strip-t"><h3>Залить вручную</h3><small>{phone ? 'файлы заливаются с компьютера' : 'файл с вашего компьютера'} — только на эту машину</small></div>
            <div className="sm-strip-now">
                {view?.release ? <span className="it"><Icon name="up" size={14} />{versionText(view.release.tag, view.release.version)}{' '}
                    {d?.release && d.release.tag === view.release.tag ? <DeliveryCell what="release" d={d.release} /> : <span className="muted">ждёт машину</span>}
                    <button className="btn btn--sm btn--ghost" onClick={() => void cancel('release')}>Снять</button></span> : null}
                {view?.profile ? <span className="it"><Icon name="layers" size={14} />«{view.profile.name}» r{view.profile.revision}{' '}
                    {d?.profile && d.profile.key === view.profile.key && d.profile.revision === view.profile.revision ? <DeliveryCell what="profile" d={d.profile} />
                        : <span className="muted">ждёт машину</span>}
                    <button className="btn btn--sm btn--ghost" onClick={() => void cancel('profile')}>Снять</button></span> : null}
                {view && !view.release && !view.profile ? <span className="muted">Ничего не залито</span> : null}
                {m.install === false ? <span className="sm-warn">установка с сервера на машине запрещена</span> : null}
            </div>
            {!phone && view?.base && described.length > 1 ? (
                <Select value={chosen} options={described.map(c => ({ value: c.key, label: c.key, hint: c.file }))} onChange={setConfig} className="sm-prof-sel sm-strip-sel" />
            ) : null}
            {!phone ? <div className="sm-strip-btns">
                {button('release')}
                {button('profile')}
                {button('weights', view ? weightsOff : 'Загрузка…')}
                <input ref={input} type="file" hidden accept={DIRECT_ACCEPT[kind]} onChange={e => void send(e.target.files?.[0])} />
            </div> : null}
        </section>
    );
}

// Строка хода: значок, текст и, при скачивании, полоса
function Flow({ tone = '', icon, children, end, bar }: { tone?: string; icon: IconName; children: ReactNode; end?: ReactNode; bar?: number }) {
    return (
        <div className="sm-flow">
            <div className={`row ${tone}`}><Icon name={icon} size={14} /><span className="t">{children}</span>{end != null ? <span className="num">{end}</span> : null}</div>
            {bar != null ? <div className="bar sm"><i style={{ width: `${bar}%` }} /></div> : null}
        </div>
    );
}

// Программа (B6, C2): версия, доставка текущего выпуска одной строкой, автообновление, установка и откат
function ReleasePanel({ m }: { m: Machine }) {
    const { reload } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    // Предмет подтверждения — на момент нажатия: сменившийся тем временем релиз не подменяет подтверждённый
    const [asking, setAsking] = useState<{ sha256: string; tag: string } | null>(null);
    const [busy, setBusy] = useState(false);
    const [reverting, setReverting] = useState(false);
    const s = m.api.snapshot;
    const d = m.api.delivery?.release;
    const offer = m.api.release;
    const v = m.api.version;
    const prev = v?.prev ?? null;
    const auto = !!m.api.auto_update;
    const ready = !!d && d.state === 'delivered' && m.state === 'on' && !!m.install;
    const newer = offer && compareReleases(m.ver, offer.tag) < 0 ? offer : null;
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
    // Текущее состояние одной строкой: идущее обновление, доставка, недоступный файл или «новых нет»
    let flow: ReactNode;
    if (s?.update.phase) flow = <Flow tone="sm-acc" icon="refresh">Обновление: {phaseText(s.update.phase)}{s.update.target ? `, ${s.update.target}` : ''}</Flow>;
    else if (d) {
        const { text, tone } = deliveryText('release', d);
        flow = <Flow tone={tone} icon={isProgress(d) ? 'down' : 'up'} end={isProgress(d) && d.size ? `${percent(d)} %` : undefined}
            bar={isProgress(d) && d.size ? percent(d) : undefined}>
            {text[0].toUpperCase() + text.slice(1)} {versionText(d.tag, offer && !offer.missing && offer.tag === d.tag ? offer.version : null)}</Flow>;
    } else if (newer?.missing) flow = <Flow tone="sm-err" icon="warn">Для этой версии нет файла {newer.tag} — загрузите полный или дельту от {m.ver || 'её версии'}</Flow>;
    else if (newer) flow = <Flow tone="sm-acc" icon="clock">Есть {versionText(newer.tag, newer.version)}, ждёт доставки</Flow>;
    else flow = <Flow icon="okc">Новых выпусков нет</Flow>;
    const revertWhy = m.state !== 'on' ? 'Машина не на связи' : !m.install ? 'На машине установка с сервера запрещена' : s?.update.phase ? 'Идёт обновление' : '';
    return (
        <CPanel id="sec-release" title="Программа" desc="Версия системы на машине и обновление с сервера."
            foot={<>
                {ready ? <button className="btn btn--sm btn--acc" onClick={() => setAsking({ sha256: d.sha256, tag: d.tag })}>Установить {d.tag}</button> : null}
                <span className="spacer" />
                {prev ? <button className="btn btn--sm btn--ghost" disabled={!!revertWhy} title={revertWhy || undefined} onClick={() => setReverting(true)}>
                    Откатить на {versionText(prev, v?.prev_number)}</button> : null}
            </>}>
            <div className="sm-ver" title={m.ver}>
                <b className="num">{m.ver ? versionText(m.ver, v?.number) : '—'}</b>
                {v?.recalled != null ? <span className="tag is-err" title={v.recalled || undefined}>отозвана</span> : null}
                {prev ? <span className="muted">предыдущая {versionText(prev, v?.prev_number)}</span> : null}
            </div>
            {v?.recalled != null ? <Flow tone="sm-err" icon="warn">Выпуск отозван{v.recalled ? `: ${v.recalled}` : ''}{prev
                ? m.install ? ' — машина откатится на предыдущую версию сама' : ' — откат не начнётся, пока на машине запрещена установка с сервера' : ''}</Flow> : null}
            {flow}
            {s?.update.last_error ? <Flow tone="sm-warn" icon="warn">{s.update.last_error.text || phaseText(s.update.last_error.phase)}</Flow> : null}
            {d?.error && d.state !== 'waiting' && d.state !== 'error' ? <Flow tone="sm-warn" icon="warn">{d.error}</Flow> : null}
            <Switch on={auto} disabled={busy} onToggle={next => void toggleAuto(next)}>Ставить доставленный выпуск сразу, без кнопки</Switch>
            {auto && m.install === false ? <span className="sm-warn sm-note">На машине установка с сервера запрещена: выпуск только доставляется.</span> : null}
            <Rows rows={[['Установка с сервера', m.install == null ? 'нет данных' : m.install ? 'разрешена на машине' : 'запрещена на машине', m.install ? '' : 'muted']]} />
            {reverting && prev ? <RevertModal m={m} version={m.ver} prev={prev} onClose={() => setReverting(false)} /> : null}
            {asking ? <InstallModal machines={[m]} what="release" expected={{ sha256: asking.sha256 }} title={`Установить ${asking.tag} на «${m.name}»?`}
                onClose={() => setAsking(null)} /> : null}
        </CPanel>
    );
}

// Профиль: действующий на машине, режим «Профили с сервера» (C4), назначение и закреплённая ревизия, доставка и применение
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
    const locked = saving || m.state === 'disabled';
    return (
        <CPanel id="sec-profile" title="Профиль" desc="Настройки камер, зон и нейросети, которые действуют на машине."
            foot={ready ? <button className="btn btn--sm btn--acc"
                onClick={() => setAsking({ sha256: d.sha256, key: d.key, revision: d.revision, name: offered?.name ?? d.key })}>Применить r{d.revision}</button> : undefined}>
            <div className="sm-ver">
                <b>{profile.name || '—'}</b>{profile.version ? <span className="num muted">v{profile.version}</span> : null}
                {profile.changed ? <span className="tag is-warn">изменён на машине</span> : profile.version ? <span className="tag is-ok">совпадает с v{profile.version}</span> : null}
            </div>
            {d?.state === 'conflict' ? <Flow tone="sm-err" icon="warn" end={(d.conflicts ?? []).join(', ') || undefined}>
                Конфликт с правками на машине — профиль меняют в приложении машины</Flow>
                : d ? <Flow tone={deliveryText('profile', d).tone} icon="layers" end={isProgress(d) && d.size ? `${percent(d)} %` : undefined}
                    bar={isProgress(d) && d.size ? percent(d) : undefined}>
                    {offered ? `«${offered.name}» ` : ''}r{d.revision}{d.version ? ` → v${d.version}` : ''}: {deliveryText('profile', d).text}</Flow> : null}
            {d?.error && d.state !== 'waiting' && d.state !== 'error' && d.state !== 'conflict' ? <Flow tone="sm-warn" icon="warn">{d.error}</Flow> : null}
            {applied ? <Flow tone={applied.modified ? 'sm-warn' : ''} icon="file">
                Основан на «{known.find(p => p.key === applied.key)?.name ?? applied.key}» r{applied.revision}{applied.modified ? ', есть правки на машине' : ''}</Flow> : null}
            <div className="sm-field"><span>Профили с сервера</span>
                <Select value={mode} options={PROFILE_MODES.map(o => ({ value: o.value, label: o.label, hint: o.hint }))}
                    onChange={value => { if (value !== mode) void save('profile-mode', { mode: value }, 'Режим не изменён'); }}
                    disabled={locked} className="sm-prof-sel" /></div>
            {mode !== 'off' ? <>
                <div className="sm-field"><span>Назначен</span>
                    <Select value={assigned} options={options} onChange={key => assign(key)} disabled={locked} className="sm-prof-sel" /></div>
                {assigned ? <div className="sm-field"><span>Ревизия</span>
                    <Select value={pinned == null ? '' : String(pinned)} options={revisions} onChange={value => assign(assigned, value ? Number(value) : null)}
                        disabled={locked} className="sm-prof-sel" /></div> : null}
                {target && !allowed.length ? <span className="sm-warn sm-note">{m.ver ? `Нет ревизии, допустимой для версии системы ${m.ver}`
                    : 'Версия системы машины неизвестна: доставляются только ревизии без границ'}</span> : null}
            </> : null}
            {mode === 'apply' ? <span className={`sm-note ${m.install === false ? 'sm-warn' : 'muted'}`}>{m.install === false
                ? 'Профили применяются без кнопки, но на машине установка с сервера запрещена: ревизии только доставляются.'
                : 'Доставленная ревизия применяется сразу; если правки на машине расходятся с ней — ничего не меняется.'}</span> : null}
            {asking ? <InstallModal machines={[m]} what="profile" expected={{ sha256: asking.sha256, key: asking.key, revision: asking.revision }}
                onClose={() => setAsking(null)} title={`Применить профиль «${asking.name}» r${asking.revision} на «${m.name}»?`} /> : null}
        </CPanel>
    );
}

// Последние обнаружения машины — из журнала парка (C3): кадр, время, класс; полный список — на экране «Обнаружения»
function DetectionsPanel({ m }: { m: Machine }) {
    const navigate = useNavigate();
    const { updatedAt } = useFleet();
    const loaded = useSerialLoad(`det:${m.id}`, () => api<{ items: FleetDetection[] }>(`/detections?machine=${m.id}&limit=4`).then(body => body.items), updatedAt);
    const items = loaded.data;
    const [open, setOpen] = useState<FleetDetection | null>(null);
    // Настройка машины в разделе «Удалённый доступ»: что и как она шлёт серверу
    const frames = m.api.snapshot?.frames;
    const framesText = !frames ? 'нет данных'
        : !frames.enabled ? 'выключены на машине'
            : `${FRAME_SIZE_TEXT[frames.size]}, ${frames.boxes ? 'рамка на машине' : 'рамку рисует портал'}`;
    return (
        <CPanel id="sec-det" title="Обнаружения" desc="Последние закрытые обнаружения этой машины." end={`за сутки: ${m.det.day ?? 'нет данных'}`}
            foot={<button className="btn btn--sm" onClick={() => navigate('/detections')}><Icon name="eye" size={14} />Все обнаружения парка</button>}>
            {items === null ? <span className="muted">{loaded.error ? 'Журнал не загрузился' : 'Загрузка…'}</span>
                : !items.length ? <span className="muted">Машина ещё не прислала обнаружений</span>
                    : <div className="sm-shots">{items.slice(0, 4).map(d => (
                        <div key={`${d.id}:${d.started_at}`} className="sm-shot">
                            <FrameThumb d={d} onOpen={setOpen} />
                            <b>{when(d.started_at)} · {d.class}</b><span>{d.camera}</span>
                        </div>
                    ))}</div>}
            <Rows rows={[['Картинки журнала', framesText, frames?.enabled ? '' : 'muted']]} />
            {open ? <FrameModal d={open} onClose={() => setOpen(null)} /> : null}
        </CPanel>
    );
}

// ── Вкладки карточки ──

function StateTab({ m }: { m: Machine }) {
    const navigate = useNavigate();
    const s = m.api.snapshot;
    const on = m.state === 'on';
    const note = s?.position_note || m.api.identity.position_note;
    const cams = s?.cameras ?? [];
    const disks = s?.disks ?? [];
    const badServices = (s?.services ?? []).filter(x => !x.ok);
    return (
        <div className="sm-cgrid">
            <CPanel id="sec-hw" title="Оборудование" desc="Платы, камеры, диски и службы машины."
                end={!on ? (m.api.snapshot_at ? `на ${when(m.api.snapshot_at)}` : undefined) : m.cams ? `видео ${m.cams.on} из ${m.cams.all}` : undefined}>
                {m.boards.length ? <div className="sm-boards2">{m.boards.map(b => (
                    <div key={b.name} className="sm-board"><Icon name="dev" size={15} /><b>{b.name}</b><span className="role">{b.role}</span>
                        <span className={`st ${!on ? 'muted' : b.on ? 'sm-ok' : 'sm-err'}`}>{!on ? '—' : b.on ? 'на связи' : 'нет связи'}</span></div>
                ))}</div> : <span className="muted">Плат в снимке нет</span>}
                {cams.length ? <div className="sm-cams">{cams.map(c => (
                    <div key={c.name} className={`sm-cam${!on || c.stream === null ? ' is-unk' : c.stream ? '' : ' is-lost'}`} title={c.stream === null ? 'неизвестно: плата не отвечает' : undefined}>
                        <i className={`dot ${on && c.stream ? 'ok' : ''}`} /><span>{c.name}</span></div>
                ))}</div> : null}
                {disks.map((d, i) => (
                    <div key={i} className="sm-cdisk" id={i ? undefined : 'sec-disk'}>
                        <span>{d.volume}{disks.some(x => x.board !== d.board) ? ` · ${d.board}` : ''}{d.writing ? <span className="muted"> идёт запись</span> : null}</span>
                        <span className={`num${d.used_pct >= 90 ? ' sm-warn' : ''}`}>{diskText(d.used_pct)}</span>
                        <div className="bar sm"><i className={d.used_pct >= 90 ? 'is-warn' : ''} style={{ width: `${Math.min(100, d.used_pct)}%` }} /></div>
                    </div>
                ))}
                <Rows rows={[['Службы', !s?.services.length ? 'нет данных' : badServices.length ? <span className="sm-err">{badServices.map(x => x.text || x.name).join('; ')}</span>
                    : `все ${s.services.length} работают`, s?.services.length ? '' : 'muted']]} />
            </CPanel>
            <CPanel id="sec-pos" title="Положение" desc="Последняя точка GPS, которую прислала машина." className="is-fill"
                foot={m.pos ? <button className="btn btn--sm" onClick={() => navigate('/map')}><Icon name="map" size={14} />На карте парка</button> : undefined}>
                {m.pos ? <>
                    <Suspense fallback={<div className="sm-cmap" />}><MiniMap lat={m.pos.lat} lon={m.pos.lon} stale={m.pos.stale} className="sm-cmap" /></Suspense>
                    <Rows rows={[
                        ['Координаты', <span className="num">{crd(m.pos.lat)}, {crd(m.pos.lon)}</span>],
                        ['Получены', `${m.pos.age == null ? 'время неизвестно' : `${dur(m.pos.age)} назад`}${m.pos.stale ? ', устарели' : ''}`, m.pos.stale ? 'sm-warn' : ''],
                        ['Источник', 'шлюз машины'],
                    ]} />
                </> : <Rows rows={[['Координаты', `не приходили${note ? `: ${note}` : ''}`, 'sm-warn']]} />}
            </CPanel>
            <DetectionsPanel m={m} />
        </div>
    );
}

function PassportTab({ m, onEdit }: { m: Machine; onEdit: () => void }) {
    const { domain } = useFleet();
    const on = m.state === 'on';
    const id = m.api.identity.machine;
    const edit = <button className="btn btn--sm" onClick={onEdit}><Icon name="pen" size={14} />Изменить</button>;
    return (
        <div className="sm-cgrid is-2">
            <CPanel id="sec-card" title="Карточка машины" desc="Вид и номера ведутся на сервере и уходят в паспорт машины."
                end={m.api.card?.pending ? <span className="sm-warn">ждёт машину</span> : undefined} foot={edit}>
                <Rows rows={[...CARD_LABELS.map(([key, label]): [string, ReactNode] => {
                    const passport = m.api.card?.pending ? m.api.card.passport[key] : id[key];
                    return [label, <>{id[key] ? <span className={key === 'series' ? '' : 'num'}>{id[key]}</span> : <span className="muted">{key === 'imei' ? 'нет' : 'не заполнен'}</span>}
                        {passport !== id[key] ? <span className="muted"> · в паспорте машины: {passport || 'пусто'}</span> : null}</>];
                }), ['Имя хоста', <span className="num">{m.api.identity.host || '—'}</span>]]} />
            </CPanel>
            <CPanel id="sec-server" title="На сервере" desc="Как машина видна в портале." foot={edit}>
                <Rows rows={[
                    ['Организация', m.org || <span className="muted">не указана</span>],
                    ['Адрес машины', machineAddress(m, domain)],
                    ['Примечание', m.api.note || <span className="muted">нет</span>],
                ]} />
            </CPanel>
            <CPanel id="sec-conn" title="Подключение" desc="Канал между машиной и сервером." end={on && m.ping != null ? `задержка ${m.ping} мс` : undefined}>
                <Rows rows={[
                    ['Состояние', on ? `на связи ${dur(m.link)}` : m.state === 'off' ? `нет связи ${m.api.last_seen_at ? dur(m.link) : ''}`.trim() : 'отключена на сервере', on ? 'sm-ok' : ''],
                    ['Последний адрес', <span className="num">{m.ip || '—'}</span>],
                    ['Туннель', on ? 'TLS, ключ подтверждён' : '—'],
                    ...(m.api.connected_at ? [['Подключилась', when(m.api.connected_at)] as [string, ReactNode]] : []),
                ]} />
            </CPanel>
            <CPanel id="sec-key" title="Ключ машины" desc="По нему сервер узнаёт машину.">
                <Rows rows={[
                    ['Отпечаток', <span className="sm-fp num" title={m.api.key_fp ?? ''}>{shortFp(m.api.key_fp)}</span>],
                    ['Подтвердил', m.api.key_by && m.api.key_at ? `${date(m.api.key_at)}, ${m.api.key_by}` : <span className="muted">неизвестно</span>],
                ]} />
            </CPanel>
        </div>
    );
}

// Журнал машины: результат привязан к машине; при частых событиях идёт одно чтение и одно повторное
type Log = { id: number; items: AuditItem[] | null; error: boolean };

function LogTab({ m, log }: { m: Machine; log: Log }) {
    return (
        <CPanel id="sec-log" title="Журнал действий" desc="Кто и что делал с машиной через сервер.">
            <div className="sm-log">
                {log.id !== m.id || log.items === null ? <span className="muted">{log.error ? 'Журнал не загрузился' : 'Загрузка…'}</span>
                    : log.items.length
                        ? log.items.map(a => <div key={a.id}><span className="tm">{when(a.at)}</span><span className="who">{a.server ? 'сервер' : a.actor}</span><span>{auditText(a)}</span></div>)
                        : <span className="muted">Записей нет</span>}
                {log.id === m.id && log.items !== null && log.error ? <span className="sm-warn">Журнал не обновился, показана прежняя выдача</span> : null}
            </div>
        </CPanel>
    );
}

type TabKey = 'state' | 'soft' | 'passport' | 'log';
const TABS: [TabKey, string][] = [['state', 'Состояние'], ['soft', 'Программа и профиль'], ['passport', 'Паспорт и доступ'], ['log', 'Журнал']];
// Место гирлянды — вкладка и панель, к которой ведёт чип паспорта и «Подробнее» в «Требует внимания»
const SLOT_TAB: Record<SlotKey, TabKey> = { boards: 'state', video: 'state', services: 'state', disk: 'state', pos: 'state', profile: 'soft', release: 'soft', card: 'passport' };
const SLOT_PANEL: Record<SlotKey, string> = { boards: 'sec-hw', video: 'sec-hw', services: 'sec-hw', disk: 'sec-disk', pos: 'sec-pos', profile: 'sec-profile', release: 'sec-release', card: 'sec-card' };

// ── Паспорт: главное о машине одним взглядом ──

function SummaryFold({ phone, expanded, children }: { phone: boolean; expanded: boolean; children: ReactNode }) {
    if (!phone) return <>{children}</>;
    return <div className="ph-fold" aria-hidden={!expanded}><div>{children}</div></div>;
}

function Hero({ m, onMenu, onSsh, onGo }: { m: Machine; onMenu: (el: HTMLElement) => void; onSsh: () => void; onGo: (key: SlotKey) => void }) {
    const phone = usePhone();
    const [expanded, expand] = useState(false);
    const { domain, reload } = useFleet();
    const toast = useToast();
    const open = useOpenMachine();
    const why = unknownWhy(m);
    const v = m.api.version;
    const offer = m.api.release;
    const newer = offer && !offer.missing && compareReleases(m.ver, offer.tag) < 0 ? offer : null;
    const rd = m.api.delivery?.release;
    const pd = m.api.delivery?.profile;
    const pos = m.pos;
    const note = m.api.snapshot?.position_note || m.api.identity.position_note;
    const verNote: [string, string] = v?.recalled != null ? ['выпуск отозван', 'is-err']
        : newer ? [`есть ${versionText(newer.tag, newer.version)}${rd && isProgress(rd) && rd.size ? ` · ${percent(rd)} %` : ''}`, 'is-acc']
            : v?.prev ? [`предыдущая ${versionText(v.prev, v.prev_number)}`, ''] : ['', ''];
    const profNote: [string, string] = pd?.state === 'conflict' ? ['конфликт с правками на машине', 'is-err']
        : m.profile.changed ? ['изменён на машине', 'is-warn'] : m.profile.version ? ['совпадает с сервером', ''] : ['', ''];
    const cls = m.state === 'off' ? ' is-off' : m.state === 'disabled' ? ' is-dis' : '';
    return (
        <section className={`sm-hero${cls}`}>
            <i className="sm-hero-art" style={{ backgroundImage: `url(${artFor(m)})` }} />
            <div className="sm-hero-top">
                <div className="sm-hero-link"><i className={`sm-link ${m.state}`} /><LinkText m={m} />
                    {m.state === 'on' && m.ping != null ? <><span className="sep">·</span>задержка <span className="num muted">{m.ping} мс</span></> : null}</div>
                <div className="sm-hero-name">
                    <Title m={m} as="h1" />
                    <div className="sm-hero-acts">
                        {m.state === 'disabled'
                            ? <button className="btn btn--sm btn--ok" onClick={() => void toggleMachine(m, reload, toast)}>Включить</button>
                            : <button className="btn btn--sm btn--acc" disabled={m.state !== 'on'} onClick={() => void open(m)}><Icon name="full" size={14} />Открыть машину</button>}
                        <button className="btn btn--sm" disabled={m.state === 'disabled'} onClick={onSsh}><Icon name="link" size={14} />SSH</button>
                        <button className="icon-btn" aria-label="Ещё действия" aria-haspopup="menu" onClick={e => onMenu(e.currentTarget)}><Icon name="dots" size={16} /></button>
                    </div>
                </div>
                {phone ? <button className="ph-summary" aria-expanded={expanded} onClick={() => expand(!expanded)}>
                    {m.org && `${m.org} · `}Сводка <Icon name="chev" size={14} /></button>
                    : <p className="sm-hero-sub">{[m.org, machineAddress(m, domain)].filter(Boolean).join(' · ')}</p>}
            </div>
            <SummaryFold phone={phone} expanded={expanded}>
            {phone && <p className="sm-hero-sub">{machineAddress(m, domain)}</p>}
            <dl className="sm-stats">
                <div><dt>Положение</dt><dd className="num">{pos ? `${crd(pos.lat)}, ${crd(pos.lon)}` : 'нет'}</dd>
                    <small className={!pos || pos.stale ? 'is-warn' : ''}>{!pos ? note || 'координаты не приходили' : pos.age == null ? 'время точки неизвестно' : `точка ${dur(pos.age)} назад`}</small></div>
                <div><dt>Профиль</dt><dd>{m.profile.name || 'нет'}{m.profile.version ? <span className="num muted"> v{m.profile.version}</span> : null}</dd>
                    <small className={profNote[1]}>{profNote[0]}</small></div>
                <div><dt>Версия</dt><dd className="num" title={m.ver}>{m.ver ? versionText(m.ver, v?.number) : '—'}</dd><small className={verNote[1]}>{verNote[0]}</small></div>
                <div><dt>Обнаружения за сутки</dt><dd className="num">{m.det.day ?? '—'}</dd><small>{m.det.last[0] ? `последнее ${m.det.last[0].t}` : ''}</small></div>
            </dl>
            <div className="sm-chips">
                {garland(m).map(x => {
                    const tip = `${x.title}\n${(why ?? x.lines).join('\n')}`;
                    return (
                        <button key={x.key} tabIndex={phone && !expanded ? -1 : 0} className={`sm-chip${!why && x.tone ? ` is-${x.tone}` : ''}`} data-tip={tip} aria-label={tip.replace(/\n/g, '. ')} onClick={() => onGo(x.key)}>
                            <span className="orb"><Icon name={x.icon} size={12} /></span>{x.title}<span className="v">{why ? '—' : x.short}</span>
                        </button>
                    );
                })}
            </div>
            </SummaryFold>
        </section>
    );
}

// ── Требует внимания: проблема и действие рядом ──

function Item({ tone, icon, title, text, children }: { tone: string; icon: IconName; title: ReactNode; text?: ReactNode; children?: ReactNode }) {
    return (
        <div className={`sm-item is-${tone}`}>
            <span className="orb"><Icon name={icon} size={15} /></span>
            <div className="t"><b>{title}</b>{text ? <small>{text}</small> : null}</div>
            {children}
        </div>
    );
}

function Attention({ m, failedOpen, onGo }: { m: Machine; failedOpen: boolean; onGo: (key: SlotKey) => void }) {
    const { reload } = useFleet();
    const toast = useToast();
    const open = useOpenMachine();
    const why = unknownWhy(m);
    const items: ReactNode[] = [];
    if (m.state === 'off') items.push(<Item key="off" tone="info" icon="clock" title={`${failedOpen ? 'Машина не открылась. ' : ''}Нет связи${m.api.last_seen_at ? ` ${dur(m.link)}` : ''}`}
        text={m.api.snapshot_at ? `Ниже — последний снимок состояния от ${when(m.api.snapshot_at)}. Машина подключится сама, когда появится сеть.` : 'Снимков состояния ещё не было.'} />);
    if (m.state === 'disabled') items.push(<Item key="dis" tone="info" icon="lock" title="Карточка отключена на сервере"
        text="Машина получает отказ при подключении. Данные — на момент отключения.">
        <button className="btn btn--sm btn--ok" onClick={() => void toggleMachine(m, reload, toast)}>Включить</button></Item>);
    if (m.state === 'on' && failedOpen) items.push(<Item key="open" tone="err" icon="warn" title="Машина не открылась" text="Она на связи, но её приложение не ответило.">
        <button className="btn btn--sm" onClick={() => void open(m)}>Открыть ещё раз</button></Item>);
    if (m.api.card?.request) items.push(<CardRequest key="req" m={m} />);
    // Горящие места гирлянды (кроме карточки — у неё свой запрос с ответом)
    if (!why) for (const x of garland(m)) {
        if (x.key === 'card' || (x.tone !== 'err' && x.tone !== 'warn')) continue;
        items.push(<Item key={x.key} tone={x.tone} icon={x.icon} title={x.lines[0]} text={x.lines.length > 1 ? x.lines.slice(1).join('; ') : x.title}>
            <button className="btn btn--sm" onClick={() => onGo(x.key)}>Подробнее</button></Item>);
    }
    if (!items.length) return null;
    return <section className="sm-attn"><h2>Требует внимания <span className="n">{items.length}</span></h2>{items}</section>;
}

export function Card() {
    const { machines, loaded, error, stale, updatedAt, reload } = useFleet();
    const params = useParams();
    const phone = usePhone();
    const [search, setSearch] = useSearchParams();
    const navigate = useNavigate();
    const toast = useToast();
    const id = Number(params.id);
    const m = machines.find(x => x.id === id);
    const loaded_log = useSerialLoad(String(id), () => api<{ items: AuditItem[] }>(`/audit?machine=${id}&limit=50`).then(body => body.items), updatedAt);
    const log: Log = { id, items: loaded_log.data, error: loaded_log.error };
    const mode = search.get('edit') ? 'edit' : search.get('delete') ? 'delete' : search.get('ssh') ? 'ssh' : '';
    // Сюда приводит переход на машину, которая не ответила (входной прокси сервера)
    const failedOpen = search.get('open') === 'failed';
    const close = () => setSearch({}, { replace: true });
    const [tab, setTab] = useState<TabKey>('state');
    const [menu, setMenu] = useState<HTMLElement | null>(null);
    const { setCrumb } = usePortal();
    const title = m ? machineTitle(m) : undefined;
    // Хлебные крошки: «Машины › имя машины»
    useEffect(() => { setCrumb(title); }, [title, setCrumb]);
    useEffect(() => () => setCrumb(undefined), [setCrumb]);
    // Чип паспорта и «Подробнее» ведут к вкладке и панели; панель коротко подсвечивается
    const go = (key: SlotKey) => {
        setTab(SLOT_TAB[key]);
        requestAnimationFrame(() => {
            const el = document.getElementById(SLOT_PANEL[key]);
            el?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
            animate(el, [{ boxShadow: '0 0 0 2px var(--acc)' }, { boxShadow: '0 0 0 0 transparent' }], { duration: 1200, delay: 250 });
        });
    };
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
    // Точка на вкладке — самый тревожный горящий огонёк её мест
    const lit = unknownWhy(m) ? [] : garland(m).filter(x => x.tone === 'err' || x.tone === 'warn');
    const mark = (t: TabKey) => lit.filter(x => SLOT_TAB[x.key] === t).reduce<string>((top, x) => (top === 'err' ? top : x.tone ?? top), '');
    return (
        <section className="screen">
            <div className={`sm-with-drawer${mode === 'edit' ? ' has-dr' : ''}`}>
                <div className={`sm-scroll${error || stale ? ' sm-stale' : ''}`}>
                    <div className="sm-cpage">
                        {error || stale ? (
                            <div className="banner is-err"><Icon name="warn" size={15} />
                                Данные не обновляются{updatedAt ? `, показаны на ${when(updatedAt)}` : ''}.
                                <button className="btn btn--sm" onClick={() => void reload()}>Повторить</button>
                            </div>
                        ) : null}
                        {phone && <button className="ph-back" onClick={() => navigate('/machines')}><Icon name="chev" size={14} />Машины</button>}
                        <Hero m={m} onMenu={setMenu} onSsh={() => setSearch({ ssh: '1' }, { replace: true })} onGo={go} />
                        <Attention m={m} failedOpen={failedOpen} onGo={go} />
                        <nav className="subnav sm-tabs" role="tablist">
                            {TABS.map(([key, label]) => (
                                <button key={key} role="tab" aria-selected={tab === key} className={`sub${tab === key ? ' is-on' : ''}`} onClick={() => setTab(key)}>
                                    {phone ? { state: 'Обзор', soft: 'ПО', passport: 'Паспорт', log: 'Журнал' }[key] : label}{mark(key) ? <i className={`sm-tab-dot is-${mark(key)}`} /> : null}
                                </button>
                            ))}
                        </nav>
                        {tab === 'state' ? <StateTab m={m} />
                            : tab === 'soft' ? <div className="sm-cgrid is-2"><ReleasePanel m={m} /><ProfilePanel m={m} /><DirectStrip m={m} /></div>
                                : tab === 'passport' ? <PassportTab m={m} onEdit={() => setSearch({ edit: '1' }, { replace: true })} />
                                    : <LogTab m={m} log={log} />}
                    </div>
                </div>
                {mode === 'edit' ? <EditDrawer key={m.id} m={m} onClose={close} /> : null}
            </div>
            {menu ? (
                <Pop anchor={menu} onClose={() => setMenu(null)}>
                    <button onClick={() => setSearch({ edit: '1' }, { replace: true })}><Icon name="pen" size={14} />Изменить карточку</button>
                    <button onClick={() => void toggleMachine(m, reload, toast)}><Icon name="lock" size={14} />{m.state === 'disabled' ? 'Включить' : 'Отключить'}</button>
                    <div className="sep" />
                    <button className="is-err" onClick={() => setSearch({ delete: '1' }, { replace: true })}><Icon name="trash" size={14} />Удалить</button>
                </Pop>
            ) : null}
            {mode === 'delete' ? <DeleteModal key={m.id} m={m} onClose={close} /> : null}
            {mode === 'ssh' ? <SshModal key={m.id} m={m} onClose={close} /> : null}
        </section>
    );
}
