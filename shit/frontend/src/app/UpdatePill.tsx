import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from './Icons';
import { isAdmin } from './role';
import { updateApi, type UpLock } from '../screens/settings/update-api';

const SLOW_MS = 5000;
const FAST_MS = 2000;
const PHASE: Record<string, string> = { delivery: 'доставка', install: 'установка', master: 'часть мастера', rollback: 'откат' };

// Ход обновления для плашки и полосы: один опрос на всё приложение; пока мастер перезапускает службы, держится последняя фаза
export function useUpdateLock(): UpLock | null {
    const [lock, setLock] = useState<UpLock | null>(null);
    const busy = !!lock?.busy;

    useEffect(() => {
        let alive = true;
        const load = () => updateApi.lock()
            .then(next => { if (alive) setLock(next); })
            .catch(() => undefined);
        void load();
        const timer = window.setInterval(() => void load(), busy ? FAST_MS : SLOW_MS);
        return () => { alive = false; window.clearInterval(timer); };
    }, [busy]);
    return lock;
}

// Плашка хода обновления в верхней панели на любом экране
export function UpdatePill({ role, lock }: { role: string; lock: UpLock | null }) {
    const navigate = useNavigate();
    if (!lock?.busy) return null;
    const label = `${lock.kind === 'revert' ? 'Возврат версии' : 'Обновление'}: ${PHASE[lock.phase ?? ''] ?? 'завершение'}`;
    const ring = <i className="ring is-wait" />;

    return isAdmin(role)
        ? <button type="button" className="pill pill--job" onClick={() => navigate('/settings/update')}>{ring}{label}</button>
        : <span className="pill pill--job">{ring}{label}</span>;
}

// Полоса под верхней панелью для всех ролей: идёт обновление системы, работа машины прерывается на время установки
export function UpdateBanner({ lock }: { lock: UpLock | null }) {
    if (!lock?.busy) return null;
    const what = lock.kind === 'revert' ? 'Идёт возврат предыдущей версии системы' : 'Идёт обновление системы';
    const target = lock.target_label ? ` до ${lock.target_label}` : '';
    return (
        <div className="update-banner" role="status">
            <Icon name="warn" size={15} />
            <span>
                <b>{what}{target}</b>
                {lock.remote ? ' — запущено с сервера парка.' : '.'} Видео и обнаружения могут прерываться на несколько минут, службы
                перезапускаются сами.
            </span>
        </div>
    );
}
