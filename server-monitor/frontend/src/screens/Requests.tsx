import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError } from '../api';
import { useFleet } from '../fleet';
import { crd, DAY, dotTone, dur, plural, profileText, when, type ApiRequest, type AuditItem, type Machine } from '../model';
import { artOf } from './garland';
import { PhoneRequests, usePhone } from '../mobile/Phone';
import { Expiry } from './requestTime';
import { CloseButton, Drawer, useAlive, useSerialLoad } from './parts';

const ago = (ms: number) => `${dur(Math.max(0, Date.now() - ms))} назад`;
// Тревоги второго соединения ключа показываются сутки
const ALERT_MS = DAY;

// Отказы сервера по заявкам — по-русски, по причине
const REASONS: Record<string, string> = {
    'Request belongs to another key': 'Под этим номером уже другая заявка — обновите список',
    'Request is rejected': 'Заявку уже отклонили',
    'Request is waiting': 'Заявку уже вернули в ожидание',
    'Request not found': 'Заявку уже решили или удалили',
    'Key is already bound to a card': 'Ключ уже привязан к карточке',
    'Address name is taken': 'Имя адреса занято',
    'Card key changed': 'У выбранной карточки уже другой ключ — выберите карточку заново',
    'Machine not found': 'Карточку удалили',
};
const reason = (err: unknown) => (err instanceof ApiError ? REASONS[err.detail] ?? err.detail : 'Сервер не ответил');

function machineLine(r: ApiRequest) {
    const id = r.identity.machine;
    return [id.series, id.serial ? `№ ${id.serial}` : '', id.imei ? `IMEI ${id.imei}` : ''].filter(Boolean).join(', ') || 'карточка машины не заполнена';
}

// Состав по сведениям машины; не пришло — «нет данных», а не ноль
function composition(r: ApiRequest) {
    const { boards, cameras } = r.identity;
    const parts = [boards == null ? 'платы: нет данных' : `${boards} ${plural(boards, 'плата', 'платы', 'плат')}`,
        cameras == null ? 'камеры: нет данных' : `${cameras} камер`];
    return parts;
}

function Reported({ r }: { r: ApiRequest }) {
    const body = <ReportBody r={r} />;
    return usePhone() ? <details className="ph-reported"><summary>Данные машины</summary>{body}</details> : body;
}

function ReportBody({ r }: { r: ApiRequest }) {
    const id = r.identity;
    return (
        <>
            <div className="sm-dg-h">Что сообщила машина<span className="end">{ago(r.last_seen_at)}</span></div>
            <div className="sm-dg">
                <div className="kv"><span className="k">Вид и номер</span><span className="v">{machineLine(r)}</span></div>
                <div className="kv"><span className="k">Имя хоста</span><span className="v">{id.host || '—'}</span></div>
                <div className="kv"><span className="k">Положение</span><span className="v">{id.position ? `${crd(id.position.lat)}, ${crd(id.position.lon)}` : <span className="sm-warn">не пришло: {id.position_note || 'нет данных'}</span>}</span></div>
                <div className="kv"><span className="k">Профиль</span><span className="v">{id.profile ? profileText(id.profile) : '—'}</span></div>
                <div className="kv"><span className="k">Состав</span><span className="v">{composition(r).join(', ')}, {id.tag || 'версия неизвестна'}</span></div>
                <div className="kv"><span className="k">Ключ</span><span className="v sm-fp">{r.key_fp}</span></div>
                <div className="kv"><span className="k">Адрес</span><span className="v">{r.ip}</span></div>
            </div>
        </>
    );
}

function CreateDrawer({ r, onClose, onDone }: { r: ApiRequest; onClose: () => void; onDone: (machineId: number) => void }) {
    const { domain, reload } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    const [org, setOrg] = useState('');
    const [note, setNote] = useState('');
    const [host, setHost] = useState(r.suggested_host);
    // Журнал парка (C3): сколько дней прошлого журнала машины прислать, 0 — только новые
    const [days, setDays] = useState('7');
    const daysValue = /^\d{1,3}$/.test(days.trim()) && Number(days) <= 365 ? Number(days) : null;
    const [busy, setBusy] = useState(false);
    const port = window.location.port ? `:${window.location.port}` : '';
    const save = async () => {
        setBusy(true);
        try {
            const { machine } = await api<{ machine: { id: number } }>(`/requests/${r.id}/accept`, {
                method: 'POST', json: { key_fp: r.key_fp, org, note, host_name: host.trim().toLowerCase(), journal_days: daysValue ?? 7 },
            });
            // Карточка уже в списке до перехода: иначе на миг была бы «Карточки нет»
            await reload();
            onDone(machine.id);
        } catch (err) {
            toast('Карточка не заведена', reason(err), 'err');
            if (alive.current) setBusy(false);
        }
    };
    return (
        <Drawer label="Новая карточка" onClose={onClose}>
            <div className="sm-dr-h"><div className="t"><b>Новая карточка</b><small>{r.name}, {r.ip}</small></div><CloseButton onClick={onClose} /></div>
            <div className="sm-dr-b">
                <Reported r={r} />
                <div className="sm-dg-h">На сервере<span className="end">вид и номер — из карточки машины</span></div>
                <div className="sm-dg sm-form">
                    <div className="sm-f"><label htmlFor="req-org">Организация</label><input id="req-org" className="inp" value={org} maxLength={200} onChange={e => setOrg(e.target.value)} /></div>
                    <div className="sm-f"><label htmlFor="req-note">Примечание</label><textarea id="req-note" className="inp" value={note} maxLength={2000} onChange={e => setNote(e.target.value)} /></div>
                    <div className="sm-f">
                        <label htmlFor="req-host">Имя адреса</label>
                        <input id="req-host" className="inp mono" value={host} maxLength={63} onChange={e => setHost(e.target.value)} />
                        {domain ? <span className="addr">https://<b>{host}</b>.{domain}{port}/</span> : <span className="addr">Домен не задан: машина открывается с портала</span>}
                    </div>
                </div>
                <div className="sm-dg-h">Обнаружения</div>
                <div className="sm-dg sm-form">
                    <div className="sm-f">
                        <label htmlFor="req-days">Прислать журнал машины за прошлые дни</label>
                        <input id="req-days" className="inp mono" inputMode="numeric" value={days} maxLength={3} onChange={e => setDays(e.target.value)} />
                        {daysValue == null
                            ? <span className="hint sm-err">Число дней от 0 до 365</span>
                            : <span className="hint">{daysValue ? `Закрытые обнаружения за ${daysValue} сут. до заведения карточки и все новые` : 'Только новые обнаружения'}. Снимки кадров остаются на машине.</span>}
                    </div>
                </div>
            </div>
            <div className="sm-dr-f"><button className="btn btn--ghost" onClick={onClose}>Отмена</button><span className="spacer" /><button className="btn btn--acc" disabled={busy || !host.trim() || daysValue == null} onClick={() => void save()}>Завести карточку</button></div>
        </Drawer>
    );
}

function BindDrawer({ r, machines, onClose, onDone }: { r: ApiRequest; machines: Machine[]; onClose: () => void; onDone: (machineId: number) => void }) {
    const { reload } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    const candidates = useMemo(() => {
        const first = r.match ? machines.filter(m => m.id === r.match!.id) : [];
        return [...first, ...machines.filter(m => m.id !== r.match?.id).sort((a, b) => a.name.localeCompare(b.name, 'ru'))];
    }, [machines, r.match]);
    const [sel, setSel] = useState<number | null>(candidates[0]?.id ?? null);
    // Ключ карточки на момент выбора: если его успеют сменить, сервер откажет, а не отзовёт чужой ключ
    const [seenKey, setSeenKey] = useState<string | null>(candidates[0]?.api.key_fp ?? null);
    const [busy, setBusy] = useState(false);
    const chosen = candidates.find(m => m.id === sel);
    const pick = (m: Machine) => { setSel(m.id); setSeenKey(m.api.key_fp); };
    const bind = async () => {
        if (!chosen) return;
        setBusy(true);
        try {
            await api(`/requests/${r.id}/bind`, { method: 'POST', json: { key_fp: r.key_fp, machine_id: chosen.id, machine_key_fp: seenKey } });
            await reload();
            onDone(chosen.id);
        } catch (err) {
            toast('Не привязано', reason(err), 'err');
            if (alive.current) setBusy(false);
        }
    };
    const changed = !!chosen && chosen.api.key_fp !== seenKey;
    return (
        <Drawer label="Привязать к карточке" onClose={onClose}>
            <div className="sm-dr-h"><div className="t"><b>Привязать к карточке</b><small>{r.name}, {r.ip}</small></div><CloseButton onClick={onClose} /></div>
            <div className="sm-dr-b">
                <Reported r={r} />
                <div className="sm-dg-h">Карточка</div>
                <div className="sm-dg sm-cands" role="radiogroup" aria-label="Карточка">
                    {candidates.length ? candidates.map(m => (
                        <button key={m.id} role="radio" aria-checked={m.id === sel} className={`row-item${m.id === sel ? ' is-sel' : ''}`} onClick={() => pick(m)}>
                            <i className={`dot ${dotTone(m)}`} /><span className="nm">{m.name}</span>
                            {m.id === r.match?.id ? <span className="tag is-ok">совпадает вид и номер</span>
                                : <span className="num">{m.state === 'on' ? 'на связи' : m.state === 'off' ? `нет связи ${dur(m.link)}` : 'отключена'}</span>}
                        </button>
                    )) : <div className="muted" style={{ padding: 10 }}>Карточек пока нет</div>}
                </div>
                {chosen ? (
                    <div className="sm-dg sm-dg--pad">
                        <div className={`banner${changed ? ' is-err' : ''}`}><Icon name="warn" size={15} />
                            {changed ? `У карточки «${chosen.name}» уже другой ключ. Выберите её заново, чтобы привязать.`
                                : `Старый ключ карточки «${chosen.name}» будет отозван. Если та машина ещё работает, она перестанет подключаться.`}
                        </div>
                    </div>
                ) : sel ? <div className="sm-dg sm-dg--pad"><div className="banner is-err"><Icon name="warn" size={15} />Выбранную карточку удалили. Выберите другую.</div></div> : null}
            </div>
            <div className="sm-dr-f"><button className="btn btn--ghost" onClick={onClose}>Отмена</button><span className="spacer" /><button className="btn btn--acc" disabled={busy || !chosen || changed} onClick={() => void bind()}>Привязать</button></div>
        </Drawer>
    );
}

// Плитка заявки — как плитка парка: машина, вид и номер из её паспорта, что она сообщила, действия внизу
function RequestTile({ r, sel, busy, canBind, onOpen, onReject }:
    { r: ApiRequest; sel: boolean; busy: boolean; canBind: boolean; onOpen: (kind: 'create' | 'bind') => void; onReject: () => void }) {
    const id = r.identity.machine;
    const p = r.identity.position;
    return (
        <article className={`sm-rq ${r.online ? 'online' : 'offline'}${r.match ? ' is-dup' : ''}${sel ? ' is-sel' : ''}`}>
            <i className="art" style={{ backgroundImage: `url(${artOf(id.series, r.identity.profile?.id)})` }} />
            <div className="sm-rq-h">
                <span className="when"><i className={`sm-link ${r.online ? 'on' : 'off'}`} />{r.online ? 'на связи' : `была ${ago(r.last_seen_at)}`} · впервые {when(r.first_seen_at)}</span>
                {id.series && id.serial ? <b>{id.series}<span className="no">№ {id.serial}</span></b> : <b>{r.name}</b>}
                <small>{id.series && id.serial ? `вид и номер — из паспорта машины${id.imei ? `, IMEI ${id.imei}` : ''}` : machineLine(r)}</small>
            </div>
            <dl className="sm-facts">
                <div><dt>Положение</dt><dd>{p ? <span className="num">{crd(p.lat)}, {crd(p.lon)}</span> : <span className="muted">{r.identity.position_note || 'не пришло'}</span>}</dd></div>
                <div><dt>Профиль</dt><dd>{r.identity.profile ? profileText(r.identity.profile) : <span className="muted">нет</span>}</dd></div>
                <div><dt>Состав</dt><dd>{composition(r).join(' · ')}</dd></div>
                <div><dt>Ключ · адрес</dt><dd className="num" title={r.key_fp}>{r.key_fp.slice(0, 15)}… <span className="muted">{r.ip}</span></dd></div>
            </dl>
            {r.match ? <div className="sm-rq-dup"><Icon name="warn" size={15} /><span>Карточка <b>«{r.match.name}»</b> с таким видом и номером уже есть.
                Если машину переустановили — привяжите заявку к ней, ключ заменится.</span></div> : null}
            <Expiry r={r} />
            <footer className="sm-rq-f">
                {r.match ? <>
                    <button className="btn btn--sm btn--acc" onClick={() => onOpen('bind')}>Привязать к карточке</button>
                    <button className="btn btn--sm" onClick={() => onOpen('create')}>Новая карточка</button>
                </> : <>
                    <button className="btn btn--sm btn--acc" onClick={() => onOpen('create')}>Завести карточку</button>
                    <button className="btn btn--sm" disabled={!canBind} onClick={() => onOpen('bind')}>Привязать</button>
                </>}
                <span className="spacer" />
                <button className="btn btn--sm btn--ghost" disabled={busy} onClick={onReject}>Отклонить</button>
            </footer>
        </article>
    );
}

export function Requests() {
    const { requests, machines, requestsLoaded, requestsError, requestsStale, updatedAt, reload } = useFleet();
    const toast = useToast();
    const navigate = useNavigate();
    const screen = useAlive();
    const [open, setOpen] = useState<{ id: number; key: string; kind: 'create' | 'bind' } | null>(null);
    const [now, setNow] = useState(Date.now());
    // Действия над заявками: одно на заявку, пока сервер не ответил
    const [busy, setBusy] = useState<Set<number>>(new Set());
    // Карточка заведена или привязана: экран открывает её, если оператор всё ещё на нём
    const done = (machineId: number) => { if (screen.current) navigate(`/machines/${machineId}`); };
    const phone = usePhone();
    const waiting = requests.filter(r => r.state === 'wait');
    const rejected = requests.filter(r => r.state === 'rejected');
    // Тревоги второго соединения ключа за сутки — с сервера отбором по виду и времени; одно чтение за раз, обновляются с парком
    const alertsLoad = useSerialLoad('alerts', () => api<{ items: AuditItem[] }>(`/audit?action=key_duplicate&since=${Date.now() - ALERT_MS}&limit=20`).then(body => body.items),
        `${updatedAt}:${requests.length}`);
    const alerts = alertsLoad.data ?? [];
    // Тревоги свёрнуты: настоящий дубль ключа редок, строка с числом видна всегда
    const [alertsOpen, setAlertsOpen] = useState(false);
    // Срок показа тревоги проверяется и без новых событий
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 60_000);
        return () => window.clearInterval(timer);
    }, []);
    const act = async (r: ApiRequest, path: '' | '/reject' | '/restore') => {
        if (busy.has(r.id)) return;
        setBusy(prev => new Set(prev).add(r.id));
        try {
            // Ключ и раздел заявки, которые видел администратор: устаревший экран не решит чужую или уже решённую заявку
            if (path) await api(`/requests/${r.id}${path}`, { method: 'POST', json: { key_fp: r.key_fp } });
            else await api(`/requests/${r.id}?key_fp=${encodeURIComponent(r.key_fp)}&state=${r.state}`, { method: 'DELETE' });
            await reload();
        } catch (err) {
            toast('Не получилось', reason(err), 'err');
        } finally {
            setBusy(prev => { const next = new Set(prev); next.delete(r.id); return next; });
        }
    };
    // Открытая шторка — только пока заявка та же (номер и ключ) и всё ещё ждёт решения
    const current = requests.find(r => r.id === open?.id && r.key_fp === open?.key && r.state === 'wait');
    useEffect(() => {
        if (open && requestsLoaded && !current) setOpen(null);
    }, [open, current, requestsLoaded]);
    const tile = (r: ApiRequest, close?: () => void) => (
        <RequestTile key={r.id} r={r} sel={open?.id === r.id} busy={busy.has(r.id)} canBind={!!machines.length}
            onOpen={kind => { close?.(); setOpen({ id: r.id, key: r.key_fp, kind }); }}
            onReject={() => { close?.(); void act(r, '/reject'); }} />
    );
    const shownAlerts = alerts.filter(a => now - a.at < ALERT_MS);
    let body;
    if (!requestsLoaded) {
        body = requestsError
            ? <div className="empty"><Icon name="warn" size={34} /><b>Заявки не загрузились</b><p>Сервер не ответил: {requestsError}.</p><button className="btn" onClick={() => void reload()}>Повторить</button></div>
            : <div className="sm-panel"><div style={{ padding: 16 }}><div className="skel" style={{ width: '60%' }} /></div></div>;
    } else if (!waiting.length && !rejected.length) body = (
        <div className="empty"><Icon name="link" size={34} /><b>Заявок нет</b>
            <p>Машина появится здесь сама, когда её мастер подключится к серверу. На машине для этого ничего делать не нужно.</p>
        </div>
    );
    else if (phone) body = <PhoneRequests waiting={waiting} rejected={rejected} render={tile}
        restore={r => void act(r, '/restore')} remove={r => void act(r, '')} />;
    else body = (
        <>
            {waiting.length ? <>
                <h2 className="sm-h2">Ждут карточки <span className="n">{waiting.length}</span>
                    <small>{waiting.filter(r => r.online).length} на связи · после 3 суток без связи заявки исчезают</small></h2>
                <div className="sm-rq-grid">{waiting.map(r => tile(r))}</div>
            </> : null}
            {rejected.length ? (
                <section className="sm-cp">
                    <div className="sm-cp-h"><h3>Отклонённые</h3><span className="end">{rejected.length}</span></div>
                    <p className="sm-cp-d">Машине отвечают «доступ отключён». После удаления следующее подключение создаст новую заявку.</p>
                    <div className="sm-cp-b">
                        <div className="sm-rq-list">
                            {rejected.map(r => (
                                <div key={r.id}>
                                    <span><b>{r.name}</b><small>{machineLine(r)}</small></span>
                                    <span className="num" title={r.key_fp}>{r.key_fp.slice(0, 15)}…{r.key_fp.slice(-8)}<small>{r.ip}</small></span>
                                    <span className="muted">Нет связи · {ago(r.last_seen_at)}<Expiry r={r} /></span>
                                    <span className="acts">
                                        <button className="btn btn--sm" disabled={busy.has(r.id)} onClick={() => void act(r, '/restore')}>Вернуть в заявки</button>
                                        <button className="btn btn--sm btn--ghost" disabled={busy.has(r.id)} onClick={() => void act(r, '')}>Удалить</button>
                                    </span>
                                </div>
                            ))}
                        </div>
                    </div>
                </section>
            ) : null}
        </>
    );
    return (
        <section className="screen">
            <div className={`sm-with-drawer${current ? ' has-dr' : ''}`}>
                <div className={`sm-scroll${(requestsError && requestsLoaded) || requestsStale ? ' sm-stale' : ''}`}>
                    <div className="sm-cpage">
                        {(requestsError && requestsLoaded) || requestsStale ? (
                            <div className="banner is-err"><Icon name="warn" size={15} />
                                {requestsError ? 'Список заявок не обновился.' : 'Обновления с сервера не приходят, список может быть устаревшим.'}
                                <button className="btn btn--sm" onClick={() => void reload()}>Повторить</button></div>
                        ) : null}
                        {alertsLoad.error ? <div className="banner is-err"><Icon name="warn" size={15} />Тревоги второго соединения ключа не загрузились.</div> : null}
                        {shownAlerts.length ? (
                            <section className="sm-attn">
                                <h2><button className="sm-attn-toggle" aria-expanded={alertsOpen} onClick={() => setAlertsOpen(v => !v)}>
                                    Второе соединение ключа за сутки <span className="n">{shownAlerts.length}</span><Icon name="chev" size={14} className="ico chev" /></button></h2>
                                {alertsOpen ? shownAlerts.map(a => (
                                    <div key={a.id} className="sm-item is-warn">
                                        <span className="orb"><Icon name="warn" size={15} /></span>
                                        <div className="t"><b>{a.details.name ? `Ключ карточки «${String(a.details.name)}» пришёл во втором соединении` : 'Ключ пришёл во втором соединении'}</b>
                                            <small>Второе соединение с {String(a.details.ip ?? 'неизвестного адреса')} отклонено {when(a.at)}: первое в это время отвечало. Если повторяется — возможно, образ машины скопирован на другую плату.</small></div>
                                        {a.machine_id ? <button className="btn btn--sm" onClick={() => navigate(`/machines/${a.machine_id}`)}>Карточка</button> : null}
                                    </div>
                                )) : null}
                            </section>
                        ) : null}
                        {body}
                    </div>
                </div>
                {current && open?.kind === 'create' ? <CreateDrawer key={current.id} r={current} onClose={() => setOpen(null)} onDone={done} /> : null}
                {current && open?.kind === 'bind' ? <BindDrawer key={current.id} r={current} machines={machines} onClose={() => setOpen(null)} onDone={done} /> : null}
            </div>
        </section>
    );
}
