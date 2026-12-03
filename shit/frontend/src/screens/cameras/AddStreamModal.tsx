import { useState } from 'react';
import { Icon } from '../../app/Icons';
import { Modal } from '../../app/Modal';
import { useStreamSweep, type FoundStream, type ProbeConnection } from './stream-sweep';

export type { FoundStream, ProbeConnection } from './stream-sweep';

interface AddStreamModalProps {
    deviceId: string;
    connection: ProbeConnection;
    /** Уже заведённые субпотоки: показываются в списке отмеченными, не опрашиваются */
    existing: FoundStream[];
    onPick: (found: FoundStream[]) => void;
    onClose: () => void;
}

const plural = (n: number) => (n % 10 === 1 && n % 100 !== 11 ? 'поток' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'потока' : 'потоков');

/** Опрос камеры и выбор субпотоков: последовательно по всем свободным номерам, добавляются сразу несколько. */
export function AddStreamModal({ deviceId, connection, existing, onPick, onClose }: AddStreamModalProps) {
    const [picked, setPicked] = useState<number[]>([]);
    const used = existing.map(s => s.substream);
    // Найденное сразу отмечено
    const { found, current, error, done, checked, total, stop } = useStreamSweep({
        deviceId,
        connection,
        skip: used,
        runKey: `${deviceId}|${used.join(',')}`,
        onFound: f => setPicked(prev => (prev.includes(f.substream) ? prev : [...prev, f.substream])),
    });

    const toggle = (substream: number) =>
        setPicked(prev => (prev.includes(substream) ? prev.filter(n => n !== substream) : [...prev, substream]));

    const submit = () => {
        const chosen = found.filter(f => picked.includes(f.substream));
        if (chosen.length) onPick(chosen);
    };

    // Заведённые и найденные — один список по номеру субпотока
    const rows = [
        ...existing.map(item => ({ item, added: true })),
        ...found.map(item => ({ item, added: false })),
    ].sort((a, b) => a.item.substream - b.item.substream);

    return (
        <Modal
            title="Добавить поток"
            onClose={onClose}
            footer={
                <>
                    <button className="btn btn--ghost" onClick={onClose}>Закрыть</button>
                    <span className="spacer" />
                    {!done && (
                        <button className="btn" onClick={stop}>Остановить</button>
                    )}
                    <button className="btn btn--acc" disabled={picked.length === 0} onClick={submit}>
                        {picked.length ? `Добавить ${picked.length} ${plural(picked.length)}` : 'Добавить'}
                    </button>
                </>
            }
        >
            <div className="modal-b">
                <div className="probe-head">
                    {done ? (
                        <span className="hint" style={{ margin: 0 }}>
                            {found.length > 0
                                ? `Опрос завершён, найдено новых субпотоков: ${found.length}`
                                : 'Опрос завершён, свободных субпотоков не нашлось'}
                        </span>
                    ) : (
                        <span className="hint" style={{ margin: 0 }}>
                            <span className="spin" />
                            Проверяем субпоток {current} — {checked} из {total}
                        </span>
                    )}
                </div>

                {error && (
                    <div className="banner is-err" style={{ marginBottom: 12 }}>
                        <Icon name="warn" size={15} />
                        <span>{error}</span>
                    </div>
                )}

                {rows.length > 0 && (
                    <div className="probe-list">
                        {rows.map(({ item, added }) => (
                            <label
                                key={item.substream}
                                className={`probe-row${added ? ' is-added' : picked.includes(item.substream) ? ' is-on' : ''}`}
                            >
                                <input
                                    type="checkbox"
                                    checked={added || picked.includes(item.substream)}
                                    disabled={added}
                                    onChange={() => toggle(item.substream)}
                                />
                                <span className="who">
                                    <b>Субпоток {item.substream} — {item.width > 0 ? `${item.width}×${item.height}` : 'разрешение неизвестно'}</b>
                                    <span className="sub">
                                        <span>Кодек {item.codec ? item.codec.toUpperCase() : 'не определён'}</span>
                                        {Boolean(item.fps) && <span>{item.fps} кадров/с</span>}
                                        {added && <span>уже в камере</span>}
                                    </span>
                                </span>
                            </label>
                        ))}
                    </div>
                )}

                {found.length === 0 && !error && (
                    <p className="hint" style={{ marginTop: 12 }}>
                        Показываются только те субпотоки, с которых реально пошло видео.
                    </p>
                )}
            </div>
        </Modal>
    );
}
