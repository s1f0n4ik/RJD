import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { isAdmin } from './role';
import { RA_STATE, remoteApi, type RaStatus } from '../screens/settings/remote-api';

const POLL_MS = 10000;

// Связь мастера с сервером парка: только администратору и только при включённом доступе
export function RemotePill({ role }: { role: string }) {
    const navigate = useNavigate();
    const admin = isAdmin(role);
    const [status, setStatus] = useState<RaStatus | null>(null);

    useEffect(() => {
        if (!admin) return undefined;
        let alive = true;
        const load = () => remoteApi.status()
            .then(next => { if (alive) setStatus(next); })
            .catch(() => { if (alive) setStatus(null); });
        void load();
        const timer = window.setInterval(() => void load(), POLL_MS);
        return () => { alive = false; window.clearInterval(timer); };
    }, [admin]);

    if (!admin || !status?.enabled) return null;
    const state = RA_STATE[status.state];
    if (!state.pill) return null;
    const tone = state.tone === 'ok' ? ' ok' : state.tone === 'err' ? ' err' : '';

    return (
        <button type="button" className={`pill${tone}`} onClick={() => navigate('/settings/remote')}>
            <span className="dot" style={state.tone === 'wait' ? { background: 'var(--acc)' } : undefined} />
            {state.pill}
        </button>
    );
}
