import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Icon } from '../../app/Icons';
import { Modal, Seg } from '../../app/Modal';
import { Select, type SelectOption } from '../../app/Select';
import { useSystem } from '../../app/SystemContext';
import { ConfirmModal } from '../../features/birdview/components/common/ConfirmModal';
import { useToast } from '../../app/Toast';
import { neuralApi } from '../../features/neural/api/client';
import type { ConfigSummary, PlacedStream, VideoStream } from '../../features/neural/api/types';
import type { Device } from '../../services/devices';
import { loadEditorCameras, type EditorCamera } from './editor-cameras';
import { catalogOf, modelQuant, modelSize, plural, type CatalogZone } from './model-desc';
import { DeviceLine } from './parts';
import { cellRect, freeCells, tileCell } from './stream-geometry';
import { freeId } from './stream-id';
import { StreamEditor } from './StreamEditor';

// Новый видеопоток до сохранения; id получается из названия в шапке редактора
const NEW_ID = '_new';
const OFF_TIP = 'Редактор работает с живой картинкой камер — устройство не в сети';

const blankStream = (place: string): PlacedStream => ({
    id: '', name: '', width: 640, height: 640, place,
    rows: 1, cols: 1, row_fr: [], col_fr: [], tiles: [],
});

/** Раздел «Видеопотоки»: потоки всех устройств одной сеткой; редактор открывается по ?edit=<id>, новый — ?edit=_new&device=<id> */
export function VideoStreamsScreen() {
    const toast = useToast();
    const { devices } = useSystem();
    const [params, setParams] = useSearchParams();
    const editId = params.get('edit');

    const [streams, setStreams] = useState<PlacedStream[] | null>(null);
    const [configs, setConfigs] = useState<ConfigSummary[]>([]);
    const [cameras, setCameras] = useState<EditorCamera[]>([]);
    // Конфигурации слотов по потокам
    const [usage, setUsage] = useState<Record<string, string[]>>({});
    const [zonesBy, setZonesBy] = useState<Record<string, CatalogZone[]>>({});
    const [toDelete, setToDelete] = useState<PlacedStream | null>(null);
    const [creating, setCreating] = useState(false);

    const reload = useCallback(async () => {
        const [list, cfgs, slots] = await Promise.all([
            neuralApi.listStreams().then(r => r.streams ?? []).catch(() => [] as PlacedStream[]),
            neuralApi.listConfigurations().then(r => r.configurations).catch(() => [] as ConfigSummary[]),
            neuralApi.listSlots().then(r => r.slots).catch(() => []),
        ]);
        setStreams(list);
        setConfigs(cfgs);
        const map: Record<string, string[]> = {};
        for (const s of slots) map[s.stream_id] = [...(map[s.stream_id] ?? []), s.config_id];
        setUsage(map);
        const zones = await Promise.all(cfgs.map(c => neuralApi.getConfiguration(c.id).then(full => [c.id, catalogOf(full)] as const).catch(() => [c.id, []] as const)));
        setZonesBy(Object.fromEntries(zones));
    }, []);

    useEffect(() => {
        void reload();
        loadEditorCameras().then(setCameras).catch(() => setCameras([]));
    }, [reload]);

    const deviceOf = (id: string): Device | undefined => devices.find(d => d.id === id);
    const open = (id: string | null, device?: string) => setParams(id ? { edit: id, ...(device ? { device } : {}) } : {});

    const remove = async (s: PlacedStream) => {
        setToDelete(null);
        try {
            await neuralApi.deleteStream(s.place, s.id);
            toast('Видеопоток удалён', s.name || s.id, 'ok');
            void reload();
        } catch (e) {
            toast('Не удалено', e instanceof Error ? e.message : String(e), 'err');
        }
    };

    const editing = useMemo(() => {
        if (!editId || !streams) return null;
        if (editId === NEW_ID) {
            const device = params.get('device');
            return device ? blankStream(device) : null;
        }
        return streams.find(s => s.id === editId) ?? null;
    }, [editId, streams, params]);

    // Редактор держит сессию на устройстве потока: устройство не в сети — редактор не открывается
    if (editId && editing && deviceOf(editing.place)?.status === 'online') {
        return (
            // Ключ постоянный: после первого сохранения id в адресе меняется, а сессия редактора должна остаться той же
            <StreamEditor
                key="editor"
                device={editing.place}
                initial={editing}
                isNew={editId === NEW_ID}
                configs={configs}
                zonesBy={zonesBy}
                cameras={cameras.filter(c => c.device === editing.place)}
                slotConfigs={usage[editing.id] ?? []}
                takenIds={(streams ?? []).map(s => s.id)}
                onBack={() => { open(null); void reload(); }}
                onSaved={s => {
                    setStreams(prev => [...(prev ?? []).filter(x => x.id !== s.id), { ...s, place: editing.place }]);
                    if (editId === NEW_ID) open(s.id);
                    void reload();
                }}
            />
        );
    }

    const notice = editId && streams && (!editing ? `Видеопоток «${editId}» не найден` : `Устройство «${deviceOf(editing.place)?.name || editing.place}» не в сети — редактор недоступен`);

    return (
        <div className="vl-wrap">
            <div className="vl-top">
                <h2>Видеопотоки</h2>
                {streams && <span className="num">{streams.length}</span>}
                {notice && <span className="tag is-err">{notice}</span>}
            </div>
            <div className="vl nv-vl">
                <div className="vcard new">
                    <div className="thumb"><Icon name="plus" size={40} /></div>
                    <div className="body">
                        <button className="btn btn--acc btn--sm" onClick={() => setCreating(true)}>Новый видеопоток</button>
                        <span className="note">Устройство, камеры и нейросеть выбираются в окне создания</span>
                    </div>
                </div>
                {(streams ?? []).map(s => {
                    const used = usage[s.id]?.length ?? 0;
                    const tiles = s.tiles.length;
                    const device = deviceOf(s.place);
                    const off = device?.status !== 'online';
                    return (
                        <div key={s.id} className={`vcard${off ? ' is-off' : ''}`} role="button" tabIndex={0} data-tip={off ? OFF_TIP : undefined}
                            onClick={() => !off && open(s.id)} onKeyDown={e => { if (e.key === 'Enter' && !off) open(s.id); }}>
                            <div className="thumb"><Schema s={s} /></div>
                            <div className="body">
                                <div className="row">
                                    <b>{s.name || s.id}</b>
                                    <span className="id">{s.id}</span>
                                    {used
                                        ? <span className="icon-btn" aria-disabled="true" data-tip="Стоит в слоте — сначала уберите его на «Инференсе»" onClick={e => e.stopPropagation()}><Icon name="trash" size={13} /></span>
                                        : <span className="icon-btn" data-tip="Удалить видеопоток" onClick={e => { e.stopPropagation(); setToDelete(s); }}><Icon name="trash" size={13} /></span>}
                                </div>
                                <div className="meta nv-meta">
                                    <span>{s.width}×{s.height}</span>
                                    <span className="sep">·</span><span>{tiles} {plural(tiles, 'тайл', 'тайла', 'тайлов')}</span>
                                    {used
                                        ? <span className="pill ok"><span className="dot" />в {used} {plural(used, 'слоте', 'слотах', 'слотах')}</span>
                                        : <span className="pill"><span className="dot" />не используется</span>}
                                </div>
                                <div className="row nv-row"><DeviceLine id={s.place} device={device} /></div>
                            </div>
                        </div>
                    );
                })}
            </div>

            {toDelete && (
                <ConfirmModal
                    title="Удалить видеопоток"
                    message={`«${toDelete.name || toDelete.id}» будет удалён из профиля и с устройства «${deviceOf(toDelete.place)?.name || toDelete.place}».`}
                    confirmText="Удалить"
                    danger
                    onConfirm={() => remove(toDelete)}
                    onCancel={() => setToDelete(null)}
                />
            )}
            {creating && (
                <NewStreamModal
                    devices={devices.filter(d => d.modules.includes('neural'))}
                    cameras={cameras}
                    configs={configs}
                    taken={(streams ?? []).map(s => s.id)}
                    onClose={() => setCreating(false)}
                    onBlank={device => { setCreating(false); open(NEW_ID, device); }}
                    onCreated={s => { setCreating(false); void reload().then(() => open(s.id)); }}
                />
            )}
        </div>
    );
}

// Схема сетки для карточки: номера и камеры тайлов, пустые ячейки пунктиром
function Schema({ s }: { s: VideoStream }) {
    const k = s.width / 640;
    return (
        <svg viewBox={`0 0 ${s.width} ${s.height}`} preserveAspectRatio="xMidYMid meet">
            <rect width={s.width} height={s.height} className="sch-bg" />
            {s.tiles.map((t, i) => {
                const c = tileCell(s, t);
                return (
                    <g key={i}>
                        <rect x={c.x + 4 * k} y={c.y + 4 * k} width={c.w - 8 * k} height={c.h - 8 * k} rx={6 * k} className="sch-cell" strokeWidth={2 * k} />
                        <text x={c.x + c.w / 2} y={c.y + c.h / 2} textAnchor="middle" className="sch-n" fontSize={30 * k} fontWeight={600}>{i + 1}</text>
                        <text x={c.x + c.w / 2} y={c.y + c.h / 2 + 34 * k} textAnchor="middle" className="sch-cam" fontSize={20 * k}>{t.camera}</text>
                    </g>
                );
            })}
            {freeCells(s).map(({ r, c }) => {
                const e = cellRect(s, r, c);
                return <rect key={`${r}:${c}`} x={e.x + 4 * k} y={e.y + 4 * k} width={e.w - 8 * k} height={e.h - 8 * k} rx={6 * k}
                    className="sch-free" strokeWidth={2 * k} strokeDasharray={`${10 * k} ${8 * k}`} />;
            })}
        </svg>
    );
}

// ── Новый видеопоток: сначала устройство, затем способ — пустое полотно в редакторе или камера как есть ──
function NewStreamModal({ devices, cameras, configs, taken, onClose, onBlank, onCreated }: {
    devices: Device[];
    cameras: EditorCamera[];
    configs: ConfigSummary[];
    taken: string[];
    onClose: () => void;
    onBlank: (device: string) => void;
    onCreated: (s: VideoStream) => void;
}) {
    const toast = useToast();
    const [device, setDevice] = useState('');
    const [mode, setMode] = useState<'blank' | 'camera'>('blank');
    const [camera, setCamera] = useState('');
    const [config, setConfig] = useState('');
    const [width, setWidth] = useState('640');
    const [height, setHeight] = useState('640');
    const [busy, setBusy] = useState(false);

    const own = cameras.filter(c => c.device === device);
    const cam = own.find(c => c.id === camera);
    const model = configs.find(c => c.id === config)?.model ?? null;
    // Пара уже занята — идентификатор получает номер, создать можно всегда
    const base = camera && config ? `${config}_${camera}` : '';
    const id = freeId(base, taken);
    const size = model ? { w: model.input_width, h: model.input_height } : { w: Number(width), h: Number(height) };
    const sizeOk = Number.isInteger(size.w) && Number.isInteger(size.h) && size.w > 0 && size.h > 0;
    const ready = !!device && (mode === 'blank' || (!!camera && !!config && sizeOk));

    const deviceOptions: SelectOption[] = devices.map(d => {
        const on = d.status === 'online';
        const n = cameras.filter(c => c.device === d.id).length;
        return {
            value: d.id, label: d.name || d.id, dot: on ? 'ok' : undefined, muted: !on, disabled: !on,
            hint: on ? `${n} ${plural(n, 'камера', 'камеры', 'камер')}${d.telemetry?.platform ? ` · ${d.telemetry.platform.label}` : ''}` : 'не в сети — редактор недоступен',
        };
    });

    const create = async () => {
        if (mode === 'blank') { onBlank(device); return; }
        setBusy(true);
        try {
            // Пока окно было открыто, идентификатор мог занять другой поток
            const fresh = await neuralApi.listStreams().then(r => (r.streams ?? []).map(x => x.id)).catch(() => null);
            const s = await neuralApi.saveStream(device, {
                id: fresh ? freeId(base, fresh) : id, name: cam?.name ?? camera, width: size.w, height: size.h, rows: 1, cols: 1, row_fr: [], col_fr: [],
                tiles: [{ camera, row: 0, col: 0, row_span: 1, col_span: 1, crop: [0, 0, 1, 1], fit: 'letterbox' }],
            });
            toast('Видеопоток создан', s.name || s.id, 'ok');
            onCreated(s);
        } catch (e) {
            toast('Не создан', e instanceof Error ? e.message : String(e), 'err');
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal title="Новый видеопоток" onClose={onClose} footer={
            <>
                <button className="btn btn--ghost spacer" onClick={onClose}>Отмена</button>
                <button className="btn btn--acc" disabled={busy || !ready} onClick={create}>{mode === 'blank' ? 'Открыть редактор' : 'Создать'}</button>
            </>
        }>
            <div className="modal-b vl-form">
                <div className="tf"><span className="tf-cap">Устройство</span>
                    <Select value={device} options={deviceOptions} onChange={d => { setDevice(d); setCamera(''); }}
                        placeholder="Выберите устройство" emptyText="Нет устройств с модулем техзрения" />
                </div>
                <Seg className="nv-mode">
                    <button className={mode === 'blank' ? 'is-on' : ''} onClick={() => setMode('blank')}>Пустое полотно</button>
                    <button className={mode === 'camera' ? 'is-on' : ''} onClick={() => setMode('camera')}>Из камеры как есть</button>
                </Seg>
                {mode === 'camera' ? (
                    <>
                        <div className="tf"><span className="tf-cap">Камера</span>
                            <Select value={camera} onChange={setCamera} disabled={!device}
                                options={own.map(c => ({ value: c.id, label: c.name, hint: `${c.id} · ${c.neural.width}×${c.neural.height}` }))}
                                placeholder={device ? 'Выберите камеру' : 'Сначала устройство'} emptyText="У устройства нет камер с потоком для нейросети" />
                        </div>
                        <div className="tf"><span className="tf-cap">Конфигурация</span>
                            <Select value={config} onChange={setConfig} placeholder="Выберите конфигурацию" emptyText="Конфигураций нет — создайте её в «Нейросетях»"
                                options={configs.map(c => ({ value: c.id, label: c.name || c.id, hint: c.model ? `${modelSize(c.model)} · ${modelQuant(c.model)}` : `${c.id} · параметры неизвестны` }))} />
                        </div>
                        {config && !model && (
                            <>
                                <div className="tf-row">
                                    <div className="tf"><span className="tf-cap">Ширина полотна</span><input className="tf-in" value={width} onChange={e => setWidth(e.target.value)} /></div>
                                    <div className="tf"><span className="tf-cap">Высота полотна</span><input className="tf-in" value={height} onChange={e => setHeight(e.target.value)} /></div>
                                </div>
                                <div className="hint">У модели .rknn размер входа неизвестен, пока она не поработала на плате. Укажите размер полотна вручную — он должен совпасть со входом модели.</div>
                            </>
                        )}
                        <div className="tf">
                            <span className="tf-cap">Идентификатор</span>
                            <input className="tf-in is-ro" value={id} readOnly />
                        </div>
                        <div className="hint">Один тайл на всё полотно размером со вход модели, кадр целиком. Потом поток можно править в редакторе.</div>
                    </>
                ) : (
                    <div className="hint">Редактор откроется на выбранном устройстве: камеры, сетку тайлов и размер полотна задаёте в нём. Устройство потока потом не меняется.</div>
                )}
            </div>
        </Modal>
    );
}
