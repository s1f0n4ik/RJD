import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { useFleet } from '../fleet';
import { visible } from '../filters';
import { dotTone, dur, type Machine } from '../model';
import { FleetMap } from './maps';
import { animate, Kvs, ProbTags, SearchBar, useOpenMachine } from './parts';

function Popup({ m }: { m: Machine }) {
    const navigate = useNavigate();
    const open = useOpenMachine();
    return (
        <div className="sm-pp">
            <div className="sm-pp-h"><i className={`dot ${dotTone(m)}`} /><b>{m.name}</b><span className="spacer muted" style={{ fontSize: 11.5 }}>{m.org}</span></div>
            <Kvs m={m} />
            <ProbTags m={m} style={{ padding: '0 13px 10px' }} />
            <div className="sm-pp-f">
                <button className="btn btn--sm btn--acc-dim" disabled={m.state !== 'on'} onClick={() => void open(m)}>Открыть машину</button>
                <button className="btn btn--sm btn--ghost" onClick={() => navigate(`/machines/${m.id}`)}>Карточка</button>
            </div>
        </div>
    );
}

// Группа, которую увеличение не разделяет (одно депо): список машин с переходом к окну каждой
function GroupList({ machines, pick }: { machines: Machine[]; pick: (m: Machine) => void }) {
    return (
        <div className="sm-pp">
            <div className="sm-pp-h"><b>Машины в одном месте</b><span className="spacer muted" style={{ fontSize: 11.5 }}>{machines.length}</span></div>
            <div className="sm-pp-list">
                {machines.map(m => (
                    <button key={m.id} className="row-item" onClick={() => pick(m)}>
                        <i className={`dot ${dotTone(m)}`} /><span className="nm">{m.name}</span><Icon name="chev" size={12} className="ico" />
                    </button>
                ))}
            </div>
        </div>
    );
}

function NoPosition({ list }: { list: Machine[] }) {
    const navigate = useNavigate();
    const [open, setOpen] = useState(false);
    const box = useRef<HTMLDivElement>(null);
    const wrap = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (open) animate(box.current, [{ opacity: 0, transform: 'translateY(8px) scale(.98)' }, { opacity: 1, transform: 'none' }], { duration: 200 });
    }, [open]);
    useEffect(() => {
        if (!open) return;
        const down = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
        document.addEventListener('mousedown', down);
        return () => document.removeEventListener('mousedown', down);
    }, [open]);
    useEffect(() => { if (!list.length) setOpen(false); }, [list.length]);
    return (
        <div className="sm-nopos-wrap" ref={wrap}>
            {open ? (
                <div className="sm-nopos-list" ref={box}>
                    <div className="sm-mlist-h"><b>Без положения</b><span className="sm-count">{list.length}</span></div>
                    <div className="sm-mlist">
                        {list.map(m => (
                            <button key={m.id} className="row-item" onClick={() => navigate(`/machines/${m.id}`)}>
                                <i className={`dot ${dotTone(m)}`} />
                                <span className="t"><b>{m.name}</b>
                                    <small>{m.state === 'on' ? 'на связи, координаты не приходили' : m.state === 'off' ? `нет связи ${dur(m.link)}, координаты не приходили` : 'отключена, координаты не приходили'}</small>
                                </span>
                                <Icon name="chev" size={12} className="ico" />
                            </button>
                        ))}
                    </div>
                </div>
            ) : null}
            <button className={`sm-nopos${open ? ' is-open' : ''}`} hidden={!list.length} onClick={() => setOpen(v => !v)}>
                <Icon name="map" size={14} />Без положения<b>{list.length}</b>
            </button>
        </div>
    );
}

export function MapScreen() {
    const { machines, loaded, error, stale, filters, reload } = useFleet();
    const navigate = useNavigate();
    const [broken, setBroken] = useState(false);
    const [notice, setNotice] = useState('');
    // Повтор загрузки карты — новый экземпляр карты
    const [attempt, setAttempt] = useState(0);
    const onError = useCallback(() => setBroken(true), []);
    const onNotice = useCallback((text: string) => setNotice(text), []);
    const retry = () => { setBroken(false); setNotice(''); setAttempt(n => n + 1); };
    const list = visible(filters, machines);
    const placed = list.filter(m => m.pos);
    const unplaced = list.filter(m => !m.pos);
    let overlay = null;
    if (broken) overlay = (
        <div className="sm-map-empty"><div className="empty"><Icon name="warn" size={34} /><b>Карта недоступна</b>
            <p>Сервер не отдал карту. Если файлы карты не установлены — нужны стиль map/style.json и тайлы tiles/russia.mbtiles в каталоге MONITOR_MAP_DIR. Машины доступны на странице карточек.</p>
            <span style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
                <button className="btn btn--sm" onClick={retry}>Повторить</button>
                <button className="btn btn--sm" onClick={() => navigate('/machines')}><Icon name="grid" size={14} />Карточки</button>
            </span>
        </div></div>
    );
    else if (!loaded && error) overlay = (
        <div className="sm-map-empty"><div className="empty"><Icon name="warn" size={34} /><b>Список машин не загрузился</b>
            <p>Сервер не ответил: {error}.</p>
            <button className="btn btn--sm" onClick={() => void reload()}>Повторить</button>
        </div></div>
    );
    else if (loaded && list.length && !placed.length) overlay = (
        <div className="sm-map-empty"><div className="empty"><Icon name="map" size={34} /><b>Нет машин с координатами</b>
            <p>Ни одна машина из выбранных не присылала положение. Координаты приходят из шлюза: АС КРСПС, раздел «Время и GPS».</p>
        </div></div>
    );
    else if (loaded && !machines.length) overlay = (
        <div className="sm-map-empty"><div className="empty"><Icon name="map" size={34} /><b>Машин пока нет</b>
            <p>На карте будут машины с карточками на сервере.</p>
            <button className="btn btn--sm" onClick={() => navigate('/requests')}>К заявкам</button>
        </div></div>
    );
    return (
        <section className="screen">
            <SearchBar kind="map" onSwitch={() => navigate('/machines')} />
            <div className="sm-map-wrap">
                <div className={`sm-map${(error && loaded) || stale ? ' sm-stale' : ''}`}>
                    {broken ? null : <FleetMap key={attempt} list={placed} popup={m => <Popup m={m} />} groupList={(group, pick) => <GroupList machines={group} pick={pick} />} onError={onError} onNotice={onNotice} />}
                    {notice && !broken ? (
                        <div className="banner is-err" style={{ position: 'absolute', top: 80, left: '50%', transform: 'translateX(-50%)', zIndex: 6 }}>
                            <Icon name="warn" size={15} />{notice}.<button className="btn btn--sm" onClick={retry}>Повторить</button>
                        </div>
                    ) : null}
                    {overlay}
                    <div className="sm-legend">
                        <span className="sm-ok"><i />на связи</span><span className="sm-warn"><i />неполадки</span><span className="sm-err"><i />критичные</span>
                        <span className="muted"><i />нет связи</span><span className="muted"><i className="hollow" />положение устарело</span>
                        <span className="sm-osm">© OpenStreetMap</span>
                    </div>
                    {broken ? null : <NoPosition list={unplaced} />}
                </div>
            </div>
        </section>
    );
}
