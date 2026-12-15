// Modbus RTU АС КРСПС: параметры линии, подписи записей и обмена — общие для рабочего места и телефона
import type { GwModbusExchange, GwModbusRecent } from '../types';
import { humanizeError } from './errors';

export const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
export const PARITY: Array<['none' | 'even' | 'odd', string]> = [
  ['none', 'Нет'],
  ['even', 'Чёт'],
  ['odd', 'Нечёт'],
];

// Блок 0x1000–0x1006 протокола v2.3
export const BLOCK_CAPS = ['идентификатор', 'версия', 'длина записи', 'регистров окна', 'регистров команд', 'регистров состояния', 'записей'];

export const STATUS: Record<GwModbusRecent['status'], [string, string]> = {
  queued: ['ждёт чтения', 'is-acc'],
  hidden: ['скрыта', 'is-warn'],
  read: ['прочитана', 'is-ok'],
  dropped: ['выброшена', 'is-err'],
};

export const KIND: Record<string, string> = {
  info: 'устройство',
  state: 'состояние',
  records: 'записи',
  write: 'запись регистров',
  time: 'время и GPS',
  mark: 'отметка',
  unsupported: 'функция',
};
const EXCEPTION: Record<number, string> = { 1: 'функция не поддерживается', 2: 'неверный адрес', 3: 'неверное значение' };

export type Filter = 'all' | 'records' | 'time' | 'errors';
export const FILTERS: Array<[Filter, string]> = [
  ['all', 'Все'],
  ['records', 'Записи'],
  ['time', 'Время'],
  ['errors', 'Ошибки'],
];

// Тишина ведущего, после которой время считается устаревшим, как в шлюзе
export const SILENCE_MS = 15_000;

const two = (n: number) => String(n).padStart(2, '0');
export const hex = (n: number, w = 4) => n.toString(16).toUpperCase().padStart(w, '0');

// Часы и дата из ms, уже сдвинутых на пояс
export function clock(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
}
export function day(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getUTCDate())}.${two(d.getUTCMonth() + 1)}`;
}

const sec = (ms: number) => `${ms > 0 ? '' : ms < 0 ? '−' : ''}${(Math.abs(ms) / 1000).toFixed(1).replace('.', ',')}`;

// Сколько прошло: до минуты секунды с десятой, дальше минуты и секунды
export function ago(ms: number): string {
  if (ms < 60_000) return `${sec(ms)} с`;
  return `${Math.floor(ms / 60_000)} мин ${Math.floor((ms % 60_000) / 1000)} с`;
}

export const coord = (v: number, pos: string, neg: string) => `${Math.abs(v).toFixed(4)}° ${v < 0 ? neg : pos}`;

export function exchangeNote(e: GwModbusExchange): string[] {
  const d = e.detail;
  if (d.error) return [humanizeError(d.error)];
  if (e.exception) return [`исключение ${hex(e.exception, 2)}`, EXCEPTION[e.exception] ?? ''];
  switch (e.kind) {
    case 'state':
      return [`записей ${d.count}`, d.queued != null && d.queued !== d.count ? `в очереди ${d.queued}` : '', `состояние ${d.state}`];
    case 'records':
      return [d.records?.length ? d.records.join(', ') : 'окно пустое'];
    case 'mark':
      return [`${d.first}–${d.last}`, d.ok ? `снято ${d.removed}` : `отклонена, первая ${d.head ?? '—'}`];
    case 'time': {
      const out: string[] = [];
      if (d.time_ok !== undefined) out.push(d.time_ok ? `${clock((d.unix_s ?? 0) * 1000)} UTC` : 'время вне 2025–2050');
      if (d.gps_ok !== undefined) out.push(d.gps_ok ? `${coord(d.lat ?? 0, 'N', 'S')} ${coord(d.lon ?? 0, 'E', 'W')}` : 'координаты не разобраны');
      return out;
    }
    default:
      return [];
  }
}

export function passes(f: Filter, e: GwModbusExchange): boolean {
  if (f === 'records') return e.kind === 'records' || e.kind === 'mark';
  if (f === 'time') return e.kind === 'time';
  if (f === 'errors') return !!(e.exception || e.detail.error);
  return true;
}
