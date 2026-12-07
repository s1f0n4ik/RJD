import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Icon } from '../../app/Icons';
import { useUnsavedGuard } from '../../app/use-unsaved-guard';
import { ConfirmModal } from '../../features/birdview/components/common/ConfirmModal';
import { useSystem } from '../../app/SystemContext';
import { useToast } from '../../app/Toast';
import { neuralApi } from '../../features/neural/api/client';
import type { ConfigSummary, ModelFile, NeuralConfig, TrackerType } from '../../features/neural/api/types';
import { ConfigEditor, type OwnClasses } from './ConfigEditor';
import { ImportModal } from './ImportModal';
import { ModelBand } from './ModelBand';
import { ModelGate } from './ModelGate';
import { dropLostZoneClasses, modelSize, modelQuant, modelStem, plural } from './model-desc';

const blankConfig = (): NeuralConfig => ({
    name: '',
    model_path: '',
    thresholds: { nms: 0.45, confidence: 0.5, require_mask: true },
    tracker: null,
    superclasses: {},
    classes: {},
});

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// Загруженная конфигурация с умолчаниями порогов
const withDefaults = (cfg: NeuralConfig): NeuralConfig => ({ ...blankConfig(), ...cfg, thresholds: { ...blankConfig().thresholds, ...cfg.thresholds } });

// Сводка по конфигурации для списка: число классов и цвет первого суперкласса
interface ListMeta {
    classes: number;
    color: string;
}

export function ConfigsScreen() {
    const toast = useToast();
    const { devices } = useSystem();
    const [params] = useSearchParams();

    const [items, setItems] = useState<ConfigSummary[]>([]);
    const [loading, setLoading] = useState(true);
    const [meta, setMeta] = useState<Record<string, ListMeta>>({});
    // Слоты всех устройств по конфигурациям: устройства слотов
    const [usage, setUsage] = useState<Record<string, string[]>>({});
    const [models, setModels] = useState<ModelFile[]>([]);
    const [trackerTypes, setTrackerTypes] = useState<TrackerType[]>([{ type: 'iou', name: 'IoU' }]);

    // ?config= открывает конфигурацию сразу: так ведёт ссылка из редактора видеопотока
    const [selectedId, setSelectedId] = useState<string | null>(() => params.get('config'));
    const [creating, setCreating] = useState(false);
    const [original, setOriginal] = useState<NeuralConfig | null>(null);
    const [draft, setDraft] = useState<NeuralConfig | null>(null);
    // Свои классы черновика, вытесненные моделью .rjdm; живут до сохранения или отмены
    const [own, setOwn] = useState<OwnClasses | null>(null);
    const [idDraft, setIdDraft] = useState('');
    const [loadingCfg, setLoadingCfg] = useState(false);
    const [saving, setSaving] = useState(false);
    const [err, setErr] = useState<string | null>(null);

    const [toDelete, setToDelete] = useState<ConfigSummary | null>(null);
    const [importOpen, setImportOpen] = useState(false);
    // Идёт замена весов: настройки приглушены, сохранение ждёт решения
    const [swapOpen, setSwapOpen] = useState(false);
    // Модель новой конфигурации только что выбрана: паспорт садится из рамки карточки, блоки раскрываются
    const [dock, setDock] = useState<DOMRect | null>(null);
    const [reveal, setReveal] = useState(false);
    const [fromManifest, setFromManifest] = useState(false);
    const [flash, setFlash] = useState(0);

    const reloadList = useCallback(async () => {
        try {
            const { configurations } = await neuralApi.listConfigurations();
            setItems(configurations);
            setSelectedId(cur => (cur && configurations.some(c => c.id === cur) ? cur : configurations[0]?.id ?? null));
            const entries = await Promise.all(configurations.map(async c => {
                try {
                    const [cls, sup] = await Promise.all([neuralApi.getClasses(c.id), neuralApi.getSuperclasses(c.id)]);
                    return [c.id, { classes: cls.classes.length, color: sup.superclasses[0]?.color ?? cls.classes[0]?.color ?? 'var(--line-hi)' }] as const;
                } catch {
                    return [c.id, { classes: 0, color: 'var(--line-hi)' }] as const;
                }
            }));
            setMeta(Object.fromEntries(entries));
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setLoading(false);
        }
    }, []);

    const reloadUsage = useCallback(async () => {
        try {
            const { slots } = await neuralApi.listSlots();
            const map: Record<string, string[]> = {};
            for (const s of slots) map[s.config_id] = [...(map[s.config_id] ?? []), s.place];
            setUsage(map);
        } catch {
            setUsage({});
        }
    }, []);

    const reloadModels = useCallback(() => {
        neuralApi.listModels().then(setModels).catch(() => setModels([]));
    }, []);

    useEffect(() => {
        reloadList();
        reloadUsage();
        reloadModels();
        neuralApi.getTrackerTypes().then(r => r.types?.length && setTrackerTypes(r.types)).catch(() => {});
    }, [reloadList, reloadUsage, reloadModels]);

    // Выбранная конфигурация грузится целиком; правки живут в копии
    useEffect(() => {
        if (creating || !selectedId) return;
        let cancelled = false;
        setLoadingCfg(true);
        setErr(null);
        neuralApi.getConfiguration(selectedId)
            .then(cfg => {
                if (cancelled) return;
                const full = withDefaults(cfg);
                setOriginal(full);
                setDraft(clone(full));
                setOwn(null);
            })
            .catch(e => !cancelled && setErr(e instanceof Error ? e.message : String(e)))
            .finally(() => !cancelled && setLoadingCfg(false));
        return () => { cancelled = true; };
    }, [selectedId, creating]);

    const dirty = useMemo(() => creating || (!!draft && !!original && JSON.stringify(draft) !== JSON.stringify(original)), [creating, draft, original]);

    const idError = useMemo(() => {
        if (!creating) return null;
        const id = idDraft.trim();
        if (!id) return null;
        if (/\s/.test(id)) return 'Идентификатор без пробелов';
        if (items.some(c => c.id === id)) return 'Конфигурация с таким идентификатором уже есть';
        return null;
    }, [creating, idDraft, items]);

    const saveable = !!draft && !swapOpen && !!draft.model_path && (!creating || (!!idDraft.trim() && !idError));
    const canSave = dirty && !saving && saveable;

    const settle = () => {
        setDock(null);
        setReveal(false);
        setFromManifest(false);
    };

    const startCreate = () => guard(() => {
        setCreating(true);
        setIdDraft('');
        setOriginal(null);
        setDraft(blankConfig());
        setOwn(null);
        setErr(null);
        settle();
    });

    // Другая конфигурация из списка: правки открытой сначала сохраняются или отбрасываются
    const selectExisting = (id: string) => {
        if (!creating && id === selectedId) return;
        guard(() => {
            setCreating(false);
            setSelectedId(id);
            settle();
        });
    };

    // Модель новой конфигурации: из .rjdm — название, свободный идентификатор, классы и суперклассы
    const pickNewModel = (file: ModelFile, from: DOMRect | null) => {
        const pkg = file.package;
        setDraft({ ...blankConfig(), model_path: file.path, ...(pkg ? { name: pkg.name, classes: pkg.classes, superclasses: pkg.superclasses } : {}) });
        if (pkg && !items.some(c => c.id === pkg.id)) setIdDraft(cur => cur.trim() || pkg.id);
        setFromManifest(!!pkg);
        setDock(from);
        setReveal(true);
    };

    // «Другая модель» до создания: снова выбор модели
    const otherModel = () => {
        setDraft(blankConfig());
        setIdDraft('');
        settle();
    };

    // Новые веса открытой конфигурации; take — классы и суперклассы из манифеста, свои откладываются до сохранения
    const replaceModel = (file: ModelFile, take: boolean) => {
        if (!draft) return;
        const next = { ...draft, model_path: file.path };
        if (take && file.package) {
            if (!own) setOwn({ classes: draft.classes, superclasses: draft.superclasses });
            setDraft(dropLostZoneClasses({ ...next, classes: file.package.classes, superclasses: file.package.superclasses }));
        } else {
            setDraft(next);
        }
        setFlash(n => n + 1);
    };

    const fillFromModel = () => {
        const pkg = models.find(m => m.path === draft?.model_path)?.package;
        if (!draft || !pkg) return;
        if (!own) setOwn({ classes: draft.classes, superclasses: draft.superclasses });
        setDraft(dropLostZoneClasses({ ...draft, name: draft.name || pkg.name, classes: pkg.classes, superclasses: pkg.superclasses }));
    };

    const restoreOwn = () => {
        if (!draft || !own) return;
        setDraft(dropLostZoneClasses({ ...draft, ...own }));
        setOwn(null);
    };

    const cancel = () => {
        setErr(null);
        setOwn(null);
        settle();
        if (creating) {
            // Выбранная конфигурация перезагрузится эффектом по смене creating
            setCreating(false);
            setDraft(null);
            return;
        }
        if (original) setDraft(clone(original));
    };

    const save = async (): Promise<boolean> => {
        if (!draft) return false;
        const id = creating ? idDraft.trim() : selectedId;
        if (!id) return false;
        setSaving(true);
        setErr(null);
        try {
            await neuralApi.importConfigurations({ [id]: draft }, 'merge');
            toast(creating ? 'Конфигурация создана' : 'Конфигурация сохранена', draft.name || id, 'ok');
            // Описание модели: у .rjdm — из манифеста, у .rknn — с платы, которая её прочла
            const fresh = withDefaults(await neuralApi.getConfiguration(id).catch(() => draft));
            setOriginal(fresh);
            setDraft(clone(fresh));
            setOwn(null);
            settle();
            setSelectedId(id);
            setCreating(false);
            await reloadList();
            return true;
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
            return false;
        } finally {
            setSaving(false);
        }
    };

    // Новая конфигурация без выбранной модели правок ещё не несёт
    const { guard, dialog: unsavedDialog } = useUnsavedGuard(dirty && !(creating && !draft?.model_path), {
        save,
        canSave: saveable,
        text: `В конфигурации «${draft?.name || (creating ? idDraft.trim() : selectedId) || 'новая'}» есть несохранённые правки.`,
    });

    const remove = async (cfg: ConfigSummary) => {
        setToDelete(null);
        try {
            await neuralApi.deleteConfiguration(cfg.id);
            toast('Конфигурация удалена', cfg.name || cfg.id, 'ok');
            if (selectedId === cfg.id) {
                setSelectedId(null);
                setDraft(null);
                setOriginal(null);
            }
            await reloadList();
            reloadUsage();
        } catch (e) {
            toast('Не удалось удалить', e instanceof Error ? e.message : String(e), 'err');
        }
    };

    const places = selectedId ? usage[selectedId] ?? [] : [];
    const used = places.length;
    const where = [...new Set(places)].map(id => devices.find(d => d.id === id)?.name || id).join(', ');

    return (
        <div className="nv">
            <div className="nv-main">
                <div className="nv-body">
                    {creating || draft ? (
                        <>
                            <div className="mod-title">
                                <h2>{creating ? 'Новая конфигурация' : draft?.name || selectedId}</h2>
                                {!creating && (
                                    used > 0
                                        ? <><span className="pill ok"><span className="dot" />в {used} {plural(used, 'слоте', 'слотах', 'слотах')}</span><span className="nv-where">{where}</span></>
                                        : <span className="pill"><span className="dot" />не используется</span>
                                )}
                                {dirty && !creating && <span className="tag is-warn">есть несохранённые правки</span>}
                                <button className="btn spacer" disabled={!dirty || saving} onClick={cancel}>Отменить</button>
                                <button className="btn btn--acc" disabled={!canSave} onClick={save}>
                                    {saving ? 'Сохранение…' : creating ? 'Создать' : 'Сохранить'}
                                </button>
                            </div>
                            {err && <div className="banner is-err" style={{ marginBottom: 14 }}><Icon name="warn" size={15} />{err}</div>}
                            {loadingCfg || !draft ? (
                                <div className="nv-stack">
                                    <div className="skel" style={{ height: 160 }} />
                                    <div className="skel" style={{ height: 120 }} />
                                </div>
                            ) : creating && !draft.model_path ? (
                                <ModelGate models={models} onPicked={pickNewModel} onUploaded={reloadModels} />
                            ) : (
                                <div className="nv-stack">
                                    <ModelBand
                                        key={creating ? `new:${draft.model_path}` : selectedId}
                                        value={draft}
                                        models={models}
                                        creating={creating}
                                        slots={used}
                                        where={where}
                                        hasOwn={!!own}
                                        dockFrom={dock}
                                        flash={flash}
                                        onUploaded={reloadModels}
                                        onReplace={replaceModel}
                                        onOther={otherModel}
                                        onFill={fillFromModel}
                                        onRestore={restoreOwn}
                                        onSwapChange={setSwapOpen}
                                    />
                                    <ConfigEditor
                                        value={draft}
                                        onChange={setDraft}
                                        creating={creating}
                                        id={creating ? idDraft : selectedId ?? ''}
                                        onIdChange={setIdDraft}
                                        idError={idError}
                                        trackerTypes={trackerTypes}
                                        saved={creating ? null : original}
                                        pkg={models.find(m => m.path === draft.model_path)?.package}
                                        fromManifest={fromManifest}
                                        reveal={reveal}
                                        dim={swapOpen}
                                    />
                                </div>
                            )}
                        </>
                    ) : loading ? (
                        <div className="nv-stack">
                            <div className="skel" style={{ height: 40, width: '40%' }} />
                            <div className="skel" style={{ height: 160 }} />
                        </div>
                    ) : (
                        <div className="empty" style={{ minHeight: 320 }}>
                            <Icon name="empty" className="ico" />
                            <b>{err ? 'Конфигурации не загрузились' : 'Конфигураций нет'}</b>
                            {err ? <p>{err}</p> : <button className="btn btn--sm btn--acc" onClick={startCreate}>Новая конфигурация</button>}
                        </div>
                    )}
                </div>
            </div>

            <aside className="nv-list">
                <div className="eyebrow">Конфигурации — {items.length}</div>
                {loading && (
                    <div className="skel-rows">
                        <div className="skel" style={{ width: '78%' }} />
                        <div className="skel" style={{ width: '56%' }} />
                    </div>
                )}
                {items.map(c => {
                    const m = meta[c.id];
                    const inUse = (usage[c.id]?.length ?? 0) > 0;
                    const isSel = !creating && c.id === selectedId;
                    const model = c.model ?? null;
                    const mismatch = !!m && !!model && model.class_count !== m.classes;
                    return (
                        <div
                            key={c.id}
                            className={`row-item nv-ci${isSel ? ' is-sel' : ''}`}
                            role="button"
                            tabIndex={0}
                            onClick={() => selectExisting(c.id)}
                            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectExisting(c.id); } }}
                        >
                            <span className="chip-col" style={{ background: m?.color ?? 'var(--line-hi)' }} />
                            <span className="nm">{c.name || c.id}</span>
                            {m && (mismatch
                                ? <span className="num w" data-tip={`В модели ${model!.class_count} классов, описано ${m.classes}`}>{m.classes}/{model!.class_count} кл.</span>
                                : <span className="num">{m.classes} кл.</span>)}
                            <button
                                className="icon-btn"
                                disabled={inUse}
                                data-tip={inUse ? 'Конфигурация стоит в слоте' : 'Удалить'}
                                onClick={e => { e.stopPropagation(); if (!inUse) setToDelete(c); }}
                            >
                                <Icon name="trash" size={13} />
                            </button>
                            {model
                                ? <span className="nv-ci-m seps"><span>{modelStem(model)}</span><span>{modelSize(model)}</span><span>{modelQuant(model)}</span></span>
                                : <span className="nv-ci-m is-bad">модель не прочитана</span>}
                        </div>
                    );
                })}
                {creating && (
                    <div className="row-item is-sel is-new">
                        <span className="chip-col" style={{ background: 'var(--line-hi)' }} />
                        <span className="nm">{idDraft.trim() || 'Новая конфигурация'}</span>
                    </div>
                )}
                <div className="foot">
                    <button className="btn btn--sm btn--wide" disabled={creating} onClick={startCreate}>
                        <Icon name="plus" size={15} className="ico" />Новая конфигурация
                    </button>
                    <button className="btn btn--sm btn--wide" onClick={() => setImportOpen(true)}>Импорт конфигураций</button>
                </div>
            </aside>

            {toDelete && (
                <ConfirmModal
                    title="Удалить конфигурацию"
                    message={`«${toDelete.name || toDelete.id}» будет удалена из профиля. Файл модели останется в библиотеке.`}
                    confirmText="Удалить"
                    danger
                    onConfirm={() => remove(toDelete)}
                    onCancel={() => setToDelete(null)}
                />
            )}
            {importOpen && (
                <ImportModal
                    existing={items}
                    onClose={() => setImportOpen(false)}
                    onImported={n => {
                        setImportOpen(false);
                        toast('Импорт выполнен', `${n} ${plural(n, 'конфигурация', 'конфигурации', 'конфигураций')}`, 'ok');
                        reloadList();
                    }}
                />
            )}
            {unsavedDialog}
        </div>
    );
}
