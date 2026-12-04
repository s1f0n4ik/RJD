import { useState } from 'react';
import { gb, usePoll, type Overview, type StationKey, type UsbInfo } from './api';
import { LoginDialog, SettingsDialog } from './dialogs';
import { Ico } from './parts';
import { ProductPage } from './product';
import { FreshScreen, ListScreen } from './stand';

export interface Fleet {
    signed_in: boolean;
    address: string;
    login: string;
}

function shortRoot(root?: string): string {
    const parts = (root || '').split(/[\\/]/).filter(Boolean);
    return parts.length > 2 ? `${parts[0]}\\…\\${parts[parts.length - 1]}` : parts.join('\\') || '…';
}

type View = { kind: 'auto' } | { kind: 'list' } | { kind: 'product'; master: string; station?: StationKey };

function fromHash(): View {
    const [, kind, master, station] = window.location.hash.replace(/^#/, '').split('/');
    if (kind === 'product' && master) return { kind: 'product', master, station: (station || undefined) as StationKey | undefined };
    return kind === 'list' ? { kind: 'list' } : { kind: 'auto' };
}

export function App() {
    const overview = usePoll<Overview>('/api/overview', 2000);
    const usb = usePoll<UsbInfo>('/api/usb', 10000);
    const fleet = usePoll<Fleet>('/api/fleet', 5000);
    const [view, setViewState] = useState<View>(fromHash);
    const setView = (next: View) => {
        setViewState(next);
        window.location.hash = next.kind === 'product' ? `/product/${next.master}${next.station ? '/' + next.station : ''}` : next.kind === 'list' ? '/list' : '';
    };
    const [dialog, setDialog] = useState<'login' | 'settings' | null>(null);

    const data = overview.data;
    const products = data?.products || [];
    const opened = view.kind === 'product' ? products.find(p => p.master === view.master) : null;
    const single = view.kind === 'auto' && products.length === 1 ? products[0] : null;
    const product = opened || single;

    let body;
    if (!data) {
        body = <div className="ia-main"><div className="empty" style={{ height: '70vh' }}><span className="spin" /><b>Ищу платы на стенде</b>
            <p>{overview.error || 'Обхожу подсети ноутбука, это занимает до 20 секунд.'}</p></div></div>;
    } else if (product) {
        body = <ProductPage key={product.master} product={product} overview={data} usb={usb.data} fleet={fleet.data}
            station={view.kind === 'product' ? view.station : undefined}
            onStation={station => setView({ kind: 'product', master: product.master, station })}
            onBack={products.length > 1 ? () => setView({ kind: 'list' }) : undefined}
            onLogin={() => setDialog('login')} onUsb={usb.reload} />;
    } else if (products.length === 0) {
        body = <FreshScreen overview={data} usb={usb.data} onOpen={master => setView({ kind: 'product', master, station: 'net' })} />;
    } else {
        body = <ListScreen overview={data} usb={usb.data} onOpen={(master, station) => setView({ kind: 'product', master, station })} />;
    }

    const netError = overview.data && overview.data.scan.nets.length === 0;
    return <div className="ia">
        <div className="ia-top">
            <div className="ia-mark" title={usb.data?.root}><b>RJD · Установка</b><span>флешка {shortRoot(usb.data?.root)}</span></div>
            <div className="ia-src"><Ico name="usb" />Флешка · <b>{gb(usb.data?.free)}</b> свободно</div>
            <div className="ia-src"><Ico name="pkg" />Последняя версия · <b>{usb.data?.latest?.label || 'нет на флешке'}</b></div>
            <button className={`ia-src ${fleet.data?.signed_in ? '' : 'is-warn'}`} onClick={() => setDialog('login')}>
                <Ico name="srv" />Сервер парка · <b>{fleet.data?.signed_in ? fleet.data.login : 'не вошли'}</b></button>
            <div className="ia-net">
                {netError ? <><span className="dot err" /><span>Нет адреса в сети стенда</span></>
                    : <><span className={`dot ${data?.scan.scanning ? 'acc' : 'ok'}`} />
                        <span>Стенд <span className="num">{data?.scan.nets.join(', ') || '…'}</span> · опрос каждые 3 с</span></>}
                <button className="icon-btn" onClick={() => setDialog('settings')} title="Настройки" aria-label="Настройки"><Ico name="gear" /></button>
            </div>
        </div>
        <div className="ia-body">{body}</div>
        {dialog === 'login' && <LoginDialog fleet={fleet.data} usb={usb.data} onClose={() => { setDialog(null); fleet.reload(); }} />}
        {dialog === 'settings' && <SettingsDialog usb={usb.data} nets={data?.scan.nets || []} onClose={() => { setDialog(null); usb.reload(); }} />}
    </div>;
}
