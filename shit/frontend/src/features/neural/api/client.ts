import type {
    CameraInfo,
    ClassDef,
    ConfigSummary,
    ImportMode,
    ModelFile,
    NeuralConfig,
    NeuralSlot,
    PlacedStream,
    SlotPatch,
    SuperclassDef,
    TrackEventType,
    TrackerType,
    VideoStream,
} from './types';
import { mcPath, moduleDeviceId } from '../../../services/devices';
import { authHeaders, machineHeaders, portalAnswer } from '../../../utils/auth';

// Пустая строка — тот же origin
export const API_HOST = '';

// Снимает обёртку { data: ... } и кидает осмысленную ошибку на не-2xx
async function unwrap<T>(res: Response): Promise<T> {
    if (!res.ok) {
        let detail = res.statusText;
        try {
            const body = await res.json();
            detail = body?.error ?? body?.message ?? body?.detail ?? detail;
        } catch {
            // тело не JSON — остаётся statusText
        }
        throw new Error(`${res.status} · ${detail}`);
    }
    const json = await res.json();
    return (json?.data ?? json) as T;
}

const jsonHeaders = { 'Content-Type': 'application/json' };

const get = <T,>(url: string): Promise<T> => fetch(url).then(res => unwrap<T>(res));
const send = <T,>(url: string, method: string, body?: unknown): Promise<T> =>
    fetch(url, { method, headers: body === undefined ? undefined : jsonHeaders, body: body === undefined ? undefined : JSON.stringify(body) })
        .then(res => unwrap<T>(res));

// Техзрение хранит мастер: конфигурации общие для профиля, видеопотоки и слоты — у мест (устройств)
const master = (path: string, query: Record<string, string> = {}) => {
    const q = new URLSearchParams(query).toString();
    return `${API_HOST}/api${path}${q ? `?${q}` : ''}`;
};

// Возможности платы одинаковы на всех: спрашиваем устройство техзрения по умолчанию
const board = (path: string) => `${API_HOST}${mcPath(moduleDeviceId('neural'), path)}`;

const slotUrl = (key: string) => master(`/neural/slots/${encodeURIComponent(key)}`);

export const neuralApi = {
    // ── Конфигурации ──
    listConfigurations: () => get<{ configurations: ConfigSummary[] }>(master('/neural/configurations')),

    getConfiguration: (id: string) => get<NeuralConfig>(master('/neural/configurations', { id })),

    /** POST /api/neural/configurations — { mode, data: { <id>: config } } */
    importConfigurations: (data: Record<string, NeuralConfig>, mode: ImportMode) =>
        send<unknown>(master('/neural/configurations'), 'POST', { mode, data }),

    /** 409, если конфигурация стоит в слоте или в зонах потока */
    deleteConfiguration: (id: string) => send<unknown>(master('/neural/configurations', { id }), 'DELETE'),

    // ── Видеопотоки всех устройств; place — устройство потока ──
    listStreams: () => get<{ streams: PlacedStream[] }>(master('/neural/streams')),

    /** Создать или заменить поток устройства; без width/height размер берётся у модели конфигурации */
    saveStream: (place: string, stream: Partial<VideoStream> & { id: string }) =>
        send<VideoStream>(master('/neural/streams', { device: place }), 'POST', stream),

    /** 409, если поток занят слотом */
    deleteStream: (place: string, id: string) => send<unknown>(master('/neural/streams', { id, device: place }), 'DELETE'),

    // ── Слоты всех устройств: enabled — работает или остановлен ──
    listSlots: () => get<{ slots: NeuralSlot[] }>(master('/neural/slots')),

    createSlot: (slot: Omit<NeuralSlot, 'key'>) => send<NeuralSlot>(master('/neural/slots'), 'POST', slot),

    /** Запуск и остановка — { enabled }; поля правятся только у остановленного (иначе 409) */
    patchSlot: (key: string, patch: SlotPatch) => send<NeuralSlot>(slotUrl(key), 'PATCH', patch),

    deleteSlot: (key: string) => send<unknown>(slotUrl(key), 'DELETE'),

    // ── Классы и суперклассы конфигурации ──
    getClasses: (configId: string) =>
        get<{ config_id: string; classes: (ClassDef & { id: string })[] }>(master('/neural/classes', { config_id: configId })),
    getSuperclasses: (configId: string) =>
        get<{ config_id: string; superclasses: (SuperclassDef & { key: string })[] }>(master('/neural/superclasses', { config_id: configId })),

    getTrackerTypes: () => get<{ types: TrackerType[] }>(master('/neural/tracker-types')),

    getEventTypes: () => get<{ events: TrackEventType[] }>(board('/neural/event-types')),

    // ── Модели библиотеки мастера ──
    listModels: () => get<ModelFile[]>(master('/neural/models')),

    /**
     * Тело — бинарь файла *.rknn или *.rjdm. XHR даёт ход отправки (sent — байт ушло); проверку .rjdm мастер делает
     * после приёма тела, до ответа. abort прерывает передачу, done отклоняется AbortError
     */
    uploadModel(file: File, onProgress: (sent: number) => void): { done: Promise<ModelFile>; abort: () => void } {
        const xhr = new XMLHttpRequest();
        const done = new Promise<ModelFile>((resolve, reject) => {
            xhr.open('POST', master('/neural/models', { filename: file.name }));
            Object.entries({ ...authHeaders(), ...machineHeaders() }).forEach(([key, value]) => xhr.setRequestHeader(key, value));
            xhr.setRequestHeader('Content-Type', 'application/octet-stream');
            xhr.upload.onprogress = e => onProgress(e.loaded);
            xhr.onload = () => {
                // Отказ входного прокси сервера парка — как у остальных запросов
                if (portalAnswer({ status: xhr.status, headers: { get: name => xhr.getResponseHeader(name) } })) {
                    reject(new Error('Нужен вход на сервер парка'));
                    return;
                }
                let body: { data?: ModelFile; detail?: string; error?: string } | null = null;
                try { body = JSON.parse(xhr.responseText); } catch { body = null; }
                if (xhr.status >= 200 && xhr.status < 300 && body) resolve((body.data ?? body) as ModelFile);
                else reject(new Error(body?.detail ?? body?.error ?? `HTTP ${xhr.status}`));
            };
            xhr.onerror = () => reject(new Error('Связь с мастером прервалась'));
            xhr.onabort = () => reject(new DOMException('Загрузка прервана', 'AbortError'));
            xhr.send(file);
        });
        return { done, abort: () => xhr.abort() };
    },

    // ── Камеры всех устройств (GET /api/cameras) ──
    listCameras: () => get<{ cameras: Record<string, CameraInfo> | null }>(`${API_HOST}/api/cameras`),
};

// Конфигурации профиля с классами — для журнала обнаружений
export const listAllConfigurations = (): Promise<ConfigSummary[]> => neuralApi.listConfigurations().then(r => r.configurations);
