import type { IconName } from '../../app/Icons';
import { sameJson } from '../../utils/same-json';
import { effectiveDefinition, type CameraSource, type Definition, type NeuralSource, type Source, type Workspace } from './library-api';

export type SectionId = 'places' | 'cameras' | 'neural' | 'surround' | 'master' | 'gateway' | 'display';

export const PROFILE_SECTIONS: { id: SectionId; name: string; icon: IconName }[] = [
    { id: 'places', name: 'Устройства', icon: 'dev' },
    { id: 'cameras', name: 'Камеры', icon: 'cam' },
    { id: 'neural', name: 'Техническое зрение', icon: 'eye' },
    { id: 'surround', name: 'Система 360', icon: '360' },
    { id: 'master', name: 'Мастер обнаружений', icon: 'layers' },
    { id: 'gateway', name: 'АС КРСПС', icon: 'gate' },
    { id: 'display', name: 'Отображение и время', icon: 'grid' },
];

export const sectionName = (id: SectionId) => PROFILE_SECTIONS.find((section) => section.id === id)?.name ?? id;

export const readPath = (source: unknown, path: string): unknown =>
    path
        .split('.')
        .reduce<unknown>(
            (value, key) => (value && typeof value === 'object' ? (value as Source)[key] : undefined),
            source,
        );

// Значение в выбранной версии, если после неё поле изменили; null — как в версии
export function changedFrom(workspace: Workspace, kind: string, key: string, path: string): { was: unknown } | null {
    const entry = workspace.entities[kind]?.[key];
    const base = workspace.base[kind]?.[key];
    if (!entry || entry.state === 'profile' || !base) return null;
    const was = readPath(base, path);
    return sameJson(was, readPath(entry.body, path)) ? null : { was };
}

export const FIELD_LABELS: Record<string, string> = {
    ip_adress: 'IP-адрес',
    port: 'Порт RTSP',
    width: 'Ширина',
    height: 'Высота',
    fps: 'Частота, кадр/с',
    confidence: 'Порог уверенности',
    nms: 'Порог NMS',
    type: 'Тип трекера',
    tz_offset_min: 'Часовой пояс, мин',
    name: 'Название',
    series: 'Тип машины',
    serial: 'Номер машины',
    imei: 'IMEI КРСПС',
    inventory: 'Инвентарный номер',
    location: 'Место эксплуатации',
    device_id: 'Устройство',
    depth: 'Глубина слота',
};

// Служебные поля сущности: в таблице отличий не показываются, пока есть содержательные
export const isServiceField = (path: string) => path.split('.').pop() === 'timestamp';

export function paramLabel(path: string): string {
    const known = FIELD_LABELS[path.split('.').pop() ?? ''];
    if (known) return known;
    const cell = /^activeCells\.(\d+)$/.exec(path);
    if (cell) return `Источник ячейки ${Number(cell[1]) + 1}`;
    // Элемент списка — по номеру с единицы
    return path
        .split('.')
        .map((part) => (/^\d+$/.test(part) ? `№${Number(part) + 1}` : part))
        .join(' › ');
}

export const printable = (value: unknown, path = ''): string =>
    /password|secret|token/i.test(path)
        ? '••••••'
        : value === undefined
          ? '—'
          : value === null
            ? 'Выключено'
            : typeof value === 'boolean'
              ? value
                  ? 'Вкл.'
                  : 'Выкл.'
              : Array.isArray(value) && value.every((item) => item === null || typeof item !== 'object')
                ? value.length
                    ? value.map(String).join(', ')
                    : 'пусто'
                : typeof value === 'object'
                  ? JSON.stringify(value)
                  : String(value);

export interface ProfileChange {
    kind: string;
    key: string;
    name: string;
}

export const KIND_LABELS: Record<string, string> = {
    camera: 'Камера',
    video_stream: 'Видеопоток',
    neural_config: 'Нейроконфигурация',
    neural_slot: 'Слот',
    surround_output: 'Вывод 360',
    projection: 'Рендер 360',
    rules: 'Словари и соответствия мастера',
    camera_layout: 'Раскладка камер',
    integration: 'АС КРСПС',
    layout: 'Раскладка',
    machine: 'Машина',
    calibration: 'Калибровка',
    correction_link: 'Связь калибровки',
    preset: 'Пресет 360',
    place: 'Устройство',
};

export function entityName(definition: Definition, kind: string, key: string): string {
    const body = definition[kind]?.[key];
    if (!body) return key;
    if (kind === 'camera') return (body as unknown as CameraSource).camera?.display_name || key;
    if (kind === 'neural_config') return (body as unknown as NeuralSource).name || key;
    return String(body.name || key);
}

// Изменения рабочего состояния после выбранной версии: по ним метки «изменено с vN» и окно «Сохранить версию»
export function profileChanges(workspace: Workspace): ProfileChange[] {
    const result: ProfileChange[] = [];
    const definition = effectiveDefinition(workspace);
    for (const [kind, items] of Object.entries(workspace.entities))
        for (const [key, entry] of Object.entries(items))
            if (entry.state !== 'profile') result.push({ kind, key, name: entityName(definition, kind, key) });
    for (const removed of workspace.removed)
        result.push({ kind: removed.kind, key: removed.key, name: entityName(workspace.base, removed.kind, removed.key) });
    return result;
}

// Изменения по разделам обзора, в порядке разделов
export function changedSections(changes: ProfileChange[]): { section: SectionId; items: ProfileChange[] }[] {
    return PROFILE_SECTIONS.map((section) => ({ section: section.id, items: changes.filter((item) => SECTION_OF[item.kind] === section.id) })).filter(
        (group) => group.items.length,
    );
}

export interface BrokenItem {
    section: SectionId;
    target: string;
    title: string;
    id: string;
    field: string;
    miss: string;
    module?: { label: string; to: string };
}

// Раздел обзора, где показывается сущность и её отличия от профиля
export const SECTION_OF: Record<string, SectionId> = {
    place: 'places',
    camera: 'cameras',
    video_stream: 'neural',
    neural_slot: 'neural',
    neural_config: 'neural',
    calibration: 'surround',
    correction_link: 'surround',
    preset: 'surround',
    projection: 'surround',
    surround_output: 'surround',
    rules: 'master',
    camera_layout: 'master',
    integration: 'gateway',
    machine: 'gateway',
    layout: 'display',
};

const MODULE_OF: Record<string, { label: string; to: string }> = {
    camera: { label: 'Камеры', to: '/cameras' },
    video_stream: { label: 'Техническое зрение', to: '/neural' },
    neural_slot: { label: 'Техническое зрение', to: '/neural' },
    neural_config: { label: 'Техническое зрение', to: '/neural' },
    calibration: { label: 'Система 360', to: '/surround' },
    correction_link: { label: 'Система 360', to: '/surround' },
    preset: { label: 'Система 360', to: '/surround' },
    projection: { label: 'Система 360', to: '/surround' },
    surround_output: { label: 'Система 360', to: '/surround' },
    layout: { label: 'Отображение', to: '/live' },
    integration: { label: 'АС КРСПС', to: '/krsps' },
};

function fieldLabel(field: string): string {
    if (field === 'tiles.camera') return 'Камера в плитке видеопотока';
    if (field === 'stream_id') return 'Видеопоток слота';
    if (field === 'config_id') return 'Нейроконфигурация слота';
    if (field === 'preset') return 'Пресет проекции';
    if (field === 'place' || field === 'key') return 'Устройство';
    if (field === 'table.cameras') return 'Камера в таблице соответствий';
    if (field === 'table.devices') return 'Место устройства Стража';
    if (field.startsWith('table.')) return 'Нейроконфигурация в таблице соответствий';
    if (field.startsWith('activeCells')) return `Ячейка ${field.split('.')[1] ?? ''} раскладки`.trim();
    if (field.startsWith('zones')) return 'Зона видеопотока';
    if (field.includes('calibration')) return 'Калибровка камеры';
    if (field.includes('camera')) return 'Камера схемы';
    if (field === 'config') return 'Калибровка связи';
    if (field === 'active_integration') return 'Активная интеграция';
    return field;
}

export function describeBroken(broken: Workspace['broken'], definition: Definition): BrokenItem[] {
    return broken.map((item) => ({
        section: SECTION_OF[item.kind] ?? 'cameras',
        target: `tgt-${item.kind}-${item.key}`,
        title: `${KIND_LABELS[item.kind] ?? item.kind} «${entityName(definition, item.kind, item.key)}»`,
        id: item.key,
        field: fieldLabel(item.field),
        miss: item.ref,
        module: MODULE_OF[item.kind],
    }));
}

// Ссылки сущности на несуществующие данные: id для подсветки строки
export const targetId = (kind: string, key: string) => `tgt-${kind}-${key}`;
