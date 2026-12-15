import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { Icon } from '../app/Icons';
import { Seg } from '../app/Modal';
import { Select } from '../app/Select';
import { useToast } from '../app/Toast';
import { isAdmin } from '../app/role';
import { krspsApi } from '../features/krsps/api/client';
import { connState, PILL_LABEL, PILL_TONE, RecordRow } from '../features/krsps/components/ModuleBits';
import type { GwModbusModule, GwModbusRecent, GwModule, GwPacketField, GwTime } from '../features/krsps/types';
import { fieldText, type Dictionaries } from '../features/krsps/utils/dictionaries';
import { humanizeError } from '../features/krsps/utils/errors';
import { formatBytes, formatInt } from '../features/krsps/utils/format';
import { ago, BLOCK_CAPS, clock, coord, day, exchangeNote, FILTERS, hex, KIND, passes, SILENCE_MS, STATUS, type Filter } from '../features/krsps/utils/modbus';
import { sourceNote, tzLabel, TZ_OPTIONS } from '../features/krsps/utils/time';
import { MODULE_LABEL, SERVICE_SECTIONS } from '../screens/krsps/sections';
import { useKrspsGateway } from '../screens/krsps/useKrspsGateway';
import { duration, plural } from '../screens/home/observer-model';
import KrspsSettings from './KrspsSettings';
import { moduleLine, SETTINGS_TITLE } from './krsps-settings';
import type { ShellContext } from './MobileShell';

const TONE_CLASS: Record<string, string> = { ok: 'is-ok', err: 'is-err', wait: 'is-warn', off: '' };

const Seps = ({ parts }: { parts: Array<string | false | null | undefined> }) => (
    <span className="seps">{parts.filter(Boolean).map((p, i) => <span key={i}>{p}</span>)}</span>
);

function Tile({ cap, dot, value, tone, sub }: { cap: string; dot?: string; value: ReactNode; tone?: string; sub?: ReactNode }) {
    return (
        <div className={`m-tile${tone ? ` ${tone}` : ''}`}>
            <span className="c">{dot !== undefined && <span className={`dot ${dot}`} />}{cap}</span>
            <b>{value}</b>
            <span className="s">{sub}</span>
        </div>
    );
}

// Строка входа в параметры модуля — только администратору
function SettingsEntry({ module, onOpen }: { module: GwModule; onOpen: () => void }) {
    return (
        <button type="button" className="m-li m-go" onClick={onOpen}>
            <Icon name="tune" size={20} className="ico lead" />
            <div className="t">
                <b>{SETTINGS_TITLE[module.transport] ?? 'Параметры'}</b>
                <span>{moduleLine(module)}</span>
            </div>
            <Icon name="chev" size={14} className="m-chev" />
        </button>
    );
}

// Поля записи с ключом словаря получают расшифровку по словарям мастера
const textOf = (f: GwPacketField, dicts: Dictionaries) => (f.dict ? fieldText(dicts, f.dict, f.value) : '');

// Запись строкой: первое поле с расшифровкой — заголовок, остальные краткие поля — подписью
function RecordLine({ r, win, tzMs, dicts }: { r: GwModbusRecent; win: boolean; tzMs: number; dicts: Dictionaries }) {
    const [label, tone] = STATUS[r.status];
    const brief = r.fields.filter(f => f.brief);
    const head = brief.find(f => textOf(f, dicts)) ?? brief[0];
    const rest = brief.filter(f => f !== head).map(f => textOf(f, dicts) || `${f.label} ${f.value}`);
    const hidden = r.status === 'hidden';
    return (
        <div className={`m-rec${win ? ' is-win' : ''}${r.status === 'read' || r.status === 'dropped' ? ' is-read' : ''}`}>
            <span className="no">
                {r.number}
                <small className={hidden ? 'is-board' : undefined} title={hidden ? 'по часам платы' : day(r.ts + tzMs)}>{clock(r.ts + tzMs)}</small>
            </span>
            <div className="t">
                <b>{head ? textOf(head, dicts) || `${head.label} ${head.value}` : `пакет ${r.packet}`}</b>
                <Seps parts={rest} />
            </div>
            <span className={`tag ${tone}`}>{label}</span>
        </div>
    );
}

function ModbusView({ module, dicts, tzMin, admin, onEdit }: { module: GwModbusModule; dicts: Dictionaries; tzMin: number; admin: boolean; onEdit: () => void }) {
    const [filter, setFilter] = useState<Filter>('all');
    const { connection: c, slave, master, time, gps, state, counters, log, queue } = module;
    const tzMs = tzMin * 60_000;
    const st = connState(module);
    const portErr = humanizeError(c.error);
    const parity = c.parity === 'even' ? 'E' : c.parity === 'odd' ? 'O' : 'N';
    const line = `${c.baud ?? 115200} ${c.data_bits ?? 8}${parity}${c.stop_bits ?? 1}`;
    const device = (c.device ?? '/dev/ttyUSB0').replace(/^\/dev\//, '');
    const hasTime = time.age_ms >= 0;
    const hasGps = gps.age_ms >= 0;
    // Очередь по порядку чтения, за ней прочитанные и выброшенные от свежих
    const waiting = queue.recent.filter(e => e.status === 'queued' || e.status === 'hidden').reverse();
    const done = queue.recent.filter(e => e.status === 'read' || e.status === 'dropped');
    const earlier = queue.visible - queue.recent.filter(e => e.status === 'queued').length;
    const headNo = queue.head?.number;
    const mark = queue.last_mark;
    const packets = [...new Set([...(queue.head ? [queue.head] : []), ...queue.recent].map(r => r.packet))];
    const shown = log.filter(e => passes(filter, e));
    const badRegs = state.registers.filter(r => !r.ok).length;

    return (
        <>
            <div className="m-tiles is-raised">
                <Tile
                    cap="Порт"
                    dot={PILL_TONE[st]}
                    value={PILL_LABEL[st]}
                    tone={TONE_CLASS[st]}
                    sub={st === 'ok' || st === 'off' ? <Seps parts={[device, line]} /> : <Seps parts={[portErr.split(': ').pop() || device, !!c.attempt && `попытка ${c.attempt}`]} />}
                />
                <Tile
                    cap="АС КРСПС"
                    dot={master.online ? 'ok' : master.age_ms >= 0 ? 'err' : ''}
                    value={master.online ? 'На связи' : master.age_ms >= 0 ? 'Не в сети' : 'Не опрашивала'}
                    tone={master.online ? 'is-ok' : master.age_ms >= 0 ? 'is-err' : ''}
                    sub={master.age_ms >= 0 && (master.online ? `запрос ${ago(master.age_ms)} назад` : ago(master.age_ms))}
                />
                <Tile
                    cap="Время АС КРСПС"
                    dot={hasTime && time.age_ms <= SILENCE_MS ? 'ok' : 'warn'}
                    value={hasTime ? clock(time.unix_s * 1000 + tzMs) : 'Не приходило'}
                    tone={hasTime ? '' : 'is-warn'}
                    sub={hasTime ? `${ago(time.age_ms)} назад` : `скрыто ${formatInt(queue.hidden)}`}
                />
                <Tile
                    cap="Координаты"
                    dot={gps.valid ? 'ok' : 'warn'}
                    value={hasGps ? <><span>{coord(gps.lat, 'N', 'S')}</span><span>{coord(gps.lon, 'E', 'W')}</span></> : 'Не приходили'}
                    tone={hasGps ? '' : 'is-warn'}
                    sub={hasGps && `${ago(gps.age_ms)} назад`}
                />
            </div>
            {c.error && (
                <div className="banner is-err">
                    <Icon name="warn" />
                    <span>Порт: {portErr}{!!c.attempt && <><br /><span className="num">попытка {c.attempt}</span></>}</span>
                </div>
            )}
            {admin && <SettingsEntry module={module as unknown as GwModule} onOpen={onEdit} />}

            <div className="m-grp">Записи для АС КРСПС{packets.length > 0 && <span className="m-sp">пакет {packets.join(', ')}</span>}</div>
            <div className="m-kpis">
                <div className={queue.visible && !master.online ? 'is-warn' : ''}><b>{formatInt(queue.visible)}</b><span>ждут чтения</span></div>
                <div className={queue.hidden ? 'is-warn' : ''}><b>{formatInt(queue.hidden)}</b><span>скрыто</span></div>
                <div className={queue.dropped ? 'is-err' : ''}><b>{formatInt(queue.dropped)}</b><span>выброшено</span></div>
                <div className={!mark ? 'is-none' : mark.ok ? '' : 'is-warn'}><b>{mark ? (mark.age_ms < 60_000 ? ago(mark.age_ms) : duration(mark.age_ms)) : '—'}</b><span>{mark && !mark.ok ? 'отклонена' : 'отметка'}</span></div>
            </div>
            {[...waiting, ...done].map(e => (
                <RecordLine key={`${e.number}-${e.status}-${e.ts}`} r={e} tzMs={tzMs} dicts={dicts} win={e.status === 'queued' && e.number === headNo} />
            ))}
            {earlier > 0 && <div className="m-more">ещё {formatInt(earlier)} ждут чтения</div>}
            {queue.recent.length === 0 && <div className="m-cnt">Записей пока не было</div>}

            <div className="m-grp">Обмен с АС КРСПС<span className="m-sp">последние {log.length}</span></div>
            <div className="m-kpis c3">
                <div><b>{formatInt(counters.requests)}</b><span>запросов</span></div>
                <div className={counters.crc_errors ? 'is-warn' : ''}><b>{formatInt(counters.crc_errors)}</b><span>ошибок CRC</span></div>
                <div className={counters.exceptions ? 'is-warn' : ''}><b>{formatInt(counters.exceptions)}</b><span>исключений</span></div>
            </div>
            <Seg>
                {FILTERS.map(([f, label]) => (
                    <button key={f} type="button" className={filter === f ? 'is-on' : ''} onClick={() => setFilter(f)}>{label}</button>
                ))}
            </Seg>
            {shown.map(e => {
                const bad = !!(e.exception || e.detail.error);
                return (
                    <div key={e.seq} className="m-xch">
                        <span className="tm">{clock(e.ts + tzMs)}.{String(e.ts % 1000).padStart(3, '0')}</span>
                        <span className={`mb-fc ${bad ? 'ex' : e.function === 4 ? 'rd' : 'wr'}`}>{hex(e.function, 2)}</span>
                        <span className="rg">
                            {e.count > 1 ? `${hex(e.reg)}–${hex(e.reg + e.count - 1)}` : e.count ? hex(e.reg) : '—'} · {KIND[e.kind] ?? '—'}
                        </span>
                        <span className={`n seps${bad ? ' is-err' : ''}`}>
                            {[e.address === 0 && 'всем', ...exchangeNote(e)].filter(Boolean).map((p, i) => <span key={i}>{p}</span>)}
                        </span>
                    </div>
                );
            })}
            {shown.length === 0 && <div className="m-cnt">{log.length ? 'Под фильтр ничего не попало' : 'Обмена пока не было'}</div>}

            <details className="m-fold">
                <summary>
                    <Icon name="chev" size={14} />
                    Регистры устройства
                    <span className={`sp${badRegs ? ' is-err' : ''}`}>{badRegs ? `${badRegs} не в норме` : `адрес ${slave.address}`}</span>
                </summary>
                <div className="m-fold-b">
                    {module.block.map((v, i) => (
                        <div key={`b${i}`} className="m-reg">
                            <span className="hm-dot off" />
                            <span className="a">0x{hex(0x1000 + i)}</span>
                            <span className="nm">{i === 1 && slave.release ? `версия ${slave.release}` : BLOCK_CAPS[i]}</span>
                            <span className="v">{v}</span>
                        </div>
                    ))}
                    {state.registers.map(r => (
                        <div key={r.addr} className="m-reg">
                            <span className={`hm-dot ${r.ok ? 'ok' : 'err'}`} />
                            <span className="a">0x{hex(r.addr)}</span>
                            <span className="nm">{r.label}</span>
                            <span className="v">{r.value}</span>
                        </div>
                    ))}
                </div>
            </details>
        </>
    );
}

function WsView({ module, admin, onEdit }: { module: GwModule; admin: boolean; onEdit: () => void }) {
    const st = connState(module);
    const stats = module.stats;
    const bytes = formatBytes(stats.bytes);
    const host = module.connection.url.replace(/^wss?:\/\//i, '').split('/')[0];
    return (
        <>
            <div className="m-tiles is-raised">
                <Tile
                    cap="Связь с ЦПУ"
                    dot={PILL_TONE[st]}
                    value={PILL_LABEL[st]}
                    tone={TONE_CLASS[st]}
                    sub={st === 'err' ? <Seps parts={[humanizeError(module.connection.error).split(': ').pop(), !!module.connection.attempt && `попытка ${module.connection.attempt}`]} /> : host}
                />
                <Tile cap="Отдано" value={formatInt(stats.messages)} sub="за сеанс" />
                <Tile cap="Обнаружений" value={formatInt(stats.detections)} sub={`изображений ${formatInt(stats.images)}`} />
                <Tile
                    cap="Передано"
                    value={`${bytes.value} ${bytes.unit}`}
                    tone={stats.undelivered ? 'is-warn' : ''}
                    sub={stats.undelivered ? `не доставлено ${formatInt(stats.undelivered)}` : `heartbeat ${formatInt(stats.heartbeats)}`}
                />
            </div>
            {module.connection.error && (
                <div className="banner is-err">
                    <Icon name="warn" />
                    <span>Связь: {humanizeError(module.connection.error)}{module.connection.retrying ? ' · переподключение идёт' : ''}</span>
                </div>
            )}
            {admin && <SettingsEntry module={module} onOpen={onEdit} />}
            <div className="m-grp">Последние сообщения<span className="m-sp">{stats.recent.length}</span></div>
            {stats.recent.length > 0
                ? <div className="m-recs">{stats.recent.map(r => <RecordRow key={r.seq} r={r} sentNote="БИУС принял" />)}</div>
                : <div className="m-cnt">Сообщений пока не было</div>}
        </>
    );
}

// Возраст кадра шины: мс до секунды, дальше секунды с десятой
const frameAge = (ms: number) => (ms < 0 ? 'кадров не было' : ms < 1000 ? `${Math.round(ms)} мс назад` : `${(ms / 1000).toFixed(1).replace('.', ',')} с назад`);

function CanView({ module, admin, onEdit }: { module: GwModule; admin: boolean; onEdit: () => void }) {
    const st = connState(module);
    const c = module.connection;
    const payload = module.payload;
    const summaries = module.summaries ?? [];
    return (
        <>
            <div className="m-tiles is-raised">
                <Tile
                    cap="Шина"
                    dot={PILL_TONE[st]}
                    value={PILL_LABEL[st]}
                    tone={TONE_CLASS[st]}
                    sub={st === 'err' ? humanizeError(c.error).split(': ').pop() : <Seps parts={[c.mode ?? 'socketcan', c.mode === 'slcan' ? c.device : c.iface]} />}
                />
                <Tile
                    cap="На шине сейчас"
                    value={payload?.count ? `${payload.count} ${plural(payload.count, 'обнаружение', 'обнаружения', 'обнаружений')}` : 'Пусто'}
                    sub={payload?.count ? <Seps parts={[`тип ${payload.type}`, `опасность ${payload.danger}`, payload.camera_no ? `кам. ${payload.camera_no}` : 'без номера']} /> : ''}
                />
            </div>
            {c.error && (
                <div className="banner is-err"><Icon name="warn" /><span>Шина: {humanizeError(c.error)}</span></div>
            )}
            {admin && <SettingsEntry module={module} onOpen={onEdit} />}
            <div className="m-grp">Сообщения<span className="m-sp">J1939</span></div>
            {summaries.map(s => (
                <div key={s.key} className={`m-can${s.enabled ? '' : ' is-off'}`}>
                    <span className={`dir ${s.dir}`}>{s.dir.toUpperCase()}</span>
                    <b>{s.title}</b>
                    <span className="age">{s.enabled ? frameAge(s.age_ms) : 'выключено'}</span>
                    <span className="by"><i>{s.id}</i>{s.age_ms >= 0 ? s.note || s.data : '—'}</span>
                </div>
            ))}
            {summaries.length === 0 && <div className="m-cnt">Шлюз не прислал список сообщений</div>}
        </>
    );
}

const two = (n: number) => String(n).padStart(2, '0');

// Время и GPS: часы тикают от смещения к часам шлюза; пояс меняет администратор
function TimeView({ time, offsetMs, synced, admin, onTime }: { time: GwTime | null; offsetMs: number; synced: boolean; admin: boolean; onTime: (t: GwTime) => void }) {
    const [nowMs, setNowMs] = useState(() => Date.now() + offsetMs);
    const offsetRef = useRef(offsetMs);
    offsetRef.current = offsetMs;
    const [tzBusy, setTzBusy] = useState(false);
    const toast = useToast();

    useEffect(() => {
        const t = window.setInterval(() => setNowMs(Date.now() + offsetRef.current), 100);
        return () => window.clearInterval(t);
    }, []);

    // Пояс — тот же, что в карточке машины: правка здесь меняет и её
    const changeTz = async (minutes: number) => {
        if (!time?.profile_id) return;
        setTzBusy(true);
        try {
            const result = await krspsApi.setTimeZone(minutes, time.profile_id);
            if (result.time) onTime(result.time);
            toast(result.applied ? 'Часовой пояс сохранён и применён' : 'Часовой пояс сохранён, ожидает применения',
                result.time ? '' : 'Снимок времени пока недоступен', result.applied && result.time ? 'ok' : 'info');
        } catch (error) {
            toast(error instanceof Error && error.message.includes('Source saved')
                ? 'Часовой пояс сохранён, но ещё не применён' : 'Не удалось сохранить часовой пояс', '', 'err');
        } finally {
            setTzBusy(false);
        }
    };

    const d = new Date(nowMs);
    const tzMinutes = time?.configured_tz_offset_min ?? time?.tz_offset_min ?? 180;
    const source = time?.source.time;
    const gps = time?.gps;
    const ok = source === 'can' || source === 'modbus' || source === 'ntp';
    const label = !synced ? 'ожидание шлюза'
        : source === 'can' ? 'синхронизировано по шине CAN'
        : source === 'modbus' ? 'синхронизировано по АС КРСПС'
        : source === 'ntp' ? 'синхронизировано по NTP'
        : 'часы шлюза';
    const tzOptions = TZ_OPTIONS.some(o => o.minutes === tzMinutes) ? TZ_OPTIONS : [...TZ_OPTIONS, { minutes: tzMinutes, label: tzLabel(tzMinutes) }];

    return (
        <>
            <div className="m-clock">
                <div className="c">{two(d.getUTCHours())}:{two(d.getUTCMinutes())}:{two(d.getUTCSeconds())}<small>.{String(d.getUTCMilliseconds()).padStart(3, '0')}</small></div>
                <div className="d"><Seps parts={[`${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`, `unix ${formatInt(Math.floor(nowMs / 1000))}`]} /></div>
                <span className={`pill ${!synced ? 'warn' : ok ? 'ok' : ''}`}><span className="dot" />{label}</span>
            </div>
            <div className="m-grp">Единое время ({tzLabel(time?.tz_offset_min)})<span className="m-sp">{sourceNote(source)}</span></div>
            <div className="m-kv">
                <span className="k">Часовой пояс</span>
                {admin ? (
                    <Select
                        value={String(tzMinutes)}
                        disabled={tzBusy || !synced || !time?.profile_id || !['complete', 'repairing'].includes(time.profile_phase ?? '')}
                        options={tzOptions.map(o => ({ value: String(o.minutes), label: o.label }))}
                        onChange={v => void changeTz(Number(v))}
                    />
                ) : (
                    <span className="v">{tzOptions.find(o => o.minutes === tzMinutes)?.label ?? tzLabel(tzMinutes)}</span>
                )}
            </div>
            <div className="m-grp">Координаты<span className="m-sp">{sourceNote(time?.source.gps)}</span></div>
            <div className="m-kv"><span className="k">Широта</span><span className="v">{gps ? coord(gps.lat, 'N', 'S') : '—'}</span></div>
            <div className="m-kv"><span className="k">Долгота</span><span className="v">{gps ? coord(gps.lon, 'E', 'W') : '—'}</span></div>
            <div className="m-kv"><span className="k">Скорость</span><span className="v">{gps && time?.source.gps !== 'modbus' ? `${gps.speed.toFixed(2).replace('.', ',')} м/с` : '—'}</span></div>
            <div className="m-kv">
                <span className="k">Данные</span>
                {!gps ? <span className="v">—</span>
                    : time?.source.gps === 'none' ? <span className="v warn">нет данных</span>
                    : <span className={`v ${gps.valid ? 'ok' : 'err'}`}>{gps.valid ? 'актуальны' : 'устарели'}</span>}
            </div>
        </>
    );
}

/** АС КРСПС на телефоне: состояние модулей активной конфигурации; администратору — их параметры */
export default function KrspsScreen() {
    const { role } = useOutletContext<ShellContext>();
    const admin = isAdmin(role);
    const navigate = useNavigate();
    const { section: urlSection = '' } = useParams();
    const gw = useKrspsGateway(!admin);
    const [section, setSection] = useState(urlSection);
    const [editing, setEditing] = useState<string | null>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const { status, failed } = gw;

    if (!status) {
        return (
            <section className="m-screen">
                {failed ? (
                    <div className="notice">
                        <Icon name="warn" />
                        <h2>АС КРСПС недоступна</h2>
                        <p>Сервис шлюза не отвечает. Раздел откроется, когда шлюз снова ответит.</p>
                        <button type="button" className="btn" onClick={() => navigate('/')}>На главную</button>
                    </div>
                ) : <div className="mod-loading"><span className="spin" /></div>}
            </section>
        );
    }

    const modules = status.modules;
    const current = section === 'time' || modules.some(m => m.id === section) ? section : modules[0]?.id ?? 'time';
    const module = modules.find(m => m.id === current) ?? null;
    const edited = admin && editing ? modules.find(m => m.id === editing) : undefined;
    if (edited) {
        return (
            <KrspsSettings
                key={edited.id}
                module={edited}
                devices={gw.devices}
                busy={gw.busy}
                locked={gw.busy || failed}
                run={gw.run}
                onClose={() => setEditing(null)}
            />
        );
    }

    const pick = (id: string) => {
        setSection(id);
        scrollRef.current?.scrollTo(0, 0);
    };
    const timeSource = gw.time?.source.time;
    const timeOk = timeSource === 'can' || timeSource === 'modbus' || timeSource === 'ntp';
    const title = gw.integrations?.items.find(i => i.id === status.id)?.title || status.title || status.id;

    return (
        <section className="m-screen">
            <div className="m-scroll" ref={scrollRef}>
                <div className="m-kr-now">
                    <span className="dot acc" />
                    <span>Конфигурация <b>{title}</b></span>
                    <span className="id">{status.id}</span>
                </div>
                <div className="m-chips">
                    {modules.map(m => (
                        <button key={m.id} type="button" className={`m-chip${current === m.id ? ' is-on' : ''}`} onClick={() => pick(m.id)}>
                            <span className={`dot ${PILL_TONE[connState(m)]}`} />
                            {MODULE_LABEL[m.id] ?? m.title}
                        </button>
                    ))}
                    {SERVICE_SECTIONS.map(s => (
                        <button key={s.id} type="button" className={`m-chip${current === s.id ? ' is-on' : ''}`} onClick={() => pick(s.id)}>
                            <Icon name={s.icon} size={14} />
                            {s.label}
                            {gw.time && <span className={`dot ${timeOk ? 'ok' : 'warn'}`} />}
                        </button>
                    ))}
                </div>
                {failed && <div className="banner is-err"><Icon name="warn" /><span>Не удалось обновить состояние шлюза. Показаны последние данные.</span></div>}
                {status.repairing && <div className="banner is-info"><Icon name="warn" /><span>Модули остановлены. Изменения сохраняются в паспорт без применения.</span></div>}
                {modules.length === 0 && current !== 'time' && <div className="m-cnt">В конфигурации нет модулей</div>}
                {current === 'time' ? (
                    <TimeView time={gw.time} offsetMs={gw.offsetMs} synced={gw.synced} admin={admin} onTime={gw.setTimeSnapshot} />
                ) : module?.transport === 'modbus' ? (
                    <ModbusView module={module as unknown as GwModbusModule} dicts={gw.dicts} tzMin={gw.time?.tz_offset_min ?? 180} admin={admin} onEdit={() => setEditing(module.id)} />
                ) : module?.transport === 'can' ? (
                    <CanView module={module} admin={admin} onEdit={() => setEditing(module.id)} />
                ) : module ? (
                    <WsView module={module} admin={admin} onEdit={() => setEditing(module.id)} />
                ) : null}
            </div>
        </section>
    );
}
