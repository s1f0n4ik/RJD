import { useEffect, useMemo, useState } from 'react';
import { call, masterFirst, short, useJob, type Board, type Job, type Overview, type ProfileFile, type StationKey, type UsbInfo } from './api';
import { Banner, BlinkButton, Ico, JobPanel, Modal, Route, Select, boardLine } from './parts';
import { EmptyProfileNote, ProfilePicker, PlacesEditor, autoPlaces } from './profiles';

function BoardPicker({ boards, selected, master, onToggle, onMaster }: {
    boards: Board[]; selected: string[]; master: string; onToggle: (ip: string) => void; onMaster: (ip: string) => void;
}) {
    return <>{boards.map(b => {
        const sel = selected.includes(b.ip);
        const bad = !b.supported && b.model !== null;
        return <div key={b.ip} className={`nb ${sel ? 'is-sel' : ''} ${b.fresh ? 'is-new' : ''}`} role="button" tabIndex={0}
            onClick={() => onToggle(b.ip)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(b.ip); } }}>
            <span className="cbx" />
            <span className="t"><b>{b.ip}</b><span>{b.fresh ? 'только что · ' : ''}{boardLine(b)}{bad ? ' · модель не поддерживается' : ''}</span></span>
            {sel && master === b.ip && <span className="master-tag">мастер</span>}
            {sel && master !== b.ip && <button className="mk-master" onClick={e => { e.stopPropagation(); onMaster(b.ip); }}>сделать мастером</button>}
            <BlinkButton ip={b.ip} />
        </div>;
    })}</>;
}

function LegacyRows({ boards }: { boards: Board[] }) {
    const [job, setJob] = useState<string | null>(null);
    const view = useJob(job);
    return <>{boards.map(b => <div key={b.ip} className="nb is-legacy">
        <Ico name="lock" />
        <span className="t"><b>{b.ip}</b><span>версия {b.number || b.version}, старше 1.0.0 — только полная установка</span></span>
        <button className="btn btn--sm" onClick={async () => setJob((await call<Job>('/api/full', { ip: b.ip })).id)}>Поставить полный выпуск</button>
    </div>)}{view && <div style={{ marginTop: 10 }}><JobPanel job={view} onClose={() => setJob(null)} /></div>}</>;
}

export function FreshScreen({ overview, usb, onOpen, onBack, onAssembling }: {
    overview: Overview; usb: UsbInfo | null; onOpen: (master: string) => void; onBack?: () => void;
    // Окно сборки открыто: экран не уходит на изделие, пока сборка не кончится
    onAssembling: (active: boolean) => void;
}) {
    const boards = overview.new;
    const [selected, setSelected] = useState<string[]>([]);
    const [master, setMaster] = useState('');
    // Платы и мастер окна сборки — на момент открытия: получив роли, платы уходят из списка новых
    const [assemble, setAssembleState] = useState<{ boards: Board[]; master: string } | null>(null);
    const setAssemble = (open: boolean) => {
        setAssembleState(open ? { boards: boards.filter(b => selected.includes(b.ip)), master } : null);
        onAssembling(open);
    };
    useEffect(() => {
        setSelected(s => s.filter(ip => boards.some(b => b.ip === ip)));
    }, [boards]);
    const toggle = (ip: string) => {
        const next = selected.includes(ip) ? selected.filter(x => x !== ip) : [...selected, ip];
        setSelected(next);
        if (!next.includes(master)) setMaster(next[0] || '');
    };
    const scanning = overview.scan.scanning && overview.scan.scanned_at === 0;
    const n = selected.length;
    const hasMaster = selected.includes(master) && boards.some(b => b.ip === master);
    return <div className="ia-main"><div className="fresh">
        <div className="ia-head">
            {onBack && <button className="btn btn--sm" onClick={onBack}><Ico name="back" />Все изделия</button>}
            <h2>{onBack ? 'Сборка нового изделия' : 'Платы на стенде'}</h2>
            {overview.scan.scanning && <><span className="spin" /><span className="muted">обхожу {overview.scan.progress[0]} из {overview.scan.progress[1]} адресов</span></>}</div>
        <p className="muted" style={{ fontSize: 12.5, margin: '-6px 0 12px' }}>Отметьте платы одного изделия и выберите мастер. «Мигнуть» — найти плату на столе.
            {onBack && ` Здесь только ненастроенные платы: ${overview.products.length === 1 ? 'изделие' : 'изделия'} в сети стенда не ${overview.products.length === 1 ? 'затрагивается' : 'затрагиваются'}.`}</p>
        <div className="card">
            <div className="side-b" style={{ padding: 8 }}>
                {boards.length === 0 && overview.legacy.length === 0 && (scanning
                    ? [1, 2, 3].map(i => <div key={i} className="nb"><span className="cbx" /><span className="t"><span className="skel" style={{ width: 140 }} /><span className="skel" style={{ width: 320, marginTop: 6 }} /></span></div>)
                    : <div className="empty"><Ico name="board" /><b>{onBack ? 'Нет ненастроенных плат' : 'На стенде нет плат'}</b><p>Подключите платы к роутеру стенда и включите их. Платы появятся здесь сами, обычно через минуту после включения.</p></div>)}
                <BoardPicker boards={boards} selected={selected} master={master} onToggle={toggle} onMaster={setMaster} />
                <LegacyRows boards={overview.legacy} />
            </div>
            {boards.length > 0 && <div className="side-f">
                <div className="muted" style={{ fontSize: 12 }}>{!n ? 'Отметьте платы будущего изделия' : hasMaster ? `Выбрано ${n} · мастер ${master}` : 'Мастер недоступен. Выберите мастера заново.'}</div>
                <button className="btn btn--acc btn--wide" disabled={!hasMaster} onClick={() => setAssemble(true)}>Собрать изделие{n ? ` из ${n} ${n === 1 ? 'платы' : 'плат'}` : ''}</button>
            </div>}
        </div>
    </div>
        {assemble && <AssembleDialog boards={assemble.boards} master={assemble.master} usb={usb}
            onClose={() => setAssemble(false)} onDone={m => { setAssemble(false); onOpen(m); }} />}
    </div>;
}

const TZ = [[120, 'Europe/Kaliningrad · UTC+2'], [180, 'Europe/Moscow · UTC+3'], [240, 'Europe/Samara · UTC+4'], [300, 'Asia/Yekaterinburg · UTC+5'],
    [360, 'Asia/Omsk · UTC+6'], [420, 'Asia/Krasnoyarsk · UTC+7'], [480, 'Asia/Irkutsk · UTC+8'], [540, 'Asia/Yakutsk · UTC+9'],
    [600, 'Asia/Vladivostok · UTC+10'], [660, 'Asia/Magadan · UTC+11'], [720, 'Asia/Kamchatka · UTC+12']] as const;

function AssembleDialog({ boards, master, usb, onClose, onDone }: {
    boards: Board[]; master: string; usb: UsbInfo | null; onClose: () => void; onDone: (master: string) => void;
}) {
    const [step, setStep] = useState(0);
    const [masterOnly, setMasterOnly] = useState(false);
    const [profile, setProfile] = useState<ProfileFile | null>(null);
    const [places, setPlaces] = useState<Record<string, string>>({});
    const [card, setCard] = useState({ series: '', serial: '', imei: '', tz_offset_min: 180 });
    const [error, setError] = useState<string | null>(null);
    const [jobId, setJobId] = useState<string | null>(null);
    const job = useJob(jobId);
    const ips = boards.map(b => b.ip);
    const usable = masterOnly ? ips.filter(ip => ip !== master) : ips;
    const auto = usb?.settings.auto_places ?? true;
    const roles = Object.fromEntries(ips.map(ip => [ip, ip !== master ? 'исполнитель' : masterOnly ? 'мастер' : 'мастер + исполнитель']));
    const toggleMasterOnly = () => {
        const next = !masterOnly;
        setMasterOnly(next);
        setPlaces(autoPlaces(profile, next ? ips.filter(ip => ip !== master) : ips, master, auto));
    };
    const missing = (profile?.places || []).filter(p => !places[p.key]);
    const imeiBad = card.imei !== '' && !/^\d{15}$/.test(card.imei);

    // Последний шаг мастера: адреса и тест памяти выбираются до начала, дальше установка идёт сама
    const [setIp, setSetIp] = useState(usb?.settings.set_ip ?? true);
    const [memtest, setMemtest] = useState(usb?.settings.memtest ?? true);
    const [addresses, setAddresses] = useState<Record<string, string>>(Object.fromEntries(ips.map(ip => [ip, ip])));
    const [prefix, setPrefix] = useState(24);
    const [gateway, setGateway] = useState(master.split('.').slice(0, 3).join('.') + '.1');
    const [errors, setErrors] = useState<Record<string, string>>({});
    useEffect(() => {
        if (step !== 3 || !setIp) return;
        const timer = window.setTimeout(async () => {
            try {
                setErrors((await call<{ errors: Record<string, string> }>('/api/network/validate', { master, addresses, prefix, gateway })).errors);
            } catch { /* проверка повторится при следующей правке */ }
        }, 300);
        return () => window.clearTimeout(timer);
    }, [step, setIp, addresses, prefix, gateway]);
    const addressesBad = setIp && Object.keys(errors).length > 0;
    const rows = masterFirst(boards, master);
    const moved = rows.map(b => b.ip).filter(ip => addresses[ip] !== ip);

    const start = async () => {
        setError(null);
        try {
            const body = {
                boards: ips, master, master_only: masterOnly, card,
                profile: !profile ? null : profile.source === 'empty' ? { source: 'empty', core: profile.core, name: profile.name }
                    : { source: profile.source, file: profile.file, places },
                after: { set_ip: setIp, addresses, prefix, gateway, memtest },
            };
            setJobId((await call<Job>('/api/assemble', body)).id);
            setStep(4);
        } catch (e) {
            setError((e as Error).message);
        }
    };
    const titles = ['Платы и роли', 'Профиль и места', 'Карточка машины', 'Адреса и память'];
    const n = boards.length;
    // Изделие собрано, но часть шагов после сборки не вышла: открыть его можно, повторять сборку нельзя
    const built: string | undefined = job?.result.master;
    const footer = step === 0 ? <>
        <button className="btn spacer" onClick={onClose}>Отмена</button>
        <button className="btn btn--acc" onClick={() => setStep(1)}>Далее: профиль</button>
    </> : step === 1 ? <>
        <button className="btn" onClick={() => setStep(0)}>Назад</button>
        <button className="btn btn--acc spacer" disabled={!!profile && (missing.length > 0 || !profile.name?.trim())} onClick={() => setStep(2)}>Далее: карточка</button>
    </> : step === 2 ? <>
        <button className="btn" onClick={() => setStep(1)}>Назад</button>
        <button className="btn btn--acc spacer" disabled={imeiBad || !card.serial.trim()} onClick={() => setStep(3)}>Далее: адреса и память</button>
    </> : step === 3 ? <>
        <span className="muted" style={{ fontSize: 12 }}>Дальше всё идёт само: около 10 минут{memtest ? ' и тест памяти' : ''}. Платы перезапустят службы.</span>
        <button className="btn spacer" onClick={() => setStep(2)}>Назад</button>
        <button className="btn btn--acc" disabled={addressesBad} onClick={start}>Собрать изделие</button>
    </> : job && job.state !== 'running' ? <>
        {job.state === 'done' ? <button className="btn btn--acc spacer" onClick={() => onDone(built || master)}>Открыть изделие</button>
            : built ? <><button className="btn spacer" onClick={onClose}>Закрыть</button><button className="btn btn--acc" onClick={() => onDone(built)}>Открыть изделие</button></>
                : <><button className="btn spacer" onClick={onClose}>Закрыть</button><button className="btn btn--acc" onClick={start}>Повторить</button></>}
    </> : <span className="muted" style={{ fontSize: 12 }}>Не выключайте платы до конца установки.</span>;

    return <Modal wide title={`Собрать изделие из ${n} ${n === 1 ? 'платы' : 'плат'}`} onClose={job?.state === 'running' ? undefined : onClose} footer={footer}>
        {step < 4 && <div className="steps" style={{ padding: '0 0 16px' }}>{titles.map((t, i) => <div key={t} style={{ display: 'contents' }}>
            {i > 0 && <div className="step-line" />}
            <div className={`step ${i < step ? 'is-done' : i === step ? 'is-on' : ''}`}><span className="n">{i < step ? '✓' : i + 1}</span>{t}</div>
        </div>)}</div>}
        {error && <Banner kind="err" icon="x">{error}</Banner>}
        {step === 0 && <>
            <table className="tab tab--c"><tbody>{rows.map(b => <tr key={b.ip}>
                <td className="nm">{b.ip}</td><td>{boardLine(b)}</td>
                <td><span className="badge-role">{b.ip === master ? <><b>мастер</b>{masterOnly ? '' : ' + исполнитель'}</> : 'исполнитель'}</span></td>
                <td className="r"><BlinkButton ip={b.ip} label /></td></tr>)}</tbody></table>
            <div style={{ marginTop: 12 }}><button className={`sw ${masterOnly ? 'is-on' : ''}`} onClick={toggleMasterOnly}><i />Мастер без ядра — камеры только на исполнителях</button></div>
        </>}
        {step === 1 && <div className="pf-cols pf-cols--dlg">
            <ProfilePicker usb={usb} value={profile} onChange={p => { setProfile(p); setPlaces(autoPlaces(p, usable, master, auto)); }} />
            <div>{profile?.source === 'empty' ? <EmptyProfileNote profile={profile} />
                : profile ? <PlacesEditor profile={profile} boards={usable} roles={roles} places={places} onChange={setPlaces} />
                : <div className="empty"><b>Профиль не выбран</b><p>Изделие соберётся без профиля, его можно загрузить потом на шаге «Профиль».</p></div>}</div>
        </div>}
        {step === 2 && <>
            <div className="frm">
                <label className="f"><span>Серия</span><input className="inp inp--wide inp--text" value={card.series} onChange={e => setCard({ ...card, series: e.target.value })} placeholder="ЭП2К" /></label>
                <label className="f"><span>Номер</span><input className="inp inp--wide" value={card.serial} onChange={e => setCard({ ...card, serial: e.target.value })} placeholder="0219" /></label>
                <label className="f"><span>IMEI модема</span><input className={`inp inp--wide ${imeiBad ? 'is-err' : ''}`} value={card.imei} onChange={e => setCard({ ...card, imei: e.target.value.trim() })} placeholder="15 цифр" />
                    {imeiBad && <span className="hint is-err">IMEI — ровно 15 цифр</span>}</label>
                <label className="f"><span>Часовой пояс</span>
                    <Select value={String(card.tz_offset_min)} options={TZ.map(([v, t]) => ({ value: String(v), label: t }))}
                        onChange={v => setCard({ ...card, tz_offset_min: Number(v) })} /></label>
            </div>
        </>}
        {step === 3 && <>
            <div className="sect-t">Адреса плат</div>
            <button className={`sw ${setIp ? 'is-on' : ''}`} onClick={() => setSetIp(v => !v)}><i />Задать постоянные адреса после сборки</button>
            {setIp && <div className="card" style={{ marginTop: 10 }}>
                <table className="tab tab--c"><thead><tr><th>Плата</th><th>Роль</th><th>Сейчас</th><th>Новый адрес</th><th /></tr></thead><tbody>
                    {rows.map(({ ip }) => <tr key={ip}><td className="nm">{ip}</td><td>{roles[ip]}</td><td className="src">{ip}</td>
                        <td><input className={`inp ${errors[ip] ? 'is-err' : ''}`} value={addresses[ip] || ''}
                            onChange={e => setAddresses({ ...addresses, [ip]: e.target.value.trim() })} /></td>
                        <td style={{ color: 'var(--err)', fontSize: 12 }}>{errors[ip] || ''}</td></tr>)}
                </tbody></table>
                <div className="card-b"><div className="frm" style={{ maxWidth: 520 }}>
                    <label className="f"><span>Маска (длина префикса)</span><input className={`inp inp--wide ${errors.prefix ? 'is-err' : ''}`} value={prefix} onChange={e => setPrefix(Number(e.target.value) || 0)} /></label>
                    <label className="f"><span>Шлюз (необязательно)</span><input className={`inp inp--wide ${errors.gateway ? 'is-err' : ''}`} value={gateway} onChange={e => setGateway(e.target.value.trim())} /></label>
                </div><div className="hint">Адрес, который не менять, оставьте как есть: плата закрепит его постоянным. Только адреса подсети стенда: ноутбук должен достучаться до платы по новому адресу, иначе всё вернётся на прежние.</div></div>
            </div>}
            <div className="sect-t">Тест памяти</div>
            <button className={`sw ${memtest ? 'is-on' : ''}`} onClick={() => setMemtest(v => !v)}><i />Проверить память всех плат memtester</button>
            <div className="hint" style={{ marginTop: 6 }}>Идёт сразу на всех платах и вместе с подключением к серверу и копированием карты. Один проход по половине свободной памяти (до 2 ГБ), службы не останавливаются.</div>
            <div className="sect-t">Что будет сделано</div>
            <div className="wipe-list">
                <span>Роли</span><span className="num">{master}: мастер{masterOnly ? '' : ' + исполнитель'}; остальные — исполнители</span>
                <span>Версия</span><span className="num">{usb?.latest ? usb.latest.label : 'нет выпуска на флешке'}</span>
                <span>Профиль</span><span className="num">{profile?.source === 'empty' ? `${profile.name} · пустой, все платы изделия` : profile ? `${profile.name} · ${Object.entries(places).map(([k, ip]) => `${profile.places?.find(p => p.key === k)?.name} → ${short(ip)}`).join(', ')}` : 'без профиля'}</span>
                <span>Адреса</span><span className="num">{!setIp ? 'не задаются' : moved.length ? moved.map(ip => `${short(ip)} → ${short(addresses[ip])}`).join(', ') : 'остаются, закрепляются постоянными'}</span>
                <span>Сервер и карта</span><span className="num">после смены адресов, одновременно с тестом памяти</span>
                <span>Тест памяти</span><span className="num">{memtest ? 'memtester, все платы' : 'выключен'}</span>
            </div>
        </>}
        {step === 4 && job && <>
            <JobPanel job={job} />
            {job.result.memtest && <div className="card" style={{ marginTop: 12 }}><div className="card-h"><h3>Тест памяти</h3></div>
                <table className="tab tab--c"><tbody>{Object.entries(job.result.memtest as Record<string, { ok: boolean; mb: number; text: string }>).map(([ip, r]) =>
                    <tr key={ip}><td className="nm">{ip}</td><td>{r.mb ? `${r.mb} МБ` : '—'}</td>
                        <td className="r"><span className={`tag ${r.ok ? 'is-ok' : 'is-err'}`}>{r.text}</span></td></tr>)}</tbody></table></div>}
        </>}
    </Modal>;
}

// Общий обход не нашёл единственной подсети с платами: пользователь выбирает подсеть стенда. Подсети с платами — сверху
export function SubnetScreen({ scan }: { scan: Overview['scan'] }) {
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState('');
    const list = [...scan.candidates].sort((a, b) => b.boards - a.boards || Number(a.virtual) - Number(b.virtual));
    const found = list.filter(c => c.boards > 0).length;
    const pick = async (net: string) => {
        setBusy(net);
        setError(null);
        try {
            await call('/api/subnet', { subnet: net });
        } catch (e) {
            setError((e as Error).message);
            setBusy('');
        }
    };
    return <div className="ia-main"><div className="fresh">
        <div className="ia-head"><h2>Выберите сеть стенда</h2>
            {scan.scanning && <><span className="spin" /><span className="muted">обхожу подсети ноутбука</span></>}</div>
        <p className="muted" style={{ fontSize: 12.5, margin: '-6px 0 12px' }}>{found > 1
            ? `Платы нашлись в ${found} подсетях. Выберите ту, где стоит стенд: дальше установщик ищет платы только в ней.`
            : 'Платы пока не нашлись ни в одной подсети ноутбука. Выберите подсеть стенда — установщик будет искать платы в ней. Сменить подсеть можно в шапке.'}</p>
        {error && <Banner kind="err" icon="x">{error}</Banner>}
        <div className="card"><div className="side-b" style={{ padding: 8 }}>
            {list.length === 0 && <div className="empty"><Ico name="board" /><b>У ноутбука нет адреса в локальной сети</b><p>Подключите ноутбук к роутеру стенда кабелем или по Wi-Fi.</p></div>}
            {list.map(c => <div key={c.net} className="nb" role="button" tabIndex={0} onClick={() => void pick(c.net)}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void pick(c.net); } }}>
                <span className="t"><b>{c.net}</b><span>{[c.address ? `ноутбук ${c.address}` : 'задана вручную', c.adapter, c.virtual ? 'виртуальный адаптер' : ''].filter(Boolean).join(' · ')}</span></span>
                <span className={`tag ${c.boards ? 'is-ok' : ''}`}>{c.boards ? `${c.boards} ${c.boards === 1 ? 'плата' : c.boards < 5 ? 'платы' : 'плат'}` : 'плат нет'}</span>
                {busy === c.net ? <span className="spin" /> : <button className="btn btn--sm btn--acc-dim" onClick={e => { e.stopPropagation(); void pick(c.net); }}>Выбрать</button>}
            </div>)}
        </div></div>
    </div></div>;
}

export function ListScreen({ overview, usb, onOpen, onAssemble }: {
    overview: Overview; usb: UsbInfo | null; onOpen: (master: string, station?: StationKey) => void; onAssemble: () => void;
}) {
    const [updateAll, setUpdateAll] = useState(false);
    const behind = overview.products.filter(p => p.behind || p.diverged);
    return <>
        <div className="ia-main">
            <div className="ia-head"><h2>Изделия · {overview.products.length}</h2>
                <span className="muted">последняя версия на флешке — {usb?.latest?.label || 'нет'}</span>
                {behind.length > 0 && <button className="btn btn--sm btn--acc-dim spacer" onClick={() => setUpdateAll(true)}>Обновить все до {usb?.latest?.label} · {behind.length}</button>}</div>
            <div className="prod-list">{overview.products.map(p => <div key={p.key} className={`prod ${p.job ? 'is-busy' : ''}`}>
                <div className="prod-h"><span className="nm">{p.name}</span><span className="sub">мастер {p.master} · {p.boards.length} {p.boards.length === 1 ? 'плата' : 'платы'}</span>
                    <div className="acts">
                        <span className="ver">{p.version_label}{p.behind && <><span className="arrow">→</span><span className="new">{usb?.latest?.label}</span></>}</span>
                        {p.job ? <span className="pill"><span className="dot acc" />{p.job.title}</span>
                            : p.route.state.chk === 'err' ? <span className="pill err"><span className="dot" />Проверка не пройдена</span>
                                : p.route.complete ? <span className={`pill ${p.route.skipped ? 'warn' : 'ok'}`}><span className="dot" />{p.route.skipped ? 'Установлено без проверки' : 'Установлено'}</span> : null}
                        {p.behind && <button className="btn btn--sm btn--acc-dim" onClick={() => onOpen(p.master, 'ver')}>Обновить</button>}
                        <button className="btn btn--sm" onClick={() => onOpen(p.master)}>Открыть</button>
                    </div></div>
                <div className="prod-boards">{p.boards.map(b => <span key={b.ip} className={`bchip ${b.version !== p.version ? 'is-warn' : ''}`}>
                    {short(b.ip)} <span className="r">{b.roles.includes('master') ? 'мастер' : 'исп.'}{b.version !== p.version ? ` · ${b.number || b.version}` : ''}</span></span>)}</div>
                <Route state={p.route.state} />
                {p.details.error && <div className="prod-note is-err">{p.details.error}</div>}
            </div>)}</div>
        </div>
        <aside className="ia-side">
            <div className="side-h"><h3><Ico name="board" />Новые платы</h3><p>Ещё не настроены. Из них собирается новое изделие, изделия в сети стенда при этом не затрагиваются.</p></div>
            <div className="side-b">
                {overview.new.map(b => <div key={b.ip} className={`nb ${b.fresh ? 'is-new' : ''}`}><span className="t"><b>{b.ip}</b><span>{boardLine(b)}</span></span><BlinkButton ip={b.ip} /></div>)}
                <LegacyRows boards={overview.legacy} />
                {overview.new.length === 0 && overview.legacy.length === 0 && <div className="empty"><b>Новых плат нет</b></div>}
            </div>
            <div className="side-f">
                <button className="btn btn--acc btn--wide" disabled={overview.new.length === 0} onClick={onAssemble}><Ico name="plus" />Собрать изделие из новых плат</button>
            </div>
        </aside>
        {updateAll && <UpdateAllDialog products={behind.map(p => ({ master: p.master, name: p.name, from: p.version_label }))} target={usb?.latest?.label || ''}
            onClose={() => setUpdateAll(false)} />}
    </>;
}

function UpdateAllDialog({ products, target, onClose }: { products: { master: string; name: string; from: string }[]; target: string; onClose: () => void }) {
    const [jobs, setJobs] = useState<Record<string, string>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [started, setStarted] = useState(false);
    const [states, setStates] = useState<Record<string, Job>>({});
    const queue = useMemo(() => products.map(p => p.master), [products]);

    useEffect(() => {
        if (!started) return;
        let alive = true;
        const tick = async () => {
            const next: Record<string, Job> = {};
            for (const [master, id] of Object.entries(jobs)) {
                try { next[master] = await call<Job>(`/api/job?id=${id}`); } catch { /* следующий опрос */ }
            }
            if (!alive) return;
            setStates(next);
            const running = Object.values(next).filter(j => j.state === 'running').length;
            const waiting = queue.filter(m => !jobs[m] && !errors[m]);
            // Не больше трёх изделий одновременно
            for (const master of waiting.slice(0, Math.max(0, 3 - running))) {
                try {
                    const job = await call<Job>('/api/update', { master });
                    setJobs(j => ({ ...j, [master]: job.id }));
                } catch (e) {
                    setErrors(x => ({ ...x, [master]: (e as Error).message }));
                }
            }
        };
        tick();
        const timer = window.setInterval(tick, 2000);
        return () => { alive = false; window.clearInterval(timer); };
    }, [started, jobs, errors, queue]);

    const running = Object.values(states).some(j => j.state === 'running') || (started && queue.some(m => !jobs[m] && !errors[m]));
    return <Modal wide title={`Обновить все до ${target}`} onClose={running ? undefined : onClose} footer={started
        ? <><span className="muted" style={{ fontSize: 12 }}>Каждое изделие обновляет свой мастер, не больше трёх одновременно.</span>
            {!running && <button className="btn spacer" onClick={onClose}>Закрыть</button>}</>
        : <><span className="muted" style={{ fontSize: 12 }}>Мастер ставит файл на свои платы и при сбое откатывает всё изделие.</span>
            <button className="btn spacer" onClick={onClose}>Отмена</button>
            <button className="btn btn--acc" onClick={() => setStarted(true)}>Обновить {products.length}</button></>}>
        {products.map(p => {
            const job = states[p.master];
            const error = errors[p.master];
            return <div key={p.master} className="upd-row">
                <div className="nm">{p.name}<span>{p.master} · {p.from}</span></div>
                <div className="file">{job?.steps.find(s => s.state === 'now')?.title || (job ? '' : started ? 'ждёт очереди' : `до ${target}`)}
                    {job?.note && <div className="muted" style={{ fontSize: 11.5 }}>{job.note}</div>}</div>
                <div className="st">{error ? <span className="tag is-err">{error}</span>
                    : !job ? <span className="tag is-acc">{started ? 'в очереди' : 'будет обновлено'}</span>
                        : job.state === 'running' ? <div className="bar sm"><i style={{ width: `${Math.round((job.progress || 0) * 100)}%` }} /></div>
                            : job.state === 'done' ? <span className="tag is-ok">готово</span> : <span className="tag is-err">{job.error}</span>}</div>
            </div>;
        })}
    </Modal>;
}

