import { Icon } from '../../app/Icons';
import { effectiveDefinition, sameSource, type Workspace } from './library-api';
import { KIND_LABELS, entityName, isServiceField, paramLabel, printable, readPath } from './profile-model';

// Поля тела до конца: объекты и массивы объектов раскрываются, массив простых значений — одно поле
function leaves(value: unknown, prefix = ''): [string, unknown][] {
    const at = (key: string) => (prefix ? `${prefix}.${key}` : key);
    if (Array.isArray(value))
        return value.some((item) => item && typeof item === 'object' && !Array.isArray(item))
            ? value.flatMap((item, index) => leaves(item, at(String(index))))
            : [[prefix, value]];
    if (!value || typeof value !== 'object') return [[prefix, value]];
    return Object.entries(value).flatMap(([key, child]) => (key === '_assets' ? [] : leaves(child, at(key))));
}

export interface ChangesActions {
    // Причина, по которой профиль сейчас не меняется; пусто — можно
    lock: string;
    onReset: (kind: string, key: string) => void;
}

// Изменения раздела после выбранной версии: что стало иначе и «Вернуть как в vN»
export function ChangesList({ workspace, refs, actions }: { workspace: Workspace; refs: { kind: string; key: string }[]; actions: ChangesActions }) {
    const current = effectiveDefinition(workspace);
    const version = `v${workspace.version.number}`;
    const rows = refs.flatMap(({ kind, key }) => {
        const base = workspace.base[kind]?.[key],
            body = current[kind]?.[key];
        if (sameSource(base, body)) return [];
        // Добавленная или убранная целиком сущность — одна строка без таблицы её параметров
        const whole = !base || !body;
        const paths = new Set([...leaves(base).map(([path]) => path), ...leaves(body).map(([path]) => path)]);
        const changed = [...paths].filter((path) => !sameSource(readPath(base, path), readPath(body, path)));
        const shown = changed.some((path) => !isServiceField(path)) ? changed.filter((path) => !isServiceField(path)) : changed;
        const removed = workspace.removed.some((item) => item.kind === kind && item.key === key);
        const name = entityName(body ? current : workspace.base, kind, key);
        const integration = kind === 'machine' && key === 'settings' && base?.active_integration !== body?.active_integration;
        return [
            <div className="lb-diff" key={`${kind}/${key}`}>
                <div className="lb-diff-h">
                    <span className="ty">{KIND_LABELS[kind] || kind}</span>
                    <b>{name}</b>
                    {name !== key && <span className="lb-id">{key}</span>}
                    {!base && <span className="tag is-warn">Добавлено после {version}</span>}
                    {removed && <span className="tag is-warn">Убрано после {version}</span>}
                    <span className="acts">
                        <button
                            className="btn btn--sm"
                            disabled={!!actions.lock || integration}
                            data-tip={integration ? 'Интеграция меняется через загрузку профиля' : actions.lock || undefined}
                            onClick={() => actions.onReset(kind, key)}
                        >
                            <Icon name="undo" size={14} />
                            Вернуть как в {version}
                        </button>
                    </span>
                </div>
                {!whole && (
                    <div className="lb-df is-head">
                        <span>Параметр</span>
                        <span>В {version}</span>
                        <span />
                        <span>Сейчас</span>
                    </div>
                )}
                {!whole && shown.map((path) => (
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
                Изменено с {version}
            </div>
            {rows}
        </div>
    );
}
