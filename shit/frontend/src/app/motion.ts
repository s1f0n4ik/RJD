import { useEffect, useLayoutEffect, useRef } from 'react';

// Кривые плавности для animate(): те же, что --ease-out и --ease-in в tokens.css
export const EASE_OUT = 'cubic-bezier(.2,.8,.2,1)';
export const EASE_IN = 'cubic-bezier(.4,0,1,1)';

// Пользователь попросил систему убрать движение
export const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Сводный счётчик вспыхивает один раз при смене значения; первое значение не мигает
export function useFlash<T extends HTMLElement>(value: unknown, tone: '' | 'warn' | 'bad' = '') {
    const ref = useRef<T>(null);
    const prev = useRef(value);
    useEffect(() => {
        if (Object.is(prev.current, value)) return;
        prev.current = value;
        const el = ref.current;
        if (!el) return;
        el.classList.remove('flash');
        void el.offsetWidth;
        el.dataset.flash = tone;
        el.classList.add('flash');
    }, [value, tone]);
    return ref;
}

// Числа в тексте с десятичной запятой
const NUMBERS = /\d+(?:,\d+)?/g;
const TWEEN_MS = 700;

const parseNumber = (text: string) => Number(text.replace(',', '.'));
const formatNumber = (value: number, digits: number) => value.toFixed(digits).replace('.', ',');

// Текст элемента меняется плавно: числа перетекают к новым, если остальной текст тот же. Элемент рендерится пустым
export function useTweenText<T extends HTMLElement>(text: string) {
    const ref = useRef<T>(null);
    const shown = useRef<string | null>(null);

    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return undefined;
        const from = shown.current;
        shown.current = text;
        const shape = (value: string) => value.replace(NUMBERS, '#');
        if (from === null || from === text || shape(from) !== shape(text) || reducedMotion()) {
            el.textContent = text;
            return undefined;
        }

        const starts = (from.match(NUMBERS) ?? []).map(parseNumber);
        const targets = text.match(NUMBERS) ?? [];
        const ends = targets.map(parseNumber);
        const digits = targets.map(target => target.split(',')[1]?.length ?? 0);
        const pieces = text.split(NUMBERS);
        const begin = performance.now();
        let raf = 0;
        const step = () => {
            const p = Math.min(1, (performance.now() - begin) / TWEEN_MS);
            const k = 1 - (1 - p) ** 3;
            el.textContent = pieces.reduce((out, piece, i) =>
                out + piece + (i < ends.length ? formatNumber(starts[i] + (ends[i] - starts[i]) * k, digits[i]) : ''), '');
            if (p < 1) raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
        // Итог — и по таймеру: кадры фоновой вкладки могут не прийти
        const done = window.setTimeout(() => { cancelAnimationFrame(raf); el.textContent = text; }, TWEEN_MS + 40);
        return () => {
            cancelAnimationFrame(raf);
            clearTimeout(done);
            el.textContent = text;
        };
    }, [text]);

    return ref;
}
