// Карточка машины на телефоне: загрузка и сохранение — как «Изменить» в профиле на рабочем месте
import { useCallback, useEffect, useState } from 'react';
import { useToast } from '../app/Toast';
import { refreshDeviceClock } from '../app/useDeviceClock';
import { LibraryRequestError, libraryApi, type MachineCard } from '../screens/configurations/library-api';

// Причина отказа по коду ответа мастера; английский текст сервера не показывается
const failureText = (failure: unknown) => {
    if (!(failure instanceof LibraryRequestError)) return 'нет связи с мастером';
    if (failure.status === 401 || failure.status === 403) return 'недостаточно прав';
    if (failure.status === 400 || failure.status === 422) return 'мастер не принял данные';
    if (failure.status >= 500) return 'сбой на мастере, повторите позже';
    return 'ошибка запроса';
};

export function useMachineCard() {
    // undefined — ещё грузится, null — мастер не отдал карточку
    const [card, setCard] = useState<MachineCard | null | undefined>(undefined);
    const toast = useToast();

    useEffect(() => {
        let alive = true;
        libraryApi.card()
            .then(next => { if (alive) setCard(next); })
            .catch(() => { if (alive) setCard(null); });
        return () => {
            alive = false;
        };
    }, []);

    // Пояс уходит в шлюз сразу; под сервером парка правка типа, номера или IMEI — запрос серверу (ADR 0009)
    const save = useCallback(async (next: MachineCard) => {
        try {
            const result = await libraryApi.saveCard(next);
            setCard(result.card);
            void refreshDeviceClock();
            const requested = result.card.remote?.request && (['series', 'serial', 'imei'] as const).some(key => next[key] !== result.card[key]);
            toast(
                result.application_error ? 'Карточка сохранена; пояс не применён' : requested ? 'Правка отправлена на сервер парка' : 'Карточка машины сохранена',
                result.application_error || (requested ? 'До ответа сервера действует прежнее значение' : 'Общая для всех профилей машины'),
                result.application_error ? 'err' : 'ok',
            );
            return true;
        } catch (failure) {
            toast('Не удалось сохранить карточку', failureText(failure), 'err');
            return false;
        }
    }, [toast]);

    return { card, save };
}
