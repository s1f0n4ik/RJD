import { useLayoutEffect, useRef, useState } from 'react';
import { Navigate, NavLink, Outlet, useLocation } from 'react-router-dom';
import { Icon, IconSprite, type IconName } from '../app/Icons';
import { crumbsFor } from '../app/nav';
import { isAdmin, useNav } from '../app/role';
import { useSystem } from '../app/SystemContext';
import { formatDeviceTime, useDeviceClock } from '../app/useDeviceClock';
import { reducedMotion } from '../app/motion';
import './mobile.css';

interface Tab {
    to: string;
    label: string;
    icon: IconName;
    admin?: boolean;
    // Только когда АС КРСПС есть в системе и выбран профиль, как пункт рельсы на рабочем месте
    krsps?: boolean;
}

// Разделы мобильной оболочки: наблюдение, у администратора ещё устройства и параметры АС КРСПС
export const TABS: Tab[] = [
    { to: '/', label: 'Главная', icon: 'home' },
    { to: '/cameras', label: 'Камеры', icon: 'cam' },
    { to: '/archive', label: 'Архив', icon: 'arch' },
    { to: '/neural/journal', label: 'Журнал', icon: 'eye' },
    { to: '/devices', label: 'Устройства', icon: 'dev', admin: true },
    { to: '/krsps', label: 'АС КРСПС', icon: 'gate', krsps: true },
];

export function tabsFor(role: string, krsps: boolean): Tab[] {
    return TABS.filter(tab => (!tab.admin || isAdmin(role)) && (!tab.krsps || krsps));
}

// АС КРСПС открывается и с модулем в адресе (/krsps/modbus) — так на неё ведут ссылки рабочего места
function canOpenMobile(pathname: string, tabs: Tab[]): boolean {
    return tabs.some(tab => pathname === tab.to || (tab.krsps && pathname.startsWith(`${tab.to}/`)));
}

// Подсказка к часам шапки: время шины, АС КРСПС и выверенное по NTP — настоящее, как на рабочем месте
const CLOCK_TIP: Record<string, string> = {
    can: 'Время изделия',
    modbus: 'Время изделия',
    ntp: 'Время сервера, выверено по NTP',
    server: 'Время сервера, шина молчит',
};

export interface ShellContext {
    username: string;
    role: string;
    onLogout: () => void;
    // Узел в шапке: экран порталит туда свой контрол
    slot: HTMLElement | null;
}

interface MobileShellProps {
    username: string;
    role: string;
    onLogout: () => void;
}

export function MobileShell(props: MobileShellProps) {
    const { role } = props;
    const { pathname } = useLocation();
    const { connected, devices, gateway } = useSystem();
    const { unixMs, source } = useDeviceClock();
    const [slot, setSlot] = useState<HTMLElement | null>(null);
    // Пока система не ответила, раздел считается доступным: прямой адрес не уводит на главную раньше времени
    const krsps = useNav(role).some(item => item.to === '/krsps');
    const tabs = tabsFor(role, krsps);

    const tabsRef = useRef<HTMLElement>(null);
    const indRef = useRef<HTMLElement>(null);
    const indPlaced = useRef(false);
    const stageRef = useRef<HTMLDivElement>(null);
    const firstPath = useRef(true);

    // Указатель вкладки переезжает к активной; первая расстановка без анимации
    useLayoutEffect(() => {
        const ind = indRef.current;
        const active = tabsRef.current?.querySelector<HTMLElement>('.m-tab.is-on');
        if (!ind || !active || !active.offsetWidth) return;
        if (!indPlaced.current) ind.style.transition = 'none';
        ind.style.opacity = '1';
        ind.style.width = `${active.offsetWidth * 0.56}px`;
        ind.style.transform = `translateX(${active.offsetLeft + active.offsetWidth * 0.22}px)`;
        if (!indPlaced.current) {
            void ind.offsetWidth;
            ind.style.transition = '';
            indPlaced.current = true;
        }
    }, [pathname, role, tabs.length]);

    // Смена экрана: новый экран проявляется со сдвигом 4 px
    useLayoutEffect(() => {
        if (firstPath.current) {
            firstPath.current = false;
            return;
        }
        const screen = stageRef.current?.firstElementChild;
        if (!screen || reducedMotion()) return;
        screen.animate(
            [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
            { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' },
        );
    }, [pathname]);

    // Закрытый адрес уводит на главную, пояснение уезжает в state
    if (!canOpenMobile(pathname, tabs)) {
        const closed = pathname === '/' ? '' : crumbsFor(pathname)[0];
        return <Navigate to="/" replace state={closed ? { closed } : undefined} />;
    }

    const offlineDevices = devices.filter(d => d.status !== 'online').length;
    // Модули АС КРСПС переключаются внутри раздела: в заголовке — сам раздел
    const krspsPath = pathname === '/krsps' || pathname.startsWith('/krsps/');
    const title = krspsPath ? 'АС КРСПС' : crumbsFor(pathname).slice(-1)[0];
    const screen = pathname === '/' ? 'home' : krspsPath ? 'krsps' : pathname.split('/').filter(Boolean).slice(-1)[0];

    return (
        <div className="m-shell" data-screen={screen}>
            <IconSprite />

            <header className="m-hd">
                <h1>{title}</h1>
                <div className="m-hd-slot" ref={setSlot} />
                <span className={`pill ${connected ? 'ok' : 'err'}`}>
                    <span className="dot" />
                    {connected ? 'связь' : 'нет связи'}
                </span>
                <span
                    className={`pill num${source && source !== 'server' ? '' : ' is-dim'}`}
                    data-tip={CLOCK_TIP[source ?? 'server']}
                >
                    {formatDeviceTime(unixMs)}
                </span>
                <a className="m-hd-btn" href="/translation" aria-label="Прямая трансляция">
                    <Icon name="play" />
                </a>
                {gateway?.id === 'kzt' && (
                    <a className="m-hd-btn" href="/kzt" aria-label="Экран КЖТ">
                        <Icon name="box" />
                    </a>
                )}
            </header>

            <div className="m-stage" ref={stageRef}>
                <Outlet context={{ ...props, slot } satisfies ShellContext} />
            </div>

            <nav className="m-tabs" aria-label="Разделы" ref={tabsRef}>
                <i className="m-tab-ind" ref={indRef} />
                {tabs.map(tab => (
                    <NavLink
                        key={tab.to}
                        to={tab.to}
                        end={tab.to === '/'}
                        className={({ isActive }) => `m-tab${isActive ? ' is-on' : ''}`}
                    >
                        <Icon name={tab.icon} size={22} />
                        {tab.to === '/devices' && offlineDevices > 0 && <span className="m-bdg">{offlineDevices}</span>}
                        {tab.label}
                    </NavLink>
                ))}
            </nav>
        </div>
    );
}
