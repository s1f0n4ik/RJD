import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '../../app/Icons';
import { Modal, Switch } from '../../app/Modal';
import { useToast } from '../../app/Toast';
import { MachineError, machineApi, useMachine, type LedLine, type LedSignal, type Machine, type MachineLeds, type MachineUart } from './machine-api';
import './update.css';
import './general.css';

const POLL_MS = 5000;
const TEST_S = 4;
// Сколько ждать машину после перезагрузки, прежде чем перестать показывать ожидание
const REBOOT_WAIT_MS = 5 * 60 * 1000;

type Pulse = [number, number, number];
type Blink = Pulse | Pulse[] | null;

// Рисунки мигания — как в status-leds/status-leds.py: (период, горит, сдвиг) в секундах или несколько вспышек за период
const ON: Blink = [1, 1, 0], SLOW: Blink = [2, 1, 0], EVERY_2S: Blink = [2, 0.2, 0], EVERY_1S: Blink = [1, 0.5, 0];
const TWICE_1S: Blink = [0.5, 0.25, 0];
const DOUBLE_2S: Blink = [[2, 0.15, 0], [2, 0.15, 0.35]];
const PATTERNS: Record<LedSignal, [Blink, Blink]> = {
    setup: [DOUBLE_2S, DOUBLE_2S],
    ok: [EVERY_2S, null],
    cameras_up: [TWICE_1S, null],
    camera_lost: [EVERY_2S, EVERY_1S],
    slots: [EVERY_2S, TWICE_1S],
    containers: [ON, ON],
    mc_down: [null, ON],
    boot: [SLOW, null],
    update: [[1, 0.5, 0], [1, 0.5, 0.5]],
};

// Сигналы от самого важного к норме
const SIGNALS: Array<{ id: LedSignal; label: string; rhythm: string; tm: string }> = [
    { id: 'update', label: 'Обновление и установка', rhythm: 'Попеременно по 0,5 с', tm: '' },
    { id: 'setup', label: 'Роль не назначена', rhythm: 'Плата из образа, мастер и исполнитель не включены. Оба вспыхивают дважды раз в 2 с', tm: '' },
    { id: 'boot', label: 'Запуск системы', rhythm: 'Статус ещё не получен. LED_0 горит 1 с, гаснет на 1 с', tm: 'до 180 с' },
    { id: 'mc_down', label: 'media-center не отвечает', rhythm: 'Горит LED_1', tm: '6 с' },
    { id: 'containers', label: 'Ошибка контейнеров', rhythm: 'Горят оба', tm: '10 с' },
    { id: 'slots', label: 'Ошибка слотов нейросети', rhythm: 'Кадры не уходят в соты или слот остановлен. LED_1 мигает 2 раза в секунду', tm: '10 с' },
    { id: 'camera_lost', label: 'Нет связи с камерой', rhythm: 'Дольше 30 с. LED_1 мигает раз в секунду', tm: '30 с' },
    { id: 'cameras_up', label: 'Камеры поднимаются', rhythm: 'LED_0 мигает 2 раза в секунду', tm: '< 30 с' },
    { id: 'ok', label: 'Всё в норме', rhythm: 'LED_0 вспыхивает на 0,2 с раз в 2 с, LED_1 не горит', tm: '0,2 с / 2 с' },
];
const signalOf = (id: LedSignal) => SIGNALS.find(s => s.id === id);

const lit = (blink: Blink, t: number): boolean => {
    if (!blink) return false;
    if (Array.isArray(blink[0])) return (blink as Pulse[]).some(pulse => lit(pulse, t));
    const [period, on, shift] = blink as Pulse;
    return ((t - shift) % period + period) % period < on;
};

const testValues = (elapsed: number): [boolean, boolean] => [elapsed < TEST_S / 2, elapsed >= TEST_S / 2 && elapsed < TEST_S];

const LEDS_CONSUMER = 'varan-leds';

// Ошибки — короткие и по-русски: текст службы оператору не показывается
const failText = (e: unknown, conflict: string) => {
    if (e instanceof MachineError && e.status === 502) return 'Служба обновления на машине мастера не отвечает';
    if (e instanceof MachineError && e.status === 409) return conflict;
    return 'Служба обновления вернула ошибку';
};

// Заглушка без данных: старый бэкенд без ручки, служба молчит или ответила ошибкой
const NOTICE = {
    old: ['Раздел появится после обновления системы', 'Сведения о машине мастера отдают бэкенд и служба обновления новой версии. Обновите систему в разделе «Обновление системы».'],
    down: ['Служба обновления на машине мастера не отвечает', 'Сведения о плате, светодиодах и UART6 даёт она. Проверьте, что служба update-minion запущена, и повторите.'],
    error: ['Сведения о машине не получены', 'Служба обновления вернула ошибку. Повторите позже.'],
} as const;

const rolesText = (roles: string[]) => (roles.includes('minion') ? 'мастер и исполнитель' : 'только мастер');
// Ядро забирает часть памяти себе: 16 ГБ видны как 15,5 ГиБ, поэтому вверх
const memoryText = (bytes: number | null) => (bytes ? `${Math.ceil(bytes / 2 ** 30)} ГБ` : null);

type Dialog = 'uart-on' | 'uart-off' | 'reboot' | null;

export default function GeneralSection() {
    const { machine, failed, status, put, reload } = useMachine(POLL_MS);
    const toast = useToast();
    const navigate = useNavigate();
    const [dialog, setDialog] = useState<Dialog>(null);
    const [pending, setPending] = useState<string | null>(null);
    // Перезагрузка: момент команды и видели ли машину недоступной
    const [rebootAt, setRebootAt] = useState<number | null>(null);
    const sawDown = useRef(false);
    // Проверка светодиодов: момент начала по часам страницы
    const [testAt, setTestAt] = useState<number | null>(null);

    const act = useCallback(async (key: string, run: () => Promise<Machine>, title: string, conflict: string) => {
        setPending(key);
        try {
            put(await run());
            return true;
        } catch (e) {
            toast(title, failText(e, conflict), 'err');
            return false;
        } finally {
            setPending(null);
        }
    }, [put, toast]);

    const startTest = async () => {
        if (await act('test', machineApi.test, 'Проверка не запущена', 'Линии светодиодов заняты или службы индикации нет')) {
            setTestAt(performance.now() / 1000);
        }
    };

    const reboot = async () => {
        setDialog(null);
        setPending('reboot');
        try {
            await machineApi.reboot();
            sawDown.current = false;
            setRebootAt(Date.now());
        } catch (e) {
            toast('Машина не перезагружена', failText(e, 'Идёт обновление системы, перезагрузите позже'), 'err');
        } finally {
            setPending(null);
        }
    };

    // Ожидание после перезагрузки: закрывается, когда машина пропала и снова ответила
    useEffect(() => {
        if (rebootAt === null) return;
        if (failed) sawDown.current = true;
        else if (sawDown.current) setRebootAt(null);
        if (Date.now() - rebootAt > REBOOT_WAIT_MS) setRebootAt(null);
    }, [failed, machine, rebootAt]);

    // Проверка, начатая не отсюда, тоже показывается на копии разъёма
    const serverTesting = !!machine?.leds?.testing;
    useEffect(() => {
        if (serverTesting && testAt === null) setTestAt(performance.now() / 1000);
    }, [serverTesting, testAt]);
    useEffect(() => {
        if (testAt === null) return undefined;
        const timer = window.setTimeout(() => setTestAt(null), Math.max(0, (testAt + TEST_S) * 1000 - performance.now()));
        return () => window.clearTimeout(timer);
    }, [testAt]);

    let body;
    if (!machine) {
        const [title, text] = NOTICE[status === 404 ? 'old' : status === 502 || status === 0 ? 'down' : 'error'];
        body = failed ? (
            <div className="notice">
                <Icon name="warn" className="ico" />
                <h2>{title}</h2>
                <p>{text}</p>
                <button type="button" className="btn" onClick={() => void reload()}>Повторить</button>
            </div>
        ) : <Skeleton />;
    } else {
        body = (
            <div className={`gs-wrap${failed ? ' up-stale' : ''}`}>
                <DeviceCard m={machine} />
                {machine.supported && machine.leds && machine.uart6 && (
                    <div className="gs-grid">
                        <LedsCard
                            leds={machine.leds}
                            testAt={testAt}
                            pending={pending}
                            onToggle={on => void act('leds', () => machineApi.leds(on), 'Индикация не переключена', 'Служба индикации не установлена')}
                            onTest={() => void startTest()}
                            onLevel={low => void act('level', () => machineApi.level(low), 'Уровень выходов не изменён', 'Плата не поддерживает светодиоды SPARK')}
                        />
                        <UartCard
                            uart={machine.uart6}
                            pending={pending}
                            onEnable={() => setDialog('uart-on')}
                            onDisable={() => setDialog('uart-off')}
                            onUndo={() => void act('uart', () => machineApi.uart6(machine.uart6?.state !== 'pending_on'), 'UART6 не изменён', 'Оверлея uart6-m1 нет в образе системы')}
                            onReboot={() => setDialog('reboot')}
                            onModbus={() => navigate('/krsps/modbus')}
                        />
                    </div>
                )}
            </div>
        );
    }

    const close = () => setDialog(null);
    const uartOn = async () => {
        close();
        await act('uart', () => machineApi.uart6(true), 'UART6 не включён', 'Оверлея uart6-m1 нет в образе системы');
    };
    const uartOff = async () => {
        close();
        await act('uart', () => machineApi.uart6(false), 'UART6 не выключен', 'Плата не поддерживает UART6');
    };

    return (
        <section className="screen mod-screen gs-screen">
            <div className="gs-scroll">{body}</div>

            {dialog === 'uart-on' && (
                <Modal title="Включить UART6?" className="modal--confirm up-modal" onClose={close} footer={(
                    <>
                        <button type="button" className="btn btn--ghost spacer" onClick={close}>Отмена</button>
                        <button type="button" className="btn btn--acc" onClick={() => void uartOn()}>Включить</button>
                    </>
                )}>
                    <div className="modal-b"><p className="modal-text">В /boot/orangepiEnv.txt добавится оверлей uart6-m1, прежний файл сохранится копией рядом. Порт /dev/ttyS6 появится после перезагрузки машины мастера.</p></div>
                </Modal>
            )}

            {dialog === 'uart-off' && (
                <Modal title="Выключить UART6?" className="modal--confirm up-modal" onClose={close} footer={(
                    <>
                        <button type="button" className="btn btn--ghost spacer" onClick={close}>Отмена</button>
                        <button type="button" className="btn btn--err" onClick={() => void uartOff()}>Выключить</button>
                    </>
                )}>
                    <div className="modal-b">
                        <p className="modal-text">
                            {machine?.uart6?.modbus ? 'Порт сейчас использует Modbus шлюза: обмен по RS485 остановится. ' : ''}
                            Оверлей uart6-m1 уберётся из /boot/orangepiEnv.txt, порт пропадёт после перезагрузки.
                        </p>
                    </div>
                </Modal>
            )}

            {dialog === 'reboot' && (
                <Modal title="Перезагрузить машину мастера?" className="modal--confirm up-modal" onClose={close} footer={(
                    <>
                        <button type="button" className="btn btn--ghost spacer" onClick={close}>Отмена</button>
                        <button type="button" className="btn btn--err" onClick={() => void reboot()}>Перезагрузить</button>
                    </>
                )}>
                    <div className="modal-b">
                        <p className="modal-text">
                            Веб-интерфейс будет недоступен 1–2 минуты.{' '}
                            {machine?.roles.includes('minion')
                                ? 'На этой машине работает и исполнитель: запись с его камер прервётся на время перезагрузки.'
                                : 'Запись на платах-исполнителях продолжится.'}
                        </p>
                    </div>
                </Modal>
            )}

            {rebootAt !== null && (
                <div className="overlay">
                    <div className="modal modal--confirm up-modal" role="dialog" aria-label="Перезагрузка">
                        <div className="modal-h"><h3>Машина мастера перезагружается</h3></div>
                        <div className="modal-b"><div className="gs-wait"><span className="spin" />Ждём, пока она снова ответит. Обычно 1–2 минуты.</div></div>
                    </div>
                </div>
            )}
        </section>
    );
}

function Fact({ k, v, mono = false }: { k: string; v: React.ReactNode; mono?: boolean }) {
    return <div className="up-fact"><span className="k">{k}</span><span className={`v${mono ? ' is-mono' : ''}`}>{v}</span></div>;
}

function DeviceCard({ m }: { m: Machine }) {
    const sub = [m.soc, memoryText(m.memory)].filter(Boolean).join(' · ');
    return (
        <>
            <div className="up-h"><h3>Машина мастера</h3><span className="end">сведения от службы обновления на этой машине</span></div>
            <div className="gs-dev">
                <div className="gs-id">
                    <span className="up-ib"><Icon name="dev" size={24} /></span>
                    <div className="nm"><b>{m.model ?? 'Плата не определена'}</b>{sub && <span>{sub}</span>}</div>
                </div>
                <div className="gs-facts">
                    <Fact k="Имя в реестре" v={m.name ?? 'нет в реестре'} />
                    <Fact k="Адрес" v={m.ip ?? '—'} mono={!!m.ip} />
                    <Fact k="Роли" v={rolesText(m.roles)} />
                </div>
            </div>
        </>
    );
}

const LED_TAG: Record<MachineLeds['mode'], React.ReactNode> = {
    on: <span className="tag is-ok"><i className="dot ok" />индикация работает</span>,
    off: <span className="tag">выключена</span>,
    busy: <span className="tag is-err">линии заняты</span>,
    none: <span className="tag is-warn">служба не установлена</span>,
};

function LineTag({ line }: { line: LedLine }) {
    if (line.consumer === LEDS_CONSUMER) return <span className="tag is-acc">индикация</span>;
    if (line.consumer) return <span className="tag is-err">{line.consumer}</span>;
    return <span className="tag">свободна</span>;
}

function ledNow(leds: MachineLeds, testing: boolean, second: boolean) {
    if (testing) {
        return {
            k: 'Проверка',
            b: `Горит ${second ? 'LED_1' : 'LED_0'}`,
            s: `Посмотрите на плату: должен светиться ${second ? 'правый, XS5.4' : 'левый, XS5.3'}`,
        };
    }
    if (leds.mode === 'off') return { k: 'Сейчас', b: 'Индикация выключена', s: 'Светодиоды не горят, линии свободны' };
    if (leds.mode === 'busy') return { k: 'Сейчас', b: 'Индикация не запущена', s: 'Линии держит другой процесс' };
    if (leds.mode === 'none') return { k: 'Сейчас', b: 'Служба индикации не установлена', s: 'Она ставится вместе со службой обновления' };
    const s = leds.state ? signalOf(leds.state) : undefined;
    if (!s) return { k: 'Сейчас', b: 'Состояние ещё не пришло', s: 'Служба индикации запущена' };
    return { k: 'Сейчас показывает', b: s.label, s: s.rhythm };
}

interface LedsProps {
    leds: MachineLeds;
    testAt: number | null;
    pending: string | null;
    onToggle: (on: boolean) => void;
    onTest: () => void;
    onLevel: (activeLow: boolean) => void;
}

// Уровень на ножке, при котором светодиод горит: на SPARK ключ BSS138 открывается высоким
const LEVELS: Array<[boolean, string, string]> = [
    [false, 'высоком', 'как на плате SPARK: ножка открывает ключ BSS138'],
    [true, 'низком', 'светодиод включён между питанием и ножкой'],
];

function LedsCard({ leds, testAt, pending, onToggle, onTest, onLevel }: LedsProps) {
    const root = useRef<HTMLDivElement>(null);
    const testing = testAt !== null;
    const [second, setSecond] = useState(false);
    const can = leds.mode === 'on' || leds.mode === 'off';
    const foreign = leds.lines.filter(l => l.consumer && l.consumer !== LEDS_CONSUMER);

    // Мигание без перерисовки: классы ставятся прямо на элементы раз в 50 мс
    useEffect(() => {
        const tick = () => {
            const el = root.current;
            if (!el) return;
            const t = performance.now() / 1000;
            const [a, b] = testAt !== null ? testValues(t - testAt)
                : leds.mode === 'on' && leds.state ? PATTERNS[leds.state].map(x => lit(x, t)) : [false, false];
            el.querySelectorAll<HTMLElement>('[data-xs5] .xs5-led').forEach(led => led.classList.toggle('is-lit', led.dataset.l === '0' ? a : b));
            el.querySelectorAll<HTMLElement>('[data-pat]').forEach(pair => {
                const pat = PATTERNS[pair.dataset.pat as LedSignal];
                pair.children[0]?.classList.toggle('is-lit', lit(pat[0], t));
                pair.children[1]?.classList.toggle('is-lit', lit(pat[1], t));
            });
            if (testAt !== null) setSecond(t - testAt >= TEST_S / 2);
        };
        tick();
        const timer = window.setInterval(tick, 50);
        return () => window.clearInterval(timer);
    }, [leds.mode, leds.state, testAt]);

    const now = ledNow(leds, testing, second);
    const dim = !testing && leds.mode !== 'on';

    return (
        <section className="gs-card" aria-label="Светодиоды статуса" ref={root}>
            <div className="gs-ch"><h3>Светодиоды статуса</h3><small>XS5</small>{LED_TAG[leds.mode]}</div>
            <div className="gs-cb">
                {leds.mode === 'busy' && foreign.length > 0 && (
                    <div className="banner is-err">
                        <Icon name="warn" />
                        <div className="bt">
                            <b>{foreign.map(l => l.gpio).join(', ')} {foreign.length > 1 ? 'заняты' : 'занята'} процессом {foreign[0].consumer}</b>
                            <span>Пока он работает, индикация не запустится. Его можно остановить по SSH или перезагрузить машину</span>
                        </div>
                    </div>
                )}
                {leds.mode === 'none' && (
                    <div className="banner is-warn">
                        <Icon name="warn" />
                        <div className="bt">
                            <b>Службы индикации на машине нет</b>
                            <span>Обновите систему до выпуска со службой varan-leds: она ставится вместе со службой обновления</span>
                        </div>
                    </div>
                )}

                <div className={`xs5${dim ? ' is-dim' : ''}${testing ? ' is-test' : ''}`} data-xs5>
                    <div className="xs5-plug" aria-hidden="true">
                        <i className="xs5-led l0" data-l="0" />
                        <i className="xs5-led l1" data-l="1" />
                        <div className="xs5-body">{[1, 2, 3, 4].map(n => <span key={n} className="xs5-pin"><i /></span>)}</div>
                        {[['1', '+5 В'], ['2', 'GND'], ['3', 'LED_0'], ['4', 'LED_1']].map(([n, t]) => <span key={n} className="xs5-lbl"><b>{n}</b>{t}</span>)}
                    </div>
                    <div className="xs5-now"><span className="k">{now.k}</span><b>{now.b}</b><span>{now.s}</span></div>
                </div>

                <div className="gs-kv">
                    {leds.lines.map((line, i) => (
                        <div key={line.name} className="kv">
                            <span className="k">{line.name} · контакт {i + 3}</span>
                            <span className="v">{line.gpio} · {line.chip}:{line.line} <LineTag line={line} /></span>
                        </div>
                    ))}
                    <div className="kv">
                        <span className="k">Горит при уровне</span>
                        <span className="v">
                            <span className="seg gs-seg" role="group" aria-label="Уровень на ножке, при котором горит светодиод">
                                {LEVELS.map(([low, label]) => (
                                    <button
                                        key={label}
                                        type="button"
                                        className={!!leds.active_low === low ? 'is-on' : ''}
                                        aria-pressed={!!leds.active_low === low}
                                        disabled={pending !== null || testing}
                                        onClick={() => !!leds.active_low !== low && onLevel(low)}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </span>
                            <small>{LEVELS.find(([low]) => low === !!leds.active_low)?.[2]}</small>
                        </span>
                    </div>
                </div>

                <details className="gs-leg">
                    <summary><Icon name="chev" size={14} />Что значат сигналы</summary>
                    {SIGNALS.map(s => (
                        <div key={s.id} className={`gs-leg-r${leds.mode === 'on' && !testing && s.id === leds.state ? ' is-cur' : ''}`}>
                            <span className="gs-pair" data-pat={s.id}><i className="l0" /><i className="l1" /></span>
                            <span><b>{s.label}</b> · {s.rhythm}</span>
                            <span className="tm">{s.tm}</span>
                        </div>
                    ))}
                </details>
            </div>
            <div className="gs-cf">
                <Switch on={leds.mode === 'on'} disabled={!can || pending !== null} onToggle={onToggle}>Индикация статуса</Switch>
                <button type="button" className="btn spacer" disabled={!can || testing || pending !== null} onClick={onTest}>
                    <Icon name="eye" size={15} />
                    {testing ? 'Проверка…' : 'Проверить'}
                </button>
            </div>
        </section>
    );
}

interface UartProps {
    uart: MachineUart;
    pending: string | null;
    onEnable: () => void;
    onDisable: () => void;
    onUndo: () => void;
    onReboot: () => void;
    onModbus: () => void;
}

const UART_TAG: Record<string, React.ReactNode> = {
    off: <span className="tag">выключен</span>,
    pending_on: <span className="tag is-warn">после перезагрузки</span>,
    pending_off: <span className="tag is-warn">выключится после перезагрузки</span>,
    free: <span className="tag is-ok"><i className="dot ok" />свободен</span>,
    modbus: <span className="tag is-acc"><i className="dot acc" />Modbus шлюза</span>,
    busy: <span className="tag is-err">занят</span>,
};

function UartCard({ uart, pending, onEnable, onDisable, onUndo, onReboot, onModbus }: UartProps) {
    const hasPort = uart.state === 'on' || uart.state === 'pending_off';
    const use = uart.state !== 'on' ? uart.state : uart.modbus ? 'modbus' : uart.holder ? 'busy' : 'free';
    const holderHop = uart.modbus ? ['is-ok', 'Modbus шлюза'] : uart.holder ? ['is-warn', uart.holder.name] : ['is-off', hasPort ? 'никто' : 'не открыт'];
    const overlayText = {
        off: uart.overlay_file ? 'не подключён' : 'не подключён, нет в образе системы',
        pending_on: 'добавлен, ждёт перезагрузки',
        pending_off: 'убран, ждёт перезагрузки',
        on: 'подключён',
    }[uart.state];
    const who = uart.holder ? (uart.modbus ? 'message-gateway · Modbus' : `${uart.holder.name} · pid ${uart.holder.pid}`) : hasPort ? 'никто' : '—';
    const busy = pending !== null;

    let foot;
    if (uart.state === 'off') {
        foot = <button type="button" className="btn btn--acc" disabled={busy || !uart.overlay_file} onClick={onEnable}>Включить UART6</button>;
    } else if (uart.state === 'pending_on' || uart.state === 'pending_off') {
        foot = (
            <>
                <button type="button" className="btn btn--acc" disabled={busy} onClick={onReboot}><Icon name="refresh" size={15} />Перезагрузить машину</button>
                <button type="button" className="btn btn--ghost" disabled={busy} onClick={onUndo}>{uart.state === 'pending_on' ? 'Не включать' : 'Не выключать'}</button>
            </>
        );
    } else {
        foot = (
            <>
                <button type="button" className="btn btn--ghost" disabled={busy} onClick={onDisable}>Выключить UART6</button>
                {use !== 'busy' && (
                    <button type="button" className="btn spacer" onClick={onModbus}><Icon name="gate" size={15} />{use === 'modbus' ? 'Открыть Modbus' : 'Настроить Modbus'}</button>
                )}
            </>
        );
    }

    return (
        <section className="gs-card" aria-label="UART6">
            <div className="gs-ch"><h3>UART6</h3><small>RS485 · XS7</small>{UART_TAG[use]}</div>
            <div className="gs-cb">
                {uart.state === 'pending_on' && (
                    <div className="banner is-warn"><Icon name="warn" /><div className="bt"><b>UART6 включится после перезагрузки</b><span>Оверлей добавлен в /boot/orangepiEnv.txt, копия прежнего файла лежит рядом</span></div></div>
                )}
                {uart.state === 'pending_off' && (
                    <div className="banner is-warn"><Icon name="warn" /><div className="bt"><b>UART6 выключится после перезагрузки</b><span>До перезагрузки порт продолжает работать</span></div></div>
                )}
                {use === 'busy' && uart.holder && (
                    <div className="banner is-err"><Icon name="warn" /><div className="bt"><b>Порт держит процесс {uart.holder.name}</b><span>Шлюз Modbus не сможет открыть {uart.port}, пока порт занят. Остановите процесс по SSH</span></div></div>
                )}
                <div className="gs-path" aria-label="Путь сигнала">
                    <span className={`hop ${uart.state === 'off' ? 'is-off' : uart.state === 'pending_on' ? 'is-warn' : 'is-ok'}`}>{uart.overlay}</span><span className="arr">→</span>
                    <span className={`hop ${hasPort ? 'is-ok' : 'is-off'}`}>{uart.port}</span><span className="arr">→</span>
                    <span className={`hop ${holderHop[0]}`}>{holderHop[1]}</span><span className="arr">→</span>
                    <span className="hop">RS485 · XS7</span>
                </div>
                <div className="gs-kv">
                    <div className="kv"><span className="k">Оверлей {uart.overlay}</span><span className="v">{overlayText}</span></div>
                    <div className="kv"><span className="k">Порт</span><span className="v">{hasPort ? uart.port : 'нет'}</span></div>
                    <div className="kv"><span className="k">Кто держит порт</span><span className="v">{who}</span></div>
                </div>
            </div>
            <div className="gs-cf">{foot}</div>
        </section>
    );
}

function Skeleton() {
    const card = (
        <section className="gs-card">
            <div className="gs-ch"><span className="gs-sk w30" /></div>
            <div className="gs-cb"><span className="gs-sk h24" /><span className="gs-sk w70" /><span className="gs-sk w50" /></div>
        </section>
    );
    return (
        <div className="gs-wrap">
            <div className="up-h"><h3>Машина мастера</h3></div>
            <div className="gs-dev">
                <div className="gs-id">
                    <span className="up-ib" />
                    <div className="nm gs-sk-nm"><span className="gs-sk w70 h24" /><span className="gs-sk w30" /></div>
                </div>
                <div className="gs-facts">
                    <Fact k="Имя в реестре" v={<span className="gs-sk w70" />} />
                    <Fact k="Адрес" v={<span className="gs-sk w50" />} />
                    <Fact k="Роли" v={<span className="gs-sk w70" />} />
                </div>
            </div>
            <div className="gs-grid">{card}{card}</div>
        </div>
    );
}
