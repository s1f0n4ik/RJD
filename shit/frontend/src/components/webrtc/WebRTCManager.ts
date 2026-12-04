/**
 * WebRTCManager
 *
 * Управляет RTCPeerConnection. Не знает о WebSocket напрямую —
 * общается с сигналингом через колбэки (onSendIce, onSendAnswer, onSendClose).
 *
 * Правила:
 *  - Любое закрытие PC (ручное или по ошибке) → вызывает onSendClose
 *  - Если закрылось не намеренно → вызывает onNeedReconnect
 *  - destroy() — единственная точка ручного останова
 */

import { authPolicy } from '../../utils/auth';

export type RTCStatus = 'idle' | 'connecting' | 'connected' | 'failed';

export interface RTCHandlers {
    /** Отправить ICE-кандидата через сигналинг */
    onSendIce: (candidate: RTCIceCandidateInit) => void;
    /** Отправить SDP-answer через сигналинг */
    onSendAnswer: (sdp: string) => void;
    /**
     * Уведомить сигналинг о закрытии сессии.
     * Вызывается при ЛЮБОМ закрытии PeerConnection.
     */
    onSendClose: () => void;
    /**
     * Вызывается, если PC закрылся НЕ по команде destroy().
     * WebSocketManager / родитель должен инициировать новый connection-request.
     */
    onNeedReconnect: (reason: string) => void;
    /** Изменение статуса */
    onStatusChange?: (status: RTCStatus) => void;
    /** Получен видеопоток */
    onTrack?: (stream: MediaStream) => void;
}

const ICE_SERVERS: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    {
        urls: 'turn:172.25.78.169:3478',
        username: 'niac',
        credential: 'VniiTest',
    },
];

// Список ICE от мастера (на удалённом входе — от сервера); пустой или недоступный — ICE_SERVERS. Берётся заново, когда
// подходит срок его учётных данных, а список без срока — раз в ICE_RECHECK_MS
let iceConfig: RTCConfiguration = { iceServers: ICE_SERVERS };
let iceRequest: Promise<void> | null = null;
// До какого времени (мс) полученный список годен для новых соединений; конец срока его учётных данных (0 — без срока)
let iceValidUntil = 0;
let iceExpiresAt = 0;
// Поколение запроса: ответ прежнего запроса (до перезагрузки списка) не перетирает свежий. Новое поколение будит
// плееры, ждущие прежний запрос
let iceGeneration = 0;
let wakeWaiters: () => void = () => {};
let generationChanged = new Promise<void>(resolve => { wakeWaiters = resolve; });
// Сколько плеер ждёт список перед запросом камеры; столько же длится сам запрос с чтением тела
const ICE_WAIT_MS = 3000;
const ICE_RECHECK_MS = 5 * 60_000;
// Новый список — раньше конца срока учётных данных: открытая с ним сессия ещё успеет установиться
const ICE_EARLY_MS = 10 * 60_000;

function loadIceConfig(): Promise<void> {
    if (iceRequest && Date.now() < iceValidUntil) return iceRequest;
    const generation = ++iceGeneration;
    wakeWaiters();
    generationChanged = new Promise<void>(resolve => { wakeWaiters = resolve; });
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), ICE_WAIT_MS);
    iceValidUntil = Infinity;
    const request = fetch('/api/remote/ice', { signal: controller.signal })
        .then(response => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
        .then((body: { ice_servers?: RTCIceServer[] | null; relay_only?: boolean; expires?: number | null }) => {
            if (generation !== iceGeneration) return;
            // null — у браузера свои адреса; список, в том числе пустой, — как есть (администратор выключил встроенные)
            const servers = Array.isArray(body.ice_servers) ? body.ice_servers : ICE_SERVERS;
            iceConfig = { iceServers: servers, ...(body.relay_only ? { iceTransportPolicy: 'relay' as const } : {}) };
            iceExpiresAt = typeof body.expires === 'number' ? body.expires * 1000 : 0;
            iceValidUntil = iceExpiresAt ? Math.max(Date.now(), iceExpiresAt - ICE_EARLY_MS) : Date.now() + ICE_RECHECK_MS;
        })
        .catch(error => {
            if (generation !== iceGeneration) return;
            console.warn('[RTCManager] ICE list unavailable, using defaults:', error);
            // Следующий плеер попробует снова
            iceRequest = null;
            iceValidUntil = 0;
        })
        .finally(() => window.clearTimeout(timer));
    iceRequest = request;
    return request;
}

// Список ICE на мастере изменён в этой вкладке: берётся заново сразу, чтобы плееры,
// открытые после сохранения, уже получили новый
export function reloadIceConfig(): void {
    iceValidUntil = 0;
    void loadIceConfig();
}

// Плеер запрашивает камеру после списка ICE (не дольше ICE_WAIT_MS): соединение создаётся уже с ним, а не со встроенным.
// Список перезагрузили, пока ждали, — ждать нового в пределах того же срока
export async function iceConfigReady(): Promise<void> {
    const deadline = Date.now() + ICE_WAIT_MS;
    for (;;) {
        const request = loadIceConfig();
        const generation = iceGeneration;
        const left = deadline - Date.now();
        if (left <= 0) return;
        await Promise.race([request, generationChanged, new Promise<void>(resolve => window.setTimeout(resolve, left))]);
        if (generation === iceGeneration || Date.now() >= deadline) return;
    }
}

// Настройки соединения: удалённый вход — только через ретранслятор, по политике входа, даже если список не получен.
// Срок учётных данных прошёл, а новый список не получен — встроенные адреса
export function peerConfig(): RTCConfiguration {
    const base = iceExpiresAt && Date.now() >= iceExpiresAt ? { iceServers: ICE_SERVERS } : iceConfig;
    return authPolicy().entrance === 'remote' ? { ...base, iceTransportPolicy: 'relay' } : base;
}

// Адрес не из интернета: частные сети, CGNAT, loopback, link-local, IPv6 ULA, имя mDNS
const NOT_PUBLIC = /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd]|fe[89ab])|\.local$/i;

// Кандидат платы, которому coturn сервера парка откажет в разрешении: не relay и адрес не из интернета.
// На отказ Chrome сразу убирает пару и, если пар не осталось, переводит соединение в failed до прихода relay платы
export function deniedByRelay(candidate: string): boolean {
    const fields = candidate.trim().split(/\s+/);
    return fields[7] !== 'relay' && NOT_PUBLIC.test(fields[4] ?? '');
}

export class WebRTCManager {
    private readonly handlers: RTCHandlers;

    private reconnectLocked = false;

    private pc: RTCPeerConnection | null = null;
    // Соединение только через ретранслятор (удалённый вход)
    private relayOnly = false;
    private destroyed = false;

    constructor(handlers: RTCHandlers) {
        this.handlers = handlers;
        void loadIceConfig();
    }

    // ─── Публичный API ──────────────────────────────────────────────────────

    /**
     * Создать RTCPeerConnection и начать переговоры.
     * Вызывается после получения connection:success от камеры.
     */
    createPeerConnection(): void {
        if (this.destroyed) {
            console.warn('[RTCManager] Cannot create PC — destroyed');
            return;
        }
        if (this.pc) {
            console.warn('[RTCManager] PC already exists, ignoring');
            return;
        }

        this.reconnectLocked = false;

        console.log('[RTCManager] Creating RTCPeerConnection');
        this.handlers.onStatusChange?.('connecting');

        const config = peerConfig();
        this.relayOnly = config.iceTransportPolicy === 'relay';
        const pc = new RTCPeerConnection(config);
        this.pc = pc;

        pc.addTransceiver('video', { direction: 'recvonly' });

        pc.onicecandidate = (event) => {
            if (this.pc !== pc) return;
            if (event.candidate) {
                console.log('[RTCManager] → ICE candidate');
                this.handlers.onSendIce({
                    candidate: event.candidate.candidate,
                    sdpMLineIndex: event.candidate.sdpMLineIndex,
                    sdpMid: event.candidate.sdpMid ?? undefined,
                    usernameFragment: event.candidate.usernameFragment ?? undefined,
                });
            }
        };

        pc.ontrack = (event) => {
            if (this.pc !== pc) return;
            console.log('[RTCManager] 🎥 Got video track');
            this.handlers.onStatusChange?.('connected');
            this.handlers.onTrack?.(event.streams[0]);
        };

        pc.onconnectionstatechange = () => {
            if (this.pc !== pc) return;
            const state = pc.connectionState;
            console.log('[RTCManager] Connection state:', state);

            if (state === 'failed' || state === 'closed') {
                if (this.reconnectLocked || this.destroyed) return;

                this.reconnectLocked = true;

                this.handlers.onStatusChange?.('failed');
                // Уведомляем сигналинг о закрытии сессии
                this.handlers.onSendClose();
                // Очищаем PC
                this.teardownPC(pc);
                // Если не мы инициировали закрытие — просим реконнект
                if (!this.destroyed) {
                    this.handlers.onNeedReconnect(`pc_state=${state}`);
                }
            }
        };

        pc.oniceconnectionstatechange = () => {
            if (this.pc !== pc) return;
            console.log('[RTCManager] ICE state:', pc.iceConnectionState);
        };
    }

    /**
     * Обработать входящий SDP-offer от камеры.
     */
    async handleOffer(sdp: string): Promise<void> {
        if (this.destroyed || !this.pc) {
            console.warn('[RTCManager] handleOffer: no active PC');
            return;
        }

        const pc = this.pc;
        console.log('[RTCManager] Processing SDP offer');

        try {
            await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp }));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);

            if (this.pc === pc && answer.sdp) {
                console.log('[RTCManager] → SDP answer');
                this.handlers.onSendAnswer(answer.sdp);
            }
        } catch (err) {
            console.error('[RTCManager] SDP error:', err);
            // SDP-ошибка — закрываем текущую сессию и просим реконнект
            this.handlers.onSendClose();
            this.teardownPC(pc);
            if (!this.destroyed) {
                this.handlers.onNeedReconnect(`sdp_error`);
            }
        }
    }

    /**
     * Добавить входящий ICE-кандидат.
     */
    async handleRemoteIce(init: RTCIceCandidateInit): Promise<void> {
        if (this.destroyed || !this.pc) return;
        if (this.relayOnly && init.candidate && deniedByRelay(init.candidate)) {
            console.log('[RTCManager] Skipped remote ICE unreachable through relay');
            return;
        }
        try {
            await this.pc.addIceCandidate(new RTCIceCandidate(init));
            console.log('[RTCManager] ✅ Added remote ICE');
        } catch (err) {
            console.error('[RTCManager] ICE add error:', err);
        }
    }

    /**
     * Принудительно закрыть PC.
     * Обязательно вызывается когда:
     *   - WS закрылся (сигналинг пропал)
     *   - Родитель явно хочет завершить сессию
     *
     * Отправляет close через сигналинг (если wsManager.isOpen).
     */
    close(sendCloseMsg = true): void {
        if (!this.pc) return;
        const pc = this.pc;
        console.log('[RTCManager] close() called, sendClose:', sendCloseMsg);
        if (sendCloseMsg) {
            this.handlers.onSendClose();
        }
        this.teardownPC(pc);
    }

    /**
     * Финальный останов — больше никаких реконнектов.
     */
    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        console.log('[RTCManager] destroy()');
        this.close(true);
    }

    /** Задержка показа видео, мс; null — как решит браузер. Без поддержки jitterBufferTarget ничего не меняет */
    setVideoDelay(ms: number | null): void {
        this.pc?.getReceivers().forEach(receiver => {
            if (receiver.track?.kind === 'video') receiver.jitterBufferTarget = ms;
        });
    }

    /** Сырая статистика соединения; null — сессии нет */
    async getStats(): Promise<RTCStatsReport | null> {
        if (!this.pc) return null;
        try {
            return await this.pc.getStats();
        } catch {
            return null;
        }
    }

    get isConnecting(): boolean {
        return this.pc?.connectionState === 'connecting';
    }

    get isConnected(): boolean {
        return this.pc?.connectionState === 'connected';
    }

    // ─── Внутренняя логика ──────────────────────────────────────────────────

    private teardownPC(pc: RTCPeerConnection): void {
        if (this.pc === pc) {
            this.pc = null;
        }

        pc.onicecandidate = null;
        pc.ontrack = null;
        pc.onconnectionstatechange = null;
        pc.oniceconnectionstatechange = null;

        try { pc.close(); } catch { /* ignore */ }
        console.log('[RTCManager] PC closed');
    }
}