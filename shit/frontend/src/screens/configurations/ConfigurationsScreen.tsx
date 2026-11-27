import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Navigate, NavLink, useNavigate, useParams } from 'react-router-dom';
import { Icon } from '../../app/Icons';
import { Modal, Seg } from '../../app/Modal';
import { useToast } from '../../app/Toast';
import { useRole } from '../../app/role';
import { useSystem } from '../../app/SystemContext';
import { useDeviceClock, refreshDeviceClock } from '../../app/useDeviceClock';
import { useNavigationGuard } from '../../app/use-navigation-guard';
import { reducedMotion } from '../../app/motion';
import { sameJson } from '../../utils/same-json';
import { configurationsApi, dictionariesOf, isIskraTable, isKztTable } from './api';
import { DictionariesPanel, IskraTablePanel, KztTablePanel, RsmTablePanel, settingsError, tableUsage } from './TablePanels';
import { ProfileOverview } from './ProfileOverview';
import { ProfileHero, type HeroModule, type HeroPlace, type PlacesChange } from './ProfileHero';
import type { PassportActions } from './PassportDiffs';
import { machineKind } from './machine-kind';
import { ErrorsDrawer } from './ErrorsDrawer';
import { RuntimeDrawer } from './RuntimeDrawer';
import { runtimeHealth } from './runtime-health';
import { useRuntimeState } from './runtime-state';
import {
    DeleteDialog,
    ExportDialog,
    FoldPassportDialog,
    ImportDialog,
    LoadDialog,
    ResetPassportDialog,
    UpdatePassportDialog,
    VersionsDialog,
} from './ProfileDialogs';
import { describeBroken, entityName, passportDifferences, type SectionId } from './profile-model';
import { scrollInside } from './scroll';
import {
    effectiveDefinition,
    entries,
    entity,
    libraryApi,
    LibraryRequestError,
    modelCatalog,
    passportChanges,
    profileRules,
    type CameraSource,
    type Change,
    type ConfigStatus,
    type Definition,
    type Place,
    type Profile,
    type ProfileLayout,
    type Source,
    type Workspace,
} from './library-api';
import { layoutFromSaved, presetOf } from '../live/model';
import { CONFIG_SECTIONS, isConfigSection } from './sections';
import './configurations.css';
import './library.css';
import './profiles.css';

const keepsDraft = (path: string) => /^(?:\/app)?\/profiles(?:\/|$)/.test(path);
const PHASES = {
    stopping: 'Остановка модулей',
    loading: 'Загрузка конфигурации',
    starting: 'Запуск модулей',
    repairing: 'Исправление паспорта',
    complete: '',
};
const STEPS = ['stopping', 'loading', 'starting'] as const;
const failureText = (failure: unknown) => (failure instanceof Error ? failure.message : 'Ошибка запроса');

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

type Dialog = 'import' | 'export' | 'load' | 'delete' | 'versions' | 'update' | 'reset' | 'fold' | null;

export default function ConfigurationsScreen() {
    const section = useParams().section ?? '';
    const navigate = useNavigate();
    const [profiles, setProfiles] = useState<Profile[]>([]);
    const [selected, setSelected] = useState('');
    const [active, setActive] = useState<string | null>(null);
    const [status, setStatus] = useState<ConfigStatus | null>(null);
    const [workspace, setWorkspace] = useState<Workspace | null>(null);
    const [draft, setDraft] = useState<Definition>({});
    const [resets, setResets] = useState<Set<string>>(new Set());
    const [ready, setReady] = useState(false);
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
    const [mappingMode, setMappingMode] = useState(section === 'dict' ? 'dictionaries' : 'mapping');
    const [reload, setReload] = useState(0);
    const alive = useRef(true);
    const currentContext = useRef('');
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
        () => (workspace ? passportChanges(workspace, draft, resets) : []),
        [workspace, draft, resets],
    );
    const dirty = changes.length > 0;
    const dirtyRef = useRef(dirty);
    dirtyRef.current = dirty;
    const selectedVersion = profiles.find((profile) => profile.id === selected)?.version_id;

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
        setWorkspace((previous) =>
            previous?.profile.id === selected && previous.profile.version_id === selectedVersion ? previous : null,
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

    const guard = useCallback(
        (action: () => void) => {
            if (dirty) setPending(() => action);
            else action();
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
    const rules = workspace ? profileRules(workspace, draft) : { id: '', settings: null };
    const catalog = useMemo(() => modelCatalog(draft), [draft]);
    // Нейроконфигурации, у которых паспорт меняет саму конфигурацию или её соответствия мастера
    const passportModels = useMemo(() => {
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
                    device: camera.place,
                })),
        [draft],
    );
    const error = settingsError(rules.settings?.dictionaries);
    const effective = useMemo(() => (workspace ? effectiveDefinition(workspace) : {}), [workspace]);
    const broken = useMemo(() => describeBroken(workspace?.broken ?? [], effective), [workspace, effective]);
    const differences = useMemo(() => (workspace ? passportDifferences(workspace) : []), [workspace]);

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
    const save = async (): Promise<boolean> => {
        if (!workspace || locked || error || !changes.length) return false;
        const context = workspace.context,
            id = workspace.profile.id;
        setBusy(true);
        request.current++;
        try {
            const result = await libraryApi.save(workspace, changes);
            if (!alive.current || context !== currentContext.current || id !== selectedRef.current) return false;
            applySnapshot(result.snapshot);
            toast(
                result.application_error ? 'Паспорт сохранён; применение не завершено' : 'Паспорт сохранён',
                result.application_error || '',
                result.application_error ? 'err' : 'ok',
            );
            return true;
        } catch (failure) {
            if (alive.current) toast('Не удалось сохранить паспорт', failureText(failure), 'err');
            return false;
        } finally {
            if (alive.current) setBusy(false);
        }
    };
    // Правка паспорта сразу записывается: карточка, привязки, возврат к профилю, «Оставить своё»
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
            if (alive.current) toast('Не удалось сохранить паспорт', failureText(failure), 'err');
            return false;
        } finally {
            if (alive.current) setBusy(false);
        }
    };
    const passport: PassportActions = {
        lock: lockReason || (dirty ? 'Сначала дождитесь сохранения словарей' : ''),
        onSave: (kind, key, body) => void commit([{ kind, key, body }], 'Паспорт сохранён'),
        onReset: (kind, key) => void commit([{ kind, key, reset: true }], 'Возвращено как в профиле'),
        onKeep: (kind, key) => void commit([{ kind, key, keep: true }], 'Значение паспорта оставлено', 'Новая версия профиля принята для этой записи'),
    };
    const resetAll = async () => {
        if (!workspace) return;
        request.current++;
        const result = await libraryApi.resetPassport(workspace);
        if (!alive.current) return;
        setDialog(null);
        if (result.snapshot) {
            applySnapshot(result.snapshot);
            toast(
                result.application_error ? 'Паспорт сброшен; применение не завершено' : 'Паспорт сброшен к профилю',
                result.application_error || `Возвращено записей: ${result.removed.length}`,
                result.application_error ? 'err' : 'ok',
            );
        } else {
            if (result.transition) setStatus((previous) => (previous ? { ...previous, transition: result.transition! } : previous));
            setReload((value) => value + 1);
            toast('Паспорт сброшен к профилю', 'Профиль загружается заново', 'ok');
        }
    };
    const foldPassport = async () => {
        if (!workspace) return;
        request.current++;
        const result = await libraryApi.foldPassport(workspace);
        if (!alive.current) return;
        setDialog(null);
        applySnapshot(result.snapshot);
        setReload((value) => value + 1);
        toast('Паспорт по умолчанию заменён', `Профиль «${workspace.profile.name}»: версия v${result.version.number}, отличий свёрнуто: ${result.folded}`, 'ok');
    };
    const activate = async (id: string) => {
        setDialog(null);
        setBusy(true);
        request.current++;
        try {
            const result = await libraryApi.activate(id);
            if (alive.current) {
                setStatus((previous) => (previous ? { ...previous, transition: result.transition } : previous));
                setSelected(id);
                setReload((value) => value + 1);
            }
        } catch (failure) {
            if (alive.current) toast('Не удалось загрузить профиль', failureText(failure), 'err');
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
    const selectVersion = async (versionId: number) => {
        const result = await libraryApi.selectVersion(selected, versionId);
        if (!alive.current) return;
        if (result.transition) setStatus((previous) => (previous ? { ...previous, transition: result.transition! } : previous));
        setDialog(null);
        setReload((value) => value + 1);
        toast('Версия профиля выбрана', result.transition ? 'Профиль загружается заново' : '', 'ok');
    };
    const removeVersion = async (versionId: number) => {
        await libraryApi.removeVersion(selected, versionId);
        if (alive.current) setReload((value) => value + 1);
    };
    const recover = async (action: 'repair' | 'retry', profileId?: string) => {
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
    const ownBindings = [
        ...new Set(Object.values(effective.binding ?? {}).map((binding) => String(binding.device_id)).filter(Boolean)),
    ];
    // Состояние устройств берётся из того же снимка мастера, что и запуск; реестр — пока снимка нет или идёт переход
    const onlineBindings = ownBindings.filter((id) =>
        runtime?.devices.length
            ? runtime.devices.some((device) => device.id === id && device.online)
            : devices.some((device) => device.id === id && device.status === 'online'),
    );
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
              : ownBindings.length > onlineBindings.length
                ? ['warn', 'Не все устройства', 'Проверьте привязки устройств']
                : runtimeLine[0] === 'ok' && broken.length
                  ? ['warn', 'Применён', 'Есть ошибки ссылок']
                  : runtimeLine;
    const conflicts = differences.filter((item) => item.conflict).length;
    const clockLabel =
        isActive && clockSource
            ? { can: 'Шина CAN', modbus: 'АС КРСПС / Modbus', ntp: 'Часы шлюза / NTP', server: 'Часы сервера' }[clockSource]
            : undefined;
    const integrationId = String(effective.machine?.settings?.active_integration ?? '');
    const kind = machineKind(integrationId || activeProfile?.integration);
    const placeList = entries<Place>(effective, 'place');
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
    // Места, на которых что-то стоит: убрать такое место нельзя, пока сущности ссылаются на него
    const usedPlaces = new Set([
        ...Object.keys(effective.surround_output ?? {}),
        ...['camera', 'video_stream', 'neural_slot', 'calibration', 'correction_link', 'preset', 'projection'].flatMap((kind) =>
            Object.values(effective[kind] ?? {}).map((body) => String(body.place ?? '')),
        ),
    ]);
    const heroPlaces: HeroPlace[] = placeList.map(([key, place]) => ({
        key,
        name: place.name,
        modules: place.modules ?? [],
        device: String(effective.binding?.[key]?.device_id ?? ''),
        added: !workspace?.base.place?.[key],
        used: usedPlaces.has(key),
    }));
    const layoutList = entries<ProfileLayout>(effective, 'layout');
    const firstGrid = layoutList[0] ? layoutFromSaved(layoutList[0][1]).grid : null;
    const runningCameras =
        isActive && runtime?.devices.length
            ? new Set(runtime.devices.flatMap((device) => device.items).filter((item) => item.kind === 'camera' && item.state === 'running').map((item) => item.id)).size
            : null;
    // Привязки не по профилю: отличие машины, которое показывает раздел мест
    const movedBindings = Object.values(workspace?.entities.binding ?? {}).filter((entry) => entry.state !== 'profile').length;
    const saveCard = (identity: Source, settings: Source) => {
        const list = [
            { kind: 'machine', key: 'identity', body: identity },
            { kind: 'machine', key: 'settings', body: settings },
        ].filter((change) => !sameJson(change.body, effective.machine?.[change.key] ?? {}));
        return list.length ? commit(list, 'Карточка машины сохранена') : Promise.resolve(true);
    };
    const savePlaces = ({ bindings, places, removed }: PlacesChange) =>
        commit(
            [
                ...places.map(({ key, name, modules }) => ({ kind: 'place', key, body: { name, modules } })),
                ...Object.entries(bindings).map(([key, device_id]) => ({ kind: 'binding', key, body: { ...(effective.binding?.[key] ?? {}), device_id } })),
                ...removed.flatMap((key) => [
                    { kind: 'place', key, reset: true },
                    { kind: 'binding', key, reset: true },
                ]),
            ],
            'Места и устройства сохранены',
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
    if (transitioning)
        notices.push(
            <div className={`lb-trans${transition.error ? ' is-fail' : ''}`} role={transition.error ? 'alert' : 'status'} key="transition">
                <b>
                    {transition.error ? 'Не удалось загрузить профиль' : 'Загрузка профиля'} «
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
                {(transition.error || repairing) && (
                    <div className="lb-trans-f">
                        {transition.error && <span>{transition.error}</span>}
                        {admin && (
                            <span className="acts">
                                <button className="btn btn--sm" disabled={busy || dirty} onClick={() => recover('repair')}>
                                    Исправить паспорт
                                </button>
                                <button className="btn btn--sm" disabled={busy || dirty} onClick={() => recover('retry')}>
                                    Повторить переход
                                </button>
                                {transition.previous_profile_id && (
                                    <button
                                        className="btn btn--sm"
                                        disabled={busy || dirty}
                                        onClick={() => recover('retry', transition.previous_profile_id!)}
                                    >
                                        Загрузить прежний профиль
                                    </button>
                                )}
                            </span>
                        )}
                    </div>
                )}
            </div>,
        );
    const noticeBlock = notices.length ? <div className="lb-notices">{notices}</div> : null;
    const showFooter = !!workspace && (section !== 'overview' || dirty);
    const healthTone = (health[0] === 'info' ? '' : health[0]) as '' | 'ok' | 'warn' | 'err';
    const targetProfile = profiles.find((item) => item.id === target);
    const heroOf = (empty: boolean) => (
        <ProfileHero
            empty={empty}
            kind={kind}
            profile={empty ? undefined : profile}
            profiles={profiles}
            admin={admin}
            lock={passport.lock}
            menuLock={lockReason}
            tone={empty ? '' : healthTone}
            status={health[1]}
            detail={healthTone === 'ok' ? '' : health[2]}
            broken={empty ? 0 : broken.length}
            onBroken={() => setDrawer(true)}
            onRuntime={isActive && runtime?.devices.length ? () => setRuntimeDrawer(true) : undefined}
            metrics={{
                online: onlineBindings.length,
                devices: ownBindings.length,
                running: runningCameras,
                cameras: Object.keys(effective.camera ?? {}).length,
                layouts: layoutList.length,
                grid: firstGrid ? presetOf(firstGrid) || `${firstGrid.cols} × ${firstGrid.rows}` : '',
            }}
            modules={modules}
            identity={effective.machine?.identity ?? {}}
            settings={effective.machine?.settings ?? {}}
            places={heroPlaces}
            devices={devices}
            timeSource={clockLabel}
            differences={differences.length + movedBindings}
            conflicts={conflicts}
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
                onImport: () => setDialog('import'),
                onExport: () => setDialog('export'),
                onVersions: () => setDialog('versions'),
                onUpdate: () => setDialog('update'),
                onResetAll: () => setDialog('reset'),
                onFold: () => setDialog('fold'),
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
                            Профиль хранит камеры, нейросети, зоны и настройки машины. Его готовит программист и передаёт
                            файлом: импортируйте файл профиля, чтобы начать работу.
                        </p>
                        <button className="btn btn--acc" disabled={!admin} onClick={() => setDialog('import')}>
                            <Icon name="down" size={16} />
                            Импорт
                        </button>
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
                        <p>Словари и соответствия относятся к профилю машины. Выберите профиль на странице «Обзор».</p>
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
                        key={workspace.profile.id}
                        workspace={workspace}
                        definition={effective}
                        timeSource={clockLabel}
                        errors={broken}
                        diffs={differences}
                        passport={passport}
                        onRemovePlace={(key) =>
                            void commit(
                                [
                                    { kind: 'place', key, reset: true },
                                    { kind: 'binding', key, reset: true },
                                ],
                                'Место убрано',
                            )
                        }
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
                ) : (
                    <>
                        {noticeBlock}
                        <fieldset className="lb-editable" disabled={locked}>
                            {(
                                <>
                                    <div className="lb-editor-toolbar">
                                        <Seg>
                                            <button
                                                className={mappingMode === 'mapping' ? 'is-on' : ''}
                                                onClick={() => setMappingMode('mapping')}
                                            >
                                                Соответствия мастера
                                            </button>
                                            <button
                                                className={mappingMode === 'dictionaries' ? 'is-on' : ''}
                                                onClick={() => setMappingMode('dictionaries')}
                                            >
                                                Словари профиля
                                            </button>
                                        </Seg>
                                        <span className="lb-map-route">
                                            Нейросеть <Icon name="chev" size={12} /> Мастер <Icon name="chev" size={12} /> АС КРСПС
                                        </span>
                                    </div>
                                    {!rules.id || !draft.integration?.[rules.id] ? (
                                        <div className="lb-empty">Интеграция АС КРСПС в этот профиль не включена</div>
                                    ) : !rules.settings?.table ? (
                                        <div className="lb-empty">Правила профиля не сохранены, мастер обнаружений недоступен</div>
                                    ) : mappingMode === 'dictionaries' ? (
                                        <DictionariesPanel
                                            value={rules.settings.dictionaries ?? {}}
                                            defaults={profileRules(workspace, workspace.base).settings?.dictionaries}
                                            usage={tableUsage(rules.settings.table, catalog)}
                                            onChange={(dictionaries) =>
                                                update('rules', rules.id, { ...rules.settings, dictionaries } as unknown as Source)
                                            }
                                        />
                                    ) : isKztTable(rules.settings.table) ? (
                                        <KztTablePanel
                                            passportIds={passportModels}
                                            value={rules.settings.table}
                                            onChange={(table) => update('rules', rules.id, { ...rules.settings, table } as unknown as Source)}
                                            modbus={rules.settings.modbus ?? { enabled: true, period_s: 60 }}
                                            onModbus={(modbus) => update('rules', rules.id, { ...rules.settings, modbus } as unknown as Source)}
                                            dicts={dictionariesOf(rules.settings)}
                                            catalog={catalog}
                                            running={new Map()}
                                            cameras={cameras}
                                        />
                                    ) : isIskraTable(rules.settings.table) ? (
                                        <IskraTablePanel
                                            passportIds={passportModels}
                                            value={rules.settings.table}
                                            onChange={(table) => update('rules', rules.id, { ...rules.settings, table } as unknown as Source)}
                                            dicts={dictionariesOf(rules.settings)}
                                            catalog={catalog}
                                            running={new Map()}
                                            cameras={cameras}
                                        />
                                    ) : (
                                        <RsmTablePanel
                                            passportIds={passportModels}
                                            value={rules.settings.table}
                                            onChange={(table) => update('rules', rules.id, { ...rules.settings, table } as unknown as Source)}
                                            dicts={dictionariesOf(rules.settings)}
                                            catalog={catalog}
                                            running={new Map()}
                                            cameras={cameras}
                                        />
                                    )}
                                </>
                            )}
                        </fieldset>
                    </>
                )}
            </div>
            {showFooter && workspace && (
                <footer className="cr-foot">
                    <span className="seps">
                        <span>{admin ? `Паспорт: ${workspace.profile.name}` : 'Только просмотр'}</span>
                        {dirty && <span className="is-warn">Изменено сущностей: {changes.length}</span>}
                        {error && <span className="is-err">{error}</span>}
                    </span>
                    <span className="spacer" />
                    <button className="btn" disabled={busy || !dirty} onClick={discard}>
                        Сбросить
                    </button>
                    <button className="btn btn--acc" disabled={locked || !dirty || !!error} onClick={() => void save()}>
                        {busy ? 'Сохранение…' : 'Сохранить'}
                    </button>
                </footer>
            )}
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
                    title="Сохранить изменения паспорта?"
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
                                disabled={locked || !!error}
                                onClick={async () => {
                                    if (await save()) {
                                        setPending(null);
                                        pending();
                                    }
                                }}
                            >
                                Сохранить и продолжить
                            </button>
                        </>
                    }
                >
                    <div className="modal-b">Изменения относятся к паспорту профиля «{workspace?.profile.name}».</div>
                </Modal>
            )}
            {dialog === 'import' && (
                <ImportDialog
                    profiles={profiles}
                    onClose={() => setDialog(null)}
                    onImported={(title, description) => {
                        setDialog(null);
                        setReload((value) => value + 1);
                        toast(title, description, 'ok');
                    }}
                />
            )}
            {dialog === 'export' && profile && <ExportDialog profile={profile} onClose={() => setDialog(null)} />}
            {dialog === 'load' && targetProfile && (
                <LoadDialog
                    current={activeProfile}
                    target={targetProfile}
                    disabled={locked || dirty}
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
                    lock={lockReason}
                    onClose={() => setDialog(null)}
                    onSelect={selectVersion}
                    onRemove={removeVersion}
                />
            )}
            {dialog === 'update' && profile && (
                <UpdatePassportDialog
                    profile={profile}
                    onClose={() => setDialog(null)}
                    onApplied={(snapshot, count, applicationError) => {
                        setDialog(null);
                        applySnapshot(snapshot);
                        toast(
                            applicationError ? 'Паспорт обновлён; применение не завершено' : 'Паспорт обновлён',
                            applicationError || `Записано отличий: ${count}. Профиль не менялся`,
                            applicationError ? 'err' : 'ok',
                        );
                    }}
                />
            )}
            {dialog === 'reset' && workspace && (
                <ResetPassportDialog workspace={workspace} onClose={() => setDialog(null)} onConfirm={resetAll} />
            )}
            {dialog === 'fold' && workspace && profile && (
                <FoldPassportDialog workspace={workspace} profile={profile} onClose={() => setDialog(null)} onConfirm={foldPassport} />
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
