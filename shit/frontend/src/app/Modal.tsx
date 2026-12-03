import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { HTMLAttributes } from 'react';
import { Icon } from './Icons';

// Стек открытых модалок: Esc закрывает только верхнюю, а не все сразу
const modalStack: symbol[] = [];

// Открыта ли хоть одна модалка; нужно тем, кто тоже слушает Esc
export const isModalOpen = (): boolean => modalStack.length > 0;

interface ModalProps {
    title: string;
    onClose: () => void;
    children: React.ReactNode;
    footer?: React.ReactNode;
    /** Ширина: обычная 560, mid 720, wide 940 — как в макете */
    size?: 'default' | 'mid' | 'wide';
    /** Дополнительная строка в шапке рядом с заголовком */
    head?: React.ReactNode;
    /** Дополнительный класс окна — для нестандартных размеров */
    className?: string;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export function Modal({ title, onClose, children, footer, size = 'default', head, className }: ModalProps) {
    const idRef = useRef(Symbol('modal'));
    const dialogRef = useRef<HTMLDivElement>(null);
    // Кнопка вызова запоминается при первой отрисовке — до того, как autoFocus поля внутри окна заберёт фокус
    const [opener] = useState(() => document.activeElement as HTMLElement | null);
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    const overlayRef = useRef<HTMLDivElement>(null);

    // Окно сменило другое в том же кадре (скан → мастер камеры): прежнее ещё числится в стеке, но его
    // затемнения в DOM уже нет. Затемнение не проявляется с нуля — иначе экран под ним мигает
    useLayoutEffect(() => {
        const overlay = overlayRef.current;
        if (overlay && modalStack.length > 0 && document.querySelectorAll('[data-modal-overlay]').length === 1) {
            overlay.classList.add('is-handoff');
        }
    }, []);

    // Фокус внутри окна: при открытии — на первое поле (если его не взял autoFocus), Tab по кругу, при закрытии — обратно
    useEffect(() => {
        const dialog = dialogRef.current;
        if (dialog && !dialog.contains(document.activeElement)) {
            (dialog.querySelector<HTMLElement>('input, textarea, select') ?? dialog.querySelector<HTMLElement>(FOCUSABLE))?.focus();
        }
        return () => { if (opener?.isConnected) opener.focus(); };
    }, [opener]);

    // Окно встаёт в стек один раз за открытие; актуальный onClose — через ref
    useEffect(() => {
        const id = idRef.current;
        modalStack.push(id);
        const onKey = (e: KeyboardEvent) => {
            if (modalStack[modalStack.length - 1] !== id) return;
            if (e.key === 'Escape') closeRef.current();
            if (e.key === 'Tab' && dialogRef.current) {
                const items = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null);
                if (!items.length) return;
                const first = items[0], last = items[items.length - 1];
                if (e.shiftKey && (document.activeElement === first || !dialogRef.current.contains(document.activeElement))) {
                    last.focus();
                    e.preventDefault();
                } else if (!e.shiftKey && (document.activeElement === last || !dialogRef.current.contains(document.activeElement))) {
                    first.focus();
                    e.preventDefault();
                }
            }
        };
        document.addEventListener('keydown', onKey);
        return () => {
            const i = modalStack.indexOf(id);
            if (i >= 0) modalStack.splice(i, 1);
            document.removeEventListener('keydown', onKey);
        };
    }, []);

    const sizeClass = size === 'wide' ? ' modal--wide' : size === 'mid' ? ' modal--mid' : '';

    return (
        <div
            ref={overlayRef}
            className="overlay"
            data-modal-overlay
            onMouseDown={e => {
                if (e.target === e.currentTarget) closeRef.current();
            }}
        >
            <div ref={dialogRef} className={`modal${sizeClass}${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-label={title}>
                <div className="modal-h">
                    <h3>{title}</h3>
                    {head}
                    <button className="x" onClick={onClose} aria-label="Закрыть">
                        <Icon name="x" size={15} />
                    </button>
                </div>
                {children}
                {footer && <div className="modal-f">{footer}</div>}
            </div>
        </div>
    );
}

interface SwitchProps {
    on: boolean;
    onToggle: (next: boolean) => void;
    children: React.ReactNode;
    disabled?: boolean;
}

export function Switch({ on, onToggle, children, disabled }: SwitchProps) {
    return (
        <button
            type="button"
            role="switch"
            aria-checked={on}
            className={`sw${on ? ' is-on' : ''}`}
            style={disabled ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
            onClick={() => !disabled && onToggle(!on)}
        >
            <i />
            {children}
        </button>
    );
}

// Сегменты: подложка выбранной кнопки переезжает к новой
export function Seg({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
    const ref = useRef<HTMLDivElement>(null);
    const pillRef = useRef<HTMLElement>(null);

    useLayoutEffect(() => {
        const root = ref.current;
        const pill = pillRef.current;
        if (!root || !pill) return;
        let placed = false;
        const place = () => {
            const on = root.querySelector<HTMLElement>(':scope > button.is-on');
            if (!on) {
                pill.style.opacity = '0';
                return;
            }
            if (!placed) pill.style.transition = 'none';
            pill.style.opacity = '1';
            pill.style.width = `${on.offsetWidth}px`;
            pill.style.height = `${on.offsetHeight}px`;
            pill.style.borderRadius = getComputedStyle(on).borderRadius;
            pill.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
            if (!placed) {
                void pill.offsetWidth;
                pill.style.transition = '';
                placed = true;
            }
        };
        place();
        const mo = new MutationObserver(place);
        mo.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
        const ro = new ResizeObserver(place);
        ro.observe(root);
        return () => {
            mo.disconnect();
            ro.disconnect();
        };
    }, []);

    return (
        <div ref={ref} className={`seg${className ? ` ${className}` : ''}`} {...rest}>
            <i className="seg-pill" ref={pillRef} aria-hidden="true" />
            {children}
        </div>
    );
}
