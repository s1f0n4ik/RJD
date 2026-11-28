import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { EASE_OUT, reducedMotion } from '../../app/motion';

const GAP = 6;
const MARGIN = 8;

// Меню у кнопки: открывается туда, где помещается; не помещается нигде — туда, где места больше, с прокруткой внутри
export function MenuPop({
    anchor,
    align = 'start',
    role = 'menu',
    className,
    onClose,
    children,
}: {
    anchor: RefObject<HTMLElement | null>;
    align?: 'start' | 'end';
    // Панель с полями — dialog, список действий — menu
    role?: 'menu' | 'dialog';
    className?: string;
    onClose: () => void;
    children: ReactNode;
}) {
    const ref = useRef<HTMLDivElement>(null);
    // Сторона выбирается при открытии и не прыгает, пока меню открыто
    const side = useRef<'up' | 'down' | null>(null);
    const close = useRef(onClose);
    close.current = onClose;

    useLayoutEffect(() => {
        const element = ref.current;
        const box = anchor.current?.getBoundingClientRect();
        if (!element || !box) return;
        element.style.maxHeight = '';
        const height = element.scrollHeight;
        const below = window.innerHeight - box.bottom - GAP - MARGIN;
        const above = box.top - GAP - MARGIN;
        const opening = side.current === null;
        if (opening) side.current = height > below && (height <= above || above > below) ? 'up' : 'down';
        const up = side.current === 'up';
        const room = up ? above : below;
        element.style.maxHeight = height > room ? `${Math.max(120, room)}px` : '';
        element.style.top = up ? '' : `${box.bottom + GAP}px`;
        element.style.bottom = up ? `${window.innerHeight - box.top + GAP}px` : '';
        const width = element.offsetWidth;
        const left = align === 'end' ? box.right - width : box.left;
        element.style.left = `${Math.max(MARGIN, Math.min(left, window.innerWidth - width - MARGIN))}px`;
        element.classList.toggle('is-up', up);
        element.style.visibility = 'visible';
        if (opening && !reducedMotion())
            element.animate([{ opacity: 0, transform: `translateY(${up ? 6 : -6}px)` }, { opacity: 1, transform: 'none' }], {
                duration: 160,
                easing: EASE_OUT,
            });
    });

    useEffect(() => {
        const inside = (target: EventTarget | null) =>
            target instanceof Node && (!!ref.current?.contains(target) || !!anchor.current?.contains(target));
        const onDown = (event: MouseEvent) => {
            if (!inside(event.target)) close.current();
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            close.current();
            anchor.current?.focus();
        };
        const onScroll = (event: Event) => {
            if (!inside(event.target)) close.current();
        };
        const onResize = () => close.current();
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('scroll', onScroll, true);
        window.addEventListener('resize', onResize);
        return () => {
            document.removeEventListener('mousedown', onDown);
            document.removeEventListener('keydown', onKey, true);
            document.removeEventListener('scroll', onScroll, true);
            window.removeEventListener('resize', onResize);
        };
    }, [anchor]);

    return createPortal(
        <div ref={ref} className={`pf-pop${className ? ` ${className}` : ''}`} role={role} style={{ visibility: 'hidden' }}>
            {children}
        </div>,
        document.body,
    );
}
