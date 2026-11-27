import { useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../app/Icons';
import { Select } from '../../app/Select';
import type { Device } from '../../services/devices';
import { useEditMode } from './edit-mode';
import { savedAt, timezoneLabel, versionNumber, type Profile, type Source } from './library-api';
import { KIND_TITLE, machineImage, machineKind, type MachineKind } from './machine-kind';
import { MenuPop } from './MenuPop';

export interface HeroPlace {
    key: string;
    name: string;
    modules: string[];
    device: string;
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
                        <Icon name="chev" size={12} className="pf-caret" />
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

// Места и устройства: просмотр списком; правка — устройство у каждого места
function PlacesBlock({ places, devices, lock, onSave }: {
    places: HeroPlace[];
    devices: Device[];
    lock: string;
    onSave: (bindings: Record<string, string>) => Promise<boolean>;
}) {
    const root = useRef<HTMLDivElement>(null);
    const edit = useEditMode(root);
    const [draft, setDraft] = useState<Record<string, string>>({});
    const [saving, setSaving] = useState(false);
    const deviceOf = (key: string, fallback: string) => (edit.editing ? draft[key] ?? fallback : fallback);
    const save = async () => {
        const changed = Object.fromEntries(Object.entries(draft).filter(([key, id]) => places.find((place) => place.key === key)?.device !== id));
        if (!Object.keys(changed).length) {
            edit.leave();
            return;
        }
        setSaving(true);
        const done = await onSave(changed);
        setSaving(false);
        if (done) edit.leave();
    };
    return (
        <div ref={root} className={`pf-h-sec pf-pl${edit.live ? ' is-edit' : ''}`}>
            <div className="pf-h-sec-row">
                <span className="pf-h-sec-t">Места и устройства</span>
                {edit.editing ? (
                    <span className="pf-mc-act" data-edit-fade>
                        <button className="btn btn--sm" disabled={saving || !edit.live} onClick={() => edit.leave()}>
                            Отмена
                        </button>
                        <button className="btn btn--sm btn--save" disabled={saving || !edit.live} onClick={() => void save()}>
                            {saving ? 'Сохранение…' : 'Сохранить'}
                        </button>
                    </span>
                ) : (
                    <button
                        className="btn btn--sm btn--ghost pf-mc-edit"
                        data-view-fade
                        disabled={!!lock || !places.length}
                        onClick={() => {
                            setDraft({});
                            edit.enter();
                        }}
                    >
                        <Icon name="pen" size={14} />
                        Изменить
                    </button>
                )}
            </div>
            <div className="pf-pl-list">
                {places.map((place) => {
                    const id = deviceOf(place.key, place.device);
                    const device = devices.find((item) => item.id === id);
                    return (
                        <div className="pf-dev" key={place.key}>
                            <div className="pf-dev-l">
                                <b>{place.name || place.key}</b>
                                <span>{placeModules(place.modules) || 'без модулей'}</span>
                            </div>
                            <Icon name="chev" size={14} />
                            <Select
                                className="pf-dev-sel"
                                value={id}
                                disabled={!edit.live}
                                display={<span className="pf-dev-v"><DeviceValue device={device} id={id} /></span>}
                                options={[
                                    ...devices.map((item) => ({
                                        value: item.id,
                                        label: item.name || item.id,
                                        hint: item.ip,
                                        dot: item.status === 'online' ? ('ok' as const) : undefined,
                                    })),
                                    ...(id && !device ? [{ value: id, label: id, hint: 'нет в реестре', muted: true }] : []),
                                    { value: '', label: 'Не привязывать' },
                                ]}
                                onChange={(value) => setDraft((previous) => ({ ...previous, [place.key]: value }))}
                            />
                        </div>
                    );
                })}
                {!places.length && <div className="pf-pl-none">Места не заданы в профиле</div>}
            </div>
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
                <Icon name="chev" size={12} className="pf-caret" />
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
                                    {profile.active && <Icon name="check" size={15} className="pf-pop-ic" />}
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

export interface HeroProps {
    empty: boolean;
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
    onSavePlaces: (bindings: Record<string, string>) => Promise<boolean>;
    actions: HeroActions;
}

export function ProfileHero(props: HeroProps) {
    const { empty, kind, profile, metrics } = props;
    const plan = kind !== 'rsm' && kind !== 'iskra';
    const metric = (value: ReactNode, label: string, unit: string) => (
        <div className="pf-h-m">
            <b className="num">{value}</b>
            <span>{label}</span>
            {unit && <em>{unit}</em>}
        </div>
    );
    const passportTip = props.menuLock;
    return (
        <section className={`pf-hero${props.tone === 'err' ? ' is-err' : ''}`}>
            <div className={`pf-h-left${empty ? ' is-empty' : ''}`}>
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
                    <img src={machineImage(empty ? '' : kind)} alt={empty ? 'Машина' : `${KIND_TITLE[kind]}, вид сбоку`} />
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
        </section>
    );
}
