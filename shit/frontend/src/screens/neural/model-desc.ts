import type { ModelDesc, ModelPackage, NeuralConfig, ZoneDef } from '../../features/neural/api/types';

// Подписи описания модели и каталога зон для экранов техзрения

export const plural = (n: number, one: string, few: string, many: string) => {
    const m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
};

export const modelSize = (m: ModelDesc) => `${m.input_width}×${m.input_height}`;
export const modelQuant = (m: ModelDesc) => (m.quantized ? 'int8' : 'fp16');
// Раскладка — имя из манифеста (SINGLE_SEG) или описание платы («… with masks …»)
export const isSegModel = (m: ModelDesc) => m.layout.endsWith('_SEG') || /mask/i.test(m.layout);
export const modelTask = (m: ModelDesc) => (isSegModel(m) ? 'сегментация' : 'детекция');
export const modelStem = (m: ModelDesc) => m.file.replace(/\.(rknn|rjdm)$/i, '');
export const modelClasses = (n: number) => `${n} ${plural(n, 'класс', 'класса', 'классов')}`;
// Версия модели — дата ГГГГ-ММ-ДД из .rjdm, оператору — ДД.ММ.ГГГГ; у модели без даты — пусто
export const modelDate = (iso?: string) => (iso ? iso.split('-').reverse().join('.') : '');
export const modelMb = (m: ModelDesc) => `${(m.weight_bytes / (1 << 20)).toFixed(1).replace('.', ',')} МБ`;

/** Описание относится к выбранному файлу модели */
export const modelOf = (m: ModelDesc | null | undefined, modelPath: string): ModelDesc | null =>
    m && m.file === (modelPath.split('/').pop() ?? '') ? m : null;

/** Описание из манифеста в виде описания устройства: до сохранения конфигурации устройство модель не читало */
export const modelOfPackage = (p: ModelPackage, modelPath: string): ModelDesc => ({
    file: modelPath.split('/').pop() ?? '',
    input_width: p.input_width,
    input_height: p.input_height,
    class_count: p.class_count,
    layout: p.output_layout.toUpperCase(),
    quantized: p.quantized,
    weight_bytes: p.weight_bytes,
});

export const zoneCount = (n: number) => (n ? `${n} ${plural(n, 'зона', 'зоны', 'зон')}` : 'зон нет');

/** Зона задана классом модели: в видеопотоках её не рисуют */
export const isClassZone = (z: ZoneDef) => z.class != null;

// Зона без класса: ключа нет совсем, мастер принимает только существующий класс
export const withoutClass = ({ class: _, ...zone }: ZoneDef): ZoneDef => zone;

// Класс удалили или его унесла новая модель — зона снова рисуется в потоках
export const dropLostZoneClasses = (cfg: NeuralConfig): NeuralConfig =>
    cfg.zones?.some(z => z.class != null && !(z.class in cfg.classes))
        ? { ...cfg, zones: cfg.zones.map(z => (z.class != null && !(z.class in cfg.classes) ? withoutClass(z) : z)) }
        : cfg;

/** Зона каталога для редактора потока: у зоны из класса — имя класса для подсказки */
export type CatalogZone = ZoneDef & { className?: string };

export const catalogOf = (cfg: NeuralConfig): CatalogZone[] =>
    (cfg.zones ?? []).map(z => (z.class != null ? { ...z, className: cfg.classes[z.class]?.name || `класс ${z.class}` } : z));

/** Место зоны в каталоге с 1; 0 — зоны нет в каталоге */
export const zoneRank = (zones: ZoneDef[], id: number) => zones.findIndex(z => z.id === id) + 1;
