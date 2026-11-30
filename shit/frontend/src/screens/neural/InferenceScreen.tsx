import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../app/Icons';
import { Modal, Switch } from '../../app/Modal';
import { reducedMotion } from '../../app/motion';
import { refreshNeuralStatus, useFastNeuralPoll, useNeuralStatus } from '../../app/neuralStatus';
import { Select, type SelectOption } from '../../app/Select';
import { useSystem } from '../../app/SystemContext';
import { useToast } from '../../app/Toast';
import { describeError } from '../../components/webrtc/error-codes';
import { neuralApi } from '../../features/neural/api/client';
import type { ConfigSummary, ModelDesc, NeuralSlot, PlacedStream, SlotPatch, SlotState, SlotStatus, TileState } from '../../features/neural/api/types';
import type { Device } from '../../services/devices';
import { modelClasses, modelQuant, modelSize, plural } from './model-desc';
import { DeviceLine, Fold, npuCores, useFlip } from './parts';

// Умолчание маски снимка, как в media-center
const DEFAULT_IMAGE = ['confirmed'];

const toggleIn = (list: string[], item: string) => (list.includes(item) ? list.filter(x => x !== item) : [...list, item]);

// Названия событий трека — идентификаторы приходят с бэкенда
const EVENT_NAMES: Record<string, string> = {
    created: 'Создан', confirmed: 'Подтверждён', updated: 'Движение',
    lost: 'Потерян', recovered: 'Восстановлен', removed: 'Удалён',
    zone_up: 'Вход в зону выше',
};
// Пункт маски снимка, которому нужны зоны конфигурации
const ZONE_UP = 'zone_up';
const FALLBACK_EVENTS = ['created', 'confirmed', 'updated', 'lost', 'recovered', 'removed'];

const TILE_STATE_TIP: Record<TileState, string> = {
    ok: 'Кадр идёт',
    no_camera: 'Камеры нет в хранилище — тайл уходит в модель серым',
    stalled: 'Кадр замёрз — тайл уходит в модель серым',
};

const fmtMb = (bytes: number) => `${(bytes / (1 << 20)).toFixed(1)} МБ`;
const tilesText = (n: number) => `${n} ${plural(n, 'тайл', 'тайла', 'тайлов')}`;
const coresText = (n: number) => `${n} ${plural(n, 'ядро', 'ядра', 'ядер')}`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Что конфигурации нужно от слота: трекер для снимков и число зон
interface ConfigExtras {
    tracker: boolean;
    zones: number;
}

// Бэкенд отдаёт раскладку описательной фразой (output_layout_name), в строке модели нужно короткое имя
const layoutName = (layout: string): string => {
    // Уже короткое имя (описание .rjdm) — как есть
    if (/^[A-Z_]+$/.test(layout)) return layout;
    const l = layout.toLowerCase();
    if (l.includes('masks')) return l.startsWith('split') ? 'SPLIT_LEVELS_SEG' : 'SINGLE_SEG';
    if (l.startsWith('single')) return 'SINGLE';
    if (l.startsWith('split')) return 'SPLIT_LEVELS';
    return layout.toUpperCase();
};
const fmt1 = (v: number) => v.toLocaleString('ru-RU', { maximumFractionDigits: 1, minimumFractionDigits: 1 });

// Вход модели не совпадает с полотном потока
const misfit = (v: PlacedStream | null | undefined, m: ModelDesc | null | undefined) =>
    !!v && !!m && (m.input_width !== v.width || m.input_height !== v.height);

/** Что видно у слота сейчас: желаемое (профиль) против подтверждённого (статус платы);
 *  halted — слот включён, но техзрение на плате остановлено целиком */
type Phase = 'running' | 'stopped' | 'starting' | 'stopping' | 'failed' | 'lost' | 'halted' | 'offline' | 'nomod';
// Плата прежней версии state не присылает
const stateOf = (r: SlotStatus): SlotState => r.state ?? (r.running ? 'running' : r.code !== 0 ? 'error' : 'starting');
const BUSY: Phase[] = ['starting', 'stopping'];
// Переход дольше этого плата не подтвердила — показываем причину вместо индикатора
const CONFIRM_MS = 20000;
const LEAVE_MS = 180;

export function InferenceScreen() {
    const toast = useToast();
    const { devices } = useSystem();
    const status = useNeuralStatus();

    const [slots, setSlots] = useState<NeuralSlot[] | null>(null);
    const [streams, setStreams] = useState<PlacedStream[]>([]);
    const [configs, setConfigs] = useState<ConfigSummary[]>([]);
    const [extras, setExtras] = useState<Record<string, ConfigExtras>>({});
    const [eventTypes, setEventTypes] = useState<string[]>(FALLBACK_EVENTS);
    const [loadErr, setLoadErr] = useState<string | null>(null);
    // Запрос к мастеру по слоту ещё идёт
    const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
    const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
    const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
    const [adding, setAdding] = useState(false);
    // С какого момента желаемое не совпадает с подтверждённым
    const since = useRef(new Map<string, number>());
    const gridRef = useRef<HTMLDivElement>(null);

    const reload = useCallback(async () => {
        try {
            const [list, vids, cfgs] = await Promise.all([
                neuralApi.listSlots().then(r => r.slots),
                neuralApi.listStreams().then(r => r.streams ?? []).catch(() => [] as PlacedStream[]),
                neuralApi.listConfigurations().then(r => r.configurations).catch(() => [] as ConfigSummary[]),
            ]);
            setSlots(list);
            setStreams(vids);
            setConfigs(cfgs);
            setLoadErr(null);
            const entries = await Promise.all(cfgs.map(c => neuralApi.getConfiguration(c.id)
                .then(full => [c.id, { tracker: !!full.tracker, zones: full.zones?.length ?? 0 }] as const)
                .catch(() => [c.id, { tracker: false, zones: 0 }] as const)));
            setExtras(Object.fromEntries(entries));
        } catch (e) {
            setLoadErr(errText(e));
        }
    }, []);

    useEffect(() => {
        void reload();
        neuralApi.getEventTypes().then(r => r.events?.length && setEventTypes(r.events.map(e => e.type))).catch(() => {});
    }, [reload]);

    const deviceOf = (id: string): Device | undefined => devices.find(d => d.id === id);
    const streamOf = (id: string) => streams.find(v => v.id === id) ?? null;
    const configOf = (id: string) => configs.find(c => c.id === id) ?? null;

    const phaseOf = (s: NeuralSlot): { phase: Phase; row: SlotStatus | null } => {
        const entry = status?.find(d => d.device_id === s.place);
        if (deviceOf(s.place)?.status !== 'online' || entry?.state === 'offline') return { phase: 'offline', row: null };
        if (entry?.state === 'no_module') return { phase: 'nomod', row: null };
        // Статуса ещё нет: показываем желаемое без перехода
        if (!entry?.slots) return { phase: s.enabled ? 'running' : 'stopped', row: null };
        // Пока слот перезапускается, у платы две строки пары: гасимая и новая
        const rows = entry.slots.filter(r => r.stream_id === s.stream_id && r.config_id === s.config_id);
        const row = rows.find(r => stateOf(r) !== 'stopping') ?? null;
        const state = row ? stateOf(row) : null;
        const now = Date.now();
        const overdue = () => {
            if (!since.current.has(s.key)) since.current.set(s.key, now);
            return now - since.current.get(s.key)! > CONFIRM_MS;
        };
        if (s.enabled && state === 'running') { since.current.delete(s.key); return { phase: 'running', row }; }
        if (s.enabled && state === 'error') { since.current.delete(s.key); return { phase: 'failed', row }; }
        if (s.enabled && state === 'stopped') { since.current.delete(s.key); return { phase: 'halted', row }; }
        if (s.enabled) return { phase: overdue() ? 'lost' : 'starting', row };
        if ((row && state !== 'stopped') || rows.some(r => stateOf(r) === 'stopping')) return { phase: overdue() ? 'lost' : 'stopping', row };
        since.current.delete(s.key);
        return { phase: 'stopped', row: null };
    };

    const view = (slots ?? []).map(s => ({ s, ...phaseOf(s) }));
    const transitioning = view.some(x => BUSY.includes(x.phase) || pending.has(x.s.key));
    useFastNeuralPoll(transitioning);
    useFlip(gridRef, (slots ?? []).map(s => s.key).join('|'));

    const mark = (set: typeof setPending, key: string, on: boolean) =>
        set(prev => { const next = new Set(prev); if (on) next.add(key); else next.delete(key); return next; });

    const replace = (key: string, saved: NeuralSlot) => setSlots(list => (list ?? []).map(x => (x.key === key ? saved : x)));

    // Запуск и остановка: желаемое меняется сразу, подтверждение приходит со статусом платы
    const toggle = async (s: NeuralSlot) => {
        const enabled = !s.enabled;
        since.current.delete(s.key);
        setSlots(list => (list ?? []).map(x => (x.key === s.key ? { ...x, enabled } : x)));
        mark(setPending, s.key, true);
        try {
            replace(s.key, await neuralApi.patchSlot(s.key, { enabled }));
        } catch (e) {
            toast(enabled ? 'Слот не запущен' : 'Слот не остановлен', errText(e), 'err');
            void reload();
        } finally {
            mark(setPending, s.key, false);
            void refreshNeuralStatus();
        }
    };

    // Правка остановленного слота сохраняется сразу, слот остаётся остановленным
    const patch = async (s: NeuralSlot, p: SlotPatch) => {
        setSlots(list => (list ?? []).map(x => (x.key === s.key ? { ...x, ...p } : x)));
        try {
            replace(s.key, await neuralApi.patchSlot(s.key, p));
        } catch (e) {
            toast('Слот не сохранён', errText(e), 'err');
            void reload();
        }
    };

    // Карточка уходит сразу; мастер отказал — возвращается
    const remove = async (s: NeuralSlot) => {
        mark(setLeaving, s.key, true);
        try {
            await Promise.all([neuralApi.deleteSlot(s.key), new Promise(done => window.setTimeout(done, reducedMotion() ? 0 : LEAVE_MS))]);
            setSlots(list => (list ?? []).filter(x => x.key !== s.key));
        } catch (e) {
            toast('Слот не удалён', errText(e), 'err');
        } finally {
            mark(setLeaving, s.key, false);
        }
    };

    // Все слоты устройств в сети — по очереди, а не разом
    const switchAll = (start: boolean) => {
        view.filter(x => x.s.enabled !== start && x.phase !== 'offline' && x.phase !== 'nomod' && !BUSY.includes(x.phase) && !pending.has(x.s.key))
            .forEach((x, i) => window.setTimeout(() => void toggle(x.s), reducedMotion() ? 0 : i * 90));
    };

    const added = (s: NeuralSlot) => {
        setSlots(list => [...(list ?? []), s]);
        mark(setFresh, s.key, true);
        window.setTimeout(() => mark(setFresh, s.key, false), 600);
        void refreshNeuralStatus();
    };

    const live = view.filter(x => x.phase !== 'offline' && x.phase !== 'nomod');
    const anyOn = live.some(x => x.s.enabled);
    const running = view.filter(x => x.phase === 'running').length;

    return (
        <>
            <div className="filters">
                <span className="fld"><span className="k">Слотов</span><Count value={slots?.length ?? 0} /></span>
                <span className="fld"><span className="k">Работают</span><Count value={running} /></span>
                {loadErr && <span className="tag is-err">{loadErr}</span>}
                {status === null && <span className="pill err"><span className="dot" />нет ответа от устройств</span>}
                <span className="sl-all">
                    {anyOn
                        ? <button key="stop" className="btn btn--err" onClick={() => switchAll(false)}><Icon name="pause" size={14} />Остановить все</button>
                        : <button key="start" className="btn btn--ok" disabled={!live.length} onClick={() => switchAll(true)}><Icon name="play" size={14} />Запустить все</button>}
                </span>
            </div>

            <div className="nv">
                <div className="nv-main">
                    <div className="nv-body">
                        <div className="nv-grid" ref={gridRef}>
                            {slots === null && !loadErr && [0, 1].map(i => <div key={i} className="card sl-card skel" style={{ height: 420 }} />)}
                            {view.map(({ s, phase, row }) => (
                                <SlotCard
                                    key={s.key}
                                    s={s}
                                    phase={phase}
                                    row={row}
                                    requesting={pending.has(s.key)}
                                    leaving={leaving.has(s.key)}
                                    fresh={fresh.has(s.key)}
                                    device={deviceOf(s.place)}
                                    stream={streamOf(s.stream_id)}
                                    config={configOf(s.config_id)}
                                    streams={streams.filter(v => v.place === s.place)}
                                    configs={configs}
                                    taken={(slots ?? []).filter(x => x.key !== s.key).map(x => `${x.stream_id}|${x.config_id}`)}
                                    extras={extras[s.config_id]}
                                    eventTypes={eventTypes}
                                    onToggle={() => void toggle(s)}
                                    onRemove={() => void remove(s)}
                                    onPatch={p => void patch(s, p)}
                                />
                            ))}
                            {slots !== null && (
                                <button type="button" className="card sl-add" data-flip="add" onClick={() => setAdding(true)}>
                                    <div className="empty">
                                        <Icon name="plus" className="ico" />
                                        <b>Добавить слот</b>
                                        <span className="sl-add-sub">устройство, видеопоток, конфигурация</span>
                                    </div>
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            </div>

            {adding && (
                <AddSlotModal
                    devices={devices.filter(d => d.modules.includes('neural'))}
                    streams={streams}
                    configs={configs}
                    taken={(slots ?? []).map(x => `${x.stream_id}|${x.config_id}`)}
                    onClose={() => setAdding(false)}
                    onAdded={s => { setAdding(false); added(s); }}
                />
            )}
        </>
    );
}

// Число меняется лентой: прежнее уходит вверх, новое приходит снизу
function Count({ value }: { value: number }) {
    return <span className="v sl-stack"><span key={value} className="sl-swap">{value}</span></span>;
}

interface SlotCardProps {
    s: NeuralSlot;
    phase: Phase;
    row: SlotStatus | null;
    requesting: boolean;
    leaving: boolean;
    fresh: boolean;
    device: Device | undefined;
    stream: PlacedStream | null;
    config: ConfigSummary | null;
    streams: PlacedStream[];
    configs: ConfigSummary[];
    taken: string[];
    extras: ConfigExtras | undefined;
    eventTypes: string[];
    onToggle: () => void;
    onRemove: () => void;
    onPatch: (p: SlotPatch) => void;
}

function SlotCard({ s, phase, row, requesting, leaving, fresh, device, stream: v, config: c, streams, configs, taken, extras, eventTypes, onToggle, onRemove, onPatch }: SlotCardProps) {
    const away = phase === 'offline' || phase === 'nomod';
    const busy = BUSY.includes(phase) || requesting;
    // Работающий слот (и слот в переходе) не правится и не удаляется; устройство не в сети — слот и так не работает
    const locked = !away && (s.enabled || phase === 'stopping');
    const running = phase === 'running' && !!row;
    const wrong = misfit(v, c?.model);
    const failed = wrong || phase === 'failed' || phase === 'lost' || phase === 'halted' || phase === 'nomod';
    const error = phase === 'failed' && row ? describeError({ code: row.code, description: row.error }) : null;
    // Кнопка называет действие; в переходе — начатое действие с индикатором
    const verb = busy ? (s.enabled ? 'start' : 'stop') : s.enabled ? 'stop' : 'start';

    // Модель работающего слота, иначе описание из конфигурации
    const model = row?.model
        ? { size: `${row.model.input_width}×${row.model.input_height}`, quant: row.model.quantized ? 'int8' : 'fp16', layout: layoutName(row.layout), tip: row.layout, classes: row.model.class_count, bytes: row.model.weight_bytes }
        : c?.model ? { size: modelSize(c.model), quant: modelQuant(c.model), layout: layoutName(c.model.layout), tip: c.model.layout, classes: c.model.class_count, bytes: c.model.weight_bytes } : null;
    const events = eventTypes.filter(t => t !== ZONE_UP || !!extras?.zones);
    // Состояние тайлов — из статуса работающего слота, иначе по списку тайлов потока
    const tiles = row?.tiles?.length ? row.tiles.map(t => ({ camera: t.camera, state: t.state as TileState | null }))
        : (v?.tiles ?? []).map(t => ({ camera: t.camera, state: null as TileState | null }));

    const streamOptions: SelectOption[] = streams.map(x => ({ value: x.id, label: x.name || x.id, hint: `${x.width}×${x.height} · ${tilesText(x.tiles.length)}` }));
    // Конфигурации: модель не под полотно или пара уже стоит — выбрать нельзя
    const configOptions: SelectOption[] = configs.map(x => {
        const m = x.model;
        const pair = taken.includes(`${s.stream_id}|${x.id}`);
        const hint = misfit(v, m) ? `модель ждёт ${modelSize(m!)}` : pair ? 'пара уже в слоте' : m ? `${x.id} · ${modelSize(m)} · ${modelQuant(m)}` : `${x.id} · параметры неизвестны`;
        return { value: x.id, label: x.name || x.id, hint, disabled: x.id !== s.config_id && (misfit(v, m) || pair) };
    });
    const cores = npuCores(device);
    const depthOptions: SelectOption[] = [1, 2, 3].map(n => ({
        value: String(n), label: coresText(n), disabled: n > cores,
        hint: n > cores ? `у ${device?.telemetry?.platform?.label ?? 'платы'} ${coresText(cores)} NPU` : `до ${n} ${plural(n, 'кадра', 'кадров', 'кадров')} одновременно`,
    }));
    if (s.depth > 3) depthOptions.push({ value: String(s.depth), label: `глубина ${s.depth}`, hint: 'больше ядер NPU', muted: true });

    // Видеопоток другой: конфигурация — прежняя, если подходит, иначе первая подходящая
    const pickStream = (id: string) => {
        const next = streams.find(x => x.id === id);
        const fits = (x: ConfigSummary) => !misfit(next, x.model) && !taken.includes(`${id}|${x.id}`);
        const config = c && fits(c) ? c.id : configs.find(fits)?.id ?? s.config_id;
        onPatch({ stream_id: id, config_id: config });
    };

    const lock = locked ? 'is-lock' : '';
    const cls = ['card', 'sl-card', running && 'is-run', failed && 'is-err', busy && 'is-busy', away && 'is-off', fresh && 'is-enter', leaving && 'is-leaving']
        .filter(Boolean).join(' ');

    return (
        <div className={cls} data-flip={s.key}>
            <div className="card-h">
                <span className="sl-title">
                    <h3>{v ? v.name || v.id : s.stream_id}</h3>
                    <span>{c ? c.name || c.id : s.config_id}</span>
                </span>
                {!away && (
                    <button type="button" className={`btn sl-act sl-tog ${verb === 'stop' ? 'btn--err' : 'btn--ok'}`} disabled={busy} onClick={onToggle}>
                        <span className="sl-stack">
                            <span key={verb} className="sl-lbl sl-swap">
                                {busy ? <i className="sl-spin" /> : <Icon name={verb === 'stop' ? 'pause' : 'play'} size={13} />}
                                {verb === 'stop' ? 'Остановить' : 'Запустить'}
                            </span>
                        </span>
                    </button>
                )}
                {!locked && (
                    <button type="button" className="btn sl-act sl-del" disabled={leaving} onClick={onRemove}>
                        <Icon name="trash" size={13} />Удалить
                    </button>
                )}
            </div>
            <div className={`sl-dev${away ? ' is-off' : ''}`}>
                <DeviceLine id={s.place} device={device} />
                <Fold open={phase === 'offline'}>
                    <span className="sl-dev-note"><Icon name="warn" size={13} />Слот не запустить: устройство не в сети</span>
                </Fold>
            </div>
            <div className="card-b">
                <div className="tf">
                    <span className="tf-cap">Видеопоток</span>
                    <Select value={s.stream_id} options={streamOptions} onChange={pickStream} disabled={locked} className={lock}
                        placeholder="Поток удалён" emptyText="У устройства нет видеопотоков — создайте их в «Видеопотоках»" />
                </div>
                <div className="tf">
                    <span className="tf-cap">Конфигурация{wrong && <span className="w">модель ждёт {modelSize(c!.model!)}</span>}</span>
                    <Select value={s.config_id} options={configOptions} onChange={id => onPatch({ config_id: id })} disabled={locked} className={lock}
                        placeholder="Конфигурация удалена" emptyText="Конфигураций нет — создайте их в «Нейросетях»" />
                </div>
                {v && (
                    <div className="sl-src">
                        <span className="seps"><span>{v.width}×{v.height}</span><span>{tilesText(v.tiles.length)}</span></span>
                        <div className="sl-tl">
                            {tiles.map((t, i) => (
                                <span key={i} className={`t${t.state && t.state !== 'ok' ? ' is-err' : ''}${running && t.state ? '' : ' is-idle'}`} data-tip={t.state ? TILE_STATE_TIP[t.state] : undefined}>
                                    <i />{t.camera}
                                </span>
                            ))}
                        </div>
                    </div>
                )}
                <div className="tf-row">
                    <div className="tf">
                        <span className="tf-cap">Глубина</span>
                        <Select value={String(s.depth)} options={depthOptions} onChange={d => onPatch({ depth: Number(d) })} disabled={locked} className={lock} />
                    </div>
                    <IntField label="Кадров/с" value={s.fps} min={1} readOnly={locked} onCommit={n => onPatch({ fps: n })} />
                </div>
                <div className="sl-stack sl-out">
                    {locked ? (
                        <span key="ro" className={`sl-ro sl-swap${s.streaming?.enabled ? ' is-on' : ''}`}>
                            <Icon name={s.streaming?.enabled ? 'check' : 'minus'} size={14} />
                            {s.streaming?.enabled ? 'Полотно с рамками выводится' : 'Полотно с рамками не выводится'}
                        </span>
                    ) : (
                        <span key="sw" className="sl-swap">
                            <Switch on={!!s.streaming?.enabled} onToggle={on => onPatch({ streaming: { enabled: on, name: s.streaming?.name ?? '' } })}>
                                Выводить полотно с рамками
                            </Switch>
                        </span>
                    )}
                </div>
                <Fold open={!!s.streaming?.enabled}>
                    <TextField label="Имя вывода" value={s.streaming?.name ?? ''} readOnly={locked} placeholder={v ? `${v.name || v.id} с рамками` : ''}
                        onCommit={name => onPatch({ streaming: { enabled: true, name } })} />
                </Fold>
                {extras?.tracker && (
                    <div className="sl-ev">
                        <div className="tf">
                            <span className="tf-cap">Снимок на событие</span>
                            <div className="evs">
                                {events.map(t => {
                                    const on = (s.image_mask ?? DEFAULT_IMAGE).includes(t);
                                    return (
                                        <span key={t} className={`tag${on ? ' is-acc' : ''}${locked ? ' is-ro' : ''}`} role="checkbox" aria-checked={on} aria-disabled={locked}
                                            onClick={() => !locked && onPatch({ image_mask: toggleIn(s.image_mask ?? DEFAULT_IMAGE, t) })}>
                                            {EVENT_NAMES[t] ?? t}
                                        </span>
                                    );
                                })}
                            </div>
                        </div>
                    </div>
                )}
            </div>
            <Fold open={running}>
                {row && (
                    <div className="sl-met">
                        <div><span className="k">Кадров/с</span><span className="v">{fmt1(row.fps)}</span></div>
                        <div><span className="k">Инференс</span><span className="v">{Math.round(row.infer_ms)}<small>мс</small></span></div>
                        <div><span className="k">Ожидание</span><span className={`v${row.wait_ms > row.infer_ms ? ' warn' : ''}`}>{Math.round(row.wait_ms)}<small>мс</small></span></div>
                        <div><span className="k">Глубина</span><span className={`v${row.depth_actual < row.depth ? ' warn' : ''}`}>{row.depth_actual}<small>из {row.depth}</small></span></div>
                        <div><span className="k">Отброшено</span><span className={`v${row.dropped > 0 ? ' warn' : ''}`}>{row.dropped}</span></div>
                        <div><span className="k">Треков</span><span className="v">{row.tracks}</span></div>
                    </div>
                )}
            </Fold>
            {model ? (
                <div className="sl-model">
                    <span className="seps">
                        <span className={wrong ? 'w' : undefined}>{model.size}</span>
                        <span>{model.quant}</span>
                        <span className="tag" data-tip={model.tip}>{model.layout}</span>
                        <span>{modelClasses(model.classes)}</span>
                    </span>
                    <span className="spacer" />
                    <span className="dim">{fmtMb(model.bytes)}</span>
                </div>
            ) : (
                <div className="sl-model"><span className="dim">параметры модели прочитаются при первом запуске</span></div>
            )}
            {wrong && (
                <div className="err-line">
                    <Icon name="warn" className="ico" />
                    <span className="seps"><span>модель ждёт {modelSize(c!.model!)}</span><span>полотно {v!.width}×{v!.height}</span></span>
                </div>
            )}
            {error && (
                <div className="err-line">
                    <Icon name="warn" className="ico" />
                    {error.code != null && <span className="num">{error.code}</span>}
                    <span className="seps">
                        <span>{error.text}</span>
                        {error.detail && error.text !== error.detail && <span>{error.detail}</span>}
                    </span>
                </div>
            )}
            {phase === 'lost' && (
                <div className="err-line">
                    <Icon name="warn" className="ico" />
                    <span>{s.enabled ? 'Плата не подтвердила запуск слота' : 'Плата не подтвердила остановку слота'}</span>
                </div>
            )}
            {phase === 'halted' && (
                <div className="err-line"><Icon name="warn" className="ico" /><span>Техзрение на устройстве остановлено</span></div>
            )}
            {phase === 'nomod' && (
                <div className="err-line"><Icon name="warn" className="ico" /><span>На устройстве нет модуля техзрения</span></div>
            )}
        </div>
    );
}

// ── Новый слот: устройство → видеопоток → конфигурация; слот сразу запускается ──
function AddSlotModal({ devices, streams, configs, taken, onClose, onAdded }: {
    devices: Device[];
    streams: PlacedStream[];
    configs: ConfigSummary[];
    taken: string[];
    onClose: () => void;
    onAdded: (s: NeuralSlot) => void;
}) {
    const toast = useToast();
    const [place, setPlace] = useState('');
    const [streamId, setStreamId] = useState('');
    const [configId, setConfigId] = useState('');
    const [busy, setBusy] = useState(false);

    const device = devices.find(d => d.id === place);
    const own = streams.filter(v => v.place === place);
    const stream = own.find(v => v.id === streamId) ?? null;
    const fits = (c: ConfigSummary) => !misfit(stream, c.model) && !taken.includes(`${streamId}|${c.id}`);

    const deviceOptions: SelectOption[] = devices.map(d => {
        const on = d.status === 'online';
        const count = streams.filter(v => v.place === d.id).length;
        return {
            value: d.id, label: d.name || d.id, dot: on ? 'ok' : undefined, muted: !on,
            hint: on ? `${count} ${plural(count, 'видеопоток', 'видеопотока', 'видеопотоков')}${d.telemetry?.platform ? ` · ${d.telemetry.platform.label}` : ''}` : 'не в сети — заработает, когда вернётся',
        };
    });
    const streamOptions: SelectOption[] = own.map(v => ({ value: v.id, label: v.name || v.id, hint: `${v.width}×${v.height} · ${tilesText(v.tiles.length)}` }));
    const configOptions: SelectOption[] = configs.map(c => ({
        value: c.id, label: c.name || c.id, disabled: !!stream && !fits(c),
        hint: misfit(stream, c.model) ? `модель ждёт ${modelSize(c.model!)}` : taken.includes(`${streamId}|${c.id}`) ? 'пара уже в слоте'
            : c.model ? `${c.id} · ${modelSize(c.model)} · ${modelQuant(c.model)}` : `${c.id} · параметры неизвестны`,
    }));

    const pickDevice = (id: string) => { setPlace(id); setStreamId(''); setConfigId(''); };
    const pickStream = (id: string) => {
        setStreamId(id);
        const next = own.find(v => v.id === id) ?? null;
        setConfigId(configs.find(c => !misfit(next, c.model) && !taken.includes(`${id}|${c.id}`))?.id ?? '');
    };

    const create = async () => {
        setBusy(true);
        try {
            const s = await neuralApi.createSlot({
                place, stream_id: streamId, config_id: configId, depth: 1, fps: 10, enabled: true,
                streaming: { enabled: false, name: '' }, image_mask: DEFAULT_IMAGE,
            });
            toast('Слот добавлен', `${stream?.name || streamId} · ${configs.find(c => c.id === configId)?.name || configId}`, 'ok');
            onAdded(s);
        } catch (e) {
            toast('Слот не добавлен', errText(e), 'err');
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal title="Новый слот" onClose={onClose} footer={
            <>
                <button className="btn btn--ghost spacer" onClick={onClose}>Отмена</button>
                <button className="btn btn--acc" disabled={busy || !place || !streamId || !configId} onClick={create}>Добавить и запустить</button>
            </>
        }>
            <div className="modal-b vl-form">
                <div className="tf"><span className="tf-cap">Устройство</span>
                    <Select value={place} options={deviceOptions} onChange={pickDevice} placeholder="Выберите устройство" emptyText="Нет устройств с модулем техзрения" />
                </div>
                <div className="tf"><span className="tf-cap">Видеопоток</span>
                    <Select value={streamId} options={streamOptions} onChange={pickStream} disabled={!place}
                        placeholder={place ? 'Выберите видеопоток' : 'Сначала устройство'} emptyText="У устройства нет видеопотоков — создайте его в «Видеопотоках»" />
                </div>
                <div className="tf"><span className="tf-cap">Конфигурация</span>
                    <Select value={configId} options={configOptions} onChange={setConfigId} disabled={!streamId}
                        placeholder={streamId ? 'Выберите конфигурацию' : 'Сначала видеопоток'} emptyText="Конфигураций нет — создайте её в «Нейросетях»" />
                </div>
                <div className="hint">
                    {device && device.status !== 'online'
                        ? 'Устройство не в сети: слот сохранится в профиле и заработает, когда плата вернётся.'
                        : 'Слот запустится сразу. Конфигурация и её модель попадут на плату вместе со слотом, если их там ещё нет.'}
                </div>
            </div>
        </Modal>
    );
}

// Целое число с коммитом по blur/Enter; readOnly — значение «только чтение»
function IntField({ label, value, min, readOnly, onCommit }: { label: string; value: number; min: number; readOnly?: boolean; onCommit: (v: number) => void }) {
    const [text, setText] = useState(String(value));
    const [focused, setFocused] = useState(false);
    useEffect(() => { if (!focused) setText(String(value)); }, [value, focused]);

    const commit = () => {
        const n = Math.max(min, Math.round(Number(text)));
        if (!Number.isFinite(n)) { setText(String(value)); return; }
        setText(String(n));
        if (n !== value) onCommit(n);
    };

    return (
        <div className="tf">
            <span className="tf-cap">{label}</span>
            <input
                className={`tf-in${readOnly ? ' is-lock' : ''}`}
                type="number"
                min={min}
                step={1}
                value={text}
                readOnly={readOnly}
                tabIndex={readOnly ? -1 : undefined}
                onChange={e => setText(e.target.value)}
                onFocus={() => setFocused(true)}
                onBlur={() => { setFocused(false); if (!readOnly) commit(); }}
                onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                onWheel={e => e.currentTarget.blur()}
            />
        </div>
    );
}

// Строка с коммитом по blur/Enter
function TextField({ label, value, placeholder, readOnly, onCommit }: { label: string; value: string; placeholder?: string; readOnly?: boolean; onCommit: (v: string) => void }) {
    const [text, setText] = useState(value);
    const [focused, setFocused] = useState(false);
    useEffect(() => { if (!focused) setText(value); }, [value, focused]);
    return (
        <div className="tf">
            <span className="tf-cap">{label}</span>
            <input className={`tf-in${readOnly ? ' is-lock' : ''}`} value={text} placeholder={placeholder} readOnly={readOnly} tabIndex={readOnly ? -1 : undefined}
                onChange={e => setText(e.target.value)}
                onFocus={() => setFocused(true)}
                onBlur={() => { setFocused(false); if (!readOnly && text !== value) onCommit(text); }}
                onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
        </div>
    );
}
