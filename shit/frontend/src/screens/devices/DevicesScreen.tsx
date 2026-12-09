import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '../../app/Icons';
import { Modal } from '../../app/Modal';
import { useToast } from '../../app/Toast';
import { Select } from '../../app/Select';
import { elementAnchor, usePopover, type Anchor } from '../../app/popover';
import { useSystem } from '../../app/SystemContext';
import { AddDeviceModal } from './AddDeviceModal';
import { resultText, useMissing } from './UseChoice';
import { api } from '../../services/api';
import {
    devicesApi,
    getRouting,
    type Device,
    type RoutingTable,
} from '../../services/devices';
import {
    CAMERA_ROWS,
    MODULE_LABEL,
    MODULE_ROWS,
    deviceMetrics,
    isOnline,
    lastSeenTime,
    netParts,
    ownerLabel,
    routingCandidates,
    sameRouting,
    sinceLabel,
    sortDevices,
    uptimeLabel,
    type RoutingRow,
    type RoutingSlot,
} from './model';
import './devices.css';
import { useFlash, useTweenText } from '../../app/motion';
import { sameJson } from '../../utils/same-json';

const CAMERAS_POLL_MS = 15_000;
// После неудачи список камер запрашивается снова быстрее
const CAMERAS_RETRY_MS = 3_000;
// Неудач подряд до метки на счётчике: единичный сбой связи её не зажигает
const CAMERAS_MISSES = 2;
const SIDE_WIDTH = 340;

interface CameraCount {
    total: number;
    offline: boolean;
}

// Значение телеметрии: новые числа перетекают из прежних
function Tween({ text }: { text: string }) {
    return <span ref={useTweenText<HTMLSpanElement>(text)} />;
}

export function DevicesScreen() {
    const { devices, refreshDevices, profileDevices, activeProfile, lost } = useSystem();
    const missing = useMissing();
    const navigate = useNavigate();
    // «Заменить…» отсутствующее устройство: окно добавления сразу ставит плату вместо него
    const [replacing, setReplacing] = useState<{ id: string; name: string } | null>(null);
    const [confirmMissing, setConfirmMissing] = useState<{ id: string; name: string } | null>(null);
    // Экран показывает устройства загруженного профиля; без профиля — все устройства машины
    const shown = profileDevices ? devices.filter(device => device.id in profileDevices) : devices;

    const [routing, setRouting] = useState<RoutingTable>(getRouting());
    const [dirty, setDirty] = useState(false);
    const [saving, setSaving] = useState(false);
    const [counts, setCounts] = useState<Record<string, CameraCount>>({});
    const [countsStale, setCountsStale] = useState(false);
    const [addOpen, setAddOpen] = useState(false);
    const [menu, setMenu] = useState<{ device: Device; anchor: Anchor } | null>(null);
    const [renaming, setRenaming] = useState<Device | null>(null);
    const [renameValue, setRenameValue] = useState('');
    const [confirmDelete, setConfirmDelete] = useState<Device | null>(null);
    const [confirmClaim, setConfirmClaim] = useState<Device | null>(null);
    const [polling, setPolling] = useState<string | null>(null);
    const [sideOpen, setSideOpen] = useState(true);
    const toast = useToast();
    const menuRef = usePopover<HTMLDivElement>(menu?.anchor ?? null, { side: 'bottom', align: 'start' });

    const showToast = (text: string, tone: 'ok' | 'err' = 'ok') => toast(text, '', tone);

    // Маршруты приезжают тем же запросом, что список; правку пользователя не затираем
    useEffect(() => {
        if (!dirty) setRouting(getRouting());
    }, [devices, dirty]);

    useEffect(() => {
        let alive = true;
        let timer = 0;
        let misses = 0;

        const load = async () => {
            try {
                const cameras = await api.getCameras();
                if (!alive) return;
                const result: Record<string, CameraCount> = {};
                for (const camera of cameras) {
                    const id = camera.device_id ?? '';
                    if (!id) continue;
                    const entry = result[id] ?? { total: 0, offline: false };
                    entry.total += 1;
                    entry.offline = entry.offline || !!camera.offline;
                    result[id] = entry;
                }
                setCounts(previous => sameJson(previous, result) ? previous : result);
                misses = 0;
                setCountsStale(false);
            } catch {
                misses += 1;
                if (alive && misses >= CAMERAS_MISSES) setCountsStale(true);
            }
            if (alive) timer = window.setTimeout(load, misses ? CAMERAS_RETRY_MS : CAMERAS_POLL_MS);
        };

        void load();
        return () => { alive = false; window.clearTimeout(timer); };
    }, []);

    useEffect(() => {
        if (!menu) return;

        const onDown = (event: MouseEvent) => {
            if (menuRef.current?.contains(event.target as Node)) return;
            setMenu(null);
        };
        const close = () => setMenu(null);

        document.addEventListener('mousedown', onDown);
        window.addEventListener('resize', close);
        return () => {
            document.removeEventListener('mousedown', onDown);
            window.removeEventListener('resize', close);
        };
    }, [menu, menuRef]);

    const sorted = useMemo(() => sortDevices(shown), [shown]);
    const online = sorted.filter(isOnline).length;
    const cameraTotal = shown.reduce((sum, device) => sum + (counts[device.id]?.total ?? 0), 0);

    const setSlot = (slot: RoutingSlot, deviceId: string) => {
        setRouting(prev => ({ ...prev, [slot]: deviceId || null }));
        setDirty(true);
    };

    const saveRouting = async () => {
        setSaving(true);
        try {
            await devicesApi.saveRouting(routing);
            setDirty(false);
            setRouting(getRouting());
            showToast('Маршрутизация сохранена');
        } catch (e) {
            showToast(e instanceof Error ? e.message : 'Не удалось сохранить', 'err');
        } finally {
            setSaving(false);
        }
    };

    const resetRouting = () => {
        setRouting(getRouting());
        setDirty(false);
    };

    const pollDevice = async (device: Device) => {
        setPolling(device.id);
        try {
            const fresh = await devicesApi.poll(device.id);
            showToast(
                fresh.status === 'online'
                    ? `«${device.name}» ответило`
                    : `«${device.name}» не отвечает`,
                fresh.status === 'online' ? 'ok' : 'err',
            );
            await refreshDevices();
        } catch (e) {
            showToast(e instanceof Error ? e.message : 'Опрос не удался', 'err');
        } finally {
            setPolling(null);
        }
    };

    const applyRename = async () => {
        if (!renaming) return;
        const name = renameValue.trim();
        try {
            await devicesApi.rename(renaming.id, name);
            await refreshDevices();
            showToast(`Устройство переименовано в «${name}»`);
        } catch (e) {
            showToast(e instanceof Error ? e.message : 'Не удалось переименовать', 'err');
        } finally {
            setRenaming(null);
        }
    };

    // Устройство уходит из загруженного профиля; не остановившаяся плата удалению не мешает, оператор видит предупреждение
    const removeDevice = async (id: string, name: string) => {
        try {
            const warning = await devicesApi.remove(id);
            await refreshDevices();
            showToast(warning
                ? `«${name}» удалено из профиля, но плата не остановилась: ${warning}`
                : `Устройство «${name}» удалено из профиля`, warning ? 'err' : 'ok');
        } catch (e) {
            showToast(e instanceof Error ? e.message : 'Не удалось удалить', 'err');
        }
    };

    const applyDelete = async () => {
        if (!confirmDelete) return;
        const device = confirmDelete;
        setConfirmDelete(null);
        await removeDevice(device.id, device.name);
    };

    const applyMissing = async () => {
        if (!confirmMissing) return;
        const item = confirmMissing;
        setConfirmMissing(null);
        await removeDevice(item.id, item.name);
    };

    const applyClaim = async () => {
        if (!confirmClaim) return;
        const device = confirmClaim;
        setConfirmClaim(null);
        try {
            const transitionError = await devicesApi.claim(device.id);
            await refreshDevices();
            showToast(transitionError
                ? `Плата «${device.name}» под этим мастером, но профиль на неё не загружен: ${transitionError}`
                : `Плата «${device.name}» теперь под этим мастером`, transitionError ? 'err' : 'ok');
        } catch (e) {
            showToast(e instanceof Error ? e.message : 'Не удалось забрать плату', 'err');
        }
    };

    const routingRow = (row: RoutingRow) => {
        const value = routing[row.slot] ?? '';
        const candidates = routingCandidates(shown, row, value);
        const missing = candidates.length === 0;

        return (
            <div className="rt-row" key={row.slot}>
                <span className="rt-cap">{row.label}</span>
                <div className="rt-line">
                    <Select
                        value={value}
                        disabled={missing}
                        placeholder="Не назначено"
                        options={[
                            { value: '', label: 'Не назначено' },
                            ...candidates.map(device => ({
                                value: device.id,
                                label: device.name,
                                hint: device.status === 'foreign'
                                    ? `${device.ip} · под другим мастером`
                                    : isOnline(device) ? device.ip : `${device.ip} · не в сети`,
                            })),
                        ]}
                        onChange={next => setSlot(row.slot, next)}
                    />
                    <span className={`tag${missing ? ' is-mute' : ''}`}>
                        {missing ? 'модуля нет' : row.state}
                    </span>
                </div>
            </div>
        );
    };

    const flashDevices = useFlash<HTMLSpanElement>(shown.length);
    const flashOnline = useFlash<HTMLSpanElement>(online, online !== shown.length ? 'warn' : '');
    const flashCameras = useFlash<HTMLSpanElement>(cameraTotal);

    return (
        <section className="screen dev-screen">
            <div className="filters">
                <span className="fld" ref={flashDevices}><span className="k">Устройств</span><span className="v st-acc">{shown.length}</span></span>
                <span className="fld" ref={flashOnline}>
                    <span className="k">В сети</span>
                    <span className={`v ${online === shown.length ? 'st-ok' : 'st-warn'}`}>{online}</span>
                </span>
                <span
                    className={`fld${countsStale && !lost ? ' is-stale' : ''}`}
                    ref={flashCameras}
                    data-tip={countsStale && !lost ? 'Список камер не пришёл. Показано последнее полученное число, запрашиваем снова' : undefined}
                >
                    <span className="k">Камер</span>
                    <span className="v">{cameraTotal}</span>
                    {countsStale && !lost && (
                        <span className="dev-stale" role="status"><Icon name="refresh" size={13} />обновляем</span>
                    )}
                </span>
                <span className="fld"><span className="k">Порт опроса</span><span className="v">7777</span></span>

                <span className="spacer" />
                <button className="btn btn--acc" onClick={() => setAddOpen(true)}>
                    <Icon name="plus" size={16} />Добавить устройство
                </button>
            </div>

            <div className="dev-body">
                <div className="dev-list">
                    {shown.length === 0 && !missing.length ? (
                        <div className="dev-empty">
                            <Icon name="dev" size={34} />
                            <b>Устройства не добавлены</b>
                            <button className="btn btn--acc" onClick={() => setAddOpen(true)}>
                                <Icon name="plus" size={16} />Добавить устройство
                            </button>
                        </div>
                    ) : (
                        <div className="dev-grid">
                            {sorted.map(device => {
                                const offline = !isOnline(device);
                                const foreign = device.status === 'foreign';
                                const count = counts[device.id];
                                const net = netParts(device);
                                return (
                                    <article key={device.id} className={`dev${offline ? ' is-off' : ''}`}>
                                        <div className="dev-h">
                                            <span className={`dot ${offline ? 'err' : 'ok'}`} />
                                            <div className="dev-name">
                                                <b>{device.name}</b>
                                                <div className="host">
                                                    <span className="seps">
                                                        <span>{device.ip}</span>
                                                        <span>{foreign
                                                            ? 'под другим мастером'
                                                            : offline
                                                                ? `не в сети ${sinceLabel(device.last_seen)}`
                                                                : `в работе ${uptimeLabel(device.telemetry?.uptime_sec)}`}</span>
                                                    </span>
                                                </div>
                                            </div>
                                            {foreign && (
                                                <button className="btn btn--sm spacer" onClick={() => setConfirmClaim(device)}>
                                                    Забрать плату
                                                </button>
                                            )}
                                            {offline && !foreign && (
                                                <button
                                                    className="btn btn--sm spacer"
                                                    disabled={polling === device.id}
                                                    onClick={() => pollDevice(device)}
                                                >
                                                    <Icon name="refresh" size={15} />
                                                    {polling === device.id ? 'Опрос…' : 'Повторить опрос'}
                                                </button>
                                            )}
                                            <button
                                                className={`icon-btn${offline ? '' : ' spacer'}`}
                                                aria-label="Действия"
                                                onClick={e => setMenu(
                                                    menu?.device.id === device.id
                                                        ? null
                                                        : { device, anchor: elementAnchor(e.currentTarget) },
                                                )}
                                            >
                                                <Icon name="dots" size={17} />
                                            </button>
                                        </div>

                                        <div className="dev-b">
                                            {foreign ? (
                                                <div className="banner is-err">
                                                    <Icon name="warn" size={15} />
                                                    <span className="seps">
                                                        <span>{ownerLabel(device.owner)}</span>
                                                        <span>этот мастер ею не управляет</span>
                                                    </span>
                                                </div>
                                            ) : offline && (
                                                <div className="banner is-err">
                                                    <Icon name="warn" size={15} />
                                                    <span className="seps">
                                                        <span>Последний ответ {lastSeenTime(device.last_seen)}</span>
                                                        <span>данные из кэша</span>
                                                    </span>
                                                </div>
                                            )}

                                            {deviceMetrics(device).map(metric => (
                                                <div className="met" key={metric.key}>
                                                    <span className="k">{metric.label}</span>
                                                    <span className="bar sm">
                                                        <i
                                                            className={metric.tone === 'dim' ? '' : `is-${metric.tone}`}
                                                            style={{ width: `${metric.pct}%` }}
                                                        />
                                                    </span>
                                                    <span className="v">
                                                        <span className="seps">
                                                            <Tween text={metric.value} />
                                                            {metric.note && <span>{metric.note}</span>}
                                                        </span>
                                                    </span>
                                                </div>
                                            ))}

                                            <div className="kv">
                                                <span className="k">Сеть</span>
                                                <span className="v">
                                                    {net ? (
                                                        <>
                                                            <span className="net-rx">↓ <Tween text={net.rx} /></span>
                                                            <span className="net-tx">↑ <Tween text={net.tx} /></span>
                                                            <span>Мбит/с</span>
                                                        </>
                                                    ) : '—'}
                                                </span>
                                            </div>

                                            <div className="mods">
                                                <span className="tag">{device.telemetry?.version ?? 'версия неизвестна'}</span>
                                                {device.modules.map(module => {
                                                    const assigned = routing[module as RoutingSlot] === device.id;
                                                    return (
                                                        <span
                                                            key={module}
                                                            className={`tag is-acc${assigned ? '' : ' is-mute'}`}
                                                        >
                                                            {MODULE_LABEL[module] ?? module}
                                                        </span>
                                                    );
                                                })}
                                                {routing.cameras === device.id && (
                                                    <span className="tag is-acc">новые камеры</span>
                                                )}
                                                <button
                                                    className={`tag tag-btn ${count?.offline ? 'is-err' : 'is-ok'}`}
                                                    onClick={() => navigate(`/cameras?device=${encodeURIComponent(device.id)}`)}
                                                >
                                                    <span className="seps">
                                                        <span>камер: {count?.total ?? 0}</span>
                                                        {Boolean(count?.offline) && <span>офлайн</span>}
                                                    </span>
                                                </button>
                                            </div>
                                        </div>
                                    </article>
                                );
                            })}
                            {missing.map(item => {
                                const count = counts[item.id]?.total ?? 0;
                                return (
                                    <article key={item.id} className="dev is-missing">
                                        <div className="dev-h">
                                            <span className="dot is-hollow" />
                                            <div className="dev-name">
                                                <b>{item.name}</b>
                                                <div className="host">в профиле «{activeProfile?.name}»</div>
                                            </div>
                                            <span className="tag is-err spacer">нет в машине</span>
                                        </div>
                                        <div className="dev-slot">
                                            <span className="dev-slot-ico"><Icon name="unlink" size={20} /></span>
                                            <b>Место платы пустует</b>
                                            <span>
                                                {count
                                                    ? `Камеры на нём (${count}) не работают. Поставьте другую плату или уберите устройство из профиля`
                                                    : 'Поставьте другую плату или уберите устройство из профиля'}
                                            </span>
                                        </div>
                                        <div className="mods">
                                            <button className="btn btn--sm btn--acc" onClick={() => setReplacing(item)}>
                                                <Icon name="swap" size={15} />Заменить платой…
                                            </button>
                                            <button className="btn btn--sm btn--ghost" onClick={() => setConfirmMissing(item)}>
                                                Удалить из профиля
                                            </button>
                                        </div>
                                    </article>
                                );
                            })}
                        </div>
                    )}
                </div>

                <button
                    type="button"
                    className={`dev-grip${sideOpen ? '' : ' is-closed'}`}
                    style={{ right: sideOpen ? SIDE_WIDTH : 0 }}
                    onClick={() => setSideOpen(open => !open)}
                    data-tip={sideOpen ? 'Скрыть маршрутизацию' : 'Показать маршрутизацию'}
                    aria-label={sideOpen ? 'Скрыть маршрутизацию' : 'Показать маршрутизацию'}
                >
                    <Icon name="chev" size={12} />
                </button>

                <aside className={`dev-side${sideOpen ? '' : ' is-closed'}`} aria-hidden={!sideOpen}>
                    <div className="blk-h"><h3>Маршрутизация</h3></div>
                    <div className="dev-side-b">
                        <span className="eyebrow">Модули</span>
                        {MODULE_ROWS.map(routingRow)}
                        <span className="eyebrow">Камеры</span>
                        {CAMERA_ROWS.map(routingRow)}
                    </div>
                    <div className="blk-f">
                        {dirty && <span className="tag is-warn">есть правки</span>}
                        <button className="btn btn--ghost btn--sm spacer" disabled={!dirty} onClick={resetRouting}>
                            Сбросить
                        </button>
                        <button
                            className="btn btn--acc btn--sm"
                            disabled={!dirty || saving || sameRouting(routing, getRouting())}
                            onClick={saveRouting}
                        >
                            Сохранить
                        </button>
                    </div>
                </aside>
            </div>

            {menu && (
                <div className="dev-menu" ref={menuRef}>
                    <button
                        onClick={() => {
                            setRenaming(menu.device);
                            setRenameValue(menu.device.name);
                            setMenu(null);
                        }}
                    >
                        Переименовать
                    </button>
                    {isOnline(menu.device) && (
                        <button
                            onClick={() => {
                                void pollDevice(menu.device);
                                setMenu(null);
                            }}
                        >
                            Повторить опрос
                        </button>
                    )}
                    <button
                        className="is-err"
                        onClick={() => {
                            setConfirmDelete(menu.device);
                            setMenu(null);
                        }}
                    >
                        Удалить
                    </button>
                </div>
            )}

            {(addOpen || replacing) && (
                <AddDeviceModal
                    replace={replacing}
                    onClose={() => {
                        setAddOpen(false);
                        setReplacing(null);
                    }}
                    onAdded={async (name, result) => {
                        setAddOpen(false);
                        setReplacing(null);
                        await refreshDevices();
                        const { text, tone } = resultText(name, result);
                        showToast(text, tone);
                    }}
                />
            )}

            {confirmMissing && (
                <Modal
                    title={`Удалить «${confirmMissing.name}» из профиля?`}
                    className="del-dev-modal"
                    onClose={() => setConfirmMissing(null)}
                    footer={
                        <>
                            <button className="btn btn--ghost spacer" onClick={() => setConfirmMissing(null)}>Отмена</button>
                            <button className="btn btn--err" onClick={applyMissing}>Удалить</button>
                        </>
                    }
                >
                    <div className="modal-b">
                        <p>Устройство и всё, что с ним связано (камеры, потоки, 360), уйдёт из профиля «{activeProfile?.name}». Другие профили не меняются.</p>
                    </div>
                </Modal>
            )}

            {renaming && (
                <Modal
                    title={`Переименовать «${renaming.name}»`}
                    onClose={() => setRenaming(null)}
                    footer={
                        <>
                            <button className="btn btn--ghost spacer" onClick={() => setRenaming(null)}>Отмена</button>
                            <button
                                className="btn btn--acc"
                                disabled={!renameValue.trim() || renameValue.trim() === renaming.name}
                                onClick={applyRename}
                            >
                                Применить
                            </button>
                        </>
                    }
                >
                    <div className="modal-b">
                        <div className="fcell">
                            <span className="fcap">Имя</span>
                            <input
                                className="inp"
                                value={renameValue}
                                autoFocus
                                onChange={e => setRenameValue(e.target.value)}
                                onKeyDown={e => { if (e.key === 'Enter') void applyRename(); }}
                            />
                        </div>
                    </div>
                </Modal>
            )}

            {confirmClaim && (
                <Modal
                    title={`Забрать плату «${confirmClaim.name}»?`}
                    onClose={() => setConfirmClaim(null)}
                    footer={
                        <>
                            <button className="btn btn--ghost spacer" onClick={() => setConfirmClaim(null)}>Отмена</button>
                            <button className="btn btn--err" onClick={applyClaim}>Забрать</button>
                        </>
                    }
                >
                    <div className="modal-b">
                        <p>{ownerLabel(confirmClaim.owner)}.</p>
                        <p>Тот мастер потеряет управление платой, а этот загрузит на неё свой профиль.</p>
                    </div>
                </Modal>
            )}

            {confirmDelete && (
                <Modal
                    title={`Удалить устройство «${confirmDelete.name}»?`}
                    className="del-dev-modal"
                    onClose={() => setConfirmDelete(null)}
                    footer={
                        <>
                            <button className="btn btn--ghost spacer" onClick={() => setConfirmDelete(null)}>Отмена</button>
                            <button className="btn btn--err" onClick={applyDelete}>Удалить</button>
                        </>
                    }
                >
                    <div className="modal-b del-dev">
                        {activeProfile && (
                            <p>Устройство и всё, что с ним связано (камеры, потоки, 360), уйдёт из профиля «{activeProfile.name}», плата остановится. Другие профили не меняются.</p>
                        )}
                        <div className="del-row">
                            <label>Адрес</label>
                            <span className="mono">{confirmDelete.ip}</span>
                        </div>
                        <div className="del-row">
                            <label>Камер</label>
                            <span className="mono">{counts[confirmDelete.id]?.total ?? 0}</span>
                        </div>
                        <div className="del-row">
                            <label>Назначенные модули</label>
                            <span className="mods-line">
                                {(Object.keys(routing) as RoutingSlot[])
                                    .filter(slot => routing[slot] === confirmDelete.id)
                                    .map(slot => (
                                        <span key={slot} className="tag is-acc">
                                            {slot === 'cameras' ? 'новые камеры' : MODULE_LABEL[slot] ?? slot}
                                        </span>
                                    ))}
                            </span>
                        </div>
                    </div>
                </Modal>
            )}
        </section>
    );
}
