import { useState, type ReactNode } from 'react';
import { Icon } from '../../app/Icons';
import type { Device } from '../../services/devices';
import { buildGeometry, type Rect } from '../../features/birdview/components/linker/plan-geometry';
import type { LinkerExportDetail } from '../../features/birdview/api/linker';
import { layoutFromSaved, presetOf } from '../live/model';
import { PURPOSE_NAMES, PURPOSE_ORDER, cameraAddress } from '../cameras/model';
import {
    entries,
    entity,
    profileRules,
    timezoneLabel,
    type CameraSource,
    type Definition,
    type NeuralSource,
    type OutputSource,
    type Place,
    type ProfileLayout,
    type ProjectionSource,
    type SlotSource,
    type StreamSource,
    type Workspace,
} from './library-api';
import {
    PROFILE_SECTIONS,
    SECTION_OF,
    passportWas,
    printable,
    targetId,
    type BrokenItem,
    type PassportDifference,
    type SectionId,
} from './profile-model';
import { tableCameraCount } from './api';
import { PassportDiffList, type PassportActions } from './PassportDiffs';
import { placeModules } from './ProfileHero';

const num = (value: unknown) => String(value).replace('.', ',');
const errorWord = (count: number) =>
    count % 10 === 1 && count % 100 !== 11 ? 'ошибка' : count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 10 || count % 100 >= 20) ? 'ошибки' : 'ошибок';
// Плитки видеопотока по камерам: одна камера в нескольких плитках показывается один раз с числом
const tileCounts = (tiles?: { camera: string }[]) => {
    const counts = new Map<string, number>();
    for (const tile of tiles ?? []) counts.set(tile.camera, (counts.get(tile.camera) ?? 0) + 1);
    return counts;
};
const dimensions = (width?: number, height?: number) => (width && height ? `${width} × ${height}` : 'Не задан');
const placeName = (definition: Definition, id: string) => entity<Place>(definition, 'place', id)?.name || id || '—';
const cameraName = (definition: Definition, id: string) =>
    entity<CameraSource>(definition, 'camera', id)?.camera.display_name || id;

interface Shared {
    workspace: Workspace;
    definition: Definition;
    errors: BrokenItem[];
    // Открыть шторку ошибок на выбранной записи
    onError: (index: number) => void;
    diffs: PassportDifference[];
    passport: PassportActions;
    // Убрать место только этой машины вместе с его привязкой
    onRemovePlace: (key: string) => void;
    devices: Device[];
    open: Set<SectionId>;
    onToggle: (id: SectionId) => void;
}

const plural = (count: number, one: string, few: string, many: string) =>
    count % 10 === 1 && count % 100 !== 11 ? one : count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 10 || count % 100 >= 20) ? few : many;
const counted = (count: number, one: string, few: string, many: string) => `${count} ${plural(count, one, few, many)}`;

// Индекс записи об ошибке для сущности (и ссылки на неё, если указана)
function errorIndex(errors: BrokenItem[], kind: string, key: string, ref?: string): number {
    return errors.findIndex((item) => item.target === targetId(kind, key) && (!ref || item.miss === ref));
}

function ErrorChip({ shared, kind, id, refTo, tip, children }: { shared: Shared; kind: string; id: string; refTo?: string; tip?: string; children: ReactNode }) {
    const index = errorIndex(shared.errors, kind, id, refTo);
    if (index < 0) return null;
    return (
        <button className="lb-errchip" data-tip={tip} onClick={() => shared.onError(index)}>
            <Icon name="warn" size={13} />
            <span>{children}</span>
        </button>
    );
}

// Значение, изменённое паспортом: оранжевое, с точкой и подсказкой «В профиле»
function Val({ shared, kind, id, path, mono, children }: { shared: Shared; kind: string; id: string; path: string; mono?: boolean; children: ReactNode }) {
    const diff = passportWas(shared.workspace, kind, id, path);
    const cls = `lb-val${mono ? ' num' : ''}`;
    return diff ? (
        <span className={`${cls} lb-pass`} data-tip={`Изменено паспортом. В профиле: ${printable(diff.was, path)}`}>
            {children}
            <i className="lb-pdot" />
        </span>
    ) : (
        <span className={cls}>{children}</span>
    );
}

function Newer({ shared, kind, id }: { shared: Shared; kind: string; id: string }) {
    return shared.workspace.entities[kind]?.[id]?.profile_newer ? (
        <span className="tag is-warn" data-tip="Профиль обновлён после правки паспорта. Решение — в отличиях этого раздела">
            Профиль обновлён
        </span>
    ) : null;
}

// Раздел свёрнут по умолчанию: в строке — сводка, отличия от профиля и ошибки ссылок
function Section({
    id,
    shared,
    summary,
    mods,
    children,
}: {
    id: SectionId;
    shared: Shared;
    summary: string;
    // Отличий, показанных самим разделом; без числа — из списка отличий паспорта
    mods?: number;
    children: ReactNode;
}) {
    const meta = PROFILE_SECTIONS.find((section) => section.id === id)!;
    const own = shared.errors.map((item, index) => ({ item, index })).filter(({ item }) => item.section === id);
    const refs = shared.diffs.filter((item) => SECTION_OF[item.kind] === id && item.kind !== 'machine' && item.kind !== 'place');
    const changed = mods ?? refs.length;
    const open = shared.open.has(id);
    const toggle = () => shared.onToggle(id);
    return (
        <section id={`lb-${id}`} className={`pf-acc-item${open ? ' is-open' : ''}`}>
            <div
                className="pf-acc-h"
                role="button"
                tabIndex={0}
                aria-expanded={open}
                onClick={toggle}
                onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                        toggle();
                    }
                }}
            >
                <span className="pf-acc-chev">
                    <Icon name="chev" size={14} />
                </span>
                <Icon name={meta.icon} size={17} />
                <b>{meta.name}</b>
                <span className="pf-acc-sum">{summary}</span>
                <span className="pf-acc-tags">
                    {!!own.length && (
                        <button
                            className="lb-errchip"
                            onClick={(event) => {
                                event.stopPropagation();
                                shared.onError(own[0].index);
                            }}
                        >
                            <Icon name="warn" size={13} />
                            <span>
                                {own.length} {errorWord(own.length)} ссылок
                            </span>
                        </button>
                    )}
                    {changed > 0 && <span className="pf-acc-mod">изменено {changed}</span>}
                </span>
            </div>
            <div className="pf-acc-b">
                <div className="pf-acc-in">
                    {refs.length > 0 && <PassportDiffList workspace={shared.workspace} refs={refs} actions={shared.passport} />}
                    {children}
                </div>
            </div>
        </section>
    );
}

// Места профиля и машины: устройство у каждого места; привязка не по профилю — с возвратом
function Places(shared: Shared) {
    const { definition, workspace, devices } = shared;
    const places = entries<Place>(definition, 'place');
    const deviceName = (id: string) => devices.find((device) => device.id === id)?.name || id;
    const moved = places.filter(([key]) => {
        const entry = workspace.entities.binding?.[key];
        return !workspace.base.place?.[key] || (!!entry && entry.state !== 'profile');
    }).length;
    return (
        <Section
            id="places"
            shared={shared}
            mods={moved}
            summary={`${counted(places.length, 'место', 'места', 'мест')}: ${places
                .map(([key, place]) => {
                    const id = String(definition.binding?.[key]?.device_id ?? '');
                    return `${place.name || key} → ${id ? deviceName(id) : 'не привязано'}`;
                })
                .join(', ')}`}
        >
            <div className="lb-row pf-place is-head">
                <span>Место</span>
                <span>Устройство</span>
                <span />
            </div>
            {places.map(([key, place]) => {
                const id = String(definition.binding?.[key]?.device_id ?? '');
                const device = devices.find((item) => item.id === id);
                const entry = workspace.entities.binding?.[key];
                const added = !workspace.base.place?.[key];
                const changed = added || (!!entry && entry.state !== 'profile');
                const was = String(workspace.base.binding?.[key]?.device_id ?? '');
                const used =
                    ['camera', 'video_stream', 'neural_slot', 'calibration', 'correction_link', 'preset', 'projection'].some((kind) =>
                        Object.values(definition[kind] ?? {}).some((body) => body.place === key),
                    ) || !!definition.surround_output?.[key];
                return (
                    <div className={`lb-row pf-place${changed ? ' is-mod' : ''}`} key={key} id={targetId('binding', key)}>
                        <span className="lb-name">
                            <b>{place.name || key}</b>
                            <span>
                                {added ? 'добавлено на машине' : 'место профиля'}: {placeModules(place.modules ?? []) || 'без модулей'}
                            </span>
                        </span>
                        <span className="pf-place-to">
                            <Icon name="chev" size={14} />
                            {id ? (
                                <>
                                    <span className={`dot${device?.status === 'online' ? ' ok' : ''}`} />
                                    <b>{device?.name || id}</b>
                                    <span className="num">{device?.ip ?? 'нет в реестре'}</span>
                                </>
                            ) : (
                                <b className="pf-muted">не привязано</b>
                            )}
                        </span>
                        {added ? (
                            <span className="pf-mod-act">
                                <span className="pf-mod">только на этой машине</span>
                                <button
                                    className="btn btn--sm btn--ghost"
                                    disabled={!!shared.passport.lock || used}
                                    data-tip={used ? 'На месте есть камеры или модули: сначала уберите их' : 'Убрать место'}
                                    aria-label="Убрать место"
                                    onClick={() => shared.onRemovePlace(key)}
                                >
                                    <Icon name="undo" size={14} />
                                </button>
                            </span>
                        ) : changed ? (
                            <span className="pf-mod-act">
                                <span className="pf-mod">по профилю «{was ? deviceName(was) : 'не привязано'}»</span>
                                <button
                                    className="btn btn--sm btn--ghost"
                                    disabled={!!shared.passport.lock}
                                    data-tip="Вернуть как в профиле"
                                    aria-label="Вернуть как в профиле"
                                    onClick={() => shared.passport.onReset('binding', key)}
                                >
                                    <Icon name="undo" size={14} />
                                </button>
                            </span>
                        ) : (
                            <span />
                        )}
                    </div>
                );
            })}
            {!places.length && <div className="lb-empty">Места не заданы в профиле</div>}
        </Section>
    );
}

function Sub({ title, hint }: { title: string; hint?: string }) {
    return (
        <div className="lb-sub">
            {title}
            {hint && <span className="lb-hint-r">{hint}</span>}
        </div>
    );
}

function Values({ values }: { values: [string, ReactNode][] }) {
    return (
        <dl className="lb-kvs">
            {values.map(([label, value]) => (
                <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value === undefined || value === null || value === '' ? '—' : value}</dd>
                </div>
            ))}
        </dl>
    );
}

const flag = (value: unknown) => (value === true ? 'Вкл.' : value === false ? 'Выкл.' : value);

function Purposes({ purposes }: { purposes: string[] }) {
    return (
        <span className="lb-purps">
            {PURPOSE_ORDER.filter((purpose) => purposes.includes(purpose)).map((purpose) => (
                <span key={purpose} className={`purp purp--${purpose}`}>
                    {PURPOSE_NAMES[purpose]}
                </span>
            ))}
        </span>
    );
}

function Cameras(shared: Shared) {
    const { definition } = shared;
    const [open, setOpen] = useState<Set<string>>(new Set());
    const toggle = (id: string) =>
        setOpen((previous) => {
            const next = new Set(previous);
            next.has(id) ? next.delete(id) : next.add(id);
            return next;
        });
    const cameras = entries<CameraSource>(definition, 'camera');
    const purposeCount = (purpose: NonNullable<CameraSource['streams'][string]['purposes']>[number]) =>
        cameras.filter(([, source]) => Object.values(source.streams ?? {}).some((stream) => stream.purposes?.includes(purpose))).length;
    const extra = [
        [purposeCount('birdview'), 'на 360'],
        [purposeCount('record'), 'с записью'],
        [purposeCount('neural'), 'с тех. зрением'],
    ].filter(([count]) => count) as [number, string][];
    return (
        <Section
            id="cameras"
            shared={shared}
            summary={[counted(cameras.length, 'камера', 'камеры', 'камер'), ...extra.map(([count, what]) => `${count} ${what}`)].join(', ')}
        >
            <div className="lb-row lb-cam is-head">
                <span>Камера</span>
                <span>Адрес</span>
                <span>Место</span>
                <span>Назначение</span>
                <span />
            </div>
            {cameras.map(([id, source]) => {
                const streams = Object.entries(source.streams ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
                const isOpen = open.has(id);
                return (
                    <div key={id} id={targetId('camera', id)}>
                        <div
                            className={`lb-row lb-cam is-click${isOpen ? ' is-open' : ''}`}
                            role="button"
                            tabIndex={0}
                            aria-expanded={isOpen}
                            onClick={() => toggle(id)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault();
                                    toggle(id);
                                }
                            }}
                        >
                            <span className="lb-name">
                                <b>{source.camera.display_name || id}</b>
                                <span>{id}</span>
                                <Newer shared={shared} kind="camera" id={id} />
                            </span>
                            <Val shared={shared} kind="camera" id={id} path="camera.ip_adress" mono>
                                {cameraAddress(source.camera)}
                            </Val>
                            <span className="lb-val">{placeName(definition, source.place)}</span>
                            <Purposes purposes={streams.flatMap(([, stream]) => stream.purposes ?? [])} />
                            <span className="lb-chev">
                                <Icon name="chev" size={14} />
                            </span>
                        </div>
                        {isOpen && (
                            <div className="lb-detail">
                                <div className="lb-sl is-head">
                                    <span>Поток</span>
                                    <span>Разрешение</span>
                                    <span>Назначение</span>
                                </div>
                                {streams.map(([key, stream], index) => (
                                    <div className="lb-sl" key={key}>
                                        <span className="n">{index === 0 ? 'Основной' : index === 1 ? 'Дополнительный' : `Поток ${index + 1}`}</span>
                                        <span className="r">{dimensions(stream.width, stream.height)}</span>
                                        <Purposes purposes={stream.purposes ?? []} />
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                );
            })}
            {!cameras.length && <div className="lb-empty">Камеры не включены в профиль</div>}
        </Section>
    );
}

function Neural(shared: Shared) {
    const { definition, workspace } = shared;
    const configs = entries<NeuralSource>(definition, 'neural_config');
    const slots = entries<SlotSource>(definition, 'neural_slot');
    const streams = entries<StreamSource>(definition, 'video_stream');
    return (
        <Section
            id="neural"
            shared={shared}
            summary={`${counted(configs.length, 'нейросеть', 'нейросети', 'нейросетей')}, ${counted(streams.length, 'видеопоток', 'видеопотока', 'видеопотоков')}, ${counted(slots.length, 'слот', 'слота', 'слотов')}`}
        >
            <Sub title="Конфигурации нейросетей" hint={String(configs.length)} />
            <div className="lb-grid2">
                {configs.map(([id, config]) => {
                    const info = workspace.assets[config._assets?.[config.model_file] ?? '']?.info;
                    return (
                        <div className="lb-mini" key={id} id={targetId('neural_config', id)}>
                            <div className="t">
                                <b>{config.name || id}</b>
                                <span className="lb-id">{id}</span>
                                <Newer shared={shared} kind="neural_config" id={id} />
                            </div>
                            <Values
                                values={[
                                    ['Модель', config.model_file],
                                    ['Вход модели', dimensions(info?.input_width, info?.input_height)],
                                    [
                                        'Порог / NMS',
                                        <>
                                            <Val shared={shared} kind="neural_config" id={id} path="thresholds.confidence" mono>
                                                {config.thresholds?.confidence !== undefined ? num(config.thresholds.confidence) : 'По умолчанию'}
                                            </Val>
                                            {' / '}
                                            <Val shared={shared} kind="neural_config" id={id} path="thresholds.nms" mono>
                                                {config.thresholds?.nms !== undefined ? num(config.thresholds.nms) : 'По умолчанию'}
                                            </Val>
                                        </>,
                                    ],
                                    [
                                        'Трекер',
                                        <Val shared={shared} kind="neural_config" id={id} path="tracker.type">
                                            {config.tracker?.type || 'Выключен'}
                                        </Val>,
                                    ],
                                ]}
                            />
                            <div className="lb-zones">
                                {(config.zones ?? []).map((zone) => (
                                    <span className="zone-tag" key={zone.id} style={{ '--z': zone.color } as never}>
                                        <i className="zone-g" />
                                        {zone.name}
                                        <span className="num lb-zone-th">{num(zone.threshold)}</span>
                                    </span>
                                ))}
                                {!config.zones?.length && <span className="muted">Зоны не заданы</span>}
                            </div>
                        </div>
                    );
                })}
            </div>
            {!configs.length && <div className="lb-empty">Конфигураций нейросетей нет</div>}
            <Sub title="Видеопотоки и слоты" hint={`${streams.length} · слотов ${slots.length}`} />
            <div className="lb-row lb-stream is-head">
                <span>Видеопоток</span>
                <span>Камеры в плитках</span>
                <span>Слоты</span>
            </div>
            {streams.map(([id, stream]) => {
                const own = slots.filter(([, slot]) => slot.stream_id === id);
                const bad = errorIndex(shared.errors, 'video_stream', id) >= 0 || own.some(([key]) => errorIndex(shared.errors, 'neural_slot', key) >= 0);
                return (
                    <div className={`lb-row lb-stream${bad ? ' is-bad' : ''}`} key={id} id={targetId('video_stream', id)}>
                        <span className="lb-name">
                            <b>{stream.name || id}</b>
                            <span>{id}</span>
                            <span className="lb-place">{placeName(definition, stream.place)}</span>
                            <Val shared={shared} kind="video_stream" id={id} path="width" mono>
                                {dimensions(stream.width, stream.height)}
                            </Val>
                        </span>
                        <span className="lb-chips">
                            {[...tileCounts(stream.tiles)].map(([camera, count]) =>
                                entity(definition, 'camera', camera) ? (
                                    <span className="lb-tile" key={camera}>
                                        <Icon name="cam" size={13} />
                                        {cameraName(definition, camera)}
                                        {count > 1 && <b className="lb-x">×{count}</b>}
                                    </span>
                                ) : (
                                    <ErrorChip key={camera} shared={shared} kind="video_stream" id={id} refTo={`camera/${camera}`} tip={`Камеры ${camera} нет в профиле · плиток: ${count}`}>
                                        {camera} · камеры нет{count > 1 ? ` ×${count}` : ''}
                                    </ErrorChip>
                                ),
                            )}
                        </span>
                        <span className="lb-slots">
                            {own.map(([key, slot]) => {
                                const config = entity<NeuralSource>(definition, 'neural_config', slot.config_id);
                                return (
                                    <span className="lb-slotline" key={key} id={targetId('neural_slot', key)}>
                                        <code>{key}</code>
                                        {config ? (
                                            config.name || slot.config_id
                                        ) : (
                                            <ErrorChip shared={shared} kind="neural_slot" id={key} refTo={`neural_config/${slot.config_id}`}>
                                                {slot.config_id} · нейросети нет
                                            </ErrorChip>
                                        )}
                                        <span className="sm">
                                            <Val shared={shared} kind="neural_slot" id={key} path="fps" mono>
                                                {slot.fps} кадр/с
                                            </Val>
                                            {' · глубина '}
                                            {slot.depth}
                                        </span>
                                    </span>
                                );
                            })}
                            {!own.length && <span className="muted">Нет слотов</span>}
                        </span>
                    </div>
                );
            })}
            {!streams.length && <div className="lb-empty">Видеопотоки не заданы</div>}
        </Section>
    );
}

function rect(value?: number[]): Rect | null {
    return value?.length === 4 && value.every(Number.isFinite) && value[2] > 0 && value[3] > 0
        ? { x: value[0], y: value[1], w: value[2], h: value[3] }
        : null;
}

function Projection({ id, source, shared }: { id: string; source: ProjectionSource; shared: Shared }) {
    const { definition } = shared;
    const [selected, setSelected] = useState('');
    const output = entity<OutputSource>(definition, 'surround_output', source.place);
    const config = output?.configs?.[id];
    const detail: LinkerExportDetail = {
        id,
        name: source.name || id,
        canvas: { width: source.width, height: source.height },
        rotation: source.rotation === 90 || source.rotation === 180 || source.rotation === 270 ? source.rotation : 0,
        places: Object.entries(source.cameras ?? {}).map(([key, camera]) => ({
            key,
            name: camera.name || key,
            rect: rect(camera.region),
            cameraId: config?.cameras?.[key] || camera.camera_id || null,
        })),
        images: (source.images ?? []).flatMap((image) => {
            const box = rect(image.rect);
            return box ? [{ name: image.name, rect: box }] : [];
        }),
        machineRect: rect(source.machine?.rect),
    };
    const geometry = buildGeometry(detail);
    const fontSize = geometry ? Math.max(geometry.view.width, geometry.view.height) * 0.025 : 12;
    return (
        <div id={targetId('projection', id)}>
            <Sub title={`Схема «${source.name || id}»`} hint={`${id} · ${output?.active === id ? 'выбрана для вывода' : 'сохранённая схема'}`} />
            <div className="lb-s360">
                <div className="lb-plan-wrap">
                    {geometry?.tiles.length ? (
                        <svg className="lb-plan" viewBox={`0 0 ${geometry.view.width} ${geometry.view.height}`} role="group" aria-label={`Схема камер ${source.name || id}`}>
                            {geometry.tiles.map((tile, index) => (
                                <g
                                    key={tile.key}
                                    className={`lb-plan-area${selected === tile.key ? ' is-selected' : ''}`}
                                    role="button"
                                    tabIndex={0}
                                    aria-label={`Позиция ${index + 1}: ${tile.name}`}
                                    aria-pressed={selected === tile.key}
                                    onClick={() => setSelected(tile.key)}
                                    onKeyDown={(event) => {
                                        if (event.key === 'Enter' || event.key === ' ') {
                                            event.preventDefault();
                                            setSelected(tile.key);
                                        }
                                    }}
                                >
                                    <polygon points={tile.poly.map((point) => `${point.x},${point.y}`).join(' ')} />
                                    <text x={tile.center.x} y={tile.center.y} textAnchor="middle" fontSize={fontSize}>
                                        {index + 1}
                                    </text>
                                </g>
                            ))}
                            {geometry.machine && (
                                <rect className="lb-plan-machine" x={geometry.machine.x} y={geometry.machine.y} width={geometry.machine.w} height={geometry.machine.h} rx={fontSize * 0.25} />
                            )}
                            {geometry.overlays.map((overlay, index) => (
                                <rect className="lb-plan-overlay" key={index} x={overlay.rect.x} y={overlay.rect.y} width={overlay.rect.w} height={overlay.rect.h} data-tip={overlay.name} />
                            ))}
                            {geometry.icons.map((icon) => (
                                <g key={icon.key} transform={`translate(${icon.x} ${icon.y}) rotate(${icon.angleDeg}) scale(${fontSize / 18})`} className="lb-plan-camera">
                                    <path d="M-8-6H5V6H-8ZM5-3 12-7V7L5 3Z" />
                                </g>
                            ))}
                        </svg>
                    ) : (
                        <div className="lb-empty">Геометрия схемы не сохранена</div>
                    )}
                    {!!geometry?.missing.length && <span className="muted">Без области: {geometry.missing.join(', ')}</span>}
                </div>
                <div>
                    {detail.places.map((place, index) => {
                        const link = place.cameraId ? definition.correction_link?.[place.cameraId] : undefined;
                        const lost = !!link?.config && !definition.calibration?.[String(link.config)];
                        return (
                            <div
                                key={place.key}
                                className={`lb-pos${selected === place.key ? ' is-selected' : ''}${lost ? ' is-bad' : ''}`}
                                id={place.cameraId ? targetId('correction_link', place.cameraId) : undefined}
                            >
                                <button className="p" onClick={() => setSelected(place.key)} aria-pressed={selected === place.key} aria-label={`Позиция ${index + 1}`}>
                                    {index + 1}
                                </button>
                                <span className="lb-name">
                                    <b>{place.name}</b>
                                    <span>{place.cameraId ? cameraName(definition, place.cameraId) : 'Камера не назначена'}</span>
                                </span>
                                {lost && place.cameraId ? (
                                    <ErrorChip shared={shared} kind="correction_link" id={place.cameraId}>
                                        {String(link!.config)} · калибровки нет
                                    </ErrorChip>
                                ) : (
                                    <span className="lb-val num">{link?.config ? String(link.config) : '—'}</span>
                                )}
                            </div>
                        );
                    })}
                </div>
            </div>
            <div className="lb-outs">
                {(['top', 'surround'] as const)
                    .filter((mode) => mode === 'top' || config?.dual_output || source.surround)
                    .map((mode) => (
                        <div className="lb-out" key={mode}>
                            <Icon name={mode === 'top' ? 'grid' : '360'} size={20} />
                            <span>
                                <b>{mode === 'top' ? 'Вид сверху' : 'Объёмный вид'}</b>
                                <span>
                                    {dimensions(source[mode]?.resolution?.width || config?.width, source[mode]?.resolution?.height || config?.height)} · {config?.fps ?? '—'} кадр/с
                                </span>
                            </span>
                        </div>
                    ))}
            </div>
        </div>
    );
}

function Surround(shared: Shared) {
    const { definition } = shared;
    const projections = entries<ProjectionSource>(definition, 'projection');
    if (!projections.length && !Object.keys(definition.calibration ?? {}).length && !Object.keys(definition.preset ?? {}).length)
        return null;
    return (
        <Section
            id="surround"
            shared={shared}
            summary={[
                projections.length === 1
                    ? `Схема «${projections[0][1].name || projections[0][0]}», ${counted(Object.keys(projections[0][1].cameras ?? {}).length, 'камера', 'камеры', 'камер')}`
                    : counted(projections.length, 'схема', 'схемы', 'схем'),
                counted(Object.keys(definition.calibration ?? {}).length, 'калибровка', 'калибровки', 'калибровок'),
            ].join(', ')}
        >
            {projections.map(([id, source]) => (
                <Projection key={id} id={id} source={source} shared={shared} />
            ))}
            {!projections.length && <div className="lb-empty">Схемы вывода не сохранены</div>}
            <Sub title="Калибровки" hint={String(Object.keys(definition.calibration ?? {}).length)} />
            <div className="lb-row lb-calib is-head">
                <span>Калибровка</span>
                <span>Разрешение</span>
                <span>Камеры</span>
            </div>
            {entries<{ place: string; width?: number; height?: number }>(definition, 'calibration').map(([id, source]) => (
                <div className="lb-row lb-calib" key={id} id={targetId('calibration', id)}>
                    <span className="lb-name">
                        <b>{id}</b>
                        <span>{placeName(definition, source.place)}</span>
                    </span>
                    <span className="lb-val num">{dimensions(source.width, source.height)}</span>
                    <span className="lb-val">
                        {entries<{ config: string }>(definition, 'correction_link')
                            .filter(([, link]) => link.config === id)
                            .map(([camera]) => cameraName(definition, camera))
                            .join(', ') || 'Не назначена'}
                    </span>
                </div>
            ))}
            {!!Object.keys(definition.preset ?? {}).length && (
                <div className="lb-pad">
                    <Values values={[['Пресеты', Object.keys(definition.preset).join(', ')]]} />
                </div>
            )}
        </Section>
    );
}

function Master(shared: Shared) {
    const { definition, workspace } = shared;
    const { id: integration, settings: rules } = profileRules(workspace, definition);
    const values: [string, ReactNode][] = [];
    if (rules?.stitch)
        values.push(['Пауза объединения', `${num(rules.stitch.gap_s)} с`], ['Смещение трека', `${num(rules.stitch.distance)} px`]);
    for (const channel of ['websocket', 'can'] as const) {
        const filter = rules?.[channel];
        if (!filter) continue;
        const name = channel === 'can' ? 'CAN' : 'WebSocket';
        values.push([
            `${name}: передача`,
            `${flag(filter.enabled)}, ${filter.classes_all ? 'все классы' : `классов: ${filter.classes.length}`}`,
        ]);
    }
    if (rules?.websocket) values.push(['WebSocket: срок', `${num(rules.websocket.late_s)} с`]);
    if (rules?.modbus) {
        const m = rules.modbus;
        values.push(['Modbus: запись', `${flag(m.enabled)}, ${m.period_s !== undefined ? `повтор ${num(m.period_s)} с` : `срок ${num(m.ceiling_s ?? 0)} с`}`]);
    }
    const rows = tableCameraCount(rules?.table);
    const channels = (['websocket', 'can'] as const).filter((channel) => rules?.[channel]?.enabled).map((channel) => (channel === 'can' ? 'CAN' : 'WebSocket'));
    return (
        <Section
            id="master"
            shared={shared}
            summary={
                !rules
                    ? 'Правила не сохранены'
                    : [
                          rules.stitch ? `объединение треков через ${num(rules.stitch.gap_s)} с` : '',
                          channels.length ? `передача по ${channels.join(' и ')}` : 'передача выключена',
                      ]
                          .filter(Boolean)
                          .join(', ')
                          .replace(/^./, (first) => first.toUpperCase())
            }
        >
            <div className="lb-pad">
                <Values values={values} />
                {rules && (
                    <div className="lb-kvs-row" id={targetId('rules', integration)}>
                        <dt>Таблица камер</dt>
                        <dd>
                            {rows} {rows === 1 ? 'строка' : 'строк'}
                            <ErrorChip shared={shared} kind="rules" id={integration}>
                                Ссылка на несуществующую камеру
                            </ErrorChip>
                        </dd>
                    </div>
                )}
                {!rules && <span className="muted">Настройки правил не сохранены, мастер обнаружений недоступен</span>}
            </div>
        </Section>
    );
}

const MODULE_NAMES: Record<string, string> = { websocket: 'WebSocket', can: 'CAN', modbus: 'Modbus RTU' };
const MODULE_FIELDS: Record<string, string> = {
    host: 'Адрес',
    port: 'Порт',
    target: 'Путь',
    iface: 'Интерфейс',
    device: 'Устройство',
    bitrate: 'Скорость CAN',
    baud: 'Скорость RS-485',
    parity: 'Чётность',
    slave: 'Адрес ведомого',
};

function Gateway(shared: Shared) {
    const integration = String(shared.definition.machine?.settings?.active_integration ?? '');
    const modules = entity<{ modules: Record<string, Record<string, unknown>> }>(shared.definition, 'integration', integration)?.modules;
    if (!modules) return null;
    return (
        <Section
            id="gateway"
            shared={shared}
            summary={(() => {
                const on = Object.entries(modules).filter(([, source]) => source.enabled !== false).map(([id]) => MODULE_NAMES[id] || id);
                return on.length ? `${on.join(' и ')} ${on.length === 1 ? 'включён' : 'включены'}` : 'Каналы выключены';
            })()}
        >
            <div className="lb-mods">
                {Object.entries(modules).map(([id, source]) => (
                    <div className="lb-mini" key={id}>
                        <div className="t">
                            <Icon name={id === 'websocket' ? 'link' : 'bus'} size={16} />
                            <b>{MODULE_NAMES[id] || id}</b>
                            <span className={`tag ${source.enabled === false ? '' : 'is-ok'}`}>{source.enabled === false ? 'Выключен' : 'Включён'}</span>
                        </div>
                        <Values
                            values={Object.entries(source)
                                .filter(([key]) => key !== 'enabled' && !/password|token|secret/i.test(key))
                                .map(([key, value]): [string, ReactNode] => [MODULE_FIELDS[key] || key, <span className="num" key={key}>{printable(value)}</span>])}
                        />
                    </div>
                ))}
            </div>
        </Section>
    );
}

function Display({ shared, timeSource }: { shared: Shared; timeSource?: string }) {
    const { definition } = shared;
    const surroundSources = new Set<string>();
    const names = Object.fromEntries(
        entries<CameraSource>(definition, 'camera').map(([id, source]) => [id, source.camera.display_name || id]),
    );
    for (const [, output] of entries<OutputSource>(definition, 'surround_output'))
        for (const [id, config] of Object.entries(output.configs ?? {}))
            if (config.stream_id) {
                names[config.stream_id] = config.stream_name || id;
                surroundSources.add(config.stream_id);
            }
    const layouts = entries<ProfileLayout>(definition, 'layout');
    return (
        <Section
            id="display"
            shared={shared}
            summary={`${counted(layouts.length, 'отображение', 'отображения', 'отображений')}, ${timeSource ? timeSource.replace(/^./, (first) => first.toLowerCase()) : 'время определяется при запуске'}`}
        >
            <div className="lb-layouts">
                {layouts.map(([id, saved]) => {
                    const layout = layoutFromSaved(saved);
                    return (
                        <div className="lb-layout-item" key={id} id={targetId('layout', id)}>
                            <div className="lb-layout-heading">
                                <b>{saved.name || id}</b>
                                <span className="tag">{presetOf(layout.grid) || `${layout.grid.cols} × ${layout.grid.rows}`}</span>
                            </div>
                            <div
                                className="lb-layout-preview"
                                role="img"
                                aria-label={`Раскладка ${saved.name || id}`}
                                style={{ gridTemplateColumns: `repeat(${layout.grid.cols}, 1fr)`, gridTemplateRows: `repeat(${layout.grid.rows}, 1fr)` }}
                            >
                                {layout.grid.cells.map((cell, index) => {
                                    const source = layout.cells[cell.id];
                                    const lost = !!source && errorIndex(shared.errors, 'layout', id, `camera/${source}`) >= 0;
                                    return (
                                        <div
                                            key={cell.id}
                                            className={lost ? 'is-bad' : surroundSources.has(source) ? 'is-surround' : ''}
                                            style={{ gridArea: `${cell.row + 1} / ${cell.col + 1} / span ${cell.rowSpan} / span ${cell.colSpan}` }}
                                        >
                                            {index + 1}
                                        </div>
                                    );
                                })}
                            </div>
                            <ul className="lb-layout-sources">
                                {layout.grid.cells.map((cell, index) => {
                                    const source = layout.cells[cell.id];
                                    const lost = !!source && errorIndex(shared.errors, 'layout', id, `camera/${source}`) >= 0;
                                    return (
                                        <li key={cell.id} className={lost ? 'is-bad' : ''}>
                                            <span>{index + 1}</span>
                                            {lost ? (
                                                <ErrorChip shared={shared} kind="layout" id={id} refTo={`camera/${source}`} tip={`Камеры ${source} нет в профиле`}>
                                                    {source} · камеры нет
                                                </ErrorChip>
                                            ) : (
                                                <span className={`lb-src${source ? '' : ' is-empty'}`} data-tip={names[source] || undefined}>
                                                    {names[source] || source || 'Не назначено'}
                                                </span>
                                            )}
                                        </li>
                                    );
                                })}
                            </ul>
                        </div>
                    );
                })}
                {!layouts.length && <div className="lb-empty">Раскладки не сохранены</div>}
            </div>
            <div className="lb-time">
                <div>
                    <span>Часовой пояс профиля</span>
                    <b className="num">{timezoneLabel(Number(definition.machine?.settings?.tz_offset_min ?? 180))}</b>
                </div>
                <div>
                    <span>Источник времени</span>
                    <b>{timeSource || 'Определяется при запуске'}</b>
                </div>
            </div>
        </Section>
    );
}

export function ProfileOverview({
    workspace,
    definition,
    timeSource,
    errors,
    diffs,
    passport,
    onRemovePlace,
    devices,
    open,
    onToggle,
    hero,
    notices,
    onError,
    skeleton,
}: {
    workspace: Workspace;
    definition: Definition;
    timeSource?: string;
    errors: BrokenItem[];
    diffs: PassportDifference[];
    passport: PassportActions;
    onRemovePlace: (key: string) => void;
    devices: Device[];
    open: Set<SectionId>;
    onToggle: (id: SectionId) => void;
    hero: ReactNode;
    notices: ReactNode;
    onError: (index: number) => void;
    // Смена профиля: строки — скелеты, затем по одной возвращаются
    skeleton?: 'on' | 'reveal';
}) {
    const shared: Shared = { workspace, definition, errors, onError, diffs, passport, onRemovePlace, devices, open, onToggle };
    const hasSurround = !!Object.keys(definition.projection ?? {}).length || !!Object.keys(definition.calibration ?? {}).length || !!Object.keys(definition.preset ?? {}).length;
    return (
        <div className="pf-ov">
            {notices}
            {hero}
            {/* Ключ профиля — у строк: карточка над ними при смене профиля не пересоздаётся */}
            <div className={`pf-acc${skeleton === 'on' ? ' is-skel' : skeleton === 'reveal' ? ' is-reveal' : ''}`} key={workspace.profile.id} aria-busy={skeleton === 'on'}>
                <Places {...shared} />
                <Cameras {...shared} />
                <Neural {...shared} />
                {hasSurround && <Surround {...shared} />}
                <Master {...shared} />
                <Gateway {...shared} />
                <Display shared={shared} timeSource={timeSource} />
            </div>
        </div>
    );
}
