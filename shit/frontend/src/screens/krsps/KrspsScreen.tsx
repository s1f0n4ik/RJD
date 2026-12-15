import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { Icon } from '../../app/Icons';
import { isAdmin, useRole } from '../../app/role';
import { krspsApi } from '../../features/krsps/api/client';
import type {
    GwCanConfigPatch,
    GwModbusConfigPatch,
    GwModbusModule,
    GwWsConfigPatch,
} from '../../features/krsps/types';
import WebSocketModulePanel from '../../features/krsps/components/WebSocketModulePanel';
import CanModulePanel from '../../features/krsps/components/CanModulePanel';
import ModbusModulePanel from '../../features/krsps/components/ModbusModulePanel';
import TimeGpsPanel from '../../features/krsps/components/TimeGpsPanel';
import PanelBoundary from '../../features/krsps/components/PanelBoundary';
import { connState } from '../../features/krsps/components/ModuleBits';
import { MODULE_LABEL, SERVICE_SECTIONS } from './sections';
import { useKrspsGateway } from './useKrspsGateway';
import './krsps.css';

const DOT_TONE: Record<string, string> = { ok: 'ok', wait: 'warn', err: 'err', off: '' };

export default function KrspsScreen() {
    const { section = '' } = useParams();
    const navigate = useNavigate();
    // Наблюдатель видит раздел без правки; списки интеграций и устройств шлюза ему закрыты (403), их не просим
    const readOnly = !isAdmin(useRole());

    // Опросы шлюза, словари и действия — общий хук: тот же раздел открывается и на телефоне
    const { status, failed, integrations, devices, time, offsetMs, synced, setTimeSnapshot, busy, dicts, run } = useKrspsGateway(readOnly);

    const handleSaveWs = (patch: GwWsConfigPatch) => run(() => krspsApi.updateWsConfig(patch), 'Настройки сохранены');
    const handleSaveCan = (patch: GwCanConfigPatch) => run(() => krspsApi.updateCanConfig(patch), 'Настройки сохранены');
    const handleSaveModbus = (patch: GwModbusConfigPatch) => run(() => krspsApi.updateModbusConfig(patch), 'Настройки сохранены');

    // Подключение адресное: трогаем только модуль, открытый на странице
    const handleConnect = () => run(() => krspsApi.connectModule(section), 'Переподключение запущено');
    const handleDisconnect = () => run(() => krspsApi.disconnectModule(section), 'Соединение закрыто');

    if (!status) {
        if (!failed) {
            return (
                <section className="screen mod-screen">
                    <div className="mod-loading"><span className="spin" /></div>
                </section>
            );
        }
        return (
            <section className="screen mod-screen">
                <div className="notice">
                    <Icon name="warn" className="ico" />
                    <h2>АС КРСПС недоступна</h2>
                    <p>Сервис шлюза не отвечает</p>
                    <button className="btn" onClick={() => navigate('/')}>На главную</button>
                </div>
            </section>
        );
    }

    const moduleIds = status.modules.map(m => m.id);
    if (!SERVICE_SECTIONS.some(s => s.id === section) && !moduleIds.includes(section)) {
        return <Navigate to={`/krsps/${moduleIds[0] ?? SERVICE_SECTIONS[0].id}`} replace />;
    }
    const timeSource = time?.source.time;

    const selectedModule = status.modules.find(m => m.id === section) ?? null;
    const activeId = status.id;
    const activeItem = integrations?.items.find(i => i.id === activeId);

    return (
        <section className="screen mod-screen">
            {failed && <div className="banner is-err" role="status"><Icon name="warn" size={15} />Не удалось обновить состояние шлюза. Показаны последние данные.</div>}
            {status.repairing && <div className="notice" role="status"><p>Модули остановлены. Изменения сохраняются в паспорт без применения.</p>{!readOnly && <button className="btn" onClick={() => navigate('/profiles/link')}>К восстановлению</button>}</div>}
            <div className="mod">
                <div className="mod-body">
                    <PanelBoundary resetKey={section}>
                        {section === 'time' ? (
                            <TimeGpsPanel
                                time={time}
                                offsetMs={offsetMs}
                                synced={synced}
                                onTimeUpdate={setTimeSnapshot}
                                readOnly={readOnly}
                            />
                        ) : selectedModule?.transport === 'can' ? (
                            <CanModulePanel
                                module={selectedModule}
                                title={MODULE_LABEL[selectedModule.id] ?? selectedModule.title}
                                devices={devices}
                                dicts={dicts}
                                busy={busy || failed}
                                readOnly={readOnly}
                                onSave={handleSaveCan}
                                onConnect={handleConnect}
                                onDisconnect={handleDisconnect}
                            />
                        ) : selectedModule?.transport === 'modbus' ? (
                            <ModbusModulePanel
                                module={selectedModule as unknown as GwModbusModule}
                                title={MODULE_LABEL[selectedModule.id] ?? selectedModule.title}
                                devices={devices}
                                tzMin={time?.tz_offset_min ?? 180}
                                dicts={dicts}
                                busy={busy || failed}
                                readOnly={readOnly}
                                onSave={handleSaveModbus}
                                onConnect={handleConnect}
                                onDisconnect={handleDisconnect}
                            />
                        ) : selectedModule ? (
                            <WebSocketModulePanel
                                module={selectedModule}
                                title={MODULE_LABEL[selectedModule.id] ?? selectedModule.title}
                                busy={busy || failed}
                                readOnly={readOnly}
                                onSave={handleSaveWs}
                                onConnect={handleConnect}
                                onDisconnect={handleDisconnect}
                            />
                        ) : null}
                    </PanelBoundary>
                </div>

                <aside className="mod-side">
                    <div className="blk-h"><h3>Конфигурация</h3></div>
                    <div className="kr-now">
                        <span className="dot acc" />
                        <b>{activeItem?.title || status.title || activeId}</b>
                        <span className="id">{activeId}</span>
                    </div>

                    <div className="blk-h"><h3>Модули конфигурации</h3></div>
                    <div className="blk-b">
                        {status.modules.map(m => (
                            <button
                                key={m.id}
                                type="button"
                                className={`mod-item${section === m.id ? ' is-on' : ''}`}
                                onClick={() => navigate(`/krsps/${m.id}`)}
                            >
                                <Icon name={m.transport === 'websocket' ? 'swap' : 'bus'} />
                                <span className="nm">{MODULE_LABEL[m.id] ?? m.title}</span>
                                <span className="sub">{m.transport}</span>
                                <span className={`dot ${DOT_TONE[connState(m)]}`} />
                            </button>
                        ))}
                        {status.modules.length === 0 && <div className="cfg-empty">В конфигурации нет модулей</div>}
                    </div>

                    <div className="blk-h"><h3>Сервис</h3></div>
                    <div className="blk-b">
                        {SERVICE_SECTIONS.map(s => (
                            <button
                                key={s.id}
                                type="button"
                                className={`mod-item${section === s.id ? ' is-on' : ''}`}
                                onClick={() => navigate(`/krsps/${s.id}`)}
                            >
                                <Icon name={s.icon} />
                                <span className="nm">{s.label}</span>
                                {s.id === 'time' && time && (
                                    <>
                                        <span className="sub">{timeSource === 'can' ? 'шина CAN' : timeSource === 'modbus' ? 'Modbus' : timeSource === 'ntp' ? 'NTP' : 'системное'}</span>
                                        <span className={`dot ${timeSource === 'can' || timeSource === 'modbus' || timeSource === 'ntp' ? 'ok' : 'warn'}`} />
                                    </>
                                )}
                            </button>
                        ))}
                    </div>
                </aside>
            </div>
        </section>
    );
}
