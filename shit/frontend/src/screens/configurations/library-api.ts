import type { CPPCamera, CameraStream } from '../../types';
import type { ActiveDesc, NeuralConfig, VideoStream } from '../../features/neural/api/types';
import type { SavedLayout } from '../../hooks/Layouts';
import type { CfTransition, RulesSettings } from './api';
import type { NeuralModel } from './TablePanels';
import { sameJson } from '../../utils/same-json';

export { sameJson as sameSource } from '../../utils/same-json';

export type Source = Record<string, unknown>;
export type Definition = Record<string, Record<string, Source>>;
export interface ProfileVersion {
    id: number;
    number: number;
    label: string;
    created: number;
}
export interface Profile {
    id: string;
    name: string;
    active: boolean;
    version_id: number;
    versions: ProfileVersion[];
    // Изменений рабочего состояния после выбранной версии
    changes: number;
    // Ядро профиля — интеграция рабочего состояния; пусто — свободный профиль
    integration?: string;
}

// Карточка машины: одна на машину, общая для всех профилей, вместе с часовым поясом
export interface MachineCard {
    series: string;
    serial: string;
    imei: string;
    tz_offset_min: number;
    // Карточка под сервером парка (ADR 0009): тип, номер и IMEI меняются через сервер, правка на машине — запрос
    remote?: RemoteCard;
}
type CardFields = Pick<MachineCard, 'series' | 'serial' | 'imei'>;
export interface RemoteCard {
    managed: boolean;
    request: { card: CardFields; at: number } | null;
    last_request: { outcome: 'accepted' | 'rejected'; at: number; card: CardFields } | null;
}

export const versionNumber = (profile: Profile) =>
    profile.versions.find((version) => version.id === profile.version_id)?.number ?? '?';

export const savedAt = (profile: Profile) => {
    const created = profile.versions.find((version) => version.id === profile.version_id)?.created;
    return created
        ? new Date(created * 1000).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
        : '';
};
export interface Entry {
    body: Source;
    // profile — как в выбранной версии; replaced, added — изменено после неё
    state: string;
}
export interface Workspace {
    profile: { id: string; name: string; version_id: number };
    version: ProfileVersion;
    base: Definition;
    entities: Record<string, Record<string, Entry>>;
    removed: { kind: string; key: string; in_profile: boolean }[];
    broken: { kind: string; key: string; field: string; ref: string }[];
    assets: Record<
        string,
        { name: string; size: number; info: { input_width?: number; input_height?: number } | null }
    >;
    context: string;
    revision: string;
    rules_defaults: Record<string, RulesSettings>;
    machine_card: MachineCard;
}
export interface ConfigStatus {
    context: string;
    transition: CfTransition | null;
    devices: { device_id: string; state: string; error?: string | null; applied?: string; wanted?: string }[];
}
// Место — устройство системы: модули, которые оно умеет, и включённые в профиле
export interface Place {
    name: string;
    available: string[];
    modules: string[];
    // Профиль помнит устройство, а в машине его нет
    missing?: boolean;
}
export interface CameraSource {
    place: string;
    camera: Omit<CPPCamera, 'streams'>;
    streams: Record<string, CameraStream>;
}
export interface NeuralSource extends Omit<NeuralConfig, 'model_path'> {
    model_file: string;
    _assets?: Record<string, string>;
}
export interface StreamSource extends VideoStream {
    place: string;
}
export interface SlotSource extends ActiveDesc {
    place: string;
}
export interface ProjectionSource {
    place: string;
    name?: string;
    width: number;
    height: number;
    rotation?: number;
    cameras: Record<string, { name?: string; region?: number[]; camera_id?: string; calibration?: string }>;
    machine?: { rect?: number[] };
    images?: { name: string; rect: number[] }[];
    top?: { resolution?: { width: number; height: number } };
    surround?: { resolution?: { width: number; height: number }; model?: { source?: string } };
    preset?: string;
}
export interface OutputConfig {
    cameras?: Record<string, string>;
    fps?: number;
    stream_id?: string;
    stream_name?: string;
    width?: number;
    height?: number;
    dual_output?: boolean;
    rotation?: number;
}
export interface OutputSource {
    active?: string;
    configs: Record<string, OutputConfig>;
}
export interface Change {
    kind: string;
    key: string;
    body?: Source;
    reset?: boolean;
}

export interface BoardChange {
    path: string;
    was: unknown;
    now: unknown;
}
export interface BoardDiffItem {
    device_id: string;
    place: string;
    kind: string;
    key: string;
    name: string;
    state: 'replace' | 'add';
    changes: BoardChange[];
    body: Source;
}
export interface BoardDiff {
    context: string;
    revision: string;
    devices: { device_id: string; place: string; state: 'ok' | 'error'; error: string | null }[];
    items: BoardDiffItem[];
    skipped: { device_id: string; kind: string; key: string; name: string; reason: string }[];
}
export interface ImportResult {
    profile_id: string;
    version: ProfileVersion;
    broken: Workspace['broken'];
    warnings?: string[];
}
export interface SavedVersion {
    version: { id: number; number: number; created: boolean };
    snapshot: Workspace;
}
export interface PullResult extends SavedVersion {
    pulled: number;
    application_error: string | null;
}
// Файл профиля до загрузки: что в нём и какие места сопоставить с устройствами этой машины
export interface FilePlace {
    key: string;
    name: string;
    modules: string[];
}
export interface FileInspect {
    profile: { id: string; name: string };
    version: { number: number; label: string; created: number };
    integration: string;
    machine: { series: string; serial: string } | null;
    places: FilePlace[];
    exists: boolean;
    next: number;
}
export type ProfileCore = 'rsm-2000' | 'kzt' | 'iskra' | '';

export type RuntimeState = 'running' | 'starting' | 'failed' | 'unknown';
export interface RuntimeItem {
    kind: 'camera' | 'slot' | 'surround';
    id: string;
    stream: string | null;
    state: 'running' | 'starting' | 'failed';
    code: string | null;
    detail: string;
}
export interface RuntimeDevice {
    id: string;
    place: string;
    online: boolean;
    error: 'offline' | 'unreachable' | null;
    held: boolean | null;
    revision: string | null;
    expected_revision: string | null;
    items: RuntimeItem[];
}
export interface RuntimeProblem {
    device: string;
    kind: string;
    id: string;
    stream?: string | null;
    state: RuntimeState;
    code: string | null;
    detail: string;
}
// Один согласованный снимок мастера: seq растёт только при изменении содержимого, boot меняется при перезапуске мастера
export interface RuntimeSnapshot {
    boot: string;
    seq: number;
    observed_at: number;
    context: string;
    transition: CfTransition | null;
    devices: RuntimeDevice[];
    summary: { state: 'ok' | 'starting' | 'issues' | 'unknown' | 'transition' | 'empty'; problems: RuntimeProblem[] };
}

export class LibraryRequestError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

async function json<T>(response: Response): Promise<T> {
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        const detail = body.detail;
        throw new LibraryRequestError(
            response.status,
            Array.isArray(detail)
                ? detail.map((item: { msg?: string }) => item.msg).join('; ')
                : detail || `Ошибка ${response.status}`,
        );
    }
    return response.json();
}

const post = <T>(path: string, body: unknown) =>
    fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    }).then(json<T>);
const profilePath = (id: string) => `/api/config/profiles/${encodeURIComponent(id)}`;
const guardOf = (workspace: Workspace) => ({ context: workspace.context, revision: workspace.revision });

const saveChanges = (id: string, guard: { context: string; revision: string }, changes: Change[]) =>
    fetch(`${profilePath(id)}/changes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ context: guard.context, revision: guard.revision, changes }),
    }).then(json<{ snapshot: Workspace; application_error: string | null }>);

export const libraryApi = {
    profiles: () => fetch('/api/config/profiles').then(json<{ active: string | null; profiles: Profile[] }>),
    status: () => fetch('/api/config/status').then(json<ConfigStatus>),
    workspace: (id: string) => fetch(`${profilePath(id)}/workspace`).then(json<Workspace>),
    save: (workspace: Workspace, changes: Change[]) => saveChanges(workspace.profile.id, workspace, changes),
    activate: (id: string) => post<{ ok: boolean; transition: CfTransition }>('/api/config/active', { profile_id: id }),
    boardDiff: (id: string) => fetch(`${profilePath(id)}/board-diff`).then(json<BoardDiff>),
    // Рабочее состояние становится новой версией; подпись необязательна
    saveVersion: (workspace: Workspace, label: string) =>
        post<SavedVersion>(`${profilePath(workspace.profile.id)}/versions`, { ...guardOf(workspace), label }),
    // То, что стоит на платах, пишется в профиль и сразу сохраняется версией
    pull: (workspace: Workspace) => post<PullResult>(`${profilePath(workspace.profile.id)}/pull`, guardOf(workspace)),
    createProfile: (name: string, core: ProfileCore, copyFrom: string | null) =>
        post<{ profile_id: string; transition: CfTransition | null; error: string | null }>('/api/config/profiles', {
            name,
            core,
            copy_from: copyFrom,
        }),
    // Карточка без рабочего состояния профиля: телефону не нужен весь профиль
    card: () => fetch('/api/config/machine-card').then(json<MachineCard>),
    saveCard: (card: MachineCard) =>
        fetch('/api/config/machine-card', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(card),
        }).then(json<{ card: MachineCard; application_error: string | null }>),
    runtime: (boot: string | undefined, since: number | undefined, wait: number, signal: AbortSignal) =>
        fetch(`/api/config/runtime?wait=${wait}${boot === undefined || since === undefined ? '' : `&boot=${boot}&since=${since}`}`, { signal }).then(
            json<RuntimeSnapshot>,
        ),
    inspectFile: (file: File) => {
        const form = new FormData();
        form.append('file', file);
        return fetch('/api/config/load/inspect', { method: 'POST', body: form }).then(json<FileInspect>);
    },
    // Места файла → устройства этой машины; пусто — место остаётся без устройства
    loadFile: (file: File, places: Record<string, string>) => {
        const form = new FormData();
        form.append('file', file);
        form.append('places', JSON.stringify(places));
        return fetch('/api/config/load', { method: 'POST', body: form }).then(
            json<{ profile: { id: string; name: string }; version: { number: number }; selected: boolean; broken: Workspace['broken'] }>,
        );
    },
    importBackup: (files: File[], profileId: string, name: string, activate: boolean) => {
        const form = new FormData();
        files.forEach((file) => form.append('files', file));
        form.append('profile_id', profileId);
        form.append('name', name);
        form.append('activate', String(activate));
        return fetch('/api/config/import', { method: 'POST', body: form }).then(json<ImportResult>);
    },
    // Без версии — рабочее состояние профиля вместе с несохранёнными изменениями
    exportProfile: async (id: string, versionId: number | undefined, fallbackName: string) => {
        const response = await fetch(`${profilePath(id)}/export${versionId === undefined ? '' : `?version_id=${versionId}`}`);
        if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw new LibraryRequestError(response.status, body.detail || `Ошибка ${response.status}`);
        }
        const header = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(response.headers.get('Content-Disposition') ?? '');
        const link = document.createElement('a');
        link.href = URL.createObjectURL(await response.blob());
        link.download = header ? decodeURIComponent(header[1]) : fallbackName;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
        return link.download;
    },
    // Откат: рабочее состояние заменяется версией; несохранённое сначала сохраняется версией или отбрасывается
    rollback: (id: string, versionId: number, unsaved?: 'save' | 'discard') =>
        post<{ ok: boolean; transition?: CfTransition }>(`${profilePath(id)}/select`, { version_id: versionId, unsaved }),
    removeProfile: (id: string) => fetch(profilePath(id), { method: 'DELETE' }).then(json<{ ok: boolean }>),
    removeVersion: (id: string, versionId: number) =>
        fetch(`${profilePath(id)}/versions/${versionId}`, { method: 'DELETE' }).then(json<{ ok: boolean }>),
};

export function effectiveDefinition(workspace: Workspace): Definition {
    return Object.fromEntries(
        Object.entries(workspace.entities).map(([kind, items]) => [
            kind,
            Object.fromEntries(Object.entries(items).map(([key, entry]) => [key, entry.body])),
        ]),
    );
}

export function entries<T>(definition: Definition, kind: string): [string, T][] {
    return Object.entries(definition[kind] ?? {}) as [string, T][];
}

export function entity<T>(definition: Definition, kind: string, key: string): T | undefined {
    return definition[kind]?.[key] as T | undefined;
}

export function mergeSources<T>(base: T, patch: unknown): T {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return (patch ?? base) as T;
    const result = { ...base } as Source;
    for (const [key, value] of Object.entries(patch)) {
        result[key] =
            value && typeof value === 'object' && !Array.isArray(value)
                ? mergeSources(result[key] ?? {}, value)
                : value;
    }
    return result as T;
}

export function profileRules(
    workspace: Workspace,
    definition: Definition,
): { id: string; settings: RulesSettings | null } {
    const id = String(definition.machine?.settings?.active_integration ?? '');
    const source = definition.rules?.[id];
    const defaults = workspace.rules_defaults[id];
    return {
        id,
        settings: source || defaults ? (mergeSources(defaults ?? {}, source) as RulesSettings) : null,
    };
}

export function modelCatalog(definition: Definition): NeuralModel[] {
    return entries<NeuralSource>(definition, 'neural_config').map(([id, config]) => ({
        id,
        name: config.name || id,
        file: config.model_file,
        classes: Object.entries(config.classes ?? {})
            .map(([key, value]) => ({ id: Number(key), name: value.name, superclass: value.superclass ?? '' }))
            .sort((a, b) => a.id - b.id),
        superclasses: Object.entries(config.superclasses ?? {}).map(([key, value]) => ({
            key,
            name: value.name,
            color: value.color ?? '',
        })),
        zones: (config.zones ?? []).map((zone) => ({ id: zone.id, name: zone.name, color: zone.color, class: zone.class })),
        sources: entries<SlotSource>(definition, 'neural_slot')
            .filter(([, slot]) => slot.config_id === id)
            .map(([key, slot]) => {
                const stream = entity<StreamSource>(definition, 'video_stream', slot.stream_id);
                return {
                    name: stream?.name || slot.stream_id,
                    slot: key,
                    cameras: (stream?.tiles ?? []).map(
                        (tile) =>
                            entity<CameraSource>(definition, 'camera', tile.camera)?.camera.display_name || tile.camera,
                    ),
                };
            }),
    }));
}

export function draftChanges(workspace: Workspace, draft: Definition, resets: Set<string>): Change[] {
    const saved = effectiveDefinition(workspace);
    const changes: Change[] = [];
    for (const ref of resets) {
        const [kind, ...parts] = ref.split('/');
        changes.push({ kind, key: parts.join('/'), reset: true });
    }
    for (const [kind, items] of Object.entries(draft))
        for (const [key, body] of Object.entries(items)) {
            if (!resets.has(`${kind}/${key}`) && !sameJson(body, saved[kind]?.[key]))
                changes.push({ kind, key, body });
        }
    return changes;
}

export const timezoneLabel = (minutes: number) =>
    `UTC${minutes < 0 ? '−' : '+'}${Math.floor(Math.abs(minutes) / 60)}${minutes % 60 ? ':' + String(Math.abs(minutes) % 60).padStart(2, '0') : ''}`;
export type ProfileLayout = SavedLayout;
