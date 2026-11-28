import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../app/Icons';
import { Select } from '../../app/Select';
import type { Device } from '../../services/devices';
import { reducedMotion } from '../../app/motion';

// Перелёт машины из левой колонки на середину карточки и раскрытие слоя смены
const FLIGHT_MS = 700;
const FLIGHT_EASE = 'cubic-bezier(.65,0,.35,1)';
import { grow, shrink, useEditMode } from './edit-mode';
import { savedAt, timezoneLabel, versionNumber, type Profile, type Source } from './library-api';
import { KIND_TITLE, machineImage, machineKind, type MachineKind } from './machine-kind';
import { MenuPop } from './MenuPop';

export interface HeroPlace {
    key: string;
    name: string;
    modules: string[];
    device: string;
    // Место только этой машины: в профиле его нет
    added: boolean;
    // На месте есть камеры, потоки или схемы: убрать его нельзя
    used: boolean;
}

// Правка мест: привязки, новые и изменённые места машины, убранные места машины
export interface PlacesChange {
    bindings: Record<string, string>;
    places: { key: string; name: string; modules: string[] }[];
    removed: string[];
}

export interface HeroModule {
    icon: IconName;
    name: string;
    on: boolean;
}

export interface HeroActions {
    onPick: (id: string) => void;
    onDelete: (id: string) => void;
    onImport: () => void;
    onExport: () => void;
    onVersions: () => void;
    onUpdate: () => void;
    onResetAll: () => void;
    onFold: () => void;
}

const MODULE_LABELS: Record<string, string> = { neural: 'Тех. зрение', birdview: '360' };
const PLACE_KINDS = ['birdview', 'neural'];
export const placeModules = (modules: string[]) => modules.map((module) => MODULE_LABELS[module] ?? module).join(', ');
// Пояса для карточки: UTC+2…UTC+11 и текущий, если он вне списка
const ZONES = Array.from({ length: 10 }, (_, index) => (index + 2) * 60);
const plural = (count: number, one: string, few: string, many: string) =>
    count % 10 === 1 && count % 100 !== 11 ? one : count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 10 || count % 100 >= 20) ? few : many;

// Карточка машины: одни и те же поля в просмотре и правке, режим меняет только оформление
function MachineCard({ identity, settings, lock, onSave }: {
    identity: Source;
    settings: Source;
    lock: string;
    onSave: (identity: Source, settings: Source) => Promise<boolean>;
}) {
    const root = useRef<HTMLDivElement>(null);
    const zoneRef = useRef<HTMLButtonElement>(null);
    const edit = useEditMode(root);
    const saved = {
        series: String(identity.series ?? ''),
        serial: String(identity.serial ?? ''),
        imei: String(identity.imei ?? ''),
        tz: Number(settings.tz_offset_min ?? 180),
    };
    const [draft, setDraft] = useState(saved);
    const [zones, setZones] = useState(false);
    const [saving, setSaving] = useState(false);
    const value = edit.editing ? draft : saved;
    const bad = !!draft.imei && draft.imei.length !== 15;
    const start = () => {
        setDraft(saved);
        edit.enter();
        requestAnimationFrame(() => root.current?.querySelector<HTMLInputElement>('input')?.focus());
    };
    const save = async () => {
        setSaving(true);
        const done = await onSave(
            { ...identity, series: draft.series.trim(), serial: draft.serial.trim(), imei: draft.imei },
            { ...settings, tz_offset_min: draft.tz },
        );
        setSaving(false);
        if (done) edit.leave();
    };
    const field = (key: 'series' | 'serial' | 'imei', label: string, props: Record<string, unknown>) => (
        <label className="pf-mc-f">
            <span>{label}</span>
            <input
                className={`pf-mc-in${key === 'series' ? '' : ' num'}${key === 'imei' && edit.editing && bad ? ' is-err' : ''}`}
                value={value[key]}
                readOnly={!edit.live}
                tabIndex={edit.live ? undefined : -1}
                aria-invalid={key === 'imei' && edit.editing && bad}
                onChange={(event) =>
                    setDraft((previous) => ({ ...previous, [key]: key === 'imei' ? event.target.value.replace(/\D/g, '') : event.target.value }))
                }
                {...props}
            />
        </label>
    );
    const zoneList = ZONES.includes(value.tz) ? ZONES : [...ZONES, value.tz].sort((a, b) => a - b);
    return (
        <div ref={root} className={`pf-mc${edit.live ? ' is-edit' : ''}`}>
            <div className="pf-mc-h">
                <b>Карточка машины</b>
                <span>паспорт этой машины</span>
                {edit.editing ? (
                    <span className="pf-mc-act" data-edit-fade>
                        {bad && <span className="pf-mc-err">IMEI — 15 цифр</span>}
                        <button className="btn btn--sm" disabled={saving || !edit.live} onClick={() => edit.leave()}>
                            Отмена
                        </button>
                        <button className="btn btn--sm btn--save" disabled={saving || bad || !edit.live} onClick={() => void save()}>
                            {saving ? 'Сохранение…' : 'Сохранить'}
                        </button>
                    </span>
                ) : (
                    <button className="btn btn--sm btn--ghost pf-mc-edit" data-view-fade disabled={!!lock} onClick={start}>
                        <Icon name="pen" size={14} />
                        Изменить
                    </button>
                )}
            </div>
            <div className="pf-mc-grid">
                {field('series', 'Тип машины', { maxLength: 64, placeholder: edit.editing ? '' : '—' })}
                {field('serial', 'Номер машины', { maxLength: 32, placeholder: edit.editing ? '' : '—' })}
                {field('imei', 'IMEI КРСПС', { maxLength: 15, inputMode: 'numeric', placeholder: edit.editing ? '15 цифр' : '—' })}
                <div className="pf-mc-f">
                    <span>Часовой пояс</span>
                    <button ref={zoneRef} className="pf-mc-in pf-mc-sel num" disabled={!edit.live} onClick={() => setZones((open) => !open)}>
                        {timezoneLabel(value.tz)}
                        <Icon name="chev" size={12} className="ico pf-caret" />
                    </button>
                    {zones && edit.live && (
                        <MenuPop anchor={zoneRef} className="pf-pop--zones" onClose={() => setZones(false)}>
                            {zoneList.map((minutes) => (
                                <button
                                    key={minutes}
                                    className={`pf-pop-i${minutes === draft.tz ? ' is-on' : ''}`}
                                    role="menuitemradio"
                                    aria-checked={minutes === draft.tz}
                                    onClick={() => {
                                        setDraft((previous) => ({ ...previous, tz: minutes }));
                                        setZones(false);
                                    }}
                                >
                                    {timezoneLabel(minutes)}
                                    {minutes === draft.tz && <Icon name="check" size={13} />}
                                </button>
                            ))}
                        </MenuPop>
                    )}
                </div>
            </div>
        </div>
    );
}

function DeviceValue({ device, id }: { device?: Device; id: string }) {
    if (!id) return <b className="pf-muted">Не привязано</b>;
    return (
        <>
            <b>{device?.name || id}</b>
            <span className="num">{device?.ip ?? 'нет в реестре'}</span>
        </>
    );
}

// Места и устройства: просмотр списком; правка — устройство у каждого места, места только этой машины добавляются и убираются
function PlacesBlock({ places, devices, lock, onSave }: {
    places: HeroPlace[];
    devices: Device[];
    lock: string;
    onSave: (change: PlacesChange) => Promise<boolean>;
}) {
    const root = useRef<HTMLDivElement>(null);
    const edit = useEditMode(root);
    const [rows, setRows] = useState<(HeroPlace & { fresh?: boolean })[]>([]);
    const [saving, setSaving] = useState(false);
    // Новая строка раздвигает соседей после отрисовки
    const grown = useRef('');
    useLayoutEffect(() => {
        if (!grown.current) return;
        const row = root.current?.querySelector<HTMLElement>(`[data-place="${grown.current}"]`);
        grown.current = '';
        if (!row) return;
        if (!reducedMotion()) grow(row, 6);
        row.querySelector('input')?.focus();
    });
    const list = edit.editing ? rows : places;
    const bad = rows.some((row) => row.added && !row.name.trim());
    const patch = (key: string, value: Partial<HeroPlace>) => setRows((previous) => previous.map((row) => (row.key === key ? { ...row, ...value } : row)));
    const add = () => {
        const taken = new Set([...places, ...rows].map((row) => row.key));
        let key = `machine-${Date.now().toString(36)}`;
        while (taken.has(key)) key += '-1';
        grown.current = key;
        setRows((previous) => [...previous, { key, name: '', modules: [], device: '', added: true, used: false, fresh: true }]);
    };
    const drop = (key: string, element: HTMLElement | null) => {
        const remove = () => setRows((previous) => previous.filter((row) => row.key !== key));
        if (!element || reducedMotion()) remove();
        else void shrink(element, 6).finished.then(remove);
    };
    const save = async () => {
        const before = new Map(places.map((place) => [place.key, place]));
        const change: PlacesChange = { bindings: {}, places: [], removed: places.filter((place) => place.added && !rows.some((row) => row.key === place.key)).map((place) => place.key) };
        for (const row of rows) {
            const was = before.get(row.key);
            if (row.added && (!was || was.name !== row.name.trim() || was.modules.join() !== row.modules.join()))
                change.places.push({ key: row.key, name: row.name.trim(), modules: row.modules });
            if (!was || was.device !== row.device) change.bindings[row.key] = row.device;
        }
        if (!change.places.length && !change.removed.length && !Object.keys(change.bindings).length) {
            edit.leave();
            return;
        }
        setSaving(true);
        const done = await onSave(change);
        setSaving(false);
        if (!done) return;
        setRows((previous) => previous.map((row) => ({ ...row, fresh: false })));
        edit.leave();
    };
    return (
        <div ref={root} className={`pf-h-sec pf-pl${edit.live ? ' is-edit' : ''}`}>
            <div className="pf-h-sec-row">
                <span className="pf-h-sec-t">Места и устройства</span>
                {edit.editing ? (
                    <span className="pf-mc-act" data-edit-fade>
                        {bad && <span className="pf-mc-err">У места нет названия</span>}
                        <button className="btn btn--sm" disabled={saving || !edit.live} onClick={() => edit.leave()}>
                            Отмена
                        </button>
                        <button className="btn btn--sm btn--save" disabled={saving || bad || !edit.live} onClick={() => void save()}>
                            {saving ? 'Сохранение…' : 'Сохранить'}
                        </button>
                    </span>
                ) : (
                    <button
                        className="btn btn--sm btn--ghost pf-mc-edit"
                        data-view-fade
                        disabled={!!lock}
                        onClick={() => {
                            setRows(places.map((place) => ({ ...place, modules: [...place.modules] })));
                            edit.enter();
                        }}
                    >
                        <Icon name="pen" size={14} />
                        Изменить
                    </button>
                )}
            </div>
            <div className="pf-pl-list">
                {list.map((place) => {
                    const device = devices.find((item) => item.id === place.device);
                    const busy = new Map(list.filter((other) => other.key !== place.key && other.device).map((other) => [other.device, other.name || 'новое место']));
                    const own = edit.editing && place.added;
                    return (
                        <div className={`pf-dev${place.added ? ' is-added' : ''}`} key={place.key} data-place={place.key} data-edit-drop={edit.mode === 'leave' && 'fresh' in place && place.fresh ? '' : undefined}>
                            <div className="pf-dev-l">
                                {own ? (
                                    <input
                                        className="pf-pl-name"
                                        value={place.name}
                                        placeholder="Название места"
                                        maxLength={64}
                                        readOnly={!edit.live}
                                        onChange={(event) => patch(place.key, { name: event.target.value })}
                                    />
                                ) : (
                                    <b>{place.name || place.key}</b>
                                )}
                                {own ? (
                                    <span className="pf-pl-mods">
                                        {PLACE_KINDS.map((module) => (
                                            <button
                                                key={module}
                                                className={`pf-pl-mod${place.modules.includes(module) ? ' is-on' : ''}`}
                                                aria-pressed={place.modules.includes(module)}
                                                disabled={!edit.live}
                                                onClick={() =>
                                                    patch(place.key, {
                                                        modules: place.modules.includes(module)
                                                            ? place.modules.filter((item) => item !== module)
                                                            : PLACE_KINDS.filter((item) => item === module || place.modules.includes(item)),
                                                    })
                                                }
                                            >
                                                {MODULE_LABELS[module]}
                                            </button>
                                        ))}
                                    </span>
                                ) : (
                                    <span>{place.added && !edit.editing ? 'только на этой машине: ' : ''}{placeModules(place.modules) || 'без модулей'}</span>
                                )}
                            </div>
                            <Icon name="chev" size={14} />
                            <Select
                                className="pf-dev-sel"
                                value={place.device}
                                disabled={!edit.live}
                                display={<span className="pf-dev-v"><DeviceValue device={device} id={place.device} /></span>}
                                options={[
                                    ...devices.map((item) => ({
                                        value: item.id,
                                        label: item.name || item.id,
                                        hint: busy.has(item.id) ? `занято: ${busy.get(item.id)}` : item.ip,
                                        disabled: busy.has(item.id),
                                        dot: item.status === 'online' ? ('ok' as const) : undefined,
                                    })),
                                    ...(place.device && !device ? [{ value: place.device, label: place.device, hint: 'нет в реестре', muted: true }] : []),
                                    { value: '', label: 'Не привязывать' },
                                ]}
                                onChange={(value) => patch(place.key, { device: value })}
                            />
                            {own ? (
                                <button
                                    className="icon-btn pf-pl-del"
                                    data-edit-fade
                                    aria-label="Убрать место"
                                    data-tip={place.used ? 'На месте есть камеры или модули: сначала уберите их' : 'Убрать место'}
                                    disabled={place.used || !edit.live}
                                    onClick={(event) => drop(place.key, event.currentTarget.closest<HTMLElement>('.pf-dev'))}
                                >
                                    <Icon name="x" size={14} />
                                </button>
                            ) : (
                                <span />
                            )}
                        </div>
                    );
                })}
                {!list.length && <div className="pf-pl-none">Места не заданы</div>}
            </div>
            {edit.editing && (
                <button className="pf-pl-add" data-edit-grow disabled={!edit.live} onClick={add}>
                    <Icon name="plus" size={14} />
                    Добавить место
                </button>
            )}
        </div>
    );
}

// Смена профиля: у каждого профиля своя картинка машины; выбор другого — загрузка
function ProfileSwitch({ profiles, empty, current, lock, admin, actions }: {
    profiles: Profile[];
    empty: boolean;
    // Тип загруженного профиля с экрана: у старого бэкенда в списке профилей интеграции нет
    current: MachineKind;
    lock: string;
    admin: boolean;
    actions: HeroActions;
}) {
    const anchor = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    const pick = (run: () => void) => {
        setOpen(false);
        run();
    };
    return (
        <>
            <button ref={anchor} className="pf-h-switch" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
                <Icon name="kit" size={14} />
                <span>{empty ? 'Выбрать профиль' : 'Сменить профиль'}</span>
                <Icon name="chev" size={12} className="ico pf-caret" />
            </button>
            {open && (
                <MenuPop anchor={anchor} align="end" className="pf-pop--wide" onClose={() => setOpen(false)}>
                    {profiles.map((profile) => {
                        const kind = profile.integration === undefined && profile.active ? current : machineKind(profile.integration);
                        return (
                            <div className={`pf-pop-prof${profile.active ? ' is-on' : ''}`} key={profile.id}>
                                <button
                                    className="pf-pop-i"
                                    role="menuitem"
                                    disabled={profile.active || !!lock}
                                    onClick={() => pick(() => actions.onPick(profile.id))}
                                >
                                    <span className="pf-thumb">
                                        <img src={machineImage(kind)} alt="" className={kind === 'rsm' || kind === 'iskra' ? '' : 'is-plan'} />
                                    </span>
                                    <span className="pf-pop-pt">
                                        <b>{profile.name}</b>
                                        <span className="num">
                                            {KIND_TITLE[kind]} v{versionNumber(profile)}
                                        </span>
                                    </span>
                                    {profile.active && <Icon name="check" size={15} className="ico pf-pop-ic" />}
                                </button>
                                {admin && !profile.active && (
                                    <button
                                        className="pf-pop-del"
                                        aria-label={`Удалить профиль ${profile.name}`}
                                        data-tip="Удалить профиль"
                                        disabled={!!lock}
                                        onClick={() => pick(() => actions.onDelete(profile.id))}
                                    >
                                        <Icon name="trash" size={14} />
                                    </button>
                                )}
                            </div>
                        );
                    })}
                    <div className="pf-pop-sep" />
                    <button className="pf-pop-i" role="menuitem" disabled={!admin} onClick={() => pick(actions.onImport)}>
                        <Icon name="down" size={15} />
                        <b>Загрузить из файла .varan</b>
                    </button>
                </MenuPop>
            )}
        </>
    );
}

interface MoreItem {
    icon: IconName;
    label: string;
    hint?: string;
    count?: number;
    onSelect: () => void;
}

function MoreMenu({ items }: { items: (MoreItem | null)[] }) {
    const anchor = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    return (
        <>
            <button
                ref={anchor}
                className="icon-btn pf-h-more"
                aria-label="Ещё действия"
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={() => setOpen((value) => !value)}
            >
                <Icon name="dots" size={15} />
            </button>
            {open && (
                <MenuPop anchor={anchor} align="end" onClose={() => setOpen(false)}>
                    {items.map((item, index) =>
                        item ? (
                            <button
                                key={item.label}
                                className="pf-pop-i"
                                role="menuitem"
                                aria-disabled={!!item.hint}
                                data-tip={item.hint || undefined}
                                onClick={() => {
                                    if (item.hint) return;
                                    setOpen(false);
                                    item.onSelect();
                                }}
                            >
                                <Icon name={item.icon} size={15} />
                                <b>{item.label}</b>
                                {item.count !== undefined && <span className="num">{item.count}</span>}
                            </button>
                        ) : (
                            <div key={`sep-${index}`} className="pf-pop-sep" role="separator" />
                        ),
                    )}
                </MenuPop>
            )}
        </>
    );
}

// Смена профиля: этап 0 — переключение, 1 — загрузка, 2 — камеры; reveal — новая машина встаёт, текст возвращается
export interface HeroSwap {
    from: MachineKind;
    to: MachineKind;
    step: number;
    detail: string;
    reveal: boolean;
}

const isPlan = (kind: MachineKind) => kind !== 'rsm' && kind !== 'iskra';
const SWAP_STEPS = ['Переключение', 'Загрузка', 'Камеры'];

// Слой смены на всю карточку: машины едут через всю ширину, по центру — этапы на линии пути
function SwapStage({ swap }: { swap: HeroSwap }) {
    const step = swap.reveal ? SWAP_STEPS.length : swap.step;
    const root = useRef<HTMLDivElement>(null);
    // Конвейер машин едет, когда машина долетела из левой колонки
    const [run, setRun] = useState(false);
    useLayoutEffect(() => {
        const stage = root.current;
        const hero = stage?.parentElement;
        const left = hero?.querySelector<HTMLElement>('.pf-h-left');
        const from = hero?.querySelector<HTMLElement>('.pf-h-left .pf-h-machine img');
        const ride = stage?.querySelector<HTMLElement>('.pf-swap-ride');
        const to = ride?.querySelector<HTMLElement>('img');
        if (!stage || !hero || !left || !from || !ride || !to || reducedMotion()) {
            setRun(true);
            return;
        }
        const card = hero.getBoundingClientRect();
        const side = left.getBoundingClientRect();
        const source = from.getBoundingClientRect();
        const target = to.getBoundingClientRect();
        const box = ride.getBoundingClientRect();
        // Слой начинается в границах левой колонки и раскрывается на всю карточку
        const inset = `inset(${side.top - card.top}px ${card.right - side.right}px ${card.bottom - side.bottom}px ${side.left - card.left}px round 16px)`;
        const scale = source.width / target.width;
        const dx = source.left + source.width / 2 - (target.left + target.width / 2);
        const dy = source.top + source.height / 2 - (target.top + target.height / 2);
        ride.style.transformOrigin = `${target.left + target.width / 2 - box.left}px ${target.top + target.height / 2 - box.top}px`;
        const options = { duration: FLIGHT_MS, easing: FLIGHT_EASE };
        const animations = [
            stage.animate([{ clipPath: inset }, { clipPath: 'inset(0px 0px 0px 0px round 16px)' }], options),
            ride.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${scale})` }, { transform: 'none' }], options),
        ];
        let alive = true;
        void animations[1].finished.then(
            () => alive && setRun(true),
            () => undefined,
        );
        return () => {
            alive = false;
            animations.forEach((animation) => animation.cancel());
        };
    }, []);
    return (
        <div ref={root} className={`pf-swap${swap.reveal ? ' is-out' : ''}`} role="status" aria-live="polite">
            <span className="pf-swap-bg" />
            <div className="pf-h-kind">
                <span className="pf-h-lbl">Профиль машины</span>
                <b className="pf-h-type">Смена профиля</b>
            </div>
            <div className={`pf-swap-ride${run ? ' is-run' : ''}`} aria-hidden>
                {[swap.from, swap.to].map((item, index) => (
                    <img key={index} src={machineImage(item)} alt="" className={isPlan(item) ? 'is-plan' : ''} />
                ))}
            </div>
            <div className="pf-swap-foot">
                <div className="pf-swap-steps">
                    {SWAP_STEPS.map((label, index) => (
                        <div key={label} className={`pf-swap-step${index < step ? ' is-done' : index === step ? ' is-on' : ''}`}>
                            {index > 0 && (
                                <span className="pf-swap-link">
                                    <i />
                                </span>
                            )}
                            <span className="pf-swap-dot">{index < step ? <Icon name="check" size={16} /> : index + 1}</span>
                            <b>{label}</b>
                        </div>
                    ))}
                </div>
                <span key={swap.detail} className="pf-swap-detail">
                    {swap.detail}
                </span>
            </div>
        </div>
    );
}

export interface HeroProps {
    empty: boolean;
    swap?: HeroSwap;
    kind: MachineKind;
    profile?: Profile;
    profiles: Profile[];
    admin: boolean;
    // Причина, по которой паспорт сейчас не меняется; пусто — можно
    lock: string;
    // Причина, по которой меню паспорта недоступно
    menuLock: string;
    tone: '' | 'ok' | 'warn' | 'err';
    status: string;
    detail: string;
    broken: number;
    onBroken: () => void;
    onRuntime?: () => void;
    progress?: number;
    alert?: ReactNode;
    metrics: { online: number; devices: number; running: number | null; cameras: number; layouts: number; grid: string };
    modules: HeroModule[];
    identity: Source;
    settings: Source;
    places: HeroPlace[];
    devices: Device[];
    timeSource?: string;
    differences: number;
    conflicts: number;
    onSaveCard: (identity: Source, settings: Source) => Promise<boolean>;
    onSavePlaces: (change: PlacesChange) => Promise<boolean>;
    actions: HeroActions;
}

export function ProfileHero(props: HeroProps) {
    const { empty, kind, profile, metrics, swap } = props;
    const plan = isPlan(kind);
    const riding = !!swap && !swap.reveal;
    const metric = (value: ReactNode, label: string, unit: string) => (
        <div className="pf-h-m">
            <b className="num">{value}</b>
            <span>{label}</span>
            {unit && <em>{unit}</em>}
        </div>
    );
    const passportTip = props.menuLock;
    return (
        <section className={`pf-hero${props.tone === 'err' && !swap ? ' is-err' : ''}${riding ? ' is-swap' : swap ? ' is-reveal' : ''}`}>
            <div className={`pf-h-left${empty && !swap ? ' is-empty' : ''}`}>
                <div className="pf-h-kind">
                    <span className="pf-h-lbl">Профиль машины</span>
                    <b className="pf-h-type">{empty ? 'Не выбран' : KIND_TITLE[kind]}</b>
                    <span className="pf-h-name">
                        {empty || !profile ? (
                            'Выберите профиль или загрузите файл .varan'
                        ) : (
                            <span className="seps">
                                <span>{profile.name}</span>
                                <span className="num">
                                    {profile.id} v{versionNumber(profile)}
                                </span>
                            </span>
                        )}
                    </span>
                </div>
                <div className={`pf-h-machine${plan ? ' is-plan' : ''}`}>
                    <img
                        src={machineImage(empty ? '' : kind)}
                        alt={empty ? 'Машина' : `${KIND_TITLE[kind]}, вид сбоку`}
                        className={swap?.reveal ? 'is-land' : undefined}
                    />
                </div>
                {!empty && <MachineCard identity={props.identity} settings={props.settings} lock={props.lock} onSave={props.onSaveCard} />}
            </div>
            <div className="pf-h-right">
                <div className="pf-h-stat">
                    {empty ? (
                        <span className="tag">Профиль не выбран</span>
                    ) : props.onRuntime ? (
                        <button className={`tag${props.tone ? ` is-${props.tone}` : ''}`} onClick={props.onRuntime} data-tip="Состояние запуска на устройствах">
                            {props.tone && <span className={`dot ${props.tone}`} />}
                            {props.status}
                        </button>
                    ) : (
                        <span className={`tag${props.tone ? ` is-${props.tone}` : ''}`}>
                            {props.tone && <span className={`dot ${props.tone}`} />}
                            {props.status}
                        </span>
                    )}
                    <span className="pf-h-stat-s">{empty ? 'камеры и модули выключены' : props.detail || (profile ? `сохранён ${savedAt(profile)}` : '')}</span>
                    <div className="pf-h-actions">
                        <ProfileSwitch profiles={props.profiles} empty={empty} current={kind} lock={props.menuLock} admin={props.admin} actions={props.actions} />
                        <MoreMenu
                            items={[
                                { icon: 'down', label: 'Импорт профиля из файла', hint: props.admin ? '' : 'Нужны права администратора', onSelect: props.actions.onImport },
                                { icon: 'up', label: 'Экспорт профиля в файл', hint: profile ? '' : 'Профиль не выбран', onSelect: props.actions.onExport },
                                {
                                    icon: 'list',
                                    label: 'Версии профиля',
                                    hint: profile ? '' : 'Профиль не выбран',
                                    count: profile?.versions.length,
                                    onSelect: props.actions.onVersions,
                                },
                                null,
                                { icon: 'refresh', label: 'Обновить паспорт с устройств', hint: empty ? 'Профиль не выбран' : passportTip, onSelect: props.actions.onUpdate },
                                {
                                    icon: 'undo',
                                    label: 'Вернуть всё как в профиле',
                                    hint: empty ? 'Профиль не выбран' : passportTip || (props.differences ? '' : 'Паспорт совпадает с профилем'),
                                    onSelect: props.actions.onResetAll,
                                },
                                {
                                    icon: 'layers',
                                    label: 'Заменить паспорт по умолчанию',
                                    hint: empty ? 'Профиль не выбран' : passportTip || (props.differences ? '' : 'Паспорт совпадает с профилем'),
                                    onSelect: props.actions.onFold,
                                },
                            ]}
                        />
                    </div>
                </div>
                {props.progress !== undefined && (
                    <span className="pf-h-prog">
                        <i style={{ width: `${props.progress}%` }} />
                    </span>
                )}
                {props.alert}
                {props.broken > 0 && (
                    <button className="lb-errchip pf-h-broken" onClick={props.onBroken}>
                        <Icon name="warn" size={13} />
                        <span>
                            {props.broken} {plural(props.broken, 'ошибка', 'ошибки', 'ошибок')} ссылок в профиле
                        </span>
                    </button>
                )}
                <div className="pf-h-metrics">
                    {metric(empty || !metrics.devices ? '0' : `${metrics.online}/${metrics.devices}`, plural(metrics.devices, 'устройство', 'устройства', 'устройств'), metrics.devices ? 'в сети' : '')}
                    {metric(
                        empty ? '0' : metrics.running === null ? metrics.cameras : `${metrics.running}/${metrics.cameras}`,
                        plural(metrics.cameras, 'камера', 'камеры', 'камер'),
                        empty || metrics.running === null ? '' : 'в работе',
                    )}
                    {metric(empty ? '0' : metrics.layouts, plural(metrics.layouts, 'отображение', 'отображения', 'отображений'), empty ? '' : metrics.grid)}
                </div>
                <div className="pf-h-sec">
                    <span className="pf-h-sec-t">Модули</span>
                    <div className="pf-h-mods">
                        {props.modules.map((module) => {
                            const on = module.on && !empty;
                            return (
                                <span key={module.name} className={`pf-h-mod${on ? ' is-on' : ''}`} data-tip={on ? module.name : `${module.name} — нет в профиле`} tabIndex={0}>
                                    <Icon name={module.icon} size={20} />
                                    {on && <i className="dot ok" />}
                                </span>
                            );
                        })}
                    </div>
                </div>
                {!empty && <PlacesBlock places={props.places} devices={props.devices} lock={props.lock} onSave={props.onSavePlaces} />}
                <div className="pf-h-foot">
                    <div>
                        <span>
                            <Icon name="clock" size={14} />
                            Источник времени
                        </span>
                        <b>{empty ? '—' : props.timeSource || 'определяется при запуске'}</b>
                    </div>
                    <div>
                        <span>
                            <Icon name="layers" size={14} />
                            Отличия от профиля
                        </span>
                        <b className={props.differences ? 'is-save' : ''}>
                            {empty
                                ? '—'
                                : props.differences
                                  ? `${props.differences} ${plural(props.differences, 'объект', 'объекта', 'объектов')}${props.conflicts ? `, конфликтов ${props.conflicts}` : ''}`
                                  : 'нет'}
                        </b>
                    </div>
                </div>
            </div>
            {swap && <SwapStage swap={swap} />}
        </section>
    );
}
