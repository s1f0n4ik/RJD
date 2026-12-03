import { PURPOSE_NAMES, PURPOSE_ORDER, dotClass, streamStatus, type Camera, type StreamInfo } from './model';
import type { StreamPurpose } from '../../types';

interface StreamRowsProps {
    camera: Camera;
    streams: StreamInfo[];
    selected: string;
    onSelect: (key: string) => void;
}

/** Назначения потока — цветными плашками, порядок всегда один. */
export function PurposeChips({ purposes }: { purposes: StreamPurpose[] }) {
    const shown = PURPOSE_ORDER.filter(p => purposes.includes(p));
    if (shown.length === 0) return <span className="st-dim">—</span>;

    return (
        <span className="purps">
            {shown.map(purpose => (
                <span key={purpose} className={`purp purp--${purpose}`}>{PURPOSE_NAMES[purpose]}</span>
            ))}
        </span>
    );
}

/**
 * Потоки открытой камеры — строками того же грида под её строкой:
 * назначения стоят под назначениями камеры, разрешение под адресом, состояние под состоянием.
 */
export function StreamRows({ camera, streams, selected, onSelect }: StreamRowsProps) {
    if (streams.length === 0) {
        return (
            <div className="streams">
                <div className="cam-sub-empty">У камеры не настроено ни одного потока.</div>
            </div>
        );
    }

    return (
        <div className="streams">
            {streams.map(stream => {
                const status = streamStatus(stream, !!camera.offline);
                const hasFrame = stream.live && stream.width > 0;
                const codec = stream.codec ? stream.codec.toUpperCase() : '—';
                return (
                    <div
                        key={stream.key}
                        className={`cam-sub${stream.key === selected ? ' is-on' : ''}`}
                        onClick={() => onSelect(stream.key)}
                    >
                        <span className="c-nm">
                            <span className="sub-n">Поток {stream.number}</span>
                            <span className="sub-ss">суб {stream.substream}</span>
                        </span>
                        <span className="cell-purp c-purp"><PurposeChips purposes={stream.purposes} /></span>
                        <span className="mono c-ip" data-tip={stream.rtsp || undefined}>
                            {hasFrame ? `${stream.width}×${stream.height}` : '—'}
                        </span>
                        <span className="mono c-dev">
                            {hasFrame && stream.fps ? `${codec} · ${Math.round(stream.fps)} к/с` : codec}
                        </span>
                        <span className="c-cnt" />
                        <span className="c-st">
                            <span className={`st st-${status.tone}`} data-tip={status.tip}>
                                <span className={`dot ${dotClass(status.tone)}`} />
                                {status.label}
                            </span>
                        </span>
                    </div>
                );
            })}
        </div>
    );
}
