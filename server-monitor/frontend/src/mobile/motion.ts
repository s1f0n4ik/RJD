import { reducedMotion, EASE_OUT } from '@rjd/app/motion';
import { flushSync } from 'react-dom';
import type { NavigateFunction } from 'react-router-dom';

let paging: ReturnType<typeof document.startViewTransition> | null = null;
export function turnPage(event: React.MouseEvent, from: string, to: string, navigate: NavigateFunction) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
    const direction = Math.sign(tabIndex(to) - tabIndex(from));
    paging?.skipTransition();
    if (!direction || reducedMotion()) return;
    event.preventDefault();
    const root = document.documentElement;
    root.dataset.paging = direction > 0 ? 'next' : 'prev';
    const move = () => flushSync(() => navigate(to));
    if (!document.startViewTransition) {
        move();
        delete root.dataset.paging;
        return;
    }
    const transition = document.startViewTransition(move);
    paging = transition;
    transition.finished.finally(() => {
        if (paging !== transition) return;
        paging = null;
        delete root.dataset.paging;
    });
}

// Порядок соответствует вкладкам внизу экрана. В карточку углубляемся вправо.
const tabs = ['machines', 'map', 'detections', 'requests'];
export function tabIndex(path: string) {
    const index = tabs.indexOf(path.split('/')[1]);
    return index < 0 ? 4 : index;
}
export function enterScreen(el: Element, from: string, to: string) {
    if (!matchMedia('(max-width:800px)').matches) return false;
    if (reducedMotion()) return true;
    const page = document.documentElement.dataset.paging;
    if (page) {
        if (!document.startViewTransition)
            el.animate([{ transform: `translateX(${page === 'next' ? 100 : -100}%)` }, { transform: 'none' }], {
                duration: 310,
                easing: EASE_OUT,
            });
        return true;
    }
    const direction = Math.sign(tabIndex(to) - tabIndex(from)) || Math.sign(to.split('/').length - from.split('/').length);
    el.animate(
        [
            { opacity: 0.35, transform: direction ? `translateX(${direction * 22}px)` : 'translateY(10px)' },
            { opacity: 1, transform: 'none' },
        ],
        { duration: 235, easing: EASE_OUT }
    );
    return true;
}

// Сохраняем фокус и блокировку фона до конца выхода панели.
export function dismiss(el: Element | null | undefined, close: () => void) {
    if (!el || reducedMotion() || !el.getAnimations) return close();
    if (el.classList.contains('leaving')) return;
    el.classList.add('leaving');
    const animations = el
        .getAnimations({ subtree: true })
        .filter((a) => 'animationName' in a && String(a.animationName).startsWith('leave-'));
    Promise.allSettled(animations.map((a) => a.finished)).then(() => {
        if (!el.isConnected) return;
        el.classList.remove('leaving');
        close();
    });
}
