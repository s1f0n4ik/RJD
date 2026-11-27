/**
 * Что показать в ячейке, пока видео не идёт. Одна точка правды для плееров, ячеек 360,
 * предпросмотра камеры и статичных сообщений стены: плашек больше нет, у ячейки одно
 * состояние — значок с кольцом и одна строка.
 *
 * Тон: acc — идёт подключение, info — ожидание (не отказ), warn — повтор или потеря
 * сигнала, err — отказ, off — на связи нет или не настроено.
 * Все тексты русские; английское и служебное из устройства сюда не доходит (ruText).
 */

import { faultLabel, isTransient, ruText, type ErrorInfo, type StreamFault } from '../../components/webrtc/error-codes';
import type { PlayerStatus } from '../../components/webrtc/useWebRTCPlayer';

export type StatusTone = 'acc' | 'info' | 'warn' | 'err' | 'off';

export type StatusIconName =
    | 'signal' | 'link' | 'frame' | 'cam' | 'lock' | 'nowifi' | 'warn' | 'clock'
    | 'device' | 'layers' | 'tune' | 'retry' | 'power';

export interface StatusView {
    tone: StatusTone;
    icon: StatusIconName;
    text: string;
    /** Код ошибки: остаётся серым в конце строки */
    code?: number | null;
    /** Мелкое пояснение в конце строки, например «попытка 2» */
    suffix?: string;
    /** Отсчёт с этого момента (мс), для «нет сигнала» и «устройство не отвечает» */
    since?: number;
    /** Идёт подключение или ожидание: кольцо непрерывно движется. Без флага кольцо неподвижно */
    busy?: boolean;
    /** Заполнение неподвижного кольца, 0…1 */
    progress?: number;
    /** Кольцо убывает за ms до следующей попытки; at — когда пауза началась */
    drain?: { at: number; ms: number };
    /** Полная причина для подсказки */
    title?: string;
}

export interface PlayerStatusInput {
    status: PlayerStatus;
    error: ErrorInfo | null;
    attempt: number;
    lostAt: number | null;
    retry: { at: number; ms: number } | null;
    accepted: boolean;
    /** Устройство молчит с этого момента; null — на связи */
    offlineSince?: number | null;
    /** Причина отказа потока из состояния платы */
    fault?: StreamFault | null;
}

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// Значок по коду причины
function iconForCode(code: number | null): StatusIconName {
    if (code === null) return 'warn';
    if (code === 3003) return 'lock';
    if (code === 3008) return 'device';
    if ([3001, 3004, 3007, 1001, 1003].includes(code)) return 'nowifi';
    if ([5001, 5002, 5003].includes(code)) return 'layers';
    if (Math.floor(code / 1000) === 4) return 'tune';
    return 'warn';
}

function toneForError(error: ErrorInfo): StatusTone {
    if (error.code !== null && [5001, 5002, 5003].includes(error.code)) return 'off';
    if (error.code === null || error.kind === 'transport' || error.kind === 'session') return 'warn';
    return 'err';
}

// Короткая подпись причины: у отказов потока она есть по коду, у остальных — сам текст
function reasonText(error: ErrorInfo): string {
    // «Ошибка 3333» уже несёт код: он выводится отдельно, повторять его в тексте незачем
    if (error.code !== null && error.text === `Ошибка ${error.code}`) return 'Ошибка';
    return capitalize(faultLabel(error.code) ?? ruText(error.text, 'Ошибка связи'));
}

export function faultView(fault: StreamFault): StatusView {
    return {
        tone: 'err',
        icon: iconForCode(fault.code),
        text: fault.label === `ошибка ${fault.code}` ? 'Ошибка' : capitalize(ruText(fault.label, 'Ошибка потока')),
        code: fault.code,
        progress: 1,
        title: ruText(fault.text, '') || undefined,
    };
}

const STEPS: Record<'signaling' | 'request' | 'frame', StatusView> = {
    signaling: { tone: 'acc', icon: 'signal', text: 'Сигналинг…', busy: true },
    request: { tone: 'acc', icon: 'link', text: 'Соединение…', busy: true },
    frame: { tone: 'acc', icon: 'frame', text: 'Ждём первый кадр…', busy: true },
};

/** Состояние ячейки, пока кадр не идёт. Порядок проверок — от «причина точно известна» к шагам подключения */
export function playerStatusView(input: PlayerStatusInput): StatusView {
    const { status, error, attempt, lostAt, retry, accepted, offlineSince = null, fault = null } = input;

    if (offlineSince !== null) {
        return { tone: 'off', icon: 'device', text: 'Устройство не отвечает', since: offlineSince, progress: 0, title: 'Плата с камерой не на связи' };
    }
    if (fault) return faultView(fault);

    // Ожидание — не отказ: говорим, чего ждём, без попыток и красного
    if (error && isTransient(error.code)) {
        return {
            tone: 'info',
            icon: error.code === 4003 ? 'tune' : 'clock',
            text: `${ruText(error.text, 'Ждём камеру')}…`,
            code: error.code,
            busy: true,
        };
    }

    const waiting = status === 'reconnecting' && retry !== null;
    const reasonTitle = error ? ruText(error.text, '') || undefined : undefined;

    // Кадр был и пропал: показываем потерю, пока идёт пауза до повтора
    if (lostAt !== null && waiting) {
        return { tone: 'warn', icon: 'warn', text: 'Нет сигнала', since: lostAt, drain: retry!, title: reasonTitle };
    }

    // Причина известна: показываем её, а до повтора кольцо убывает
    if (error && waiting) {
        return {
            tone: toneForError(error),
            icon: iconForCode(error.code),
            text: reasonText(error),
            code: error.code,
            suffix: attempt > 1 ? `попытка ${attempt}` : undefined,
            drain: retry!,
            title: reasonTitle,
        };
    }

    if (status === 'streaming') return STEPS.frame;

    // Повторная попытка уже идёт: те же шаги, что и при первом подключении
    if (accepted) return STEPS.frame;
    if (status === 'connecting') return STEPS.signaling;
    if (status === 'signaling' || status === 'reconnecting') {
        if (status === 'reconnecting' && !retry && !error) {
            return { tone: 'warn', icon: 'retry', text: 'Переподключение', suffix: attempt > 1 ? `попытка ${attempt}` : undefined, busy: true };
        }
        return STEPS.request;
    }
    return STEPS.signaling;
}

/** Статичные сообщения ячейки стены: этого плеера нет и не будет */
export const STATIC_STATUS = {
    removed: (id: string): StatusView => ({ tone: 'off', icon: 'cam', text: 'Источник удалён', title: id }),
    moduleOff: { tone: 'off', icon: 'power', text: 'Модуль не запущен' } as StatusView,
    noStream: { tone: 'off', icon: 'layers', text: 'Нет потока для просмотра', code: 5001, progress: 0, title: 'У камеры нет потока с назначением «просмотр»' } as StatusView,
};
