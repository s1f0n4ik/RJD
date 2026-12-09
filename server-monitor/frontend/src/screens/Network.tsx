import { useCallback, useEffect, useState } from 'react';
import { Icon } from '@rjd/app/Icons';
import { Switch } from '@rjd/app/Modal';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError } from '../api';
import { useAlive } from './parts';

type Kind = 'agents' | 'turn';

interface NetRow {
    address: string;
    source: 'auto' | 'manual';
    excluded: boolean;
}

interface NetList {
    rows: NetRow[];
    port: number;
    max: number;
}

type NetView = Record<Kind, NetList>;

// Строка формы: номер — только для React, на сервер не уходит
interface FormRow extends NetRow {
    id: number;
}

const KINDS: Kind[] = ['agents', 'turn'];
const TEXT: Record<Kind, { title: string; desc: string; what: string }> = {
    agents: {
        title: 'Адреса для машин',
        desc: 'Куда подключаются агенты машин. Сервер сообщает список машинам на связи, машина пробует адреса по порядку. '
            + 'Новые адреса машина ставит после уже известных; порядок известных ей адресов меняют в настройках машины.',
        what: 'для машин',
    },
    turn: {
        title: 'Адреса TURN',
        desc: 'Через них идёт видео при удалённом входе: браузер и платы машин получают эти адреса coturn сервера. '
            + 'Выше — предпочтительнее. Публичный адрес ставьте выше корпоративного, если машины и операторы снаружи.',
        what: 'TURN',
    },
};
// Хост или IP, порт по желанию; IPv6 — в квадратных скобках, если с портом
const ADDRESS_RE = /^(\[[0-9a-fA-F:.]+\]|[0-9a-fA-F:]*:[0-9a-fA-F:.]+|[A-Za-z0-9.-]+)(:\d{1,5})?$/;

let nextId = 1;
const toForm = (view: NetView): Record<Kind, FormRow[]> => ({
    agents: view.agents.rows.map(row => ({ ...row, id: nextId++ })),
    turn: view.turn.rows.map(row => ({ ...row, id: nextId++ })),
});
const plain = (rows: FormRow[]): NetRow[] => rows.map(({ address, source, excluded }) => ({ address: address.trim(), source, excluded }));

function problemOf(kind: Kind, rows: FormRow[], max: number): string {
    if (rows.some(row => !row.address.trim())) return 'Впишите адрес или удалите пустую строку';
    const bad = rows.find(row => !ADDRESS_RE.test(row.address.trim()));
    if (bad) return `Не адрес: ${bad.address.trim()}`;
    const seen = new Set<string>();
    for (const row of rows) {
        const key = row.address.trim().toLowerCase();
        if (seen.has(key)) return `Адрес повторяется: ${row.address.trim()}`;
        seen.add(key);
    }
    const on = rows.filter(row => !row.excluded).length;
    if (on > max) return `Включённых адресов ${TEXT[kind].what} — не больше ${max}`;
    if (rows.length && !on) return `Нужен хотя бы один включённый адрес ${TEXT[kind].what}`;
    return '';
}

function AddressList({ kind, list, rows, onChange }: { kind: Kind; list: NetList; rows: FormRow[]; onChange: (rows: FormRow[]) => void }) {
    const [focus, setFocus] = useState<number | null>(null);
    const move = (index: number, by: number) => {
        const next = [...rows];
        const [row] = next.splice(index, 1);
        next.splice(index + by, 0, row);
        onChange(next);
    };
    const patch = (id: number, part: Partial<NetRow>) => onChange(rows.map(row => (row.id === id ? { ...row, ...part } : row)));
    const add = () => {
        const id = nextId++;
        setFocus(id);
        onChange([...rows, { id, address: '', source: 'manual', excluded: false }]);
    };
    const on = rows.filter(row => !row.excluded).length;
    return (
        <section className="sm-cp">
            <div className="sm-cp-h"><h3>{TEXT[kind].title}</h3><span className="end">включено {on} из {list.max} возможных</span></div>
            <p className="sm-cp-d">{TEXT[kind].desc}</p>
            <div className="sm-cp-b">
                <table className="sm-utab sm-net">
                    <colgroup><col style={{ width: 44 }} /><col /><col style={{ width: 150 }} /><col style={{ width: 64 }} /><col style={{ width: 112 }} /></colgroup>
                    <thead><tr><th>№</th><th>Адрес</th><th>Источник</th><th>Вкл.</th><th /></tr></thead>
                    <tbody>
                        {!rows.length ? <tr><td colSpan={5} className="muted">Сервер не знает своих адресов — добавьте адрес</td></tr> : rows.map((row, index) => (
                            <tr key={row.id} className={row.excluded ? 'is-off' : ''}>
                                <td className="num muted">{index + 1}</td>
                                <td>{row.source === 'manual'
                                    ? <input className="inp mono sm-net-in" value={row.address} maxLength={260} autoFocus={focus === row.id}
                                        placeholder={`хост или хост:порт (порт ${list.port})`}
                                        aria-label="Адрес" onChange={e => patch(row.id, { address: e.target.value })} />
                                    : <span className="mono">{row.address}</span>}</td>
                                <td><span className={`tag${row.source === 'auto' ? '' : ' is-acc'}`}>{row.source === 'auto' ? 'найден сервером' : 'добавлен'}</span></td>
                                <td><Switch on={!row.excluded} onToggle={next => patch(row.id, { excluded: !next })}>{null}</Switch></td>
                                <td className="sm-net-acts">
                                    <button className="icon-btn" aria-label="Выше" data-tip="Выше — приоритетнее" disabled={index === 0} onClick={() => move(index, -1)}><Icon name="chev" size={14} className="ico sm-net-up" /></button>
                                    <button className="icon-btn" aria-label="Ниже" disabled={index === rows.length - 1} onClick={() => move(index, 1)}><Icon name="chev" size={14} className="ico sm-net-down" /></button>
                                    {row.source === 'manual'
                                        ? <button className="icon-btn" aria-label="Удалить адрес" onClick={() => onChange(rows.filter(other => other.id !== row.id))}><Icon name="trash" size={14} /></button>
                                        : <span className="sm-net-gap" />}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            <div className="sm-cp-f">
                <button className="btn btn--sm" onClick={add}><Icon name="plus" size={14} />Добавить адрес</button>
                <span className="muted">Без порта — {list.port}. Найденный сервером адрес нельзя удалить, только выключить.</span>
            </div>
        </section>
    );
}

export function Network() {
    const toast = useToast();
    const alive = useAlive();
    const [view, setView] = useState<NetView | null>(null);
    const [form, setForm] = useState<Record<Kind, FormRow[]> | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);
    const load = useCallback(() => {
        setFailed(false);
        api<NetView>('/network').then(body => { setView(body); setForm(toForm(body)); }, () => setFailed(true));
    }, []);
    useEffect(load, [load]);
    const dirty = !!view && !!form && KINDS.some(kind => JSON.stringify(plain(form[kind])) !== JSON.stringify(view[kind].rows));
    const problem = view && form ? KINDS.map(kind => problemOf(kind, form[kind], view[kind].max)).find(Boolean) ?? '' : '';
    const save = async () => {
        if (!form) return;
        setBusy(true);
        try {
            const body = await api<NetView>('/network', { method: 'PUT', json: { agents: plain(form.agents), turn: plain(form.turn) } });
            if (!alive.current) return;
            setView(body);
            setForm(toForm(body));
            toast('Сохранено', 'Машины на связи получат новые адреса в течение нескольких секунд', 'ok');
        } catch (err) {
            toast('Не сохранено', err instanceof ApiError ? err.detail : 'Сервер не ответил', 'err');
        } finally {
            if (alive.current) setBusy(false);
        }
    };
    let body;
    if (!view || !form) {
        body = failed
            ? <div className="empty"><Icon name="warn" size={34} /><b>Настройки сети не загрузились</b><button className="btn" onClick={load}>Повторить</button></div>
            : <div className="sm-panel"><div style={{ padding: 16 }}><div className="skel" style={{ width: '60%' }} /></div></div>;
    } else {
        body = KINDS.map(kind => (
            <AddressList key={kind} kind={kind} list={view[kind]} rows={form[kind]} onChange={rows => setForm(prev => (prev ? { ...prev, [kind]: rows } : prev))} />
        ));
    }
    return (
        <section className="screen">
            <div className="sm-scroll">
                <div className="sm-cpage">
                    <div className="sm-net-bar">
                        <h2 className="sm-h2">Адреса сервера<small>какие адреса и в каком порядке сервер сообщает машинам и браузерам</small></h2>
                        <span className="spacer" />
                        {problem && dirty ? <span className="sm-warn sm-net-problem">{problem}</span> : null}
                        <button className="btn btn--sm btn--ghost" disabled={!dirty || busy} onClick={() => view && setForm(toForm(view))}>Отменить</button>
                        <button className="btn btn--sm btn--acc" disabled={!dirty || busy || !!problem} onClick={() => void save()}>Сохранить</button>
                    </div>
                    {body}
                </div>
            </div>
        </section>
    );
}
