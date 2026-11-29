// Данные парка для всех экранов: машины и заявки, обновление по событиям сервера (SSE), общий фильтр.
// Каждый список — со своим состоянием загрузки, ошибкой и временем последнего успеха; поздний ответ не возвращает прошлое
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, API } from './api';
import { emptyFilters, type Filters } from './filters';
import { toMachine, type ApiMachine, type ApiRequest, type Machine } from './model';

// Длительности «на связи N мин» пересчитываются без запросов к серверу
const TICK_MS = 30_000;
// Окно объединения событий: от первого события, а не от последнего — поток событий не откладывает обновление навсегда
const BATCH_MS = 250;

interface Resource<T> {
    data: T;
    loaded: boolean;
    error: string;
    // Время последнего успешного чтения
    at: number;
    // События сервера оборвались после этого чтения: показанное могло устареть до следующего успешного чтения
    stale: boolean;
}

interface FleetState {
    machines: Machine[];
    requests: ApiRequest[];
    // Машины прочитаны хотя бы раз; ошибка последнего чтения машин; время последнего успеха
    loaded: boolean;
    error: string;
    updatedAt: number;
    requestsLoaded: boolean;
    requestsError: string;
    // Список машин или заявок мог устареть: события оборвались, а перечитать ещё не удалось
    stale: boolean;
    requestsStale: boolean;
    domain: string;
    filters: Filters;
    setFilters: (update: (f: Filters) => Filters) => void;
    reload: () => Promise<void>;
}

const Context = createContext<FleetState | null>(null);
const initial = <T,>(data: T): Resource<T> => ({ data, loaded: false, error: '', at: 0, stale: false });
const message = (err: unknown) => (err instanceof Error ? err.message : 'нет ответа');

export function FleetProvider({ children }: { children: ReactNode }) {
    const [machinesRes, setMachinesRes] = useState<Resource<ApiMachine[]>>(() => initial([]));
    const [requestsRes, setRequestsRes] = useState<Resource<ApiRequest[]>>(() => initial([]));
    const [domain, setDomain] = useState('');
    const [now, setNow] = useState(Date.now());
    const [filters, setFilterState] = useState<Filters>(emptyFilters);
    // Номера запросов по спискам: данные — только новее показанных; ошибка — только новее показанных данных и прежней ошибки.
    // Быстрая ошибка второго чтения не отбрасывает успешный ответ первого
    const issued = useRef({ machines: 0, requests: 0 });
    const shown = useRef({ machines: 0, requests: 0 });
    const failed = useRef({ machines: 0, requests: 0 });
    const timer = useRef<number | undefined>(undefined);

    const loadMachines = useCallback(async () => {
        const seq = ++issued.current.machines;
        try {
            const body = await api<{ machines: ApiMachine[]; domain: string }>('/machines');
            if (seq <= shown.current.machines) return;
            shown.current.machines = seq;
            const error = seq > failed.current.machines;
            setMachinesRes(prev => ({ data: body.machines, loaded: true, error: error ? '' : prev.error, at: Date.now(), stale: false }));
            setDomain(body.domain);
            setNow(Date.now());
        } catch (err) {
            if (seq <= shown.current.machines || seq <= failed.current.machines) return;
            failed.current.machines = seq;
            setMachinesRes(prev => ({ ...prev, error: message(err) }));
        }
    }, []);
    const loadRequests = useCallback(async () => {
        const seq = ++issued.current.requests;
        try {
            const body = await api<{ requests: ApiRequest[] }>('/requests');
            if (seq <= shown.current.requests) return;
            shown.current.requests = seq;
            const error = seq > failed.current.requests;
            setRequestsRes(prev => ({ data: body.requests, loaded: true, error: error ? '' : prev.error, at: Date.now(), stale: false }));
        } catch (err) {
            if (seq <= shown.current.requests || seq <= failed.current.requests) return;
            failed.current.requests = seq;
            setRequestsRes(prev => ({ ...prev, error: message(err) }));
        }
    }, []);

    // Совпадение заявки с карточкой сервер считает по текущим карточкам: при изменении парка перечитываются оба списка
    const reload = useCallback(async () => {
        await Promise.all([loadMachines(), loadRequests()]);
    }, [loadMachines, loadRequests]);

    useEffect(() => {
        void reload();
        const source = new EventSource(`${API}/events`);
        source.addEventListener('changed', () => {
            if (timer.current !== undefined) return;
            timer.current = window.setTimeout(() => {
                timer.current = undefined;
                void reload();
            }, BATCH_MS);
        });
        // После обрыва событий браузер переподключается сам; пропущенное забирается целиком, пометка снимается только успешным чтением
        source.addEventListener('hello', () => void reload());
        // Поток оборвался: оба списка помечаются устаревшими; обычный запрос проверяет сессию (401 — на форму входа)
        source.addEventListener('error', () => {
            setMachinesRes(prev => ({ ...prev, stale: true }));
            setRequestsRes(prev => ({ ...prev, stale: true }));
            void api('/me').catch(() => undefined);
        });
        const tick = window.setInterval(() => setNow(Date.now()), TICK_MS);
        return () => {
            source.close();
            window.clearInterval(tick);
            window.clearTimeout(timer.current);
            timer.current = undefined;
        };
    }, [reload]);

    const machines = useMemo(() => machinesRes.data.map(m => toMachine(m, now)), [machinesRes.data, now]);
    const setFilters = useCallback((update: (f: Filters) => Filters) => setFilterState(f => update(f)), []);
    const value = useMemo(() => ({
        machines, requests: requestsRes.data, loaded: machinesRes.loaded, error: machinesRes.error, updatedAt: machinesRes.at,
        requestsLoaded: requestsRes.loaded, requestsError: requestsRes.error, stale: machinesRes.stale, requestsStale: requestsRes.stale,
        domain, filters, setFilters, reload,
    }), [machines, requestsRes, machinesRes.loaded, machinesRes.error, machinesRes.at, machinesRes.stale, domain, filters, setFilters, reload]);
    return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useFleet(): FleetState {
    const value = useContext(Context);
    if (!value) throw new Error('useFleet outside FleetProvider');
    return value;
}
