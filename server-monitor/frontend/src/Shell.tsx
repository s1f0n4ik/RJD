import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { Icon, IconSprite } from '@rjd/app/Icons';
import { ToastProvider, useToast } from '@rjd/app/Toast';
import type { Admin } from './api';
import { crumbsFor, PORTAL_NAV } from './nav';
import { usePortal } from './portal-state';
import { Menus } from './mobile/Menus';
import { useSmallScreen } from './mobile/Phone';
import { enterScreen } from './mobile/motion';

interface ShellProps {
    admin: Admin;
    onLogout: () => Promise<boolean>;
}

// Выход внутри ToastProvider: неподтверждённый выход сообщается тостом
function ExitButton({ onLogout }: { onLogout: () => Promise<boolean> }) {
    const toast = useToast();
    const [busy, setBusy] = useState(false);
    const exit = async () => {
        setBusy(true);
        const done = await onLogout();
        if (!done) {
            setBusy(false);
            toast('Выход не подтверждён', 'Сервер не ответил. Сессия может быть ещё открыта — повторите выход.', 'err');
        }
    };
    return (
        <button className="rail-exit" onClick={() => void exit()} disabled={busy} data-tip="Выйти" aria-label="Выйти">
            <Icon name="exit" size={16} />
        </button>
    );
}

// Экраны со своей парящей шапкой (поиск и фильтр парка)
const OWN_HEADER = new Set(['/machines', '/map']);

const initials = (admin: Admin) => {
    const words = (admin.name || admin.login).split(/[\s.]+/).filter(Boolean);
    return ((words[0]?.[0] ?? '') + (words[1]?.[0] ?? '')).toUpperCase() || 'АС';
};

function Clock() {
    const [now, setNow] = useState(() => new Date());
    useEffect(() => {
        const timer = window.setInterval(() => setNow(new Date()), 1000);
        return () => window.clearInterval(timer);
    }, []);
    return <span className="pill num">{now.toLocaleTimeString('ru-RU')}</span>;
}

export function Shell({ admin, onLogout }: ShellProps) {
    const [narrow, setNarrow] = useState(false);
    const { pathname } = useLocation();
    const portal = usePortal();
    const navRef = useRef<HTMLDivElement>(null);
    const indRef = useRef<HTMLElement>(null);
    const indPlaced = useRef(false);
    const stageRef = useRef<HTMLDivElement>(null);
    const firstPath = useRef(true);
    const priorPath = useRef(pathname);
    const phone = useSmallScreen();
    const crumbs = crumbsFor(pathname, portal.crumb);
    // Прокрутка экрана ушла от верха — островки темнеют; на новом экране — снова у верха
    const [scrolled, setScrolled] = useState(false);
    useEffect(() => setScrolled(false), [pathname]);

    // Планка раздела переезжает к активному пункту; первая расстановка без анимации
    useLayoutEffect(() => {
        const ind = indRef.current;
        const active = navRef.current?.querySelector<HTMLElement>('.rail-item.is-active');
        if (!ind) return;
        if (!active) {
            ind.style.opacity = '0';
            return;
        }
        if (!indPlaced.current) ind.style.transition = 'none';
        ind.style.opacity = '1';
        ind.style.height = `${active.offsetHeight - 16}px`;
        ind.style.transform = `translateY(${active.offsetTop + 8}px)`;
        if (!indPlaced.current) {
            void ind.offsetHeight;
            ind.style.transition = '';
            indPlaced.current = true;
        }
    }, [pathname, narrow]);

    // Смена экрана: новый экран проявляется со сдвигом 4 px
    useLayoutEffect(() => {
        if (firstPath.current) {
            firstPath.current = false;
            return;
        }
        const screen = stageRef.current?.firstElementChild;
        const from = priorPath.current;
        priorPath.current = pathname;
        if (!screen || window.matchMedia('(prefers-reduced-motion: reduce)').matches || enterScreen(screen, from, pathname)) return;
        screen.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
            { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }, [pathname]);

    const badge = (to: string): ReactNode => to === '/requests' && portal.requests > 0
        ? <span className="badge is-err">{portal.requests}</span> : null;

    return (
        <ToastProvider>
            <div className={`shell${narrow ? ' is-narrow' : ''}`}>
                <IconSprite />
                {phone && <Menus admin={admin} initials={initials} badge={badge} logout={onLogout} />}
                <nav className="rail" data-kind="portal" aria-label="Разделы сервера">
                    <div className="rail-head">
                        <button className="rail-burger" onClick={() => setNarrow(v => !v)} aria-label={narrow ? 'Развернуть панель' : 'Свернуть панель'}>
                            <Icon name="menu" size={20} />
                        </button>
                        <div className="rail-wordmark">
                            <b>Видеоаналитика</b>
                            <span>СЕРВЕР ПАРКА</span>
                        </div>
                    </div>
                    <div className="rail-nav" ref={navRef}>
                        <i className="rail-ind" ref={indRef} />
                        {PORTAL_NAV.map((item, i) => (
                            <Fragment key={item.to}>
                                {item.group && item.group !== PORTAL_NAV[i - 1]?.group && <div className="rail-group">{item.group}</div>}
                                <NavLink to={item.to} className={({ isActive }) => `rail-item${isActive ? ' is-active' : ''}`}>
                                    <Icon name={item.icon} size={19} />
                                    <span className="lbl">{item.label}</span>
                                    {badge(item.to)}
                                </NavLink>
                            </Fragment>
                        ))}
                    </div>
                    <div className="rail-foot">
                        <div className="avatar">{initials(admin)}</div>
                        <div className="who">
                            <b>{admin.login}</b>
                            <span>Администратор сервера</span>
                        </div>
                        <ExitButton onLogout={onLogout} />
                    </div>
                </nav>
                <div className="main">
                    {/* Планки нет: шапка парит островками над экраном, содержимое при прокрутке уходит под неё.
                        Экраны машин и карты ставят свои островки с поиском и фильтром (SearchBar) */}
                    <div className={`stage${scrolled ? ' is-scrolled' : ''}`} ref={stageRef}
                        onScrollCapture={e => setScrolled((e.target as HTMLElement).scrollTop > 4)}>
                        <Outlet />
                        {OWN_HEADER.has(pathname) ? null : (
                            <header className="sm-float">
                                <div className="sm-isle sm-crumbs">
                                    {crumbs.map((part, i) => (
                                        <span key={part + i} style={{ display: 'contents' }}>
                                            {i > 0 && <Icon name="chev" size={12} />}
                                            <span className={i === crumbs.length - 1 ? 'cur' : 'up'}>{part}</span>
                                        </span>
                                    ))}
                                </div>
                                <span className="spacer" />
                                <div className="sm-isle">
                                    {portal.pills}
                                    <Clock />
                                </div>
                            </header>
                        )}
                    </div>
                </div>
            </div>
        </ToastProvider>
    );
}
