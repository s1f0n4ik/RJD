import { useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { reducedMotion } from '@rjd/app/motion';
import { useFleet } from '../fleet';
import { emptyFilters, visible } from '../filters';
import { versionText, when, type Machine } from '../model';
import { artFor, garland, LINK_TIP, LinkText, Title, unknownWhy } from './garland';
import { MachineMenu, SearchBar } from './parts';
import { PhoneFleet, usePhone } from '../mobile/Phone';

function Garland({ m }: { m: Machine }) {
    const why = unknownWhy(m);
    return (
        <footer className="sm-leds">
            {garland(m).map(x => {
                const tip = `${x.title}\n${(why ?? x.lines).join('\n')}`;
                return (
                    <span key={x.key} className={`sm-led${!why && x.tone ? ` is-${x.tone}` : ''}`} tabIndex={0} data-tip={tip} aria-label={tip.replace(/\n/g, '. ')}>
                        <Icon name={x.icon} size={14} />
                    </span>
                );
            })}
        </footer>
    );
}

function Tile({ m, onMenu }: { m: Machine; onMenu: (m: Machine, el: HTMLElement) => void }) {
    const navigate = useNavigate();
    const card = () => navigate(`/machines/${m.id}`);
    const fault = m.state === 'on' && m.problems.find(p => p.tone === 'err');
    const cls = m.state === 'disabled' ? ' is-dis' : m.state === 'off' ? ' is-off' : fault ? ' critical' : ' online';
    return (
        // Двойной клик и Enter — большая карточка машины; кнопки и огоньки внутри плитки её не открывают
        <article className={`sm-tile${cls}`} data-card={m.id} tabIndex={0} aria-label={m.name}
            onDoubleClick={e => { if (!(e.target as HTMLElement).closest('button')) card(); }}
            onKeyDown={e => { if (e.key === 'Enter' && e.target === e.currentTarget) card(); }}>
            <i className="sm-tile-art" style={{ backgroundImage: `url(${artFor(m)})` }} />
            <header className="sm-tile-h">
                <i className={`sm-link ${m.state}`} data-tip={LINK_TIP[m.state]} />
                <div className="sm-tile-nm"><Title m={m} /><small>{m.org}</small></div>
                <button className="icon-btn" aria-label="Действия" aria-haspopup="menu" onClick={e => onMenu(m, e.currentTarget)}><Icon name="dots" size={16} /></button>
            </header>
            <dl className="sm-facts">
                <div><dt>Связь</dt><dd><LinkText m={m} /></dd></div>
                <div><dt>Положение</dt><dd>{m.pos ? <span className="num">{m.pos.lat.toFixed(5)}, {m.pos.lon.toFixed(5)}</span> : <span className="muted">нет</span>}</dd></div>
                <div><dt>Профиль</dt><dd>{m.profile.name ? <>{m.profile.name}{m.profile.version ? <span className="num muted"> v{m.profile.version}</span> : null}</> : <span className="muted">нет</span>}</dd></div>
                <div><dt>Версия</dt><dd><span className="num" title={m.ver}>{m.ver ? versionText(m.ver, m.api.version?.number) : '—'}</span></dd></div>
            </dl>
            <Garland m={m} />
            {fault && <span className="fault" title={fault.t}><Icon name="warn" size={14} /><span>{fault.t}</span></span>}
        </article>
    );
}

const Skel = () => (
    <article className="sm-tile">
        <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 14 }}>
            {['55%', '35%', '70%', '62%', '66%', '40%'].map(w => <div key={w} className="skel" style={{ width: w }} />)}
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
    const phone = usePhone();
    const onMenu = (m: Machine, el: HTMLElement) => setMenu({ m, el });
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
    else if (phone) body = <PhoneFleet list={list} onMenu={onMenu} />;
    else body = <div className="sm-grid">{list.map(m => <Tile key={m.id} m={m} onMenu={onMenu} />)}</div>;
    return (
        // Своя парящая шапка: поиск, фильтр, счётчики и переход на карту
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
