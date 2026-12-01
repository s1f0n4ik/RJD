import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError } from '../api';
import { useFleet } from '../fleet';
import { crd, DAY, dotTone, dur, plural, profileText, when, type ApiRequest, type AuditItem, type Machine } from '../model';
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

function Pos({ r }: { r: ApiRequest }) {
    const p = r.identity.position;
    if (!p) return <span className="two"><span className="sm-warn">не пришло</span><small>{r.identity.position_note || 'положения нет'}</small></span>;
    return <span className="two"><span className="num">{crd(p.lat)}, {crd(p.lon)}</span><small>{p.valid ? 'GPS' : 'устарело'}</small></span>;
}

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

export function Requests() {
    const { requests, machines, requestsLoaded, requestsError, requestsStale, updatedAt, reload } = useFleet();
    const toast = useToast();
    const navigate = useNavigate();
    const screen = useAlive();
    const [open, setOpen] = useState<{ id: number; key: string; kind: 'create' | 'bind' } | null>(null);
    const [now, setNow] = useState(Date.now());
    // Действия над строками: одно на заявку, пока сервер не ответил
    const [busy, setBusy] = useState<Set<number>>(new Set());
    // Карточка заведена или привязана: экран открывает её, если оператор всё ещё на нём
    const done = (machineId: number) => { if (screen.current) navigate(`/machines/${machineId}`); };
    const waiting = requests.filter(r => r.state === 'wait');
    const rejected = requests.filter(r => r.state === 'rejected');
    // Тревоги второго соединения ключа за сутки — с сервера отбором по виду и времени; одно чтение за раз, обновляются с парком
    const alertsLoad = useSerialLoad('alerts', () => api<{ items: AuditItem[] }>(`/audit?action=key_duplicate&since=${Date.now() - ALERT_MS}&limit=20`).then(body => body.items),
        `${updatedAt}:${requests.length}`);
    const alerts = alertsLoad.data ?? [];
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
    else body = (
        <>
            {waiting.length ? (
                <div className="sm-panel">
                    <div className="sm-panel-h"><h3>Ждут карточки</h3><span className="sm-count">{waiting.length}</span><span className="end">Машины подключились сами. Вид и номер — из их карточки</span></div>
                    <table className="tab sm-tab">
                        <thead><tr><th>Машина</th><th>Положение</th><th className="c-hide">Профиль</th><th className="c-hide">Ключ, адрес</th><th>Последний раз</th><th className="c-hide" /></tr></thead>
                        <tbody>
                            {waiting.map(r => (
                                <tr key={r.id} className={open?.id === r.id ? 'is-sel' : ''}>
                                    <td>
                                        <span className="two">
                                            {r.match
                                                ? <b className="sm-rq-nm is-dup" tabIndex={0} data-tip={`Карточка с таким видом и номером уже есть: «${r.match.name}». Возможно, машину переустановили`}><Icon name="warn" size={14} />{r.name}</b>
                                                : <b className="sm-rq-nm">{r.name}</b>}
                                            <small className="seps"><span>{machineLine(r)}</span>{r.online ? <span className="sm-ok">на связи</span> : null}</small>
                                        </span>
                                    </td>
                                    <td><Pos r={r} /></td>
                                    <td className="c-hide"><span className="two"><span>{r.identity.profile ? profileText(r.identity.profile) : '—'}</span><small className="seps">{composition(r).map(p => <span key={p}>{p}</span>)}</small></span></td>
                                    <td className="c-hide"><span className="two"><span className="sm-fp">{r.key_fp.slice(0, 15)}…{r.key_fp.slice(-8)}</span><small className="num">{r.ip}</small></span></td>
                                    <td><span className="two"><span>{ago(r.last_seen_at)}</span><small>впервые {new Date(r.first_seen_at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</small></span></td>
                                    <td className="c-hide">
                                        <span className="acts">
                                            {r.match ? <>
                                                <button className="btn btn--sm btn--acc" onClick={() => setOpen({ id: r.id, key: r.key_fp, kind: 'bind' })}>Привязать</button>
                                                <button className="btn btn--sm" onClick={() => setOpen({ id: r.id, key: r.key_fp, kind: 'create' })}>Новая карточка</button>
                                            </> : <>
                                                <button className="btn btn--sm btn--acc" onClick={() => setOpen({ id: r.id, key: r.key_fp, kind: 'create' })}>Завести карточку</button>
                                                <button className="btn btn--sm" disabled={!machines.length} onClick={() => setOpen({ id: r.id, key: r.key_fp, kind: 'bind' })}>Привязать</button>
                                            </>}
                                            <button className="btn btn--sm btn--ghost" disabled={busy.has(r.id)} onClick={() => void act(r, '/reject')}>Отклонить</button>
                                        </span>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : null}
            {rejected.length ? (
                <div className="sm-panel" style={{ marginTop: 14 }}>
                    <div className="sm-panel-h"><h3>Отклонённые</h3><span className="sm-count">{rejected.length}</span><span className="end">Машине отвечают «доступ отключён»</span></div>
                    <table className="tab sm-tab">
                        <tbody>
                            {rejected.map(r => (
                                <tr key={r.id}>
                                    <td><span className="two"><b className="sm-rq-nm">{r.name}</b><small>{machineLine(r)}</small></span></td>
                                    <td><span className="two"><span className="sm-fp">{r.key_fp.slice(0, 15)}…{r.key_fp.slice(-8)}</span><small className="num">{r.ip}</small></span></td>
                                    <td>{ago(r.last_seen_at)}</td>
                                    <td><span className="acts">
                                        <button className="btn btn--sm" disabled={busy.has(r.id)} onClick={() => void act(r, '/restore')}>Вернуть в заявки</button>
                                        <button className="btn btn--sm btn--ghost" disabled={busy.has(r.id)} onClick={() => void act(r, '')}>Удалить</button>
                                    </span></td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : null}
        </>
    );
    return (
        <section className="screen">
            <div className={`sm-with-drawer${current ? ' has-dr' : ''}`}>
                <div className={`sm-scroll${(requestsError && requestsLoaded) || requestsStale ? ' sm-stale' : ''}`}>
                    {(requestsError && requestsLoaded) || requestsStale ? (
                        <div className="banner is-err" style={{ marginBottom: 14 }}><Icon name="warn" size={15} />
                            {requestsError ? 'Список заявок не обновился.' : 'Обновления с сервера не приходят, список может быть устаревшим.'}
                            <button className="btn btn--sm" onClick={() => void reload()}>Повторить</button></div>
                    ) : null}
                    {alertsLoad.error ? (
                        <div className="banner is-err" style={{ marginBottom: 14 }}><Icon name="warn" size={15} />Тревоги второго соединения ключа не загрузились.</div>
                    ) : null}
                    {shownAlerts.length ? (
                        <div className="sm-alerts">
                            {shownAlerts.slice(0, 3).map(a => (
                                <div key={a.id} className="banner is-err">
                                    <Icon name="warn" size={15} />
                                    <span className="bt">
                                        <b>{a.details.name ? `Ключ карточки «${String(a.details.name)}» пришёл во втором соединении` : 'Ключ пришёл во втором соединении'}</b>
                                        <span>Второе соединение с {String(a.details.ip ?? 'неизвестного адреса')} отклонено {when(a.at)}. Первое не тронуто. Возможно, образ машины скопирован на другую плату.</span>
                                    </span>
                                    {a.machine_id ? <button className="btn btn--sm" onClick={() => navigate(`/machines/${a.machine_id}`)}>Карточка</button> : null}
                                </div>
                            ))}
                        </div>
                    ) : null}
                    {body}
                </div>
                {current && open?.kind === 'create' ? <CreateDrawer key={current.id} r={current} onClose={() => setOpen(null)} onDone={done} /> : null}
                {current && open?.kind === 'bind' ? <BindDrawer key={current.id} r={current} machines={machines} onClose={() => setOpen(null)} onDone={done} /> : null}
            </div>
        </section>
    );
}
