// Параметры модуля шлюза на телефоне: правки копятся в черновике и уходят одним запросом,
// поэтому порт или шина переоткрываются один раз, а не на каждое поле, как на рабочем месте
import { useState, type ReactNode } from 'react';
import { Icon } from '../app/Icons';
import { Select, type SelectOption } from '../app/Select';
import { useUnsavedGuard } from '../app/use-unsaved-guard';
import { krspsApi } from '../features/krsps/api/client';
import { Pill } from '../features/krsps/components/ModuleBits';
import type { GwCanConfigPatch, GwDevices, GwModbusConfigPatch, GwModbusModule, GwModule, GwWsConfigPatch } from '../features/krsps/types';
import { BITRATES } from '../features/krsps/utils/can';
import { humanizeError } from '../features/krsps/utils/errors';
import { formatInt } from '../features/krsps/utils/format';
import { BAUDS, PARITY } from '../features/krsps/utils/modbus';
import { parseWsUrl } from '../features/krsps/utils/ws';
import { ApplyBar, Field, Line, SegPick, SwitchRow } from './form';
import {
    canLine, canValues, changed, intIn, modbusLine, modbusValues, SETTINGS_TITLE, wsLine, wsValues,
    type CanValues, type ModbusValues, type WsValues,
} from './krsps-settings';

type Run = (fn: () => Promise<unknown>, okMsg: string) => Promise<boolean>;

interface Props {
    module: GwModule;
    devices: GwDevices | null;
    // Идёт запрос к шлюзу
    busy: boolean;
    // Поля недоступны: идёт запрос или шлюз не ответил на последний опрос
    locked: boolean;
    run: Run;
    onClose: () => void;
}

const digits = (text: string, max = 5) => text.replace(/\D/g, '').slice(0, max);

// Сохранённое значение остаётся в списке, даже если устройство сейчас не найдено
function withSaved(value: string, options: SelectOption[]): SelectOption[] {
    return value && !options.some(o => o.value === value) ? [{ value, label: value, hint: 'сейчас не найден', muted: true }, ...options] : options;
}

const CHANNEL: Record<string, string> = { modbus: 'Порт', can: 'Шина', websocket: 'Связь' };

// Общая раскладка: шапка с состоянием, линия значений, ошибка канала, поля, переподключение, планка «Применить»
function Layout({ module, line, changes, note, error, busy, locked, dialog, onBack, onCancel, onApply, run, children }: {
    module: GwModule;
    line: Array<[string, boolean]>;
    changes: number;
    note: string;
    error: string;
    busy: boolean;
    locked: boolean;
    dialog: ReactNode;
    onBack: () => void;
    onCancel: () => void;
    onApply: () => void;
    run: Run;
    children: ReactNode;
}) {
    const c = module.connection;
    return (
        <section className="m-screen">
            <div className="m-sub">
                <button type="button" className="m-back" aria-label="Назад к модулю" onClick={onBack}><Icon name="chev" /></button>
                <h2>{SETTINGS_TITLE[module.transport] ?? 'Параметры'}</h2>
                <Pill module={module} />
            </div>
            <div className="m-scroll">
                <div className="m-line"><Line parts={line} /></div>
                {c.error && (
                    <div className="banner is-err">
                        <Icon name="warn" />
                        <span>
                            {CHANNEL[module.transport] ?? 'Связь'}: {humanizeError(c.error)}
                            {!!c.attempt && <><br /><span className="num">попытка {c.attempt}</span></>}
                        </span>
                    </div>
                )}
                {children}
                <div className="m-grp">Соединение</div>
                <div className="m-acts">
                    <button type="button" className="btn" disabled={locked} onClick={() => void run(() => krspsApi.connectModule(module.id), 'Переподключение запущено')}>
                        <Icon name="refresh" size={16} />Переподключить
                    </button>
                    <button type="button" className="btn btn--ghost" disabled={locked} onClick={() => void run(() => krspsApi.disconnectModule(module.id), 'Соединение закрыто')}>
                        Отключить
                    </button>
                </div>
            </div>
            <ApplyBar
                changes={changes}
                note={note}
                error={error}
                busy={busy}
                applyLabel="Применить"
                busyButton="Применяю"
                busyLabel="Применяю, канал переподключается…"
                onCancel={onCancel}
                onApply={onApply}
            />
            {dialog}
        </section>
    );
}

// Черновик, правки и защита от ухода с ними — общие для трёх редакторов
function useDraft<T extends object>(saved: T, apply: (draft: T, keys: Array<keyof T>) => Promise<boolean>, canSave: (draft: T) => boolean) {
    const [draft, setDraft] = useState(saved);
    const keys = changed(draft, saved);
    const save = () => apply(draft, keys);
    const { guard, dialog } = useUnsavedGuard(keys.length > 0, { save, canSave: canSave(draft), text: 'В параметрах есть несохранённые правки.' });
    const set = <K extends keyof T>(key: K, value: T[K]) => setDraft(previous => ({ ...previous, [key]: value }));
    return { draft, keys, set, reset: () => setDraft(saved), save, guard, dialog };
}

function ModbusSettings({ module, devices, busy, locked, run, onClose }: Props) {
    const m = module as unknown as GwModbusModule;
    const saved = modbusValues(m);
    const errorsOf = (v: ModbusValues) => ({
        slave: intIn(v.slave, 1, 247) === null ? 'Адрес — от 1 до 247' : '',
        device_id: intIn(v.device_id, 0, 65535) === null ? 'Идентификатор — от 0 до 65 535' : '',
        max_records: v.limit_records && intIn(v.max_records, 1, 65535) === null ? 'Не больше записей — от 1 до 65 535' : '',
    });
    const { draft, keys, set, reset, save, guard, dialog } = useDraft(saved, (v, changedKeys) => {
        const patch: GwModbusConfigPatch = {};
        for (const key of changedKeys) {
            if (key === 'slave') patch.slave = Number(v.slave);
            else if (key === 'device_id') patch.device_id = Number(v.device_id);
            else if (key === 'max_records') patch.max_records = Number(v.max_records);
            else Object.assign(patch, { [key]: v[key] });
        }
        return run(() => krspsApi.updateModbusConfig(patch), 'Настройки применены');
    }, v => !Object.values(errorsOf(v)).some(Boolean));
    const errors = errorsOf(draft);
    const dirty = (key: keyof ModbusValues) => keys.includes(key);
    // Порт переоткрывают линия и обмен; адрес, идентификатор и ограничение меняют только регистры
    const reopens = keys.some(k => ['device', 'baud', 'parity', 'data_bits', 'stop_bits', 'enabled'].includes(k));
    const ports = withSaved(draft.device, (devices?.serial ?? []).map(s => ({ value: s.name, label: s.name })));
    const trim = draft.limit_records && m.queue.visible > Number(draft.max_records);

    return (
        <Layout
            module={module}
            line={modbusLine(draft, saved)}
            changes={keys.length}
            note={reopens ? 'Порт переоткроется — обмен с АС КРСПС ненадолго прервётся' : 'Изменятся регистры устройства для ведущего'}
            error={Object.values(errors).find(Boolean) ?? ''}
            busy={busy}
            locked={locked}
            dialog={dialog}
            onBack={() => guard(onClose)}
            onCancel={reset}
            onApply={() => void save().then(ok => ok && onClose())}
            run={run}
        >
            <div className="m-grp">Линия RS-485</div>
            <Field cap="Порт" dirty={dirty('device')}>
                <Select value={draft.device} options={ports} disabled={locked} placeholder="Serial-портов не найдено" emptyText="Serial-портов не найдено" onChange={v => set('device', v)} />
            </Field>
            <Field cap="Скорость" dirty={dirty('baud')}>
                <Select value={String(draft.baud)} options={BAUDS.map(b => ({ value: String(b), label: `${formatInt(b)} бит/с` }))} disabled={locked} onChange={v => set('baud', Number(v))} />
            </Field>
            <Field cap="Чётность" dirty={dirty('parity')}>
                <SegPick value={draft.parity} options={PARITY} disabled={locked} onPick={v => set('parity', v)} />
            </Field>
            <div className="m-f2">
                <Field cap="Биты данных" dirty={dirty('data_bits')}>
                    <SegPick value={draft.data_bits} options={[[7, '7'], [8, '8']]} disabled={locked} onPick={v => set('data_bits', v)} />
                </Field>
                <Field cap="Стоп-биты" dirty={dirty('stop_bits')}>
                    <SegPick value={draft.stop_bits} options={[[1, '1'], [2, '2']]} disabled={locked} onPick={v => set('stop_bits', v)} />
                </Field>
            </div>

            <div className="m-grp">Ведомый Modbus</div>
            <div className="m-f2">
                <Field cap="Адрес" note="1–247" dirty={dirty('slave')} error={errors.slave}>
                    <input className="inp num" inputMode="numeric" aria-label="Адрес" value={draft.slave} disabled={locked} onChange={e => set('slave', digits(e.target.value, 3))} />
                </Field>
                <Field cap="Идентификатор" note="0–65 535" dirty={dirty('device_id')} error={errors.device_id}>
                    <input className="inp num" inputMode="numeric" aria-label="Идентификатор" value={draft.device_id} disabled={locked} onChange={e => set('device_id', digits(e.target.value))} />
                </Field>
            </div>
            <div className="m-f2">
                <Field cap="Версия" note={`0x1001 = ${m.slave.version}`}>
                    <span className="mb-ro">{m.slave.release || '—'}</span>
                </Field>
                {m.slave.max_records != null && (
                    <Field cap="Не больше записей" note="0x1006" dirty={dirty('limit_records') || dirty('max_records')} error={errors.max_records}>
                        <div className={['mb-lim', !draft.limit_records && 'is-off', trim && 'is-trim', errors.max_records && 'is-err'].filter(Boolean).join(' ')}>
                            <button
                                type="button"
                                role="switch"
                                aria-checked={draft.limit_records}
                                aria-label="Ограничивать 0x1006"
                                className={`sw${draft.limit_records ? ' is-on' : ''}`}
                                disabled={locked}
                                onClick={() => set('limit_records', !draft.limit_records)}
                            >
                                <i />
                            </button>
                            <span className="mb-lim-sep" />
                            <input
                                className="mb-lim-in"
                                value={draft.max_records}
                                inputMode="numeric"
                                aria-label="Не больше записей"
                                disabled={!draft.limit_records || locked}
                                onChange={e => set('max_records', digits(e.target.value))}
                            />
                        </div>
                    </Field>
                )}
            </div>

            <div className="m-grp">Обмен</div>
            <SwitchRow
                title="Обмен с АС КРСПС"
                on={draft.enabled}
                onText="шлюз отвечает ведущему"
                offText="порт закрыт, ведущий не получит ответов"
                dirty={dirty('enabled')}
                disabled={locked}
                onToggle={v => set('enabled', v)}
            />
        </Layout>
    );
}

function CanSettings({ module, devices, busy, locked, run, onClose }: Props) {
    const saved = canValues(module);
    // Подключение уходит целиком: смена любого поля пересоздаёт шину, как на рабочем месте
    const { draft, keys, set, reset, save, guard, dialog } = useDraft(saved, (v: CanValues) => {
        const patch: GwCanConfigPatch = { mode: v.mode, iface: v.iface, device: v.device, bitrate: v.bitrate, enabled: v.enabled };
        return run(() => krspsApi.updateCanConfig(patch), 'Настройки применены');
    }, () => true);
    const dirty = (key: keyof CanValues) => keys.includes(key);
    const ifaces = withSaved(draft.iface, (devices?.can ?? []).map(c => ({ value: c.name, label: `${c.name} · ${c.up ? 'поднят' : 'не поднят'}` })));
    const ports = withSaved(draft.device, (devices?.serial ?? []).map(s => ({ value: s.name, label: s.name })));

    return (
        <Layout
            module={module}
            line={canLine(draft, saved)}
            changes={keys.length}
            note="Шина пересоздастся — кадры ненадолго не уйдут"
            error=""
            busy={busy}
            locked={locked}
            dialog={dialog}
            onBack={() => guard(onClose)}
            onCancel={reset}
            onApply={() => void save().then(ok => ok && onClose())}
            run={run}
        >
            <div className="m-grp">Шина</div>
            <Field cap="Режим" dirty={dirty('mode')}>
                <SegPick value={draft.mode} options={[['socketcan', 'SocketCAN'], ['slcan', 'slcan (serial)']]} disabled={locked} onPick={v => set('mode', v)} />
            </Field>
            {draft.mode === 'socketcan' ? (
                <Field cap="Интерфейс CAN" note="скорость задаётся снаружи" dirty={dirty('iface')}>
                    <Select value={draft.iface} options={ifaces} disabled={locked} placeholder="CAN-интерфейсов не найдено" emptyText="CAN-интерфейсов не найдено" onChange={v => set('iface', v)} />
                </Field>
            ) : (
                <>
                    <Field cap="Serial-порт" dirty={dirty('device')}>
                        <Select value={draft.device} options={ports} disabled={locked} placeholder="Serial-портов не найдено" emptyText="Serial-портов не найдено" onChange={v => set('device', v)} />
                    </Field>
                    <Field cap="Скорость шины" dirty={dirty('bitrate')}>
                        <Select value={String(draft.bitrate)} options={BITRATES.map(b => ({ value: String(b), label: `${formatInt(b)} бит/с` }))} disabled={locked} onChange={v => set('bitrate', Number(v))} />
                    </Field>
                </>
            )}

            <div className="m-grp">Обмен</div>
            <SwitchRow
                title="Обмен по шине"
                on={draft.enabled}
                onText="кадры обнаружений уходят на шину"
                offText="шина закрыта"
                dirty={dirty('enabled')}
                disabled={locked}
                onToggle={v => set('enabled', v)}
            />
        </Layout>
    );
}

function WsSettings({ module, busy, locked, run, onClose }: Props) {
    const saved = wsValues(module);
    const errorsOf = (v: WsValues) => ({
        url: parseWsUrl(v.url) ? '' : 'Ожидается адрес вида ws://host:port/target',
        heartbeat_sec: intIn(v.heartbeat_sec, 1, 3600) === null ? 'Период — от 1 до 3600 с' : '',
    });
    const { draft, keys, set, reset, save, guard, dialog } = useDraft(saved, (v, changedKeys) => {
        const patch: GwWsConfigPatch = {};
        const url = parseWsUrl(v.url);
        if (changedKeys.includes('url') && url) Object.assign(patch, url);
        if (changedKeys.includes('heartbeat_enabled')) patch.heartbeat_enabled = v.heartbeat_enabled;
        if (changedKeys.includes('heartbeat_sec')) patch.heartbeat_sec = Number(v.heartbeat_sec);
        if (changedKeys.includes('enabled')) patch.enabled = v.enabled;
        return run(() => krspsApi.updateWsConfig(patch), 'Настройки применены');
    }, v => !Object.values(errorsOf(v)).some(Boolean));
    const errors = errorsOf(draft);
    const dirty = (key: keyof WsValues) => keys.includes(key);

    return (
        <Layout
            module={module}
            line={wsLine(draft, saved)}
            changes={keys.length}
            note={dirty('url') ? 'Шлюз переподключится к ЦПУ по новому адресу' : 'Изменятся передача и heartbeat'}
            error={Object.values(errors).find(Boolean) ?? ''}
            busy={busy}
            locked={locked}
            dialog={dialog}
            onBack={() => guard(onClose)}
            onCancel={reset}
            onApply={() => void save().then(ok => ok && onClose())}
            run={run}
        >
            <div className="m-grp">Подключение</div>
            <Field cap="Адрес WebSocket (БИУС)" dirty={dirty('url')} error={errors.url}>
                <input className="inp inp--text" spellCheck={false} placeholder="ws://192.168.1.50:8080" aria-label="Адрес WebSocket" value={draft.url} disabled={locked} onChange={e => set('url', e.target.value)} />
            </Field>

            <div className="m-grp">Сообщение heartbeat</div>
            <SwitchRow
                title="Heartbeat при простое"
                on={draft.heartbeat_enabled}
                onText="шлюз шлёт служебное сообщение"
                offText="не отправляется"
                dirty={dirty('heartbeat_enabled')}
                disabled={locked}
                onToggle={v => set('heartbeat_enabled', v)}
            />
            {draft.heartbeat_enabled && (
                <Field cap="Период при простое, с" dirty={dirty('heartbeat_sec')} error={errors.heartbeat_sec}>
                    <input className="inp num" inputMode="numeric" aria-label="Период heartbeat" value={draft.heartbeat_sec} disabled={locked} onChange={e => set('heartbeat_sec', digits(e.target.value, 4))} />
                </Field>
            )}

            <div className="m-grp">Передача</div>
            <SwitchRow
                title="Передача обнаружений"
                on={draft.enabled}
                onText="кадры уходят в ЦПУ"
                offText="кадры не уходят и отмечаются недоставленными"
                dirty={dirty('enabled')}
                disabled={locked}
                onToggle={v => set('enabled', v)}
            />
        </Layout>
    );
}

/** Экран параметров модуля: редактор по транспорту */
export default function KrspsSettings(props: Props) {
    if (props.module.transport === 'modbus') return <ModbusSettings {...props} />;
    if (props.module.transport === 'can') return <CanSettings {...props} />;
    return <WsSettings {...props} />;
}
