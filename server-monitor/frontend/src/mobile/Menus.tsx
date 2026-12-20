// Нижние вкладки и боковое меню сервера используют общий список разделов.
import { useEffect, useRef, useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { dismiss, tabIndex, turnPage } from './motion';
import { Icon } from '@rjd/app/Icons';
import { useToast } from '@rjd/app/Toast';
import type { Admin } from '../api';
import { PORTAL_NAV, type PortalNavItem } from '../nav';
import { useFleet } from '../fleet';

export function Menus({
    admin,
    initials,
    badge,
    logout,
}: {
    admin: Admin;
    initials: (a: Admin) => string;
    badge: (to: string) => React.ReactNode;
    logout: () => Promise<boolean>;
}) {
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const { machines } = useFleet();
    const toast = useToast();
    const [leaving, setLeaving] = useState(false);
    async function exit() {
        setLeaving(true);
        if (!(await logout())) {
            setLeaving(false);
            toast('Выход не подтверждён', 'Сервер не ответил. Сессия может быть ещё открыта.', 'err');
        }
    }
    const [opened, show] = useState(false);
    const toggle = useRef<HTMLButtonElement>(null),
        box = useRef<HTMLElement>(null);
    const hide = () => dismiss(box.current?.parentElement, () => show(false));

    useEffect(() => {
        if (!opened) return;
        const main = document.querySelector<HTMLElement>('.shell .main')!,
            button = toggle.current;
        main.inert = true;
        box.current!.querySelector('button')!.focus({ preventScroll: true });
        const keys = (e: KeyboardEvent) => {
            if (e.key === 'Escape') hide();
            if (e.key === 'Tab') {
                const items = box.current!.querySelectorAll<HTMLElement>('button,a');
                if (e.shiftKey && document.activeElement === items[0]) {
                    e.preventDefault();
                    items[items.length - 1].focus();
                } else if (!e.shiftKey && document.activeElement === items[items.length - 1]) {
                    e.preventDefault();
                    items[0].focus();
                }
            }
        };
        window.addEventListener('keydown', keys);
        return () => {
            main.inert = false;
            window.removeEventListener('keydown', keys);
            button?.focus({ preventScroll: true });
        };
    }, [opened]);
    const server = PORTAL_NAV.slice(4),
        fleet = PORTAL_NAV.slice(0, 4);
    const link = (x: PortalNavItem) => (
        <NavLink key={x.to} to={x.to} onClick={() => hide()}>
            <Icon name={x.icon} size={20} />
            <span>{x.to === '/updates' ? 'Автообновление' : x.label}</span>
            {badge(x.to)}
        </NavLink>
    );
    const summary = `${machines.filter((m) => m.state === 'on').length} из ${machines.length} на связи`;
    return (
        <>
            <nav
                className="mobile"
                aria-label="Разделы парка"
                style={{ visibility: opened ? 'hidden' : 'visible', '--active-tab': tabIndex(pathname) } as React.CSSProperties}
            >
                {fleet.map((x) => (
                    <NavLink key={x.to} to={x.to} onClick={(e) => turnPage(e, pathname, x.to, navigate)}>
                        <Icon name={x.icon} size={19} />
                        {x.to === '/detections' ? 'Журнал' : x.label}
                        {badge(x.to)}
                    </NavLink>
                ))}
                <button
                    ref={toggle}
                    aria-expanded={opened}
                    className={server.some((x) => x.to === pathname) ? 'active' : ''}
                    onClick={() => show(true)}
                >
                    <Icon name="menu" size={19} />
                    Ещё
                </button>
            </nav>
            {opened && (
                <div
                    className="fm fm-A"
                    onClick={(e) => {
                        if (e.target === e.currentTarget) hide();
                    }}
                >
                    <section role="dialog" aria-modal="true" ref={box} aria-label="Меню парка">
                        <header>
                            <div>
                                <h2>Парк машин</h2>
                                <small><i />{summary}</small>
                            </div>
                            <button aria-label="Закрыть меню" onClick={() => hide()}>
                                <svg
                                    width="20"
                                    height="20"
                                    viewBox="0 0 24 24"
                                    stroke="currentColor"
                                    strokeWidth="1.8"
                                    strokeLinecap="round"
                                >
                                    <path d="M6 6L18 18M6 18L18 6" />
                                </svg>
                            </button>
                        </header>
                        {
                            <nav aria-label="Парк" className="fm-fleet">
                                {fleet.map(link)}
                            </nav>
                        }
                        {<h3>Сервер</h3>}
                        <nav aria-label="Сервер" className="fm-server">
                            {server.map(link)}
                        </nav>
                        <footer>
                            <b>{initials(admin)}</b>
                            <div>
                                {admin.login}
                                <small>Администратор</small>
                            </div>
                            <button disabled={leaving} onClick={() => void exit()}>
                                <Icon name="exit" size={18} />
                                Выйти
                            </button>
                        </footer>
                    </section>
                </div>
            )}
        </>
    );
}
