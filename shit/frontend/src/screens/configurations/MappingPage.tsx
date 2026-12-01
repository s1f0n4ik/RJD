import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon, type IconName } from '../../app/Icons';
import { Modal } from '../../app/Modal';
import { EASE_OUT, reducedMotion } from '../../app/motion';
import { Select } from '../../app/Select';
import { dictName, type DictEntry, type Dictionaries } from '../../features/krsps/utils/dictionaries';
import { dictionariesOf, isIskraTable, isKztTable, type IskraTable, type KztTable, type ModelTable, type RsmTable, type RulesSettings, type RulesTable } from './api';
import { MenuPop } from './MenuPop';
import type { CameraRef } from './RulesPanels';
import {
    ISKRA,
    KZT,
    NEUTRAL,
    NumberSelect,
    RSM,
    IskraCamerasCard,
    IskraDevicesCard,
    KztComposition,
    autoNo,
    dictMeta,
    put,
    tableUsage,
    zoneNo,
    type Kind,
    type NeuralModel,
} from './TablePanels';

type RulesKind = 'rsm' | 'iskra' | 'kzt';
type Send = 'all' | 'sent' | 'out';

export interface SaveState {
    state: 'idle' | 'saving' | 'saved' | 'error';
    at?: number;
    error?: string;
}

const KIND: Record<RulesKind, Kind> = { rsm: RSM, iskra: ISKRA, kzt: KZT };
const NUMBERS_1_8 = [1, 2, 3, 4, 5, 6, 7, 8];
// Короткие подписи словарей для блока слева: «8 типов, 4 опасности»
const DICT_SHORT: Record<string, [string, string, string]> = {
    type: ['тип', 'типа', 'типов'],
    danger: ['опасность', 'опасности', 'опасностей'],
    code: ['код', 'кода', 'кодов'],
    zone: ['зона', 'зоны', 'зон'],
    attachment: ['навесное', 'навесных', 'навесных'],
};
const EMPTY: ModelTable = { classes: {}, superclasses: {}, zones: {} };
const kindOf = (table: RulesTable): RulesKind => (isKztTable(table) ? 'kzt' : isIskraTable(table) ? 'iskra' : 'rsm');
const plural = (count: number, one: string, few: string, many: string) =>
    count % 10 === 1 && count % 100 !== 11 ? one : count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 10 || count % 100 >= 20) ? few : many;

// Класс в АС КРСПС: число, отправляется ли и что за строка
interface ClassRow {
    cls: NeuralModel['classes'][number];
    group?: NeuralModel['superclasses'][number];
    place: number;
    own: number | undefined;
    sent: boolean;
    // КЖТ: груз в слоте или навесное от группы
    cargo: boolean;
    fromGroup: boolean;
    changed: boolean;
    // Класс задаёт зону: его обнаружения до мастера не доходят, сопоставлять нечего
    zone?: NeuralModel['zones'][number];
}

function classRows(kind: RulesKind, table: RulesTable, base: RulesTable | undefined, model: NeuralModel, dicts: Dictionaries): ClassRow[] {
    const k = KIND[kind];
    const t = table.models[model.id] ?? EMPTY;
    const b = base?.models[model.id] ?? EMPTY;
    const kzt = kind === 'kzt' ? (table as KztTable) : null;
    return model.classes.map((cls) => {
        const place = model.superclasses.findIndex((group) => group.key === cls.superclass);
        const group = place >= 0 ? model.superclasses[place] : undefined;
        const id = String(cls.id);
        const changed = t.classes[id] !== b.classes[id];
        const zone = model.zones.find((z) => z.class === id);
        if (zone) return { cls, group, place, own: t.classes[id], cargo: false, fromGroup: false, changed, sent: false, zone };
        if (kzt && group) {
            const cargo = group.key === kzt.cargo_superclass;
            const code = autoNo(t.superclasses, place);
            return { cls, group, place, own: undefined, cargo, fromGroup: !cargo, changed, sent: cargo ? kzt.cargo.includes(cls.name) : !!code && !!dictName(dicts, 'attachment', code) };
        }
        const n = autoNo(t.classes, cls.id);
        return { cls, group, place, own: t.classes[id], cargo: false, fromGroup: false, changed, sent: !!n && !!dictName(dicts, k.cls, n) };
    });
}

// Группа класса цветной меткой
function Chip({ group }: { group?: NeuralModel['superclasses'][number] }) {
    return group ? (
        <span className="mp-grp">
            <i style={{ background: group.color || NEUTRAL }} />
            <span>{group.name || group.key}</span>
        </span>
    ) : (
        <span className="mp-grp is-none">без группы</span>
    );
}

function Check({ on }: { on: boolean }) {
    return <span className={`mp-check${on ? ' is-on' : ''}`}>{on && <Icon name="check" size={12} />}</span>;
}

// Фильтр классов: кнопка со счётчиком, условия — в меню
function Filter({ send, groups, changed, counts, model, rows, onSend, onGroup, onChanged, onReset }: {
    send: Send;
    groups: Set<string>;
    changed: boolean;
    counts: { all: number; sent: number; changed: number };
    model: NeuralModel;
    rows: ClassRow[];
    onSend: (value: Send) => void;
    onGroup: (key: string) => void;
    onChanged: () => void;
    onReset: () => void;
}) {
    const anchor = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    const active = (send !== 'all' ? 1 : 0) + groups.size + (changed ? 1 : 0);
    const radio = (id: Send, label: string, count: number) => (
        <button className={`pf-pop-i${send === id ? ' is-on' : ''}`} role="menuitemradio" aria-checked={send === id} onClick={() => onSend(id)}>
            <span className={`mp-radio${send === id ? ' is-on' : ''}`} />
            <b>{label}</b>
            <span className="num">{count}</span>
        </button>
    );
    const keys = [...model.superclasses.map((group) => group.key), ...(rows.some((row) => !row.group) ? [''] : [])];
    return (
        <>
            <button ref={anchor} className={`btn btn--sm mp-fbtn${active ? ' is-on' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
                <Icon name="list" size={14} />
                Фильтр
                {active > 0 && <span className="mp-fbadge num">{active}</span>}
            </button>
            {open && (
                <MenuPop anchor={anchor} align="end" className="mp-fmenu" onClose={() => setOpen(false)}>
                    <span className="mp-fmenu-t">Отправка в АС КРСПС</span>
                    {radio('all', 'Все классы', counts.all)}
                    {radio('sent', 'Отправляются', counts.sent)}
                    {radio('out', 'Не отправляются', counts.all - counts.sent)}
                    <div className="pf-pop-sep" />
                    <span className="mp-fmenu-t">Группа</span>
                    {keys.map((key) => {
                        const group = model.superclasses.find((item) => item.key === key);
                        return (
                            <button key={key || 'none'} className="pf-pop-i" role="menuitemcheckbox" aria-checked={groups.has(key)} onClick={() => onGroup(key)}>
                                <Check on={groups.has(key)} />
                                <b>{group ? group.name || group.key : 'Без группы'}</b>
                                <span className="num">{rows.filter((row) => (row.group?.key ?? '') === key).length}</span>
                            </button>
                        );
                    })}
                    <div className="pf-pop-sep" />
                    <button className="pf-pop-i" role="menuitemcheckbox" aria-checked={changed} onClick={onChanged}>
                        <Check on={changed} />
                        <b>Только изменённые на машине</b>
                        <span className="num">{counts.changed}</span>
                    </button>
                    <div className="mp-fmenu-a">
                        <button className="btn btn--sm btn--ghost" disabled={!active} onClick={onReset}>
                            Сбросить
                        </button>
                    </div>
                </MenuPop>
            )}
        </>
    );
}

// Конфигурация нейросети: шапка, группы и классы — три отдельных блока
function ConfigDetail({ kind, model, table, base, settings, onTable }: {
    kind: RulesKind;
    model: NeuralModel;
    table: RulesTable;
    base?: RulesTable;
    settings: RulesSettings;
    onTable: (table: RulesTable) => void;
}) {
    const k = KIND[kind];
    const dicts = dictionariesOf(settings);
    const t = table.models[model.id] ?? EMPTY;
    const b = base?.models[model.id] ?? EMPTY;
    const rows = classRows(kind, table, base, model, dicts);
    const [find, setFind] = useState('');
    const [send, setSend] = useState<Send>('all');
    const [groups, setGroups] = useState<Set<string>>(new Set());
    const [changed, setChanged] = useState(false);
    const shown = rows.filter(
        (row) =>
            (send === 'all' || (send === 'sent' ? row.sent : !row.sent)) &&
            (!groups.size || groups.has(row.group?.key ?? '')) &&
            (!changed || row.changed) &&
            (!find.trim() || row.cls.name.toLowerCase().includes(find.trim().toLowerCase()) || String(row.cls.id) === find.trim()),
    );
    const setModel = (value: ModelTable) => onTable({ ...table, models: { ...table.models, [model.id]: value } });
    const kzt = kind === 'kzt' ? (table as KztTable) : null;
    const sent = rows.filter((row) => row.sent).length;

    const groupTable =
        kind === 'iskra' ? (
            <section className="mp-card">
                <div className="mp-card-h">
                    <Icon name="zone" size={16} />
                    <b>Зоны</b>
                    <span>номер зоны в записи 28163</span>
                </div>
                <div className="mp-table">
                    <div className="mp-t-head mp-t-g">
                        <span>Зона</span>
                        <span>id</span>
                        <span>Номер в записи</span>
                    </div>
                    {model.zones.length ? (
                        [...model.zones, { id: 0, name: 'Вне зон', color: '' }].map((zone) => {
                            const own = t.zones?.[String(zone.id)];
                            return (
                                <div key={zone.id} className={`mp-t-row mp-t-g${own !== b.zones?.[String(zone.id)] ? ' is-mod' : ''}`}>
                                    <span className="mp-grp">
                                        {zone.id > 0 && <i style={{ background: zone.color || NEUTRAL }} />}
                                        {zone.name}
                                        {'class' in zone && zone.class != null && (
                                            <span className="tag">по классу «{model.classes.find((c) => String(c.id) === zone.class)?.name ?? zone.class}»</span>
                                        )}
                                    </span>
                                    <span className="num mp-muted">{zone.id}</span>
                                    <NumberSelect
                                        entries={dicts.zone ?? []}
                                        value={own}
                                        auto={zoneNo({}, zone.id)}
                                        autoLabel="По умолчанию · id"
                                        autoMark={<span className="mt-plus">{zone.id ? 'id' : '0'}</span>}
                                        empty="пусто"
                                        onChange={(value) => setModel({ ...t, zones: put(t.zones ?? {}, String(zone.id), value) })}
                                    />
                                </div>
                            );
                        })
                    ) : (
                        <div className="mp-more">Зон в конфигурации нет</div>
                    )}
                </div>
            </section>
        ) : (
            <section className="mp-card">
                <div className="mp-card-h">
                    <Icon name={kind === 'rsm' ? 'warn' : 'box'} size={16} />
                    <b>{kind === 'rsm' ? 'Опасность групп' : 'Навесное по группам'}</b>
                    <span>{kind === 'rsm' ? 'уходит в АС КРСПС с каждым классом группы' : 'код навесного для классов группы'}</span>
                </div>
                <div className="mp-table">
                    <div className="mp-t-head mp-t-g">
                        <span>Группа нейросети</span>
                        <span>Классов</span>
                        <span>{kind === 'rsm' ? 'Опасность для АС КРСПС' : 'Код навесного'}</span>
                    </div>
                    {model.superclasses.map((group, index) => {
                        const own = t.superclasses[String(index)];
                        return (
                            <div key={group.key} className={`mp-t-row mp-t-g${own !== b.superclasses[String(index)] ? ' is-mod' : ''}`}>
                                <Chip group={group} />
                                <span className="num mp-muted">{rows.filter((row) => row.group?.key === group.key).length}</span>
                                {kzt && group.key === kzt.cargo_superclass ? (
                                    <span className="mp-cargo">
                                        <span className="tag is-ok">грузы</span>в слова 18–20
                                    </span>
                                ) : (
                                    <NumberSelect
                                        entries={dicts[k.sup ?? ''] ?? []}
                                        value={own}
                                        auto={index + 1}
                                        autoLabel="По умолчанию · № + 1"
                                        autoMark={null}
                                        empty={k.empty}
                                        onChange={(value) => setModel({ ...t, superclasses: put(t.superclasses, String(index), value) })}
                                    />
                                )}
                            </div>
                        );
                    })}
                    {!model.superclasses.length && <div className="mp-more">Групп в конфигурации нет</div>}
                </div>
            </section>
        );

    const outcome = (row: ClassRow): ReactNode => {
        if (row.zone)
            return (
                <span className="mp-zone-out">
                    <span className="zone-tag" style={{ '--z': row.zone.color || NEUTRAL } as CSSProperties}>
                        <i className="zone-g" />
                        {row.zone.name}
                    </span>
                    зона — не отправляется
                </span>
            );
        if (row.cargo) {
            const slot = kzt!.cargo.indexOf(row.cls.name);
            return (
                <span className="mp-cargo">
                    <span className="tag is-ok">груз</span>
                    {slot >= 0 ? `слово ${18 + slot}` : 'не в слотах'}
                </span>
            );
        }
        if (row.fromGroup)
            return (
                <span className="mp-cargo">
                    <span className="mt-from">↳</span>от группы
                </span>
            );
        return (
            <NumberSelect
                entries={dicts[k.cls] ?? []}
                value={row.own}
                auto={row.cls.id + 1}
                autoLabel="По умолчанию · id + 1"
                autoMark={null}
                empty={k.empty}
                onChange={(value) => setModel({ ...t, classes: put(t.classes, String(row.cls.id), value) })}
            />
        );
    };

    return (
        <div className="mp-d mp-d--stack">
            <div className="mp-card mp-d-head">
                <Icon name="eye" size={18} />
                <div>
                    <b>{model.name}</b>
                    <span className="num mp-muted">{model.file || model.id}</span>
                </div>
                <span className="mp-send">
                    <span className="dot ok" />В АС КРСПС <b className="num">{sent}</b> из {rows.length} {plural(rows.length, 'класса', 'классов', 'классов')}
                </span>
            </div>
            {groupTable}
            <section className="mp-card">
                <div className="mp-card-h">
                    <Icon name="layers" size={16} />
                    <b>{kind === 'rsm' ? 'Классы и типы обнаружения' : kind === 'iskra' ? 'Классы и коды' : 'Классы и навесное'}</b>
                    <label className="mp-find">
                        <Icon name="search" size={14} />
                        <input placeholder="Найти класс" value={find} onChange={(event) => setFind(event.target.value)} />
                    </label>
                    <Filter
                        send={send}
                        groups={groups}
                        changed={changed}
                        counts={{ all: rows.length, sent, changed: rows.filter((row) => row.changed).length }}
                        model={model}
                        rows={rows}
                        onSend={setSend}
                        onGroup={(key) =>
                            setGroups((previous) => {
                                const next = new Set(previous);
                                if (next.has(key)) next.delete(key);
                                else next.add(key);
                                return next;
                            })
                        }
                        onChanged={() => setChanged((value) => !value)}
                        onReset={() => {
                            setSend('all');
                            setGroups(new Set());
                            setChanged(false);
                        }}
                    />
                </div>
                <div className="mp-table">
                    <div className="mp-t-head mp-t-c">
                        <span>id</span>
                        <span>Класс нейросети</span>
                        <span>Группа</span>
                        <span>{dictMeta(k.cls).title}</span>
                    </div>
                    {shown.map((row) => (
                        <div key={row.cls.id} className={`mp-t-row mp-t-c${row.changed ? ' is-mod' : ''}${row.sent ? '' : ' is-out'}`}>
                            <span className="num mp-muted">{row.cls.id}</span>
                            <b>{row.cls.name}</b>
                            <Chip group={row.group} />
                            {outcome(row)}
                        </div>
                    ))}
                    {!shown.length && <div className="mp-more">{rows.length ? 'Нет классов под фильтр' : 'Классов в конфигурации нет'}</div>}
                </div>
            </section>
        </div>
    );
}

// Номера камер РСМ-2000: номер справа крупно, каждый номер — у одной камеры
function RsmCameras({ value, base, cameras, onChange }: { value: Record<string, number>; base?: Record<string, number>; cameras: CameraRef[]; onChange: (value: Record<string, number>) => void }) {
    const ids = [...new Set([...cameras.map((camera) => camera.id), ...Object.keys(value)])];
    const used = new Set(Object.values(value));
    return (
        <div className="mp-d">
            <div className="mp-d-head">
                <Icon name="cam" size={18} />
                <div>
                    <b>Номера камер</b>
                    <span className="mp-muted">номер уходит в АС КРСПС с каждым обнаружением</span>
                </div>
            </div>
            <div className="mp-cams">
                {ids.map((id) => {
                    const camera = cameras.find((item) => item.id === id);
                    const no = value[id] ?? 0;
                    return (
                        <div className={`mp-cam${no !== (base?.[id] ?? 0) ? ' is-mod' : ''}`} key={id}>
                            <div className="mp-cam-t">
                                <b>{camera?.name ?? id}</b>
                                <span>
                                    <span className="num">{id}</span>
                                    {camera ? camera.device : 'нет в профиле'}
                                </span>
                            </div>
                            <Select
                                className="mp-cam-no"
                                value={String(no)}
                                display={<span className="num">{no || '—'}</span>}
                                options={[
                                    { value: '0', label: 'Не назначен' },
                                    ...NUMBERS_1_8.filter((n) => n === no || !used.has(n)).map((n) => ({ value: String(n), label: `Номер ${n}` })),
                                ]}
                                onChange={(next) => onChange(put(value, id, next === '0' ? undefined : Number(next)))}
                            />
                        </div>
                    );
                })}
                {!ids.length && <div className="mp-more">Камер технического зрения нет</div>}
            </div>
        </div>
    );
}

// Словари: строки добавляются со следующим свободным кодом и удаляются с подтверждением
function DictionaryEditor({ title, settings, base, usage, onChange }: {
    title: string;
    settings: RulesSettings;
    base?: RulesSettings;
    usage: Record<string, Map<number, number>>;
    onChange: (dictionaries: Dictionaries) => void;
}) {
    const dictionaries = settings.dictionaries ?? {};
    const keys = Object.keys(dictionaries);
    const [confirm, setConfirm] = useState<{ key: string; number: number } | null>(null);
    const added = useRef('');
    const root = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        if (!added.current) return;
        const row = root.current?.querySelector<HTMLElement>(`[data-row="${added.current}"]`);
        added.current = '';
        if (!row) return;
        if (!reducedMotion()) row.animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: EASE_OUT });
        row.querySelector('input')?.focus();
    });
    const set = (key: string, rows: DictEntry[]) => onChange({ ...dictionaries, [key]: rows });
    const target = confirm && dictionaries[confirm.key]?.find((row) => row.number === confirm.number);
    const uses = confirm ? usage[confirm.key]?.get(confirm.number) ?? 0 : 0;
    return (
        <div className="mp-d" ref={root}>
            <div className="mp-d-head">
                <Icon name="file" size={18} />
                <div>
                    <b>{title}</b>
                    <span className="mp-muted">подписи кодов, которые принимает АС КРСПС</span>
                </div>
            </div>
            <div className={`mp-dicts${keys.length === 1 ? ' is-one' : ''}`}>
                {keys.map((key) => {
                    const rows = dictionaries[key];
                    const meta = dictMeta(key);
                    const changed = JSON.stringify(rows) !== JSON.stringify(base?.dictionaries?.[key]);
                    const next = Math.max(0, ...rows.map((row) => row.number)) + 1;
                    return (
                        <div className="mp-dict" key={key}>
                            <div className="mp-dict-h">
                                <b>{meta.title}</b>
                                <span className="num mp-muted">{rows.length}</span>
                                {changed && <span className="pf-acc-mod">изменено</span>}
                                <button
                                    className="btn btn--sm"
                                    disabled={next > meta.max}
                                    onClick={() => {
                                        added.current = `${key}:${next}`;
                                        set(key, [...rows, { number: next, name: '' }]);
                                    }}
                                >
                                    <Icon name="plus" size={14} />
                                    Добавить
                                </button>
                            </div>
                            {rows.map((row, index) => (
                                <div className="mp-dict-r" key={`${row.number}-${index}`} data-row={`${key}:${row.number}`}>
                                    <span className="mp-code num">{row.number}</span>
                                    <input
                                        className={`inp inp--text${row.name.trim() ? '' : ' is-err'}`}
                                        value={row.name}
                                        placeholder="Название"
                                        aria-label={`Название кода ${row.number}`}
                                        onChange={(event) => set(key, rows.map((item, at) => (at === index ? { ...item, name: event.target.value } : item)))}
                                    />
                                    <button className="icon-btn mp-del" aria-label={`Удалить код ${row.number}`} onClick={() => setConfirm({ key, number: row.number })}>
                                        <Icon name="trash" size={15} />
                                    </button>
                                </div>
                            ))}
                            {!rows.length && <div className="mp-more">Кодов нет: все числа уходят пустыми</div>}
                        </div>
                    );
                })}
            </div>
            {confirm && (
                <Modal
                    title={`Удалить код ${confirm.number}?`}
                    onClose={() => setConfirm(null)}
                    footer={
                        <>
                            <button className="btn" onClick={() => setConfirm(null)}>
                                Отмена
                            </button>
                            <button
                                className="btn btn--err"
                                onClick={() => {
                                    set(confirm.key, (dictionaries[confirm.key] ?? []).filter((row) => row.number !== confirm.number));
                                    setConfirm(null);
                                }}
                            >
                                Удалить
                            </button>
                        </>
                    }
                >
                    <div className="modal-b">
                        <p>
                            «{target?.name || 'без названия'}» исчезнет из словаря «{dictMeta(confirm.key).title}».{' '}
                            {uses
                                ? `${uses} ${plural(uses, 'строка соответствий получит', 'строки соответствий получат', 'строк соответствий получат')} жёлтую полосу «нет в протоколе» и перестанет уходить в АС КРСПС, пока им не назначат другой код.`
                                : 'Соответствия этот код не используют.'}
                        </p>
                    </div>
                </Modal>
            )}
        </div>
    );
}

interface NavBlock {
    id: string;
    icon: IconName;
    title: string;
    big: ReactNode;
    unit: string;
    mods?: number;
}

const SAVE_TEXT = (save: SaveState) =>
    save.state === 'saving'
        ? 'Сохранение…'
        : save.state === 'error'
          ? `Не сохранено: ${save.error}`
          : save.state === 'saved' && save.at
            ? `Сохранено в ${new Date(save.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`
            : 'Изменения сохраняются сразу';

// «Словари и соответствия», вариант М2: блоки слева, подробности справа; правка сохраняется сама
export function MappingPage({ settings, defaults, catalog, cameras, places = [], changedIds, save, blocked, onRetry, onChange }: {
    settings: RulesSettings;
    defaults?: RulesSettings;
    catalog: NeuralModel[];
    cameras: CameraRef[];
    // Места профиля для устройств Искры
    places?: { id: string; name: string }[];
    changedIds: Set<string>;
    save: SaveState;
    // Причина, по которой правка не сохранится; пусто — сохранится
    blocked: string;
    onRetry: () => void;
    onChange: (settings: RulesSettings) => void;
}) {
    const table = settings.table!;
    const kind = kindOf(table);
    const k = KIND[kind];
    const base = defaults?.table;
    const dicts = dictionariesOf(settings);
    const [selected, setSelected] = useState('');
    const detail = useRef<HTMLDivElement>(null);
    const shown = useRef(selected);
    useLayoutEffect(() => {
        if (shown.current === selected) return;
        shown.current = selected;
        if (!reducedMotion())
            detail.current?.firstElementChild?.animate([{ opacity: 0, transform: 'translateX(14px)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: EASE_OUT });
    }, [selected]);
    const ids = [...new Set([...catalog.map((model) => model.id), ...Object.keys(table.models)])];
    const setTable = (next: RulesTable) => onChange({ ...settings, table: next });
    const dictUnit = Object.entries(settings.dictionaries ?? {})
        .map(([key, rows]) => `${rows.length} ${DICT_SHORT[key] ? plural(rows.length, ...DICT_SHORT[key]) : dictMeta(key).title.toLowerCase()}`)
        .join(', ');
    const configBlocks: NavBlock[] = ids.map((id) => {
        const model = catalog.find((item) => item.id === id);
        const rows = model ? classRows(kind, table, base, model, dicts) : [];
        return {
            id: `cfg:${id}`,
            icon: 'eye',
            title: model?.name ?? id,
            big: model ? rows.filter((row) => row.sent).length : '—',
            unit: model ? `из ${rows.length} ${plural(rows.length, 'класса', 'классов', 'классов')} в АС КРСПС` : 'конфигурации нет в профиле',
            mods: changedIds.has(id) ? Math.max(1, rows.filter((row) => row.changed).length) : 0,
        };
    });
    const sideBlocks: NavBlock[] = [
        kind === 'rsm'
            ? { id: 'cams', icon: 'cam', title: 'Номера камер', big: Object.keys((table as RsmTable).cameras).length, unit: 'камер с номерами' }
            : kind === 'iskra'
              ? {
                    id: 'cams',
                    icon: 'cam',
                    title: 'Камеры и устройства',
                    big: (table as IskraTable).cameras.filter((c) => c.camera_id).length + ((table as IskraTable).devices ?? []).filter(Boolean).length,
                    unit: `из ${(table as IskraTable).cameras.length} камер и 2 устройств закреплено`,
                }
              : { id: 'kzt', icon: 'box', title: 'Состав КЖТ', big: (table as KztTable).cargo.filter(Boolean).length, unit: 'грузов в словах 18–20' },
        {
            id: 'dict',
            icon: 'file',
            title: `Словари ${k.of}`,
            big: Object.values(settings.dictionaries ?? {}).reduce((sum, rows) => sum + rows.length, 0),
            unit: `кодов: ${dictUnit}`,
        },
    ];
    const nav = (block: NavBlock) => (
        <button key={block.id} className={`mp-nav${selected === block.id ? ' is-on' : ''}`} onClick={() => setSelected((value) => (value === block.id ? '' : block.id))}>
            <span className="mp-nav-h">
                <Icon name={block.icon} size={18} />
                <b>{block.title}</b>
                <Icon name="chev" size={14} />
            </span>
            <span className="mp-nav-v">
                <b className="num">{block.big}</b>
                <span>{block.unit}</span>
            </span>
            {!!block.mods && <span className="pf-acc-mod">изменено {block.mods}</span>}
        </button>
    );
    const model = selected.startsWith('cfg:') ? catalog.find((item) => item.id === selected.slice(4)) : undefined;
    let body: ReactNode;
    if (selected.startsWith('cfg:') && model) body = <ConfigDetail key={model.id} kind={kind} model={model} table={table} base={base} settings={settings} onTable={setTable} />;
    else if (selected.startsWith('cfg:'))
        body = (
            <div className="mp-d mp-pick">
                <Icon name="warn" size={26} />
                <b>Конфигурации нет в профиле</b>
                <span>Её соответствия сохранены в таблице и вернутся, когда конфигурация появится</span>
                <button className="btn btn--sm" onClick={() => setTable({ ...table, models: put(table.models, selected.slice(4), undefined) } as RulesTable)}>
                    Убрать соответствия
                </button>
            </div>
        );
    else if (selected === 'cams' && kind === 'rsm')
        body = <RsmCameras value={(table as RsmTable).cameras} base={(base as RsmTable | undefined)?.cameras} cameras={cameras} onChange={(value) => setTable({ ...(table as RsmTable), cameras: value })} />;
    else if (selected === 'cams')
        body = (
            <div className="mp-d mp-d--plain">
                <IskraCamerasCard value={(table as IskraTable).cameras} cameras={cameras} onChange={(value) => setTable({ ...(table as IskraTable), cameras: value })} />
                <IskraDevicesCard value={(table as IskraTable).devices ?? []} places={places} onChange={(value) => setTable({ ...(table as IskraTable), devices: value })} />
            </div>
        );
    else if (selected === 'kzt')
        body = (
            <div className="mp-d mp-d--plain">
                <KztComposition
                    value={table as KztTable}
                    modbus={settings.modbus ?? { enabled: true, period_s: 60 }}
                    catalog={catalog}
                    cameras={cameras}
                    dicts={dicts}
                    onChange={(value) => setTable(value)}
                    onModbus={(modbus) => onChange({ ...settings, modbus })}
                />
            </div>
        );
    else if (selected === 'dict')
        body = (
            <DictionaryEditor
                title={`Словари ${k.of}`}
                settings={settings}
                base={defaults}
                usage={tableUsage(table, catalog)}
                onChange={(dictionaries) => onChange({ ...settings, dictionaries })}
            />
        );
    else
        body = (
            <div className="mp-d mp-pick">
                <Icon name="eye" size={26} />
                <b>Выберите блок слева</b>
                <span>Конфигурация нейросети откроет группы и классы; номера камер и словари — свои таблицы</span>
            </div>
        );
    return (
        <div className="mp-m2">
            <aside className="mp-m2-nav">
                <span className={`mp-save is-${save.state}${blocked ? ' is-blocked' : ''}`} role="status">
                    {save.state === 'saving' ? <span className="spin" /> : <span className={`dot${save.state === 'error' || blocked ? ' err' : save.state === 'saved' ? ' ok' : ''}`} />}
                    <span>{blocked ? `Не сохраняется: ${blocked}` : SAVE_TEXT(save)}</span>
                    {save.state === 'error' && !blocked && (
                        <button className="btn btn--sm btn--ghost" onClick={onRetry}>
                            Повторить
                        </button>
                    )}
                </span>
                <span className="mp-cap">Нейросети</span>
                {configBlocks.map(nav)}
                {!configBlocks.length && <span className="mp-cap is-none">Конфигураций нейросети нет: всё уходит по +1</span>}
                <span className="mp-cap">Для АС КРСПС</span>
                {sideBlocks.map(nav)}
            </aside>
            <div ref={detail} className="mp-detail">
                {body}
            </div>
        </div>
    );
}
