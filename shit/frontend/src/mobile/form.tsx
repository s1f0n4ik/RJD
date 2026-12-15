// Мобильная правка с черновиком: поле под палец, сегменты, тумблер строкой, линия значений и планка «Применить»
import type { ReactNode } from 'react';
import { Icon } from '../app/Icons';
import { Seg } from '../app/Modal';
import { plural } from '../screens/home/observer-model';

/** Подпись над контролом и пометка справа; правка — жёлтая рамка, ошибка — красная с подсказкой */
export function Field({ cap, note, dirty, error, children }: {
    cap: string;
    note?: ReactNode;
    dirty?: boolean;
    error?: string;
    children: ReactNode;
}) {
    return (
        <div className={`m-f${dirty ? ' is-dirty' : ''}${error ? ' is-bad' : ''}`}>
            <span className="cap">{cap}{note && <span className="r">{note}</span>}</span>
            {children}
            {error && <p className="hint is-err">{error}</p>}
        </div>
    );
}

export function SegPick<T extends string | number>({ value, options, disabled, onPick }: {
    value: T;
    options: Array<[T, string]>;
    disabled?: boolean;
    onPick: (value: T) => void;
}) {
    return (
        <Seg>
            {options.map(([v, label]) => (
                <button key={String(v)} type="button" className={v === value ? 'is-on' : ''} disabled={disabled} onClick={() => v !== value && onPick(v)}>
                    {label}
                </button>
            ))}
        </Seg>
    );
}

/** Тумблер строкой: что включает и что из этого следует */
export function SwitchRow({ title, on, onText, offText, dirty, disabled, onToggle }: {
    title: string;
    on: boolean;
    onText: string;
    offText: string;
    dirty?: boolean;
    disabled?: boolean;
    onToggle: (on: boolean) => void;
}) {
    return (
        <button type="button" role="switch" aria-checked={on} className={`m-swr${dirty ? ' is-dirty' : ''}`} disabled={disabled} onClick={() => onToggle(!on)}>
            <span className="t"><b>{title}</b><span>{on ? onText : offText}</span></span>
            <span className={`sw${on ? ' is-on' : ''}`}><i /></span>
        </button>
    );
}

/** Значения одной строкой; изменённые, но не применённые части — жёлтым */
export function Line({ parts }: { parts: Array<[string, boolean]> }) {
    return (
        <span className="seps">
            {parts.map(([text, dirty], i) => <span key={i} className={dirty ? 'is-dirty' : undefined}>{text}</span>)}
        </span>
    );
}

/** Планка над вкладками: число правок, что будет после применения, «Отменить» и «Применить» */
export function ApplyBar({ changes, note, error, busy, applyLabel, busyButton, busyLabel, onCancel, onApply }: {
    changes: number;
    note: string;
    error?: string;
    busy: boolean;
    applyLabel: string;
    busyButton: string;
    busyLabel: string;
    onCancel: () => void;
    onApply: () => void;
}) {
    const text = busy ? busyLabel : error || (changes ? note : 'Изменений нет');
    return (
        <div className="m-apply">
            <div className={`note${error && !busy ? ' is-err' : ''}`}>
                {changes > 0 && !busy && <span className="tag is-warn">{changes} {plural(changes, 'правка', 'правки', 'правок')}</span>}
                <span>{text}</span>
            </div>
            <div className="row">
                <button type="button" className="btn btn--ghost" disabled={!changes || busy} onClick={onCancel}>Отменить</button>
                <button type="button" className="btn btn--save" disabled={!changes || busy || !!error} onClick={onApply}>
                    {busy ? <span className="spin" /> : <Icon name="check" size={16} />}
                    {busy ? busyButton : applyLabel}
                </button>
            </div>
        </div>
    );
}
