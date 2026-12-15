// Параметры модулей шлюза на телефоне: значения черновика из состояния шлюза и линия значений
import type { GwModbusModule, GwModule } from '../features/krsps/types';
import { formatInt } from '../features/krsps/utils/format';

export const SETTINGS_TITLE: Record<string, string> = {
    modbus: 'Параметры порта',
    can: 'Параметры шины',
    websocket: 'Параметры подключения',
};

// Числа из полей ввода держатся строкой: пустое поле — это ещё правка, а не ноль
export interface ModbusValues {
    device: string;
    baud: number;
    parity: 'none' | 'even' | 'odd';
    data_bits: number;
    stop_bits: number;
    slave: string;
    device_id: string;
    limit_records: boolean;
    max_records: string;
    enabled: boolean;
}

export interface CanValues {
    mode: 'socketcan' | 'slcan';
    iface: string;
    device: string;
    bitrate: number;
    enabled: boolean;
}

export interface WsValues {
    url: string;
    heartbeat_enabled: boolean;
    heartbeat_sec: string;
    enabled: boolean;
}

// Умолчания — как у панелей рабочего места, когда шлюз поля не прислал
export const modbusValues = (m: GwModbusModule): ModbusValues => ({
    device: m.connection.device ?? '/dev/ttyUSB0',
    baud: m.connection.baud ?? 115200,
    parity: m.connection.parity ?? 'none',
    data_bits: m.connection.data_bits ?? 8,
    stop_bits: m.connection.stop_bits ?? 1,
    slave: String(m.slave.address),
    device_id: String(m.slave.device_id),
    limit_records: !!m.slave.limit_records,
    max_records: String(m.slave.max_records ?? 1023),
    enabled: m.connection.enabled,
});

export const canValues = (m: GwModule): CanValues => ({
    mode: m.connection.mode ?? 'socketcan',
    iface: m.connection.iface ?? 'can0',
    device: m.connection.device ?? '/dev/ttyUSB0',
    bitrate: m.connection.bitrate ?? 250000,
    enabled: m.connection.enabled,
});

export const wsValues = (m: GwModule): WsValues => ({
    url: m.connection.url,
    heartbeat_enabled: m.heartbeat_enabled ?? true,
    heartbeat_sec: String(m.heartbeat_sec),
    enabled: m.connection.enabled,
});

/** Поля черновика, отличные от сохранённого */
export function changed<T extends object>(draft: T, saved: T): Array<keyof T> {
    return (Object.keys(draft) as Array<keyof T>).filter(key => draft[key] !== saved[key]);
}

// Целое из поля в границах; иначе null
export function intIn(text: string, min: number, max: number): number | null {
    const n = Number(text);
    return text !== '' && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

const parityLetter = (p: ModbusValues['parity']) => (p === 'even' ? 'E' : p === 'odd' ? 'O' : 'N');

// Линия: части и признак «изменено, не применено»; без saved — всё как есть
export function modbusLine(v: ModbusValues, saved?: ModbusValues): Array<[string, boolean]> {
    const d = (...keys: Array<keyof ModbusValues>) => !!saved && keys.some(k => v[k] !== saved[k]);
    return [
        ['RS-485', false],
        [v.device, d('device')],
        [`${v.baud} ${v.data_bits}${parityLetter(v.parity)}${v.stop_bits}`, d('baud', 'parity', 'data_bits', 'stop_bits')],
        [`адрес ${v.slave || '—'}`, d('slave')],
    ];
}

export function canLine(v: CanValues, saved?: CanValues): Array<[string, boolean]> {
    const d = (...keys: Array<keyof CanValues>) => !!saved && keys.some(k => v[k] !== saved[k]);
    return [
        ['J1939', false],
        [v.mode, d('mode')],
        ...(v.mode === 'slcan'
            ? [[v.device, d('device')], [`${formatInt(v.bitrate)} бит/с`, d('bitrate')]] as Array<[string, boolean]>
            : [[v.iface, d('iface')]] as Array<[string, boolean]>),
    ];
}

export function wsLine(v: WsValues, saved?: WsValues): Array<[string, boolean]> {
    return [[v.url || '—', !!saved && v.url !== saved.url]];
}

// Линия текущих настроек модуля для строки входа в параметры
export function moduleLine(m: GwModule): string {
    const parts = m.transport === 'modbus' ? modbusLine(modbusValues(m as unknown as GwModbusModule))
        : m.transport === 'can' ? canLine(canValues(m))
        : wsLine(wsValues(m));
    return parts.map(([text]) => text).join(' · ');
}
