import React, { useEffect, useRef, useState } from 'react';
import { Select } from '../../../app/Select';
import { krspsApi } from '../api/client';
import type { GwTime } from '../types';
import { formatInt } from '../utils/format';
import { useToast } from '../../../app/Toast';

interface Props {
  time: GwTime | null;
  // Смещение серверного времени относительно локального (мс); таймер тикает от него
  offsetMs: number;
  synced: boolean;
  // Смена пояса отвечает свежим снимком — часы обновляются сразу
  onTimeUpdate: (t: GwTime) => void;
  // Наблюдатель: пояс показывается значением, без выбора
  readOnly?: boolean;
}

// Пояса РФ: от калининградского до камчатского
const TZ_OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((h) => ({
  minutes: h * 60,
  label: `UTC+${h}${h === 3 ? ' (МСК)' : ''}`,
}));

function tzLabel(min?: number): string {
  if (min == null) return 'UTC';
  const sign = min < 0 ? '−' : '+';
  const abs = Math.abs(min);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}

function two(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

// Координаты приходят со знаком: показываем полушарие, а не приклеенные N/E
function coord(v: number, pos: string, neg: string): string {
  return `${Math.abs(v).toFixed(4)}° ${v < 0 ? neg : pos}`;
}

const SOURCE_NOTE: Record<string, string> = {
  can: 'шина CAN',
  modbus: 'АС КРСПС по Modbus',
  ntp: 'часы сервиса, выверены по NTP',
  server: 'часы сервиса, шина молчит',
  none: 'нет данных, шина молчит',
};

function sourceNote(kind?: string): string {
  return kind ? SOURCE_NOTE[kind] ?? kind : '—';
}

const TimeGpsPanel: React.FC<Props> = ({ time, offsetMs, synced, onTimeUpdate, readOnly }) => {
  const [nowMs, setNowMs] = useState(() => Date.now() + offsetMs);
  const offsetRef = useRef(offsetMs);
  offsetRef.current = offsetMs;

  const [tzBusy, setTzBusy] = useState(false);
  const toast = useToast();

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now() + offsetRef.current), 100);
    return () => clearInterval(t);
  }, []);

  const handleTzChange = async (minutes: number) => {
    if (!time?.profile_id) return;
    setTzBusy(true);
    try {
      const result = await krspsApi.setTimeZone(minutes, time.profile_id);
      if (result.time) onTimeUpdate(result.time);
      toast(result.applied ? 'Часовой пояс сохранён и применён' : 'Часовой пояс сохранён, ожидает применения',
        result.time ? '' : 'Снимок времени пока недоступен', result.applied && result.time ? 'ok' : 'info');
    } catch (error) {
      toast(error instanceof Error && error.message.includes('Source saved')
        ? 'Часовой пояс сохранён, но ещё не применён' : 'Не удалось сохранить часовой пояс', '', 'err');
    } finally {
      setTzBusy(false);
    }
  };

  const d = new Date(nowMs);
  const hh = two(d.getUTCHours());
  const mm = two(d.getUTCMinutes());
  const ss = two(d.getUTCSeconds());
  const mmm = String(d.getUTCMilliseconds()).padStart(3, '0');
  const dateStr = `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
  const unixS = Math.floor(nowMs / 1000);

  const tzMinutes = time?.configured_tz_offset_min ?? time?.tz_offset_min ?? 180;
  const gps = time?.gps;
  const fromCan = time?.source.time === 'can';
  const fromModbus = time?.source.time === 'modbus';
  const fromNtp = time?.source.time === 'ntp';
  const syncTone = !synced ? 'warn' : fromCan || fromModbus || fromNtp ? 'ok' : '';
  const syncLabel = !synced
    ? 'ожидание шлюза'
    : fromCan
    ? 'синхронизировано по шине CAN'
    : fromModbus
    ? 'синхронизировано по АС КРСПС'
    : fromNtp
    ? 'синхронизировано по NTP'
    : 'часы шлюза';

  return (
    <>
      <div className="mod-title">
        <h2>Время и GPS</h2>
        <span className={`pill ${syncTone}`}><span className="dot" />{syncLabel}</span>
        <div className="title-sel spacer">
          <span className="cap">Часовой пояс</span>
          {readOnly ? (
            <span className="mb-ro">{TZ_OPTIONS.find((o) => o.minutes === tzMinutes)?.label ?? tzLabel(tzMinutes)}</span>
          ) : (
            <Select
              value={String(tzMinutes)}
              disabled={tzBusy || !synced || !time?.profile_id || !['complete', 'repairing'].includes(time.profile_phase ?? '')}
              options={TZ_OPTIONS.map((o) => ({ value: String(o.minutes), label: o.label }))}
              onChange={(v) => void handleTzChange(Number(v))}
            />
          )}
        </div>
      </div>

      <div className="mod-rows">
        <div className="card fit time">
          <div className="card-h">
            <h3>Единое время ({tzLabel(time?.tz_offset_min)})</h3>
            <span className="meta"><span className="seps"><span>источник</span><span>{sourceNote(time?.source.time)}</span></span></span>
          </div>
          <div className="card-b">
            <div className="clock-wrap">
              <div className="clock">
                {hh}:{mm}:{ss}<small>.{mmm}</small>
              </div>
              <span className="date seps"><span>{dateStr}</span><span>unix {formatInt(unixS)}</span></span>
            </div>
          </div>
        </div>

        <div className="card gps" style={{ '--w': '420px' } as React.CSSProperties}>
          <div className="card-h">
            <h3>Координаты</h3>
            <span className="meta"><span className="seps"><span>источник</span><span>{sourceNote(time?.source.gps)}</span></span></span>
          </div>
          <div className="card-b">
            <div className="kvs">
              <div className="kv"><span className="k">Широта</span><span className="v">{gps ? coord(gps.lat, 'N', 'S') : '—'}</span></div>
              <div className="kv"><span className="k">Долгота</span><span className="v">{gps ? coord(gps.lon, 'E', 'W') : '—'}</span></div>
              <div className="kv"><span className="k">Скорость</span><span className="v">{gps && time?.source.gps !== 'modbus' ? `${gps.speed.toFixed(2)} м/с` : '—'}</span></div>
              <div className="kv">
                <span className="k">Данные</span>
                {!gps ? (
                  <span className="v">—</span>
                ) : time?.source.gps === 'none' ? (
                  <span className="v warn">нет данных</span>
                ) : (
                  <span className={`v${gps.valid ? ' ok' : ' err'}`}>{gps.valid ? 'актуальны' : 'устарели'}</span>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
};

export default TimeGpsPanel;
