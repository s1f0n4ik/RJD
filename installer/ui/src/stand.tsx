import { useEffect, useMemo, useState } from 'react';
import { call, short, useJob, type Board, type Job, type Overview, type ProfileFile, type StationKey, type UsbInfo } from './api';
import { Banner, BlinkButton, Ico, JobPanel, Modal, Route, boardLine } from './parts';
import { ProfilePicker, PlacesEditor } from './profiles';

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

export function FreshScreen({ overview, usb, onOpen }: { overview: Overview; usb: UsbInfo | null; onOpen: (master: string) => void }) {
    const boards = overview.new;
    const [selected, setSelected] = useState<string[]>([]);
    const [master, setMaster] = useState('');
    const [assemble, setAssemble] = useState(false);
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
    return <div className="ia-main"><div className="fresh">
        <div className="ia-head"><h2>Платы на стенде</h2>
            {overview.scan.scanning && <><span className="spin" /><span className="muted">обхожу {overview.scan.progress[0]} из {overview.scan.progress[1]} адресов</span></>}</div>
        <p className="muted" style={{ fontSize: 12.5, margin: '-6px 0 12px' }}>Отметьте платы одного изделия и выберите мастер. «Мигнуть» — найти плату на столе.</p>
        <div className="card">
            <div className="side-b" style={{ padding: 8 }}>
                {boards.length === 0 && overview.legacy.length === 0 && (scanning
                    ? [1, 2, 3].map(i => <div key={i} className="nb"><span className="cbx" /><span className="t"><span className="skel" style={{ width: 140 }} /><span className="skel" style={{ width: 320, marginTop: 6 }} /></span></div>)
                    : <div className="empty"><Ico name="board" /><b>На стенде нет плат</b><p>Подключите платы к роутеру стенда и включите их. Платы появятся здесь сами, обычно через минуту после включения.</p></div>)}
                <BoardPicker boards={boards} selected={selected} master={master} onToggle={toggle} onMaster={setMaster} />
                <LegacyRows boards={overview.legacy} />
            </div>
            {boards.length > 0 && <div className="side-f">
                <div className="muted" style={{ fontSize: 12 }}>{n ? `Выбрано ${n} · мастер ${master}` : 'Отметьте платы будущего изделия'}</div>
                <button className="btn btn--acc btn--wide" disabled={!n} onClick={() => setAssemble(true)}>Собрать изделие{n ? ` из ${n} ${n === 1 ? 'платы' : 'плат'}` : ''}</button>
            </div>}
        </div>
    </div>
        {assemble && <AssembleDialog boards={boards.filter(b => selected.includes(b.ip))} master={master} usb={usb}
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
    const missing = (profile?.places || []).filter(p => !places[p.key]);
    const imeiBad = card.imei !== '' && !/^\d{15}$/.test(card.imei);

    const start = async () => {
        setError(null);
        try {
            const body = {
                boards: ips, master, master_only: masterOnly, card,
                profile: profile ? { source: profile.source, file: profile.file, places } : null,
            };
            setJobId((await call<Job>('/api/assemble', body)).id);
            setStep(3);
        } catch (e) {
            setError((e as Error).message);
        }
    };
    const titles = ['Платы и роли', 'Профиль и места', 'Карточка машины'];
    const n = boards.length;
    const footer = step === 0 ? <>
        <button className="btn spacer" onClick={onClose}>Отмена</button>
        <button className="btn btn--acc" onClick={() => setStep(1)}>Далее: профиль</button>
    </> : step === 1 ? <>
        <button className="btn" onClick={() => setStep(0)}>Назад</button>
        <button className="btn btn--acc spacer" disabled={!!profile && missing.length > 0} onClick={() => setStep(2)}>Далее: карточка</button>
    </> : step === 2 ? <>
        <span className="muted" style={{ fontSize: 12 }}>Около 5 минут. Платы перезапустят службы.</span>
        <button className="btn spacer" onClick={() => setStep(1)}>Назад</button>
        <button className="btn btn--acc" disabled={imeiBad || !card.serial.trim()} onClick={start}>Собрать изделие</button>
    </> : job && job.state !== 'running' ? <>
        {job.state === 'done' ? <button className="btn btn--acc spacer" onClick={() => onDone(master)}>Открыть изделие</button>
            : <><button className="btn spacer" onClick={onClose}>Закрыть</button><button className="btn btn--acc" onClick={start}>Повторить</button></>}
    </> : <span className="muted" style={{ fontSize: 12 }}>Не выключайте платы до конца сборки.</span>;

    return <Modal wide title={`Собрать изделие из ${n} ${n === 1 ? 'платы' : 'плат'}`} onClose={job?.state === 'running' ? undefined : onClose} footer={footer}>
        {step < 3 && <div className="steps" style={{ padding: '0 0 16px' }}>{titles.map((t, i) => <div key={t} style={{ display: 'contents' }}>
            {i > 0 && <div className="step-line" />}
            <div className={`step ${i < step ? 'is-done' : i === step ? 'is-on' : ''}`}><span className="n">{i < step ? '✓' : i + 1}</span>{t}</div>
        </div>)}</div>}
        {error && <Banner kind="err" icon="x">{error}</Banner>}
        {step === 0 && <>
            <table className="tab tab--c"><tbody>{boards.map(b => <tr key={b.ip}>
                <td className="nm">{b.ip}</td><td>{boardLine(b)}</td>
                <td><span className="badge-role">{b.ip === master ? <><b>мастер</b>{masterOnly ? '' : ' + исполнитель'}</> : 'исполнитель'}</span></td>
                <td className="r"><BlinkButton ip={b.ip} label /></td></tr>)}</tbody></table>
            <div style={{ marginTop: 12 }}><button className={`sw ${masterOnly ? 'is-on' : ''}`} onClick={() => setMasterOnly(v => !v)}><i />Мастер без ядра — камеры только на исполнителях</button></div>
        </>}
        {step === 1 && <div className="pf-cols" style={{ gridTemplateColumns: '300px 1fr' }}>
            <ProfilePicker usb={usb} value={profile} onChange={p => { setProfile(p); setPlaces(autoPlaces(p, usable)); }} />
            <div>{profile ? <PlacesEditor profile={profile} boards={usable} places={places} onChange={setPlaces} />
                : <div className="empty"><b>Профиль не выбран</b><p>Изделие соберётся без профиля, его можно загрузить потом на шаге «Профиль».</p></div>}</div>
        </div>}
        {step === 2 && <>
            <div className="frm">
                <label className="f"><span>Серия</span><input className="inp inp--wide inp--text" value={card.series} onChange={e => setCard({ ...card, series: e.target.value })} placeholder="ЭП2К" /></label>
                <label className="f"><span>Номер</span><input className="inp inp--wide" value={card.serial} onChange={e => setCard({ ...card, serial: e.target.value })} placeholder="0219" /></label>
                <label className="f"><span>IMEI модема</span><input className={`inp inp--wide ${imeiBad ? 'is-err' : ''}`} value={card.imei} onChange={e => setCard({ ...card, imei: e.target.value.trim() })} placeholder="15 цифр" />
                    {imeiBad && <span className="hint is-err">IMEI — ровно 15 цифр</span>}</label>
                <label className="f"><span>Часовой пояс</span>
                    <select className="sel" value={card.tz_offset_min} onChange={e => setCard({ ...card, tz_offset_min: Number(e.target.value) })}>
                        {TZ.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></label>
            </div>
            <div className="sect-t">Что будет сделано</div>
            <div className="wipe-list">
                <span>Роли</span><span className="num">{master}: мастер{masterOnly ? '' : ' + исполнитель'}; остальные — исполнители</span>
                <span>Версия</span><span className="num">{usb?.latest ? usb.latest.label : 'нет выпуска на флешке'}</span>
                <span>Профиль</span><span className="num">{profile ? `${profile.name} · ${Object.entries(places).map(([k, ip]) => `${profile.places?.find(p => p.key === k)?.name} → ${short(ip)}`).join(', ')}` : 'без профиля'}</span>
            </div>
        </>}
        {step === 3 && job && <JobPanel job={job} />}
    </Modal>;
}

function autoPlaces(profile: ProfileFile | null, ips: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    (profile?.places || []).forEach((p, i) => { if (ips[i]) out[p.key] = ips[i]; });
    return out;
}

export function ListScreen({ overview, usb, onOpen }: { overview: Overview; usb: UsbInfo | null; onOpen: (master: string, station?: StationKey) => void }) {
    const [updateAll, setUpdateAll] = useState(false);
    const behind = overview.products.filter(p => p.behind || p.diverged);
    return <>
        <div className="ia-main">
            <div className="ia-head"><h2>Изделия · {overview.products.length}</h2>
                <span className="muted">последняя версия на флешке — {usb?.latest?.label || 'нет'}</span>
                {behind.length > 0 && <button className="btn btn--sm btn--acc-dim spacer" onClick={() => setUpdateAll(true)}>Обновить все до {usb?.latest?.label} · {behind.length}</button>}</div>
            <div className="prod-list">{overview.products.map(p => <div key={p.master} className={`prod ${p.job ? 'is-busy' : ''}`}>
                <div className="prod-h"><span className="nm">{p.name}</span><span className="sub">мастер {p.master} · {p.boards.length} {p.boards.length === 1 ? 'плата' : 'платы'}</span>
                    <div className="acts">
                        <span className="ver">{p.version_label}{p.behind && <><span className="arrow">→</span><span className="new">{usb?.latest?.label}</span></>}</span>
                        {p.job ? <span className="pill"><span className="dot acc" />{p.job.title}</span>
                            : p.route.state.chk === 'err' ? <span className="pill err"><span className="dot" />Проверка не пройдена</span> : null}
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
            <div className="side-h"><h3><Ico name="board" />Новые платы</h3><p>Ещё не собраны в изделие. Собрать можно, отключив от стенда остальные изделия.</p></div>
            <div className="side-b">
                {overview.new.map(b => <div key={b.ip} className={`nb ${b.fresh ? 'is-new' : ''}`}><span className="t"><b>{b.ip}</b><span>{boardLine(b)}</span></span><BlinkButton ip={b.ip} /></div>)}
                <LegacyRows boards={overview.legacy} />
                {overview.new.length === 0 && overview.legacy.length === 0 && <div className="empty"><b>Новых плат нет</b></div>}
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

