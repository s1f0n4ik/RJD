import { useEffect, useState } from 'react';
import { loadDevices } from '../services/devices';

/**
 * Шлагбаум перед приложением: реестр устройств должен лежать в кэше до
 * первого рендера — экраны читают getDevices() синхронно прямо в разметке.
 *
 * Ожидание закрывает сплэш из index.html: он уже на экране к моменту, когда
 * этот компонент монтируется, и снимается только при уходе из ожидания.
 * Поэтому в ожидании здесь рендерится null: два спиннера подряд не нужны.
 */

// Страховка от подвисшего nginx: живой бэкенд отвечает из памяти за миллисекунды
const TIMEOUT_MS = 8000;

export function Bootstrap({ children }: { children: React.ReactNode }) {
    const [ready, setReady] = useState(false);

    // Мастер не ответил — приложение всё равно открывается: реестр дочитают SystemContext и сокет
    useEffect(() => {
        let alive = true;
        const controller = new AbortController();
        // AbortSignal.timeout не используется: версия движка на плате не гарантирована
        const timer = window.setTimeout(() => controller.abort(), TIMEOUT_MS);
        loadDevices(controller.signal)
            .catch((e: unknown) => console.warn('device registry not loaded at start:', e))
            .finally(() => {
                window.clearTimeout(timer);
                if (alive) setReady(true);
            });
        return () => { alive = false; };
    }, []);

    useEffect(() => {
        if (ready) document.getElementById('boot')?.remove();
    }, [ready]);

    return ready ? <>{children}</> : null;
}
