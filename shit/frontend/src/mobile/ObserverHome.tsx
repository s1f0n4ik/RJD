import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Link, useLocation, useOutletContext } from 'react-router-dom';
import { Icon, type IconName } from '../app/Icons';
import { EASE_OUT, reducedMotion } from '../app/motion';
import { detClass } from '../features/neural/components/journal/DetectionRow';
import { durationLabel, fmtTime } from '../features/neural/components/journal/format';
import { useCameraNames } from '../features/neural/components/journal/useCameraNames';
import { useClassResolver } from '../features/neural/components/journal/useClassResolver';
import { connState, PILL_LABEL } from '../features/krsps/components/ModuleBits';
import type { GwModbusModule, GwStatus } from '../features/krsps/types';
import { humanizeError } from '../features/krsps/utils/errors';
import { KIND_TITLE, machineImage, machineKind } from '../screens/configurations/machine-kind';
import { deviceMetrics, formatBytes, formatPair, lastSeenTime, sinceLabel, uptimeLabel } from '../screens/devices/model';
import {
    ago, cameraLine, cameraName, clock, duration, plural, RANK, ru, slotKey, slotName, slotState, TIME_STALE_MS, useObserverHome,
    type ObserverHomeModel, type Sys,
} from '../screens/home/observer-model';
import { MODULE_LABEL as KRSPS_LABEL } from '../screens/krsps/sections';
import type { ShellContext } from './MobileShell';

type Row = Sys | 'prof';

// Подсистемы в порядке табло рабочего места; профиль — последним
const ROWS: Array<{ id: Row; title: string; icon: IconName }> = [
    { id: 'dev', title: 'Устройства', icon: 'dev' },
    { id: 'st', title: 'Накопители', icon: 'arch' },
    { id: 'cam', title: 'Камеры', icon: 'cam' },
    { id: 'kr', title: 'АС КРСПС', icon: 'gate' },
    { id: 'nn', title: 'Техническое зрение', icon: 'eye' },
    { id: 'det', title: 'Обнаружения', icon: 'list' },
    { id: 'prof', title: 'Профиль', icon: 'kit' },
];

const SLOT_STATE: Record<string, string> = { starting: 'запуск', stopping: 'остановка', stopped: 'остановлен' };
const METRICS: Record<string, string> = { cpu: 'ЦП', mem: 'ОЗУ', temp: '' };

const Seps = ({ parts, className }: { parts: ReactNode[]; className?: string }) => (
    <span className={`seps${className ? ` ${className}` : ''}`}>{parts.filter(Boolean).map((p, i) => <span key={i}>{p}</span>)}</span>
);

const SkRows = ({ n }: { n: number }) => (
    <div className="m-skrows">{Array.from({ length: n }, (_, i) => <span key={i} className="skel" style={{ width: `${[62, 48, 70, 55][i % 4]}%` }} />)}</div>
);

const None = ({ title, text, mute }: { title: string; text?: string; mute?: boolean }) => (
    <div className={`card-none${mute ? ' is-mute' : ''}`}><b>{title}</b>{text && <span>{text}</span>}</div>
);

// ── Содержимое подсистем: те же блоки, что на рабочем месте, строками телефона ──

function Devices({ m }: { m: ObserverHomeModel }) {
    if (!m.devices.length) return <None title="Устройства не добавлены" text="Ни одно вычислительное устройство не подключено." />;
    return (
        <>
            {[...m.devices].sort((a, b) => Number(a.status === 'online') - Number(b.status === 'online')).map(d => {
                const online = d.status === 'online';
                const metrics = deviceMetrics(d).filter(x => x.key in METRICS && x.tone !== 'dim');
                return (
                    <div key={d.id} className={`m-li${online ? '' : ' is-off'}`} data-fault={`dev-${d.id}`}>
                        <span className={`hm-dot ${online ? 'ok' : 'err'}`} />
                        <div className="t">
                            <b>{d.name}<small>{d.ip}</small></b>
                            {online ? (
                                <span className="seps">
                                    {metrics.map(x => (
                                        <span key={x.key} className={x.tone === 'warn' || x.tone === 'err' ? `is-${x.tone}` : undefined}>
                                            {METRICS[x.key] && `${METRICS[x.key]} `}{x.key === 'mem' ? `${Math.round(x.pct)} %` : x.value}
                                        </span>
                                    ))}
                                </span>
                            ) : (
                                <Seps className="is-err" parts={[`не в сети ${sinceLabel(d.last_seen)}`, `последний ответ ${lastSeenTime(d.last_seen)}`]} />
                            )}
                        </div>
                        {online && <div className="v">{uptimeLabel(d.telemetry?.uptime_sec)}<small>в работе</small></div>}
                    </div>
                );
            })}
        </>
    );
}

function Storage({ m }: { m: ObserverHomeModel }) {
    if (!m.devices.length) return <None title="Накопителей нет" text="Накопители появятся вместе с устройствами." mute />;
    return (
        <>
            {m.devices.map(d => {
                const pool = m.pools[d.id];
                if (pool === undefined) return <SkRows key={d.id} n={1} />;
                if (pool === null) {
                    return (
                        <div key={d.id} className="m-disk is-warn" data-fault={`st-${d.id}`}>
                            <div className="h"><b>{d.name}</b><span className="num">—</span></div>
                            <div className="note" style={{ margin: 0 }}>хранилище не отвечает</div>
                        </div>
                    );
                }
                const s = pool.summary;
                const stale = !!m.poolErrors[d.id];
                const share = (bytes: number) => (s.total_bytes ? Math.max(0, (bytes / s.total_bytes) * 100) : 0);
                const other = Math.max(0, s.used_bytes - s.records_bytes - s.journal_bytes);
                // Запись по кругу — жёлтая пометка, писать некуда — красная, как на рабочем месте
                const tone = stale ? ' is-warn' : s.state === 'stuck' ? ' is-err' : s.state === 'ring' ? ' is-warn' : '';
                const note = stale ? 'нет связи, последние данные' : s.state === 'stuck' ? 'писать некуда' : s.state === 'ring' ? 'удаляются старые записи' : '';
                return (
                    <div key={d.id} className={`m-disk${tone}`} data-fault={`st-${d.id}`}>
                        <div className="h"><b>{d.name}</b><span className="num">{formatPair(s.used_bytes, s.total_bytes)}</span></div>
                        {note && <div className="note">{note}</div>}
                        <div className="bar bar--split">
                            <i className="dk-ar" style={{ width: `${share(s.records_bytes)}%` }} />
                            <i className="dk-jr" style={{ width: `${share(s.journal_bytes)}%` }} />
                            <i className="dk-ot" style={{ width: `${share(other)}%` }} />
                        </div>
                        {pool.volumes.filter(v => v.state !== 'online' && v.enabled).map(v => (
                            <div key={v.id} className={`disk-off${v.state === 'readonly' ? ' is-ro' : ''}`} data-fault={`vol-${d.id}-${v.id}`}>
                                <Icon name={v.state === 'readonly' ? 'lock' : 'unlink'} size={13} />
                                <span>«{v.name}» {v.state === 'readonly' ? 'только для чтения' : 'не подключён'}</span>
                                {v.records_bytes > 0 && <span className="num">{formatBytes(v.records_bytes)} архива</span>}
                            </div>
                        ))}
                    </div>
                );
            })}
            <div className="m-disk-lg">
                <div className="m-lg">
                    <span><i className="dk-ar" />Архив</span>
                    <span><i className="dk-jr" />Журнал</span>
                    <span><i className="dk-ot" />Прочее</span>
                    <span><i className="dk-fr" />Свободно</span>
                </div>
            </div>
        </>
    );
}

function Cameras({ m }: { m: ObserverHomeModel }) {
    if (!m.cameras.length) {
        return <None title="Камеры не добавлены" text={m.activeProfile === null ? 'Камеры появятся, когда администратор выберет профиль машины.' : undefined} mute />;
    }
    const rows = m.cameras.map((c, i) => ({ c, i, line: cameraLine(c) })).sort((a, b) => RANK[b.line.tone] - RANK[a.line.tone] || a.i - b.i);
    return (
        <>
            {rows.map(({ c, line }) => (
                <div key={c.id} className={`m-cam is-${line.tone}`} data-fault={line.fault || undefined}>
                    <span className={`hm-dot ${line.tone}`} />
                    <span className="nm">{cameraName(c)}{c.device_name && <small>{c.device_name}</small>}</span>
                    <span className="st">{line.tone === 'ok' ? '' : line.label}</span>
                </div>
            ))}
        </>
    );
}

function Tile({ cap, value, tone, sub, fault }: { cap: string; value: string; tone?: 'err' | 'warn' | ''; sub?: string; fault?: string }) {
    return (
        <div className={`m-tile${tone ? ` is-${tone}` : ''}`} data-fault={fault}>
            <span className="c">{cap}</span>
            <b>{value}</b>
            <span className="s">{sub}</span>
        </div>
    );
}

// Плитки как на рабочем месте: у Modbus — ведущий, очередь, порт и время, у остальных — связь модуля
function KrspsTiles({ status }: { status: GwStatus }) {
    if (!status.modules.length) return <None title="В конфигурации нет модулей" mute />;
    return (
        <div className="m-tiles">
            {status.modules.flatMap(mod => {
                const st = connState(mod);
                const port = (
                    <Tile
                        key={`${mod.id}-port`}
                        cap={mod.transport === 'modbus' ? 'Порт' : KRSPS_LABEL[mod.id] ?? mod.title}
                        value={PILL_LABEL[st]}
                        tone={st === 'err' ? 'err' : st === 'wait' ? 'warn' : ''}
                        sub={st === 'err' ? humanizeError(mod.connection.error) : ''}
                        fault={`kr-${mod.id}`}
                    />
                );
                if (mod.transport !== 'modbus') return [port];
                const { master, queue, time } = mod as unknown as GwModbusModule;
                const heard = time.age_ms >= 0;
                const stale = heard && time.age_ms > TIME_STALE_MS;
                return [
                    <Tile
                        key={`${mod.id}-master`}
                        cap="Ведущий"
                        value={master.online ? 'На связи' : master.age_ms >= 0 ? 'Не в сети' : 'Не опрашивала'}
                        tone={!master.online && master.age_ms >= 0 ? 'err' : ''}
                        sub={!master.online && master.age_ms >= 0 ? ago(master.age_ms) : ''}
                        fault="kr-master"
                    />,
                    <Tile
                        key={`${mod.id}-queue`}
                        cap="Очередь записей"
                        value={queue.visible ? `${queue.visible} ждут чтения` : 'Пуста'}
                        tone={queue.visible && !master.online ? 'warn' : ''}
                        fault="kr-master"
                    />,
                    port,
                    <Tile
                        key={`${mod.id}-time`}
                        cap="Время АС КРСПС"
                        value={heard ? clock(time.unix_s * 1000) : 'Не приходило'}
                        tone={stale ? 'warn' : ''}
                        sub={stale ? `${ago(time.age_ms)} назад` : ''}
                    />,
                ];
            })}
        </div>
    );
}

function Krsps({ m }: { m: ObserverHomeModel }) {
    if (!m.hasKrsps) return <None title="Не настроена" text="В действующем профиле нет обмена с АС КРСПС." mute />;
    if (m.krsps === undefined) return <SkRows n={2} />;
    if (m.krsps === null) return <None title="Шлюз не отвечает" text="Состояние обмена с АС КРСПС неизвестно." />;
    return <KrspsTiles status={m.krsps} />;
}

function Neural({ m }: { m: ObserverHomeModel }) {
    if (!m.hasNeural) return <None title="Не назначено" text="В действующем профиле нет технического зрения." mute />;
    if (m.neural === undefined) return <SkRows n={3} />;
    if (m.neural === null) return <None title="Модуль не отвечает" text="Состояние слотов неизвестно." />;
    if (!m.neuralEntries.length) return <None title="Слотов нет" text="Техническое зрение не назначено ни одной плате." mute />;
    return (
        <>
            {m.neuralEntries.map(entry => (
                <div key={entry.device_id} className="m-nb" data-fault={entry.state === 'ok' ? undefined : entry.state === 'offline' ? `dev-${entry.device_id}` : `nn-${entry.device_id}`}>
                    <div className="m-nb-h">
                        {entry.device_name}
                        {entry.state === 'offline' && <span className="bad">не отвечает</span>}
                        {entry.state === 'no_module' && <span className="warn">нет модуля</span>}
                    </div>
                    {entry.state === 'ok' && (entry.slots ?? []).map(s => {
                        const state = slotState(s);
                        const tone = state === 'running' ? 'ok' : state === 'error' ? 'err' : 'off';
                        return (
                            <div key={slotKey(entry.device_id, s)} className="m-slot" data-fault={slotKey(entry.device_id, s)}>
                                <span className={`hm-dot ${tone}`} />
                                <span className="nm">{slotName(s, m.cameras)}</span>
                                {state === 'running'
                                    ? <><span className="num">{ru(s.fps)} к/с</span><span className="num">{Math.round(s.infer_ms)} мс</span></>
                                    : <span className={`st${state === 'error' ? ' is-err' : ''}`}>{state === 'error' ? `ошибка ${s.code}` : SLOT_STATE[state]}</span>}
                            </div>
                        );
                    })}
                    {entry.state === 'ok' && !entry.slots?.length && <div className="m-slot"><span /><span className="nm muted">слотов нет</span></div>}
                </div>
            ))}
        </>
    );
}

function Detections({ m }: { m: ObserverHomeModel }) {
    const { resolve } = useClassResolver();
    const { cameraName: journalCamera } = useCameraNames();
    if (m.journalDown) return <None title="Журнал не отвечает" text="Последние обнаружения появятся, когда журнал снова ответит." />;
    if (!m.journalLoaded) return <SkRows n={4} />;
    if (!m.detections.length) return <None title="Обнаружений пока не было" mute />;
    return (
        <>
            {m.detections.map(det => {
                const cls = detClass(det, resolve);
                return (
                    <Link className="m-li" key={det.id} to="/neural/journal" state={{ open: det.id }}>
                        <div className="t">
                            <b className="num" style={{ fontSize: 14 }}>
                                {fmtTime(det.started_at)} <span className="muted" style={{ fontWeight: 400, fontSize: 12 }}>{journalCamera(det.camera_id)}</span>
                            </b>
                            <span className="seps"><span>{det.tracks} тр.</span><span>{durationLabel(det)}</span></span>
                        </div>
                        <span className="tag"><i className="sw-col" style={{ background: cls.color }} />{cls.name}</span>
                    </Link>
                );
            })}
        </>
    );
}

function Profile({ m }: { m: ObserverHomeModel }) {
    const p = m.activeProfile;
    if (p === undefined) return <SkRows n={2} />;
    if (p === null) return <div className="m-pf is-none"><span className="t"><b>Не выбран</b><span>Профиль выбирает администратор</span></span></div>;
    // Тип машины по интеграции профиля; бэкенд до 1.0.5 её не шлёт — тогда по активной конфигурации шлюза
    const kind = machineKind(p.integration ?? m.gateway?.id ?? '');
    const machine = [p.machine?.series, p.machine?.serial && `№ ${p.machine.serial}`].filter(Boolean).join(' ');
    const saved = p.saved_at ? new Date(p.saved_at * 1000).toLocaleDateString('ru-RU') : '';
    return (
        <div className="m-pf">
            <img src={machineImage(kind)} alt={`${KIND_TITLE[kind]}, вид сбоку`} className={kind === 'rsm' || kind === 'iskra' ? '' : 'is-plan'} />
            <span className="t">
                <b>{p.name}</b>
                {machine && <span>{machine}</span>}
                {p.version ? <span>версия {p.version}{saved && ` от ${saved}`}</span> : null}
            </span>
        </div>
    );
}

const BODY: Record<Row, ComponentType<{ m: ObserverHomeModel }>> = {
    dev: Devices, st: Storage, cam: Cameras, kr: Krsps, nn: Neural, det: Detections, prof: Profile,
};

// Сводка подсистемы в строке: подпись, значение, точка тона
function summary(m: ObserverHomeModel, id: Row): { small: ReactNode; big: string; unit: string; word: boolean; tone: string; wait: boolean } {
    if (id === 'prof') {
        const p = m.activeProfile;
        const kind = machineKind(p?.integration ?? m.gateway?.id ?? '');
        const machine = [p?.machine?.series, p?.machine?.serial && `№ ${p.machine.serial}`].filter(Boolean).join(' ');
        return {
            small: p ? [machine, p.version && `версия ${p.version}`].filter(Boolean).join(' · ') || p.name : p === null ? 'не выбран' : '',
            big: p ? KIND_TITLE[kind] : '—', unit: '', word: true, tone: '', wait: p === undefined,
        };
    }
    const c = m.cells[id];
    if (c.tone === 'wait') return { small: '', big: '', unit: '', word: false, tone: '', wait: true };
    const modbus = m.modbus;
    const lastDet = m.detections[0];
    const small = c.note ?? {
        dev: 'все в сети',
        st: m.devices.length > 1 ? 'занято на всех платах' : 'занято',
        cam: 'все в работе',
        kr: modbus ? (modbus.queue.visible ? `${modbus.queue.visible} ждут чтения` : 'очередь пуста') : 'модули на связи',
        nn: `${m.neuralEntries.length} ${plural(m.neuralEntries.length, 'плата', 'платы', 'плат')}`,
        det: lastDet ? `последнее в ${fmtTime(lastDet.started_at)}` : 'пока не было',
    }[id];
    const tone = m.lost || c.tone === 'off' ? '' : c.tone;
    // У накопителей значение уже с единицей: под ним — что оно значит
    return { small, big: c.value, unit: c.unit ?? (id === 'st' && c.value !== '—' ? 'занято' : ''), word: !!c.word, tone, wait: false };
}

/** Главная наблюдателя на телефоне: вердикт, «Требует внимания» и подсистемы строками с раскрытием */
export default function ObserverHome() {
    const { username, onLogout } = useOutletContext<ShellContext>();
    const { state } = useLocation();
    const m = useObserverHome();
    const scrollRef = useRef<HTMLDivElement>(null);
    // Строка с неисправностью раскрыта, пока наблюдатель сам её не свернёт
    const [manual, setManual] = useState<Partial<Record<Row, boolean>>>({});
    const [target, setTarget] = useState<{ sys: Sys; fault?: string; n: number } | null>(null);
    const closed = (state as { closed?: string } | null)?.closed;

    const bad = (id: Row) => id !== 'prof' && !m.lost && (m.cells[id].tone === 'err' || m.cells[id].tone === 'warn');
    const isOpen = (id: Row) => manual[id] ?? bad(id);
    const toggle = (id: Row) => setManual(previous => ({ ...previous, [id]: !isOpen(id) }));

    // Переход из «Требует внимания»: подсистема раскрывается, прокрутка к ней, затронутые строки подсвечиваются
    useEffect(() => {
        if (!target) return;
        const block = scrollRef.current?.querySelector<HTMLElement>(`#m-home-${target.sys}`);
        if (!block) return;
        const calm = reducedMotion();
        block.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
        if (calm) return;
        const rows = target.fault ? block.querySelectorAll<HTMLElement>(`[data-fault="${target.fault}"]`) : [];
        (rows.length ? [...rows] : [block]).forEach(row =>
            row.animate([{ backgroundColor: 'rgba(104,165,255,.14)', offset: 0 }], { duration: 1700, easing: EASE_OUT }));
    }, [target]);

    const goTo = (sys: Sys, fault?: string) => {
        setManual(previous => ({ ...previous, [sys]: true }));
        setTarget(previous => ({ sys, fault, n: (previous?.n ?? 0) + 1 }));
    };

    const link = (id: Row) => (
        id === 'cam' ? <Link className="m-lnk" to="/cameras">Камеры ›</Link>
        : id === 'kr' && m.hasKrsps ? <Link className="m-lnk" to="/krsps">Подробнее ›</Link>
        : id === 'det' && m.hasNeural ? <Link className="m-lnk" to="/neural/journal">Журнал ›</Link>
        : null
    );

    return (
        <section className="m-screen">
            <div className={`m-scroll${m.lost ? ' is-stale' : ''}`} ref={scrollRef}>
                <div className={`m-verdict is-${m.verdict.tone}`} key={m.verdict.text}>
                    <span className={`hm-dot ${m.verdict.tone}`} />
                    <div><b>{m.verdict.text}</b>{m.verdict.note && <small>{m.verdict.note}</small>}</div>
                </div>

                {closed && (
                    <div className="banner is-info">
                        <Icon name="lock" />
                        <span>Раздел «{closed}» открывается только на рабочем месте. Вы на главной.</span>
                    </div>
                )}
                {m.lost && (
                    <div className="banner">
                        <Icon name="warn" />
                        <span>Нет связи с сервером. Показаны последние полученные данные.</span>
                    </div>
                )}
                {m.activeProfile === null && (
                    <div className="banner is-info">
                        <Icon name="kit" />
                        <span><b>Профиль не выбран.</b> Камеры, отображение и модули откроются после выбора профиля машины. Профиль выбирает администратор.</span>
                    </div>
                )}

                {!m.lost && m.faults.length > 0 && (
                    <>
                        <div className="m-grp">Требует внимания<span className="m-sp">{m.faults.length}</span></div>
                        {m.faults.map(f => (
                            <button key={f.key} type="button" className="m-fault" onClick={() => goTo(f.sys, f.key)}>
                                <span className={`hm-dot ${f.tone}`} />
                                <span className="t"><b>{f.title}</b><span>{f.short}</span></span>
                                {f.since !== undefined && <time>{duration(m.now - f.since)}</time>}
                            </button>
                        ))}
                    </>
                )}

                <div className="m-grp">Подсистемы</div>
                {ROWS.map(({ id, title, icon }) => {
                    const s = summary(m, id);
                    const open = isOpen(id);
                    const Body = BODY[id];
                    const more = link(id);
                    return (
                        <div key={id} className="m-blk" id={`m-home-${id}`}>
                            <button type="button" className={`m-stat is-tap${open ? ' is-open' : ''}`} aria-expanded={open} onClick={() => toggle(id)}>
                                <Icon name={icon} size={20} className="ico lead" />
                                <div className="k">{title}<small>{s.wait ? <span className="skel h10" style={{ width: 110 }} /> : s.small}</small></div>
                                {s.wait
                                    ? <div className="v"><span className="skel h16" style={{ width: 54, marginLeft: 'auto' }} /></div>
                                    : <div className="v"><b className={s.word ? `is-word${s.tone === 'err' ? ' is-err' : ''}` : undefined}>{s.big}</b>{s.unit}</div>}
                                {id !== 'prof' && <span className={`dot ${s.tone}`} />}
                                <Icon name="chev" size={14} className="m-chev" />
                            </button>
                            {open && (
                                <div className="m-cd-wrap">
                                    <div className="m-cd is-blk">
                                        <Body m={m} />
                                        {more && <div className="m-cd-more">{more}</div>}
                                    </div>
                                </div>
                            )}
                        </div>
                    );
                })}

                <div className="m-who">
                    <div className="m-avatar">{(username.slice(0, 2) || 'ОП').toUpperCase()}</div>
                    <div className="t">
                        <b>{username || 'Оператор'}</b>
                        <span>Наблюдатель</span>
                    </div>
                    <button type="button" className="btn btn--ghost" onClick={onLogout}>
                        <Icon name="exit" size={18} />Выйти
                    </button>
                </div>
            </div>
        </section>
    );
}
