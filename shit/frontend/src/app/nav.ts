import type { IconName } from './Icons';
import { sectionLabel } from '../screens/krsps/sections';
import { SURROUND_SECTIONS, surroundSectionLabel } from '../screens/surround/sections';
import { NEURAL_SECTIONS, neuralSectionLabel } from '../screens/neural/sections';
import { CONFIG_SECTIONS, configSectionLabel } from '../screens/configurations/sections';
import { SETTINGS_SECTIONS, settingsSectionLabel } from '../screens/settings/sections';

/**
 * Разделы оболочки.
 *
 * admin:true — раздел (или подраздел) только для администратора: наблюдатель
 * его не видит ни в рельсе, ни на главной, а прямой адрес уводит на главную.
 * Фильтрация — в role.ts.
 */
export interface NavSubItem {
    to: string;
    label: string;
    /** Номер шага: подразделы — реальная последовательность настройки */
    n: string;
    admin?: boolean;
}

export interface NavItem {
    to: string;
    label: string;
    icon: IconName;
    admin?: boolean;
    /** Модуль устройства: раздел виден, только пока такой модуль есть в системе */
    module?: 'birdview' | 'neural' | 'krsps';
    /** Группа в рельсе: подпись встаёт перед первым пунктом группы */
    group?: string;
    /** Подпись на плитке главной, как в макете */
    desc?: string;
    /** Подсписок в рельсе, виден только в активном разделе */
    sub?: NavSubItem[];
    /** Раздел работает с данными профиля: без выбранного профиля скрыт */
    profile?: boolean;
}

// Подразделы техзрения: наблюдателю открыт только журнал обнаружений
const NEURAL_VIEWER_SECTIONS = new Set(['journal']);

export const NAV: NavItem[] = [
    { to: '/',         label: 'Главная',             icon: 'home' },
    { to: '/devices',  label: 'Устройства',          icon: 'dev',   desc: 'Одноплатники: состояние и маршрутизация', admin: true },
    {
        to: '/profiles', label: 'Профили', icon: 'kit', desc: 'Профиль машины, версии, словари и соответствия', admin: true,
        sub: CONFIG_SECTIONS.map(s => ({ to: `/profiles/${s.id}`, label: s.label, n: '' })),
    },
    {
        to: '/settings', label: 'Настройки системы', icon: 'tune', desc: 'Диски записи, пороги очистки, обновление системы, удалённый доступ', admin: true,
        sub: SETTINGS_SECTIONS.map(s => ({ to: `/settings/${s.id}`, label: s.label, n: '' })),
    },

    { to: '/cameras',  label: 'Камеры',              icon: 'cam',   group: 'Видео', desc: 'Источники, потоки, разрешение', profile: true },
    { to: '/live',     label: 'Отображение',         icon: 'grid',  group: 'Видео', desc: 'Сетки просмотра и прямой эфир', admin: true, profile: true },
    { to: '/archive',  label: 'Архив',               icon: 'arch',  group: 'Видео', desc: 'Записи, таймлайны и склейка' },

    {
        to: '/neural', label: 'Техническое зрение', icon: 'eye', group: 'Модули', module: 'neural', desc: 'Нейросети, видеопотоки, инференс, журнал', profile: true,
        sub: NEURAL_SECTIONS.map((s, i) => ({
            to: `/neural/${s.id}`, label: s.label, n: String(i + 1).padStart(2, '0'), admin: !NEURAL_VIEWER_SECTIONS.has(s.id),
        })),
    },
    {
        to: '/surround', label: 'Система 360', icon: '360', group: 'Модули', module: 'birdview', desc: 'Калибровка, сборка, конфигуратор', admin: true, profile: true,
        sub: SURROUND_SECTIONS.map((s, i) => ({ to: `/surround/${s.id}`, label: s.label, n: String(i + 1).padStart(2, '0') })),
    },
    // Наблюдатель видит раздел целиком, но без правки: KrspsScreen выключает поля и кнопки не администратору
    { to: '/krsps',    label: 'АС КРСПС',            icon: 'gate',  group: 'Модули', module: 'krsps', desc: 'Шлюз сообщений: модули доставки, время и GPS', profile: true },
];

// Крошки верхней планки: раздел и, при необходимости, шаг внутри него
export const CRUMBS: Record<string, string[]> = {
    '/': ['Главная'],
    '/cameras': ['Камеры'],
    '/live': ['Отображение', 'Редактор сеток'],
    '/archive': ['Архив'],
    '/devices': ['Устройства'],
    '/profiles': ['Профили'],
};

// Крошки для путей с разделами внутри: /krsps/<модуль>, /surround/<подраздел>
export function crumbsFor(pathname: string): string[] {
    const exact = CRUMBS[pathname];
    if (exact) return exact;
    const krsps = /^\/krsps(?:\/([^/]+))?$/.exec(pathname);
    if (krsps) return krsps[1] ? ['АС КРСПС', sectionLabel(krsps[1], krsps[1])] : ['АС КРСПС'];
    const surround = /^\/surround(?:\/([^/]+))?$/.exec(pathname);
    if (surround) return surround[1] ? ['Система 360', surroundSectionLabel(surround[1])] : ['Система 360'];
    const neural = /^\/neural(?:\/([^/]+))?$/.exec(pathname);
    if (neural) return neural[1] ? ['Техническое зрение', neuralSectionLabel(neural[1])] : ['Техническое зрение'];
    const config = /^\/profiles\/([^/]+)$/.exec(pathname);
    if (config) return ['Профили', configSectionLabel(config[1])];
    const settings = /^\/settings\/([^/]+)$/.exec(pathname);
    if (settings) return ['Настройки системы', settingsSectionLabel(settings[1])];
    return ['Главная'];
}
