import { useEffect, useState } from 'react';
import { Icon } from './Icons';
import { authPolicy } from '../utils/auth';

interface Entrance {
    name: string;
    portal: string;
}

// Сведения отдаёт прокси сервера парка, машина их не знает; прежний сервер ответит 404 — плашка без имени и ссылки
async function loadEntrance(signal: AbortSignal): Promise<Entrance | null> {
    const res = await fetch('/api/remote/entrance', { signal, cache: 'no-store' });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    const name = body?.machine?.name;
    const portal = body?.portal;
    if (typeof name !== 'string' || typeof portal !== 'string') return null;
    let url: URL;
    try {
        url = new URL(portal, window.location.href);
    } catch {
        return null;
    }
    return url.protocol === 'https:' ? { name, portal: url.href } : null;
}

// Приложение открыто через сервер парка (удалённый вход): видно всем ролям, по нажатию — список машин портала
export function RemoteEntrancePill() {
    const remote = authPolicy().entrance === 'remote';
    const [entrance, setEntrance] = useState<Entrance | null>(null);

    useEffect(() => {
        if (!remote) return undefined;
        const controller = new AbortController();
        loadEntrance(controller.signal).then(setEntrance, () => undefined);
        return () => controller.abort();
    }, [remote]);

    if (!remote) return null;
    const label = (
        <>
            <Icon name="link" size={12} />
            <span className="remote-pill-text">{entrance ? `Удалённо · ${entrance.name}` : 'Удалённо'}</span>
        </>
    );
    if (!entrance) {
        return <span className="pill remote-pill" data-tip="Открыто через сервер парка">{label}</span>;
    }
    return (
        <a className="pill remote-pill" href={entrance.portal} data-tip="Открыто через сервер парка · к списку машин">
            {label}
        </a>
    );
}
