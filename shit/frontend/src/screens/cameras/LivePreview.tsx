import { useEffect, type CSSProperties, type ReactNode } from 'react';
import { useWebRTCPlayer, type PlayerStats } from '../../components/webrtc/useWebRTCPlayer';
import { CellStatus } from '../live/CellStatus';
import { playerStatusView } from '../live/cellStatusModel';

interface LivePreviewProps {
    cameraId: string;
    /** Ключ потока камеры; пусто — сервер сам возьмёт первый смотрибельный */
    stream?: string;
    signalingUrl: string;
    /** Подпись поверх кадра — например номер канала */
    caption?: ReactNode;
    style?: CSSProperties;
    /** Показатели сессии раз в секунду; без обработчика сбор выключен */
    onStats?: (stats: PlayerStats | null) => void;
}

/** Предпросмотр потока: видео на всю плитку, без панелей и наложений. */
export function LivePreview({ cameraId, stream, signalingUrl, caption, style, onStats }: LivePreviewProps) {
    const { status, errorInfo, attempt, lostAt, retry, accepted, videoRef, stats } = useWebRTCPlayer({ cameraId, stream, signalingUrl, collectStats: !!onStats });

    useEffect(() => { onStats?.(stats); }, [stats, onStats]);

    return (
        <div className="cam-preview" style={style}>
            <video ref={videoRef} autoPlay muted playsInline />
            {status !== 'streaming' && (
                <CellStatus
                    view={playerStatusView({ status, error: errorInfo, attempt, lostAt, retry, accepted })}
                />
            )}
            {caption && status === 'streaming' && <span className="cap">{caption}</span>}
        </div>
    );
}
