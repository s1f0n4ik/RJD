import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { useFleet } from '../fleet';
import { activeGroups, visible } from '../filters';
import { artOf, machineTitle } from '../screens/garland';
import { dur, when } from '../model';
import type { ApiRequest, Machine } from '../model';
import type { IconName } from '@rjd/app/Icons';
import type { ReactNode, MouseEventHandler, ComponentType } from 'react';
import { remaining } from '../screens/requestTime';
import { dismiss } from './motion';

const mq = matchMedia('(max-width:800px)');
function subscribe(listener: () => void) {
    mq.addEventListener('change', listener);
    return () => mq.removeEventListener('change', listener);
}
export function useSmallScreen() {
    return useSyncExternalStore(subscribe, () => mq.matches);
}
export const usePhone = useSmallScreen;
export function Tool({
    icon,
    title,
    action,
    count = 0,
}: {
    icon: IconName;
    title: string;
    action: MouseEventHandler<HTMLButtonElement>;
    count?: number;
}) {
    return (
        <button className="ph-tool" aria-label={title} onClick={action}>
            <Icon name={icon} size={20} />
            {count > 0 && <sup>{count}</sup>}
        </button>
    );
}

export function Sheet({
    title,
    close,
    children,
}: {
    title: string;
    close: () => void;
    children: ReactNode | ((hide: () => void) => ReactNode);
}) {
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const el = ref.current!;
        el.showModal();
        return () => el.close();
    }, []);
    const hide = () => dismiss(ref.current, close);
    return createPortal(
        <dialog
            className="ph-sheet"
            ref={ref}
            onCancel={(e) => {
                e.preventDefault();
                hide();
            }}
            onClick={(e) => {
                if (e.target === ref.current) hide();
            }}
        >
            <section>
                <header>
                    <h2>{title}</h2>
                    <button onClick={hide}>Закрыть</button>
                </header>
                {typeof children === 'function' ? children(hide) : children}
            </section>
        </dialog>,
        document.body
    );
}
function Group<T>({ label, items, tone, render }: { label: string; items: T[]; tone: string; render: (item: T) => ReactNode }) {
    if (!items.length) return null;
    return (
        <section className={'ph-group ' + tone}>
            <h2>
                <i />
                {label}
                <small>{items.length}</small>
            </h2>
            <div>{items.map(render)}</div>
        </section>
    );
}
export function PhoneBar({
    Menu,
    map,
}: {
    Menu: ComponentType<{ bar: HTMLElement; anchor: HTMLElement; onClose: () => void }>;
    map: boolean;
}) {
    const { machines, filters, setFilters } = useFleet();
    const [search, show] = useState(!!filters.q),
        [filter, open] = useState(false);
    const bar = useRef<HTMLDivElement>(null),
        n = activeGroups(filters);
    return (
        <div ref={bar} className={'ph-bar' + (map ? ' ph-map' : '')}>
            {search ? (
                <>
                    <input
                        autoFocus
                        type="search"
                        placeholder="Номер, серия, организация"
                        value={filters.q}
                        onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
                    />
                    <button
                        onClick={() => {
                            show(false);
                            setFilters((f) => ({ ...f, q: '' }));
                        }}
                    >
                        Отмена
                    </button>
                </>
            ) : (
                <>
                    <div>
                        <h1>{map ? 'Карта' : 'Машины'}</h1>
                        <p>
                            {n
                                ? `Показано ${visible(filters, machines).length} из ${machines.length}`
                                : `${machines.filter((m) => m.state === 'on').length} из ${machines.length} на связи`}
                        </p>
                    </div>
                    <Tool icon="search" title="Поиск" action={() => show(true)} />
                </>
            )}
            <button className="ph-tool sm-fbtn" aria-label="Фильтры" onClick={() => open(!filter)}>
                <Icon name="tune" size={21} />
                {n > 0 && <sup>{n}</sup>}
            </button>
            {filter && (
                <Sheet title="Фильтры машин" close={() => open(false)}>
                    {(hide) => <Menu bar={bar.current!} anchor={bar.current!} onClose={hide} />}
                </Sheet>
            )}
        </div>
    );
}
export function PhoneFleet({ list, onMenu }: { list: Machine[]; onMenu: (m: Machine, el: HTMLElement) => void }) {
    const go = useNavigate();
    const fault = (m: Machine) => m.state === 'on' && m.problems.find((x) => x.tone === 'err');
    function row(m: Machine) {
        const issue = fault(m) || m.problems[0];
        return (
            <article className="ph-row" key={m.id}>
                <button onClick={() => go('/machines/' + m.id)}>
                    <img alt="" src={artOf(m.series, m.profile.id)} />
                    <span>
                        <b>{machineTitle(m)}</b>
                        <small>{m.org}</small>
                        {m.state === 'on' && issue && <strong className={'sm-' + issue.tone}>{issue.t}</strong>}
                    </span>
                    <time>{m.state === 'disabled' ? '' : dur(m.link).replace(/ (\d+) мин$/, ' $1 м')}</time>
                </button>
                <Tool icon="dots" title={'Действия · ' + m.name} action={(e) => onMenu(m, e.currentTarget)} />
            </article>
        );
    }
    return (
        <div className="ph-feed">
            <Group label="Требуют внимания" items={list.filter(fault)} tone="red" render={row} />
            <Group label="На связи без отказов" items={list.filter((m) => m.state === 'on' && !fault(m))} tone="green" render={row} />
            <Group label="Нет связи" items={list.filter((m) => m.state === 'off')} tone="grey" render={row} />
            <Group label="Отключены" items={list.filter((m) => m.state === 'disabled')} tone="grey" render={row} />
        </div>
    );
}
export function PhoneRequests({
    waiting,
    rejected,
    render,
    restore,
    remove,
}: {
    waiting: ApiRequest[];
    rejected: ApiRequest[];
    render: (r: ApiRequest, close: () => void) => ReactNode;
    restore: (r: ApiRequest) => void;
    remove: (r: ApiRequest) => void;
}) {
    const [id, pick] = useState<number | null>(null),
        all = [...waiting, ...rejected],
        current = all.find((r) => r.id === id);
    const online = waiting.filter((r) => r.online);
    function row(r: ApiRequest) {
        const mins = remaining(r);
        return (
            <article className="ph-row" key={r.id}>
                <button onClick={() => pick(r.id)}>
                    <img src={artOf(r.identity.machine.series)} alt="" />
                    <span>
                        <b>{r.name}</b>
                        <small>{r.online ? 'Впервые ' + when(r.first_seen_at) : 'Нет связи · ' + dur(Date.now() - r.last_seen_at)}</small>
                        {r.match && <strong className="sm-warn">Есть карточка</strong>}
                    </span>
                    {!r.online && mins != null && (
                        <time className={mins < 60 ? 'sm-warn' : ''}>
                            Осталось
                            <br />
                            {mins < 60 ? mins + ' мин' : Math.floor(mins / 60) + ' ч'}
                        </time>
                    )}
                    <Icon name="chev" size={16} />
                </button>
            </article>
        );
    }
    return (
        <div className="ph-feed">
            <div className="ph-bar">
                <div>
                    <h1>Заявки</h1>
                    <p>Исчезают через 3 суток без связи</p>
                </div>
            </div>
            <Group label="На связи" items={online} tone="green" render={row} />
            <Group label="Нет связи" items={waiting.filter((r) => !r.online)} tone="grey" render={row} />
            <Group label="Отклонены" items={rejected} tone="grey" render={row} />
            {current && (
                <Sheet title={current.state === 'wait' ? 'Заявка на подключение' : 'Отклонённая заявка'} close={() => pick(null)}>
                    {current.state === 'wait' ? (
                        render(current, () => pick(null))
                    ) : (
                        <div className="ph-body">
                            <h3>{current.name}</h3>
                            <p>
                                {current.ip} · {when(current.last_seen_at)}
                            </p>
                            <p className="mono">{current.key_fp}</p>
                            <p>После удаления машина снова попадёт в заявки при следующем подключении.</p>
                            <button
                                className="btn btn--acc"
                                onClick={() => {
                                    restore(current);
                                    pick(null);
                                }}
                            >
                                Вернуть в заявки
                            </button>
                            <button
                                className="btn sm-err"
                                onClick={() => {
                                    remove(current);
                                    pick(null);
                                }}
                            >
                                Удалить
                            </button>
                        </div>
                    )}
                </Sheet>
            )}
        </div>
    );
}
