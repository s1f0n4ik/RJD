import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useWebRTCPlayer } from '../../components/webrtc/useWebRTCPlayer';
import { clamp } from './stream-geometry';

/** Масштаб кадра: k ≥ 1 и центр видимой части в долях кадра */
export interface View { k: number; cx: number; cy: number }
export const FIT_VIEW: View = { k: 1, cx: 0.5, cy: 0.5 };
export const MAX_ZOOM = 8;

// Масштаб в пределах; кадр всегда закрывает коробку
const fitView = ({ k, cx, cy }: View): View => {
    const kk = clamp(k, 1, MAX_ZOOM), half = 0.5 / kk;
    return { k: kk, cx: clamp(cx, half, 1 - half), cy: clamp(cy, half, 1 - half) };
};

/** Масштаб в f раз; точка (fx, fy) коробки, в долях, остаётся под указателем */
export const zoomView = (v: View, f: number, fx = 0.5, fy = 0.5): View => {
    const k = clamp(v.k * f, 1, MAX_ZOOM);
    const px = v.cx + (fx - 0.5) / v.k, py = v.cy + (fy - 0.5) / v.k;
    return fitView({ k, cx: px - (fx - 0.5) / k, cy: py - (fy - 0.5) / k });
};

const typing = (e: KeyboardEvent) => !!(e.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable="true"]');

interface VideoBoxProps {
    cameraId: string;
    stream?: string;
    signalingUrl: string;
    /** Пропорция коробки; видео растягивается в неё, поэтому доли кадра совпадают с долями коробки */
    aspect: number;
    enabled?: boolean;
    /** Масштаб кадра вместе с разметкой; без onView кадр не масштабируется */
    view?: View;
    onView?: (v: View) => void;
    /** Колесо масштабирует и без Ctrl */
    wheelZoom?: boolean;
    /** Слой разметки поверх видео; получает экранный размер кадра с учётом масштаба */
    children?: (size: { w: number; h: number }) => ReactNode;
}

/** Видео, вписанное в сцену с заданной пропорцией, и слой разметки поверх.
 *  С onView: Ctrl+колесо — масштаб у указателя; средняя кнопка, Shift или пробел с левой — сдвиг, курсор — кулак */
export function VideoBox({ cameraId, stream, signalingUrl, aspect, enabled = true, view = FIT_VIEW, onView, wheelZoom = false, children }: VideoBoxProps) {
    const hostRef = useRef<HTMLDivElement>(null);
    const boxRef = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState<{ w: number; h: number } | null>(null);
    const { status, errorInfo, videoRef } = useWebRTCPlayer({ cameraId, stream, signalingUrl, enabled });
    const zoomable = !!onView;
    // Зажат пробел или Shift — курсор-ладонь; сдвиг идёт — кулак
    const [panKey, setPanKey] = useState(false);
    const [panning, setPanning] = useState(false);
    const pan = useRef<{ x: number; y: number; from: View } | null>(null);
    const hover = useRef(false);
    // Нативные обработчики читают свежие значения
    const live = useRef({ view, onView, wheelZoom });
    live.current = { view, onView, wheelZoom };

    useLayoutEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        const fit = () => {
            const W = host.clientWidth, H = host.clientHeight;
            if (!W || !H || !aspect) return;
            const w = Math.min(W, H * aspect);
            setSize({ w: Math.floor(w), h: Math.floor(w / aspect) });
        };
        fit();
        const ro = new ResizeObserver(fit);
        ro.observe(host);
        return () => ro.disconnect();
    }, [aspect]);

    // Колесо вешается нативно: React-обработчик пассивный. Разметка получает колесо первой и может забрать его себе
    useEffect(() => {
        const host = hostRef.current;
        if (!host || !zoomable) return;
        const fn = (e: WheelEvent) => {
            const { view: v, onView: set, wheelZoom: plain } = live.current;
            const box = boxRef.current;
            if (!set || !box || e.defaultPrevented || !(e.ctrlKey || plain)) return;
            e.preventDefault();
            const r = box.getBoundingClientRect();
            const f = Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.002));
            set(zoomView(v, f, clamp((e.clientX - r.left) / r.width, 0, 1), clamp((e.clientY - r.top) / r.height, 0, 1)));
        };
        host.addEventListener('wheel', fn, { passive: false });
        return () => host.removeEventListener('wheel', fn);
    }, [zoomable]);

    // Пробел или Shift — режим сдвига; пробел над кадром странице и кнопкам не достаётся
    useEffect(() => {
        if (!zoomable) return;
        const down = (e: KeyboardEvent) => {
            if (e.key === 'Shift') { setPanKey(true); return; }
            if (e.code !== 'Space' || !hover.current || typing(e)) return;
            e.preventDefault();
            setPanKey(true);
        };
        const up = (e: KeyboardEvent) => {
            if (e.key !== 'Shift' && e.code !== 'Space') return;
            if (e.code === 'Space' && hover.current && !typing(e)) e.preventDefault();
            setPanKey(false);
        };
        // Клавишу отпустили в другом окне
        const blur = () => setPanKey(false);
        window.addEventListener('keydown', down);
        window.addEventListener('keyup', up);
        window.addEventListener('blur', blur);
        return () => {
            window.removeEventListener('keydown', down);
            window.removeEventListener('keyup', up);
            window.removeEventListener('blur', blur);
        };
    }, [zoomable]);

    // Захват до разметки: при сдвиге щелчок до неё не доходит
    const onPanDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!onView || view.k <= 1 || !(e.button === 1 || (e.button === 0 && (panKey || e.shiftKey)))) return;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        pan.current = { x: e.clientX, y: e.clientY, from: view };
        setPanning(true);
    };
    const onPanMove = (e: React.PointerEvent<HTMLDivElement>) => {
        const p = pan.current;
        if (!p || !onView || !size) return;
        onView(fitView({ k: p.from.k, cx: p.from.cx - (e.clientX - p.x) / (size.w * p.from.k), cy: p.from.cy - (e.clientY - p.y) / (size.h * p.from.k) }));
    };
    const onPanUp = () => {
        if (!pan.current) return;
        pan.current = null;
        setPanning(false);
    };

    const k = size ? view.k : 1;
    const layer = size && k > 1 ? { transform: `translate(${size.w * (0.5 - view.cx * k)}px, ${size.h * (0.5 - view.cy * k)}px) scale(${k})` } : undefined;
    const cls = `vbox-host${panKey && k > 1 ? ' is-pan' : ''}${panning ? ' is-panning' : ''}`;

    return (
        <div className={cls} ref={hostRef}
            onPointerDownCapture={zoomable ? onPanDown : undefined} onPointerMove={zoomable ? onPanMove : undefined}
            onPointerUp={zoomable ? onPanUp : undefined} onPointerCancel={zoomable ? onPanUp : undefined}
            // Средняя кнопка без автопрокрутки
            onMouseDown={zoomable ? e => { if (e.button === 1) e.preventDefault(); } : undefined}
            onPointerEnter={() => { hover.current = true; }} onPointerLeave={() => { hover.current = false; }}>
            {size && (
                <div className="vbox" ref={boxRef} style={{ width: size.w, height: size.h }}>
                    {/* Видео и разметка масштабируются одним слоем */}
                    <div className="vbox-z" style={layer}>
                        <video ref={videoRef} autoPlay muted playsInline />
                        {status !== 'streaming' && (
                            <div className="vbox-state">
                                <span className="spin" />
                                {status === 'connecting' || status === 'signaling' ? 'подключение…' : 'переподключение…'}
                                {errorInfo && <span className="why">{errorInfo.text}{errorInfo.code !== null && <i> · {errorInfo.code}</i>}</span>}
                            </div>
                        )}
                        {children?.({ w: size.w * k, h: size.h * k })}
                    </div>
                </div>
            )}
        </div>
    );
}
