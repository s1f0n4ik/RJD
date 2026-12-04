import { useRef, useState } from 'react';
import { Modal } from '../../app/Modal';
import { Icon } from '../../app/Icons';
import { devicesApi, type DevicePassport, type ScanResult, type UseResult } from '../../services/devices';
import { MODULE_LABEL, ownerLabel } from './model';
import { UseChoice, type UseValue } from './UseChoice';
import { useSystem } from '../../app/SystemContext';

interface AddDeviceModalProps {
    onClose: () => void;
    onAdded: (name: string, result: UseResult) => void;
    // «Заменить…» с карточки отсутствующего устройства: окно сразу ставит плату вместо него
    replace?: { id: string; name: string } | null;
}

// Без чтения и удержания конфигурации машина платой не управляет
const REQUIRED = ['config.read', 'config.hold'];

const IP_RE = /^(\d{1,3}\.){3}\d{1,3}$/;

const passportName = (passport: DevicePassport | ScanResult): string =>
    passport.hostname?.trim() || passport.ip;

// Опрашиваемая или выбранная плата: адрес и откуда он взят — из поля или из найденных в сети
interface Target {
    ip: string;
    fromList: boolean;
}

export function AddDeviceModal({ onClose, onAdded, replace }: AddDeviceModalProps) {
    const { profileDevices } = useSystem();
    const [ip, setIp] = useState('');
    const [passport, setPassport] = useState<DevicePassport | null>(null);
    const [target, setTarget] = useState<Target | null>(null);
    const [name, setName] = useState('');
    const [probing, setProbing] = useState(false);
    const [scanning, setScanning] = useState(false);
    const [found, setFound] = useState<ScanResult[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    // Камеры устройства с id, занятыми на других устройствах, и уже добавленные на других
    const [taken, setTaken] = useState<{ ids: string[]; added: string[] }>({ ids: [], added: [] });
    const [use, setUse] = useState<UseValue>(replace ? { mode: 'replace', replace: replace.id } : { mode: 'new', replace: '' });
    // Ответ опроса прежней платы, пришедший после выбора другой, не учитывается
    const probeSeq = useRef(0);
    // Пока карточка открыта, окно не сжимается при переходе к другой плате
    const splitRef = useRef<HTMLDivElement>(null);
    const [minHeight, setMinHeight] = useState<number | undefined>();

    const typed = ip.trim();
    const ipValid = IP_RE.test(typed);
    const busy = probing || scanning || saving;
    // Старая плата без списка возможностей проверена мастером запросами; null — не известно
    const caps = passport?.capabilities ?? null;
    const outdated = !!caps && !REQUIRED.every(name => caps.includes(name));
    const unbound = !!caps && !outdated && !caps.includes('owner');
    // Добавлять нечего: устройство уже в загруженном профиле (без профиля — уже в машине). Плату машины, которую помнят
    // только другие профили, можно добавить в этот
    const present = (id: string, known: boolean) => known && (!profileDevices || id in profileDevices);
    const already = !!passport && present(passport.id, passport.known);
    const presentLabel = profileDevices ? 'уже в профиле' : 'уже в машине';
    // Карточка платы открывается справа, пока плату опрашивают или она выбрана
    const card = probing || !!passport;

    // Плата из списка найденных видна в карточке сразу по данным скана, опрос её дополняет; адрес в поле не вписывается
    const probe = async (address: string, preview?: ScanResult) => {
        const seq = ++probeSeq.current;
        const split = splitRef.current;
        if (card && split) setMinHeight(height => Math.max(height ?? 0, split.offsetHeight));
        if (preview) setIp('');
        setTarget({ ip: address, fromList: !!preview });
        setProbing(true);
        setError(null);
        setTaken({ ids: [], added: [] });
        setPassport(preview ? { ...preview, capabilities: null } : null);
        if (preview) setName(passportName(preview));
        try {
            const { device, conflicts = [], duplicates = [] } = await devicesApi.probe(address);
            if (seq !== probeSeq.current) return;
            setPassport(device);
            setName(passportName(device));
            setTaken({ ids: conflicts, added: duplicates });
        } catch (e) {
            if (seq !== probeSeq.current) return;
            setPassport(null);
            setTarget(null);
            setError(e instanceof Error ? e.message : 'Устройство не ответило');
        } finally {
            if (seq === probeSeq.current) setProbing(false);
        }
    };

    const scan = async () => {
        setScanning(true);
        setError(null);
        try {
            const { found: result } = await devicesApi.scan();
            setFound(result);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Скан не удался');
        } finally {
            setScanning(false);
        }
    };

    // force — только по кнопке «Забрать плату и добавить», не по Enter в имени
    const add = async (force = false) => {
        if (!passport) return;
        const finalName = name.trim() || passportName(passport);
        setSaving(true);
        setError(null);
        try {
            const result = await devicesApi.add({
                id: passport.id,
                ip: passport.ip,
                name: finalName,
                modules: passport.modules,
                force,
                use: use.mode,
                replace: use.mode === 'replace' ? use.replace : null,
            });
            onAdded(finalName, result);
        } catch (e) {
            setError(e instanceof Error ? e.message : 'Не удалось добавить');
            setSaving(false);
        }
    };

    const canAdd = !!passport && !already && !!name.trim() && !busy && !outdated && (use.mode !== 'replace' || !!use.replace);
    const closeCard = () => {
        probeSeq.current++;
        setProbing(false);
        setPassport(null);
        setTarget(null);
        setMinHeight(undefined);
        setTaken({ ids: [], added: [] });
    };

    return (
        <Modal
            title={replace ? `Заменить «${replace.name}»` : 'Добавить устройство'}
            className={`add-dev-modal${card ? ' has-card' : ''}`}
            onClose={onClose}
            footer={
                <>
                    <button className="btn btn--ghost spacer" onClick={onClose}>Отмена</button>
                    {passport?.owner && !already
                        ? <button className="btn btn--err" disabled={!canAdd} onClick={() => void add(true)}>Забрать плату и добавить</button>
                        : <button className="btn btn--acc" disabled={!canAdd} onClick={() => void add()}>Добавить</button>}
                </>
            }
        >
            <div className="add-dev-split" ref={splitRef} style={card && minHeight ? { minHeight } : undefined}>
            <div className="modal-b add-dev">
                <div className="addr">
                    <span className="fcap">Адрес устройства</span>
                    <div className="addr-in">
                        <input
                            className="inp mono"
                            placeholder={target?.fromList ? target.ip : '192.168.1.102'}
                            value={ip}
                            autoFocus
                            onChange={e => setIp(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter' && ipValid && !busy) void probe(typed); }}
                        />
                        {typed && (
                            <button className="btn" disabled={!ipValid || busy} onClick={() => void probe(typed)}>
                                {probing && !target?.fromList ? 'Опрос…' : 'Проверить'}
                            </button>
                        )}
                        {probing && !target?.fromList && <div className="probe-bar"><i /></div>}
                    </div>
                </div>

                {error && (
                    <div className="banner is-err">
                        <Icon name="warn" size={15} /><span>{error}</span>
                    </div>
                )}

                {found === null ? (
                    <>
                        <div className="divider">или</div>
                        <button className="btn btn--wide" disabled={scanning || saving} onClick={scan}>
                            <Icon name="search" size={15} />
                            {scanning ? 'Скан…' : (
                                <span className="seps"><span>Найти в сети</span><span>порт 7777</span></span>
                            )}
                        </button>
                        {scanning && <div className="probe-bar"><i /></div>}
                    </>
                ) : (
                    <div className="found">
                        <div className="found-h">
                            <span className="eyebrow">Найдено в сети</span>
                            <span className="tag">{found.length}</span>
                            <button className="btn btn--sm spacer" disabled={scanning || saving} onClick={scan}>
                                {scanning ? 'Скан…' : 'Повторить'}
                            </button>
                        </div>
                        {scanning && <div className="probe-bar"><i /></div>}
                        {found.length === 0 && !scanning && (
                            <div className="fnd-empty">
                                <Icon name="empty" size={28} />
                                <b>Устройства не найдены</b>
                            </div>
                        )}
                        {found.map(item => {
                            const selected = target?.ip === item.ip;
                            const inside = present(item.id, item.known);
                            return (
                                <button
                                    key={item.id}
                                    className={`fnd-row${selected ? ' is-sel' : ''}${inside ? ' is-known' : ''}`}
                                    disabled={inside || scanning || saving}
                                    aria-pressed={selected}
                                    onClick={() => { if (!selected) void probe(item.ip, item); }}
                                >
                                    <span className="fnd-main">
                                        <span className="nm">
                                            {item.hostname || item.ip}
                                            {inside && <span className="tag tag--xs">{presentLabel}</span>}
                                        </span>
                                        <span className="sub">
                                            <span className="seps">
                                                <span>{item.ip}</span>
                                                {item.modules.length
                                                    ? item.modules.map(m => <span key={m}>{MODULE_LABEL[m] ?? m}</span>)
                                                    : <span>только камеры</span>}
                                            </span>
                                        </span>
                                    </span>
                                    <span className="fnd-right">
                                        <span className="tag">{item.version ?? '—'}</span>
                                        {!inside && (item.owner
                                            ? <span className="tag is-err">у другого мастера</span>
                                            : <span className="tag is-ok">новое</span>)}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                )}
            </div>

            {card && (
                <aside className="add-dev-card" aria-label="Карточка платы" aria-busy={probing}>
                    <div className="adc-h">
                        <span className="adc-ico"><Icon name="dev" size={18} /></span>
                        <div className="adc-t">
                            <span className="fcap">Карточка платы</span>
                            {passport
                                ? <b>{passportName(passport)}</b>
                                : <span className="skel" style={{ width: 140 }} />}
                        </div>
                        <button className="x" onClick={closeCard} aria-label="Закрыть карточку платы">
                            <Icon name="x" size={14} />
                        </button>
                    </div>

                    {!passport ? (
                        <div className="pass-g is-skel">
                            <span className="k">Адрес</span><span className="v"><span className="skel" style={{ width: '50%' }} /></span>
                            <span className="k">Идентификатор</span><span className="v"><span className="skel" /></span>
                            <span className="k">Версия</span><span className="v"><span className="skel" style={{ width: '30%' }} /></span>
                            <span className="k">Модули</span><span className="v"><span className="skel" style={{ width: '55%' }} /></span>
                        </div>
                    ) : (
                        <>
                            <div className="adc-state">
                                {probing
                                    ? <><span className="dot is-wait" /><span>опрос платы…</span></>
                                    : <><span className={`dot ${passport.owner ? 'err' : 'ok'}`} /><span>на связи</span></>}
                                {already && <span className="tag is-warn tag--xs spacer">{presentLabel}</span>}
                            </div>
                            {passport.owner && !already && (
                                <div className="banner is-err">
                                    <Icon name="warn" size={15} />
                                    <span>{ownerLabel(passport.owner)}. Тот мастер потеряет управление платой, если забрать её сюда.</span>
                                </div>
                            )}
                            {outdated && !already && (
                                <div className="banner is-err">
                                    <Icon name="warn" size={15} />
                                    <span>Плата устаревшей версии: машина не сможет ею управлять. Обновите плату.</span>
                                </div>
                            )}
                            {unbound && !already && (
                                <div className="banner">
                                    <Icon name="warn" size={15} />
                                    <span>Плата без привязки к мастеру: другой мастер сможет её перехватить. Обновите плату.</span>
                                </div>
                            )}
                            <div className="pass-g">
                                <span className="k">Адрес</span>
                                <span className="v">{passport.ip}</span>
                                <span className="k">Идентификатор</span>
                                <span className="v is-wrap">{passport.id}</span>
                                <span className="k">Версия</span>
                                <span className="v">{passport.version ?? '—'}</span>
                                <span className="k">Модули</span>
                                <span className="mods-line">
                                    {passport.modules.length
                                        ? passport.modules.map(m => (
                                            <span key={m} className="tag is-acc">{MODULE_LABEL[m] ?? m}</span>
                                        ))
                                        : <span className="tag">только камеры</span>}
                                </span>
                                {taken.ids.length > 0 && (
                                    <>
                                        <span className="k">Совпадают id</span>
                                        <span className="dup-ids" data-tip="В профиле эти камеры получат свободные id">
                                            {taken.ids.map(id => <span key={id} className="tag is-warn tag--xs">{id}</span>)}
                                        </span>
                                    </>
                                )}
                                {taken.added.length > 0 && (
                                    <>
                                        <span className="k">Уже добавлены</span>
                                        <span className="dup-ids">
                                            {taken.added.map(id => <span key={id} className="tag is-err tag--xs">{id}</span>)}
                                        </span>
                                    </>
                                )}
                            </div>
                            {!already && (
                                <div className="fcell adc-name">
                                    <span className="fcap">Имя в системе</span>
                                    <input
                                        className="inp"
                                        value={name}
                                        onChange={e => setName(e.target.value)}
                                        onKeyDown={e => { if (e.key === 'Enter' && canAdd && !passport.owner) void add(); }}
                                    />
                                </div>
                            )}
                            {!already && !outdated && (
                                <UseChoice value={use} onChange={setUse} />
                            )}
                        </>
                    )}
                </aside>
            )}
            </div>
        </Modal>
    );
}
