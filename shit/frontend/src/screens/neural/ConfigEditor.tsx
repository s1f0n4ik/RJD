import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../app/Icons';
import { Switch, Seg } from '../../app/Modal';
import { EASE_OUT, reducedMotion } from '../../app/motion';
import { Select } from '../../app/Select';
import type { ClassDef, ModelFile, ModelPackage, NeuralConfig, SuperclassDef, TrackerConfig, TrackerType, ZoneDef } from '../../features/neural/api/types';
import { ClassModal } from './ClassModal';
import { ColorSwatch } from './ColorPicker';
import { isSegModel, modelMb, modelOf, modelOfPackage, modelQuant, modelTask } from './model-desc';

// Поле трекера: ключ конфигурации, подпись, знаков после запятой, пределы
interface TrackerField { key: string; label: string; digits: number; min?: number; max?: number }

const F = (key: string, label: string, digits: number, min?: number, max?: number): TrackerField => ({ key, label, digits, min, max });

// Раздел под раскрытием; toggle — логическое поле переключателем перед числовыми
interface TrackerSection { label: string; fields: TrackerField[]; toggle?: { key: string; caption: string; label: string; tip: string } }

// Поля по типу трекера: на виду и под раскрытием; значения по умолчанию приходят с сервера
const TRACKER_FIELDS: Record<string, { matchBy?: boolean; main: TrackerField[]; more?: TrackerSection[] }> = {
    iou: {
        main: [F('iou_threshold', 'Порог IoU', 2, 0, 1), F('move_threshold', 'Порог сдвига', 2, 0, 1), F('min_hits', 'Мин. совпадений', 0, 1), F('max_lost', 'Макс. пропусков', 0, 0)],
    },
    kalman_iou: {
        matchBy: true,
        main: [F('iou_threshold', 'Порог IoU', 2, 0, 1), F('min_size_similarity', 'Похожесть размеров', 2, 0, 1), F('min_hits', 'Мин. совпадений', 0, 1), F('max_lost_s', 'Срок потери, с', 1, 0.1), F('class_window_s', 'Окно класса, с', 1, 0), F('class_switch_ratio', 'Порог смены класса', 2, 1), F('move_threshold', 'Порог сдвига', 2, 0, 1)],
        more: [
            {
                label: 'Слабые детекции и фильтр',
                fields: [F('low_confidence', 'Уверенность слабых', 2, 0, 1), F('low_iou_threshold', 'Порог IoU слабых', 2, 0, 1), F('std_position', 'Шум положения', 3, 0), F('std_velocity', 'Шум скорости', 5, 0)],
            },
            {
                label: 'Быстрые объекты',
                toggle: {
                    key: 'scene_motion',
                    caption: 'Старт треков',
                    label: 'по движению сцены',
                    tip: 'Новый трек без своей скорости ищется с раздутыми рамками: сначала как сдвинувшийся вместе со всеми обнаружениями кадра, затем как движущийся сам. Спорную пару не сопоставляет. Для съёмки с движущейся машины, когда рамки соседних кадров не пересекаются',
                },
                fields: [F('start_inflate', 'Раздувание рамки', 1, 1), F('scene_min_pairs', 'Мин. согласных пар', 0, 1), F('scene_margin', 'Запас модели сцены', 1, 1), F('scene_radius', 'Радиус поиска', 2, 0, 1)],
            },
        ],
    },
};

const MATCH_BY: [string, string][] = [['class', 'по классу'], ['superclass', 'по суперклассу']];

const NO_SUPER_COLOR = '#878c97';
const NEW_COLOR = '#68a5ff';
// Цвета новых зон по кругу
const ZONE_COLORS = ['#ff5a5f', '#ff9a3c', '#f2d14b', '#4dc4ee', '#9f93f5', '#53cf95'];
const ZONE_ENTER_FRAMES = 2;
const ZONE_LEAVE_S = 1;

interface ConfigEditorProps {
    value: NeuralConfig;
    onChange: (next: NeuralConfig) => void;
    /** Режим создания: id вводится, иначе только показывается */
    creating: boolean;
    id: string;
    onIdChange: (id: string) => void;
    idError: string | null;
    models: ModelFile[];
    onUploadModel: (file: File) => Promise<ModelFile | null>;
    trackerTypes: TrackerType[];
    /** Сохранённая версия: с ней сверяются файл модели и id зон; null — конфигурация новая */
    saved: NeuralConfig | null;
    /** Свои классы и суперклассы, пока на их месте стоят классы из .rjdm */
    own: OwnClasses | null;
    onOwn: (own: OwnClasses | null) => void;
}

export type OwnClasses = Pick<NeuralConfig, 'classes' | 'superclasses'>;

const fmtSize = (bytes: number) => bytes >= 1 << 20 ? `${(bytes / (1 << 20)).toFixed(1)} МБ` : `${Math.round(bytes / 1024)} КБ`;

// Зона без класса: ключа нет совсем, мастер принимает только существующий класс
const withoutClass = ({ class: _, ...zone }: ZoneDef): ZoneDef => zone;

// Класс удалили или его унесла новая модель — зона снова рисуется в потоках
const dropLostZoneClasses = (cfg: NeuralConfig): NeuralConfig =>
    cfg.zones?.some(z => z.class != null && !(z.class in cfg.classes))
        ? { ...cfg, zones: cfg.zones.map(z => (z.class != null && !(z.class in cfg.classes) ? withoutClass(z) : z)) }
        : cfg;

export function ConfigEditor({ value, onChange: emit, creating, id, onIdChange, idError, models, onUploadModel, trackerTypes, saved, own, onOwn }: ConfigEditorProps) {
    const onChange = (next: NeuralConfig) => emit(dropLostZoneClasses(next));
    const fileRef = useRef<HTMLInputElement>(null);
    const [uploading, setUploading] = useState(false);
    const [uploadErr, setUploadErr] = useState<string | null>(null);

    const patch = (p: Partial<NeuralConfig>) => onChange({ ...value, ...p });

    const modelOptions = models.map(m => ({ value: m.path, label: m.filename, hint: fmtSize(m.size) }));
    // Путь из конфигурации может не совпадать ни с одним файлом списка
    if (value.model_path && !models.some(m => m.path === value.model_path)) {
        modelOptions.unshift({ value: value.model_path, label: value.model_path.split('/').pop() || value.model_path, hint: 'файла нет' });
    }

    // Описание из манифеста .rjdm выбранной модели
    const pkg = models.find(m => m.path === value.model_path)?.package;
    // Задача модели для зон из классов: null — модель не прочитана
    const desc = modelOf(value.model, value.model_path) ?? (pkg ? modelOfPackage(pkg, value.model_path) : null);
    const task: ModelTask = !desc ? null : isSegModel(desc) ? 'seg' : 'det';

    // Классы и суперклассы из манифеста, свои откладываются; название конфигурации — только если его ещё нет
    const fromPackage = (cfg: NeuralConfig, p: ModelPackage): NeuralConfig => {
        if (!own) onOwn({ classes: value.classes, superclasses: value.superclasses });
        return { ...cfg, name: cfg.name || p.name, classes: p.classes, superclasses: p.superclasses };
    };

    // Модель .rjdm приносит свои классы, модель без манифеста возвращает отложенные
    const pickModel = (path: string, uploaded?: ModelPackage) => {
        const p = uploaded ?? models.find(m => m.path === path)?.package;
        const next = { ...value, model_path: path };
        if (p) {
            onChange(fromPackage(next, p));
        } else if (own) {
            onOwn(null);
            onChange({ ...next, ...own });
        } else {
            onChange(next);
        }
    };

    const handleFile = async (file: File | undefined) => {
        if (!file) return;
        setUploadErr(null);
        if (!/\.(rknn|rjdm)$/i.test(file.name)) { setUploadErr('Только файлы .rknn и .rjdm'); return; }
        setUploading(true);
        try {
            const saved = await onUploadModel(file);
            if (saved) pickModel(saved.path, saved.package);
        } finally {
            setUploading(false);
            if (fileRef.current) fileRef.current.value = '';
        }
    };

    const tracker = value.tracker ?? null;
    const [openMore, setOpenMore] = useState<string[]>([]);
    const defaultsOf = (type: string) => trackerTypes.find(t => t.type === type)?.defaults ?? {};
    // Выключенный трекер показывает поля первого типа приглушёнными
    const shownType = tracker?.type ?? trackerTypes[0]?.type ?? '';
    const shownDefaults = defaultsOf(shownType);
    const fields = TRACKER_FIELDS[shownType];
    const fieldValue = (key: string) => tracker?.[key] ?? shownDefaults[key];
    const differs = (key: string) => key in shownDefaults && fieldValue(key) !== shownDefaults[key];
    const canReset = !!tracker && Object.keys(shownDefaults).some(differs);
    const sectionKeys = (s: TrackerSection) => [...(s.toggle ? [s.toggle.key] : []), ...s.fields.map(f => f.key)];
    const sectionChanged = (s: TrackerSection) => !!tracker && sectionKeys(s).some(differs);

    const setTrackerType = (type: string) => {
        if (type === tracker?.type) return;
        patch({ tracker: type ? { ...defaultsOf(type), type } : null });
    };
    const patchTracker = (p: Partial<TrackerConfig>) => {
        if (tracker) patch({ tracker: { ...tracker, ...p } as TrackerConfig });
    };
    const resetTracker = () => {
        if (tracker) patch({ tracker: { ...defaultsOf(tracker.type), type: tracker.type } });
    };

    const numField = (f: TrackerField) => {
        const v = fieldValue(f.key);
        return (
            <NumField key={f.key} label={f.label} value={v == null ? undefined : Number(v)} step={10 ** -f.digits} min={f.min} max={f.max} digits={f.digits}
                onCommit={n => patchTracker({ [f.key]: n })} disabled={!tracker} />
        );
    };
    // Поля парами в ряд
    const pairs = (list: TrackerField[]) => {
        const rows = [];
        for (let i = 0; i < list.length; i += 2) {
            rows.push(<div className="tf-row" key={list[i].key}>{numField(list[i])}{list[i + 1] ? numField(list[i + 1]) : <div className="tf" />}</div>);
        }
        return rows;
    };

    return (
        <div className="nv-stack">
            <div className="nv-blocks">
                <div className="nvb">
                    <div className="blk-h"><h3>Основное</h3></div>
                    <div className="blk-b nv-basic">
                        <div className="nv-basic-f">
                            <div className="tf id">
                                <span className="tf-cap">Идентификатор</span>
                                {creating
                                    ? <input className={`tf-in${idError ? ' is-err' : ''}`} value={id} onChange={e => onIdChange(e.target.value)} placeholder="railway_camera" />
                                    : <input className="tf-in is-ro" value={id} readOnly />}
                            </div>
                            <div className="tf">
                                <span className="tf-cap">Название</span>
                                <input className="tf-in" value={value.name} onChange={e => patch({ name: e.target.value })} placeholder="Название" />
                            </div>
                            <div className="tf-row ctl">
                                <div className="tf">
                                    <span className="tf-cap">Модель</span>
                                    <Select
                                        value={value.model_path}
                                        options={modelOptions}
                                        onChange={pickModel}
                                        placeholder="Не выбрана"
                                        emptyText="Файлов .rknn и .rjdm нет"
                                    />
                                </div>
                                <button className="icon-btn" data-tip="Загрузить файл .rknn или .rjdm" disabled={uploading} onClick={() => fileRef.current?.click()}>
                                    <Icon name="down" size={14} />
                                </button>
                                <input ref={fileRef} type="file" accept=".rknn,.rjdm" style={{ display: 'none' }} onChange={e => handleFile(e.target.files?.[0])} />
                            </div>
                            {idError && <span className="hint is-err">{idError}</span>}
                            {uploadErr && <span className="hint is-err">{uploadErr}</span>}
                        </div>
                        <ModelSheet value={value} pkg={pkg} size={models.find(m => m.path === value.model_path)?.size} onFill={pkg ? () => onChange(fromPackage(value, pkg)) : undefined} />
                    </div>
                </div>

                <div className="two">
                    <div className="nv-col">
                        <div className="nvb">
                            <div className="blk-h"><h3>Пороги</h3></div>
                            <div className="blk-b">
                                <div className="tf-row">
                                    <NumField label="Уверенность" value={value.thresholds.confidence} step={0.01} min={0} max={1} digits={2}
                                        onCommit={v => patch({ thresholds: { ...value.thresholds, confidence: v } })} />
                                    <NumField label="NMS" value={value.thresholds.nms} step={0.01} min={0} max={1} digits={2}
                                        onCommit={v => patch({ thresholds: { ...value.thresholds, nms: v } })} />
                                </div>
                                <div className="tf-row">
                                    <div className="tf" data-tip="Только для моделей с масками: детекция без контура отбрасывается">
                                        <span className="tf-cap">Маска</span>
                                        <Switch on={value.thresholds.require_mask ?? true}
                                            onToggle={v => patch({ thresholds: { ...value.thresholds, require_mask: v } })}>требовать</Switch>
                                    </div>
                                    <div className="tf" />
                                </div>
                            </div>
                        </div>
                        <Zones value={value} onChange={onChange} saved={saved} task={task} />
                    </div>
                    <div className="nvb">
                        <div className="blk-h">
                            <h3>Трекер</h3>
                            <Seg className="spacer">
                                <button className={!tracker ? 'is-on' : ''} onClick={() => setTrackerType('')}>Выключен</button>
                                {trackerTypes.map(t => (
                                    <button key={t.type} className={tracker?.type === t.type ? 'is-on' : ''} onClick={() => setTrackerType(t.type)}>{t.name}</button>
                                ))}
                            </Seg>
                            <button className="icon-btn" data-tip="По умолчанию" disabled={!canReset} onClick={resetTracker}>
                                <Icon name="reset" size={13} />
                            </button>
                        </div>
                        <div className={`blk-b${tracker ? '' : ' is-dim'}`}>
                            {fields?.matchBy && (
                                <div className="tf">
                                    <span className="tf-cap">Сопоставлять</span>
                                    <Seg className="trk-seg">
                                        {MATCH_BY.map(([key, label]) => (
                                            <button key={key} className={fieldValue('match_by') === key ? 'is-on' : ''} disabled={!tracker}
                                                onClick={() => patchTracker({ match_by: key })}>{label}</button>
                                        ))}
                                    </Seg>
                                </div>
                            )}
                            {fields && pairs(fields.main)}
                            {fields?.more?.map(s => {
                                const open = openMore.includes(s.label);
                                return (
                                    <Fragment key={s.label}>
                                        <button className={`trk-more${open ? ' is-open' : ''}`}
                                            onClick={() => setOpenMore(o => (open ? o.filter(x => x !== s.label) : [...o, s.label]))}>
                                            <Icon name="chev" size={12} />
                                            {s.label}
                                            <span className={`tag${sectionChanged(s) ? ' is-acc' : ''}`}>{sectionKeys(s).length}</span>
                                        </button>
                                        {open && s.toggle && (
                                            <div className="tf-row">
                                                <div className="tf" data-tip={s.toggle.tip}>
                                                    <span className="tf-cap">{s.toggle.caption}</span>
                                                    <Switch on={!!fieldValue(s.toggle.key)} disabled={!tracker}
                                                        onToggle={v => patchTracker({ [s.toggle!.key]: v })}>{s.toggle.label}</Switch>
                                                </div>
                                                <div className="tf" />
                                            </div>
                                        )}
                                        {open && pairs(s.fields)}
                                    </Fragment>
                                );
                            })}
                        </div>
                    </div>
                </div>
            </div>

            <div className="nv-blocks">
                <Superclasses value={value} onChange={onChange} />
            </div>

            <div className="nv-blocks">
                <Classes value={value} onChange={onChange} />
            </div>
        </div>
    );
}

// ── Паспорт модели: у .rjdm — манифест, у .rknn — то, что прочла плата; не прочитана — размер полотна задаётся вручную ──
const canon = (o: object) => JSON.stringify(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

function ModelSheet({ value, pkg, size, onFill }: { value: NeuralConfig; pkg?: ModelPackage; size?: number; onFill?: () => void }) {
    const file = value.model_path.split('/').pop() ?? '';
    if (!file) return <div className="nv-sheet is-empty"><span>Модель не выбрана</span></div>;
    const m = modelOf(value.model, value.model_path) ?? (pkg ? modelOfPackage(pkg, value.model_path) : null);
    const described = Object.keys(value.classes).length;
    const cell = (k: string, v: React.ReactNode, warn = false) => (
        <div><span className="k">{k}</span><span className={`v${m ? '' : ' is-unknown'}${warn ? ' w' : ''}`}>{m ? v : '—'}</span></div>
    );
    const filled = !!pkg && canon(value.classes) === canon(pkg.classes) && canon(value.superclasses) === canon(pkg.superclasses);
    const about = pkg ? [pkg.description, pkg.notes].filter(Boolean).join('\n\n') : '';
    return (
        <div className={`nv-sheet${m ? '' : ' is-unknown'}`}>
            <div className="nv-sheet-h">
                <span className="nv-file">{file}</span>
                <span>{file.endsWith('.rjdm') ? 'пакет .rjdm' : 'файл .rknn'}</span>
                <span className="nv-mb">{m ? modelMb(m) : size ? fmtSize(size) : ''}</span>
            </div>
            <div className="nv-cells">
                {cell('Вход', m && <>{m.input_width}<small>×</small>{m.input_height}</>)}
                {cell('Квантование', m && modelQuant(m))}
                {cell('Задача', m && modelTask(m))}
                {cell('Классов в модели', m && m.class_count, !!m && m.class_count !== described)}
            </div>
            {pkg ? (
                <div className="nv-sheet-f">
                    <span className="seps" data-tip={about || undefined}>
                        <span>{pkg.name}</span>
                        {pkg.version && <span>{pkg.version}</span>}
                        {pkg.author && <span>{pkg.author}</span>}
                    </span>
                    {filled
                        ? <span className="tag is-ok">классы из модели</span>
                        : <button className="tag is-acc" data-tip="Заменить классы и суперклассы описанием из модели" onClick={onFill}>Заполнить из модели</button>}
                </div>
            ) : m ? (
                <div className="nv-sheet-f">
                    <span>{value.model?.board ? `Прочитано платой «${value.model.board}» при работе в слоте` : 'Прочитано платой при работе в слоте'}</span>
                    {m.class_count !== described && <span className="tag is-warn">описано {described}</span>}
                </div>
            ) : (
                <div className="nv-sheet-f is-warn">
                    <Icon name="warn" size={14} />
                    <span>Файл .rknn не описывает себя. Параметры прочитает плата, когда нейросеть впервые встанет в слот; до этого размер полотна для неё задаётся вручную.</span>
                </div>
            )}
        </div>
    );
}

// Задача модели: сегментация, детекция, null — модель не прочитана
type ModelTask = 'seg' | 'det' | null;

const ZONE_THR_TIP = 'Доля рамки или маски внутри зоны; 0 % — хватает пикселя';
const CLASS_THR_TIP = 'Доля полосы у низа рамки объекта в зоне; 0 % — хватает пикселя';
const CLASS_LOCK_TIP: Record<'det' | 'unknown', string> = {
    det: 'Модель без масок: зона из класса работает только с сегментацией',
    unknown: 'Задача модели неизвестна: класс можно назначить, когда плата прочтёт модель в слоте',
};
const CLASS_LOST_TIP: Record<'det' | 'unknown', string> = {
    det: 'Модель без масок: класс зоны не сработает. Снимите его или верните модель сегментации',
    unknown: 'Задача модели неизвестна: класс зоны сработает, только если это сегментация',
};

// ── Класс зоны: зона — маска класса на каждом кадре; выбрать можно только у модели сегментации ──
function ZoneClass({ zones, i, classes, task, onPick }: { zones: ZoneDef[]; i: number; classes: NeuralConfig['classes']; task: ModelTask; onPick: (cls: string) => void }) {
    const zone = zones[i];
    const own = zone.class ?? '';
    const cls = own ? classes[own] : undefined;
    const why = task === 'seg' ? null : task === 'det' ? 'det' : 'unknown';
    const ids = Object.keys(classes).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
    const options = [
        { value: '', label: 'Рисуется в потоках', hint: 'многоугольники в видеопотоках' },
        ...ids.map(id => {
            const other = zones.findIndex((z, j) => j !== i && z.class === id);
            return {
                value: id,
                label: classes[id].name || 'без названия',
                color: classes[id].color,
                hint: why ? (why === 'det' ? 'модель без масок' : 'задача модели неизвестна') : other >= 0 ? `уже у зоны ${other + 1} «${zones[other].name}»` : `класс ${id}`,
                disabled: !!why || other >= 0,
            };
        }),
    ];
    // Цветную метку выбранного класса ставит сам выбор
    const display = cls ? cls.name || 'без названия' : <span className="muted">рисуется в потоках</span>;
    // Без сегментации класс не выбрать; уже стоящий подсвечен и снимается
    const tip = why ? (own ? CLASS_LOST_TIP[why] : CLASS_LOCK_TIP[why]) : undefined;
    return (
        <span className={`nv-zcls${why && own ? ' is-warn' : ''}`} data-tip={tip}>
            <Select value={own} options={options} display={display} disabled={!!why && !own} onChange={onPick} />
        </span>
    );
}

// ── Зоны: приоритет — место в списке, id с 1 не меняется ──
function Zones({ value, onChange, saved, task }: { value: NeuralConfig; onChange: (next: NeuralConfig) => void; saved: NeuralConfig | null; task: ModelTask }) {
    const zones = value.zones ?? [];
    const set = (next: ZoneDef[]) => onChange({ ...value, zones: next });
    const patchZone = (i: number, p: Partial<ZoneDef>) => set(zones.map((z, j) => (j === i ? { ...z, ...p } : z)));
    const pickClass = (i: number, cls: string) => set(zones.map((z, j) => (j !== i ? z : cls ? { ...z, class: cls } : withoutClass(z))));
    const move = (i: number, d: number) => {
        const next = [...zones];
        [next[i], next[i + d]] = [next[i + d], next[i]];
        set(next);
    };
    const add = () => {
        // id выше всех в каталоге и в сохранённой версии
        const top = Math.max(0, ...zones.map(z => z.id), ...(saved?.zones ?? []).map(z => z.id));
        set([...zones, { id: top + 1, name: `Зона ${zones.length + 1}`, color: ZONE_COLORS[zones.length % ZONE_COLORS.length], threshold: 0 }]);
    };

    return (
        <div className="nvb nv-zones">
            <div className="blk-h"><h3>Зоны</h3><span className="eyebrow">{zones.length}</span></div>
            <div className="blk-b">
                {zones.length === 0 ? <div className="nv-zempty">Зон нет</div> : (
                    <div className="nv-zl">
                        <div className="nv-zh">
                            <span>№</span><span /><span>Название</span>
                            <span data-tip="Класс модели, маска которого и есть зона. Такую зону не рисуют в видеопотоках">Класс</span><span />
                            <span data-tip={ZONE_THR_TIP}>Порог</span><span /><span />
                        </div>
                        {zones.map((z, i) => (
                            <div key={z.id} className="nv-zr" style={{ '--z': z.color } as React.CSSProperties}>
                                <span className="no">{i + 1}</span>
                                <ColorSwatch color={z.color} onChange={color => patchZone(i, { color })} />
                                <input className="nm" value={z.name} placeholder="Название" aria-label="Название зоны" onChange={e => patchZone(i, { name: e.target.value })} />
                                <ZoneClass zones={zones} i={i} classes={value.classes} task={task} onPick={cls => pickClass(i, cls)} />
                                <span className="zid">id {z.id}</span>
                                <span className="thr" data-tip={z.class != null ? CLASS_THR_TIP : undefined}>
                                    <NumField bare label="Порог, %" value={Math.round(z.threshold * 100)} step={1} min={0} max={100} digits={0}
                                        onCommit={v => patchZone(i, { threshold: v / 100 })} />
                                    <em>%</em>
                                </span>
                                <span className="ord">
                                    <button className="icon-btn up" data-tip="Выше по приоритету" disabled={i === 0} onClick={() => move(i, -1)}><Icon name="chev" /></button>
                                    <button className="icon-btn dn" data-tip="Ниже по приоритету" disabled={i === zones.length - 1} onClick={() => move(i, 1)}><Icon name="chev" /></button>
                                </span>
                                <button className="icon-btn del" data-tip="Удалить зону" onClick={() => set(zones.filter((_, j) => j !== i))}><Icon name="trash" /></button>
                            </div>
                        ))}
                    </div>
                )}
                <button className="nv-zadd" onClick={add}><Icon name="plus" />Зона</button>
                <div className="tf-row">
                    <NumField label="Вход, кадров подряд" value={value.zone_enter_frames ?? ZONE_ENTER_FRAMES} step={1} min={1} digits={0}
                        onCommit={v => onChange({ ...value, zone_enter_frames: v })} />
                    <NumField label="Выход, с" value={value.zone_leave_s ?? ZONE_LEAVE_S} step={0.1} min={0} digits={1}
                        onCommit={v => onChange({ ...value, zone_leave_s: v })} />
                </div>
            </div>
        </div>
    );
}

// ── Числовое поле с коммитом по blur/Enter: пока печатают, значение живёт строкой ──
interface NumFieldProps {
    label: string;
    /** Только поле ввода, подпись уходит в aria-label */
    bare?: boolean;
    // Нет значения — пустое поле
    value?: number;
    step: number;
    min?: number;
    max?: number;
    digits: number;
    disabled?: boolean;
    onCommit: (v: number) => void;
}

function NumField({ label, bare, value, step, min, max, digits, disabled, onCommit }: NumFieldProps) {
    const show = (v?: number) => (v == null ? '' : v.toFixed(digits));
    const [text, setText] = useState(show(value));
    const [focused, setFocused] = useState(false);

    useEffect(() => {
        if (!focused) setText(value == null ? '' : value.toFixed(digits));
    }, [value, digits, focused]);

    const commit = () => {
        let n = Number(text.replace(',', '.'));
        if (!text.trim() || !Number.isFinite(n)) { setText(show(value)); return; }
        if (min != null) n = Math.max(min, n);
        if (max != null) n = Math.min(max, n);
        n = Number(n.toFixed(digits));
        setText(n.toFixed(digits));
        if (n !== value) onCommit(n);
    };

    const input = (
        <input
            className="tf-in"
            type="number"
            step={step}
            min={min}
            max={max}
            value={text}
            disabled={disabled}
            aria-label={bare ? label : undefined}
            onChange={e => setText(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => { setFocused(false); commit(); }}
            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
            onWheel={e => e.currentTarget.blur()}
        />
    );
    if (bare) return input;
    return (
        <div className="tf">
            <span className="tf-cap">{label}</span>
            {input}
        </div>
    );
}

// ── Суперклассы ──
function Superclasses({ value, onChange }: { value: NeuralConfig; onChange: (next: NeuralConfig) => void }) {
    const keys = Object.keys(value.superclasses);

    const patchSuper = (key: string, p: Partial<SuperclassDef>) =>
        onChange({ ...value, superclasses: { ...value.superclasses, [key]: { ...value.superclasses[key], ...p } } });

    const renameSuper = (oldKey: string, rawKey: string) => {
        const newKey = rawKey.trim();
        if (!newKey || newKey === oldKey || newKey in value.superclasses || /\s/.test(newKey)) return;
        const superclasses: Record<string, SuperclassDef> = {};
        for (const [k, v] of Object.entries(value.superclasses)) superclasses[k === oldKey ? newKey : k] = v;
        const classes: Record<string, ClassDef> = {};
        for (const [id, c] of Object.entries(value.classes)) classes[id] = c.superclass === oldKey ? { ...c, superclass: newKey } : c;
        onChange({ ...value, superclasses, classes });
    };

    const addSuper = () => {
        let i = 1;
        let key = `super_${i}`;
        while (key in value.superclasses) key = `super_${++i}`;
        onChange({ ...value, superclasses: { ...value.superclasses, [key]: { name: '', color: NEW_COLOR } } });
    };

    const removeSuper = (key: string) => {
        const superclasses = { ...value.superclasses };
        delete superclasses[key];
        const classes: Record<string, ClassDef> = {};
        for (const [id, c] of Object.entries(value.classes)) classes[id] = c.superclass === key ? { ...c, superclass: '' } : c;
        onChange({ ...value, superclasses, classes });
    };

    return (
        <div className="nvb">
            <div className="blk-h">
                <h3>Суперклассы</h3>
                <span className="eyebrow">{keys.length}</span>
                <button className="icon-btn add spacer" data-tip="Добавить суперкласс" onClick={addSuper}><Icon name="plus" size={13} /></button>
            </div>
            <div className="blk-b" style={{ gap: 8 }}>
                {keys.length === 0 && <div className="empty"><b>Суперклассов нет</b></div>}
                {keys.map(key => {
                    const s = value.superclasses[key];
                    return (
                        <div className="scls" key={key}>
                            <ColorSwatch color={s.color} onChange={color => patchSuper(key, { color })} />
                            <input className="nm" value={s.name} placeholder="Название" onChange={e => patchSuper(key, { name: e.target.value })} />
                            <KeyField value={key} onCommit={k => renameSuper(key, k)} />
                            <button className="icon-btn" data-tip="Удалить" onClick={() => removeSuper(key)}><Icon name="trash" size={13} /></button>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

// Ключ суперкласса правится на месте, коммит по blur/Enter
function KeyField({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
    const [text, setText] = useState(value);
    useEffect(() => setText(value), [value]);
    return (
        <input
            className="key"
            value={text}
            data-tip="Ключ"
            onChange={e => setText(e.target.value)}
            onBlur={() => { if (text !== value) onCommit(text); }}
            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        />
    );
}

// ── Классы по группам суперклассов; перетаскивание меняет суперкласс, нажатие открывает правку ──
function Classes({ value, onChange }: { value: NeuralConfig; onChange: (next: NeuralConfig) => void }) {
    // Правится класс id; origin — узел, из которого выросло окно
    const [editing, setEditing] = useState<{ id: string; origin: HTMLElement } | null>(null);
    const [dragId, setDragId] = useState<string | null>(null);
    const [overGroup, setOverGroup] = useState<string | null>(null);
    const listRef = useRef<HTMLDivElement>(null);
    // Рамки чипов до правки и чип, который вспыхнет после неё
    const flip = useRef<{ rects: Map<string, DOMRect>; flash: string | null } | null>(null);

    const snapshot = (flash: string | null) => {
        const rects = new Map<string, DOMRect>();
        listRef.current?.querySelectorAll<HTMLElement>('.cls[data-id]').forEach(el => rects.set(el.dataset.id!, el.getBoundingClientRect()));
        flip.current = { rects, flash };
    };

    // Чипы доезжают со старых мест на новые, правленый вспыхивает
    useLayoutEffect(() => {
        const f = flip.current;
        if (!f) return;
        flip.current = null;
        listRef.current?.querySelectorAll<HTMLElement>('.cls[data-id]').forEach(el => {
            const id = el.dataset.id!;
            const from = f.rects.get(id);
            if (from && !reducedMotion()) {
                const to = el.getBoundingClientRect();
                const dx = from.left - to.left;
                const dy = from.top - to.top;
                if (dx || dy) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: id === f.flash ? 380 : 260, easing: EASE_OUT });
            }
            if (id === f.flash) {
                el.classList.remove('is-flash');
                void el.offsetWidth;
                el.classList.add('is-flash');
                el.addEventListener('animationend', () => el.classList.remove('is-flash'), { once: true });
            }
        });
    });

    const ids = Object.keys(value.classes).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
    const superKeys = Object.keys(value.superclasses);
    // Ключ группы: реальный суперкласс либо '' для классов без него
    const groupOf = (id: string) => (value.superclasses[value.classes[id].superclass] ? value.classes[id].superclass : '');
    const groups = [...superKeys, ''].map(key => ({
        key,
        name: key ? value.superclasses[key].name || key : 'Без суперкласса',
        color: key ? value.superclasses[key].color : NO_SUPER_COLOR,
        ids: ids.filter(id => groupOf(id) === key),
    }));

    const patchClass = (id: string, p: Partial<ClassDef>) =>
        onChange({ ...value, classes: { ...value.classes, [id]: { ...value.classes[id], ...p } } });

    const addClass = (superclass: string, origin: HTMLElement) => {
        const nums = ids.map(Number).filter(n => !Number.isNaN(n));
        const nextId = String(nums.length ? Math.max(...nums) + 1 : 0);
        const color = superclass ? value.superclasses[superclass].color : NEW_COLOR;
        onChange({ ...value, classes: { ...value.classes, [nextId]: { name: '', server_id: '', superclass, color } } });
        setEditing({ id: nextId, origin });
    };

    const removeClass = (id: string) => {
        snapshot(null);
        setEditing(null);
        const classes = { ...value.classes };
        delete classes[id];
        onChange({ ...value, classes });
    };

    const applyClass = (id: string, next: ClassDef) => {
        snapshot(id);
        setEditing(null);
        patchClass(id, next);
    };

    const drop = (key: string) => {
        if (dragId && groupOf(dragId) !== key) {
            const color = key ? value.superclasses[key].color : value.classes[dragId].color;
            patchClass(dragId, { superclass: key, color });
        }
        setDragId(null);
        setOverGroup(null);
    };

    return (
        <div className="nvb">
            <div className="blk-h">
                <h3>Классы модели</h3>
                <span className="eyebrow">{ids.length}</span>
                <span className="tag spacer"><Icon name="grip" size={12} />перетаскивание меняет суперкласс</span>
            </div>
            <div className="blk-b" style={{ gap: 16 }} ref={listRef}>
                {groups.map(g => (
                    <div className="grp" key={g.key || '__none'}>
                        <div className="grp-h">
                            <span className="swatch" style={{ background: g.color }} />
                            <span className="eyebrow">{g.name}</span>
                            <span className="n">{g.ids.length}</span>
                            <button className="icon-btn" data-tip="Добавить класс" onClick={e => addClass(g.key, e.currentTarget)}><Icon name="plus" size={12} /></button>
                        </div>
                        <div
                            className={`drop${overGroup === g.key && dragId ? ' is-over' : ''}`}
                            onDragOver={e => { if (dragId) { e.preventDefault(); setOverGroup(g.key); } }}
                            onDragLeave={() => setOverGroup(cur => (cur === g.key ? null : cur))}
                            onDrop={e => { e.preventDefault(); drop(g.key); }}
                        >
                            {g.ids.length === 0 ? (
                                <div className="zero">Классов нет</div>
                            ) : (
                                <div className="cls-grid">
                                    {g.ids.map(id => {
                                        const c = value.classes[id];
                                        return (
                                            <ClassChip
                                                key={id}
                                                id={id}
                                                cls={c}
                                                zone={(value.zones ?? []).find(z => z.class === id)}
                                                selected={editing?.id === id}
                                                dragging={dragId === id}
                                                onOpen={origin => setEditing({ id, origin })}
                                                onDragStart={() => setDragId(id)}
                                                onDragEnd={() => { setDragId(null); setOverGroup(null); }}
                                            />
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    </div>
                ))}
            </div>
            {editing && value.classes[editing.id] && (
                <ClassModal
                    key={editing.id}
                    id={editing.id}
                    value={value}
                    origin={editing.origin}
                    onApply={next => applyClass(editing.id, next)}
                    onRemove={() => removeClass(editing.id)}
                    onClose={() => setEditing(null)}
                />
            )}
        </div>
    );
}

interface ClassChipProps {
    id: string;
    cls: ClassDef;
    /** Зона, которую задаёт класс */
    zone?: ZoneDef;
    selected: boolean;
    dragging: boolean;
    onOpen: (origin: HTMLElement) => void;
    onDragStart: () => void;
    onDragEnd: () => void;
}

function ClassChip({ id, cls, zone, selected, dragging, onOpen, onDragStart, onDragEnd }: ClassChipProps) {
    return (
        <button
            type="button"
            data-id={id}
            className={`cls${selected ? ' is-sel' : ''}${dragging ? ' is-drag' : ''}`}
            draggable
            onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; onDragStart(); }}
            onDragEnd={onDragEnd}
            onClick={e => onOpen(e.currentTarget)}
        >
            <i className="sw-col" style={{ background: cls.color }} />
            <span className={`t${cls.name ? '' : ' is-empty'}`}>{cls.name || 'без названия'}</span>
            {zone && (
                <span className="zone-tag" style={{ '--z': zone.color } as React.CSSProperties} data-tip={`Класс задаёт зону «${zone.name}»: в трекер, журнал и протоколы не уходит`}>
                    <i className="zone-g" />зона · {zone.name}
                </span>
            )}
            <span className="num">{id.padStart(2, '0')}</span>
        </button>
    );
}
