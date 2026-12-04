import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Navigate, NavLink, useNavigate, useParams } from 'react-router-dom';
import { Icon } from '../../app/Icons';
import { Modal } from '../../app/Modal';
import { useToast } from '../../app/Toast';
import { useRole } from '../../app/role';
import { useSystem } from '../../app/SystemContext';
import { useDeviceClock, refreshDeviceClock } from '../../app/useDeviceClock';
import { useNavigationGuard } from '../../app/use-navigation-guard';
import { reducedMotion } from '../../app/motion';
import { sameJson } from '../../utils/same-json';
import { configurationsApi } from './api';
import { settingsError } from './TablePanels';
import { MappingPage, type SaveState } from './MappingPage';
import { ProfileOverview } from './ProfileOverview';
import { ProfileHero, type HeroModule, type HeroPlace } from './ProfileHero';
import type { ChangesActions } from './ProfileChanges';
import { machineKind, type MachineKind } from './machine-kind';
import { ErrorsDrawer } from './ErrorsDrawer';
import { RuntimeDrawer } from './RuntimeDrawer';
import { runtimeHealth } from './runtime-health';
import { useRuntimeState } from './runtime-state';
import {
    DeleteDialog,
    DiscardDialog,
    ExportDialog,
    ImportDialog,
    LoadDialog,
    NewProfileDialog,
    PullDialog,
    SaveVersionDialog,
    VersionsDialog,
} from './ProfileDialogs';
import { describeBroken, entityName, profileChanges, type SectionId } from './profile-model';
import { scrollInside } from './scroll';
import {
    draftChanges,
    effectiveDefinition,
    entries,
    entity,
    libraryApi,
    LibraryRequestError,
    modelCatalog,
    profileRules,
    type CameraSource,
    type Change,
    type ConfigStatus,
    type Definition,
    type MachineCard,
    type Place,
    type Profile,
    type ProfileCore,
    type ProfileLayout,
    type Source,
    type Workspace,
    versionNumber,
} from './library-api';
import { layoutFromSaved, presetOf } from '../live/model';
import { CONFIG_SECTIONS, isConfigSection } from './sections';
import { CameraLayoutPage, type LayoutCamera } from './CameraLayoutPage';
import { layoutOf } from './camera-layout-model';
import './configurations.css';
import './library.css';
import './profiles.css';

const keepsDraft = (path: string) => /^(?:\/app)?\/profiles(?:\/|$)/.test(path);
// Цвета опознания камер раскладки и их подложки
const LAYOUT_COLORS = [
    ['var(--acc)', 'var(--acc-bg)'], ['var(--ok)', 'var(--ok-bg)'], ['var(--viol)', 'var(--viol-bg)'], ['var(--info)', 'var(--info-bg)'],
    ['var(--warn)', 'var(--panel-2)'], ['var(--save)', 'var(--panel-2)'], ['var(--err)', 'var(--err-bg)'],
];
const PHASES = {
    stopping: 'Остановка модулей',
    loading: 'Загрузка конфигурации',
    starting: 'Запуск модулей',
    repairing: 'Исправление профиля',
    complete: '',
};
const STEPS = ['stopping', 'loading', 'starting'] as const;
// Смена профиля: не короче 2 с; после загрузки камерам даётся 5 с; показ строк и текста — около секунды
const SWAP_MIN_MS = 2000;
const CAMERA_WAIT_MS = 5000;
const REVEAL_MS = 1300;

interface Swap {
    target: string;
    from: MachineKind;
    to: MachineKind;
    started: number;
    reveal: boolean;
}
// Причина отказа для оператора по коду ответа мастера; английский текст сервера не показывается
const failureText = (failure: unknown) => {
    if (!(failure instanceof LibraryRequestError)) return 'нет связи с мастером';
    if (failure.status === 401 || failure.status === 403) return 'недостаточно прав';
    if (failure.status === 404) return 'профиль не найден';
    if (failure.status === 409) return 'профиль изменился или занят другой операцией, обновите данные';
    if (failure.status === 400 || failure.status === 422) return 'мастер не принял данные';
    if (failure.status >= 500) return 'сбой на мастере, повторите позже';
    return 'ошибка запроса';
};

function ConfigurationFailure({
    error,
    profileName,
    onRetry,
}: {
    error?: Error | null;
    profileName?: string;
    onRetry: () => void;
}) {
    const status = error instanceof LibraryRequestError ? error.status : null;
    const message = !profileName
        ? 'Не удалось получить данные от сервера мастера.'
        : status === 404
          ? 'Данные профиля недоступны. Повторите запрос или выберите другой профиль.'
          : status === 401 || status === 403
            ? 'Недостаточно прав для просмотра профиля.'
            : status && status >= 500
              ? 'Сервер не смог загрузить профиль. Попробуйте ещё раз.'
              : 'Нет ответа от сервера мастера.';
    return (
        <div className="notice lb-failure" role="alert" aria-labelledby="lb-failure-title">
            <Icon name="warn" className="ico" />
            <h2 id="lb-failure-title">{profileName ? 'Не удалось загрузить профиль' : 'Профили недоступны'}</h2>
            <p>{message}</p>
            <button className="btn btn--acc" onClick={onRetry}>
                Повторить
            </button>
        </div>
    );
}

type Dialog = 'import' | 'export' | 'load' | 'delete' | 'versions' | 'new' | 'save' | 'pull' | 'discard' | 'discard-failed' | null;
// Модули места, которые профиль может включать у устройства
const PLACE_MODULES = ['neural', 'birdview'];
const NO_CARD: MachineCard = { series: '', serial: '', imei: '', tz_offset_min: 180 };
// Последние данные экрана: при возврате на «Профили» он сразу рисуется готовым, без смены
// «загрузка → скелет → обзор»; свежие данные приходят первым же опросом
const last: { profiles: Profile[]; active: string | null; status: ConfigStatus | null; workspace: Workspace | null } = {
    profiles: [],
    active: null,
    status: null,
    workspace: null,
};

export default function ConfigurationsScreen() {
    const section = useParams().section ?? '';
    const navigate = useNavigate();
    const [profiles, setProfiles] = useState<Profile[]>(last.profiles);
    const [selected, setSelected] = useState(last.active ?? '');
    const [active, setActive] = useState<string | null>(last.active);
    const [status, setStatus] = useState<ConfigStatus | null>(last.status);
    const [workspace, setWorkspace] = useState<Workspace | null>(last.workspace);
    const [draft, setDraft] = useState<Definition>(() => (last.workspace ? structuredClone(effectiveDefinition(last.workspace)) : {}));
    const [resets, setResets] = useState<Set<string>>(new Set());
    const [ready, setReady] = useState(!!last.status);
    const [offline, setOffline] = useState(false);
    const [loadError, setLoadError] = useState<Error | null>(null);
    const [busy, setBusy] = useState(false);
    const [pending, setPending] = useState<(() => void) | null>(null);
    const [dialog, setDialog] = useState<Dialog>(null);
    const [drawer, setDrawer] = useState(false);
    const [runtimeDrawer, setRuntimeDrawer] = useState(false);
    const [errorIndex, setErrorIndex] = useState(-1);
    const [jump, setJump] = useState<number | null>(null);
    // Раскрытые разделы обзора
    const [open, setOpen] = useState<Set<SectionId>>(new Set());
    // Профиль, который загружают или удаляют из меню смены профиля
    const [target, setTarget] = useState('');
    const [saveState, setSaveState] = useState<SaveState>({ state: 'idle' });
    const [reload, setReload] = useState(0);
    const [swap, setSwap] = useState<Swap | null>(null);
    const swapRef = useRef(swap);
    swapRef.current = swap;
    const [swapTick, setSwapTick] = useState(0);
    // Когда новый профиль загрузился: отсюда считается ожидание камер
    const swapLoadedAt = useRef(0);
    const alive = useRef(true);
    const currentContext = useRef(last.status?.context ?? '');
    const request = useRef(0);
    const selectedRef = useRef(selected);
    selectedRef.current = selected;
    const { devices } = useSystem();
    const { snapshot: runtime, failed: runtimeFailed } = useRuntimeState();
    const pollNow = useRef<() => void>(() => undefined);
    const { source: clockSource } = useDeviceClock();
    const admin = useRole() === 'admin';
    const toast = useToast();
    const changes = useMemo(
        () => (workspace ? draftChanges(workspace, draft, resets) : []),
        [workspace, draft, resets],
    );
    const dirty = changes.length > 0;
    const unsavedLayout = changes.some((change) => change.kind === 'camera_layout');
    const unsavedRules = changes.some((change) => change.kind !== 'camera_layout');
    const dirtyRef = useRef(dirty);
    dirtyRef.current = dirty;
    const selectedVersion = profiles.find((profile) => profile.id === selected)?.version_id;
    // Чужой черновой профиль в кеш не идёт: при возврате экран открывает загруженный
    useEffect(() => {
        Object.assign(last, { profiles, active, status });
        if (!workspace || workspace.profile.id === active) last.workspace = workspace;
    }, [profiles, active, status, workspace]);

    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
            request.current++;
        };
    }, []);

    useEffect(() => {
        let stopped = false,
            running = false,
            queued = false;
        const poll = async () => {
            if (running) {
                queued = true;
                return;
            }
            running = true;
            queued = false;
            try {
                const [list, state] = await Promise.all([libraryApi.profiles(), libraryApi.status()]);
                if (stopped) return;
                currentContext.current = state.context;
                setProfiles((previous) => (sameJson(previous, list.profiles) ? previous : list.profiles));
                setActive(list.active);
                setStatus((previous) => (sameJson(previous, state) ? previous : state));
                setOffline(false);
                setReady(true);
                // Экран показывает загруженный профиль; несохранённый черновик держит прежний
                setSelected((previous) => (dirtyRef.current && previous ? previous : list.active || ''));
            } catch {
                if (!stopped) {
                    setOffline(true);
                    setReady(true);
                }
            } finally {
                running = false;
                if (queued && !stopped) void poll();
            }
        };
        pollNow.current = () => void poll();
        void poll();
        // Основной сигнал — смена seq снимка мастера; таймер лишь страхует от потерянного ответа
        const timer = window.setInterval(poll, 10000);
        return () => {
            stopped = true;
            pollNow.current = () => undefined;
            window.clearInterval(timer);
        };
    }, [reload]);
    useEffect(() => pollNow.current(), [runtime?.boot, runtime?.seq, runtimeFailed]);

    useEffect(() => {
        if (!selected || dirtyRef.current || !status) return;
        const token = ++request.current;
        // При смене профиля прежний остаётся под анимацией, экран не сбрасывается в заглушку
        setWorkspace((previous) =>
            (previous?.profile.id === selected && previous.profile.version_id === selectedVersion) || swapRef.current ? previous : null,
        );
        setLoadError(null);
        libraryApi
            .workspace(selected)
            .then((result) => {
                if (
                    !alive.current ||
                    request.current !== token ||
                    dirtyRef.current ||
                    selectedRef.current !== result.profile.id ||
                    result.context !== currentContext.current
                )
                    return;
                setWorkspace((previous) => (sameJson(previous, result) ? previous : result));
                setDraft(structuredClone(effectiveDefinition(result)));
                setResets(new Set());
            })
            .catch((error) => {
                if (alive.current && request.current === token)
                    setLoadError(error instanceof Error ? error : new Error('Ошибка запроса'));
            });
        return () => {
            if (request.current === token) request.current++;
        };
    }, [selected, selectedVersion, status?.context, status?.transition?.phase, reload]);

    // Словари сохраняются сами; при уходе с несохранённой правкой она сначала дописывается
    const saveRef = useRef<() => Promise<boolean>>(async () => true);
    const guard = useCallback(
        (action: () => void) => {
            if (!dirty) return action();
            void saveRef.current().then((done) => (done ? action() : setPending(() => action)));
        },
        [dirty],
    );
    const { cancelNavigation } = useNavigationGuard(dirty, guard, keepsDraft);
    const transition = status?.transition;
    const transitioning = !!transition && transition.phase !== 'complete';
    const repairing = transition?.phase === 'repairing' && transition.profile_id === selected;
    const stale =
        !!workspace && (workspace.context !== status?.context || workspace.profile.version_id !== selectedVersion);
    const lockReason = !admin
        ? 'Нужны права администратора'
        : offline
          ? 'Нет связи с мастером'
          : transitioning && !repairing
            ? 'Идёт загрузка профиля'
            : busy
              ? 'Выполняется операция'
              : stale || loadError
                ? 'Профиль изменился, обновите данные'
                : '';
    const locked = !!lockReason;
    // Сбойный переход не держит выбор другого профиля: это один из выходов из сбоя
    const switchLock = transitioning && (transition.error || transition.phase === 'repairing') && lockReason === 'Идёт загрузка профиля' ? '' : lockReason;
    // Причина, по которой словари не правятся; своя запись в полёте правку не останавливает
    const editLock = busy && lockReason === 'Выполняется операция' ? '' : lockReason;
    const rules = workspace ? profileRules(workspace, draft) : { id: '', settings: null };
    const catalog = useMemo(() => modelCatalog(draft), [draft]);
    // Нейроконфигурации, у которых после версии изменили саму конфигурацию или её соответствия мастера
    const changedModels = useMemo(() => {
        const ids = new Set<string>();
        if (!workspace) return ids;
        for (const [id, entry] of Object.entries(workspace.entities.neural_config ?? {})) if (entry.state !== 'profile') ids.add(id);
        type Table = { models?: Record<string, unknown>; danger_override?: Record<string, unknown> } | undefined;
        const current = rules.settings?.table as Table;
        const original = profileRules(workspace, workspace.base).settings?.table as Table;
        for (const field of ['models', 'danger_override'] as const)
            for (const id of new Set([...Object.keys(current?.[field] ?? {}), ...Object.keys(original?.[field] ?? {})]))
                if (!sameJson(current?.[field]?.[id], original?.[field]?.[id])) ids.add(id);
        return ids;
    }, [workspace, rules.settings]);
    const cameras = useMemo(
        () =>
            entries<CameraSource>(draft, 'camera')
                .filter(([, camera]) =>
                    Object.values(camera.streams ?? {}).some((stream) => stream.purposes?.includes('neural')),
                )
                .map(([id, camera]) => ({
                    id,
                    name: camera.camera.display_name || id,
                    device: String(draft.place?.[camera.place]?.name || camera.place),
                })),
        [draft],
    );
    // Камеры тех. зрения для раскладки: цвет по порядку, пропорции кадра тех. зрения, самый лёгкий смотрибельный поток
    const layoutCameras = useMemo<LayoutCamera[]>(
        () =>
            entries<CameraSource>(draft, 'camera')
                .filter(([, camera]) => Object.values(camera.streams ?? {}).some((stream) => stream.purposes?.includes('neural')))
                .map(([id, camera], index) => {
                    const streams = Object.values(camera.streams ?? {});
                    const neural = streams.find((stream) => stream.purposes?.includes('neural') && stream.width > 0 && stream.height > 0);
                    const view = streams.filter((stream) => stream.purposes?.includes('view')).sort((a, b) => (a.width || 1e9) - (b.width || 1e9))[0];
                    const [color, bg] = LAYOUT_COLORS[index % LAYOUT_COLORS.length];
                    return {
                        id,
                        name: camera.camera.display_name || id,
                        ip: camera.camera.ip_adress || '',
                        color,
                        bg,
                        aspect: neural ? neural.width / neural.height : undefined,
                        view: view ? `${view.width > 0 ? `${view.width}×${view.height} · ` : ''}подпоток ${view.substream}` : '',
                    };
                }),
        [draft],
    );
    const error = settingsError(rules.settings?.dictionaries);
    const effective = useMemo(() => (workspace ? effectiveDefinition(workspace) : {}), [workspace]);
    const broken = useMemo(() => describeBroken(workspace?.broken ?? [], effective), [workspace, effective]);
    const versionChanges = useMemo(() => (workspace ? profileChanges(workspace) : []), [workspace]);

    // Смена профиля: переход завершён и новый профиль на экране; камеры — по снимку того же контекста
    const swapLoaded =
        !!swap &&
        active === swap.target &&
        (!transition || transition.phase === 'complete') &&
        workspace?.profile.id === swap.target &&
        workspace.context === status?.context;
    const swapRunning =
        runtime && runtime.context === status?.context
            ? new Set(runtime.devices.flatMap((device) => device.items).filter((item) => item.kind === 'camera' && item.state === 'running').map((item) => item.id))
            : new Set<string>();
    const swapCameras = Object.keys(effective.camera ?? {});
    const swapCamerasUp = swapCameras.filter((id) => swapRunning.has(id)).length;
    useEffect(() => {
        if (!swap || swap.reveal) return;
        const timer = window.setInterval(() => setSwapTick((value) => value + 1), 200);
        return () => window.clearInterval(timer);
    }, [swap]);
    useEffect(() => {
        if (!swap || swap.reveal) return;
        const now = Date.now();
        if (swapLoaded && !swapLoadedAt.current) swapLoadedAt.current = now;
        const camerasDone = swapCamerasUp === swapCameras.length || now - swapLoadedAt.current >= CAMERA_WAIT_MS;
        // Ошибка перехода показывается сразу, без ожидания
        if (transition?.error || (now - swap.started >= SWAP_MIN_MS && swapLoaded && camerasDone)) setSwap({ ...swap, reveal: true });
    }, [swap, swapTick, swapLoaded, swapCamerasUp, swapCameras.length, transition?.error]);
    useEffect(() => {
        if (!swap?.reveal) return;
        const timer = window.setTimeout(() => setSwap(null), REVEAL_MS);
        return () => window.clearTimeout(timer);
    }, [swap?.reveal]);

    const update = (kind: string, key: string, body: Source) => {
        setDraft((previous) => ({ ...previous, [kind]: { ...previous[kind], [key]: body } }));
        setResets((previous) => {
            const next = new Set(previous);
            next.delete(`${kind}/${key}`);
            return next;
        });
    };
    const discard = () => {
        request.current++;
        if (workspace) setDraft(structuredClone(effectiveDefinition(workspace)));
        setResets(new Set());
        setReload((value) => value + 1);
    };
    // Снимок мастера после записи: экран, черновик и часы устройства берут его как есть
    const applySnapshot = (snapshot: Workspace) => {
        const next = { ...snapshot, rules_defaults: workspace?.rules_defaults ?? {} };
        setWorkspace(next);
        setDraft(structuredClone(effectiveDefinition(next)));
        setResets(new Set());
        void refreshDeviceClock();
    };
    // Автосохранение словарей и соответствий: правка, сделанная во время записи, остаётся поверх нового снимка
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const resetsRef = useRef(resets);
    resetsRef.current = resets;
    const inflight = useRef<Promise<boolean> | null>(null);
    const save = (): Promise<boolean> => {
        if (inflight.current) return inflight.current;
        const sent = draftRef.current,
            sentResets = resetsRef.current;
        if (!workspace || editLock || error) return Promise.resolve(false);
        const list = draftChanges(workspace, sent, sentResets);
        if (!list.length) return Promise.resolve(true);
        const context = workspace.context,
            id = workspace.profile.id;
        setBusy(true);
        setSaveState({ state: 'saving' });
        request.current++;
        const run = (async () => {
            try {
                const result = await libraryApi.save(workspace, list);
                if (!alive.current || context !== currentContext.current || id !== selectedRef.current) return false;
                const next = { ...result.snapshot, rules_defaults: workspace.rules_defaults };
                const rebased = structuredClone(effectiveDefinition(next));
                for (const [kind, items] of Object.entries(draftRef.current))
                    for (const [key, body] of Object.entries(items))
                        if (!sameJson(body, sent[kind]?.[key])) rebased[kind] = { ...rebased[kind], [key]: body };
                setWorkspace(next);
                setDraft(rebased);
                setResets((previous) => new Set([...previous].filter((ref) => !sentResets.has(ref))));
                setSaveState({ state: 'saved', at: Date.now() });
                if (result.application_error)
                    toast(`${section === 'layout' ? 'Раскладка сохранена' : 'Словари сохранены'}; применение не завершено`, result.application_error, 'err');
                return true;
            } catch (failure) {
                if (alive.current) setSaveState({ state: 'error', error: failureText(failure) });
                return false;
            } finally {
                inflight.current = null;
                if (alive.current) setBusy(false);
            }
        })();
        inflight.current = run;
        return run;
    };
    saveRef.current = save;
    useEffect(() => {
        if (!dirty || busy || error || editLock || saveState.state === 'error') return;
        const timer = window.setTimeout(() => void saveRef.current(), 700);
        return () => window.clearTimeout(timer);
    }, [draft, resets, dirty, busy, error, editLock, saveState.state]);
    // Правка с обзора сразу записывается в рабочее состояние: модули мест, «Вернуть как в vN»
    const commit = async (list: Change[], done: string, detail = ''): Promise<boolean> => {
        if (!workspace || locked || dirty || !list.length) return false;
        const context = workspace.context,
            id = workspace.profile.id;
        setBusy(true);
        request.current++;
        try {
            const result = await libraryApi.save(workspace, list);
            if (!alive.current || context !== currentContext.current || id !== selectedRef.current) return false;
            applySnapshot(result.snapshot);
            toast(
                result.application_error ? `${done}; применение не завершено` : done,
                result.application_error || detail,
                result.application_error ? 'err' : 'ok',
            );
            return true;
        } catch (failure) {
            if (alive.current) toast('Не удалось сохранить изменение', failureText(failure), 'err');
            return false;
        } finally {
            if (alive.current) setBusy(false);
        }
    };
    const changesActions: ChangesActions = {
        lock: lockReason || (dirty ? 'Сначала дождитесь сохранения словарей' : ''),
        onReset: (kind, key) => void commit([{ kind, key, reset: true }], `Возвращено как в v${workspace?.version.number ?? ''}`),
    };
    // Версия, обновление с устройств и откат меняют профиль целиком: экран берёт новый снимок
    const saveVersion = async (label: string) => {
        if (!workspace) return;
        request.current++;
        const result = await libraryApi.saveVersion(workspace, label);
        if (!alive.current) return;
        setDialog(null);
        applySnapshot(result.snapshot);
        setReload((value) => value + 1);
        toast('Версия сохранена', `«${workspace.profile.name}»: v${result.version.number}${label ? ` «${label}»` : ''}`, 'ok');
    };
    const pull = async () => {
        if (!workspace) return;
        request.current++;
        const result = await libraryApi.pull(workspace);
        if (!alive.current) return;
        setDialog(null);
        applySnapshot(result.snapshot);
        setReload((value) => value + 1);
        toast(
            result.application_error ? `Сохранено v${result.version.number}; применение не завершено` : 'Профиль обновлён с устройств',
            result.application_error || `Записано отличий: ${result.pulled}, сохранено версией v${result.version.number}`,
            result.application_error ? 'err' : 'ok',
        );
    };
    const startSwap = (id: string, to: MachineKind) => {
        // Анимация смены: открытые разделы сворачиваются, строки становятся скелетами
        if (reducedMotion()) return;
        swapLoadedAt.current = 0;
        setOpen(new Set());
        setSwap({ target: id, from: active ? kind : '', to, started: Date.now(), reveal: false });
    };
    // Новый профиль сразу загружается вместо текущего — той же анимацией смены
    const createProfile = async (name: string, core: ProfileCore, copyFrom: string | null): Promise<string | null> => {
        try {
            const result = await libraryApi.createProfile(name, core, copyFrom);
            if (!alive.current) return null;
            setDialog(null);
            if (result.transition) {
                startSwap(result.profile_id, machineKind(core));
                setStatus((previous) => (previous ? { ...previous, transition: result.transition! } : previous));
                setSelected(result.profile_id);
            } else toast('Профиль создан, но не загружен', result.error || '', 'err');
            setReload((value) => value + 1);
            return null;
        } catch (failure) {
            return `Профиль не создан: ${failureText(failure)}`;
        }
    };
    const saveCard = async (card: MachineCard) => {
        try {
            const result = await libraryApi.saveCard(card);
            if (!alive.current) return false;
            setWorkspace((previous) => (previous ? { ...previous, machine_card: result.card } : previous));
            void refreshDeviceClock();
            // Под сервером парка правка типа, номера или IMEI уходит запросом (ADR 0009)
            const requested = result.card.remote?.request && (['series', 'serial', 'imei'] as const).some((key) => card[key] !== result.card[key]);
            toast(
                result.application_error ? 'Карточка сохранена; пояс не применён' : requested ? 'Правка отправлена на сервер парка' : 'Карточка машины сохранена',
                result.application_error || (requested ? 'До ответа сервера действует прежнее значение' : 'Общая для всех профилей машины'),
                result.application_error ? 'err' : 'ok',
            );
            return true;
        } catch (failure) {
            if (alive.current) toast('Не удалось сохранить карточку', failureText(failure), 'err');
            return false;
        }
    };
    const activate = async (id: string) => {
        setDialog(null);
        setBusy(true);
        request.current++;
        startSwap(id, machineKind(profiles.find((item) => item.id === id)?.integration));
        try {
            const result = await libraryApi.activate(id);
            if (alive.current) {
                setStatus((previous) => (previous ? { ...previous, transition: result.transition } : previous));
                setSelected(id);
                setReload((value) => value + 1);
            }
        } catch (failure) {
            if (alive.current) {
                setSwap(null);
                toast('Не удалось загрузить профиль', failureText(failure), 'err');
            }
        } finally {
            if (alive.current) setBusy(false);
        }
    };
    const removeProfile = async () => {
        const removed = profiles.find((item) => item.id === target);
        if (!removed) return;
        await libraryApi.removeProfile(removed.id);
        if (!alive.current) return;
        setDialog(null);
        setReload((value) => value + 1);
        toast('Профиль удалён', `«${removed.name}», версий: ${removed.versions.length}`, 'ok');
    };
    const rollback = async (versionId: number, unsaved?: 'save' | 'discard') => {
        const number = profiles.find((item) => item.id === selected)?.versions.find((version) => version.id === versionId)?.number;
        request.current++;
        const result = await libraryApi.rollback(selected, versionId, unsaved);
        if (!alive.current) return;
        if (result.transition) setStatus((previous) => (previous ? { ...previous, transition: result.transition! } : previous));
        setDialog(null);
        setReload((value) => value + 1);
        toast(`Профиль откачен к v${number}`, [unsaved === 'save' ? 'изменения сохранены версией' : '', result.transition ? 'профиль загружается заново' : ''].filter(Boolean).join('; '), 'ok');
    };
    // «Откатить изменения» у профиля на экране: рабочее состояние снова как его версия; загруженный загружается заново
    const discardChanges = async () => {
        if (!profile) return;
        request.current++;
        const result = await libraryApi.rollback(profile.id, profile.version_id, 'discard');
        if (!alive.current) return;
        if (result.transition) setStatus((previous) => (previous ? { ...previous, transition: result.transition! } : previous));
        setDialog(null);
        setReload((value) => value + 1);
        toast('Изменения откачены', `«${profile.name}» снова как в v${versionNumber(profile)}${result.transition ? '; профиль загружается заново' : ''}`, 'ok');
    };
    // То же у цели сбойного перехода: правки отбрасываются, профиль загружается с версии
    const discardFailed = async () => {
        if (!transition) return;
        await configurationsApi.recover('discard', transition.id);
        if (!alive.current) return;
        setDialog(null);
        setReload((value) => value + 1);
        toast('Изменения откачены', 'Профиль загружается заново', 'ok');
    };
    const removeVersion = async (versionId: number) => {
        await libraryApi.removeVersion(selected, versionId);
        if (alive.current) setReload((value) => value + 1);
    };
    const recover = async (action: 'repair' | 'retry' | 'discard', profileId?: string) => {
        if (!transition) return;
        setBusy(true);
        try {
            await configurationsApi.recover(action, transition.id, profileId);
            if (alive.current) {
                if (action === 'repair') setSelected(transition.profile_id);
                setReload((value) => value + 1);
            }
        } catch (failure) {
            if (alive.current) toast('Ошибка восстановления', failureText(failure), 'err');
        } finally {
            if (alive.current) setBusy(false);
        }
    };

    // Переход к записи с ошибкой: шторка закрывается, лента прокручивается, строка вспыхивает
    const showError = (index: number) => {
        setErrorIndex(index);
        setDrawer(false);
        setJump(index);
        if (broken[index]) setOpen((previous) => new Set(previous).add(broken[index].section));
        if (section !== 'overview') navigate('/profiles/overview');
    };
    useEffect(() => {
        if (jump === null || section !== 'overview' || !workspace) return;
        const item = broken[jump];
        if (!item) {
            setJump(null);
            return;
        }
        // Раздел раскрывается анимацией высоты: прокрутка — когда он раскрылся
        const timer = window.setTimeout(() => {
            setJump(null);
            const element = document.getElementById(item.target) ?? document.getElementById(`lb-${item.section}`);
            if (!element) return;
            scrollInside(element, 'center');
            element.classList.remove('flash');
            void element.offsetWidth;
            element.classList.add('flash');
        }, reducedMotion() ? 0 : 340);
        return () => window.clearTimeout(timer);
    }, [jump, section, workspace, broken]);

    if (!isConfigSection(section))
        return (
            <Navigate
                to={section === 'dict' || section === 'table' ? '/profiles/mapping' : '/profiles/overview'}
                replace
            />
        );

    const profile = profiles.find((item) => item.id === selected);
    const isActive = selected === active;
    const activeProfile = profiles.find((item) => item.id === active);
    // Места профиля — устройства системы: ключ места и есть id устройства
    const placeList = entries<Place>(effective, 'place');
    // Состояние устройств берётся из того же снимка мастера, что и запуск; реестр — пока снимка нет или идёт переход
    const isOnline = (id: string) =>
        runtime?.devices.length
            ? runtime.devices.some((device) => device.id === id && device.online)
            : devices.some((device) => device.id === id && device.status === 'online');
    const onlinePlaces = placeList.filter(([key]) => isOnline(key));
    const deliveryError = status?.devices.find((device) => device.state === 'error')?.error;
    const nameOf = (kind: string, id: string) => {
        if (kind === 'camera') return entityName(effective, 'camera', id);
        if (kind === 'slot') {
            const [stream, config] = id.split('|');
            return `${entityName(effective, 'video_stream', stream)} · ${entityName(effective, 'neural_config', config)}`;
        }
        if (kind === 'surround') return `360 · ${entityName(effective, 'projection', id)}`;
        return id;
    };
    const runtimeStale = isActive && !!runtime && runtime.context !== status?.context;
    const runtimeLine = runtimeFailed
        ? ['warn', 'Нет состояния модулей', 'Мастер не отдаёт снимок запуска']
        : runtimeStale
          ? ['', 'Проверка применения', 'Снимок мастера обновляется']
          : runtimeHealth(runtime, nameOf);
    const health = offline
        ? ['err', 'Нет связи', 'Показаны последние данные']
        : transitioning
          ? [transition.error ? 'err' : 'warn', PHASES[transition.phase], transition.error || 'Рабочие модули остановлены на время загрузки']
          : !isActive
            ? ['', 'Не загружен', activeProfile ? `Работает: ${activeProfile.name}` : 'Нет загруженного профиля']
            : deliveryError
              ? ['err', 'Ошибка применения', deliveryError]
              : placeList.length > onlinePlaces.length
                ? ['warn', 'Не все устройства', 'Проверьте устройства в разделе «Устройства»']
                : runtimeLine[0] === 'ok' && broken.length
                  ? ['warn', 'Применён', 'Есть ошибки ссылок']
                  : runtimeLine;
    // Этап смены профиля: 0 — переключение, 1 — загрузка, 2 — камеры
    const swapStep = !swap ? 0 : swapLoaded ? 2 : active !== swap.target || !transition || transition.phase === 'stopping' ? 0 : 1;
    const swapDetail = [
        'Останавливаем модули прежнего профиля',
        'Загружаем конфигурацию на устройства',
        swapCameras.length ? `Запускаются камеры · ${swapCamerasUp} из ${swapCameras.length}` : 'Запускаем модули',
    ][swapStep];
    const clockLabel =
        isActive && clockSource
            ? { can: 'Шина CAN', modbus: 'АС КРСПС / Modbus', ntp: 'Часы шлюза / NTP', server: 'Часы сервера' }[clockSource]
            : undefined;
    const integrationId = String(effective.machine?.settings?.active_integration ?? '');
    const kind = machineKind(integrationId || activeProfile?.integration);
    const placeKinds = new Set(placeList.flatMap(([, place]) => place.modules ?? []));
    const purposes = new Set(
        entries<CameraSource>(effective, 'camera').flatMap(([, camera]) => Object.values(camera.streams ?? {}).flatMap((stream) => stream.purposes ?? [])),
    );
    const gatewayModules = entity<{ modules: Record<string, Source> }>(effective, 'integration', integrationId)?.modules ?? {};
    const modules: HeroModule[] = [
        { icon: 'eye', name: 'Техническое зрение', on: placeKinds.has('neural') },
        { icon: '360', name: 'Система 360', on: placeKinds.has('birdview') },
        { icon: 'arch', name: 'Запись', on: purposes.has('record') },
        { icon: 'layers', name: 'Мастер обнаружений', on: !!rules.settings },
        { icon: 'gate', name: 'АС КРСПС', on: !!integrationId && !!entity(effective, 'integration', integrationId) },
        { icon: 'bus', name: 'Modbus', on: !!gatewayModules.modbus && gatewayModules.modbus.enabled !== false },
    ];
    const heroPlaces: HeroPlace[] = placeList.map(([key, place]) => ({
        key,
        name: place.name,
        ip: devices.find((device) => device.id === key)?.ip ?? '',
        online: isOnline(key),
        available: place.available ?? [],
        modules: place.modules ?? [],
        missing: !!place.missing,
    }));
    // Все устройства машины: устройства нового профиля и сопоставление устройств файла
    const systemPlaces: HeroPlace[] = devices.filter((device) => device.status !== 'foreign').map((device) => {
        const available = PLACE_MODULES.filter((module) => device.modules.includes(module));
        return { key: device.id, name: device.name || device.id, ip: device.ip, online: device.status === 'online', available, modules: available };
    });
    const layoutList = entries<ProfileLayout>(effective, 'layout');
    const firstGrid = layoutList[0] ? layoutFromSaved(layoutList[0][1]).grid : null;
    const runningCameras =
        isActive && runtime?.devices.length
            ? new Set(runtime.devices.flatMap((device) => device.items).filter((item) => item.kind === 'camera' && item.state === 'running').map((item) => item.id)).size
            : null;
    // Модули устройств: у загруженного профиля их смена проводится переходом
    const savePlaces = (off: Record<string, string[]>) =>
        commit(
            Object.entries(off).map(([key, modules]) => ({ kind: 'place', key, body: { off: modules } })),
            'Модули устройств сохранены',
            isActive ? 'Профиль загружается заново' : '',
        );

    const stepIndex = transition ? Math.max(0, STEPS.indexOf(transition.phase as (typeof STEPS)[number])) : 0;
    const notices: ReactNode[] = [];
    if (offline)
        notices.push(
            <div className="banner is-err" role="status" key="offline">
                <Icon name="warn" size={16} />
                <b>Нет связи с мастером</b>
                <span>Показаны последние данные. Редактирование временно недоступно.</span>
                <div className="acts">
                    <button className="btn btn--sm" onClick={() => setReload((value) => value + 1)}>
                        Повторить
                    </button>
                </div>
            </div>,
        );
    if (!admin)
        notices.push(
            <div className="banner is-info" role="status" key="readonly">
                <Icon name="lock" size={16} />
                <b>Только просмотр</b>
                <span>Менять и загружать профили может администратор.</span>
            </div>,
        );
    if (stale && dirty)
        notices.push(
            <div className="banner" role="status" key="stale">
                <Icon name="warn" size={16} />
                <b>Профиль изменился. Черновик сохранён на экране</b>
                <span>Сохранение заблокировано</span>
                <div className="acts">
                    <button className="btn btn--sm" onClick={() => guard(discard)}>
                        Обновить
                    </button>
                </div>
            </div>,
        );
    if (loadError && workspace)
        notices.push(
            <div className="banner is-err" role="status" key="load-error">
                <Icon name="warn" size={16} />
                <b>Не удалось обновить профиль</b>
                <span>Показаны последние данные</span>
                <div className="acts">
                    <button className="btn btn--sm" onClick={() => setReload((value) => value + 1)}>
                        Повторить
                    </button>
                </div>
            </div>,
        );
    // Ход перехода показывает карточка; полоса остаётся только для сбоя и исправления профиля — с кнопками восстановления.
    // Другой профиль загружается кнопкой «Сменить профиль»
    const failedProfile = profiles.find((item) => item.id === transition?.profile_id);
    const targetChanges = failedProfile?.changes ?? 0;
    if (transitioning && (transition.error || transition.phase === 'repairing'))
        notices.push(
            <div className={`lb-trans${transition.error ? ' is-fail' : ''}`} role={transition.error ? 'alert' : 'status'} key="transition">
                <b>
                    {transition.error ? 'Не удалось загрузить профиль' : transition.phase === 'repairing' ? 'Исправление профиля' : 'Загрузка профиля'} «
                    {profiles.find((item) => item.id === transition.profile_id)?.name || transition.profile_id}»
                </b>
                <div className="steps">
                    {STEPS.map((step, index) => (
                        <span key={step} style={{ display: 'contents' }}>
                            {index > 0 && <span className="step-line" />}
                            <span className={`step ${index < stepIndex ? 'is-done' : index === stepIndex ? (transition.error ? 'is-fail' : 'is-on') : ''}`}>
                                <span className="n">{index < stepIndex ? '✓' : index + 1}</span>
                                {PHASES[step]}
                            </span>
                        </span>
                    ))}
                </div>
                {(transition.error || transition.phase === 'repairing') && (
                    <div className="lb-trans-f">
                        {transition.error && <span>{transition.error}</span>}
                        {transition.phase === 'repairing' && !transition.error && (
                            <span>Модули остановлены, профиль можно править: поправьте его и нажмите «Перезагрузить»</span>
                        )}
                        {admin && (
                            <span className="acts">
                                <button className="btn btn--sm" disabled={busy || dirty} onClick={() => recover('retry')}
                                    data-tip="Загрузить профиль заново">
                                    Перезагрузить
                                </button>
                                {targetChanges > 0 && (
                                    <button className="btn btn--sm" disabled={busy || dirty} onClick={() => setDialog('discard-failed')}
                                        data-tip="Отбросить несохранённые правки (они отмечены жёлтым) и загрузить профиль с его версии">
                                        Откатить изменения
                                    </button>
                                )}
                            </span>
                        )}
                    </div>
                )}
            </div>,
        );
    const noticeBlock = notices.length ? <div className="lb-notices">{notices}</div> : null;
    const healthTone = (health[0] === 'info' ? '' : health[0]) as '' | 'ok' | 'warn' | 'err';
    const targetProfile = profiles.find((item) => item.id === target);
    const heroOf = (empty: boolean) => (
        <ProfileHero
            empty={empty}
            swap={swap ? { from: swap.from, to: swap.to, step: swapStep, detail: swapDetail, reveal: swap.reveal } : undefined}
            kind={kind}
            profile={empty ? undefined : profile}
            profiles={profiles}
            admin={admin}
            lock={changesActions.lock}
            menuLock={lockReason}
            switchLock={switchLock}
            pullLock={!isActive ? 'Только у загруженного профиля' : changesActions.lock}
            tone={empty ? '' : healthTone}
            status={health[1]}
            detail={healthTone === 'ok' ? '' : health[2]}
            broken={empty ? 0 : broken.length}
            onBroken={() => setDrawer(true)}
            onRuntime={isActive && runtime?.devices.length ? () => setRuntimeDrawer(true) : undefined}
            metrics={{
                online: onlinePlaces.length,
                devices: placeList.length,
                running: runningCameras,
                cameras: Object.keys(effective.camera ?? {}).length,
                layouts: layoutList.length,
                grid: firstGrid ? presetOf(firstGrid) || `${firstGrid.cols} × ${firstGrid.rows}` : '',
            }}
            modules={modules}
            card={workspace?.machine_card ?? NO_CARD}
            places={heroPlaces}
            timeSource={clockLabel}
            changes={versionChanges.length}
            onSaveCard={saveCard}
            onSavePlaces={savePlaces}
            actions={{
                onPick: (id) => {
                    setTarget(id);
                    setDialog('load');
                },
                onDelete: (id) => {
                    setTarget(id);
                    setDialog('delete');
                },
                onNew: () => setDialog('new'),
                onImport: () => setDialog('import'),
                onExport: () => setDialog('export'),
                onVersions: () => setDialog('versions'),
                onSave: () => setDialog('save'),
                onDiscard: () => setDialog('discard'),
                onPull: () => setDialog('pull'),
            }}
        />
    );

    return (
        <section className="screen mod-screen cf-screen lb-screen">
            <nav className="lb-compact-nav" aria-label="Разделы конфигурации">
                <div className="subnav">
                    {CONFIG_SECTIONS.map((item) => (
                        <NavLink
                            className={({ isActive: on }) => `sub${on ? ' is-on' : ''}`}
                            key={item.id}
                            to={`/profiles/${item.id}`}
                        >
                            {item.label}
                        </NavLink>
                    ))}
                </div>
            </nav>
            <div className="lb-view">
                {!ready ? (
                    <div className="mod-loading" role="status">
                        <span className="spin" />
                        Загрузка профилей
                    </div>
                ) : !profiles.length && offline ? (
                    <ConfigurationFailure onRetry={() => setReload((value) => value + 1)} />
                ) : !profiles.length ? (
                    <div className="lb-empty lb-empty-stage">
                        <Icon name="kit" size={40} />
                        <h2>Профилей ещё нет</h2>
                        <p>
                            Профиль хранит камеры, нейросети, зоны и настройки машины. Создайте новый профиль на ядре машины
                            или загрузите файл профиля, подготовленный на другой машине.
                        </p>
                        <span className="lb-buttons">
                            <button className="btn btn--acc" disabled={!admin} onClick={() => setDialog('new')}>
                                <Icon name="plus" size={16} />
                                Новый профиль
                            </button>
                            <button className="btn" disabled={!admin} onClick={() => setDialog('import')}>
                                <Icon name="down" size={16} />
                                Импорт
                            </button>
                        </span>
                    </div>
                ) : !active && section === 'overview' ? (
                    <div className="pf-ov">
                        {noticeBlock}
                        {heroOf(true)}
                        <div className="pf-empty">
                            <Icon name="kit" size={22} />
                            <div>
                                <b>Состав профиля появится после выбора</b>
                                <span>Камеры, тех. зрение, 360, правила машины и отображения приходят из профиля. До выбора эти разделы скрыты в меню.</span>
                            </div>
                        </div>
                    </div>
                ) : !active ? (
                    <div className="lb-empty lb-empty-stage">
                        <Icon name="kit" size={40} />
                        <h2>Профиль не выбран</h2>
                        <p>{section === 'layout' ? 'Раскладка камер' : 'Словари и соответствия'} относятся к профилю машины. Выберите профиль на странице «Обзор».</p>
                        <button className="btn btn--acc" onClick={() => navigate('/profiles/overview')}>
                            Перейти к обзору
                        </button>
                    </div>
                ) : loadError && !workspace ? (
                    <ConfigurationFailure
                        error={loadError}
                        profileName={profile?.name || selected}
                        onRetry={() => setReload((value) => value + 1)}
                    />
                ) : !workspace ? (
                    <div className="lb-skel" role="status" aria-label="Загрузка конфигурации">
                        {[0, 1, 2].map((index) => (
                            <div className="card" key={index}>
                                <div className="skel" style={{ width: '30%' }} />
                                <div className="skel" style={{ width: '90%' }} />
                                <div className="skel" style={{ width: '76%' }} />
                                <div className="skel" style={{ width: '84%' }} />
                            </div>
                        ))}
                    </div>
                ) : section === 'overview' ? (
                    <ProfileOverview
                        workspace={workspace}
                        skeleton={swap ? (swap.reveal ? 'reveal' : 'on') : undefined}
                        definition={effective}
                        timeSource={clockLabel}
                        errors={broken}
                        diffs={versionChanges}
                        changes={changesActions}
                        devices={devices}
                        open={open}
                        onToggle={(id) =>
                            setOpen((previous) => {
                                const next = new Set(previous);
                                if (next.has(id)) next.delete(id);
                                else next.add(id);
                                return next;
                            })
                        }
                        hero={heroOf(false)}
                        notices={noticeBlock}
                        onError={(index) => {
                            setErrorIndex(index);
                            setDrawer(true);
                        }}
                    />
                ) : section === 'layout' ? (
                    <CameraLayoutPage
                        layout={layoutOf(draft.camera_layout?.main)}
                        cameras={layoutCameras}
                        lock={editLock}
                        save={saveState}
                        onChange={(layout) => {
                            if (saveState.state === 'error') setSaveState({ state: 'idle' });
                            update('camera_layout', 'main', layout as unknown as Source);
                        }}
                    />
                ) : (
                    <>
                        {noticeBlock}
                        {!rules.id || !draft.integration?.[rules.id] ? (
                            <div className="lb-empty">Интеграция АС КРСПС в этот профиль не включена</div>
                        ) : !rules.settings?.table ? (
                            <div className="lb-empty">Правила профиля не сохранены, мастер обнаружений недоступен</div>
                        ) : (
                            <fieldset className="lb-editable" disabled={!!editLock}>
                                <MappingPage
                                    settings={rules.settings}
                                    defaults={profileRules(workspace, workspace.base).settings ?? undefined}
                                    catalog={catalog}
                                    cameras={cameras}
                                    places={Object.keys(draft.place ?? {}).map((id) => ({ id, name: String(draft.place?.[id]?.name || id) }))}
                                    changedIds={changedModels}
                                    profile={workspace.profile}
                                    version={workspace.version.number}
                                    save={saveState}
                                    blocked={editLock || error}
                                    onRetry={() => {
                                        setSaveState({ state: 'idle' });
                                        void save();
                                    }}
                                    onChange={(settings) => {
                                        if (saveState.state === 'error') setSaveState({ state: 'idle' });
                                        update('rules', rules.id, settings as unknown as Source);
                                    }}
                                />
                            </fieldset>
                        )}
                    </>
                )}
            </div>
            {drawer && (
                <ErrorsDrawer
                    items={broken}
                    current={errorIndex}
                    onClose={() => setDrawer(false)}
                    onShow={showError}
                    onOpenModule={(to) => {
                        setDrawer(false);
                        navigate(to);
                    }}
                />
            )}
            {pending && (
                <Modal
                    title={unsavedLayout && unsavedRules ? 'Правки профиля не сохранены' : unsavedLayout ? 'Раскладка камер не сохранена' : 'Словари и соответствия не сохранены'}
                    onClose={() => {
                        setPending(null);
                        cancelNavigation();
                    }}
                    footer={
                        <>
                            <button
                                className="btn"
                                disabled={busy}
                                onClick={() => {
                                    setPending(null);
                                    cancelNavigation();
                                }}
                            >
                                Отмена
                            </button>
                            <button
                                className="btn"
                                disabled={busy}
                                onClick={() => {
                                    setPending(null);
                                    discard();
                                    pending();
                                }}
                            >
                                Не сохранять
                            </button>
                            <button
                                className="btn btn--acc"
                                disabled={!!editLock || !!error || busy}
                                onClick={async () => {
                                    if (await save()) {
                                        setPending(null);
                                        pending();
                                    }
                                }}
                            >
                                Повторить и продолжить
                            </button>
                        </>
                    }
                >
                    <div className="modal-b">
                        <p>Последнюю правку профиля «{workspace?.profile.name}» записать не удалось: {error || saveState.error || 'нет ответа мастера'}.</p>
                        <p>
                            «Не сохранять» вернёт {unsavedLayout && unsavedRules ? 'раскладку камер, словари и соответствия' : unsavedLayout ? 'раскладку камер' : 'словари и соответствия'} к
                            сохранённому состоянию.
                        </p>
                    </div>
                </Modal>
            )}
            {dialog === 'import' && (
                <ImportDialog
                    profiles={profiles}
                    places={systemPlaces}
                    onClose={() => setDialog(null)}
                    onImported={(title, description) => {
                        setDialog(null);
                        setReload((value) => value + 1);
                        toast(title, description, 'ok');
                    }}
                />
            )}
            {dialog === 'export' && profile && <ExportDialog profile={profile} changes={versionChanges.length} onClose={() => setDialog(null)} />}
            {dialog === 'new' && (
                <NewProfileDialog current={activeProfile} places={systemPlaces} onClose={() => setDialog(null)} onCreate={createProfile} />
            )}
            {dialog === 'discard' && profile && (
                <DiscardDialog
                    profile={profile}
                    changes={versionChanges}
                    count={versionChanges.length}
                    active={isActive}
                    onClose={() => setDialog(null)}
                    onSaveFirst={() => setDialog('save')}
                    onConfirm={discardChanges}
                />
            )}
            {dialog === 'discard-failed' && failedProfile && (
                <DiscardDialog
                    profile={failedProfile}
                    changes={failedProfile.id === selected ? versionChanges : null}
                    count={targetChanges}
                    active
                    onClose={() => setDialog(null)}
                    onConfirm={discardFailed}
                />
            )}
            {dialog === 'save' && profile && (
                <SaveVersionDialog profile={profile} changes={versionChanges} onClose={() => setDialog(null)} onSave={saveVersion} />
            )}
            {dialog === 'pull' && profile && workspace && (
                <PullDialog
                    profile={profile}
                    workspace={workspace}
                    changes={versionChanges}
                    places={heroPlaces}
                    onClose={() => setDialog(null)}
                    onPull={pull}
                />
            )}
            {dialog === 'load' && targetProfile && (
                <LoadDialog
                    current={activeProfile}
                    target={targetProfile}
                    disabled={!!switchLock || dirty}
                    onClose={() => setDialog(null)}
                    onConfirm={() => void activate(targetProfile.id)}
                />
            )}
            {dialog === 'delete' && targetProfile && (
                <DeleteDialog profile={targetProfile} onClose={() => setDialog(null)} onConfirm={removeProfile} />
            )}
            {dialog === 'versions' && profile && (
                <VersionsDialog
                    profile={profile}
                    changes={versionChanges}
                    lock={changesActions.lock}
                    onClose={() => setDialog(null)}
                    onRollback={rollback}
                    onRemove={removeVersion}
                />
            )}
            {runtimeDrawer && runtime && (
                <RuntimeDrawer
                    snapshot={runtime}
                    nameOf={nameOf}
                    deviceName={(place) => String(effective.place?.[place]?.name || place)}
                    onClose={() => setRuntimeDrawer(false)}
                />
            )}
        </section>
    );
}
