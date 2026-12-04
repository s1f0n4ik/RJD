import type { ModelDesc, ModelPackage, NeuralConfig } from '../../features/neural/api/types';
import { isSegModel, modelDate, modelSize, plural } from './model-desc';

// Сверка структуры при замене весов: те же признаки, по которым сервер парка различает замену «только весов» —
// задача, раскладка выходов, вход, классы по номерам и названиям. Дата версии показывается, но структурой не считается

export type RowState = 'eq' | 'ne' | 'unknown' | 'info';

export interface CheckRow {
    label: string;
    now: string;
    next: string;
    state: RowState;
}

// Класс конфигурации, который новая модель называет иначе, добавляет или убирает
export interface ClassChange {
    id: string;
    was?: string;
    next?: string;
}

export type Verdict = 'same' | 'diff' | 'unknown';

export interface StructureCheck {
    verdict: Verdict;
    rows: CheckRow[];
    /** Расхождений среди признаков структуры */
    diffs: number;
    changes: ClassChange[];
    /** Номера без изменений — одним чипом */
    kept: string[];
    /** Почему структуру не сверить */
    reason: string;
}

const taskLabel = (seg: boolean) => (seg ? 'сегментация' : 'детекция');

// Раскладка выходов ключом манифеста: из .rjdm — SPLIT_LEVELS, плата описывает словами («split levels with masks … + proto»)
export function layoutKey(layout: string): string {
    const text = layout.toLowerCase();
    if (/^(single|split_levels)(_seg)?$/.test(text)) return text;
    const split = text.includes('split');
    const seg = text.includes('mask');
    if (!split && !text.includes('single')) return text;
    return `${split ? 'split_levels' : 'single'}${seg ? '_seg' : ''}`;
}
const byId = (a: string, b: string) => Number(a) - Number(b) || a.localeCompare(b);

export function checkStructure(cfg: NeuralConfig, now: ModelDesc | null, nowPkg: ModelPackage | undefined, next: ModelPackage | undefined): StructureCheck {
    const row = (label: string, a: string | null, b: string | null): CheckRow => ({
        label, now: a ?? '—', next: b ?? '—', state: a == null || b == null ? 'unknown' : a === b ? 'eq' : 'ne',
    });
    const own = Object.keys(cfg.classes).sort(byId);
    const ids = next ? Object.keys(next.classes).sort(byId) : [];
    const changes: ClassChange[] = [];
    const kept: string[] = [];
    if (next) {
        for (const id of [...new Set([...own, ...ids])].sort(byId)) {
            const was = cfg.classes[id]?.name;
            const name = next.classes[id]?.name;
            if (was != null && was === name) kept.push(id);
            else changes.push({ id, was, next: name });
        }
    }
    const described = own.length ? `${own.length} ${plural(own.length, 'название', 'названия', 'названий')}` : 'не описаны';
    const rows: CheckRow[] = [
        row('Задача', now ? taskLabel(isSegModel(now)) : null, next ? taskLabel(next.task === 'segment') : null),
        row('Раскладка выходов', now ? layoutKey(now.layout) : null, next ? next.output_layout : null),
        row('Вход', now ? modelSize(now) : null, next ? `${next.input_width}×${next.input_height}` : null),
        row('Классов в модели', now ? String(now.class_count) : null, next ? String(next.class_count) : null),
        {
            label: 'Классы по номерам',
            now: described,
            next: !next ? '—' : !changes.length ? 'те же' : own.length ? `совпадают ${kept.length} из ${own.length}` : `${ids.length} в модели`,
            state: !next ? 'unknown' : changes.length ? 'ne' : 'eq',
        },
        { label: 'Версия модели', now: modelDate(nowPkg?.version_date ?? now?.version_date) || '—', next: modelDate(next?.version_date) || '—', state: 'info' },
    ];
    const diffs = rows.filter(r => r.state === 'ne').length;
    const unknown = rows.some(r => r.state === 'unknown');
    const reason = !next ? 'файл .rknn не описывает себя' : unknown ? 'параметры нынешней модели неизвестны: она ещё не работала в слоте' : '';
    return { verdict: diffs ? 'diff' : unknown ? 'unknown' : 'same', rows, diffs, changes, kept, reason };
}

export interface Effect {
    text: string;
    warn?: boolean;
}

// Что изменится после замены: зоны из классов, вход и полотно потоков слотов, описание классов
export function effectsOf(cfg: NeuralConfig, check: StructureCheck, next: ModelPackage | undefined, now: ModelDesc | null, slots: number, where: string): Effect[] {
    const effects: Effect[] = [];
    const inSlots = slots ? ` (${where})` : '';
    if (!next) {
        const n = Object.keys(cfg.classes).length;
        effects.push({ text: `Плата прочтёт модель, когда слот запустится. Если классов окажется не ${n}, список конфигураций и паспорт модели подсветят расхождение` });
        effects.push({ text: 'Описание классов, зоны и пороги останутся ваши' });
        return effects;
    }
    if (check.verdict === 'same') {
        effects.push({ text: 'Классы, суперклассы, зоны, пороги и трекер останутся как есть' });
        effects.push({ text: slots ? `Слоты${inSlots} загрузят новые веса после сохранения` : 'Конфигурация не стоит в слотах: веса уйдут на платы, когда она встанет в слот' });
        return effects;
    }
    // Зона из класса — маска этого класса на каждом кадре: у модели без масок она не работает
    for (const zone of cfg.zones ?? []) {
        if (zone.class == null) continue;
        const was = cfg.classes[zone.class]?.name || `класс ${zone.class}`;
        const name = next.classes[zone.class]?.name;
        if (next.task !== 'segment') {
            effects.push({ warn: true, text: `Зона «${zone.name}» задана маской класса ${zone.class} «${was}», а у новой модели масок нет — зона перестанет работать` });
        } else if (name == null) {
            effects.push({ warn: true, text: `Зона «${zone.name}» задана маской класса ${zone.class} «${was}»: в новой модели такого номера нет — с классами модели зона снова будет рисоваться в потоках` });
        } else if (name !== cfg.classes[zone.class]?.name) {
            effects.push({ warn: true, text: `Зона «${zone.name}» задана маской класса ${zone.class}: был «${was}», с классами из модели станет «${name}»` });
        }
    }
    const size = `${next.input_width}×${next.input_height}`;
    if (now && modelSize(now) !== size) {
        effects.push({ text: slots ? `Вход модели станет ${size} — полотно потоков в её слотах${inSlots} нужно привести к нему в «Видеопотоках»` : `Вход модели станет ${size}` });
    }
    const own = Object.keys(cfg.classes).length;
    if (own && own < next.class_count) {
        effects.push({ text: `Если оставить свои классы, описано будет ${own} из ${next.class_count}: у остальных классов модели не будет названий и цветов` });
    } else if (own > next.class_count) {
        effects.push({ text: `Если оставить свои классы, описанных будет ${own}, а в модели ${next.class_count}: лишние номера модель не выдаёт` });
    }
    return effects;
}
