import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { EASE_OUT, reducedMotion } from '../../app/motion';

// view — просмотр; enter — разметка правки без оформления; edit — правка; leave — оформление гаснет перед просмотром
export type EditMode = 'view' | 'enter' | 'edit' | 'leave';

const FADE = 200;

// Высота, отступы и прозрачность от нуля до своих значений: строка раздвигает соседей
export function grow(element: HTMLElement, gap = 0) {
    const style = getComputedStyle(element);
    return element.animate(
        [
            { height: '0px', minHeight: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: `${-gap}px`, opacity: 0, overflow: 'hidden' },
            {
                height: `${element.offsetHeight}px`,
                minHeight: style.minHeight,
                paddingTop: style.paddingTop,
                paddingBottom: style.paddingBottom,
                marginTop: style.marginTop,
                opacity: 1,
                overflow: 'hidden',
            },
        ],
        { duration: 240, easing: EASE_OUT },
    );
}

export function shrink(element: HTMLElement, gap = 0) {
    const style = getComputedStyle(element);
    element.style.overflow = 'hidden';
    return element.animate(
        [
            {
                height: `${element.offsetHeight}px`,
                minHeight: style.minHeight,
                paddingTop: style.paddingTop,
                paddingBottom: style.paddingBottom,
                marginTop: style.marginTop,
                opacity: 1,
            },
            { height: '0px', minHeight: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: `${-gap}px`, opacity: 0 },
        ],
        { duration: 220, easing: EASE_OUT, fill: 'forwards' },
    );
}

const fade = (elements: Iterable<Element>, from: string, out = false) =>
    [...elements].map((element) =>
        element.animate(
            out
                ? [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: from }]
                : [{ opacity: 0, transform: from }, { opacity: 1, transform: 'none' }],
            { duration: FADE, easing: EASE_OUT, fill: out ? 'forwards' : 'none' },
        ),
    );

// Режим правки блока. В блоке: [data-edit-fade] — появляется и уходит, [data-edit-grow] — раздвигается и схлопывается,
// [data-edit-drop] — схлопывается при выходе, [data-view-fade] — проявляется после выхода
export function useEditMode(root: RefObject<HTMLElement | null>) {
    const [mode, setMode] = useState<EditMode>('view');
    const after = useRef<(() => void) | null>(null);
    const previous = useRef<EditMode>('view');

    useLayoutEffect(() => {
        const box = root.current;
        const was = previous.current;
        previous.current = mode;
        if (!box) return;
        const still = reducedMotion();
        if (mode === 'enter') {
            if (!still) {
                fade(box.querySelectorAll('[data-edit-fade]'), 'translateX(6px)');
                for (const element of box.querySelectorAll<HTMLElement>('[data-edit-grow]')) grow(element);
            }
            const frame = requestAnimationFrame(() => setMode('edit'));
            return () => cancelAnimationFrame(frame);
        }
        if (mode === 'leave') {
            const finish = () => {
                after.current?.();
                after.current = null;
                setMode('view');
            };
            if (still) {
                finish();
                return;
            }
            const animations = [
                ...fade(box.querySelectorAll('[data-edit-fade]'), 'translateX(6px)', true),
                ...[...box.querySelectorAll<HTMLElement>('[data-edit-grow]')].map((element) => shrink(element)),
                ...[...box.querySelectorAll<HTMLElement>('[data-edit-drop]')].map((element) => shrink(element, 6)),
            ];
            let stopped = false;
            void Promise.all([...animations.map((animation) => animation.finished), new Promise((done) => setTimeout(done, FADE))])
                .catch(() => undefined)
                .then(() => !stopped && finish());
            return () => {
                stopped = true;
            };
        }
        if (mode === 'view' && was === 'leave' && !still) fade(box.querySelectorAll('[data-view-fade]'), 'translateX(-6px)');
    }, [mode, root]);

    return {
        mode,
        // Разметка правки: поля, кнопки «Отмена» и «Сохранить»
        editing: mode !== 'view',
        // Оформление правки и доступные поля
        live: mode === 'edit',
        enter: () => setMode('enter'),
        // Выход после анимации; then — сброс черновика и прочее, что меняет разметку
        leave: (then?: () => void) => {
            after.current = then ?? null;
            setMode('leave');
        },
    };
}
