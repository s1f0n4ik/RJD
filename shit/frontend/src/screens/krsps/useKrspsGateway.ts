// Шлюз АС КРСПС для раздела: опросы и действия, общие для рабочего места и телефона
import { useCallback, useEffect, useRef, useState } from 'react';
import { useToast } from '../../app/Toast';
import { krspsApi } from '../../features/krsps/api/client';
import type { GwDevices, GwIntegrations, GwStatus, GwTime } from '../../features/krsps/types';
import type { Dictionaries } from '../../features/krsps/utils/dictionaries';
import { sameJson } from '../../utils/same-json';
import { configurationsApi, dictionariesOf } from '../configurations/api';

const STATUS_POLL_MS = 2000;
const TIME_POLL_MS = 5000;
const DEVICES_POLL_MS = 10_000;

// Наблюдателю (readOnly) списки интеграций и устройств шлюза закрыты (403) — их не просим
export function useKrspsGateway(readOnly: boolean) {
    const [status, setStatus] = useState<GwStatus | null>(null);
    const [failed, setFailed] = useState(false);
    const [integrations, setIntegrations] = useState<GwIntegrations | null>(null);
    const [devices, setDevices] = useState<GwDevices | null>(null);
    const [time, setTime] = useState<GwTime | null>(null);
    const [offsetMs, setOffsetMs] = useState(0);
    const [synced, setSynced] = useState(false);
    const [busy, setBusy] = useState(false);
    const [dicts, setDicts] = useState<Dictionaries>({});
    const toast = useToast();

    const alive = useRef(true);
    const statusRequest = useRef(0);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    const showToast = useCallback((text: string, tone: 'ok' | 'err' = 'ok') => toast(text, '', tone), [toast]);

    const refreshIntegrations = useCallback(async () => {
        try {
            const ints = await krspsApi.getIntegrations();
            if (alive.current) setIntegrations(ints);
        } catch {
            /* заглушка раздела покажет молчание шлюза */
        }
    }, []);

    // Статус обновляется раз в 2 с, последний снимок сохраняется при ошибке.
    useEffect(() => {
        let stop = false;
        let running = false;
        const tick = async () => {
            if (running) return;
            running = true;
            const request = ++statusRequest.current;
            try {
                const s = await krspsApi.getStatus();
                if (!stop && alive.current && request === statusRequest.current) {
                    setStatus(previous => sameJson(previous, s) ? previous : s);
                    setFailed(false);
                }
            } catch {
                if (!stop && alive.current && request === statusRequest.current) {
                    setFailed(true);
                }
            } finally {
                running = false;
            }
        };
        tick();
        const t = setInterval(tick, STATUS_POLL_MS);
        return () => {
            stop = true;
            clearInterval(t);
        };
    }, []);

    useEffect(() => {
        let stop = false;
        const tick = async () => {
            try {
                const t = await krspsApi.getTime();
                if (!stop && alive.current) {
                    setTime(t);
                    setOffsetMs(t.unix_ms - Date.now());
                    setSynced(true);
                }
            } catch {
                /* таймер продолжит идти локально */
            }
        };
        tick();
        const t = setInterval(tick, TIME_POLL_MS);
        return () => {
            stop = true;
            clearInterval(t);
        };
    }, []);

    // Устройства перечитываем регулярно: адаптер могли воткнуть после запуска
    const refreshDevices = useCallback(async () => {
        try {
            const d = await krspsApi.getDevices();
            if (alive.current) setDevices(d);
        } catch {
            /* имя устройства всегда можно ввести руками */
        }
    }, []);

    useEffect(() => {
        if (readOnly) return undefined;
        refreshIntegrations();
        refreshDevices();
        const t = setInterval(refreshDevices, DEVICES_POLL_MS);
        return () => clearInterval(t);
    }, [readOnly, refreshIntegrations, refreshDevices]);

    // Словари мастера для активной конфигурации: числа модулей расшифровываются по ним
    const ruleId = status?.id ?? integrations?.active ?? '';
    useEffect(() => {
        if (!ruleId) return;
        let stop = false;
        configurationsApi.getRules(ruleId)
            .then(r => { if (!stop) setDicts(dictionariesOf(r.settings)); })
            .catch(() => { if (!stop) setDicts({}); });
        return () => {
            stop = true;
        };
    }, [ruleId]);

    // Действие со шлюзом: после него свежий статус и тост; true — действие прошло
    const run = useCallback(
        async (fn: () => Promise<unknown>, okMsg: string): Promise<boolean> => {
            setBusy(true);
            try {
                await fn();
                const request = ++statusRequest.current;
                const s = await krspsApi.getStatus().catch(() => null);
                if (alive.current && s && request === statusRequest.current) { setStatus(s); setFailed(false); }
                await refreshIntegrations();
                if (alive.current) showToast(okMsg);
                return true;
            } catch (e) {
                if (alive.current) showToast(e instanceof Error ? e.message : 'Ошибка запроса', 'err');
                return false;
            } finally {
                if (alive.current) setBusy(false);
            }
        },
        [refreshIntegrations, showToast],
    );

    // Снимок времени после смены пояса: часы обновляются сразу
    const setTimeSnapshot = useCallback((t: GwTime) => {
        setTime(t);
        setOffsetMs(t.unix_ms - Date.now());
        setSynced(true);
    }, []);

    return { status, failed, integrations, devices, time, offsetMs, synced, setTimeSnapshot, busy, dicts, run };
}
