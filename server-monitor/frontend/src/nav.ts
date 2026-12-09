import type { IconName } from '@rjd/app/Icons';

export interface PortalNavItem {
    to: string;
    label: string;
    icon: IconName;
    group?: string;
}

export const PORTAL_NAV: PortalNavItem[] = [
    { to: '/machines', label: 'Машины', icon: 'grid' },
    { to: '/map', label: 'Карта', icon: 'map' },
    { to: '/detections', label: 'Обнаружения', icon: 'eye' },
    { to: '/requests', label: 'Заявки', icon: 'link' },
    { to: '/updates', label: 'Обновления', icon: 'up', group: 'Сервер' },
    { to: '/network', label: 'Сеть', icon: 'swap', group: 'Сервер' },
    { to: '/admins', label: 'Администраторы', icon: 'lock', group: 'Сервер' },
];

export function crumbsFor(pathname: string, machineName?: string): string[] {
    if (pathname.startsWith('/machines/')) return ['Машины', machineName || 'Карточка машины'];
    const item = PORTAL_NAV.find(n => pathname === n.to || pathname.startsWith(n.to + '/'));
    return [item?.label ?? 'Машины'];
}
