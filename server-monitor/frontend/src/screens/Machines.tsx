import { useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { reducedMotion } from '@rjd/app/motion';
import { useFleet } from '../fleet';
import { emptyFilters, visible } from '../filters';
import { dotTone, tone, when, type Machine } from '../model';
import { Kvs, MachineMenu, ProbTags, SearchBar, useOpenMachine } from './parts';

function Tile({ m, onMenu }: { m: Machine; onMenu: (m: Machine, el: HTMLElement) => void }) {
    const navigate = useNavigate();
    const open = useOpenMachine();
    const t = tone(m);
    const cls = m.state === 'disabled' ? ' is-off' : t === 'err' ? ' is-bad' : t === 'warn' ? ' is-warn' : '';
    return (
        <article className={`sm-card${cls}`} data-card={m.id}>
            <header className="sm-card-h">
                <i className={`dot ${dotTone(m)}`} />
                <div className="sm-nm"><b>{m.name}</b><small className="org" title={m.org}>{m.org}</small></div>
                {m.state === 'disabled' ? <span className="tag">отключена</span> : null}
                <button className="icon-btn" aria-label="Действия" onClick={e => onMenu(m, e.currentTarget)}><Icon name="dots" size={16} /></button>
            </header>
            <Kvs m={m} />
            <ProbTags m={m} />
            <footer className="sm-card-f">
                <button className="btn btn--sm btn--acc-dim" disabled={m.state !== 'on'} onClick={() => void open(m)}>Открыть машину</button>
                <button className="btn btn--sm btn--ghost" onClick={() => navigate(`/machines/${m.id}`)}>Карточка</button>
                <span className="meta">{m.ver.slice(0, 10)}</span>
            </footer>
        </article>
    );
}

const Skel = () => (
    <article className="sm-card">
        <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
            {['60%', '40%', '90%', '75%', '82%', '55%'].map(w => <div key={w} className="skel" style={{ width: w }} />)}
        </div>
    </article>
);

// Плитки переезжают на новые места при смене фильтра: прежние позиции запоминаются до отрисовки
function useFlip(box: React.RefObject<HTMLDivElement>, ids: string) {
    const before = useRef(new Map<string, DOMRect>());
    useLayoutEffect(() => {
        const root = box.current;
        if (!root) return;
        const motion = !reducedMotion() && !!root.animate;
        const now = new Map<string, DOMRect>();
        root.querySelectorAll<HTMLElement>('[data-card]').forEach(el => {
            const r = el.getBoundingClientRect();
            now.set(el.dataset.card!, r);
            const was = before.current.get(el.dataset.card!);
            if (!motion || !before.current.size) return;
            if (was) {
                const dx = was.left - r.left, dy = was.top - r.top;
                if (dx || dy) el.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { duration: 340, easing: 'cubic-bezier(.2,.8,.2,1)' });
            } else {
                el.animate([{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'none' }], { duration: 260, delay: 80, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
            }
        });
        before.current = now;
    }, [box, ids]);
}

export function Machines() {
    const { machines, requests, loaded, error, stale, updatedAt, filters, setFilters, reload } = useFleet();
    const navigate = useNavigate();
    const [menu, setMenu] = useState<{ m: Machine; el: HTMLElement } | null>(null);
    const list = visible(filters, machines);
    const box = useRef<HTMLDivElement>(null);
    useFlip(box, list.map(m => m.id).join(','));
    const waiting = requests.filter(r => r.state === 'wait').length;
    let body;
    if (!loaded && error) body = (
        <div className="empty"><Icon name="warn" size={34} /><b>Список машин не загрузился</b><p>Сервер не ответил: {error}.</p>
            <button className="btn" onClick={() => void reload()}>Повторить</button></div>
    );
    else if (!loaded) body = <div className="sm-grid">{Array.from({ length: 6 }, (_, i) => <Skel key={i} />)}</div>;
    else if (!machines.length) body = (
        <div className="empty"><Icon name="grid" size={34} /><b>Карточек пока нет</b>
            <p>Машина появляется в заявках, когда её мастер впервые подключается к серверу.</p>
            <button className="btn btn--acc-dim" onClick={() => navigate('/requests')}>К заявкам: {waiting}</button>
        </div>
    );
    else if (!list.length) body = (
        <div className="empty"><Icon name="search" size={34} /><b>Ничего не найдено</b>
            <p>Под поиск и фильтр не подходит ни одна машина.</p>
            <button className="btn" onClick={() => setFilters(() => emptyFilters())}>Сбросить фильтр и поиск</button>
        </div>
    );
    else body = <div className="sm-grid">{list.map(m => <Tile key={m.id} m={m} onMenu={(mm, el) => setMenu({ m: mm, el })} />)}</div>;
    return (
        <section className="screen">
            <SearchBar kind="cards" onSwitch={() => navigate('/map')} />
            <div className={`sm-scroll${(error && loaded) || stale ? ' sm-stale' : ''}`} ref={box}>
                {(error && loaded) || stale ? (
                    <div className="banner is-err" style={{ marginBottom: 14 }}>
                        <Icon name="warn" size={15} />{error ? 'Не удалось обновить список машин.' : 'Обновления с сервера не приходят.'}{updatedAt ? ` Показаны данные на ${when(updatedAt)}.` : ''}
                        <button className="btn btn--sm" onClick={() => void reload()}>Повторить</button>
                    </div>
                ) : null}
                {body}
            </div>
            {menu ? <MachineMenu m={menu.m} anchor={menu.el} onClose={() => setMenu(null)} /> : null}
        </section>
    );
}
