import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { FitText } from '../../app/FitText';
import { Icon } from '../../app/Icons';
import { Modal, isModalOpen, Seg } from '../../app/Modal';
import { Select } from '../../app/Select';
import { useToast } from '../../app/Toast';
import { reducedMotion, useFlash } from '../../app/motion';
import { isAdmin, useRole } from '../../app/role';
import { useUnsavedGuard } from '../../app/use-unsaved-guard';
import { api } from '../../services/api';
import { getDevices, loadDevices, signalingWsUrl } from '../../services/devices';
import type { PlayerStats } from '../../components/webrtc/useWebRTCPlayer';
import type { StreamPurpose } from '../../types';
import { AddCameraWizard } from './AddCameraWizard';
import { AddStreamModal } from './AddStreamModal';
import { CameraInfo, CameraSummary, ModuleHead, PreviewStats, StreamCards } from './CameraDrawer';
import { ConnectionFields, useDeviceModules } from './CameraFields';
import { LocalCameraEdit } from './LocalCameraFields';
import { LivePreview } from './LivePreview';
import { ScanModal } from './ScanModal';
import { PurposeChips, StreamRows } from './StreamsTable';
import { saveCamera } from './save';
import {
    RESERVED_PREFIXES,
    VENDOR_TO_PRODUCTION,
    cameraStatus,
    deviceOf,
    findNextFreeCameraId,
    cameraAddress,
    formFromCamera,
    formToPayload,
    formatError,
    ipToNumber,
    makeStream,
    staleProbes,
    nextStreamKey,
    streamNumber,
    streamsOf,
    validateCameraName,
    validateIp,
    validatePort,
    validateV4l2,
    validateStreams,
    viewableStream,
    type Camera,
    type CameraFormData,
    type StreamForm,
} from './model';
import './cameras.css';

const POLL_MS = 10_000;

type PurposeFilter = 'all' | StreamPurpose;

const FILTERS: Array<[PurposeFilter, string]> = [
    ['all', 'Все'],
    ['record', 'С записью'],
    ['neural', 'Тех. зрение'],
    ['birdview', '360'],
    ['rtp', 'RTP'],
];

/** Все назначения камеры без повторов — для колонки списка. */
const cameraPurposes = (camera: Camera): StreamPurpose[] => {
    const all = new Set<StreamPurpose>();
    for (const stream of streamsOf(camera)) {
        for (const purpose of stream.purposes) all.add(purpose);
    }
    return [...all];
};

const devicesLabel = (n: number): string => `${n} ${n < 5 ? 'устройства' : 'устройств'}`;

export function CamerasScreen() {
    const [cameras, setCameras] = useState<Camera[]>([]);
    // id камеры → устройства, на которых заведена камера с этим id
    const [conflicts, setConflicts] = useState<Record<string, string[]>>({});
    const [onlyConflicts, setOnlyConflicts] = useState(false);
    const [copies, setCopies] = useState<Camera[]>([]);
    const [copyBusy, setCopyBusy] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const [purposeFilter, setPurposeFilter] = useState<PurposeFilter>('all');
    // Переход из раздела «Устройства»: ?device=<id> сужает список до его камер
    const [params, setParams] = useSearchParams();
    const deviceFilter = params.get('device');

    // Наблюдатель видит список и потоки, шторка правки и добавление ему закрыты
    const canEdit = isAdmin(useRole());

    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [closing, setClosing] = useState(false);
    const [streamKey, setStreamKey] = useState<string>('');
    const [form, setForm] = useState<CameraFormData | null>(null);
    const [saving, setSaving] = useState(false);
    // Панель открывается на состоянии, поля правки включаются кнопкой
    const [editing, setEditing] = useState(false);
    const [stats, setStats] = useState<PlayerStats | null>(null);

    const [wizardOpen, setWizardOpen] = useState(false);
    const [wizardInitial, setWizardInitial] = useState<Partial<CameraFormData> | undefined>(undefined);
    const [scanOpen, setScanOpen] = useState(false);
    // Превью развёрнуто: карточка камеры шире, кадр крупнее; выбор держится при переходе к другой камере
    const [previewWide, setPreviewWide] = useState(false);
    const [addStreamOpen, setAddStreamOpen] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState<Camera | null>(null);

    const toast = useToast();
    const showToast = useCallback((tone: 'ok' | 'err', text: string) => toast(text, '', tone), [toast]);

    // Список камер: /api/cameras несёт владельца и флаг offline
    const load = useCallback(async (silent = false) => {
        try {
            await loadDevices().catch(() => {});
            const { cameras: all, conflicts: taken } = await api.getSources();
            setCameras(all.filter(c => !RESERVED_PREFIXES.some(p => c.id.startsWith(p))));
            setConflicts(taken);

            // Брошенные пробные камеры убираем фоном
            const stale = staleProbes(all);
            if (stale.length > 0) {
                console.warn(`[Камеры] убираем брошенные пробные камеры: ${stale.length}`);
                void Promise.allSettled(stale.map(c => api.deleteCamera(c.id, deviceOf(c))));
            }
        } catch (err) {
            if (!silent) showToast('err', formatError(err));
        } finally {
            setLoaded(true);
        }
    }, [showToast]);

    useEffect(() => {
        void load();
        const timer = window.setInterval(() => void load(true), POLL_MS);
        return () => window.clearInterval(timer);
    }, [load]);

    const sorted = useMemo(
        () => [...cameras].sort((a, b) => ipToNumber(a.ip_adress) - ipToNumber(b.ip_adress)),
        [cameras],
    );

    const byDevice = deviceFilter ? sorted.filter(c => deviceOf(c) === deviceFilter) : sorted;

    const conflictCount = byDevice.filter(c => conflicts[c.id]).length;
    const showOnlyConflicts = onlyConflicts && conflictCount > 0;
    const byConflict = showOnlyConflicts ? byDevice.filter(c => conflicts[c.id]) : byDevice;

    const visible = purposeFilter === 'all'
        ? byConflict
        : byConflict.filter(c => cameraPurposes(c).includes(purposeFilter));

    const filterDeviceName = deviceFilter
        ? getDevices().find(d => d.id === deviceFilter)?.name ?? deviceFilter
        : null;

    const liveCount = byDevice.filter(c => cameraStatus(c).tone === 'ok').length;
    const troubled = byDevice.length - liveCount;

    const selected = cameras.find(c => c.id === selectedId) ?? null;
    const selectedStreams = selected ? streamsOf(selected) : [];
    const selectedOffline = !!selected?.offline;

    // Копии выбранной камеры с тем же id на других устройствах читаются с их устройств
    const copyKey = selected
        ? (conflicts[selected.id] ?? []).filter(d => d !== deviceOf(selected)).join(',')
        : '';
    useEffect(() => {
        if (!selectedId || !copyKey) {
            setCopies([]);
            return;
        }
        let alive = true;
        void Promise.all(copyKey.split(',').map(async (deviceId): Promise<Camera | null> => {
            const copy = await api.getCamera(selectedId, deviceId).catch(() => null);
            const name = getDevices().find(d => d.id === deviceId)?.name ?? deviceId;
            return copy ? { ...copy, device_id: deviceId, device_name: name } : null;
        })).then(list => {
            if (alive) setCopies(list.filter((c): c is Camera => c !== null));
        });
        return () => { alive = false; };
    }, [selectedId, copyKey]);

    // Закрытие отдаёт переходу доиграть: размонтирование — в finishClose
    const requestClose = () => {
        if (!selectedId) return;
        guard(() => {
            if (reducedMotion()) finishClose();
            else setClosing(true);
        });
    };
    const finishClose = () => {
        setSelectedId(null);
        setForm(null);
        setEditing(false);
        setClosing(false);
    };

    // Esc закрывает шторку, уступая модалкам
    useEffect(() => {
        if (!selectedId) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !isModalOpen()) requestClose();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [selectedId]);

    // Камера пропала из ответа API — шторку держать не на чем
    useEffect(() => {
        if (!loaded || !selectedId) return;
        if (!cameras.some(c => c.id === selectedId)) finishClose();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cameras, loaded, selectedId]);

    // Форма заполняется при выборе камеры и не перетирается фоновым опросом
    // Закрывается шторка кликом мимо неё; по своей строке — только отменяет начатое закрытие
    const openCamera = (camera: Camera) => {
        if (camera.id === selectedId) {
            setClosing(false);
            return;
        }
        guard(() => {
            setClosing(false);
            setEditing(false);
            setSelectedId(camera.id);
            setForm(formFromCamera(camera));
            // Открываем на смотрибельном потоке: рядом живое превью
            setStreamKey(viewableStream(camera)?.key ?? streamsOf(camera)[0]?.key ?? '');
        });
    };

    const existingNames = useMemo(() => cameras.map(c => c.id), [cameras]);
    const nameCheck = useMemo(
        () => validateCameraName(form?.id ?? '', existingNames, true),
        [form?.id, existingNames],
    );
    // У камеры на плате адреса нет: вместо него проверяется режим
    const local = form?.source === 'v4l2';
    const ipCheck = useMemo(() => (local ? { valid: true } : validateIp(form?.ip_adress ?? '')), [local, form?.ip_adress]);
    const portCheck = useMemo(() => (local ? { valid: true } : validatePort(form?.port ?? '')), [local, form?.port]);
    const v4l2Check = useMemo(() => (local && form ? validateV4l2(form.v4l2) : { valid: true }), [local, form]);

    const modules = useDeviceModules(form?.device_id ?? '');
    const streamsCheck = useMemo(
        () => validateStreams(form?.streams ?? [], modules),
        [form?.streams, modules],
    );

    const formValid = nameCheck.valid && ipCheck.valid && portCheck.valid && v4l2Check.valid && streamsCheck.valid;

    const dirty = useMemo(() => {
        if (!form || !selected) return false;
        return JSON.stringify(form) !== JSON.stringify(formFromCamera(selected));
    }, [form, selected]);

    // Шторку держат она сама, строка открытой камеры и её потоки; клик мимо закрывает.
    // Модалки, уведомления и несохранённая правка закрытие не запускают
    const drawerRef = useRef<HTMLDivElement>(null);
    const openRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!selectedId) return;
        const onDown = (e: PointerEvent) => {
            if (e.button !== 0 || isModalOpen() || (editing && dirty)) return;
            const target = e.target as Element;
            if (drawerRef.current?.contains(target) || openRef.current?.contains(target)) return;
            // Строка другой камеры сама переключает шторку
            if (target.closest('.cam-row, .toast')) return;
            // Полоса прокрутки списка
            if (target.classList.contains('cams-scroll') && e.offsetX > target.clientWidth) return;
            requestClose();
        };
        document.addEventListener('pointerdown', onDown);
        return () => document.removeEventListener('pointerdown', onDown);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedId, editing, dirty]);

    const anyDeviceOnline = getDevices().some(d => d.status === 'online');

    // Подписи потоков в селекте: разрешение показываем, когда поток живой
    const streamLabels = useMemo(() => {
        const labels: Record<string, string> = {};
        for (const stream of selectedStreams) {
            labels[stream.key] = stream.width > 0
                ? `Поток ${stream.number} · ${stream.width}×${stream.height}`
                : `Поток ${stream.number} · субпоток ${stream.substream}`;
        }
        for (const stream of form?.streams ?? []) {
            if (!labels[stream.key]) {
                labels[stream.key] = `Поток ${streamNumber(stream.key)} · субпоток ${stream.substream}`;
            }
        }
        return labels;
    }, [selectedStreams, form?.streams]);

    const patchForm = (patch: Partial<CameraFormData>) =>
        setForm(prev => (prev ? { ...prev, ...patch } : prev));

    const patchStream = (key: string, patch: Partial<StreamForm>) =>
        setForm(prev => prev
            ? { ...prev, streams: prev.streams.map(s => (s.key === key ? { ...s, ...patch } : s)) }
            : prev);

    // Номер субпотока приходит из опроса камеры, а не назначается по порядку
    const pickStreams = (found: { substream: number }[]) => {
        setAddStreamOpen(false);
        setForm(prev => {
            if (!prev || found.length === 0) return prev;
            const streams = [...prev.streams];
            for (const f of found) {
                const key = nextStreamKey(streams);
                // Новый поток заводится смотрибельным
                streams.push(makeStream(key, f.substream, ['view']));
                setStreamKey(key);
            }
            return { ...prev, streams };
        });
    };

    // Уже заведённые потоки в модалке: разрешение из сохранённой камеры, у новых — только номер
    const existingStreams = () => (form?.streams ?? []).map(s => {
        const saved = selected ? Object.values(selected.streams ?? {}).find(st => st.substream === s.substream) : undefined;
        return { substream: s.substream, width: saved?.width ?? 0, height: saved?.height ?? 0, codec: saved?.codec ?? '', fps: saved?.fps ?? 0 };
    });

    const removeStream = (key: string) => setForm(prev => {
        if (!prev || prev.streams.length <= 1) return prev;
        const streams = prev.streams.filter(s => s.key !== key);
        setStreamKey(streams[0].key);
        return { ...prev, streams };
    });

    const apply = async (): Promise<boolean> => {
        if (!form || !selected || !formValid) return false;
        setSaving(true);
        try {
            const result = await saveCamera(form, selected.id, selected);
            showToast(result.warning ? 'err' : 'ok', result.warning ?? result.message);
            await load(true);
            // Перечитываем форму из свежего списка: сервер мог поправить значения
            const fresh = (await api.getSources()).cameras.find(c => c.id === selected.id);
            if (fresh) setForm(formFromCamera(fresh));
            setEditing(false);
            return true;
        } catch (err) {
            showToast('err', formatError(err));
            return false;
        } finally {
            setSaving(false);
        }
    };

    // Уход с экрана, другая камера или закрытие шторки с правками сначала спрашивают
    const { guard, dialog: unsavedDialog } = useUnsavedGuard(editing && dirty, {
        save: apply,
        canSave: formValid,
        text: `В камере «${selected?.display_name || selected?.id || ''}» есть несохранённые правки.`,
    });

    // Копия пересоздаётся под свободным id на своём устройстве, прежняя удаляется
    const changeCopyId = async (copy: Camera) => {
        const device = deviceOf(copy);
        const newId = findNextFreeCameraId(cameras);
        setCopyBusy(true);
        try {
            await api.createCamera(formToPayload(formFromCamera(copy), newId), device, `${device}:${copy.id}`);
            try {
                await api.deleteCamera(copy.id, device);
                showToast('ok', `${copy.id} на «${copy.device_name}» теперь ${newId}`);
            } catch {
                showToast('err', `${newId} создана, ${copy.id} на «${copy.device_name}» не удалена`);
            }
            await load(true);
        } catch (err) {
            showToast('err', formatError(err));
        } finally {
            setCopyBusy(false);
        }
    };

    const doDelete = async () => {
        const camera = confirmDelete;
        if (!camera) return;
        setConfirmDelete(null);
        const isCopy = !!selected && camera.id === selected.id && deviceOf(camera) !== deviceOf(selected);
        try {
            await api.deleteCamera(camera.id, deviceOf(camera));
            showToast('ok', isCopy
                ? `Камера ${camera.id} удалена на «${camera.device_name}»`
                : `Камера ${camera.id} удалена`);
            if (selectedId === camera.id && !isCopy) {
                setSelectedId(null);
                setForm(null);
                setEditing(false);
            }
            await load(true);
        } catch (err) {
            showToast('err', formatError(err));
        }
    };

    const openWizard = (initial?: Partial<CameraFormData>) => {
        setWizardInitial(initial);
        setScanOpen(false);
        setWizardOpen(true);
    };

    const startEdit = () => {
        if (!selected) return;
        setForm(formFromCamera(selected));
        setEditing(true);
    };

    const cancelEdit = () => {
        if (selected) setForm(formFromCamera(selected));
        setEditing(false);
    };

    const previewStream = selectedStreams.find(s => s.key === streamKey);
    const previewKey = previewStream?.purposes.includes('view')
        ? previewStream.key
        : viewableStream(selected ?? ({} as Camera))?.key;
    const viewStreams = selectedStreams.filter(s => s.purposes.includes('view'));

    const flashTotal = useFlash<HTMLSpanElement>(byDevice.length);
    const flashLive = useFlash<HTMLSpanElement>(liveCount, liveCount !== byDevice.length ? 'warn' : '');
    const flashTroubled = useFlash<HTMLSpanElement>(troubled, troubled > 0 ? 'bad' : '');

    return (
        <section className="screen">
            <div className="filters">
                <span className="fld" ref={flashTotal}><span className="k">Всего</span><span className="v st-acc">{byDevice.length}</span></span>
                <span className="fld" ref={flashLive}>
                    <span className="k">В работе</span>
                    <span className={`v ${liveCount !== byDevice.length ? 'st-warn' : 'st-ok'}`}>{liveCount}</span>
                </span>
                <span className="fld" ref={flashTroubled}>
                    <span className="k">С проблемами</span>
                    <span className={`v ${troubled > 0 ? 'st-err' : 'st-ok'}`}>{troubled}</span>
                </span>
                {conflictCount > 0 && (
                    <button
                        className={`fld fld--btn is-err${showOnlyConflicts ? ' is-on' : ''}`}
                        aria-pressed={showOnlyConflicts}
                        onClick={() => setOnlyConflicts(v => !v)}
                    >
                        <span className="k">Совпадает id</span>
                        <span className="v st-err">{conflictCount}</span>
                    </button>
                )}

                {filterDeviceName && (
                    <span className="fld">
                        <span className="k">Устройство</span>
                        <span className="v">{filterDeviceName}</span>
                        <button
                            className="icon-btn"
                            aria-label="Снять фильтр по устройству"
                            onClick={() => setParams({}, { replace: true })}
                        >
                            <Icon name="x" size={12} />
                        </button>
                    </span>
                )}

                <Seg>
                    {FILTERS.map(([value, label]) => (
                        <button
                            key={value}
                            className={purposeFilter === value ? 'is-on' : ''}
                            onClick={() => setPurposeFilter(value)}
                        >
                            {label}
                        </button>
                    ))}
                </Seg>

                <span className="spacer" />
                {canEdit && (
                    <>
                        <button className="btn" onClick={() => setScanOpen(true)}>
                            <Icon name="search" size={16} />Сканировать сеть
                        </button>
                        <button
                            className="btn btn--acc"
                            disabled={!anyDeviceOnline}
                            data-tip={anyDeviceOnline ? undefined : 'Добавление камеры возможно только при живом устройстве'}
                            onClick={() => openWizard()}
                        >
                            <Icon name="plus" size={16} />Добавить камеру
                        </button>
                    </>
                )}
            </div>

            <div className="cams-body">
                <div className="cams-scroll">
                    {!loaded ? (
                        <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
                            <div className="skel" style={{ width: '72%' }} />
                            <div className="skel" style={{ width: '58%' }} />
                            <div className="skel" style={{ width: '65%' }} />
                        </div>
                    ) : cameras.length === 0 ? (
                        <div className="empty" style={{ height: '100%' }}>
                            <Icon name="cam" size={34} />
                            <b>Камеры не добавлены</b>
                            <p>{canEdit ? 'Найдите камеру сканом сети или добавьте её вручную по адресу RTSP.' : 'Добавить камеру может администратор.'}</p>
                            {canEdit && (
                                <div style={{ display: 'flex', gap: 9 }}>
                                    <button className="btn btn--sm" onClick={() => setScanOpen(true)}>Сканировать сеть</button>
                                    <button className="btn btn--sm btn--acc" disabled={!anyDeviceOnline} onClick={() => openWizard()}>
                                        Добавить камеру
                                    </button>
                                </div>
                            )}
                        </div>
                    ) : (
                        <div className="cam-grid">
                            <div className="cam-head">
                                <span className="c-nm">Название</span>
                                <span className="c-purp">Назначения</span>
                                <span className="c-ip">Адрес</span>
                                <span className="c-dev">Устройство</span>
                                <span className="c-cnt">Потоков</span>
                                <span className="c-st">Состояние</span>
                            </div>
                            {visible.map(camera => {
                                const status = cameraStatus(camera);
                                const open = camera.id === selectedId;
                                const streams = streamsOf(camera);
                                return (
                                    <div key={camera.id} ref={open ? openRef : undefined}>
                                        <div
                                            className={`cam-row${open ? ' is-open' : ''}`}
                                            onClick={() => openCamera(camera)}
                                        >
                                            <span className="nm c-nm">
                                                <span className="cam-name">
                                                    <Icon name="chev" size={12} className="chev" />
                                                    <i>{camera.display_name || camera.id}</i>
                                                    {conflicts[camera.id] && (
                                                        <span className="tag is-err">{devicesLabel(conflicts[camera.id].length)}</span>
                                                    )}
                                                </span>
                                            </span>
                                            <span className="cell-purp c-purp"><PurposeChips purposes={cameraPurposes(camera)} /></span>
                                            <span className="mono c-ip">{cameraAddress(camera)}</span>
                                            <span className={`c-dev${camera.offline ? ' st-err' : ''}`}>
                                                {camera.device_name ?? '—'}
                                            </span>
                                            <span className="mono c-cnt">{streams.length}</span>
                                            <span className="c-st">
                                                <span className={`st st-${status.tone}`} data-tip={status.tip}>
                                                    <span className={`dot ${status.tone === 'info' ? 'acc' : status.tone === 'dim' ? '' : status.tone}`} />
                                                    <span className="seps">
                                                        <span>{status.label}</span>
                                                        {status.detail && <span>{status.detail}</span>}
                                                    </span>
                                                </span>
                                            </span>
                                        </div>
                                        {open && (
                                            <div className={`streams-wrap${closing ? ' is-closing' : ''}`}>
                                                <StreamRows
                                                    camera={camera}
                                                    streams={selectedStreams}
                                                    selected={streamKey}
                                                    onSelect={setStreamKey}
                                                />
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>

                {selected && form && (
                    <div
                        ref={drawerRef}
                        className={`drawer cd-drawer${previewWide ? ' is-wide' : ''}${closing ? ' is-closing' : ''}`}
                        onTransitionEnd={e => {
                            if (closing && e.target === e.currentTarget && e.propertyName === 'flex-basis') finishClose();
                        }}
                    >
                        <div className="drawer-h">
                            {/* Одна строка на название и одна на id с устройством: не влезло — многоточие, полностью при наведении */}
                            <div className="drawer-who">
                                <h2><FitText text={selected.display_name || selected.id} /></h2>
                                <span className="cd-sub"><FitText text={`${selected.id} · ${selected.device_name ?? '—'}`} /></span>
                            </div>
                            {canEdit && !editing && (
                                <button
                                    className="btn btn--sm"
                                    disabled={selectedOffline}
                                    data-tip={selectedOffline ? 'Устройство не отвечает' : undefined}
                                    onClick={startEdit}
                                >
                                    <Icon name="pen" size={14} />Изменить
                                </button>
                            )}
                        </div>

                        <CameraSummary camera={selected} />

                        <div className="drawer-b">
                            {canEdit && copies.length > 0 && (
                                <div className="cd-pad">
                                    <div className="dup">
                                        <div className="dup-h">
                                            <Icon name="warn" size={14} />
                                            <span className="eyebrow">Тот же id</span>
                                        </div>
                                        {copies.map(copy => (
                                            <div key={deviceOf(copy)} className="dup-item">
                                                <div className="dup-card">
                                                    <div className="who">
                                                        <b>{copy.display_name || copy.id}</b>
                                                        <span className="cd-sub">
                                                            <span className="seps">
                                                                <span>{copy.device_name}</span>
                                                                <span>{cameraAddress(copy)}</span>
                                                            </span>
                                                        </span>
                                                    </div>
                                                    <PurposeChips purposes={cameraPurposes(copy)} />
                                                </div>
                                                <div className="dup-acts">
                                                    <button
                                                        className="btn btn--sm btn--acc-dim"
                                                        disabled={copyBusy}
                                                        onClick={() => void changeCopyId(copy)}
                                                    >
                                                        <Icon name="swap" size={14} />
                                                        <span className="seps">
                                                            <span>Сменить id</span>
                                                            <span>{findNextFreeCameraId(cameras)}</span>
                                                        </span>
                                                    </button>
                                                    <button
                                                        className="btn btn--sm btn--err"
                                                        disabled={copyBusy}
                                                        onClick={() => setConfirmDelete(copy)}
                                                    >
                                                        Удалить копию
                                                    </button>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                            <div className="cd-prev">
                                {selectedOffline ? (
                                    <div className="cam-preview">
                                        <div className="state">
                                            Устройство «{selected.device_name}» не отвечает — показаны данные из кэша.
                                        </div>
                                    </div>
                                ) : previewKey ? (
                                    // Разворот меняет только ширину карточки: плеер тот же, поток не переподключается
                                    <div className="cd-prev-tile" onDoubleClick={() => setPreviewWide(v => !v)}>
                                        <LivePreview
                                            key={`${selected.id}:${previewKey}`}
                                            cameraId={selected.id}
                                            stream={previewKey}
                                            signalingUrl={signalingWsUrl(deviceOf(selected), `/client/${selected.id}`)}
                                            caption={streamLabels[previewKey] ?? previewKey}
                                            onStats={setStats}
                                        />
                                        <button
                                            type="button"
                                            className="cd-prev-wide"
                                            aria-pressed={previewWide}
                                            aria-label={previewWide ? 'Свернуть превью' : 'Развернуть превью'}
                                            data-tip={previewWide ? 'Свернуть' : 'Развернуть'}
                                            onClick={() => setPreviewWide(v => !v)}
                                        >
                                            <Icon name={previewWide ? 'unfull' : 'full'} size={15} />
                                        </button>
                                    </div>
                                ) : (
                                    <div className="cam-preview">
                                        <div className="state">
                                            Ни одному потоку не назначен просмотр — смотреть нечего.
                                        </div>
                                    </div>
                                )}
                                {!selectedOffline && previewKey && viewStreams.length > 1 && (
                                    <Select
                                        value={previewKey}
                                        onChange={setStreamKey}
                                        options={viewStreams.map(stream => ({ value: stream.key, label: streamLabels[stream.key] }))}
                                    />
                                )}
                                {!selectedOffline && previewKey && <PreviewStats stats={stats} />}
                            </div>

                            <section className="cd-sec cd-sec--cam">
                                <ModuleHead icon="cam" title="Камера" camera />
                                <div className="cd-sec-b cd-swap" key={editing ? 'edit' : 'view'}>
                                    {editing ? (
                                        <ConnectionFields
                                            form={form}
                                            onChange={patchForm}
                                            editMode
                                            withName
                                            autoName={selected.id}
                                            nameCheck={nameCheck}
                                            ipCheck={ipCheck}
                                            portCheck={portCheck}
                                        >
                                            <LocalCameraEdit
                                                value={form.v4l2}
                                                deviceId={form.device_id || deviceOf(selected)}
                                                ownerId={selected.id}
                                                onChange={v4l2 => patchForm({ v4l2 })}
                                            />
                                            {!v4l2Check.valid && <p className="hint is-err" style={{ margin: 0 }}>{v4l2Check.error}</p>}
                                        </ConnectionFields>
                                    ) : (
                                        <CameraInfo camera={selected} />
                                    )}
                                </div>
                            </section>

                            <section className="cd-sec cd-sec--str">
                                <ModuleHead icon="layers" title="Потоки" count={editing ? form.streams.length : selectedStreams.length}>
                                    {editing && !local && (
                                        <button type="button" className="btn btn--sm" onClick={() => setAddStreamOpen(true)}>
                                            <Icon name="plus" size={14} />Добавить
                                        </button>
                                    )}
                                </ModuleHead>
                                <div className="cd-sec-b cd-swap" key={editing ? 'edit' : 'view'}>
                                    <StreamCards
                                        camera={selected}
                                        local={local}
                                        infos={selectedStreams}
                                        form={editing ? form.streams : null}
                                        modules={modules}
                                        onSelect={setStreamKey}
                                        onPatch={patchStream}
                                        onRemove={removeStream}
                                    />
                                    {editing && !streamsCheck.valid && (
                                        <p className="hint is-err" style={{ margin: 0 }}>{streamsCheck.error}</p>
                                    )}
                                </div>
                            </section>
                        </div>

                        {editing && (
                            <div className="drawer-f">
                                <button
                                    className="btn btn--sm btn--err"
                                    disabled={selectedOffline}
                                    onClick={() => setConfirmDelete(selected)}
                                >
                                    Удалить
                                </button>
                                <span className="spacer" />
                                <button className="btn btn--sm btn--ghost" onClick={cancelEdit}>Отмена</button>
                                <button
                                    className="btn btn--sm btn--acc"
                                    disabled={saving || !dirty || !formValid || selectedOffline}
                                    data-tip={formValid ? undefined : streamsCheck.error}
                                    onClick={() => void apply()}
                                >
                                    {saving ? 'Сохраняем…' : 'Применить'}
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </div>

            {wizardOpen && (
                <AddCameraWizard
                    cameras={cameras}
                    initial={wizardInitial}
                    onClose={() => setWizardOpen(false)}
                    onSaved={message => {
                        setWizardOpen(false);
                        showToast('ok', message);
                        void load(true);
                    }}
                />
            )}

            {addStreamOpen && form && (
                <AddStreamModal
                    deviceId={form.device_id || deviceOf(selected)}
                    connection={{
                        ip_adress: form.ip_adress,
                        port: form.port,
                        user: form.user,
                        password: form.password,
                        production: form.production,
                    }}
                    existing={existingStreams()}
                    onPick={pickStreams}
                    onClose={() => setAddStreamOpen(false)}
                />
            )}

            {scanOpen && (
                <ScanModal
                    cameras={cameras}
                    onClose={() => setScanOpen(false)}
                    onPick={found => openWizard({
                        ip_adress: found.ip,
                        ...(found.vendor && VENDOR_TO_PRODUCTION[found.vendor]
                            ? { production: VENDOR_TO_PRODUCTION[found.vendor] }
                            : {}),
                    })}
                />
            )}

            {confirmDelete && (
                <Modal
                    title={`Удалить камеру «${confirmDelete.display_name || confirmDelete.id}»?`}
                    onClose={() => setConfirmDelete(null)}
                    footer={
                        <>
                            <button className="btn btn--ghost" onClick={() => setConfirmDelete(null)}>Отмена</button>
                            <span className="spacer" />
                            <button className="btn btn--err" onClick={() => void doDelete()}>Удалить</button>
                        </>
                    }
                >
                    <div className="modal-b">
                        <p className="hint" style={{ margin: 0 }}>
                            Камера будет удалена на устройстве-владельце. Записи в архиве останутся,
                            но новые сегменты писаться не будут.
                        </p>
                    </div>
                </Modal>
            )}
            {unsavedDialog}
        </section>
    );
}
