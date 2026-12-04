import { useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '@rjd/app/Icons';
import { reducedMotion } from '@rjd/app/motion';
import { useFleet } from '../fleet';
import { emptyFilters, visible } from '../filters';
import { CARD_LABELS, deliveryText, dur, percent, profileText, versionText, when, type Machine } from '../model';
import { diskText, MachineMenu, SearchBar } from './parts';
import rsmArt from '../assets/machines/rsm-2000-iso.webp';
import acArt from '../assets/machines/ac-01-iso.webp';
import mptArt from '../assets/machines/mpt-iso.webp';

// Изометрия машины по виду (как картинки машин на платах): своя у РСМ-2000 и у Искры (АС-01), у остальных — чертёж МПТ.
// Вид — из карточки; без него — по профилю
const artFor = (m: Machine) => {
    const kind = (m.series || m.profile.id || '').toLowerCase();
    return /рсм|rsm/.test(kind) ? rsmArt : /ас-?01|искра|iskra|ac-?01/.test(kind) ? acArt : mptArt;
};

// Имя на плитке: у карточки на сервере — вид и заводской номер, иначе имя, которое ввели при приёме
function Title({ m }: { m: Machine }) {
    if (m.api.card && m.series && m.serial) return <b>{m.series}<span className="no">№ {m.serial}</span></b>;
    return <b>{m.name}</b>;
}

// ── Гирлянда: постоянные места, горит то, что требует внимания ──

type Tone = 'err' | 'warn' | 'acc';
type Found = [Tone, string];
interface Slot { icon: IconName; title: string; tone: Tone | null; lines: string[] }
const RANK: Record<Tone, number> = { err: 3, warn: 2, acc: 1 };
const err = (text: string): Found => ['err', text];
const warn = (text: string): Found => ['warn', text];
const acc = (text: string): Found => ['acc', text];

// Место гирлянды: тон — самый тревожный из найденного; без находок — строка о том, что всё в порядке
function slot(icon: IconName, title: string, found: Found[], ok: string): Slot {
    const tone = found.reduce<Tone | null>((top, [t]) => (!top || RANK[t] > RANK[top] ? t : top), null);
    return { icon, title, tone, lines: found.length ? found.map(([, text]) => text) : [ok] };
}

const RELEASE_BUSY = new Set(['downloading', 'transferring', 'installing']);
const PROFILE_BUSY = new Set(['downloading', 'loading', 'applying']);

// Те же правила, что у неполадок сервера (fleet.problems), плюс доставка, отзыв выпуска и карточка
function garland(m: Machine): Slot[] {
    const s = m.api.snapshot;
    const offBoards = (s?.boards ?? []).filter(b => !b.online);
    const badServices = (s?.services ?? []).filter(x => !x.ok);
    const lost = m.cams?.lost ?? [];
    const pos = m.pos;
    const note = s?.position_note || m.api.identity.position_note;
    const pd = m.api.delivery?.profile;
    const rd = m.api.delivery?.release;
    const offer = m.api.release;
    const recalled = m.api.version?.recalled;
    const card = m.api.card;
    const request = card?.request;
    const current = m.api.identity.machine;
    const profile: Found[] = [];
    if (pd?.state === 'conflict') profile.push(err(`Конфликт с правками на машине${pd.conflicts?.length ? `: ${pd.conflicts.join(', ')}` : ''}`));
    else if (pd?.state === 'error') profile.push(warn(`Доставка r${pd.revision}: ${deliveryText('profile', pd).text}`));
    else if (pd && PROFILE_BUSY.has(pd.state)) profile.push(acc(`Доставка r${pd.revision}: ${deliveryText('profile', pd).text}`));
    else if (pd?.state === 'delivered') profile.push(acc(`Ревизия r${pd.revision} доставлена, ждёт применения`));
    if (m.profile.changed) profile.push(warn(m.profile.version ? `Изменён на машине после v${m.profile.version}` : 'Изменён на машине'));
    const release: Found[] = [];
    if (recalled != null) release.push(err(`Выпуск отозван${recalled ? `: ${recalled}` : ''}`));
    if (offer?.missing) release.push(warn(`Нет файла ${offer.tag} для версии этой машины`));
    if (rd?.state === 'error') release.push(warn(deliveryText('release', rd).text));
    else if (rd && RELEASE_BUSY.has(rd.state)) release.push(acc(`${deliveryText('release', rd).text} ${rd.tag}${rd.state === 'installing' ? '' : ` — ${percent(rd)} %`}`));
    else if (rd?.state === 'delivered') release.push(acc(`Доставлен ${rd.tag}, ждёт установки`));
    if (s?.update.last_error) release.push(warn(s.update.last_error.text || 'Последнее обновление завершилось ошибкой'));
    return [
        slot('dev', 'Платы', offBoards.map(b => err(`«${b.name || b.id}» не на связи`)), `Все на связи: ${s?.boards.length ?? 0}`),
        slot('cam', 'Видео', lost.length ? [err(lost.length === 1 ? `Нет потока «${lost[0]}»` : `Нет потоков: ${lost.join(', ')}`)] : [],
            m.cams ? `Потоки идут: ${m.cams.on} из ${m.cams.all}` : 'Нет данных'),
        slot('kit', 'Службы', badServices.map(x => err(x.text || `Служба ${x.name} не работает`)), 'Работают'),
        slot('save', 'Диск', m.disk != null && m.disk >= 90 ? [warn(`Заполнен на ${diskText(m.disk)}`)] : [],
            m.disk == null ? 'Нет данных' : `Заполнен на ${diskText(m.disk)}`),
        slot('cursor', 'Координаты', !pos ? [warn(`Нет координат${note ? `: ${note}` : ''}`)]
            : pos.stale ? [warn(pos.age == null ? 'Положение устарело, время точки неизвестно' : `Положение устарело: точка ${dur(pos.age)} назад`)] : [],
            pos?.age != null ? `Точка ${dur(pos.age)} назад` : 'Точка свежая'),
        slot('layers', 'Профиль', profile, profileText(m.profile)),
        slot('up', 'Версия и обновление', release, m.ver ? `Версия ${versionText(m.ver, m.api.version?.number)}` : 'Версия неизвестна'),
        slot('file', 'Карточка', request
            ? [warn('Машина просит сменить карточку'), ...CARD_LABELS.filter(([k]) => request[k] !== current[k])
                .map(([k, label]) => warn(`${label}: ${current[k] || 'пусто'} → ${request[k] || 'пусто'}`))]
            : card?.pending ? [acc('Правка ещё не дошла до машины')] : [], 'Совпадает с паспортом машины'),
    ];
}

function Garland({ m }: { m: Machine }) {
    // Без связи или без снимка состояние неизвестно: места гаснут, подсказка говорит почему
    const known = m.state === 'on' && !!m.api.snapshot;
    const why = [m.state === 'disabled' ? 'Машина отключена на сервере' : m.state === 'off' ? 'Нет связи — состояние неизвестно'
        : m.problems[0]?.t ?? 'Снимка состояния ещё нет'];
    if (m.state !== 'on' && m.api.snapshot_at) why.push(`Последний снимок ${when(m.api.snapshot_at)}`);
    return (
        <footer className="sm-leds">
            {garland(m).map(x => {
                const tip = `${x.title}\n${(known ? x.lines : why).join('\n')}`;
                return (
                    <span key={x.title} className={`sm-led${known && x.tone ? ` is-${x.tone}` : ''}`} tabIndex={0} data-tip={tip} aria-label={tip.replace(/\n/g, '. ')}>
                        <Icon name={x.icon} size={14} />
                    </span>
                );
            })}
        </footer>
    );
}

function LinkText({ m }: { m: Machine }) {
    if (m.state === 'on') return <>на связи <span className="num muted">{dur(m.link)}</span></>;
    if (m.state === 'off') return <>нет связи <span className="num muted">{m.api.last_seen_at ? dur(m.link) : '—'}</span></>;
    return <>отключена на сервере</>;
}

const LINK_TIP = { on: 'На связи', off: 'Нет связи', disabled: 'Отключена на сервере' };

function Tile({ m, onMenu }: { m: Machine; onMenu: (m: Machine, el: HTMLElement) => void }) {
    const navigate = useNavigate();
    const card = () => navigate(`/machines/${m.id}`);
    const cls = m.state === 'disabled' ? ' is-dis' : m.state === 'off' ? ' is-off' : '';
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
    const [scrolled, setScrolled] = useState(false);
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
        // Верхней планки на этом экране нет: поиск, фильтр и счётчики парят над плитками
        <section className={`screen sm-park${scrolled ? ' is-scrolled' : ''}`}>
            <SearchBar kind="cards" onSwitch={() => navigate('/map')} />
            <div className={`sm-scroll${(error && loaded) || stale ? ' sm-stale' : ''}`} ref={box} onScroll={e => setScrolled(e.currentTarget.scrollTop > 4)}>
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
