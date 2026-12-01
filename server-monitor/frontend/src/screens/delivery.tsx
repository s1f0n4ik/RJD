// Обновления и профили (B6): каталог сервера, ход доставки на машину, подтверждение установки и применения
import { useState } from 'react';
import { Modal } from '@rjd/app/Modal';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError } from '../api';
import { useFleet } from '../fleet';
import { deliveryText, isProgress, percent, shortVer, type Catalog, type Machine, type ProfileDelivery, type ReleaseDelivery } from '../model';
import { useAlive, useSerialLoad } from './parts';

// Каталог перечитывается с каждым обновлением парка (события сервера) и по своему поводу (загрузка, удаление)
export function useCatalog(trigger: unknown) {
    return useSerialLoad('catalog', () => api<Catalog>('/releases'), trigger);
}

// Ответы сервера на загрузку и команды — по-русски
const ERRORS: Record<string, string> = {
    'This file is already uploaded': 'Этот файл уже загружен',
    'Machine is offline': 'Машина не на связи',
    'Installation from the server is not allowed on the machine': 'На машине установка с сервера запрещена',
    'The current release is not delivered to the machine': 'Текущий релиз ещё не доставлен на машину',
    'The profile is not delivered to the machine': 'Профиль ещё не доставлен на машину',
    'Profile not found': 'Профиля уже нет на сервере',
    'The release changed: confirm again': 'Текущий релиз или файл для машины сменился — подтвердите установку заново',
    'The profile changed: confirm again': 'Профиль машины сменился — подтвердите применение заново',
    'Machine connection is closed': 'Связь с машиной оборвалась, команда не ушла',
    'Machine not found': 'Карточку удалили',
    'Profile file format 2 expected': 'Нужен файл профиля формата 2 — выгрузка с экрана «Конфигурации» машины',
    'Content-Length is required': 'Браузер не сообщил размер файла',
    // C4: режим, ревизии, потолок, «Заменить веса», конфликт
    'The profile conflicts with changes on the machine': 'Ревизия расходится с правками на машине: профиль меняют в приложении машины',
    'Profile revision not found': 'Такой ревизии уже нет на сервере',
    'Unknown profile mode': 'Неизвестный режим профилей',
    'System version is invalid': 'Версия системы — тег релиза, например 2026-12-01-0900-abc1234',
    'The ceiling is below the lowest system version of the revision': 'Потолок ниже версии системы, с которой выгружена ревизия',
    'Configuration not found in the revision': 'В ревизии нет такой конфигурации нейросети',
    'The configuration has a model without a description': 'У весов конфигурации нет описания .rjdm: заменить их можно только новой выгрузкой с машины',
    'These weights are already in the revision': 'Эти веса уже стоят в ревизии',
    'Model file must be *.rjdm without quotes and slashes': 'Нужен файл .rjdm без кавычек и косых черт в имени',
    'Not found': 'Уже удалено на сервере',
    'The machine profile is not based on a server revision': 'Профиль машины не с сервера: сначала залейте профиль, затем веса',
    // Откат и отзыв выпуска
    'The machine version changed: confirm again': 'Версия машины сменилась — подтвердите откат заново',
    'The machine has no previous version': 'На машине нет предыдущей версии для отката',
    'Manifest version is invalid': 'Номер версии в файле не по формату 1.2.3',
};
const MISMATCH: Record<string, string> = { task: 'задача', output: 'формат выхода', input: 'размер входа', classes: 'классы' };

export function errorText(err: unknown): string {
    if (!(err instanceof ApiError)) return 'Сервер не ответил';
    if (ERRORS[err.detail]) return ERRORS[err.detail];
    const mismatch = /^Incompatible weights: (.+)$/.exec(err.detail);
    if (mismatch) return `Веса не совместимы с прежними: не совпадает ${mismatch[1].split(', ').map(k => MISMATCH[k] ?? k).join(', ')}. Для них нужна новая выгрузка профиля с машины`;
    if (/^Release .* is already uploaded$/.test(err.detail)) return 'Файл этого релиза от той же версии уже загружен';
    // Цепочка выпусков: загрузка без пропусков и только вперёд
    const gap = /^Release (\S+) is missing: upload it before (\S+)$/.exec(err.detail);
    if (gap) return `Пропущен выпуск ${gap[1]}: загрузите его раньше ${gap[2]}`;
    const older = /^Release (\S+) is older than (\S+) on the server$/.exec(err.detail);
    if (older) return `Выпуск ${older[1]} старше ${older[2]}, который уже на сервере: новые выпуски загружаются только по порядку`;
    const number = /^Version (\S+) is not above (\S+) on the server$/.exec(err.detail);
    if (number) return `Номер ${number[1]} не выше ${number[2]}, который уже на сервере: поднимите номер в файле VERSION`;
    if (err.status === 507) return 'На сервере мало места для файла';
    if (err.status === 413) return 'Файл больше допустимого';
    if (err.status === 400) return `Файл не принят: ${err.detail}`;
    return err.detail;
}

export function DeliveryCell({ what, d }: { what: 'release' | 'profile'; d: ReleaseDelivery | ProfileDelivery | null | undefined }) {
    if (!d) return <span className="muted">—</span>;
    const { text, tone } = deliveryText(what, d);
    if (isProgress(d) && d.size) {
        return (
            <span className="sm-prog" title={text}>
                <span className="bar sm"><i style={{ width: `${percent(d)}%` }} /></span><span className="num">{percent(d)} %</span>
            </span>
        );
    }
    return <span className={tone}>{text}</span>;
}

// Что подтвердил администратор: сервер выполнит команду, только если предложение машине — ровно это
export interface Expected { sha256: string; key?: string; revision?: number | null }

// Установка текущего релиза или применение доставленного профиля: штатный update-master или переход профиля на машине
// У релиза файл свой у каждой машины (по её версии): expected — функция от машины
export function InstallModal({ machines, what, expected, title, onClose }: {
    machines: Machine[]; what: 'release' | 'profile'; expected: Expected | ((m: Machine) => Expected); title: string; onClose: () => void;
}) {
    const { reload } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    const [busy, setBusy] = useState(false);
    const run = async () => {
        setBusy(true);
        const failed: string[] = [];
        for (const m of machines) {
            try {
                await api(`/machines/${m.id}/install`, { method: 'POST', json: { what, ...(typeof expected === 'function' ? expected(m) : expected) } });
            } catch (err) {
                failed.push(`${m.name}: ${errorText(err)}`);
            }
        }
        void reload();
        // Команда — запрос: принята ли она машиной и чем кончилась, видно по ходу доставки
        if (failed.length) toast('Команда не отправлена', failed.join('\n'), 'err');
        else toast('Команда отправлена', 'Машина проверит разрешение и запустит штатную установку; ход — в строке доставки', 'ok');
        if (alive.current) onClose();
    };
    const many = machines.length > 1;
    return (
        <Modal title={title} onClose={onClose} className="sm-confirm"
            footer={<><button className="btn btn--ghost spacer" onClick={onClose}>Отмена</button>
                <button className="btn btn--acc" disabled={busy} onClick={() => void run()}>{what === 'release' ? 'Установить' : 'Применить'}</button></>}>
            <div className="modal-b">
                <p className="modal-text" style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
                    {what === 'release'
                        ? 'Машина поставит обновление штатной службой обновлений: со всеми её проверками и общим откатом при сбое. Во время установки службы машины перезапускаются.'
                        : 'Машина сменит конфигурацию штатным переходом профиля, как с экрана «Конфигурации». Несохранённые изменения профиля на машине сохранятся отдельной версией.'}
                </p>
                {many ? <p className="modal-text" style={{ fontSize: 13, color: 'var(--fg-2)' }}>Машины: {machines.map(m => `${m.name} (${shortVer(m.ver)})`).join(', ')}</p> : null}
            </div>
        </Modal>
    );
}
