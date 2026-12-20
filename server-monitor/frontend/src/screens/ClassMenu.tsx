import { useEffect, useRef, useState } from 'react';
import { Icon } from '@rjd/app/Icons';
export function ClassMenu({ value, options, select }: { value: string; options: string[]; select: (c: string) => void }) {
    const [open, setOpen] = useState(false),
        [q, setQ] = useState('');
    const root = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const close = (e: PointerEvent) => {
            if (!root.current?.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener('pointerdown', close);
        return () => document.removeEventListener('pointerdown', close);
    }, []);
    const list = options.filter((c) => c.toLowerCase().includes(q.trim().toLowerCase()));
    function choose(c: string) {
        select(c);
        setOpen(false);
        root.current?.querySelector('button')?.focus();
    }
    return (
        <div
            ref={root}
            className="classes"
            onKeyDown={(e) => {
                if (e.key === 'Escape') setOpen(false);
            }}
        >
            <button
                className={'btn ' + (value ? 'btn--acc-dim' : '')}
                aria-expanded={open}
                onClick={() => {
                    setQ('');
                    setOpen(!open);
                }}
            >
                <span>{value || 'Все классы'}</span>
                <Icon name="chev" size={14} />
            </button>
            {open && (
                <div className="classmenu">
                    <input
                        className="inp"
                        autoFocus
                        placeholder="Найти класс"
                        value={q}
                        onChange={(e) => setQ(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && list.length) choose(list[0]);
                        }}
                    />
                    <div>
                        {['', ...list].map((c) => (
                            <button key={c} aria-pressed={value === c} onClick={() => choose(c)}>
                                {c || 'Все классы'}
                                {value === c ? ' ✓' : ''}
                            </button>
                        ))}
                        {!list.length && <p>Класс не найден</p>}
                    </div>
                </div>
            )}
        </div>
    );
}
