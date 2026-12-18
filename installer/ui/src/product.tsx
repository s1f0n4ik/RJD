import { useEffect, useRef, useState } from 'react';
import { call, gb, masterFirst, roleText, useJob, type Job, type Overview, type Product, type ProfileFile, type ReleaseView, type StationKey, type UsbInfo } from './api';
import type { Fleet } from './App';
import { Banner, BlinkButton, Ico, JobPanel, Modal, STATIONS, Select, boardLine } from './parts';
import { EmptyProfileNote, PlacesEditor, ProfilePicker, autoPlaces } from './profiles';

interface Props {
    product: Product;
    overview: Overview;
    usb: UsbInfo | null;
    fleet: Fleet | null;
    station?: StationKey;
    // Изделие пропало из скана стенда: на экране его последний вид
    lost?: boolean;
    onStation: (s: StationKey) => void;
    onBack?: () => void;
    onAssemble: () => void;
    onLogin: () => void;
    onUsb: () => void;
}

const NEXT_TEXT: Record<StationKey, string> = {
    build: 'сборка', ver: 'обновление до последней версии', prof: 'загрузка профиля', net: 'смена IP', srv: 'подключение к серверу и карта',
    chk: 'комплексная проверка', wipe: 'очистка',
};

function subtitle(p: Product, key: StationKey): string {
    const d = p.details;
    const s = p.route.state[key];
    // Пока идёт задание, сведения мастера не читаются: шаг ждёт его конца
    if (s === 'unknown') return p.job ? `ждёт конца «${p.job.title}»` : d.error || 'читаю мастер…';
    switch (key) {
        case 'build': return `собрано · ${p.boards.length} ${p.boards.length === 1 ? 'плата' : 'платы'}`;
        case 'ver': return p.diverged ? 'платы на разных версиях' : p.behind ? `${p.version_label} · есть новее` : `${p.version_label} · последняя`;
        case 'prof': return d.profile ? `${d.profile.name}${d.profile.version ? ` · v${d.profile.version}` : ''}` : 'не загружен';
        case 'net': return d.static ? 'постоянные адреса' : 'адреса от роутера стенда';
        case 'srv': return d.remote?.enabled ? `${d.remote.server || 'сервер'}${d.maps ? ' · карта есть' : ' · карты нет'}` : 'не подключено';
        case 'chk': return p.route.skipped ? 'отменена' : p.route.protocol ? (p.route.protocol.passed ? 'пройдена' : 'не пройдена') : 'не проводилась';
        default: return p.route.skipped ? 'пропущена' : 'по кнопке';
    }
}

export function ProductPage(props: Props) {
    const { product, station, onStation, onBack } = props;
    const here = station || 'build';
    const busy = product.job;
    return <>
        <nav className="vroute">
            {onBack && <button className="back" onClick={onBack}><Ico name="back" />Все изделия</button>}
            <div className="who"><b>{product.name}</b><span>мастер {product.master} · {product.boards.length} {product.boards.length === 1 ? 'плата' : 'платы'}</span></div>
            {STATIONS.map(s => {
                const state = product.route.state[s.key];
                return <button key={s.key} className={`vst is-${state === 'unknown' ? 'todo' : state} ${here === s.key ? 'is-sel' : ''}`} onClick={() => onStation(s.key)}>
                    <span className="rail"><i /></span><span className="t"><b>{s.name}</b><span>{subtitle(product, s.key)}</span></span></button>;
            })}
        </nav>
        <div className="ia-main">
            {props.lost && <Banner kind="info" icon="play">Изделие не отвечает в сети стенда — жду его. Так бывает при смене IP и перезапуске плат: экран останется на нём.</Banner>}
            {busy && busy.kind !== kindOf(here) && <Banner kind="info" icon="play">Идёт «{busy.title}»: {busy.note || busy.steps.find(s => s.state === 'now')?.title || ''}</Banner>}
            {here === 'build' && <Build {...props} />}
            {here === 'ver' && <Version {...props} />}
            {here === 'prof' && <ProfileStation {...props} />}
            {here === 'net' && <Network {...props} />}
            {here === 'srv' && <ServerMaps {...props} />}
            {here === 'chk' && <Check {...props} />}
            {here === 'wipe' && <Wipe {...props} />}
        </div>
    </>;
}

function kindOf(station: StationKey): string {
    return { build: 'extend', ver: 'update', prof: 'profile', net: 'network', srv: 'link', chk: 'check', wipe: 'wipe' }[station];
}

// Задание этого шага: запущенное здесь или уже идущее у изделия
function useStationJob(product: Product, kinds: string[]) {
    const [id, setId] = useState<string | null>(product.job && kinds.includes(product.job.kind) ? product.job.id : null);
    useEffect(() => {
        if (product.job && kinds.includes(product.job.kind)) setId(product.job.id);
    }, [product.job?.id]);
    const job = useJob(id);
    const [error, setError] = useState<string | null>(null);
    const start = async (path: string, body: object) => {
        setError(null);
        try {
            setId((await call<Job>(path, body)).id);
        } catch (e) {
            setError((e as Error).message);
        }
    };
    return { job, error, start, clear: () => setId(null) };
}

function Head({ title, text, actions }: { title: string; text: string; actions?: React.ReactNode }) {
    return <div className="pg-h"><div><h2>{title}</h2><p>{text}</p></div>{actions && <div className="acts">{actions}</div>}</div>;
}

function Build({ product, overview, onStation, onAssemble }: Props) {
    const { job, error, start, clear } = useStationJob(product, ['extend']);
    const next = product.route.next;
    return <>
        <Head title="Состав изделия" text="Платы этого изделия. Если в сети стенда появится новая плата, она покажется ниже." />
        {next && next !== 'build' && <Banner kind="info" icon="play" action={<button className="btn btn--sm btn--acc" onClick={() => onStation(next)}>Перейти</button>}>
            Следующий шаг — {NEXT_TEXT[next]}.</Banner>}
        {product.route.complete && <Banner kind={product.route.skipped ? 'warn' : 'info'} icon="check">
            Изделие установлено полностью{product.route.skipped ? ' — без комплексной проверки' : ''}.</Banner>}
        {product.details.error && <Banner kind={product.details.stale ? 'warn' : 'err'} icon="x">{product.details.error}
            {product.details.stale ? '. Шаги показаны по последним прочитанным сведениям, они обновятся, когда мастер ответит.' : ''}</Banner>}
        <div className="card"><table className="tab"><thead><tr><th>Плата</th><th>Роль</th><th>Модель</th><th>Версия</th><th>Диск</th><th /></tr></thead><tbody>
            {product.boards.map(b => <tr key={b.ip}>
                <td className="nm"><span className={`dot ${b.busy ? 'acc' : 'ok'}`} style={{ display: 'inline-block', marginRight: 8 }} />{b.ip}
                    {b.aliases.length > 0 && <span className="muted" style={{ marginLeft: 8, fontSize: 11.5 }}>также {b.aliases.join(', ')}</span>}</td>
                <td>{roleText(b.roles)}</td><td>{b.model || '—'}</td>
                <td>{b.version !== product.version ? <span className="tag is-warn">{b.number || b.version}</span> : b.number || b.version}</td>
                <td>{b.disk_total ? `${gb(b.disk_free)} из ${gb(b.disk_total)}` : '—'}</td>
                <td className="r"><BlinkButton ip={b.ip} /></td></tr>)}
        </tbody></table></div>
        {overview.new.length > 0 && <div className="card" style={{ marginTop: 12 }}>
            <div className="card-h"><Ico name="board" /><h3>Новая плата в сети</h3>
                <button className="btn btn--sm spacer" onClick={onAssemble}>Собрать из новых плат отдельное изделие</button></div>
            {overview.new.map(b => <div key={b.ip} className="nb" style={{ margin: '6px 8px' }}>
                <span className="t"><b>{b.ip}</b><span>{boardLine(b)} · не в изделии</span></span>
                <BlinkButton ip={b.ip} />
                <button className="btn btn--sm btn--acc-dim" disabled={job?.state === 'running'} onClick={() => start('/api/extend', { master: product.master, ip: b.ip })}>
                    <Ico name="plus" />Добавить в изделие</button></div>)}
        </div>}
        {error && <Banner kind="err" icon="x">{error}</Banner>}
        {job && <div style={{ marginTop: 12 }}><JobPanel job={job} onClose={clear} /></div>}
    </>;
}

function Version({ product }: Props) {
    const [plan, setPlan] = useState<{ latest: ReleaseView | null; file: ReleaseView | null; up_to_date: boolean } | null>(null);
    const { job, error, start, clear } = useStationJob(product, ['update']);
    useEffect(() => {
        call<typeof plan>(`/api/update/plan?master=${product.master}`).then(setPlan).catch(() => setPlan(null));
    }, [product.master, product.version, job?.state]);
    const can = plan && !plan.up_to_date && plan.file && !(job?.state === 'running');
    return <>
        <Head title="Версия" text="Файл уходит мастеру, мастер ставит его на свои платы и при сбое откатывает всё изделие."
            actions={can ? <button className="btn btn--acc" onClick={() => start('/api/update', { master: product.master })}>Обновить до {plan?.latest?.label}</button> : undefined} />
        {error && <Banner kind="err" icon="x">{error}</Banner>}
        {job && <div style={{ marginBottom: 12 }}><JobPanel job={job} onClose={clear} /></div>}
        <div className="chk-grid">
            <div className="card"><div className="card-h"><h3>Сейчас и будет</h3></div><div className="card-b">
                <div className="kv"><span className="k">На изделии</span><span className="v">{product.version_label}</span></div>
                <div className="kv"><span className="k">Последняя</span><span className="v">{plan?.latest?.label || 'на флешке нет выпусков'}</span></div>
                <div className="kv"><span className="k">Файл</span><span className="v">{plan?.up_to_date ? 'не нужен — версия последняя'
                    : plan?.file ? `${plan.file.kind === 'full' ? 'полный' : 'разница от ' + plan.file.base_label} · ${Math.round(plan.file.size / 2 ** 20)} МБ`
                        : 'нужен полный файл последней версии'}</span></div>
            </div></div>
            <div className="card"><div className="card-h"><h3>Платы</h3></div>
                <table className="tab tab--c"><tbody>{product.boards.map(b => <tr key={b.ip}><td className="nm">{b.ip}</td><td>{roleText(b.roles)}</td>
                    <td className="r">{b.number || b.version || '—'}</td></tr>)}</tbody></table></div>
        </div>
    </>;
}

function ProfileStation({ product, usb, onUsb }: Props) {
    const [profile, setProfile] = useState<ProfileFile | null>(null);
    const [places, setPlaces] = useState<Record<string, string>>({});
    const { job, error, start, clear } = useStationJob(product, ['profile']);
    const minions = product.boards.filter(b => b.roles.includes('minion')).map(b => b.ip);
    const roles = Object.fromEntries(product.boards.map(b => [b.ip, roleText(b.roles)]));
    const missing = (profile?.places || []).filter(p => !places[p.key]);
    return <>
        <Head title="Профиль" text={product.details.profile ? `Сейчас активен «${product.details.profile.name}». Здесь его можно сменить или загрузить новую ревизию.`
            : 'Загрузка: импорт на мастер → места на платы → профиль становится активным.'} />
        {error && <Banner kind="err" icon="x">{error}</Banner>}
        {job && <div style={{ marginBottom: 12 }}><JobPanel job={job} onClose={clear} /></div>}
        <div className="pf-cols">
            <ProfilePicker usb={usb} value={profile} activeName={product.details.profile?.name} onUploaded={onUsb}
                onChange={p => { setProfile(p); setPlaces(autoPlaces(p, minions, product.master, usb?.settings.auto_places ?? true)); }} />
            <div>{profile?.source === 'empty' ? <div className="card"><div className="card-b" style={{ padding: '4px 16px' }}>
                <EmptyProfileNote profile={profile} /></div>
                <div className="card-f"><button className="btn btn--acc spacer" disabled={!profile.name?.trim() || job?.state === 'running'}
                    onClick={() => start('/api/profile', { master: product.master, source: 'empty', core: profile.core, name: profile.name })}>Создать и сделать активным</button></div></div>
                : profile ? <div className="card"><div className="card-b" style={{ padding: '4px 16px' }}>
                <PlacesEditor profile={profile} boards={minions} roles={roles} places={places} onChange={setPlaces} /></div>
                <div className="card-f"><button className="btn btn--acc spacer" disabled={missing.length > 0 || job?.state === 'running'}
                    onClick={() => start('/api/profile', { master: product.master, source: profile.source, file: profile.file, places })}>Загрузить и сделать активным</button></div></div>
                : <div className="empty"><b>Выберите профиль слева</b><p>Стандартные лежат на флешке и обновляются с сервера парка, свои — файлы .varan.</p></div>}</div>
        </div>
    </>;
}

function Network({ product, onStation }: Props) {
    const [addresses, setAddresses] = useState<Record<string, string>>(Object.fromEntries(product.boards.map(b => [b.ip, b.ip])));
    const [prefix, setPrefix] = useState(24);
    const [gateway, setGateway] = useState(product.master.split('.').slice(0, 3).join('.') + '.1');
    const [errors, setErrors] = useState<Record<string, string>>({});
    const { job, error, start, clear } = useStationJob(product, ['network']);
    useEffect(() => {
        const timer = window.setTimeout(async () => {
            try {
                setErrors((await call<{ errors: Record<string, string> }>('/api/network/validate', { master: product.master, addresses, prefix, gateway })).errors);
            } catch { /* проверка повторится при следующей правке */ }
        }, 300);
        return () => window.clearTimeout(timer);
    }, [addresses, prefix, gateway]);
    // Смена IP прошла на глазах — сам переход к серверу и картам (там они и запустятся)
    const watched = useRef(false);
    useEffect(() => {
        if (job?.state === 'running') watched.current = true;
        else if (job?.state === 'done' && watched.current) {
            watched.current = false;
            onStation('srv');
        }
    }, [job?.state]);
    const changed = Object.entries(addresses).some(([old, now]) => old !== now);
    const running = job?.state === 'running';
    const result = job?.result || {};
    return <>
        <Head title="Смена IP" text="Адреса меняются у всего изделия сразу: сеть плат, реестр мастера и флаги ядра." />
        {error && <Banner kind="err" icon="x">{error}</Banner>}
        {running && job.steps[3]?.state === 'now' ? <div className="card" style={{ marginBottom: 12 }}><div className="card-b" style={{ display: 'flex', alignItems: 'center', gap: 22 }}>
            <div className="timer">{Math.floor((result.left ?? 90) / 60)}:{String((result.left ?? 90) % 60).padStart(2, '0')}</div>
            <div><b style={{ fontSize: 13.5 }}>Жду изделие по новым адресам</b>
                <p className="muted" style={{ fontSize: 12.5, marginTop: 3 }}>Если хоть одна плата не ответит за 1:30, всё изделие вернётся на прежние адреса.
                    Ответили: {(result.answered || []).join(', ') || 'пока никто'}.</p></div></div></div>
            : job && <div style={{ marginBottom: 12 }}><JobPanel job={job} onClose={clear} /></div>}
        {job?.state === 'done' && <Banner kind="info" icon="check" action={<button className="btn btn--sm btn--acc" onClick={() => onStation('srv')}>Дальше: сервер и карты</button>}>Новые адреса применены.</Banner>}
        <div className="card">
            <table className="tab tab--c"><thead><tr><th>Плата</th><th>Роль</th><th>Сейчас</th><th>Новый адрес</th><th /></tr></thead><tbody>
                {masterFirst(product.boards, product.master).map(b => <tr key={b.ip}><td className="nm">{b.ip}</td><td>{roleText(b.roles)}</td><td className="src">{b.ip}</td>
                    <td><input className={`inp ${errors[b.ip] ? 'is-err' : ''}`} value={addresses[b.ip] || ''} disabled={running}
                        onChange={e => setAddresses({ ...addresses, [b.ip]: e.target.value.trim() })} /></td>
                    <td style={{ color: 'var(--err)', fontSize: 12 }}>{errors[b.ip] || ''}</td></tr>)}
            </tbody></table>
            <div className="card-b"><div className="frm" style={{ maxWidth: 520 }}>
                <label className="f"><span>Маска (длина префикса)</span><input className={`inp inp--wide ${errors.prefix ? 'is-err' : ''}`} value={prefix} onChange={e => setPrefix(Number(e.target.value) || 0)} /></label>
                <label className="f"><span>Шлюз (необязательно)</span><input className={`inp inp--wide ${errors.gateway ? 'is-err' : ''}`} value={gateway} onChange={e => setGateway(e.target.value.trim())} /></label>
            </div><div className="hint">Только адреса подсети стенда: ноутбук должен достучаться до платы по новому адресу, иначе изменения откатятся.</div></div>
            <div className="card-f"><span className="muted" style={{ fontSize: 12 }}>Платы перезапустят сеть, изделие пропадёт из списка на полминуты.</span>
                <button className="btn btn--acc spacer" disabled={!changed || Object.keys(errors).length > 0 || running}
                    onClick={() => start('/api/network', { master: product.master, addresses, prefix, gateway })}>Применить адреса</button></div>
        </div>
    </>;
}

function ServerMaps({ product, usb, fleet, onLogin, lost }: Props) {
    const link = useStationJob(product, ['link']);
    const maps = useStationJob(product, ['maps']);
    // Подключение к серверу по умолчанию разрешает установку обновлений с него; выключить можно переключателем
    const [allowed, setAllowed] = useState(true);
    const remote = product.details.remote;
    // Открытие шага: сам подключает изделие к серверу парка (если установщик вошёл), затем сам копирует карту, если её нет на мастере.
    // По разу за открытие; после ошибки — повтор кнопкой. У изделия одно задание за раз, поэтому по очереди
    const d = product.details;
    // Подключено, если мастер смотрит на сервер установщика по порту плат; без входа — любое включённое подключение
    const linked = !!(d.remote?.enabled && d.remote.server && (!fleet?.board_address || d.remote.server === fleet.board_address));
    const connected = link.job?.state === 'done' && (link.job.finished || 0) > (d.at || 0)
        ? link.job.result.connected : remote?.connected;
    const mapped = !!d.maps;
    const auto = useRef<'link' | 'maps' | 'done'>('link');
    const linkStarted = useRef(false);
    useEffect(() => {
        if (auto.current === 'done' || lost || !fleet || !usb || !d.at || d.error) return;
        if (product.job && !['link', 'maps'].includes(product.job.kind)) return;
        if (link.job?.state === 'running' || maps.job?.state === 'running') return;
        if (auto.current === 'link') {
            auto.current = 'maps';
            if (fleet.signed_in && !linked) {
                linkStarted.current = true;
                void link.start('/api/link', { master: product.master, install_allowed: allowed });
                return;
            }
        }
        // Подключение запущено: карта ждёт его конца (идущее задание отсеяно выше)
        if (linkStarted.current && !link.error && !link.job) return;
        auto.current = 'done';
        if (!d.maps && usb.maps.tiles) void maps.start('/api/maps', { master: product.master });
    }, [lost, fleet, usb, d.at, d.error, linked, d.maps, product.job?.kind, link.job?.state, link.error, maps.job?.state]);
    return <>
        <Head title="Сервер и карты" text="Изделие уходит со стенда подключённым к серверу парка и с картой для журнала." />
        <div className="chk-grid">
            <div className="card"><div className="card-h"><Ico name="srv" /><h3>Сервер парка</h3></div><div className="card-b">
                <div className="kv"><span className="k">Сейчас</span><span className="v">{remote?.enabled ? `${linked ? '' : 'другой сервер: '}${remote.server}` : 'не подключено'}</span></div>
                {!linked && <div className="kv"><span className="k">Подключить к</span><span className="v">{fleet?.signed_in ? fleet.board_address : 'войдите на сервер парка'}</span></div>}
                {!linked && <div style={{ marginTop: 12 }}><button className={`sw ${allowed ? 'is-on' : ''}`} onClick={() => setAllowed(v => !v)}><i />Разрешить установку обновлений с сервера</button></div>}
                {link.error && <Banner kind="err" icon="x">{link.error}</Banner>}
                {link.job && <div style={{ marginTop: 12 }}><JobPanel job={link.job} onClose={link.clear} /></div>}
            </div>
                {linked ? <div className="card-f">{connected
                    ? <span className="tag is-ok">Подключено</span>
                    : <span className="tag is-warn">Настроено · связь не подтверждена</span>}</div>
                    : <div className="card-f">{fleet?.signed_in
                        ? <button className="btn btn--acc spacer" disabled={link.job?.state === 'running'} onClick={() => link.start('/api/link', { master: product.master, install_allowed: allowed })}>Подключить к серверу</button>
                        : <button className="btn spacer" onClick={onLogin}>Войти на сервер парка</button>}</div>}</div>
            <div className="card"><div className="card-h"><Ico name="pkg" /><h3>Карта для журнала</h3></div><div className="card-b">
                <div className="kv"><span className="k">На флешке</span><span className="v">{usb?.maps.tiles ? `Россия · ${gb(usb.maps.tiles_size)}` : 'нет: Карты/tiles/russia.mbtiles'}</span></div>
                <div className="kv"><span className="k">На мастере</span><span className="v">{mapped ? gb(d.maps) : 'нет'}</span></div>
                {maps.error && <Banner kind="err" icon="x">{maps.error}</Banner>}
                {maps.job && <div style={{ marginTop: 12 }}><JobPanel job={maps.job} onClose={maps.clear} /></div>}
            </div>
                {mapped ? <div className="card-f"><span className="tag is-ok">Карта на мастере</span></div>
                    : <div className="card-f"><button className="btn btn--acc spacer" disabled={!usb?.maps.tiles || maps.job?.state === 'running'}
                        onClick={() => maps.start('/api/maps', { master: product.master })}>Скопировать на мастер</button></div>}</div>
        </div>
    </>;
}

const MARK: Record<string, string> = { ok: 'check', err: 'x' };

function Check({ product, usb, onUsb }: Props) {
    const onRefresh = () => { onUsb(); void call('/api/refresh', { master: product.master }).catch(() => undefined); };
    const { job, error, start, clear } = useStationJob(product, ['check']);
    const [kit, setKit] = useState(usb?.kits[0]?.name || '');
    const rows: { group: string; title: string; state: string; value: string; why: string }[] = job?.result.rows || [];
    const groups = [...new Set(rows.map(r => r.group))];
    const running = job?.state === 'running';
    const [firewall, setFirewall] = useState<string | null>(null);
    const mac = navigator.userAgent.includes('Macintosh');
    const allowVideo = async () => {
        try {
            await call('/api/firewall', {});
            setFirewall(mac ? 'В параметрах брандмауэра разрешите входящие подключения для tools/mediamtx и нажмите «Проверить снова».'
                : 'Подтвердите запрос Windows, затем нажмите «Проверить снова».');
        } catch (e) {
            setFirewall((e as Error).message);
        }
    };
    // Отмена проверки: шаг жёлтый, очистка пропущена, изделие установлено. Проверку можно провести и потом
    const [skipError, setSkipError] = useState<string | null>(null);
    const skip = async () => {
        setSkipError(null);
        try {
            await call('/api/check/skip', { master: product.master });
            clear();
            onRefresh();
        } catch (e) {
            setSkipError((e as Error).message);
        }
    };
    const skipped = product.route.skipped && !job;
    return <>
        <Head title="Комплексная проверка" text="Около 10 минут. Светодиоды, Modbus и CAN не проверяются." actions={<>
            {usb && usb.kits.length > 1 && <Select className="uisel--auto" value={kit} title="Набор проверки" onChange={setKit}
                options={usb.kits.map(k => ({ value: k.name, label: k.name, hint: `${k.clips.length} ${k.clips.length === 1 ? 'ролик' : k.clips.length < 5 ? 'ролика' : 'роликов'}` }))} />}
            {job?.result.protocol && <a className="btn" href={`/protocols/${encodeURIComponent(job.result.protocol)}`} target="_blank" rel="noreferrer">Открыть протокол</a>}
            {!running && !skipped && <button className="btn" onClick={() => void skip()}>Отменить проверку</button>}
            {!running && <button className="btn btn--acc" onClick={() => start('/api/check', { master: product.master, kit })}><Ico name="play" />{job || skipped ? 'Проверить' + (job ? ' снова' : '') : 'Начать проверку'}</button>}
        </>} />
        {skipError && <Banner kind="err" icon="x">{skipError}</Banner>}
        {skipped && <Banner kind="warn" icon="check">Проверка отменена: изделие считается установленным, очистка пропущена. Провести проверку можно в любой момент.</Banner>}
        {!job && !skipped && <Banner kind={usb?.kits.length ? 'info' : 'warn'} icon="play">{usb?.kits.length
            ? 'Ноутбук раздаст ролики набора проверки как камеры, платы заберут их по сети стенда. На время проверки включается тестовый профиль, рабочий вернётся сам.'
            : 'На флешке нет набора проверки (Профили/Проверка и Ролики): путь видео и обнаружения проверены не будут.'}</Banner>}
        {error && <Banner kind="err" icon="x">{error}</Banner>}
        {job?.result.firewall && !running && <Banner kind="warn" icon="lock" action={<button className="btn btn--sm" onClick={allowVideo}>Разрешить приём видео</button>}>
            {firewall || (mac ? 'Откроются настройки сети macOS. Проверьте доступ к MediaMTX на порту 8554.'
                : 'Windows спросит права администратора один раз: правило пропустит к ноутбуку только видео проверки (порт 8554).')}</Banner>}
        {job && <div style={{ marginBottom: 12 }}><JobPanel job={job} onClose={running ? undefined : clear} /></div>}
        {groups.length > 0 && <div className="chk-grid">{groups.map(g => {
            const items = rows.filter(r => r.group === g);
            return <div key={g} className={`chk ${items.some(r => r.state === 'err') ? 'is-err' : ''}`}>
                <div className="chk-h"><b>{g}</b><span className="spacer">{items.length}</span></div>
                {items.map((r, i) => <div key={i} className={`chk-r ${r.state === 'err' ? 'is-err' : ''}`}>
                    {r.state === 'skip' ? <span className="mk todo" /> : <span className={`mk ${r.state}`}><Ico name={MARK[r.state]} /></span>}
                    <span>{r.title}{r.why && <span className="why">{r.why}</span>}</span><span className="v">{r.value}</span></div>)}
            </div>;
        })}</div>}
    </>;
}

function Wipe({ product }: Props) {
    const [totals, setTotals] = useState<{ journal: number; journal_records: number; archive: number; logs: number } | null>(null);
    const [measureError, setMeasureError] = useState<string | null>(null);
    const [confirm, setConfirm] = useState(false);
    const [serial, setSerial] = useState('');
    const { job, error, start, clear } = useStationJob(product, ['wipe']);
    const expected = product.details.card?.serial || '';
    const measure = async () => {
        setMeasureError(null);
        try { setTotals(await call(`/api/wipe/measure?master=${product.master}`)); } catch (e) { setMeasureError((e as Error).message); }
    };
    useEffect(() => { measure(); }, [product.master]);
    const list = totals && <div className="wipe-list">
        <span>Журнал</span><span className="num">{totals.journal_records} записей · {gb(totals.journal)}</span>
        <span>Архив видео</span><span className="num">{gb(totals.archive)}</span>
        <span>Логи ядра</span><span className="num">{gb(totals.logs)}</span>
        <span>Очереди протоколов</span><span className="num">удаляются</span></div>;
    return <>
        <Head title="Очистка" text="Данные, созданные проверкой, удаляются сами. Здесь — полная очистка данных изделия, например перед передачей на другую машину." />
        {error && <Banner kind="err" icon="x">{error}</Banner>}
        {measureError && <Banner kind="err" icon="x">{measureError}</Banner>}
        {job && <div style={{ marginBottom: 12, maxWidth: 560 }}><JobPanel job={job} onClose={clear} /></div>}
        <div className="card" style={{ maxWidth: 560 }}><div className="card-b">{list || <span className="spin" />}
            <div className="wipe-keep">Остаются: профиль, реестр плат, карточка машины, роли, версия, карта.</div></div>
            <div className="card-f">{!expected && <span className="muted" style={{ fontSize: 12 }}>Сначала заполните номер в карточке машины.</span>}
                <button className="btn btn--err spacer" disabled={!expected || job?.state === 'running'} onClick={() => { setSerial(''); setConfirm(true); }}>Очистить данные изделия…</button></div></div>
        {confirm && <Modal title={`Очистить данные ${product.name}`} onClose={() => setConfirm(false)} footer={<>
            <button className="btn spacer" onClick={() => setConfirm(false)}>Отмена</button>
            <button className="btn btn--err" disabled={serial.trim() !== expected} onClick={() => { setConfirm(false); start('/api/wipe', { master: product.master, confirm: serial }); }}>Стереть данные</button>
        </>}>
            {list}
            <div className="wipe-keep">Профиль, реестр плат, карточка машины и роли останутся. Вернуть удалённое нельзя.</div>
            <label className="lf" style={{ marginTop: 14 }}><span>Введите номер машины <b style={{ color: 'var(--fg)' }}>{expected}</b>, чтобы подтвердить</span>
                <input className="inp inp--wide" value={serial} onChange={e => setSerial(e.target.value)} autoFocus /></label>
        </Modal>}
    </>;
}

