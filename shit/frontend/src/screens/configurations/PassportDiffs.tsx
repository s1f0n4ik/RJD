import { useState } from 'react';
import { Icon } from '../../app/Icons';
import { Modal } from '../../app/Modal';
import { Select } from '../../app/Select';
import { effectiveDefinition, sameSource, type Source, type Workspace } from './library-api';
import { FIELD_LABELS, KIND_LABELS, entityName, isServiceField, paramLabel, printable, readPath } from './profile-model';

interface Field {
    path: string;
    label: string;
    type?: 'number' | 'port' | 'ip' | 'tracker';
    min?: number;
    max?: number;
    step?: number;
}

function leaves(value: unknown, prefix = ''): [string, unknown][] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [[prefix, value]];
    return Object.entries(value).flatMap(([key, child]) =>
        key === '_assets' ? [] : leaves(child, prefix ? `${prefix}.${key}` : key),
    );
}

function fieldsFor(kind: string, source: Source): Field[] {
    // У камеры на плате адреса и порта нет
    if (kind === 'camera' && (source.camera as Source | undefined)?.source === 'v4l2') return [];
    if (kind === 'camera')
        return [
            { path: 'camera.ip_adress', label: 'IP-адрес', type: 'ip' },
            { path: 'camera.port', label: 'Порт RTSP', type: 'port', min: 1, max: 65535 },
        ];
    if (kind === 'video_stream')
        return ['width', 'height'].map((path) => ({
            path,
            label: FIELD_LABELS[path],
            type: 'number',
            min: 1,
            max: 16384,
            step: 1,
        }));
    if (kind === 'neural_slot') return [{ path: 'fps', label: FIELD_LABELS.fps, type: 'number', min: 1, max: 240 }];
    if (kind === 'neural_config')
        return [
            { path: 'thresholds.confidence', label: 'Порог уверенности', type: 'number', min: 0, max: 1, step: 0.01 },
            { path: 'thresholds.nms', label: 'Порог NMS', type: 'number', min: 0, max: 1, step: 0.01 },
            { path: 'tracker.type', label: 'Трекер', type: 'tracker' },
        ];
    if (kind === 'surround_output')
        return Object.entries((source.configs as Record<string, Source>) ?? {}).flatMap(([key, config]) =>
            ['fps', 'width', 'height']
                .filter((field) => field in config)
                .map((field) => ({
                    path: `configs.${key}.${field}`,
                    label: `${key} / ${FIELD_LABELS[field]}`,
                    type: 'number',
                    min: 1,
                    max: field === 'fps' ? 240 : 16384,
                    step: 1,
                })),
        );
    if (kind === 'projection')
        return ['top', 'surround'].flatMap((mode) =>
            ['width', 'height']
                .filter((field) => readPath(source, `${mode}.resolution.${field}`) !== undefined)
                .map((field) => ({
                    path: `${mode}.resolution.${field}`,
                    label: `${mode === 'top' ? 'Вид сверху' : 'Объёмный вид'} / ${FIELD_LABELS[field]}`,
                    type: 'number',
                    min: 1,
                    max: 16384,
                    step: 1,
                })),
        );
    return [];
}

function EntityEditor({
    kind,
    entityKey,
    source,
    base,
    onClose,
    onSave,
}: {
    kind: string;
    entityKey: string;
    source: Source;
    base: Source;
    onClose: () => void;
    onSave: (body: Source) => void;
}) {
    const fields = fieldsFor(kind, source);
    const [values, setValues] = useState<Record<string, string>>(() =>
        Object.fromEntries(fields.map((field) => [field.path, String(readPath(source, field.path) ?? '')])),
    );
    const save = () => {
        const result = structuredClone(source);
        for (const field of fields) {
            if (values[field.path] === String(readPath(source, field.path) ?? '')) continue;
            const parts = field.path.split('.');
            let target = result;
            for (const part of parts.slice(0, -1)) {
                if (!target[part] || typeof target[part] !== 'object') target[part] = {};
                target = target[part] as Source;
            }
            if (field.type === 'tracker' && !values[field.path]) result.tracker = null;
            else
                target[parts[parts.length - 1]] =
                    field.type === 'number' ? Number(values[field.path]) : values[field.path].trim();
        }
        onSave(result);
        onClose();
    };
    return (
        <Modal
            title={`${KIND_LABELS[kind] || kind}: ${entityKey}`}
            onClose={onClose}
            footer={
                <>
                    <button className="btn" onClick={onClose}>
                        Отмена
                    </button>
                    <button className="btn btn--acc" type="submit" form="lb-entity-form">
                        Изменить паспорт
                    </button>
                </>
            }
        >
            <form
                id="lb-entity-form"
                className="modal-b lb-entity-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    save();
                }}
            >
                {fields.map((field) => (
                    <label className="lb-entity-field" key={field.path}>
                        <span>{field.label}</span>
                        <small>В профиле: {printable(readPath(base, field.path))}</small>
                        {field.type === 'tracker' ? (
                            <Select
                                value={values[field.path]}
                                options={[
                                    { value: '', label: 'Выключен' },
                                    { value: 'iou', label: 'IoU' },
                                    { value: 'kalman_iou', label: 'Kalman IoU' },
                                ]}
                                onChange={(value) => setValues((previous) => ({ ...previous, [field.path]: value }))}
                            />
                        ) : (
                            <input
                                className="inp inp--text inp--wide"
                                aria-label={field.label}
                                required
                                type={field.type === 'number' || field.type === 'port' ? 'number' : 'text'}
                                min={field.min}
                                max={field.max}
                                step={field.step ?? (field.type === 'number' ? 'any' : 1)}
                                pattern={
                                    field.type === 'ip'
                                        ? '(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)'
                                        : undefined
                                }
                                value={values[field.path]}
                                onChange={(event) =>
                                    setValues((previous) => ({ ...previous, [field.path]: event.target.value }))
                                }
                            />
                        )}
                    </label>
                ))}
            </form>
        </Modal>
    );
}

export interface PassportActions {
    // Причина, по которой паспорт сейчас не меняется; пусто — можно
    lock: string;
    onSave: (kind: string, key: string, body: Source) => void;
    onReset: (kind: string, key: string) => void;
    onKeep: (kind: string, key: string) => void;
}

// Отличия раздела от профиля: что изменено, «Изменить», «Оставить своё» и «Как в профиле»
export function PassportDiffList({ workspace, refs, actions }: { workspace: Workspace; refs: { kind: string; key: string }[]; actions: PassportActions }) {
    const [editing, setEditing] = useState<{ kind: string; key: string } | null>(null);
    const current = effectiveDefinition(workspace);
    const rows = refs.flatMap(({ kind, key }) => {
        const base = workspace.base[kind]?.[key],
            body = current[kind]?.[key];
        if (sameSource(base, body)) return [];
        const paths = new Set([...leaves(base).map(([path]) => path), ...leaves(body).map(([path]) => path)]);
        const changed = [...paths].filter((path) => !sameSource(readPath(base, path), readPath(body, path)));
        const shown = changed.some((path) => !isServiceField(path)) ? changed.filter((path) => !isServiceField(path)) : changed;
        const entry = workspace.entities[kind]?.[key];
        const removed = workspace.removed.find((item) => item.kind === kind && item.key === key);
        const newer = !!entry?.profile_newer || !!removed?.profile_newer;
        const name = entityName(body ? current : workspace.base, kind, key);
        const integration = kind === 'machine' && key === 'settings' && base?.active_integration !== body?.active_integration;
        return [
            <div className="lb-diff" key={`${kind}/${key}`}>
                <div className="lb-diff-h">
                    <span className="ty">{KIND_LABELS[kind] || kind}</span>
                    <b>{name}</b>
                    {name !== key && <span className="lb-id">{key}</span>}
                    {newer && <span className="tag is-warn">Профиль обновлён</span>}
                    {!base && <span className="tag is-warn">Только на машине</span>}
                    {removed && <span className="tag is-warn">Убрано на машине</span>}
                    <span className="acts">
                        {body && fieldsFor(kind, body).length > 0 && (
                            <button className="btn btn--sm btn--ghost" disabled={!!actions.lock} onClick={() => setEditing({ kind, key })}>
                                Изменить
                            </button>
                        )}
                        {newer && (
                            <button
                                className="btn btn--sm"
                                disabled={!!actions.lock}
                                data-tip="Оставить значение паспорта и принять новую версию профиля"
                                onClick={() => actions.onKeep(kind, key)}
                            >
                                Оставить своё
                            </button>
                        )}
                        <button
                            className="btn btn--sm"
                            disabled={!!actions.lock || integration}
                            data-tip={integration ? 'Интеграция меняется через загрузку профиля' : undefined}
                            onClick={() => actions.onReset(kind, key)}
                        >
                            <Icon name="undo" size={14} />
                            {newer ? 'Взять из профиля' : 'Как в профиле'}
                        </button>
                    </span>
                </div>
                <div className="lb-df is-head">
                    <span>Параметр</span>
                    <span>В профиле</span>
                    <span />
                    <span>На машине</span>
                </div>
                {shown.map((path) => (
                    <div className="lb-df" key={path}>
                        <span>{paramLabel(path)}</span>
                        <span className="a">{printable(readPath(base, path), path)}</span>
                        <span className="ar">
                            <Icon name="arr" size={14} />
                        </span>
                        <span className="b">{printable(readPath(body, path), path)}</span>
                    </div>
                ))}
            </div>,
        ];
    });
    if (!rows.length) return null;
    return (
        <div className="pf-diffs">
            <div className="pf-diffs-h">
                <Icon name="layers" size={15} />
                Отличия этой машины от профиля
            </div>
            {rows}
            {editing && current[editing.kind]?.[editing.key] && (
                <EntityEditor
                    key={`${editing.kind}/${editing.key}`}
                    kind={editing.kind}
                    entityKey={editing.key}
                    source={current[editing.kind][editing.key]}
                    base={workspace.base[editing.kind]?.[editing.key] ?? {}}
                    onClose={() => setEditing(null)}
                    onSave={(body) => actions.onSave(editing.kind, editing.key, body)}
                />
            )}
        </div>
    );
}
