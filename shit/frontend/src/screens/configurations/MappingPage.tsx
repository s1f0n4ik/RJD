import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon, type IconName } from '../../app/Icons';
import { Modal } from '../../app/Modal';
import { EASE_OUT, reducedMotion } from '../../app/motion';
import { Select } from '../../app/Select';
import { dictName, type DictEntry, type Dictionaries } from '../../features/krsps/utils/dictionaries';
import {
    dictionariesOf,
    isIskraTable,
    isKztTable,
    PPE_CELLS,
    PPE_DEFAULT,
    ppeActive,
    type IskraPpe,
    type IskraTable,
    type KztTable,
    type ModelTable,
    type RsmTable,
    type RulesSettings,
    type RulesTable,
} from './api';
import { MenuPop } from './MenuPop';
import { NumField, type CameraRef } from './RulesPanels';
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
// Сколько классов видно до «Показать все»
const FIRST_CLASSES = 10;
// Короткие подписи словарей для заголовка раздела: «8 типов, 4 опасности»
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
    // Искра: класс в правиле СИЗ — человек уходит кодом итога, жилет не уходит
    ppe?: 'person' | 'vest';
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
        if (kind === 'iskra' && ppeActive(t.ppe) && (cls.id === t.ppe.person || cls.id === t.ppe.vest)) {
            const person = cls.id === t.ppe.person;
            return { cls, group, place, own: t.classes[id], cargo: false, fromGroup: false, changed, sent: person, ppe: person ? 'person' : 'vest' };
        }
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

// Строка изменена после версии — точка у названия
const Mod = ({ on }: { on: boolean }) => (on ? <i className="mp-mod" /> : null);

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

// Шапка карточки раздела: иконка, название, пояснение справа
function CardHead({ icon, title, tags, meta, children }: { icon: IconName; title: string; tags?: ReactNode; meta?: ReactNode; children?: ReactNode }) {
    return (
        <div className="card-h">
            <Icon name={icon} size={16} />
            <h3>{title}</h3>
            {tags}
            {meta && <span className="meta">{meta}</span>}
            {children}
        </div>
    );
}

// Итоги правила СИЗ по человеку: поле кода, точка и пояснение
const PPE_RESULTS = [
    { key: 'code_in', dot: 'ok', title: 'В СИЗ', note: 'жилет хоть раз совпал с человеком' },
    { key: 'code_out', dot: 'err', title: 'Без СИЗ', note: 'был не меньше порога размера, жилета нет' },
    { key: 'code_unknown', dot: 'warn', title: 'Не удалось определить', note: 'всё время меньше порога, жилета нет' },
] as const;

// Искра: правило СИЗ конфигурации — человек, жилет, пороги и коды итога; всё по умолчанию — правила в таблице нет
function PpeCard({ model, value, base, dicts, onChange }: {
    model: NeuralModel;
    value?: IskraPpe | null;
    base?: IskraPpe | null;
    dicts: Dictionaries;
    onChange: (ppe: IskraPpe | undefined) => void;
}) {
    const ppe = value ?? PPE_DEFAULT;
    const b = base ?? PPE_DEFAULT;
    const keys = Object.keys(PPE_DEFAULT) as (keyof IskraPpe)[];
    const set = (patch: Partial<IskraPpe>) => {
        const next = { ...ppe, ...patch };
        onChange(keys.every((key) => next[key] === PPE_DEFAULT[key]) ? undefined : next);
    };
    const active = ppeActive(ppe);
    // Классы зон до мастера не доходят — в правило не годятся
    const classes = model.classes.filter((cls) => !model.zones.some((zone) => zone.class === String(cls.id)));
    const classSelect = (role: 'person' | 'vest') => {
        const own = ppe[role];
        const other = ppe[role === 'person' ? 'vest' : 'person'];
        const cls = model.classes.find((item) => item.id === own);
        return (
            <Select
                value={own === null ? '' : String(own)}
                options={[
                    { value: '', label: '— не выбран', muted: true },
                    ...classes.filter((item) => item.id !== other).map((item) => ({ value: String(item.id), label: item.name, hint: `id ${item.id}` })),
                    ...(own !== null && !cls ? [{ value: String(own), label: `id ${own}`, hint: 'нет в конфигурации', muted: true }] : []),
                ]}
                display={own === null ? <span className="muted">— не выбран</span> : <>{cls?.name ?? `id ${own}`}<small>id {own}</small></>}
                onChange={(picked) => set({ [role]: picked === '' ? null : Number(picked) })}
            />
        );
    };

    return (
        <section className={`card mp-ppe${active ? '' : ' is-idle'}`}>
            <CardHead
                icon="okc"
                title="Правило СИЗ"
                tags={<span className={`tag${active ? ' is-ok' : ''}`}>{active ? 'действует' : 'не действует'}</span>}
                meta={active ? 'код человека — по жилету и размеру' : 'выберите человека и жилет'}
            />
            <div className="mt-tab">
                <div className="mt-r is-head">
                    <span />
                    <span>Настройка</span>
                    <span>Значение</span>
                </div>
                <div className={`mt-r${ppe.person === null ? ' is-off' : ''}`}>
                    <span />
                    <span className="mp-cls">
                        <b>
                            Человек
                            <Mod on={ppe.person !== b.person} />
                        </b>
                        <small>класс, для которого определяется СИЗ</small>
                    </span>
                    {classSelect('person')}
                </div>
                <div className={`mt-r${ppe.vest === null ? ' is-off' : ''}`}>
                    <span />
                    <span className="mp-cls">
                        <b>
                            Жилет
                            <Mod on={ppe.vest !== b.vest} />
                        </b>
                        <small>сам в АС КРСПС не уходит</small>
                    </span>
                    {classSelect('vest')}
                </div>
                <div className="mt-r">
                    <span />
                    <span className="mp-cls">
                        <b>
                            Размер человека
                            <Mod on={ppe.cell !== b.cell} />
                        </b>
                        <small>площадь рамки во входе сети не меньше — жилет различим</small>
                    </span>
                    <div className="mp-size" role="radiogroup" aria-label="Порог размера человека">
                        {PPE_CELLS.map((cell) => (
                            <button
                                key={cell}
                                type="button"
                                role="radio"
                                aria-checked={ppe.cell === cell}
                                className={`${cell < ppe.cell ? 'is-low' : 'is-high'}${ppe.cell === cell ? ' is-on' : ''}`}
                                data-tip={cell < ppe.cell ? 'Меньше порога: не удалось определить' : 'Жилет различим'}
                                onClick={() => set({ cell })}
                            >
                                {cell}×{cell}
                            </button>
                        ))}
                    </div>
                </div>
                <div className="mt-r">
                    <span />
                    <span className="mp-cls">
                        <b>
                            Жилет внутри человека
                            <Mod on={ppe.overlap !== b.overlap} />
                        </b>
                        <small>доля площади рамки жилета в рамке человека</small>
                    </span>
                    <span className="mp-pct">
                        <NumField value={ppe.overlap} unit="%" onChange={(n) => set({ overlap: Math.min(100, Math.max(1, Math.round(n))) })} />
                    </span>
                </div>
            </div>
            <div className="mt-tab mp-ppe-codes">
                <div className="mt-r is-head">
                    <span />
                    <span>Итог по человеку</span>
                    <span>Код для АС КРСПС</span>
                </div>
                {PPE_RESULTS.map((result) => (
                    <div key={result.key} className="mt-r">
                        <span className={`dot ${result.dot}`} />
                        <span className="mp-cls">
                            <b>
                                {result.title}
                                <Mod on={ppe[result.key] !== b[result.key]} />
                            </b>
                            <small>{result.note}</small>
                        </span>
                        <NumberSelect
                            entries={dicts.code ?? []}
                            value={ppe[result.key] === PPE_DEFAULT[result.key] ? undefined : ppe[result.key]}
                            auto={PPE_DEFAULT[result.key]}
                            autoLabel={`По умолчанию · ${PPE_DEFAULT[result.key]}`}
                            autoMark={null}
                            empty="пусто · только журнал"
                            onChange={(code) => set({ [result.key]: code ?? PPE_DEFAULT[result.key] })}
                        />
                    </div>
                ))}
            </div>
            <div className="mp-more mp-ppe-note">
                Жилет засчитывается одному человеку — в чью рамку входит большей долей; хватает одного такта. Итог и запись в АС КРСПС — при закрытии обнаружения.
            </div>
        </section>
    );
}

// Конфигурация нейросети: группы (или зоны Искры) и классы — две карточки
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
    const [all, setAll] = useState(false);
    const query = find.trim().toLowerCase();
    const filtering = !!query || send !== 'all' || groups.size > 0 || changed;
    const shown = rows.filter(
        (row) =>
            (send === 'all' || (send === 'sent' ? row.sent : !row.sent)) &&
            (!groups.size || groups.has(row.group?.key ?? '')) &&
            (!changed || row.changed) &&
            (!query || row.cls.name.toLowerCase().includes(query) || String(row.cls.id) === query),
    );
    const visible = filtering || all ? shown : shown.slice(0, FIRST_CLASSES);
    const setModel = (value: ModelTable) => onTable({ ...table, models: { ...table.models, [model.id]: value } });
    const kzt = kind === 'kzt' ? (table as KztTable) : null;
    const sent = rows.filter((row) => row.sent).length;

    const groupTable =
        kind === 'iskra' ? (
            <section className="card">
                <CardHead icon="zone" title="Зоны" meta="поле «Зона» записи 28163" />
                <div className="mt-tab">
                    <div className="mt-r is-head">
                        <span />
                        <span>Зона нейросети</span>
                        <span>Зона для АС КРСПС</span>
                    </div>
                    {model.zones.length ? (
                        [...model.zones, { id: 0, name: 'Вне зон', color: '' }].map((zone) => {
                            const own = t.zones?.[String(zone.id)];
                            const byClass = 'class' in zone && zone.class != null ? model.classes.find((c) => String(c.id) === zone.class)?.name ?? zone.class : '';
                            return (
                                <div key={zone.id} className="mt-r">
                                    <span className="chip-col" style={{ background: zone.id ? zone.color || NEUTRAL : 'var(--line-hi)' }} />
                                    <span className="mp-cls">
                                        <b>
                                            {zone.name}
                                            <Mod on={own !== b.zones?.[String(zone.id)]} />
                                        </b>
                                        <small>{zone.id ? (byClass ? `id ${zone.id} · по классу «${byClass}»` : `id ${zone.id}`) : 'обнаружение не в зоне'}</small>
                                    </span>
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
                        <div className="mt-r">
                            <span className="mt-wide">Зон в конфигурации нет</span>
                        </div>
                    )}
                </div>
            </section>
        ) : (
            <section className="card">
                <CardHead
                    icon={kind === 'rsm' ? 'warn' : 'box'}
                    title={kind === 'rsm' ? 'Опасность групп' : 'Навесное по группам'}
                    meta={kind === 'rsm' ? 'уходит в АС КРСПС с каждым классом группы' : 'код навесного для классов группы'}
                />
                <div className="mt-tab">
                    <div className="mt-r is-head">
                        <span />
                        <span>Группа нейросети</span>
                        <span>{kind === 'rsm' ? 'Опасность для АС КРСПС' : 'Код навесного'}</span>
                    </div>
                    {model.superclasses.map((group, index) => {
                        const own = t.superclasses[String(index)];
                        const count = rows.filter((row) => row.group?.key === group.key).length;
                        return (
                            <div key={group.key} className="mt-r">
                                <span className="chip-col" style={{ background: group.color || NEUTRAL }} />
                                <span className="mp-cls">
                                    <b>
                                        {group.name || group.key}
                                        <Mod on={own !== b.superclasses[String(index)]} />
                                    </b>
                                    <small>
                                        {count} {plural(count, 'класс', 'класса', 'классов')}
                                    </small>
                                </span>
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
                    {!model.superclasses.length && (
                        <div className="mt-r">
                            <span className="mt-wide">Групп в конфигурации нет</span>
                        </div>
                    )}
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
        if (row.ppe)
            return (
                <span className="mp-cargo">
                    <span className={`tag${row.ppe === 'person' ? ' is-ok' : ''}`}>СИЗ</span>
                    {row.ppe === 'person' ? 'код по правилу СИЗ' : 'жилет — не отправляется'}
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

    const rest = shown.length - visible.length;
    return (
        <div className="mp-stack">
            {groupTable}
            {kind === 'iskra' && <PpeCard model={model} value={t.ppe} base={b.ppe} dicts={dicts} onChange={(ppe) => setModel({ ...t, ppe })} />}
            <section className="card">
                <CardHead
                    icon="layers"
                    title={kind === 'rsm' ? 'Классы и типы обнаружения' : kind === 'iskra' ? 'Классы и коды' : 'Классы и навесное'}
                    meta={`${sent} из ${rows.length} уходят`}
                >
                    <input className="inp inp--text mp-find" placeholder="Найти класс" aria-label="Найти класс" value={find} onChange={(event) => setFind(event.target.value)} />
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
                </CardHead>
                {/* Широкая карточка: группа — отдельным столбцом; узкая — под названием класса */}
                <div className="mt-tab mp-cls-tab">
                    <div className="mt-r is-head">
                        <span>id</span>
                        <span>Класс нейросети</span>
                        <span className="mp-gcol">Группа</span>
                        <span>{dictMeta(k.cls).title}</span>
                    </div>
                    {visible.map((row) => (
                        <div key={row.cls.id} className={`mt-r${row.sent ? '' : ' is-out'}`}>
                            <span className="mp-id num">{row.cls.id}</span>
                            <span className="mp-cls">
                                <b>
                                    {row.cls.name}
                                    <Mod on={row.changed} />
                                </b>
                                <small>
                                    <Chip group={row.group} />
                                </small>
                            </span>
                            <span className="mp-gcol">
                                <Chip group={row.group} />
                            </span>
                            {outcome(row)}
                        </div>
                    ))}
                    {!shown.length && (
                        <div className="mt-r">
                            <span className="mt-wide">{rows.length ? (query ? `Классов с «${find.trim()}» нет` : 'Нет классов под фильтр') : 'Классов в конфигурации нет'}</span>
                        </div>
                    )}
                </div>
                {!filtering && shown.length > FIRST_CLASSES && (
                    <div className="mp-more">
                        {all ? `показаны ${shown.length} из ${rows.length}` : `ещё ${rest} ${plural(rest, 'класс', 'класса', 'классов')}`}
                        <button className="btn btn--sm btn--ghost" onClick={() => setAll((value) => !value)}>
                            {all ? 'Свернуть' : 'Показать все'}
                        </button>
                    </div>
                )}
            </section>
        </div>
    );
}

// Номера камер РСМ-2000: каждый номер — у одной камеры
function RsmCameras({ value, base, cameras, onChange }: { value: Record<string, number>; base?: Record<string, number>; cameras: CameraRef[]; onChange: (value: Record<string, number>) => void }) {
    const ids = [...new Set([...cameras.map((camera) => camera.id), ...Object.keys(value)])];
    const used = new Set(Object.values(value));
    return (
        <section className="card">
            <CardHead icon="cam" title="Номера камер" meta="номер уходит в АС КРСПС с каждым обнаружением" />
            <div className="mt-tab">
                <div className="mt-r is-head">
                    <span>№</span>
                    <span>Камера</span>
                    <span>Номер в АС КРСПС</span>
                </div>
                {ids.map((id) => {
                    const camera = cameras.find((item) => item.id === id);
                    const no = value[id] ?? 0;
                    return (
                        <div className="mt-r" key={id}>
                            <span className={no ? 'mt-bit' : 'mt-bit mp-dim'}>{no || '—'}</span>
                            <span className="mp-cls">
                                <b>
                                    {camera?.name ?? id}
                                    <Mod on={no !== (base?.[id] ?? 0)} />
                                </b>
                                <small>
                                    {id} · {camera ? camera.device : 'нет в профиле'}
                                </small>
                            </span>
                            <Select
                                value={String(no)}
                                display={
                                    no ? (
                                        <span className="mt-v">
                                            <span className="k">{no}</span>Камера {no}
                                        </span>
                                    ) : (
                                        <span className="muted">— без номера</span>
                                    )
                                }
                                options={[
                                    { value: '0', label: '— без номера', muted: true },
                                    ...NUMBERS_1_8.filter((n) => n === no || !used.has(n)).map((n) => ({ value: String(n), label: `Камера ${n}` })),
                                ]}
                                onChange={(next) => onChange(put(value, id, next === '0' ? undefined : Number(next)))}
                            />
                        </div>
                    );
                })}
                {!ids.length && (
                    <div className="mt-r">
                        <span className="mt-wide">Камер технического зрения нет</span>
                    </div>
                )}
            </div>
        </section>
    );
}

// Словари: строки добавляются со следующим свободным кодом и удаляются с подтверждением
function DictionaryEditor({ settings, base, usage, onChange }: {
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
        <div className="mod-rows" ref={root}>
            {keys.map((key) => {
                const rows = dictionaries[key];
                const meta = dictMeta(key);
                const changed = JSON.stringify(rows) !== JSON.stringify(base?.dictionaries?.[key]);
                const next = Math.max(0, ...rows.map((row) => row.number)) + 1;
                return (
                    <section className="card mp-dict" key={key} style={{ '--w': '420px' } as CSSProperties}>
                        <CardHead
                            icon="file"
                            title={meta.title}
                            tags={
                                <>
                                    {meta.proto && <span className="tag">{meta.proto}</span>}
                                    {changed && <span className="pf-acc-mod">изменено</span>}
                                </>
                            }
                            meta={`${rows.length} ${plural(rows.length, 'код', 'кода', 'кодов')}`}
                        />
                        <div className="card-b">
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
                                        <Icon name="trash" size={14} />
                                    </button>
                                </div>
                            ))}
                            {!rows.length && <div className="mp-none">Кодов нет: все числа уходят пустыми</div>}
                        </div>
                        <div className="card-f">
                            <button
                                className="btn btn--sm"
                                disabled={next > meta.max}
                                onClick={() => {
                                    added.current = `${key}:${next}`;
                                    set(key, [...rows, { number: next, name: '' }]);
                                }}
                            >
                                <Icon name="plus" size={14} />
                                Код
                            </button>
                            <span className="mp-note">номер уходит в АС КРСПС, подпись — для людей</span>
                        </div>
                    </section>
                );
            })}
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

// Раздел страницы: пункт панели справа и заголовок слева
interface Section {
    id: string;
    group: 'models' | 'krsps';
    icon: IconName;
    title: string;
    // Счётчик в пункте панели: «8/80», «12 кодов»
    sub: string;
    // Метка рядом с заголовком раздела
    badge: ReactNode;
    mods: boolean;
}

function SaveStatus({ save, blocked }: { save: SaveState; blocked: string }) {
    if (blocked)
        return (
            <span className="pill err" role="status">
                <span className="dot" />
                Не сохраняется
            </span>
        );
    if (save.state === 'saving')
        return (
            <span className="pill" role="status">
                <span className="spin" />
                Сохранение…
            </span>
        );
    if (save.state === 'error')
        return (
            <span className="pill err" role="status">
                <span className="dot" />
                Не сохранено
            </span>
        );
    if (save.state === 'saved' && save.at)
        return (
            <span className="pill ok" role="status">
                <span className="dot" />
                Сохранено в {new Date(save.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
            </span>
        );
    return (
        <span className="pill" role="status">
            <span className="dot" />
            Изменения сохраняются сразу
        </span>
    );
}

// «Словари и соответствия», вариант А: разделы в панели справа, как у АС КРСПС; правка сохраняется сама
export function MappingPage({ settings, defaults, catalog, cameras, places = [], changedIds, profile, version, save, blocked, onRetry, onChange }: {
    settings: RulesSettings;
    defaults?: RulesSettings;
    catalog: NeuralModel[];
    cameras: CameraRef[];
    // Места профиля для устройств Искры
    places?: { id: string; name: string }[];
    changedIds: Set<string>;
    profile: { id: string; name: string };
    // Номер выбранной версии для метки «изменено с vN»
    version?: number;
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
    const ids = [...new Set([...catalog.map((model) => model.id), ...Object.keys(table.models)])];
    const setTable = (next: RulesTable) => onChange({ ...settings, table: next });

    const sections: Section[] = ids.map((id) => {
        const model = catalog.find((item) => item.id === id);
        const rows = model ? classRows(kind, table, base, model, dicts) : [];
        const sent = rows.filter((row) => row.sent).length;
        return {
            id: `cfg:${id}`,
            group: 'models',
            icon: 'eye',
            title: model?.name ?? id,
            sub: model ? `${sent}/${rows.length}` : '—',
            badge: model ? (
                <span className="pill ok">
                    <span className="dot" />в АС КРСПС {sent} из {rows.length}
                </span>
            ) : (
                <span className="pill warn">
                    <span className="dot" />
                    нет в профиле
                </span>
            ),
            mods: changedIds.has(id),
        };
    });
    if (kind === 'rsm') {
        const numbered = Object.keys((table as RsmTable).cameras).length;
        sections.push({
            id: 'cams',
            group: 'krsps',
            icon: 'cam',
            title: 'Номера камер',
            sub: `${numbered}/${cameras.length}`,
            badge: <span className="tag">{`${numbered} из ${cameras.length} ${plural(cameras.length, 'камеры', 'камер', 'камер')} с номерами`}</span>,
            mods: false,
        });
    } else if (kind === 'iskra') {
        const iskra = table as IskraTable;
        const cams = iskra.cameras.filter((c) => c.camera_id).length;
        const devs = (iskra.devices ?? []).filter(Boolean).length;
        sections.push({
            id: 'cams',
            group: 'krsps',
            icon: 'cam',
            title: 'Камеры и устройства',
            sub: `${cams + devs}/${iskra.cameras.length + 2}`,
            badge: <span className="tag">{`${cams} из ${iskra.cameras.length} камер, ${devs} из 2 устройств закреплено`}</span>,
            mods: false,
        });
    } else {
        const cargo = (table as KztTable).cargo.filter(Boolean).length;
        sections.push({
            id: 'kzt',
            group: 'krsps',
            icon: 'box',
            title: 'Состав КЖТ',
            sub: `${cargo}/3`,
            badge: <span className="tag">{`${cargo} ${plural(cargo, 'груз', 'груза', 'грузов')} в словах 18–20`}</span>,
            mods: false,
        });
    }
    const dictionaries = Object.entries(settings.dictionaries ?? {});
    const codes = dictionaries.reduce((sum, [, rows]) => sum + rows.length, 0);
    sections.push({
        id: 'dict',
        group: 'krsps',
        icon: 'file',
        title: `Словари ${k.of}`,
        sub: `${codes} ${plural(codes, 'код', 'кода', 'кодов')}`,
        badge: (
            <span className="tag">
                {dictionaries.map(([key, rows]) => `${rows.length} ${DICT_SHORT[key] ? plural(rows.length, ...DICT_SHORT[key]) : dictMeta(key).title.toLowerCase()}`).join(', ')}
            </span>
        ),
        mods: false,
    });

    // Пустого «выберите раздел» нет: сразу открыт первый
    const current = sections.find((section) => section.id === selected) ?? sections[0];
    const detail = useRef<HTMLDivElement>(null);
    const shown = useRef(current.id);
    useLayoutEffect(() => {
        if (shown.current === current.id) return;
        shown.current = current.id;
        detail.current?.scrollTo({ top: 0 });
        if (!reducedMotion())
            detail.current?.firstElementChild?.animate([{ opacity: 0, transform: 'translateX(-14px)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: EASE_OUT });
    }, [current.id]);

    const model = current.id.startsWith('cfg:') ? catalog.find((item) => item.id === current.id.slice(4)) : undefined;
    let body: ReactNode;
    if (model) body = <ConfigDetail key={model.id} kind={kind} model={model} table={table} base={base} settings={settings} onTable={setTable} />;
    else if (current.id.startsWith('cfg:'))
        body = (
            <div className="empty mp-missing">
                <Icon name="warn" size={34} />
                <b>Конфигурации нет в профиле</b>
                <p>Её соответствия сохранены в таблице и вернутся, когда конфигурация появится</p>
                <button className="btn btn--sm" onClick={() => setTable({ ...table, models: put(table.models, current.id.slice(4), undefined) } as RulesTable)}>
                    Убрать соответствия
                </button>
            </div>
        );
    else if (current.id === 'cams' && kind === 'rsm')
        body = <RsmCameras value={(table as RsmTable).cameras} base={(base as RsmTable | undefined)?.cameras} cameras={cameras} onChange={(value) => setTable({ ...(table as RsmTable), cameras: value })} />;
    else if (current.id === 'cams')
        body = (
            <div className="mp-stack">
                <IskraCamerasCard value={(table as IskraTable).cameras} cameras={cameras} onChange={(value) => setTable({ ...(table as IskraTable), cameras: value })} />
                <IskraDevicesCard value={(table as IskraTable).devices ?? []} places={places} onChange={(value) => setTable({ ...(table as IskraTable), devices: value })} />
            </div>
        );
    else if (current.id === 'kzt')
        body = (
            <div className="mp-stack">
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
    else body = <DictionaryEditor settings={settings} base={defaults} usage={tableUsage(table, catalog)} onChange={(dictionaries) => onChange({ ...settings, dictionaries })} />;

    const item = (section: Section) => (
        <button key={section.id} type="button" className={`mod-item${section.id === current.id ? ' is-on' : ''}`} onClick={() => setSelected(section.id)}>
            <Icon name={section.icon} />
            <span className="nm">{section.title}</span>
            <span className="sub">{section.sub}</span>
            {section.mods && <span className="dot save" title={version ? `изменено с v${version}` : 'изменено'} />}
        </button>
    );
    const models = sections.filter((section) => section.group === 'models');
    return (
        <div className="mp-a">
            <div className="mp-a-body" ref={detail}>
                <div className="mp-a-in">
                    <div className="mod-title">
                        <h2>{current.title}</h2>
                        {current.badge}
                        {current.mods && <span className="pf-acc-mod">{version ? `изменено с v${version}` : 'изменено'}</span>}
                        <span className="mp-a-save">
                            <SaveStatus save={save} blocked={blocked} />
                        </span>
                    </div>
                    {blocked ? (
                        <div className="banner is-err mp-banner">
                            <Icon name="warn" size={15} />
                            Правка не сохранится: {blocked}
                        </div>
                    ) : (
                        save.state === 'error' && (
                            <div className="banner is-err mp-banner">
                                <Icon name="warn" size={15} />
                                Правка не сохранена: {save.error}
                                <button className="btn btn--sm" onClick={onRetry}>
                                    Повторить
                                </button>
                            </div>
                        )
                    )}
                    {body}
                </div>
            </div>
            <aside className="mod-side mp-side">
                <div className="blk-h">
                    <h3>Профиль</h3>
                </div>
                <div className="mp-now">
                    <span className="dot acc" />
                    <b>{profile.name}</b>
                    <span className="id">{profile.id}</span>
                </div>
                <div className="blk-h">
                    <h3>Нейросети профиля</h3>
                </div>
                <div className="blk-b">
                    {models.map(item)}
                    {!models.length && <span className="mp-side-none">Конфигураций нейросети нет: всё уходит по +1</span>}
                </div>
                <div className="blk-h">
                    <h3>Для АС КРСПС</h3>
                </div>
                <div className="blk-b">{sections.filter((section) => section.group === 'krsps').map(item)}</div>
            </aside>
        </div>
    );
}
