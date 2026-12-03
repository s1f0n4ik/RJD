import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router-dom';
import { Icon, type IconName } from '../../app/Icons';
import { reducedMotion } from '../../app/motion';

// Перелёт машины из левой колонки на середину карточки и раскрытие слоя смены
const FLIGHT_MS = 700;
const FLIGHT_EASE = 'cubic-bezier(.65,0,.35,1)';
import { savedAt, timezoneLabel, versionNumber, type MachineCard, type Profile } from './library-api';
import { KIND_TITLE, machineImage, machineKind, type MachineKind } from './machine-kind';
import { MenuPop } from './MenuPop';

// Место — устройство системы: модули, которые оно умеет, и включённые в профиле
export interface HeroPlace {
    key: string;
    name: string;
    ip: string;
    online: boolean;
    available: string[];
    modules: string[];
    // Профиль помнит устройство, а в машине его нет
    missing?: boolean;
}

export interface HeroModule {
    icon: IconName;
    name: string;
    on: boolean;
}

export interface HeroActions {
    onPick: (id: string) => void;
    onDelete: (id: string) => void;
    onNew: () => void;
    onImport: () => void;
    onExport: () => void;
    onVersions: () => void;
    onSave: () => void;
    // Отбросить несохранённые изменения после версии
    onDiscard: () => void;
    onPull: () => void;
}

const MODULE_LABELS: Record<string, string> = { neural: 'Тех. зрение', birdview: '360' };
export const placeModules = (modules: string[]) => modules.map((module) => MODULE_LABELS[module] ?? module).join(', ');
// Пояса для карточки: UTC+2…UTC+11 и текущий, если он вне списка
const ZONES = Array.from({ length: 10 }, (_, index) => (index + 2) * 60);
const plural = (count: number, one: string, few: string, many: string) =>
    count % 10 === 1 && count % 100 !== 11 ? one : count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 10 || count % 100 >= 20) ? few : many;

// Панель правки карточки по «Изменить»: поля, сетка поясов, Отмена/Сохранить; не помещается снизу — открывается вверх
function CardPanel({ anchor, card, onClose, onSave }: {
    anchor: RefObject<HTMLButtonElement | null>;
    card: MachineCard;
    onClose: () => void;
    onSave: (card: MachineCard) => Promise<boolean>;
}) {
    const [draft, setDraft] = useState(card);
    const [saving, setSaving] = useState(false);
    const [tried, setTried] = useState(false);
    const bad = !!draft.imei && draft.imei.length !== 15;
    const zones = ZONES.includes(card.tz_offset_min) ? ZONES : [...ZONES, card.tz_offset_min].sort((a, b) => a - b);
    const save = async () => {
        setTried(true);
        if (bad) return;
        setSaving(true);
        const done = await onSave({ ...draft, series: draft.series.trim(), serial: draft.serial.trim() });
        setSaving(false);
        if (done) onClose();
    };
    const field = (key: 'series' | 'serial' | 'imei', label: string, props: Record<string, unknown>) => (
        <label className="pf-f">
            <span>{label}</span>
            <input
                className={`inp inp--text${key === 'series' ? '' : ' num'}${key === 'imei' && tried && bad ? ' is-err' : ''}`}
                value={draft[key]}
                aria-invalid={key === 'imei' && tried && bad}
                onChange={(event) => {
                    const value = key === 'imei' ? event.target.value.replace(/\D/g, '') : event.target.value;
                    setDraft((previous) => ({ ...previous, [key]: value }));
                    if (key === 'imei') setTried(false);
                }}
                {...props}
            />
        </label>
    );
    return (
        <MenuPop anchor={anchor} align="end" role="dialog" className="pf-card-pop" onClose={saving ? () => undefined : onClose}>
            <div className="pf-card-h">
                <b>Карточка машины</b>
                <span>
                    <Icon name="lock" size={12} />
                    общая для всех профилей
                </span>
            </div>
            {card.remote?.managed && (
                <div className="pf-card-note">
                    <Icon name="lock" size={14} />
                    <span>
                        Тип, номер и IMEI ведёт сервер парка. Их правка уйдёт на сервер запросом, и до ответа действует прежнее
                        значение. Часовой пояс меняется сразу.
                    </span>
                </div>
            )}
            {field('series', 'Тип машины', { maxLength: 64, placeholder: 'Например, АС-01', autoFocus: true })}
            {field('serial', 'Номер машины', { maxLength: 32 })}
            {field('imei', 'IMEI КРСПС', { maxLength: 15, inputMode: 'numeric', placeholder: '15 цифр' })}
            {tried && bad && <span className="pf-card-err">IMEI — 15 цифр</span>}
            <div className="pf-f">
                <span>Часовой пояс машины</span>
                <div className="pf-tz" role="radiogroup" aria-label="Часовой пояс машины">
                    {zones.map((minutes) => (
                        <button
                            key={minutes}
                            className={`pf-tz-i num${minutes === draft.tz_offset_min ? ' is-on' : ''}`}
                            role="radio"
                            aria-checked={minutes === draft.tz_offset_min}
                            onClick={() => setDraft((previous) => ({ ...previous, tz_offset_min: minutes }))}
                        >
                            {timezoneLabel(minutes)}
                        </button>
                    ))}
                </div>
            </div>
            <div className="pf-card-f">
                <button className="btn btn--sm" disabled={saving} onClick={onClose}>
                    Отмена
                </button>
                <button className="btn btn--sm btn--save" disabled={saving} onClick={() => void save()}>
                    {saving ? 'Сохранение…' : 'Сохранить'}
                </button>
            </div>
        </MenuPop>
    );
}

// Карточка машины: одна на машину, общая для всех профилей; сама только показывает значения
function MachineCardBlock({ card, lock, onSave }: { card: MachineCard; lock: string; onSave: (card: MachineCard) => Promise<boolean> }) {
    const anchor = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    const request = card.remote?.managed ? card.remote.request : null;
    const last = card.remote?.managed ? card.remote.last_request : null;
    const field = (value: string, label: string, mono: boolean) => (
        <label className="pf-mc-f">
            <span>{label}</span>
            <input className={`pf-mc-in${mono ? ' num' : ''}`} value={value} placeholder="—" readOnly tabIndex={-1} />
        </label>
    );
    return (
        <div className="pf-mc">
            <div className="pf-mc-h">
                <b>Карточка машины</b>
                <span className="pf-mc-shared">
                    <Icon name="lock" size={12} />
                    {card.remote?.managed ? 'общая для всех профилей, ведётся на сервере парка' : 'общая для всех профилей машины'}
                </span>
                <button
                    ref={anchor}
                    className="btn btn--sm btn--ghost pf-mc-edit"
                    disabled={!!lock}
                    data-tip={lock || undefined}
                    aria-expanded={open}
                    onClick={() => setOpen((value) => !value)}
                >
                    <Icon name="pen" size={14} />
                    Изменить
                </button>
            </div>
            <div className="pf-mc-grid">
                {field(card.series, 'Тип машины', false)}
                {field(card.serial, 'Номер машины', true)}
                {field(card.imei, 'IMEI КРСПС', true)}
                <div className="pf-mc-f">
                    <span>Часовой пояс</span>
                    <button className="pf-mc-in pf-mc-sel num" disabled tabIndex={-1}>
                        {timezoneLabel(card.tz_offset_min)}
                    </button>
                </div>
            </div>
            {request ? (
                <div className="pf-mc-note">
                    <Icon name="clock" size={14} />
                    <span>
                        Правка отправлена на сервер парка: <b>{cardText(request.card)}</b>. До ответа действует прежнее значение.
                    </span>
                </div>
            ) : last?.outcome === 'rejected' ? (
                <div className="pf-mc-note is-err">
                    <Icon name="warn" size={14} />
                    <span>Сервер парка отклонил правку «{cardText(last.card)}». Действует значение сервера.</span>
                </div>
            ) : null}
            {open && <CardPanel anchor={anchor} card={card} onClose={() => setOpen(false)} onSave={onSave} />}
        </div>
    );
}

const cardText = (card: { series: string; serial: string; imei: string }) =>
    [card.series, card.serial && `№ ${card.serial}`, card.imei && `IMEI ${card.imei}`].filter(Boolean).join(', ') || 'пусто';

// Устройства профиля: их модули включаются и выключаются здесь, в профиль устройства входят в «Устройствах»
function PlacesBlock({ places, lock, onSave }: {
    places: HeroPlace[];
    lock: string;
    onSave: (off: Record<string, string[]>) => Promise<boolean>;
}) {
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState<Record<string, string[]>>({});
    const [saving, setSaving] = useState(false);
    const modulesOf = (place: HeroPlace) => (editing ? draft[place.key] ?? place.modules : place.modules);
    const toggle = (place: HeroPlace, module: string) => {
        const on = modulesOf(place);
        setDraft((previous) => ({
            ...previous,
            [place.key]: place.available.filter((item) => (item === module ? !on.includes(module) : on.includes(item))),
        }));
    };
    const done = async () => {
        const off = Object.fromEntries(
            places
                .filter((place) => draft[place.key] && draft[place.key].join() !== place.modules.join())
                .map((place) => [place.key, place.available.filter((module) => !draft[place.key].includes(module))]),
        );
        if (!Object.keys(off).length) {
            setEditing(false);
            return;
        }
        setSaving(true);
        const saved = await onSave(off);
        setSaving(false);
        if (saved) setEditing(false);
    };
    return (
        <div className={`pf-h-sec pf-pl${editing ? ' is-edit' : ''}`}>
            <div className="pf-h-sec-row">
                <span className="pf-h-sec-t">Устройства профиля</span>
                {!!places.length && (
                    <button
                        className="btn btn--sm btn--ghost pf-mc-edit"
                        disabled={saving || (!editing && !!lock)}
                        data-tip={!editing && lock ? lock : undefined}
                        onClick={() => {
                            if (editing) return void done();
                            setDraft({});
                            setEditing(true);
                        }}
                    >
                        <Icon name={editing ? 'check' : 'pen'} size={14} />
                        {saving ? 'Сохранение…' : editing ? 'Готово' : 'Модули'}
                    </button>
                )}
            </div>
            <div className="pf-pl-list">
                {places.map((place) => {
                    const on = modulesOf(place);
                    return (
                        <div className={`pf-pl-row${place.online ? '' : ' is-off'}`} key={place.key}>
                            <div className="pf-pl-l">
                                <b>
                                    <span className={`dot${place.online ? ' ok' : ''}`} />
                                    {place.name}
                                </b>
                                <span>
                                    {place.missing ? 'нет в машине' : <><span className="num">{place.ip}</span> · {place.online ? 'в сети' : 'не в сети'}</>}
                                </span>
                            </div>
                            <div className="pf-pl-m">
                                {place.available.map((module) => (
                                    <button
                                        key={module}
                                        className={`pf-pl-mod${on.includes(module) ? ' is-on' : ''}`}
                                        aria-pressed={on.includes(module)}
                                        disabled={!editing || saving}
                                        onClick={() => toggle(place, module)}
                                    >
                                        {MODULE_LABELS[module] ?? module}
                                    </button>
                                ))}
                                {!place.available.length && <span className="pf-muted">без модулей</span>}
                            </div>
                        </div>
                    );
                })}
                {!places.length && (
                    <div className="pf-pl-none">
                        <Icon name="warn" size={15} />
                        <span>Профиль не использует ни одного устройства</span>
                        <Link to="/devices">Устройства</Link>
                    </div>
                )}
            </div>
            <span className="pf-pl-hint">Устройства добавляются в профиль в разделе «Устройства»</span>
        </div>
    );
}

// Смена профиля: у каждого профиля своя картинка машины; выбор другого — загрузка
function ProfileSwitch({ profiles, empty, current, lock, switchLock, admin, actions }: {
    profiles: Profile[];
    empty: boolean;
    // Тип загруженного профиля с экрана: у старого бэкенда в списке профилей интеграции нет
    current: MachineKind;
    lock: string;
    switchLock: string;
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
                                    disabled={profile.active || !!switchLock}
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
                    <button className="pf-pop-i is-new" role="menuitem" disabled={!admin || !!lock} onClick={() => pick(actions.onNew)}>
                        <Icon name="plus" size={15} />
                        <b>Новый профиль…</b>
                        <span className="pf-pop-note">ядро и устройства машины</span>
                    </button>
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
    // Почему пункт недоступен; пусто — доступен
    hint?: string;
    // Пояснение справа: «станет v3», «изменений нет»
    note?: string;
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
                                {item.note && <span className="pf-pop-note">{item.note}</span>}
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
    // Причина, по которой профиль сейчас не меняется; пусто — можно
    lock: string;
    // Причина, по которой меню профиля недоступно
    menuLock: string;
    // Выбор другого профиля: при сбое перехода открыт, это один из выходов из сбоя
    switchLock: string;
    // Почему профиль нельзя обновить с устройств; пусто — можно
    pullLock: string;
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
    card: MachineCard;
    places: HeroPlace[];
    timeSource?: string;
    // Изменений рабочего состояния после выбранной версии
    changes: number;
    onSaveCard: (card: MachineCard) => Promise<boolean>;
    onSavePlaces: (off: Record<string, string[]>) => Promise<boolean>;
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
    const version = profile ? versionNumber(profile) : '';
    const next = profile ? Math.max(0, ...profile.versions.map((item) => item.number)) + 1 : 1;
    const none = empty ? 'Профиль не выбран' : '';
    const versionLine = profile ? (props.changes ? `есть изменения после v${version}` : `v${version} · сохранён ${savedAt(profile)}`) : '';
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
                                    {profile.id} v{version}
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
                {!empty && <MachineCardBlock card={props.card} lock={props.admin ? props.menuLock : 'Нужны права администратора'} onSave={props.onSaveCard} />}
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
                    <span className="pf-h-stat-s">{empty ? 'камеры и модули выключены' : props.detail || versionLine}</span>
                    <div className="pf-h-actions">
                        <ProfileSwitch profiles={props.profiles} empty={empty} current={kind} lock={props.menuLock} switchLock={props.switchLock} admin={props.admin} actions={props.actions} />
                        <MoreMenu
                            items={[
                                {
                                    icon: 'save',
                                    label: 'Сохранить версию',
                                    hint: none || props.lock || (props.changes ? '' : 'Изменений после версии нет'),
                                    note: props.changes ? `станет v${next}` : 'изменений нет',
                                    onSelect: props.actions.onSave,
                                },
                                {
                                    icon: 'undo',
                                    label: 'Откатить изменения',
                                    hint: none || props.lock || (props.changes ? '' : 'Изменений после версии нет'),
                                    note: props.changes ? `вернуть v${version}` : 'изменений нет',
                                    onSelect: props.actions.onDiscard,
                                },
                                { icon: 'refresh', label: 'Обновить профиль с устройств', hint: none || props.pullLock, onSelect: props.actions.onPull },
                                { icon: 'list', label: 'Версии профиля', hint: none, count: profile?.versions.length, onSelect: props.actions.onVersions },
                                null,
                                { icon: 'plus', label: 'Новый профиль', hint: props.admin ? props.menuLock : 'Нужны права администратора', onSelect: props.actions.onNew },
                                { icon: 'down', label: 'Импорт профиля из файла', hint: props.admin ? '' : 'Нужны права администратора', onSelect: props.actions.onImport },
                                { icon: 'up', label: 'Экспорт профиля в файл', hint: none, onSelect: props.actions.onExport },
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
                {!empty && <PlacesBlock places={props.places} lock={props.lock} onSave={props.onSavePlaces} />}
                <div className="pf-h-foot">
                    <div>
                        <span>
                            <Icon name="clock" size={14} />
                            Источник времени
                        </span>
                        <b>{empty ? '—' : props.timeSource || 'определяется при запуске'}</b>
                    </div>
                </div>
            </div>
            {swap && <SwapStage swap={swap} />}
        </section>
    );
}
