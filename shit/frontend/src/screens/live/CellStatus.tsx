/**
 * Состояние ячейки: значок с кольцом-индикатором и одна строка. Когда состояние меняется,
 * новая строка вытесняет прежнюю: старая уходит вверх, новая приходит снизу; значок меняется
 * вместе с ней. Пока идёт подключение или ожидание, по кольцу непрерывно бежит дуга; итоговые
 * состояния (отказ, нет на связи) слегка пульсируют. Только transform, opacity и цвет.
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Since } from './CellOverlays';
import type { StatusIconName, StatusTone, StatusView } from './cellStatusModel';
import './cell-status.css';

const SWAP_MS = 220;

// Окружность кольца в единицах viewBox 100
const RING_R = 46;
const RING_C = 2 * Math.PI * RING_R;

// Бегущая дуга: одна, четверть окружности
const ARC_LEN = RING_C * 0.25;

// Диск под значком и сам значок в той же сетке 100: как прежние inset 11% и 46% диска
const DISK_R = 39;
const ICON = 36;

const icon = (paths: ReactNode) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {paths}
    </svg>
);

export const STATUS_ICONS: Record<StatusIconName, ReactNode> = {
    signal: icon(<><circle cx="12" cy="10" r="1.8" /><path d="M12 12v8M8.5 20h7M7.6 5.6a6.2 6.2 0 0 0 0 8.8M16.4 5.6a6.2 6.2 0 0 1 0 8.8" /></>),
    link: icon(<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />),
    frame: icon(<><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="M3 16l5-4 4 3 3-2 6 4" /></>),
    cam: icon(<><rect x="3" y="6" width="18" height="12" rx="3" /><circle cx="12" cy="12" r="3.2" /></>),
    lock: icon(<><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>),
    nowifi: icon(<><path d="M2.5 9a15 15 0 0 1 19 0M6 12.5a10 10 0 0 1 12 0M9.5 16a5 5 0 0 1 5 0" /><circle cx="12" cy="19.2" r=".9" /><path d="M4 4l16 16" /></>),
    warn: icon(<><path d="M12 4.5l9 15.5H3z" /><path d="M12 10v4.2M12 17.2v.1" /></>),
    clock: icon(<><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>),
    device: icon(<><rect x="4" y="4" width="16" height="6" rx="2" /><rect x="4" y="14" width="16" height="6" rx="2" /><path d="M8 7h.01M8 17h.01M3 3l18 18" /></>),
    layers: icon(<><path d="M12 4l9 5-9 5-9-5z" /><path d="M3 14l9 5 9-5" /></>),
    tune: icon(<><path d="M4 7h9M19 7h1M4 17h1M11 17h9" /><circle cx="16" cy="7" r="2.3" /><circle cx="8" cy="17" r="2.3" /></>),
    retry: icon(<><path d="M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3" /><path d="M18 3v4h-4M6 21v-4h4" /></>),
    power: icon(<path d="M12 3v8M6.4 6.6a8 8 0 1 0 11.2 0" />),
};

/**
 * Смена содержимого с анимацией: прежнее остаётся на SWAP_MS и уходит, новое приходит.
 * k — ключ содержимого: пока он тот же, содержимое просто обновляется на месте.
 */
function Swap({ k, kind, children }: { k: string; kind: 'line' | 'icon'; children: ReactNode }) {
    const [gone, setGone] = useState<Array<{ id: number; node: ReactNode }>>([]);
    const [id, setId] = useState(0);
    const current = useRef({ k, node: children, id: 0 });
    const timers = useRef<number[]>([]);

    // После каждого рендера: ключ тот же — запоминаем узел, сменился — прежний уходит
    useLayoutEffect(() => {
        if (current.current.k === k) {
            current.current.node = children;
            return;
        }
        const old = current.current;
        current.current = { k, node: children, id: old.id + 1 };
        setGone(list => [...list, { id: old.id, node: old.node }]);
        setId(old.id + 1);
        timers.current.push(window.setTimeout(() => setGone(list => list.filter(item => item.id !== old.id)), SWAP_MS));
    });

    useEffect(() => () => timers.current.forEach(timer => window.clearTimeout(timer)), []);

    // Значок живёт внутри SVG значка ячейки: группа вместо строчного элемента
    const Tag = kind === 'icon' ? 'g' : 'span';
    return (
        <>
            {gone.map(item => <Tag key={item.id} className={`cs-s cs-s-${kind} is-out`}>{item.node}</Tag>)}
            <Tag key={id} className={`cs-s cs-s-${kind}${id > 0 ? ' is-in' : ''}`}>{children}</Tag>
        </>
    );
}

// Убывающее кольцо до следующей попытки. Сдвиг анимации считается один раз при появлении:
// повторный рендер не должен перематывать отсчёт
function DrainRing({ at, ms }: { at: number; ms: number }) {
    const [elapsed] = useState(() => Math.max(0, Date.now() - at));
    return (
        <circle
            className="val is-drain"
            cx="50" cy="50" r={RING_R}
            strokeDasharray={RING_C}
            style={{ animationDuration: `${ms}ms`, animationDelay: `${-elapsed}ms` }}
        />
    );
}

export function CellStatus({ view }: { view: StatusView }) {
    const { tone, icon: iconName, text, code, suffix, since, busy, progress = 0, drain, title } = view;

    // Бежит дуга — идёт подключение; убывает кольцо — ждём повтора; иначе состояние итоговое
    const running = Boolean(busy) && !drain;
    const mode = drain ? 'is-drain' : running ? 'is-busy' : 'is-final';

    return (
        <div className={`cs tone-${tone}`} role="status">
            <div className="cs-body">
            <div className={`cs-core ${mode}`}>
                <svg className="cs-arc" viewBox="0 0 100 100" aria-hidden>
                    <circle className="trk" cx="50" cy="50" r={RING_R} />
                    {drain && <DrainRing key={drain.at} at={drain.at} ms={drain.ms} />}
                    {!drain && !running && (
                        <circle className="val" cx="50" cy="50" r={RING_R} strokeDasharray={RING_C} strokeDashoffset={RING_C * (1 - progress)} />
                    )}
                </svg>
                {running && (
                    <div className="cs-spin" aria-hidden>
                        <svg className="cs-arc" viewBox="0 0 100 100">
                            <circle className="val" cx="50" cy="50" r={RING_R} strokeDasharray={`${ARC_LEN} ${RING_C}`} />
                        </svg>
                    </div>
                )}
                {/* Диск и значок — в своём SVG той же площади, что и кольцо: обе сетки 100×100 ложатся на один
                    прямоугольник, поэтому круги концентричны при любом размере. HTML-диск с рамкой браузер
                    притягивал к пикселям, и при дробном размере ячейки он съезжал относительно кольца */}
                <svg className="cs-face" viewBox="0 0 100 100" aria-hidden>
                    <circle className="cs-disk" cx="50" cy="50" r={DISK_R} />
                    <svg className="cs-ico" x={50 - ICON / 2} y={50 - ICON / 2} width={ICON} height={ICON} overflow="visible">
                        <Swap k={iconName} kind="icon">{STATUS_ICONS[iconName]}</Swap>
                    </svg>
                </svg>
            </div>
            <div className="cs-line" title={title}>
                <Swap k={`${text}|${code ?? ''}|${suffix ?? ''}`} kind="line">
                    {text}
                    {code !== undefined && code !== null && <em className="cs-code">{code}</em>}
                    {suffix && <em className="cs-code">{suffix}</em>}
                    {since !== undefined && <Since since={since} />}
                </Swap>
            </div>
            </div>
        </div>
    );
}

/** Сообщение поверх идущего видео: одна строка у нижнего края, без плашки, гаснет само */
export function CellNote({ tone, text, code }: { tone: StatusTone; text: string; code: number | null }) {
    return (
        <div className={`cs-note tone-${tone}`} role="status">
            <span className="cs-note-ico">{STATUS_ICONS[tone === 'err' ? 'warn' : 'clock']}</span>
            <span className="cs-note-line">
                <Swap k={`${text}|${code ?? ''}`} kind="line">
                    {text}
                    {code !== null && <em className="cs-code">{code}</em>}
                </Swap>
            </span>
        </div>
    );
}
