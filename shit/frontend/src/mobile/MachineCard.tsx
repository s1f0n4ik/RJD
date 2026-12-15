// Карточка машины администратора: блок на главной и экран правки (вариант A из макета)
import { useState } from 'react';
import { Icon } from '../app/Icons';
import { useSystem } from '../app/SystemContext';
import { useUnsavedGuard } from '../app/use-unsaved-guard';
import { timezoneLabel, type MachineCard } from '../screens/configurations/library-api';
import { KIND_TITLE, machineImage, machineKind } from '../screens/configurations/machine-kind';
import { ApplyBar, Field, Line } from './form';
import { changed } from './krsps-settings';

type CardFields = Pick<MachineCard, 'series' | 'serial' | 'imei' | 'tz_offset_min'>;

// Пояса UTC+2…UTC+11, как в панели карточки на рабочем месте, и текущий, если он вне списка
const ZONES = Array.from({ length: 10 }, (_, index) => (index + 2) * 60);

const cardText = (card: { series: string; serial: string; imei: string }) =>
    [card.series, card.serial && `№ ${card.serial}`, card.imei && `IMEI ${card.imei}`].filter(Boolean).join(', ') || 'пусто';

const Seps = ({ parts }: { parts: string[] }) => <span className="seps">{parts.map((p, i) => <span key={i}>{p}</span>)}</span>;

// Вид сбоку и название действующего профиля; тип машины — по интеграции профиля или шлюза
function useMachine() {
    const { activeProfile, gateway } = useSystem();
    const kind = machineKind(activeProfile?.integration ?? gateway?.id ?? '');
    return {
        kind,
        name: activeProfile ? activeProfile.name : activeProfile === null ? 'Профиль не выбран' : '',
        img: <img src={machineImage(kind)} alt={`${KIND_TITLE[kind]}, вид сбоку`} className={kind === 'rsm' || kind === 'iskra' ? '' : 'is-plan'} />,
    };
}

// Пометки сервера парка: правка ждёт ответа или отклонена
function RemoteNote({ card }: { card: MachineCard }) {
    const remote = card.remote;
    if (!remote?.managed) return null;
    if (remote.request) {
        return (
            <div className="pf-mc-note m-mc-note">
                <Icon name="clock" size={14} />
                <span>Правка отправлена на сервер парка: <b>{cardText(remote.request.card)}</b>. До ответа действует прежнее значение.</span>
            </div>
        );
    }
    if (remote.last_request?.outcome === 'rejected') {
        return (
            <div className="pf-mc-note m-mc-note is-err">
                <Icon name="warn" size={14} />
                <span>Сервер парка отклонил правку «{cardText(remote.last_request.card)}». Действует значение сервера.</span>
            </div>
        );
    }
    return null;
}

/** Блок «Машина» главной администратора: вид сбоку, профиль, тип и номер, IMEI и пояс */
export function MachineBlock({ card, onEdit }: { card: MachineCard | null | undefined; onEdit: () => void }) {
    const machine = useMachine();
    const filled = !!card && Boolean(card.series || card.serial || card.imei);
    const line = card ? [card.series, card.serial && `№ ${card.serial}`].filter(Boolean) : [];
    return (
        <>
            <div className="m-grp">
                Машина
                {card && <button type="button" className="m-lnk" onClick={onEdit}>{filled ? 'Изменить' : 'Заполнить'} ›</button>}
            </div>
            {card === undefined ? (
                <div className="m-skrows"><span className="skel" style={{ width: '62%' }} /><span className="skel" style={{ width: '44%' }} /></div>
            ) : card === null ? (
                <div className="m-cnt" style={{ paddingBottom: 12 }}>Карточка машины недоступна: мастер не ответил</div>
            ) : (
                <button type="button" className="m-mc" onClick={onEdit}>
                    {machine.img}
                    <span className="t">
                        <b>{machine.name || '—'}</b>
                        <span className={`ln${filled ? '' : ' is-none'}`}>{line.length ? <Seps parts={line} /> : 'Карточка машины не заполнена'}</span>
                        <span className="im"><Seps parts={[card.imei ? `IMEI ${card.imei}` : 'IMEI не указан', timezoneLabel(card.tz_offset_min)]} /></span>
                    </span>
                    <Icon name="chev" size={14} className="m-chev" />
                </button>
            )}
            {card && <RemoteNote card={card} />}
        </>
    );
}

/** Экран правки карточки: правки копятся, «Сохранить» отправляет карточку целиком */
export function MachineCardScreen({ card, save, onClose }: { card: MachineCard; save: (card: MachineCard) => Promise<boolean>; onClose: () => void }) {
    const machine = useMachine();
    const saved: CardFields = { series: card.series, serial: card.serial, imei: card.imei, tz_offset_min: card.tz_offset_min };
    const [draft, setDraft] = useState(saved);
    const [saving, setSaving] = useState(false);
    // Ошибку IMEI показываем, когда поле оставили недописанным, а не на каждой цифре
    const [left, setLeft] = useState(false);
    const keys = changed(draft, saved);
    const dirty = (key: keyof CardFields) => keys.includes(key);
    const imeiBad = !!draft.imei && draft.imei.length !== 15;
    const managed = !!card.remote?.managed;
    const zones = ZONES.includes(card.tz_offset_min) ? ZONES : [...ZONES, card.tz_offset_min].sort((a, b) => a - b);
    const set = <K extends keyof CardFields>(key: K, value: CardFields[K]) => setDraft(previous => ({ ...previous, [key]: value }));

    const doSave = async () => {
        setSaving(true);
        const ok = await save({ ...draft, series: draft.series.trim(), serial: draft.serial.trim() });
        setSaving(false);
        return ok;
    };
    const { guard, dialog } = useUnsavedGuard(keys.length > 0 && !saving, { save: doSave, canSave: !imeiBad, text: 'В карточке машины есть несохранённые правки.' });
    const lock = managed ? <span className="lk"><Icon name="lock" size={11} />сервер парка</span> : null;

    return (
        <section className="m-screen">
            <div className="m-sub">
                <button type="button" className="m-back" aria-label="Назад на главную" onClick={() => guard(onClose)}><Icon name="chev" /></button>
                <h2>Карточка машины</h2>
            </div>
            <div className="m-scroll">
                <div className="m-mc-hd">
                    {machine.img}
                    <div className="t">
                        <b>{machine.name || '—'}</b>
                        <div className="m-mc-line">
                            <Line parts={[
                                [draft.series || 'тип не указан', dirty('series')],
                                [draft.serial ? `№ ${draft.serial}` : 'без номера', dirty('serial')],
                                [draft.imei ? `IMEI ${draft.imei}` : 'IMEI не указан', dirty('imei')],
                                [timezoneLabel(draft.tz_offset_min), dirty('tz_offset_min')],
                            ]} />
                        </div>
                    </div>
                </div>
                <div className="m-shared"><Icon name="lock" size={12} />Одна на машину, общая для всех профилей</div>
                {managed && (
                    <div className="pf-card-note m-card-note">
                        <Icon name="lock" size={14} />
                        <span>Тип, номер и IMEI ведёт сервер парка. Их правка уйдёт на сервер запросом, и до ответа действует прежнее значение. Часовой пояс меняется сразу.</span>
                    </div>
                )}
                <RemoteNote card={card} />

                <div className="m-grp">Машина</div>
                <Field cap="Тип машины" note={lock} dirty={dirty('series')}>
                    <input className="inp inp--text is-ui" maxLength={64} placeholder="Например, АС-01" aria-label="Тип машины" value={draft.series} disabled={saving} onChange={e => set('series', e.target.value)} />
                </Field>
                <Field cap="Номер машины" note={lock} dirty={dirty('serial')}>
                    <input className="inp inp--text" maxLength={32} aria-label="Номер машины" value={draft.serial} disabled={saving} onChange={e => set('serial', e.target.value)} />
                </Field>
                <Field
                    cap="IMEI КРСПС"
                    note={<>{lock}{lock && <i className="sep" />}<span>{draft.imei.length}/15</span></>}
                    dirty={dirty('imei')}
                    error={left && imeiBad ? 'IMEI — 15 цифр' : ''}
                >
                    <input
                        className="inp inp--text"
                        inputMode="numeric"
                        maxLength={15}
                        placeholder="15 цифр"
                        aria-label="IMEI КРСПС"
                        value={draft.imei}
                        disabled={saving}
                        onChange={e => { set('imei', e.target.value.replace(/\D/g, '').slice(0, 15)); setLeft(false); }}
                        onBlur={() => setLeft(true)}
                    />
                </Field>

                <div className="m-grp">Часовой пояс машины</div>
                <Field cap="Пояс" dirty={dirty('tz_offset_min')}>
                    <div className="pf-tz" role="radiogroup" aria-label="Часовой пояс машины">
                        {zones.map(minutes => (
                            <button
                                key={minutes}
                                type="button"
                                role="radio"
                                aria-checked={minutes === draft.tz_offset_min}
                                className={`pf-tz-i num${minutes === draft.tz_offset_min ? ' is-on' : ''}`}
                                disabled={saving}
                                onClick={() => set('tz_offset_min', minutes)}
                            >
                                {timezoneLabel(minutes)}
                            </button>
                        ))}
                    </div>
                </Field>
            </div>
            <ApplyBar
                changes={keys.length}
                note={managed && keys.some(k => k !== 'tz_offset_min') ? 'Тип, номер и IMEI уйдут запросом на сервер парка' : 'Карточка одна на машину — для всех профилей'}
                error={imeiBad ? 'IMEI — 15 цифр или пусто' : ''}
                busy={saving}
                applyLabel="Сохранить"
                busyButton="Сохраняю"
                busyLabel="Сохраняю карточку…"
                onCancel={() => { setDraft(saved); setLeft(false); }}
                onApply={() => void doSave().then(ok => ok && onClose())}
            />
            {dialog}
        </section>
    );
}
