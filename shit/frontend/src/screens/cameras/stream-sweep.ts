import { useEffect, useRef, useState } from 'react';
import { api } from '../../services/api';
import type { ProbeReason, ProbeResult } from '../../types';
import { MAX_SUBSTREAM, MIN_SUBSTREAM, formatError } from './model';

export interface ProbeConnection {
    ip_adress: string;
    port: string;
    user: string;
    password: string;
    production: number;
}

/** Что опрос узнал о субпотоке. */
export interface FoundStream {
    substream: number;
    width: number;
    height: number;
    codec: string;
    fps: number;
}

const PROBE_TIMEOUT = 3;

// Отказы, после которых опрос прекращается
const FATAL_REASONS: ProbeReason[] = ['auth', 'unreachable'];

const FATAL_TEXT: Partial<Record<ProbeReason, string>> = {
    auth: 'Камера не приняла логин или пароль',
    unreachable: 'Камера не отвечает по этому адресу',
};

interface SweepOptions {
    deviceId: string;
    connection: ProbeConnection;
    /** Субпотоки, которые не опрашиваются: уже заведены */
    skip: number[];
    /** Смена ключа запускает обход заново; пустой — не опрашивать */
    runKey: string;
    /** Каждый найденный субпоток — сразу, не дожидаясь конца обхода */
    onFound?: (stream: FoundStream) => void;
    /** Камера остановила обход: auth — не приняла логин или пароль; один раз за серию */
    onFatal?: (reason: ProbeReason) => void;
    /** Спрашивается перед каждым субпотоком: true — обход ждёт, например пока на той же камере поднимается превью */
    paused?: () => boolean;
}

const PAUSE_POLL_MS = 250;
// Дольше пауза не держит: превью успевает подняться или сдаться
const MAX_PAUSE_MS = 25_000;

/** Последовательный опрос свободных субпотоков камеры: молчащие пропускаются, отказ доступа останавливает обход. */
export function useStreamSweep({ deviceId, connection, skip, runKey, onFound, onFatal, paused }: SweepOptions) {
    const [found, setFound] = useState<FoundStream[]>([]);
    const [current, setCurrent] = useState<number | null>(null);
    const [targets, setTargets] = useState<number[]>([]);
    const [error, setError] = useState('');
    // Почему камера остановила опрос: auth — не приняла логин или пароль
    const [fatal, setFatal] = useState<ProbeReason | null>(null);
    // Ключ серии, которая закончилась: итог прошлой серии не выдаётся за итог новой
    const [doneKey, setDoneKey] = useState<string | null>(null);
    const done = !runKey || doneKey === runKey;

    // Номер серии опроса; по нему чужая серия себя опознаёт
    const runRef = useRef(0);
    // Параметры берутся на старте серии: их смена без смены ключа серию не трогает
    const latest = useRef({ deviceId, connection, skip, onFound, onFatal, paused });
    latest.current = { deviceId, connection, skip, onFound, onFatal, paused };

    useEffect(() => {
        const run = ++runRef.current;
        const alive = () => runRef.current === run;
        const { deviceId: device, connection: conn, skip: used } = latest.current;
        const list: number[] = [];
        for (let n = MIN_SUBSTREAM; n <= MAX_SUBSTREAM; n++) if (!used.includes(n)) list.push(n);

        setFound([]);
        setError('');
        setFatal(null);
        setTargets(list);
        setCurrent(null);
        setDoneKey(null);
        if (!runKey) return;

        const sweep = async () => {
            for (const substream of list) {
                const holdUntil = Date.now() + MAX_PAUSE_MS;
                while (latest.current.paused?.() && Date.now() < holdUntil) {
                    await new Promise(resolve => window.setTimeout(resolve, PAUSE_POLL_MS));
                    if (!alive()) return;
                }
                if (!alive()) return;
                setCurrent(substream);
                try {
                    const result: ProbeResult = await api.probeStream(device, { ...conn, substream, timeout: PROBE_TIMEOUT });
                    if (!alive()) return;
                    if (result.result === 'success') {
                        const stream = {
                            substream,
                            width: result.width ?? 0,
                            height: result.height ?? 0,
                            codec: result.codec ?? '',
                            fps: result.fps ?? 0,
                        };
                        setFound(prev => (prev.some(f => f.substream === substream) ? prev : [...prev, stream]));
                        latest.current.onFound?.(stream);
                    } else if (result.reason && FATAL_REASONS.includes(result.reason)) {
                        setError(FATAL_TEXT[result.reason] ?? result.details ?? 'Опрос остановлен');
                        setFatal(result.reason);
                        latest.current.onFatal?.(result.reason);
                        break;
                    }
                    // Молчащий субпоток не показываем
                } catch (err) {
                    if (!alive()) return;
                    setError(formatError(err));
                    break;
                }
            }
            if (alive()) {
                setCurrent(null);
                setDoneKey(runKey);
            }
        };
        void sweep();

        return () => { runRef.current++; };
    }, [runKey]);

    const stop = () => {
        runRef.current++;
        setCurrent(null);
        setDoneKey(runKey);
    };

    const total = targets.length;
    const checked = current === null ? total : targets.indexOf(current) + 1;

    return { found, current, error, fatal, done, checked, total, stop };
}
