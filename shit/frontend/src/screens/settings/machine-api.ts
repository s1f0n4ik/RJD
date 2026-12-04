import { useCallback, useEffect, useRef, useState } from 'react';
import { sameJson } from '../../utils/same-json';

// Машина мастера, как её отдаёт служба обновления мастера через /api/update/machine

export type LedSignal = 'ok' | 'cameras_up' | 'camera_lost' | 'slots' | 'containers' | 'mc_down' | 'boot' | 'setup' | 'update';

export interface LedLine {
    name: string;
    gpio: string;
    chip: string;
    line: number;
    // Кто держит линию по данным ядра; null — свободна
    consumer: string | null;
}

export interface MachineLeds {
    // on — индикация работает, off — выключена, busy — линии держит чужой процесс, none — службы нет
    mode: 'on' | 'off' | 'busy' | 'none';
    enabled: boolean;
    state: LedSignal | null;
    testing: boolean;
    lines: LedLine[];
    // Светодиод горит при низком уровне на ножке; на SPARK — при высоком (ключ BSS138)
    active_low: boolean;
}

export interface MachineUart {
    // pending_* — оверлей уже изменён, порт появится или пропадёт после перезагрузки
    state: 'off' | 'pending_on' | 'on' | 'pending_off';
    overlay: string;
    overlay_file: boolean;
    port: string;
    holder: { pid: number; name: string } | null;
    modbus: boolean;
}

export interface Machine {
    model: string | null;
    soc: string | null;
    memory: number | null;
    // Orange Pi 5 Max: у остальных плат блоков светодиодов и UART6 нет
    supported: boolean;
    leds: MachineLeds | null;
    uart6: MachineUart | null;
    roles: string[];
    name: string | null;
    ip: string | null;
}

export class MachineError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

const authHeaders = (): Record<string, string> => {
    const token = localStorage.getItem('token');
    return token ? { Authorization: `Bearer ${token}` } : {};
};

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetch(`/api/update${path}`, {
        method,
        headers: { ...authHeaders(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
        const data = await response.json().catch(() => null) as { detail?: string } | null;
        throw new MachineError(response.status, data?.detail || `HTTP ${response.status}`);
    }
    return response.json() as Promise<T>;
}

export const machineApi = {
    get: () => call<Machine>('/machine'),
    leds: (on: boolean) => call<Machine>('/machine/leds', 'POST', { on }),
    test: () => call<Machine>('/machine/leds/test', 'POST'),
    level: (activeLow: boolean) => call<Machine>('/machine/leds/level', 'POST', { active_low: activeLow }),
    uart6: (on: boolean) => call<Machine>('/machine/uart6', 'POST', { on }),
    reboot: () => call<{ ok: boolean }>('/machine/reboot', 'POST'),
};

// Состояние машины с опросом; при сбое остаются последние данные
export function useMachine(everyMs: number) {
    const [machine, setMachine] = useState<Machine | null>(null);
    const [failed, setFailed] = useState(false);
    // Код ответа последнего сбоя: 404 — бэкенд без ручки машины, 0 — нет связи
    const [status, setStatus] = useState(0);
    const request = useRef(0);
    const applied = useRef(0);

    const load = useCallback(async () => {
        const token = ++request.current;
        try {
            const next = await machineApi.get();
            if (token < applied.current) return;
            applied.current = token;
            setMachine(previous => (sameJson(previous, next) ? previous : next));
            setFailed(false);
        } catch (e) {
            if (token < applied.current) return;
            applied.current = token;
            setFailed(true);
            setStatus(e instanceof MachineError ? e.status : 0);
        }
    }, []);

    useEffect(() => {
        void load();
        const timer = window.setInterval(() => void load(), everyMs);
        return () => window.clearInterval(timer);
    }, [load, everyMs]);

    // Ответ команды — уже свежий снимок, опроса не ждём
    const put = useCallback((next: Machine) => {
        applied.current = ++request.current;
        setMachine(next);
        setFailed(false);
    }, []);

    return { machine, failed, status, put, reload: load };
}
