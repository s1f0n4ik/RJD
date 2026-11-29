/**
 * Вспомогательное для состояний ячейки: отсчёт «с момента потери» и одно сообщение поверх
 * идущего видео (показывается строкой CellNote, без плашек).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ruText } from '../../components/webrtc/error-codes';

const FLASH_HIDE_MS = 6000;

export interface Flash {
    text: string;
    code: number | null;
    /** err — отказ, info — обычное уведомление */
    tone: 'err' | 'info';
}

// Минуты и секунды с момента потери
function sinceText(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Отсчёт с момента потери, обновляется раз в секунду
export function Since({ since }: { since: number }) {
    const [now, setNow] = useState(Date.now());
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, []);
    return <span className="t">{sinceText(now - since)}</span>;
}

/**
 * Одно сообщение на ячейку: новое вытесняет старое, отсчёт начинается заново.
 * В ячейке 2×2 стопка сообщений нечитаема, а история есть в логах.
 */
export function useFlash() {
    const [flash, setFlash] = useState<Flash | null>(null);
    const timerRef = useRef<number | null>(null);

    const hide = useCallback(() => {
        setFlash(null);
        if (timerRef.current) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
        }
    }, []);

    const show = useCallback((text: string, code: number | null = null, tone: Flash['tone'] = 'err') => {
        // Английское и служебное из устройства оператору не показываем
        setFlash({ text: ruText(text, 'Ошибка камеры'), code, tone });
        if (timerRef.current) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            setFlash(null);
        }, FLASH_HIDE_MS);
    }, []);

    useEffect(() => () => {
        if (timerRef.current) window.clearTimeout(timerRef.current);
    }, []);

    return { flash, show, hide };
}
