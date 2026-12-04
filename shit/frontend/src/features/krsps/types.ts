// Модель данных страницы интеграции с АС КРСПС (сервис message-gateway).
// Совпадает с JSON, который отдают REST-ручки шлюза (/api/gateway/*).
//
// Модель: конфигурация задаёт набор модулей (WebSocket, позже CAN, Modbus) и их
// настройки по умолчанию. Модуль — это канал доставки со своими настройками,
// состоянием подключения и статистикой.

export interface GwGpsFix {
  lat: number;
  lon: number;
  alt: number;
  valid: boolean;
  sats: number;
  speed: number;
  course: number;
  // Сколько прошло с последнего сообщения координат по CAN. Нет поля — источник
  // не CAN (шина молчит, координат нет).
  age_ms?: number;
}

export interface GwTime {
  // Уже сдвинуто на настроенный пояс — используем как есть
  unix_ms: number;
  unix_s: number;
  iso: string;
  /** Пояс выдачи, минуты от UTC. */
  tz_offset_min?: number;
  profile_id?: string;
  profile_phase?: string;
  configured_tz_offset_min?: number;
  gps: GwGpsFix;
  source: { time: string; gps: string };
}

// Соединение модуля. url есть у любого модуля («куда подключён»), остальные поля
// зависят от транспорта: host/port/target — у WebSocket, mode/iface/device — у CAN.
export interface GwConnection {
  connected: boolean;
  enabled: boolean;
  url: string;
  host?: string;
  port?: string;
  target?: string;
  mode?: 'socketcan' | 'slcan';
  iface?: string;
  device?: string;
  bitrate?: number;
  // Modbus: параметры serial-порта
  baud?: number;
  parity?: 'none' | 'even' | 'odd';
  data_bits?: number;
  stop_bits?: number;
  error?: string;
  // WebSocket: идёт ли переподключение после сбоя. Со связью error пуст, статус
  // зелёный; при сбое error несёт причину, статус красный.
  retrying?: boolean;
  // Ход переподключения: фаза, номер попытки и время до следующей. Старый шлюз полей не отдаёт.
  phase?: 'connected' | 'waiting' | 'connecting' | 'off';
  attempt?: number;
  retry_in_ms?: number;
}

// Одно сообщение на шине. Состав полей задан протоколом и не редактируется —
// настраивается только адрес, из которого собирается 29-битный id, и разбор
// (или отправка) сообщения целиком.
export interface GwCanMessage {
  key: 'tx_detections' | 'rx_gps' | 'rx_time';
  title: string;
  dir: 'tx' | 'rx';
  priority: number;
  pgn: number;
  addr: number;
  dst_addr: number;
  enabled: boolean;
  id: string;        // готовый 29-битный id, напр. "0x00EF0071"
  pgn_hex: string;
  addr_hex: string;
}

// Параметры выдачи кадра обнаружений.
export interface GwCanTx {
  continuous: boolean;   // слать по таймеру, а не только на новые обнаружения
  period_ms: number;
  dlc: number;
  ttl_enabled: boolean;  // ограничивать ли жизнь нагрузки по времени
  payload_ttl_ms: number;
}

// Обнаружение мастера в списке CAN
export interface GwCanPayloadDetection {
  id: number;
  camera: string;
  camera_no: number;    // 0 — камеры нет в таблице соответствий
  type: number;
  danger: number;
  age_ms: number;       // с «Подтверждён»
  active: boolean;      // false — погасло по сроку, ждёт «Удалён»
}

// Нагрузка, которая прямо сейчас уходит на шину.
export interface GwCanPayload {
  count: number;
  type: number;
  danger: number;
  camera_no: number;     // байт 4 — номер камеры самого опасного, 0 — без номера
  detections: GwCanPayloadDetection[];
  session: number;            // сессия мастера, 0 — сообщений ещё не было
}

// Текущее состояние одного типа сообщения — сводка над лентой.
export interface GwCanSummary {
  key: string;
  title: string;
  dir: 'tx' | 'rx';
  enabled: boolean;
  id: string;
  count: number;
  errors: number;
  data: string;      // байты как "02 01 04 01 FF FF FF FF"
  note: string;      // расшифровка
  age_ms: number;    // -1 — кадров этого типа ещё не было
}

// Запись ленты: каждый кадр шины с полным id и байтами.
export interface GwCanLogRecord {
  seq: number;
  ts: number;
  dir: 'tx' | 'rx';
  id: string;
  data: string;
  note: string;
  error?: string;
}

// Устройства, которые сервис видит на машине.
export interface GwDevices {
  can: Array<{ name: string; up: boolean; kind: 'can' | 'vcan' }>;
  serial: Array<{ name: string }>;
}

export type GwRecordKind = 'frame' | 'heartbeat';
// undelivered — кадр принят шлюзом, но транспорт его не взял (нет связи,
// передача выключена). Отказ (rejected) остаётся только за дефектом кадра.
export type GwRecordStatus = 'sent' | 'rejected' | 'undelivered';

export interface GwMessageRecord {
  seq: number;
  id: number;
  ts: number;
  ver: number;
  detections: number;
  wire_size: number;
  kind: GwRecordKind;
  status: GwRecordStatus;
  error?: string;
  // Сколько подряд идущих записей с одной причиной склеено в эту.
  count?: number;
}

export interface GwStats {
  // Принято от media-center: отправленные плюс недоставленные.
  accepted: number;
  undelivered: number;
  messages: number;
  detections: number;
  images: number;
  bytes: number;
  heartbeats: number;
  // Повторные выдачи той же нагрузки (CAN шлёт кадр каждые 100 мс).
  repeats: number;
  rejected: number;
  recent: GwMessageRecord[];
}

// Модуль доставки внутри активной конфигурации. messages/tx/payload/summaries/log
// есть только у CAN — страница рисует их, когда transport === 'can'.
export interface GwModule {
  id: string;            // "websocket" | "can"
  title: string;
  transport: string;     // "websocket" | "can" | "modbus"
  heartbeat_sec: number;
  heartbeat_enabled?: boolean;  // WebSocket: слать ли служебный heartbeat
  protocol_versions: number[];
  connection: GwConnection;
  stats: GwStats;
  messages?: GwCanMessage[];
  tx?: GwCanTx;
  payload?: GwCanPayload;
  summaries?: GwCanSummary[];
  log?: GwCanLogRecord[];
  rx_other?: number;
}

// Поле записи от кодека пакета: регистры reg..reg+count-1, kind задаёт тон на ленте
export interface GwPacketField {
  label: string;
  reg: number;
  count: number;
  kind: 'service' | 'number' | 'time' | 'geo' | 'detection' | 'frame' | 'reserved';
  value: string;
  note?: string;
  // Ключ словаря мастера, по которому расшифровывается значение
  dict?: string;
  // Расшифровка по словарю — считает страница
  text?: string;
  brief?: boolean;
}

// Запись очереди для АС КРСПС; ts — unix ms UTC
export interface GwModbusRecord {
  number: number;
  packet: number;
  ts: number;
  regs: number[];
  fields: GwPacketField[];
}

export interface GwModbusRecent extends GwModbusRecord {
  status: 'hidden' | 'queued' | 'read' | 'dropped';
}

// Регистр состояния 0x1007 и дальше
export interface GwStateRegister {
  addr: number;
  value: number;
  label: string;
  ok: boolean;
  code: string;
  reason: string[];
  error: string;
}

// Обмен с ведущим: запрос и наш ответ; ts — unix ms UTC
export interface GwModbusExchange {
  seq: number;
  ts: number;
  address: number;
  function: number;
  reg: number;
  count: number;
  exception: number;
  kind: 'info' | 'state' | 'records' | 'write' | 'time' | 'mark' | 'unsupported' | '';
  rx: string;
  tx: string;
  detail: {
    count?: number;
    queued?: number;
    state?: number;
    records?: number[];
    first?: number;
    last?: number;
    ok?: boolean;
    removed?: number;
    head?: number;
    time_ok?: boolean;
    unix_s?: number;
    gps_ok?: boolean;
    lat?: number;
    lon?: number;
    command?: number;
    error?: string;
  };
}

// Модуль Modbus RTU Искры; age_ms = -1 — событий ещё не было
export interface GwModbusModule extends Omit<GwModule, 'log'> {
  // limit_records — 0x1006 не больше max_records; у шлюза без ограничения полей нет.
  // version — значение 0x1001 из номера выпуска release (1.0.1 → 10001); у прежнего шлюза release нет
  slave: { address: number; device_id: number; version: number; release?: string; limit_records?: boolean; max_records?: number };
  master: { online: boolean; age_ms: number };
  // Значения 0x1000–0x1006; 0x1006 — отправленное ведущему, настоящее — queue.visible
  block: number[];
  state: { registers: GwStateRegister[] };
  time: { synced: boolean; offset_ms: number; unix_s: number; age_ms: number; updates: number; invalid: number };
  gps: { valid: boolean; lat: number; lon: number; age_ms: number; invalid: number };
  queue: {
    total: number;
    visible: number;
    hidden: number;
    window: number;
    dropped: number;
    next_number: number;
    capacity: number;
    recent: GwModbusRecent[];
    head: GwModbusRecord | null;
    last_mark: { first: number; last: number; ok: boolean; removed: number; head: number; age_ms: number } | null;
  };
  counters: {
    requests: number;
    broadcasts: number;
    exceptions: number;
    crc_errors: number;
    garbage_bytes: number;
    foreign: number;
    foreign_last: number;
    marks_ok: number;
    marks_rejected: number;
  };
  log: GwModbusExchange[];
}

// Полный снимок активной конфигурации со всеми её модулями (/status, /config).
export interface GwStatus {
  repairing?: boolean;
  id: string;
  title: string;
  description: string;
  modules: GwModule[];
}

// Краткое описание модуля для карточки конфигурации.
export interface GwModuleSummary {
  id: string;
  title: string;
  transport: string;
}

export interface GwIntegrationItem {
  id: string;
  title: string;
  description: string;
  connected: boolean;
  modules: GwModuleSummary[];
}

export interface GwIntegrations {
  active: string;
  items: GwIntegrationItem[];
}

// Частичное обновление настроек WebSocket-модуля активной конфигурации.
export interface GwWsConfigPatch {
  host?: string;
  port?: string;
  target?: string;
  enabled?: boolean;
  heartbeat_sec?: number;
  heartbeat_enabled?: boolean;
}

// Адрес сообщения в заплате настроек.
export interface GwCanMessagePatch {
  priority?: number;
  pgn?: number;
  addr?: number;
  dst_addr?: number;
  enabled?: boolean;
}

// Частичное обновление настроек CAN-модуля активной конфигурации.
export interface GwCanConfigPatch {
  mode?: 'socketcan' | 'slcan';
  iface?: string;
  device?: string;
  bitrate?: number;
  enabled?: boolean;
  tx_continuous?: boolean;
  tx_period_ms?: number;
  tx_dlc?: number;
  payload_ttl_enabled?: boolean;
  payload_ttl_ms?: number;
  tx_detections?: GwCanMessagePatch;
  rx_gps?: GwCanMessagePatch;
  rx_time?: GwCanMessagePatch;
}

// Частичное обновление настроек Modbus-модуля активной конфигурации.
export interface GwModbusConfigPatch {
  device?: string;
  baud?: number;
  parity?: 'none' | 'even' | 'odd';
  data_bits?: number;
  stop_bits?: number;
  slave?: number;
  device_id?: number;
  limit_records?: boolean;
  max_records?: number;
  enabled?: boolean;
}
