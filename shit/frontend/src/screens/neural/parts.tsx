import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from '../../app/Icons';
import { EASE_OUT, reducedMotion } from '../../app/motion';
import type { Device } from '../../services/devices';

const FOLD_MS = 220;

/** Блок раскрывается по высоте при появлении и сворачивается перед уходом; содержимое живёт, пока видно */
export function Fold({ open, children, className = '' }: { open: boolean; children: React.ReactNode; className?: string }) {
    const ref = useRef<HTMLDivElement>(null);
    const [mounted, setMounted] = useState(open);
    const [shown, setShown] = useState(open);

    // Содержимое легло свёрнутым — пересчёт раскладки фиксирует 0fr, затем раскрываем
    useLayoutEffect(() => {
        if (!open) return;
        if (!mounted) { setMounted(true); return; }
        if (!shown) {
            void ref.current?.offsetHeight;
            setShown(true);
        }
    }, [open, mounted, shown]);

    useEffect(() => {
        if (open) return undefined;
        setShown(false);
        if (reducedMotion()) {
            setMounted(false);
            return undefined;
        }
        const timer = window.setTimeout(() => setMounted(false), FOLD_MS + 20);
        return () => clearTimeout(timer);
    }, [open]);

    if (!mounted && !open) return null;
    return <div ref={ref} className={`nv-fold${shown ? ' is-open' : ''}${className ? ` ${className}` : ''}`}><div>{children}</div></div>;
}

/** Карточки сетки с data-flip доезжают до нового места, когда меняется их набор (signature) */
export function useFlip(root: RefObject<HTMLElement | null>, signature: string) {
    const places = useRef(new Map<string, { x: number; y: number }>());
    useLayoutEffect(() => {
        const el = root.current;
        if (!el) return;
        const next = new Map<string, { x: number; y: number }>();
        for (const node of el.querySelectorAll<HTMLElement>('[data-flip]')) {
            const key = node.dataset.flip!;
            const at = { x: node.offsetLeft, y: node.offsetTop };
            next.set(key, at);
            const was = places.current.get(key);
            if (!was || reducedMotion() || (was.x === at.x && was.y === at.y)) continue;
            node.animate([{ transform: `translate(${was.x - at.x}px, ${was.y - at.y}px)` }, { transform: 'none' }], { duration: 320, easing: EASE_OUT });
        }
        places.current = next;
    }, [root, signature]);
}

/** Строка «Устройство ┄┄ имя». В сети — только имя; не в сети — красная точка, подсказка при наведении */
export function DeviceLine({ id, device }: { id: string; device: Device | undefined }) {
    const off = device?.status !== 'online';
    const name = device?.name || id;
    return (
        <span className={`nv-dev${off ? ' is-off' : ''}`}>
            <span className="nv-dev-k"><Icon name="dev" size={13} />Устройство</span>
            <i className="nv-dev-fill" />
            {off ? (
                <span className="nv-dev-name" data-tip={device ? 'Устройство не в сети' : 'Устройства нет в списке'} tabIndex={0}>
                    <i className="dot err" /><b>{name}</b>
                </span>
            ) : <b>{name}</b>}
        </span>
    );
}

/** Ядер NPU у платы; неизвестно — потолок глубины */
export const npuCores = (device: Device | undefined): number => device?.telemetry?.platform?.npu_cores || 3;
