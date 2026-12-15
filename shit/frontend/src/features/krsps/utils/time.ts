// Время и GPS шлюза: пояса выдачи и подписи источников — общие для рабочего места и телефона

// Пояса РФ: от калининградского до камчатского
export const TZ_OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((h) => ({
  minutes: h * 60,
  label: `UTC+${h}${h === 3 ? ' (МСК)' : ''}`,
}));

export function tzLabel(min?: number): string {
  if (min == null) return 'UTC';
  const sign = min < 0 ? '−' : '+';
  const abs = Math.abs(min);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}

const SOURCE_NOTE: Record<string, string> = {
  can: 'шина CAN',
  modbus: 'АС КРСПС по Modbus',
  ntp: 'часы сервиса, выверены по NTP',
  server: 'часы сервиса, шина молчит',
  none: 'нет данных, шина молчит',
};

export function sourceNote(kind?: string): string {
  return kind ? SOURCE_NOTE[kind] ?? kind : '—';
}
