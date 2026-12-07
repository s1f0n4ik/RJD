import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from '../../app/Icons';
import { Select, type SelectOption } from '../../app/Select';
import { dictName, type DictEntry, type Dictionaries } from '../../features/krsps/utils/dictionaries';
import {
    configurationsApi,
    isIskraTable,
    isKztTable,
    ppeActive,
    type CfLink,
    type IskraCamera,
    type KztTable,
    type RuleModbus,
    type RulesTable,
} from './api';
import { NumField, type CameraRef } from './RulesPanels';

// Конфигурация нейросети профиля: классы по id, суперклассы по месту в списке, зоны по приоритету
export interface NeuralModel {
    id: string;
    name: string;
    file?: string;
    sources?: { name: string; cameras: string[]; slot: string }[];
    classes: { id: number; name: string; superclass: string }[];
    superclasses: { key: string; name: string; color: string }[];
    /** class — ключ класса зоны из класса: его обнаружения мастеру не приходят */
    zones: { id: number; name: string; color: string; class?: string }[];
}

export const NEUTRAL = '#878c97';

// Подписи словарей; число ограничено полем протокола
const DICT_META: Record<string, { title: string; proto: string; max: number }> = {
    type: { title: 'Тип обнаружения', proto: 'CAN', max: 255 },
    danger: { title: 'Класс опасности', proto: 'CAN', max: 255 },
    code: { title: 'Код', proto: 'запись 28163', max: 65535 },
    zone: { title: 'Зона', proto: 'запись 28163', max: 65535 },
    attachment: { title: 'Код навесного', proto: 'пакет 1', max: 65535 },
};
export const dictMeta = (key: string) => DICT_META[key] ?? { title: key, proto: '', max: 65535 };

// Какие числа берут правила конфигурации шлюза
export interface Kind {
    cls: string;
    // null — суперклассы правила не берут
    sup: string | null;
    of: string;
    empty: string;
    zones: boolean;
}
export const RSM: Kind = { cls: 'type', sup: 'danger', of: 'РСМ-2000', empty: 'пусто · не отправлять', zones: false };
export const ISKRA: Kind = { cls: 'code', sup: null, of: 'Стража', empty: 'пусто · только журнал', zones: true };
// КЖТ: суперкласс — одно навесное, класс без суперкласса — навесное сам; классы суперкласса грузов — в слоты
export const KZT: Kind = { cls: 'attachment', sup: 'attachment', of: 'КЖТ', empty: 'пусто · не уходит', zones: false };

// Ключ записи: undefined — убрать
export function put<T>(rec: Record<string, T>, key: string, v: T | undefined): Record<string, T> {
    const next = { ...rec };
    if (v === undefined) delete next[key];
    else next[key] = v;
    return next;
}

function Card({ title, meta: eyebrow, className, children }: { title: string; meta?: string; className?: string; children: ReactNode }) {
    return (
        <section className={`card tb-card${className ? ` ${className}` : ''}`}>
            <div className="card-h"><h3>{title}</h3>{eyebrow && <span className="eyebrow">{eyebrow}</span>}</div>
            <div className="card-b">{children}</div>
        </section>
    );
}

// Число строки: без строки — по умолчанию, иначе из словаря или пусто (0)
export function NumberSelect({ entries, value, auto, autoLabel, autoMark, autoEmpty, empty, onChange }: {
    entries: DictEntry[];
    value: number | undefined;
    auto: number;
    autoLabel: string;
    autoMark: ReactNode;
    autoEmpty?: string;
    empty: string;
    onChange: (v: number | undefined) => void;
}) {
    const name = (n: number) => entries.find(e => e.number === n)?.name;
    const hint = (n: number) => (n ? `${n} · ${name(n) ?? 'нет в протоколе'}` : 'пусто');
    const unique = entries.filter((e, i) => entries.findIndex(x => x.number === e.number) === i);
    const options: SelectOption[] = [
        { value: '', label: autoLabel, hint: hint(auto) },
        ...unique.map(e => ({ value: String(e.number), label: `${e.number} · ${e.name}` })),
        ...(value && !name(value) ? [{ value: String(value), label: `${value} · нет в протоколе`, muted: true }] : []),
        { value: '0', label: 'Пусто', hint: '0' },
    ];
    const isAuto = value === undefined;
    const n = isAuto ? auto : value;
    // Числа нет в словаре протокола — жёлтая полоса слева у поля
    const unknown = n !== 0 && !name(n);
    const display = (
        <span className={`mt-v${isAuto ? ' is-auto' : ''}`}>
            {isAuto && autoMark}
            {n === 0 ? (
                <span className="mt-empty">{isAuto && autoEmpty ? autoEmpty : empty}</span>
            ) : (
                <><span className="k">{n}</span>{name(n)}</>
            )}
        </span>
    );
    return (
        <Select
            className={unknown ? 'is-unknown' : undefined}
            value={isAuto ? '' : String(value)}
            options={options}
            display={display}
            onChange={v => onChange(v === '' ? undefined : Number(v))}
        />
    );
}

export const autoNo = (rec: Record<string, number>, i: number) => rec[String(i)] ?? i + 1;
export const zoneNo = (rec: Record<string, number>, id: number) => rec[String(id)] ?? id;
// Строки зон: каталог и «вне зон» (id 0); без каталога строк нет
const zoneIds = (model: NeuralModel) => (model.zones.length ? [...model.zones.map(z => z.id), 0] : []);

// ── Камеры ──

// Камеры Искры: четыре места с постоянным битом маски записи 28163, назначается только камера технического зрения
export function IskraCamerasCard({ value, cameras, onChange }: { value: IskraCamera[]; cameras: CameraRef[]; onChange: (v: IskraCamera[]) => void }) {
    const set = (i: number, camera_id: string) => onChange(value.map((c, j) => (j === i ? { ...c, camera_id } : c)));

    return (
        <Card title="Камеры Стража" meta={`${value.filter(c => c.camera_id).length} из ${value.length}`} className="mt-cams">
            <div className="mt-tab">
                <div className="mt-r is-head"><span>Бит</span><span>Место</span><span>Камера технического зрения</span></div>
                {value.map((c, i) => {
                    const taken = new Set(value.filter((_, j) => j !== i).map(x => x.camera_id).filter(Boolean));
                    const cam = cameras.find(x => x.id === c.camera_id);
                    const options: SelectOption[] = [
                        { value: '', label: '— не закреплена', muted: true },
                        ...cameras.filter(x => !taken.has(x.id)).map(x => ({ value: x.id, label: x.name, hint: x.device ? `${x.id} · ${x.device}` : x.id })),
                        ...(c.camera_id && !cam ? [{ value: c.camera_id, label: c.camera_id, hint: 'нет среди камер', muted: true }] : []),
                    ];
                    return (
                        <div key={c.bit} className={`mt-r${c.camera_id ? '' : ' is-off'}`}>
                            <span className="mt-bit">{c.bit}</span>
                            <span>{c.name}</span>
                            <Select
                                value={c.camera_id}
                                options={options}
                                display={c.camera_id
                                    ? <>{cam?.name ?? c.camera_id}<small>{cam?.device ? `${c.camera_id} · ${cam.device}` : c.camera_id}</small></>
                                    : <span className="muted">— не закреплена</span>}
                                onChange={camera_id => set(i, camera_id)}
                            />
                        </div>
                    );
                })}
            </div>
            <div className="tb-foot">
                <span className="note">бит — камера в маске записи 28163 и регистр состояния камеры; без камеры регистр — 7 «не закреплена»</span>
            </div>
        </Card>
    );
}

// Устройства Искры: номер устройства в регистрах состояния → место профиля
export function IskraDevicesCard({ value, places, onChange }: { value: string[]; places: { id: string; name: string }[]; onChange: (v: string[]) => void }) {
    const rows = [0, 1].map(i => value[i] ?? '');
    const set = (i: number, place: string) => onChange(rows.map((p, j) => (j === i ? place : p)));

    return (
        <Card title="Устройства Стража" meta={`${rows.filter(Boolean).length} из ${rows.length}`}>
            <div className="mt-tab">
                <div className="mt-r is-head"><span>№</span><span>Регистры</span><span>Место профиля</span></div>
                {rows.map((place, i) => {
                    const known = places.find(p => p.id === place);
                    const options: SelectOption[] = [
                        { value: '', label: '— не закреплено', muted: true },
                        ...places.filter(p => p.id === place || !rows.includes(p.id)).map(p => ({ value: p.id, label: p.name, hint: p.id })),
                        ...(place && !known ? [{ value: place, label: place, hint: 'нет в профиле', muted: true }] : []),
                    ];
                    const first = (0x1008 + i * 3).toString(16).toUpperCase();
                    return (
                        <div key={i} className={`mt-r${place ? '' : ' is-off'}`}>
                            <span className="mt-bit">{i + 1}</span>
                            <span className="muted">0x{first} — состояние, температура, диск</span>
                            <Select
                                value={place}
                                options={options}
                                display={place ? <>{known?.name ?? place}<small>{place}</small></> : <span className="muted">— не закреплено</span>}
                                onChange={p => set(i, p)}
                            />
                        </div>
                    );
                })}
            </div>
            <div className="tb-foot">
                <span className="note">без места регистр состояния устройства — 6 «не закреплено в профиле»</span>
            </div>
        </Card>
    );
}

// ── КЖТ ──

// Коды навесного строк таблицы: классы без суперкласса и суперклассы кроме грузов, с повторами
function kztCodes(table: KztTable, catalog: NeuralModel[]): number[] {
    const codes: number[] = [];
    [...new Set([...catalog.map(model => model.id), ...Object.keys(table.models)])].forEach(id => {
        const t = table.models[id] ?? { classes: {}, superclasses: {} };
        const model = catalog.find(m => m.id === id);
        model?.classes.filter(c => !c.superclass).forEach(c => codes.push(autoNo(t.classes, c.id)));
        model?.superclasses.forEach((s, i) => {
            if (s.key !== table.cargo_superclass) codes.push(autoNo(t.superclasses, i));
        });
    });
    return codes;
}

// Значения каталога профиля без повторов по ключу
function uniqueBy<T>(items: T[], key: (item: T) => string | number): T[] {
    const seen = new Set<string | number>();
    return items.filter(item => !seen.has(key(item)) && !!seen.add(key(item)));
}

function KztCard({ value, modbus, catalog, cameras, onChange, onModbus }: {
    value: KztTable;
    modbus: RuleModbus;
    catalog: NeuralModel[];
    cameras: CameraRef[];
    onChange: (v: KztTable) => void;
    onModbus: (v: RuleModbus) => void;
}) {
    const zones = uniqueBy(catalog.flatMap(m => m.zones), z => z.id);
    const superclasses = uniqueBy(catalog.flatMap(m => m.superclasses), s => s.key);
    const cam = cameras.find(c => c.id === value.camera_id);
    const zone = zones.find(z => z.id === value.zone_id);
    const sc = superclasses.find(s => s.key === value.cargo_superclass);
    return (
        <section className={`card cr-card kz-card${modbus.enabled ? '' : ' is-off'}`}>
            <div className="card-h">
                <h3>Состав КЖТ</h3>
                <span className="id">пакет 1</span>
                <button type="button" className={`sw${modbus.enabled ? ' is-on' : ''}`} onClick={() => onModbus({ ...modbus, enabled: !modbus.enabled })}>
                    <i />Modbus
                </button>
            </div>
            <div className="card-b">
                <div className="cr-row">
                    <label>Камера</label>
                    <Select
                        value={value.camera_id}
                        options={[
                            { value: '', label: 'Все камеры', hint: 'камера не выбрана' },
                            ...cameras.map(c => ({ value: c.id, label: c.name, hint: c.device ? `${c.id} · ${c.device}` : c.id })),
                            ...(value.camera_id && !cam ? [{ value: value.camera_id, label: value.camera_id, hint: 'нет среди камер', muted: true }] : []),
                        ]}
                        display={value.camera_id ? <>{cam?.name ?? value.camera_id}<small>{cam?.device || value.camera_id}</small></> : 'Все камеры'}
                        onChange={camera_id => onChange({ ...value, camera_id })}
                    />
                </div>
                <div className="cr-row">
                    <label>Рабочая зона</label>
                    <Select
                        value={value.zone_id === null ? '' : String(value.zone_id)}
                        options={[
                            { value: '', label: 'Весь кадр', hint: 'зона не выбрана' },
                            ...zones.map(z => ({ value: String(z.id), label: z.name, hint: `id ${z.id}` })),
                            ...(value.zone_id !== null && !zone ? [{ value: String(value.zone_id), label: `Зона ${value.zone_id}`, hint: 'нет в каталоге', muted: true }] : []),
                        ]}
                        display={value.zone_id === null ? 'Весь кадр' : <>{zone?.name ?? `Зона ${value.zone_id}`}<small>id {value.zone_id}</small></>}
                        onChange={v => onChange({ ...value, zone_id: v === '' ? null : Number(v) })}
                    />
                </div>
                <div className="cr-row">
                    <label>Суперкласс грузов</label>
                    <Select
                        value={value.cargo_superclass}
                        options={[
                            { value: '', label: 'Не выбран', hint: 'всё — навесное' },
                            ...superclasses.map(s => ({ value: s.key, label: s.name || s.key, hint: s.key, color: s.color || undefined })),
                            ...(value.cargo_superclass && !sc ? [{ value: value.cargo_superclass, label: value.cargo_superclass, hint: 'нет в конфигурациях', muted: true }] : []),
                        ]}
                        display={value.cargo_superclass ? <>{sc?.name || value.cargo_superclass}<small>{value.cargo_superclass}</small></> : 'Не выбран'}
                        onChange={cargo_superclass => onChange({ ...value, cargo_superclass })}
                    />
                </div>
                {!value.cargo_superclass && <div className="kz-warn">Без суперкласса грузов все классы считаются навесным, слова 18–20 — нули</div>}
                <div className="cr-row"><label>Повтор пакета</label><NumField value={modbus.period_s ?? 60} unit="с" onChange={period_s => onModbus({ ...modbus, period_s })} /></div>
                <div className="cr-row" data-tip="Шлюз: нейросеть и камера КЖТ в порядке"><label>Флаг работы в 0</label><div className="tf-ro">после 300 с сбоя</div></div>
            </div>
        </section>
    );
}

const LINK_POLL_MS = 3000;

// Последний состав, отправленный мастером: лента /api/configurations/link
function KztPacketCard({ value, dicts }: { value: KztTable; dicts: Dictionaries }) {
    const [link, setLink] = useState<CfLink | null | undefined>(undefined);
    useEffect(() => {
        let alive = true;
        const load = () => configurationsApi.link().then(l => alive && setLink(l)).catch(() => alive && setLink(null));
        load();
        const timer = window.setInterval(load, LINK_POLL_MS);
        return () => {
            alive = false;
            window.clearInterval(timer);
        };
    }, []);
    const entry = link?.feed.find(e => e.module === 'modbus' && e.event === 'state');

    let body: ReactNode;
    if (link === undefined) body = <div className="kz-none">Загрузка…</div>;
    else if (link === null) body = <div className="kz-none">Мастер обнаружений недоступен</div>;
    else if (link.rules !== 'kzt') body = <div className="kz-none">Мастер работает не по правилам КЖТ</div>;
    else if (!entry) body = <div className="kz-none">Мастер ещё не отправлял состав</div>;
    else {
        const att = entry.attachments ?? [];
        const cargo = entry.cargo ?? [];
        body = (
            <>
                <div className="kz-words">
                    {[0, 1, 2].map(i => (
                        <div key={`a${i}`} className="kz-w is-att">
                            <span className="r">{15 + i}</span>
                            <span className="v">{att[i] ?? 0}</span>
                            <span className="l">{att[i] ? <b>{dictName(dicts, 'attachment', att[i]) ?? 'нет в словаре'}</b> : 'навесное'}</span>
                        </div>
                    ))}
                    {[0, 1, 2].map(i => (
                        <div key={`c${i}`} className={`kz-w is-cargo${cargo[i] ? ' has' : ''}`}>
                            <span className="r">{18 + i}</span>
                            <span className="v">{cargo[i] ?? 0}</span>
                            <span className="l">{value.cargo[i] || '—'}</span>
                        </div>
                    ))}
                </div>
                <div className="kz-meta">
                    <span>Отправлен <b>{new Date(entry.t).toLocaleTimeString('ru-RU', { hour12: false })}</b></span>
                    <span>Новый пакет — при смене состава</span>
                    <span>Флаг работы ставит шлюз — страница «АС КРСПС»</span>
                </div>
            </>
        );
    }
    return (
        <section className="card cr-card kz-pkt">
            <div className="card-h"><h3>Пакет сейчас</h3><span className="id">слова 15–20</span></div>
            <div className="card-b">{body}</div>
        </section>
    );
}

function KztSlotsCard({ value, cargo, onChange }: { value: KztTable; cargo: string[]; onChange: (v: KztTable) => void }) {
    const slots = [0, 1, 2].map(i => value.cargo[i] ?? '');
    return (
        <Card title="Слоты грузов" meta="слова 18–20">
            <div className="kz-slots">
                {slots.map((name, i) => (
                    <div key={i} className="kz-slot">
                        <div className="kz-slot-h"><b>{18 + i}</b>слово пакета</div>
                        <Select
                            value={name}
                            options={[
                                { value: '', label: '— пусто', hint: 'слово всегда 0' },
                                ...cargo.map(c => ({ value: c, label: c })),
                                ...(name && !cargo.includes(name) ? [{ value: name, label: name, hint: 'не груз', muted: true }] : []),
                            ]}
                            display={!name ? <span className="mt-empty">— пусто</span> : cargo.includes(name) ? name : <span className="tag is-warn">{name} · не груз</span>}
                            onChange={v => onChange({ ...value, cargo: slots.map((s, j) => (j === i ? v : s)) })}
                        />
                    </div>
                ))}
            </div>
        </Card>
    );
}

// Допустимые грузы матрицей: строки — коды навесного, столбцы — грузы; строки нет — любые
function KztAllowedCard({ value, cargo, codes, dicts, onChange }: {
    value: KztTable;
    cargo: string[];
    codes: number[];
    dicts: Dictionaries;
    onChange: (v: KztTable) => void;
}) {
    const setRule = (code: number, rule: string[] | undefined) => onChange({ ...value, allowed: put(value.allowed, String(code), rule) });
    // Строка без ограничения: клик разрешает только этот груз
    const toggle = (code: number, name: string) => {
        const rule = value.allowed[String(code)];
        setRule(code, !rule ? [name] : rule.includes(name) ? rule.filter(x => x !== name) : [...rule, name]);
    };
    return (
        <Card title="Допустимые грузы" meta="по коду навесного">
            {cargo.length === 0 ? (
                <div className="mt-none"><b>Грузов нет</b>Выберите суперкласс грузов в карточке «Состав КЖТ».</div>
            ) : (
                <div className="kz-mx">
                    <table>
                        <thead>
                            <tr><th className="att">Навесное</th><th>Ограничение</th>{cargo.map(c => <th key={c}>{c}</th>)}</tr>
                        </thead>
                        <tbody>
                            {codes.map(code => {
                                const rule = value.allowed[String(code)];
                                return (
                                    <tr key={code} className={rule ? '' : 'is-free'}>
                                        <td className="att"><span className="k">{code}</span>{dictName(dicts, 'attachment', code) ?? <span className="tag is-warn">нет в словаре</span>}</td>
                                        <td className="mode">
                                            <button
                                                type="button"
                                                className={`kz-mode${rule ? ' is-set' : ''}`}
                                                data-tip={rule ? 'Снять ограничение' : 'Ограничить: ни один груз не допустим'}
                                                onClick={() => setRule(code, rule ? undefined : [])}
                                            >
                                                {rule ? `${rule.filter(r => cargo.includes(r)).length} из ${cargo.length}` : 'Любые грузы'}
                                            </button>
                                        </td>
                                        {cargo.map(c => (
                                            <td key={c}>
                                                <button type="button" className={`kz-cb${rule?.includes(c) ? ' is-on' : ''}`} aria-label={c} onClick={() => toggle(code, c)}>
                                                    <Icon name="check" size={13} />
                                                </button>
                                            </td>
                                        ))}
                                    </tr>
                                );
                            })}
                            {codes.length === 0 && <tr><td className="att" colSpan={cargo.length + 2}>Кодов навесного в таблице нет</td></tr>}
                        </tbody>
                    </table>
                </div>
            )}
            <div className="tb-foot"><span className="note">«Любые грузы» — строки в таблице нет. Ограничение действует, пока навесное в составе пакета.</span></div>
        </Card>
    );
}

// Состав КЖТ: камера, зона, грузы, повтор пакета, последний пакет, слоты и допустимые грузы
export function KztComposition({ value, modbus, catalog, cameras, dicts, onChange, onModbus }: {
    value: KztTable;
    modbus: RuleModbus;
    catalog: NeuralModel[];
    cameras: CameraRef[];
    dicts: Dictionaries;
    onChange: (v: KztTable) => void;
    onModbus: (v: RuleModbus) => void;
}) {
    const cargo = value.cargo_superclass
        ? [...new Set(catalog.flatMap(m => m.classes.filter(c => c.superclass === value.cargo_superclass).map(c => c.name)))]
        : [];
    const codes = [...new Set([...kztCodes(value, catalog), ...Object.keys(value.allowed).map(Number)])]
        .filter(n => n && (dictName(dicts, 'attachment', n) || value.allowed[String(n)]))
        .sort((a, b) => a - b);
    return (
        <>
            <div className="kz-top">
                <KztCard value={value} modbus={modbus} catalog={catalog} cameras={cameras} onChange={onChange} onModbus={onModbus} />
                <KztPacketCard value={value} dicts={dicts} />
            </div>
            <KztSlotsCard value={value} cargo={cargo} onChange={onChange} />
            <KztAllowedCard value={value} cargo={cargo} codes={codes} dicts={dicts} onChange={onChange} />
        </>
    );
}

// ── Словари ──

// Числа словаря в явных и автоматических соответствиях конфигураций профиля
export function tableUsage(table: RulesTable, catalog: NeuralModel[]): Record<string, Map<number, number>> {
    const usage: Record<string, Map<number, number>> = {};
    const add = (key: string, n: number) => {
        if (!n) return;
        const m = (usage[key] ??= new Map());
        m.set(n, (m.get(n) ?? 0) + 1);
    };
    if (isKztTable(table)) {
        kztCodes(table, catalog).forEach(n => add('attachment', n));
        return usage;
    }
    const kind = isIskraTable(table) ? ISKRA : RSM;
    [...new Set([...catalog.map(model => model.id), ...Object.keys(table.models)])].forEach(id => {
        const t = table.models[id] ?? { classes: {}, superclasses: {}, zones: {} };
        const model = catalog.find(m => m.id === id);
        // Правило СИЗ Искры: человек уходит кодом итога, жилет не уходит
        const ppe = kind === ISKRA && ppeActive(t.ppe) ? t.ppe : null;
        if (ppe) [ppe.code_in, ppe.code_out, ppe.code_unknown].forEach(n => add(kind.cls, n));
        model?.classes.forEach(c => (c.id === ppe?.person || c.id === ppe?.vest ? null : add(kind.cls, autoNo(t.classes, c.id))));
        if (kind.sup) model?.superclasses.forEach((_, i) => add(kind.sup!, autoNo(t.superclasses, i)));
        if (kind.zones && model) zoneIds(model).forEach(z => add('zone', zoneNo(t.zones ?? {}, z)));
    });
    if (!isIskraTable(table)) Object.values(table.danger_override).forEach(o => Object.values(o).forEach(n => add('danger', n)));
    return usage;
}

// Ошибка, из-за которой настройки нельзя сохранить; пусто — можно
export function settingsError(dicts?: Dictionaries): string {
    const dup = Object.values(dicts ?? {}).some(rows => rows.some((r, i) => rows.slice(0, i).some(x => x.number === r.number)));
    if (dup) return 'число в словаре повторяется';
    for (const [key, rows] of Object.entries(dicts ?? {})) {
        if (rows.some(row => !Number.isInteger(row.number) || row.number < 1 || row.number > dictMeta(key).max)) return `число должно быть от 1 до ${dictMeta(key).max}`;
        if (rows.some(row => !row.name.trim())) return 'укажите название значения словаря';
    }
    return '';
}

