import { useEffect, useRef, useState } from 'react';
import { call, gb, usePoll, type Overview, type Product, type StationKey, type UsbInfo } from './api';
import { LoginDialog, SettingsDialog, UsbDialog } from './dialogs';
import { Ico, Select } from './parts';
import { ProductPage } from './product';
import { FreshScreen, ListScreen, SubnetScreen } from './stand';

export interface Fleet {
    signed_in: boolean;
    address: string;
    // Куда подключаются платы: адрес входа, порт плат 10443
    board_address: string;
    login: string;
}

function shortRoot(root?: string): string {
    if (root?.startsWith('/')) return root.replace(/^\/Users\/[^/]+\//, '~/').replace(/^(.{1,12}\/).+\//, '$1…/');
    const parts = (root || '').split(/[\\/]/).filter(Boolean);
    return parts.length > 2 ? `${parts[0]}\\…\\${parts[parts.length - 1]}` : parts.join('\\') || '…';
}

// Изделие открыто по ref: постоянный ключ (владелец мастера) или, сразу после сборки, адрес мастера.
// По ключу экран остаётся на изделии и после смены IP
type View = { kind: 'auto' } | { kind: 'list' } | { kind: 'assemble' } | { kind: 'product'; ref: string; station?: StationKey };

function fromHash(): View {
    const [, kind, ref, station] = window.location.hash.replace(/^#/, '').split('/');
    if (kind === 'product' && ref) return { kind: 'product', ref: decodeURIComponent(ref), station: (station || undefined) as StationKey | undefined };
    return kind === 'list' ? { kind: 'list' } : kind === 'assemble' ? { kind: 'assemble' } : { kind: 'auto' };
}

export function App() {
    const overview = usePoll<Overview>('/api/overview', 1500);
    const usb = usePoll<UsbInfo>('/api/usb', 10000);
    const fleet = usePoll<Fleet>('/api/fleet', 5000);
    const [view, setViewState] = useState<View>(fromHash);
    const setView = (next: View) => {
        setViewState(next);
        window.location.hash = next.kind === 'product' ? `/product/${encodeURIComponent(next.ref)}${next.station ? '/' + next.station : ''}`
            : next.kind === 'auto' ? '' : `/${next.kind}`;
    };
    const assemble = () => setView({ kind: 'assemble' });
    const openAssembled = (master: string) => setView({ kind: 'product', ref: master, station: 'net' });
    const [dialog, setDialog] = useState<'login' | 'settings' | 'usb' | null>(null);
    const [assembling, setAssembling] = useState(false);
    // Последний вид открытых изделий: пропавшее на время из скана (смена IP, перезапуск) остаётся на экране
    const lastSeen = useRef<Record<string, Product>>({});

    const data = overview.data;
    const products = data?.products || [];
    const ref = view.kind === 'product' ? view.ref : null;
    const found = ref ? products.find(p => p.key === ref || p.master === ref) || null : null;
    if (ref && found) lastSeen.current[ref] = found;
    const lost = ref && !found ? lastSeen.current[ref] || null : null;
    const single = view.kind === 'auto' && products.length === 1 ? products[0] : null;
    const product = found || lost || single;

    // Открытое по адресу мастера изделие дальше держится за свой ключ
    useEffect(() => {
        if (view.kind === 'product' && found && found.key !== view.ref) setView({ ...view, ref: found.key });
    }, [view, found?.key]);

    let body;
    if (!data) {
        body = <div className="ia-main"><div className="empty" style={{ height: '70vh' }}><span className="spin" /><b>Ищу платы на стенде</b>
            <p>{overview.error || 'Обхожу подсети ноутбука, это несколько секунд.'}</p></div></div>;
    } else if (data.scan.choose && !product) {
        body = <SubnetScreen scan={data.scan} />;
    } else if (assembling || view.kind === 'assemble' || (!product && products.length === 0 && view.kind !== 'product')) {
        // Сборка — только из ненастроенных плат; настроенные изделия в сети ей не мешают.
        // Пока окно сборки открыто, собираемое изделие уже видно в скане, но экран остаётся на сборке
        body = <FreshScreen overview={data} usb={usb.data} onOpen={master => { setAssembling(false); openAssembled(master); }} onAssembling={setAssembling}
            onBack={products.length > 0 && !assembling ? () => setView({ kind: 'list' }) : undefined} />;
    } else if (product) {
        body = <ProductPage key={product.key} product={product} overview={data} usb={usb.data} fleet={fleet.data}
            station={view.kind === 'product' ? view.station : undefined} lost={!!lost}
            onStation={station => setView({ kind: 'product', ref: product.key, station })}
            onBack={() => setView({ kind: 'list' })} onAssemble={assemble}
            onLogin={() => setDialog('login')} onUsb={usb.reload} />;
    } else if (view.kind === 'product') {
        // Изделие ещё не появлялось в этом запуске: ждём его, а не уходим к списку
        body = <div className="ia-main"><div className="empty" style={{ height: '70vh' }}><span className="spin" /><b>Жду изделие в сети стенда</b>
            <p>Оно появится само, как только мастер ответит.</p>
            <button className="btn btn--sm" onClick={() => setView({ kind: 'list' })}><Ico name="back" />Все изделия</button></div></div>;
    } else {
        body = <ListScreen overview={data} usb={usb.data} onOpen={(master, station) => setView({ kind: 'product', ref: master, station })} onAssemble={assemble} />;
    }

    return <div className="ia">
        <div className="ia-top">
            <div className="ia-mark" title={usb.data?.root}><b>RJD · Установка</b><span>флешка {shortRoot(usb.data?.root)}</span></div>
            <button className="ia-src" onClick={() => setDialog('usb')} title="Выпуски и профили на флешке, добавить файлы">
                <Ico name="usb" />Флешка · <b>{gb(usb.data?.free)}</b> свободно</button>
            <button className={`ia-src ${usb.data && !usb.data.latest ? 'is-warn' : ''}`} onClick={() => setDialog('usb')} title="Выпуски на флешке, добавить файл выпуска">
                <Ico name="pkg" />Последняя версия · <b>{usb.data?.latest?.label || 'нет на флешке'}</b></button>
            <button className={`ia-src ${fleet.data?.signed_in ? '' : 'is-warn'}`} onClick={() => setDialog('login')}>
                <Ico name="srv" />Сервер парка · <b>{fleet.data?.signed_in ? fleet.data.login : 'не вошли'}</b></button>
            <StandNet overview={data} onSettings={() => setDialog('settings')} />
        </div>
        <div className="ia-body">{body}</div>
        {dialog === 'login' && <LoginDialog fleet={fleet.data} usb={usb.data} onClose={() => { setDialog(null); fleet.reload(); }} />}
        {dialog === 'usb' && <UsbDialog usb={usb.data} onChanged={usb.reload} onClose={() => { setDialog(null); usb.reload(); }} />}
        {dialog === 'settings' && <SettingsDialog usb={usb.data} nets={data?.scan.nets || []} onClose={() => { setDialog(null); usb.reload(); }} />}
    </div>;
}

// Подсеть стенда в шапке: переключатель подсетей ноутбука и скан по кнопке
function StandNet({ overview, onSettings }: { overview: Overview | null; onSettings: () => void }) {
    const [error, setError] = useState<string | null>(null);
    const [forced, setForced] = useState(false);
    const scan = overview?.scan;
    const candidates = scan?.candidates || [];
    const pick = async (subnet: string) => {
        setError(null);
        try {
            await call('/api/subnet', { subnet });
        } catch (e) {
            setError((e as Error).message);
        }
    };
    const rescan = async () => {
        setForced(true);
        try {
            await call('/api/refresh', {});
        } catch (e) {
            setError((e as Error).message);
        }
        window.setTimeout(() => setForced(false), 1200);
    };
    // Фоновый скан идёт каждые 3 с и меньше секунды: значок крутится только после нажатия
    const busy = forced;
    return <div className="ia-net">
        {!scan ? <span>…</span> : candidates.length === 0 ? <><span className="dot err" /><span>Нет адреса в сети стенда</span></> : <>
            <span className={`dot ${scan.subnet ? 'ok' : 'acc'}`} />
            <Select className="uisel--auto ia-net-sel" value={scan.subnet || ''} invalid={!!error}
                title={error || 'Подсеть стенда: в ней установщик ищет платы, целиком каждые 3 с'} onChange={v => void pick(v)}
                options={[
                    ...candidates.map(c => ({ value: c.net, label: c.net, hint: [c.adapter, c.boards ? `плат ${c.boards}` : ''].filter(Boolean).join(' · ') })),
                    { value: '', label: scan.subnet ? 'Обойти все подсети заново' : scan.choose ? 'Выберите подсеть' : 'Все подсети' },
                ]} />
        </>}
        <button className="btn btn--sm" style={{ flexShrink: 0 }} onClick={() => void rescan()} disabled={busy} title="Сканировать подсеть стенда сейчас">
            {busy ? <span className="spin" /> : <Ico name="refresh" />}Скан</button>
        <button className="icon-btn" style={{ flexShrink: 0 }} onClick={onSettings} title="Настройки" aria-label="Настройки"><Ico name="gear" /></button>
    </div>;
}
