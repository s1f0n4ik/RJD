import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@rjd/app/Icons';
import { Modal } from '@rjd/app/Modal';
import { Select } from '@rjd/app/Select';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError, type Admin } from '../api';
import { auditMachine, auditText } from '../audit-text';
import { useFleet } from '../fleet';
import { date, when, type AuditItem } from '../model';
import { Pop, useAlive } from './parts';

type AdminRow = Admin;

const PASSWORD_MIN = 12;
const LOGIN_RE = /^[A-Za-z0-9._@-]{1,64}$/;
const PAGE = 100;

const errorText = (err: unknown) => {
    if (!(err instanceof ApiError)) return 'Сервер не ответил';
    const known: Record<string, string> = {
        'Login already exists': 'Такой логин уже есть',
        'Cannot disable the last active admin': 'Нельзя отключить последнего действующего администратора',
        'Cannot delete the last active admin': 'Нельзя удалить последнего действующего администратора',
        'Cannot disable yourself': 'Себя отключить нельзя',
        'Cannot delete yourself': 'Себя удалить нельзя',
        'Admin not found': 'Учётную запись уже удалили или заменили — список обновлён',
    };
    return known[err.detail] ?? err.detail;
};

// Форма администратора: новый (логин, имя, пароль) или смена имени либо пароля
function AdminModal({ kind, row, onClose, onDone }: { kind: 'new' | 'name' | 'password'; row?: AdminRow; onClose: () => void; onDone: () => void }) {
    const toast = useToast();
    const alive = useAlive();
    const [login, setLogin] = useState('');
    const [name, setName] = useState(row?.name ?? '');
    const [password, setPassword] = useState('');
    const [again, setAgain] = useState('');
    // Пароль того, кто действует: новая учётная запись и новый пароль — тоже вход на сервер
    const [confirm, setConfirm] = useState('');
    const [confirmError, setConfirmError] = useState('');
    const [busy, setBusy] = useState(false);
    const needPassword = kind !== 'name';
    const problem = kind === 'new' && !LOGIN_RE.test(login.trim()) ? 'login'
        : needPassword && password.length < PASSWORD_MIN ? 'short' : needPassword && password !== again ? 'again'
            : needPassword && !confirm ? 'confirm' : '';
    const submit = async () => {
        setBusy(true);
        setConfirmError('');
        try {
            // Номер записи может перейти к другой после удаления: сервер сверяет и время её создания
            if (kind === 'new') await api('/admins', { method: 'POST', json: { login: login.trim(), name: name.trim(), password, confirm } });
            else await api(`/admins/${row!.id}`, { method: 'PATCH', json: { created_at: row!.created_at, ...(kind === 'name' ? { name: name.trim() } : { password, confirm }) } });
            onDone();
        } catch (err) {
            if (err instanceof ApiError && err.status === 403 && err.detail === 'wrong') setConfirmError('Неверный пароль');
            else if (err instanceof ApiError && err.status === 429) setConfirmError(`Слишком много попыток. Повторите через ${Number(err.body.retry_after) || 60} с`);
            else toast(kind === 'new' ? 'Администратор не добавлен' : 'Не сохранено', errorText(err), 'err');
            if (alive.current) setBusy(false);
        }
    };
    const title = kind === 'new' ? 'Новый администратор' : kind === 'name' ? `Имя: ${row!.login}` : `Новый пароль: ${row!.login}`;
    return (
        <Modal title={title} onClose={onClose} className="sm-admin-modal"
            footer={<><button className="btn btn--ghost spacer" onClick={onClose}>Отмена</button>
                <button className="btn btn--acc" disabled={busy || !!problem} onClick={() => void submit()}>{kind === 'new' ? 'Добавить' : 'Сохранить'}</button></>}>
            <form className="modal-b sm-form" onSubmit={e => { e.preventDefault(); if (!problem) void submit(); }}>
                {kind === 'new' ? (
                    <div className="sm-f"><label htmlFor="adm-login">Логин <i>*</i></label><input id="adm-login" className="inp mono" autoFocus value={login} maxLength={64} autoComplete="off" onChange={e => setLogin(e.target.value)} />
                        <span className="hint">Латиница, цифры и . _ @ -</span></div>
                ) : null}
                {kind !== 'password' ? <div className="sm-f"><label htmlFor="adm-name">Имя</label><input id="adm-name" className="inp" value={name} maxLength={120} autoFocus={kind === 'name'} onChange={e => setName(e.target.value)} /></div> : null}
                {needPassword ? <>
                    <div className="sm-f"><label htmlFor="adm-pass">Пароль <i>*</i></label><input id="adm-pass" className="inp" type="password" value={password} autoComplete="new-password" autoFocus={kind === 'password'} onChange={e => setPassword(e.target.value)} />
                        <span className={`hint${problem === 'short' && password ? ' sm-warn' : ''}`}>Не короче {PASSWORD_MIN} символов</span></div>
                    <div className="sm-f"><label htmlFor="adm-again">Повтор пароля <i>*</i></label><input id="adm-again" className="inp" type="password" value={again} autoComplete="new-password" onChange={e => setAgain(e.target.value)} />
                        {problem === 'again' && again ? <span className="hint sm-warn">Пароли не совпадают</span> : null}</div>
                    {kind === 'password' ? <p className="hint">Все сессии этого администратора закроются.</p> : null}
                    <div className="sm-f"><label htmlFor="adm-confirm">Ваш пароль <i>*</i></label><input id="adm-confirm" className="inp" type="password" value={confirm} autoComplete="current-password" onChange={e => { setConfirm(e.target.value); setConfirmError(''); }} />
                        {confirmError ? <span className="hint sm-err">{confirmError}</span> : <span className="hint">Подтверждение того, кто вносит изменение</span>}</div>
                </> : null}
            </form>
        </Modal>
    );
}

function AdminsPanel({ me, onChanged }: { me: Admin; onChanged: () => void }) {
    const toast = useToast();
    const [rows, setRows] = useState<AdminRow[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [acting, setActing] = useState(false);
    const [menu, setMenu] = useState<{ row: AdminRow; el: HTMLElement } | null>(null);
    const [form, setForm] = useState<{ kind: 'new' | 'name' | 'password'; row?: AdminRow } | null>(null);
    // Чтения списка по номерам: старый ответ не возвращает прежние строки
    const seq = useRef(0);
    const [removing, setRemoving] = useState<AdminRow | null>(null);
    const load = useCallback(() => {
        // Ошибка чтения не превращается в пустой список: остаётся последняя выдача и предложение повторить
        const mine = ++seq.current;
        api<{ admins: AdminRow[] }>('/admins')
            .then(body => { if (mine === seq.current) { setRows(body.admins); setFailed(false); } })
            .catch(() => { if (mine === seq.current) setFailed(true); });
    }, []);
    useEffect(load, [load]);
    const changed = () => { load(); onChanged(); };
    const act = async (row: AdminRow, json: Record<string, unknown> | null) => {
        if (acting) return;
        setActing(true);
        try {
            await api(json ? `/admins/${row.id}` : `/admins/${row.id}?created_at=${row.created_at}`,
                json ? { method: 'PATCH', json: { created_at: row.created_at, ...json } } : { method: 'DELETE' });
        } catch (err) {
            toast('Не получилось', errorText(err), 'err');
        } finally {
            setActing(false);
            changed();
        }
    };
    return (
        <section className="sm-panel">
            <div className="sm-panel-h"><h3>Администраторы</h3><span className="sm-count">{rows?.length ?? ''}</span><span className="spacer" />
                {failed ? <button className="btn btn--sm btn--ghost sm-warn" onClick={load}><Icon name="warn" size={14} />Не обновился, повторить</button> : null}
                <button className="btn btn--sm" onClick={() => setForm({ kind: 'new' })}><Icon name="plus" size={14} />Добавить</button></div>
            <table className="tab">
                <thead><tr><th>Логин</th><th>Имя</th><th>Последний вход</th><th>Создан</th><th /></tr></thead>
                <tbody>
                    {rows === null ? <tr><td colSpan={5}>{failed ? <span className="muted">Список не загрузился</span> : <div className="skel" style={{ width: '60%' }} />}</td></tr> : rows.map(row => (
                        <tr key={row.id} className={row.disabled ? 'muted' : ''}>
                            <td className="nm">{row.login}{row.id === me.id ? <span className="tag is-acc" style={{ marginLeft: 8 }}>вы</span> : null}{row.disabled ? <span className="tag" style={{ marginLeft: 8 }}>отключён</span> : null}</td>
                            <td>{row.name || <span className="muted">—</span>}</td>
                            <td>{row.id === me.id ? 'сейчас' : row.last_login_at ? when(row.last_login_at) : <span className="muted">не входил</span>}</td>
                            <td>{date(row.created_at)}</td>
                            <td><button className="icon-btn" aria-label="Действия" onClick={e => setMenu({ row, el: e.currentTarget })}><Icon name="dots" size={15} /></button></td>
                        </tr>
                    ))}
                </tbody>
            </table>
            {menu ? (
                <Pop anchor={menu.el} onClose={() => setMenu(null)}>
                    <button onClick={() => setForm({ kind: 'name', row: menu.row })}><Icon name="pen" size={14} />Изменить имя</button>
                    <button onClick={() => setForm({ kind: 'password', row: menu.row })}><Icon name="lock" size={14} />Сменить пароль</button>
                    {menu.row.id !== me.id ? <>
                        <button onClick={() => void act(menu.row, { disabled: !menu.row.disabled })}><Icon name="lock" size={14} />{menu.row.disabled ? 'Включить' : 'Отключить'}</button>
                        <div className="sep" />
                        <button className="is-err" onClick={() => setRemoving(menu.row)}><Icon name="trash" size={14} />Удалить</button>
                    </> : null}
                </Pop>
            ) : null}
            {form ? <AdminModal kind={form.kind} row={form.row} onClose={() => setForm(null)}
                onDone={() => { const mine = form; setForm(cur => (cur === mine ? null : cur)); changed(); }} /> : null}
            {removing ? (
                <Modal title={`Удалить администратора ${removing.login}?`} onClose={() => setRemoving(null)}
                    footer={<><button className="btn btn--ghost spacer" onClick={() => setRemoving(null)}>Отмена</button>
                        <button className="btn btn--err" onClick={() => { const row = removing; setRemoving(null); void act(row, null); }}>Удалить</button></>}>
                    <div className="modal-b"><p className="modal-text" style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>Его сессии закроются. Записи журнала действий останутся.</p></div>
                </Modal>
            ) : null}
        </section>
    );
}

function AuditPanel({ refresh }: { refresh: number }) {
    const { machines } = useFleet();
    const [machine, setMachine] = useState('');
    const [items, setItems] = useState<AuditItem[] | null>(null);
    const [more, setMore] = useState(false);
    const [failed, setFailed] = useState(false);
    const names = useMemo(() => new Map(machines.map(m => [m.id, m.name])), [machines]);
    // Поколение выборки: ответ другой выборки (смена фильтра, обновление) не смешивается с текущей
    const generation = useRef(0);
    const loading = useRef<{ generation: number; cursor: number } | null>(null);
    const load = useCallback(async (before?: number) => {
        const mine = before ? generation.current : ++generation.current;
        const cursor = before ?? 0;
        if (before && loading.current?.generation === mine && loading.current.cursor === cursor) return;
        const lock = { generation: mine, cursor };
        loading.current = lock;
        const query = new URLSearchParams({ limit: String(PAGE) });
        if (machine) query.set('machine', machine);
        if (before) query.set('before', String(before));
        try {
            const body = await api<{ items: AuditItem[] }>(`/audit?${query}`);
            if (mine !== generation.current) return;
            setItems(prev => (before && prev ? [...prev, ...body.items] : body.items));
            setMore(body.items.length === PAGE);
            setFailed(false);
        } catch {
            if (mine !== generation.current) return;
            setFailed(true);
            if (!before) setMore(false);
        } finally {
            if (loading.current === lock) loading.current = null;
        }
    }, [machine]);
    // Смена выборки — заново с пустого списка; обновление той же выборки — прежние строки до успешной замены
    useEffect(() => { setItems(null); setMore(false); }, [machine]);
    useEffect(() => { void load(); }, [load, refresh]);
    const options = [{ value: '', label: 'все' }, ...machines.map(m => ({ value: String(m.id), label: m.name }))];
    return (
        <section className="sm-panel">
            <div className="sm-panel-h"><h3>Журнал действий</h3><span className="spacer" />
                {failed ? <button className="btn btn--sm btn--ghost sm-warn" onClick={() => void load()}><Icon name="warn" size={14} />Не обновился, повторить</button> : null}
                <span className="muted" style={{ fontSize: 12 }}>Машина</span>
                <Select value={machine} options={options} onChange={setMachine} className="sm-audit-sel" /></div>
            <table className="tab">
                <thead><tr><th>Время</th><th>Кто</th><th>Действие</th><th>Машина</th></tr></thead>
                <tbody>
                    {items === null ? <tr><td colSpan={4}>{failed ? <span className="muted">Журнал не загрузился</span> : <div className="skel" style={{ width: '70%' }} />}</td></tr>
                        : !items.length ? <tr><td colSpan={4} className="muted">Записей нет</td></tr>
                            : items.map(a => (
                                <tr key={a.id}>
                                    <td className="src">{when(a.at)}</td>
                                    <td className={a.server ? 'muted' : 'nm'}>{a.actor}</td>
                                    <td>{auditText(a)}</td>
                                    <td>{auditMachine(a, names)}</td>
                                </tr>
                            ))}
                </tbody>
            </table>
            {more && items?.length ? <div style={{ padding: 10, textAlign: 'center' }}><button className="btn btn--sm btn--ghost" onClick={() => void load(items[items.length - 1].id)}>Показать ещё</button></div> : null}
        </section>
    );
}

export function Admins({ me }: { me: Admin }) {
    // Действие с администраторами обновляет и соседний журнал
    const [refresh, setRefresh] = useState(0);
    return (
        <section className="screen">
            <div className="sm-scroll">
                <div className="sm-two">
                    <AdminsPanel me={me} onChanged={() => setRefresh(n => n + 1)} />
                    <AuditPanel refresh={refresh} />
                </div>
            </div>
        </section>
    );
}
