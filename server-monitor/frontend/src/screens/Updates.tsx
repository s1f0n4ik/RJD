// Экран «Обновления» (макет .most/previews/sections): паспорт текущего выпуска по парку, автообновление парка, машины на пути
// к выпуску, выпуски и профили сервера.
// Машины скачивают сами; «Установить» запускает штатный update-master на машине, если там установка разрешена
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { Modal, Switch } from '@rjd/app/Modal';
import { Select } from '@rjd/app/Select';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError, uploadFile } from '../api';
import { useSmallScreen } from '../mobile/Phone';
import { AutoUpdate } from '../mobile/AutoUpdate';
import { useFleet } from '../fleet';
import { compareReleases, date, fileText, plural, shortVer, versionText, type ApiProfile, type ApiProfileRevision, type ApiRelease, type ApiReleaseFile, type Machine } from '../model';
import { DeliveryCell, errorText, InstallModal, useCatalog } from './delivery';
import { machineTitle } from './garland';
import { Pop, useAlive, useSerialLoad } from './parts';

type Kind = 'releases' | 'profiles';

// Кнопка загрузки файла: выбор, ход отправки на кнопке, итог — уведомлением
function UploadButton({ kind, accent, onDone }: { kind: Kind; accent?: boolean; onDone: () => void }) {
    const toast = useToast();
    const alive = useAlive();
    const input = useRef<HTMLInputElement>(null);
    const [share, setShare] = useState<number | null>(null);
    const label = kind === 'releases' ? 'Загрузить релиз' : 'Загрузить профиль';
    const pick = async (file: File | undefined) => {
        if (!file) return;
        setShare(0);
        try {
            const body = await uploadFile<{ item: { tag?: string; base?: string; name?: string; revision?: number } }>(`/${kind}`, file, s => { if (alive.current) setShare(s); });
            toast(kind === 'releases' ? `Релиз ${body.item.tag} загружен${body.item.base ? ` (дельта от ${shortVer(body.item.base)})` : ' (полный файл)'}` : `Профиль «${body.item.name}» r${body.item.revision} загружен`,
                kind === 'releases' ? 'Машины на связи скачают подходящий им файл сами' : 'Машины с этим профилем скачают ревизию сами', 'ok');
            onDone();
        } catch (err) {
            if (err instanceof ApiError && err.status !== 502 && err.status !== 504) {
                toast(kind === 'releases' ? 'Релиз не загружен' : 'Профиль не загружен', errorText(err), 'err');
            } else {
                // Ответ потерян (обрыв, срок прокси): файл мог быть принят — список перечитывается, исход виден в нём
                toast('Исход загрузки неизвестен', 'Ответ сервера не пришёл. Проверьте список: файл мог быть принят.', 'info');
                onDone();
            }
        } finally {
            if (alive.current) setShare(null);
            if (input.current) input.current.value = '';
        }
    };
    return (
        <>
            <button className={`btn btn--sm${accent ? ' btn--acc' : ''}`} disabled={share !== null} onClick={() => input.current?.click()}>
                <Icon name="up" size={14} />{share === null ? label : share < 1 ? `Загрузка ${Math.floor(share * 100)} %` : 'Проверка файла…'}
            </button>
            <input ref={input} type="file" hidden accept={kind === 'releases' ? '.tar' : '.varan,.zip'} onChange={e => void pick(e.target.files?.[0])} />
        </>
    );
}

// Файл текущего выпуска, который достаётся машине (сервер выбирает по её версии); null — нет подходящего или неизвестно
function offerOf(m: Machine, tag: string) {
    const o = m.api.release;
    return o && !o.missing && o.tag === tag ? o : null;
}

function installCell(m: Machine, sha: string | undefined, ask: (m: Machine) => void) {
    const d = m.api.delivery?.release;
    const mine = d && !!sha && d.sha256 === sha;
    if (mine && d.state === 'installing') return <span className="sm-acc">ставится</span>;
    if (mine && d.state === 'installed') return <span className="sm-ok">установлен</span>;
    if (!sha) return <span className="muted">—</span>;
    if (m.state !== 'on') return <span className="muted">ждёт связи</span>;
    if (!mine || d.state !== 'delivered') return <span className="muted">после доставки</span>;
    if (!m.install) return <span className="muted">запрещена на машине</span>;
    return <button className="btn btn--sm btn--acc-dim" onClick={() => ask(m)}>Установить</button>;
}

// Где машина на пути к текущему выпуску: установлен (или новее), доставлен, идёт доставка, нет файла, ждёт связи
type Stage = 'inst' | 'deliv' | 'down' | 'miss' | 'off';
const STAGES: [Stage, string][] = [['inst', 'Установлен'], ['deliv', 'Доставлен, ждёт установки'], ['down', 'Скачивается'], ['miss', 'Нет файла для версии'], ['off', 'Ждёт связи']];
function stageOf(m: Machine, tag: string): Stage {
    if (compareReleases(m.ver, tag) >= 0) return 'inst';
    if (m.api.release?.missing) return 'miss';
    const d = m.api.delivery?.release;
    const o = offerOf(m, tag);
    if (d && o && d.sha256 === o.sha256 && (d.state === 'delivered' || d.state === 'installing')) return 'deliv';
    return m.state === 'on' ? 'down' : 'off';
}

// Паспорт текущего выпуска: номер, файлы, полоса парка и действия
function ReleaseHero({ release, machines, onAsk, onRefresh }: { release: ApiRelease; machines: Machine[]; onAsk: (list: Machine[]) => void; onRefresh: () => void }) {
    const active = machines.filter(m => m.state !== 'disabled');
    const counts = Object.fromEntries(STAGES.map(([s]) => [s, active.filter(m => stageOf(m, release.tag) === s).length])) as Record<Stage, number>;
    const ready = active.filter(m => m.state === 'on' && m.install && m.api.delivery?.release?.state === 'delivered'
        && compareReleases(m.ver, release.tag) < 0 && m.api.delivery.release.sha256 === offerOf(m, release.tag)?.sha256);
    const first = release.files[0];
    return (
        <section className="sm-uhero">
            <div>
                <span className="eyebrow">Текущий выпуск</span>
                <h1 title={release.tag} className={release.version ? '' : 'is-long'}>{versionText(release.tag, release.version)}</h1>
                <p className="meta">{release.version ? `${release.tag} · ` : ''}{first ? `загрузил ${first.uploaded_by} ${date(first.uploaded_at)} · ` : ''}{release.files.map(fileText).join(', ')}</p>
                <div className="acts">
                    <button className="btn btn--sm btn--acc" disabled={!ready.length} onClick={() => onAsk(ready)}>Установить на доставленных: {ready.length}</button>
                    <UploadButton kind="releases" onDone={onRefresh} />
                </div>
            </div>
            <div className="sm-fleet">
                <div className="sm-fleet-bar">{STAGES.map(([s]) => counts[s] ? <i key={s} className={`c-${s}`} style={{ flexGrow: counts[s] }} /> : null)}</div>
                <div className="sm-fleet-legend">{STAGES.map(([s, label]) => <span key={s} className={counts[s] ? '' : 'is-zero'}><i className={`c-${s}`} />{label} <b>{counts[s]}</b></span>)}</div>
            </div>
        </section>
    );
}

// Автообновление парка (решение 04.12.2026): машина сама ставит доставленный выпуск; выключенное — только доставка.
// Всем машинам сразу и настройка для новых карточек — на сервере
function AutoUpdatePanel({ machines }: { machines: Machine[] }) {
    const { reload } = useFleet();
    const toast = useToast();
    const alive = useAlive();
    const [busy, setBusy] = useState(false);
    const [fresh, setFresh] = useState(0);
    const setting = useSerialLoad('fleet-auto', () => api<{ new: boolean }>('/fleet/auto-update'), fresh);
    const on = machines.filter(m => m.api.auto_update).length;
    const forbidden = machines.filter(m => m.api.auto_update && m.install === false).length;
    const all = async (next: boolean) => {
        setBusy(true);
        try {
            const body = await api<{ changed: number }>('/fleet/auto-update', { method: 'PUT', json: { on: next } });
            toast(next ? 'Автообновление включено для всех машин' : 'Автообновление выключено для всех машин', `Изменено карточек: ${body.changed}`, 'ok');
            void reload();
        } catch (err) {
            toast('Автообновление не изменено', errorText(err), 'err');
        }
        if (alive.current) setBusy(false);
    };
    const setNew = async (next: boolean) => {
        try {
            await api('/fleet/auto-update-new', { method: 'PUT', json: { on: next } });
        } catch (err) {
            toast('Настройка не сохранена', errorText(err), 'err');
        }
        setFresh(n => n + 1);
    };
    return (
        <section className="sm-cp" id="sec-auto">
            <div className="sm-cp-h"><h3>Автообновление парка</h3></div>
            <p className="sm-cp-d">Машина сама скачивает текущий выпуск и сразу ставит его, без кнопки. На машине должна быть разрешена установка с сервера.
                Выключенное — выпуск только скачивается, ставят его кнопкой.</p>
            <div className="sm-cp-b">
                <div className="sm-auto">
                    <div className="sm-auto-state"><span className="big">{on}<small> из {machines.length}</small></span>
                        <p>{!machines.length ? 'Машин в парке нет.' : on === machines.length ? 'Включено на всех машинах парка.'
                            : on ? 'Включено на части машин. На остальных выпуск только скачивается.' : 'Выключено на всех машинах: выпуск скачивается, ставят его кнопкой.'}</p></div>
                    <div className="sm-auto-acts">
                        <button className="btn btn--sm btn--acc" disabled={busy || !machines.length || on === machines.length} onClick={() => void all(true)}>Включить для всех</button>
                        <button className="btn btn--sm" disabled={busy || !on} onClick={() => void all(false)}>Выключить для всех</button>
                    </div>
                </div>
                <Switch on={!!setting.data?.new} disabled={setting.data === null} onToggle={next => void setNew(next)}>Новым карточкам — включать сразу</Switch>
                {forbidden ? <span className="sm-warn sm-note">На {forbidden} {plural(forbidden, 'машине', 'машинах', 'машинах')} установка с сервера запрещена — у них выпуск только скачается.</span> : null}
            </div>
        </section>
    );
}

// Машины, которым нужен текущий выпуск: доставка, установка и автообновление каждой
function TargetsPanel({ release, machines, loaded, onAsk }: { release: ApiRelease; machines: Machine[]; loaded: boolean; onAsk: (list: Machine[]) => void }) {
    const navigate = useNavigate();
    const { reload } = useFleet();
    const toast = useToast();
    const active = machines.filter(m => m.state !== 'disabled');
    const targets = active.filter(m => compareReleases(m.ver, release.tag) < 0);
    const newer = active.filter(m => compareReleases(m.ver, release.tag) > 0).length;
    const missing = targets.filter(m => m.api.release?.missing).length;
    const toggle = async (m: Machine, on: boolean) => {
        try {
            await api(`/machines/${m.id}/auto-update`, { method: 'PUT', json: { on } });
            void reload();
        } catch (err) {
            toast('Автообновление не изменено', errorText(err), 'err');
        }
    };
    return (
        <section className="sm-cp">
            <div className="sm-cp-h"><h3>Машины на пути к {versionText(release.tag, release.version)}</h3>
                <span className="end">{targets.length ? `${targets.length} ${plural(targets.length, 'машина', 'машины', 'машин')}` : ''}{newer ? `${targets.length ? ', ' : ''}новее: ${newer}` : ''}</span></div>
            <p className="sm-cp-d">Кто ещё не на текущем выпуске. Автообновление можно переключить у каждой машины.</p>
            <div className="sm-cp-b">
                {missing ? <span className="sm-err sm-note">Для {missing} {plural(missing, 'машины', 'машин', 'машин')} нет подходящего файла: загрузите полный файл или дельту от их версии.</span> : null}
                {targets.length ? (
                    <div className="sm-uscroll">
                        <table className="sm-utab">
                            <thead><tr><th>Машина</th><th>Сейчас</th><th>Доставка</th><th>Установка</th><th>Авто</th></tr></thead>
                            <tbody>
                                {targets.map(m => {
                                    const d = m.api.delivery?.release;
                                    const o = offerOf(m, release.tag);
                                    return (
                                        <tr key={m.id}>
                                            <td><button className="sm-link-btn" onClick={() => navigate(`/machines/${m.id}`)}>{machineTitle(m)}</button></td>
                                            <td className="num">{m.ver ? versionText(m.ver, m.api.version?.number) : '—'}</td>
                                            <td>{d && o && d.sha256 === o.sha256 ? <DeliveryCell what="release" d={d} />
                                                : m.api.release?.missing ? <span className="sm-err">нет файла для её версии</span>
                                                    : <span className="muted">{!o ? '—' : m.state === 'on' ? 'ещё не начата' : 'ждёт связи'}</span>}</td>
                                            <td>{m.api.auto_update && m.install && d?.state === 'delivered' && o && d.sha256 === o.sha256
                                                ? <span className="sm-acc">поставится сама</span> : installCell(m, o?.sha256, x => onAsk([x]))}</td>
                                            <td><Switch on={!!m.api.auto_update} onToggle={next => void toggle(m, next)}><span className="sr-only">Автообновление</span></Switch></td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                ) : <span className="muted">{!loaded ? 'Загрузка…' : !active.length ? 'В парке нет действующих карточек.' : newer ? 'Остальные машины на этом выпуске или новее.' : 'Все машины парка на этом выпуске.'}</span>}
            </div>
        </section>
    );
}

// Отзыв выпуска (кривая версия): не доставляется, перестаёт быть текущим, машины на нём откатываются на предыдущую версию
function RecallModal({ release, onClose, onDone }: { release: ApiRelease; onClose: () => void; onDone: () => void }) {
    const toast = useToast();
    const alive = useAlive();
    const [reason, setReason] = useState('');
    const [busy, setBusy] = useState(false);
    const run = async () => {
        setBusy(true);
        try {
            await api('/releases/recall', { method: 'POST', json: { tag: release.tag, reason: reason.trim() } });
            toast(`Выпуск ${versionText(release.tag, release.version)} отозван`, 'Машины на нём откатятся на предыдущую версию, где разрешена установка с сервера', 'ok');
            onDone();
            if (alive.current) onClose();
        } catch (err) {
            toast('Выпуск не отозван', errorText(err), 'err');
            if (alive.current) setBusy(false);
        }
    };
    return (
        <Modal title={`Отозвать выпуск ${versionText(release.tag, release.version)}?`} onClose={onClose} className="sm-confirm"
            footer={<><button className="btn btn--ghost spacer" onClick={onClose}>Отмена</button>
                <button className="btn btn--err" disabled={busy} onClick={() => void run()}>Отозвать</button></>}>
            <div className="modal-b">
                <p className="modal-text" style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
                    Выпуск перестанет доставляться, текущим станет предыдущий неотозванный. Машины, которые его поставили, откатятся на
                    предыдущую версию сами — там, где на машине разрешена установка с сервера. Файлы выпуска остаются на сервере, отзыв можно снять.
                </p>
                <div className="sm-f">
                    <label htmlFor="recall-reason">Причина</label>
                    <input id="recall-reason" className="inp" value={reason} maxLength={200} placeholder="например, падает обнаружение на КЖТ" onChange={e => setReason(e.target.value)} />
                </div>
            </div>
        </Modal>
    );
}

const systemRange = (r: ApiProfileRevision) => r.min_system || r.max_system
    ? [r.min_system ? `от ${shortVer(r.min_system)}` : '', r.max_system ? `до ${shortVer(r.max_system)}` : ''].filter(Boolean).join(' ')
    : 'любые';

// Ревизии профиля (C4): пометки, допустимые версии системы; у выбранной — потолок и «Заменить веса» (следующая ревизия)
function RevisionsModal({ profile, onClose, onChanged }: { profile: ApiProfile; onClose: () => void; onChanged: () => void }) {
    const toast = useToast();
    const alive = useAlive();
    const input = useRef<HTMLInputElement>(null);
    const [selected, setSelected] = useState(profile.revisions[0].id);
    const r = profile.revisions.find(x => x.id === selected) ?? profile.revisions[0];
    const [ceiling, setCeiling] = useState(r.max_system);
    const [config, setConfig] = useState(r.configs.find(c => c.described)?.key ?? '');
    const [busy, setBusy] = useState(false);
    const [share, setShare] = useState<number | null>(null);
    const pick = (x: ApiProfileRevision) => {
        setSelected(x.id);
        setCeiling(x.max_system);
        setConfig(x.configs.find(c => c.described)?.key ?? '');
    };
    const saveCeiling = async () => {
        setBusy(true);
        try {
            await api(`/profiles/${r.id}/ceiling`, { method: 'PUT', json: { max_system: ceiling.trim() } });
            toast(ceiling.trim() ? `Потолок r${r.revision}: ${ceiling.trim()}` : `У r${r.revision} нет потолка`, 'Машины выше потолка получат другую допустимую ревизию', 'ok');
            onChanged();
        } catch (err) {
            toast('Потолок не сохранён', errorText(err), 'err');
        } finally {
            if (alive.current) setBusy(false);
        }
    };
    const replace = async (file: File | undefined) => {
        if (!file || !config) return;
        setShare(0);
        try {
            const body = await uploadFile<{ item: { revision: number } }>(`/profiles/${r.id}/weights?config=${encodeURIComponent(config)}`, file,
                s => { if (alive.current) setShare(s); });
            toast(`Ревизия r${body.item.revision}: новые веса ${config}`, 'Машины, у которых профиль основан на этой линии, скачают только файл весов', 'ok');
            onChanged();
        } catch (err) {
            toast('Веса не заменены', errorText(err), 'err');
        } finally {
            if (alive.current) setShare(null);
            if (input.current) input.current.value = '';
        }
    };
    const chosen = r.configs.find(c => c.key === config);
    return (
        <Modal title={`Ревизии профиля «${profile.name}»`} onClose={onClose} className="sm-revs"
            footer={<button className="btn btn--ghost spacer" onClick={onClose}>Закрыть</button>}>
            <div className="modal-b">
                <table className="tab">
                    <thead><tr><th>Ревизия</th><th>Версии системы</th><th>Загружена</th></tr></thead>
                    <tbody>
                        {profile.revisions.map(x => (
                            <tr key={x.id} className={x.id === r.id ? 'is-sel' : ''} style={{ cursor: 'pointer' }} onClick={() => pick(x)}>
                                <td className="nm">r{x.revision}{x.weights_only ? <> <span className="tag is-acc">только веса</span></> : null}
                                    {x.note ? <span className="sm-rel-sub">{x.note}</span> : null}</td>
                                <td>{systemRange(x)}</td>
                                <td className="muted">{date(x.uploaded_at)} · {x.uploaded_by}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
                <div className="sm-f" style={{ marginTop: 14 }}>
                    <label htmlFor="rev-ceiling">Потолок версии системы r{r.revision}</label>
                    <div style={{ display: 'flex', gap: 8 }}>
                        <input id="rev-ceiling" className="inp" value={ceiling} placeholder="без потолка" onChange={e => setCeiling(e.target.value)} />
                        <button className="btn btn--sm" disabled={busy || ceiling.trim() === r.max_system} onClick={() => void saveCeiling()}>Сохранить</button>
                    </div>
                    <span className="hint">{r.min_system ? `Наименьшая — ${r.min_system}, с неё выгружена ревизия. ` : ''}Вне границ ревизия не доставляется и не применяется; на установку релиза не влияет.</span>
                </div>
                <div className="sm-f">
                    <label>Заменить веса в r{r.revision}</label>
                    {r.configs.length ? (
                        <div style={{ display: 'flex', gap: 8 }}>
                            <Select value={config} options={r.configs.map(c => ({ value: c.key, label: c.key, hint: c.file, muted: !c.described }))}
                                onChange={setConfig} className="sm-prof-sel" />
                            <button className="btn btn--sm" disabled={!chosen?.described || share !== null} onClick={() => input.current?.click()}>
                                <Icon name="up" size={14} />{share === null ? 'Файл .rjdm' : share < 1 ? `Загрузка ${Math.floor(share * 100)} %` : 'Сборка ревизии…'}
                            </button>
                            <input ref={input} type="file" hidden accept=".rjdm" onChange={e => void replace(e.target.files?.[0])} />
                        </div>
                    ) : null}
                    <span className="hint">{!r.configs.length ? 'В ревизии нет конфигураций нейросети.'
                        : chosen && !chosen.described ? 'У этих весов нет описания .rjdm: заменить их можно только новой выгрузкой профиля с машины.'
                            : 'Задача, формат выхода, вход и классы с номерами должны совпасть с прежними. Сервер сохранит следующую ревизию с теми же границами.'}</span>
                </div>
            </div>
        </Modal>
    );
}

export function Updates() {
    return useSmallScreen() ? <AutoUpdate /> : <DesktopUpdates />;
}

function DesktopUpdates() {
    const { machines, updatedAt, loaded } = useFleet();
    const toast = useToast();
    const [bump, setBump] = useState(0);
    const catalog = useCatalog(`${updatedAt}:${bump}`);
    const [menu, setMenu] = useState<{ el: HTMLElement; release?: ApiRelease; profile?: ApiProfile } | null>(null);
    const [removing, setRemoving] = useState<{ release?: ApiRelease; file?: ApiReleaseFile; profile?: ApiProfile } | null>(null);
    // Окно ревизий — по ключу профиля: после изменения показывает свежий список
    const [revisionsOf, setRevisionsOf] = useState<string | null>(null);
    const refresh = () => setBump(n => n + 1);
    const [recalling, setRecalling] = useState<ApiRelease | null>(null);
    // Предмет подтверждения установки запоминается при нажатии: файл каждой машины на тот момент
    const [asking, setAsking] = useState<{ machines: Machine[]; shas: Record<number, string>; tag: string } | null>(null);
    const unrecall = async (r: ApiRelease) => {
        try {
            await api(`/releases/recall/${encodeURIComponent(r.tag)}`, { method: 'DELETE' });
            toast(`Отзыв ${versionText(r.tag, r.version)} снят`, 'Выпуск снова доставляется, если он текущий', 'ok');
        } catch (err) {
            toast('Отзыв не снят', errorText(err), 'err');
        }
        refresh();
    };
    const remove = async () => {
        const item = removing;
        setRemoving(null);
        if (!item) return;
        try {
            if (item.file) await api(`/releases/${item.file.id}`, { method: 'DELETE' });
            else if (item.profile) await api(`/profiles/${item.profile.revisions[0].id}`, { method: 'DELETE' });
        } catch (err) {
            toast('Не удалено', errorText(err), 'err');
        }
        refresh();
    };
    const data = catalog.data;
    if (!data) {
        return (
            <section className="screen"><div className="sm-scroll">
                {catalog.error
                    ? <div className="empty"><Icon name="warn" size={34} /><b>Список релизов не загрузился</b><p>Сервер не ответил.</p><button className="btn" onClick={refresh}>Повторить</button></div>
                    : <div className="sm-panel"><div style={{ padding: 16 }}><div className="skel" style={{ width: '50%' }} /></div></div>}
            </div></section>
        );
    }
    if (!data.releases.length && !data.profiles.length) {
        return (
            <section className="screen"><div className="sm-scroll">
                <div className="empty"><Icon name="up" size={34} /><b>Релизов пока нет</b>
                    <p>Загрузите файл varan-update-*.tar, собранный scripts/build-update.sh. Сервер проверит манифест и контрольные суммы частей.</p>
                    <div style={{ display: 'flex', gap: 8 }}><UploadButton kind="releases" accent onDone={refresh} /><UploadButton kind="profiles" onDone={refresh} /></div></div>
            </div></section>
        );
    }
    const current = data.releases.find(r => r.current);
    const ask = (list: Machine[]) => {
        if (current) setAsking({ machines: list, shas: Object.fromEntries(list.map(m => [m.id, offerOf(m, current.tag)?.sha256 ?? ''])), tag: current.tag });
    };
    return (
        <section className="screen">
            <div className={`sm-scroll${catalog.error ? ' sm-stale' : ''}`}>
                <div className="sm-cpage">
                    {catalog.error ? <div className="banner is-err"><Icon name="warn" size={15} />Список не обновился, показан прежний.
                        <button className="btn btn--sm" onClick={refresh}>Повторить</button></div> : null}
                    {current ? <ReleaseHero release={current} machines={machines} onAsk={ask} onRefresh={refresh} /> : (
                        <section className="sm-uhero"><div><span className="eyebrow">Текущий выпуск</span><h1>—</h1>
                            <p className="meta">Загрузите выпуск — он станет текущим, машины скачают его сами.</p>
                            <div className="acts"><UploadButton kind="releases" accent onDone={refresh} /></div></div></section>
                    )}
                    <AutoUpdatePanel machines={machines} />
                    <div className="sm-ugrid">
                        {current ? <TargetsPanel release={current} machines={machines} loaded={loaded} onAsk={ask} />
                            : <section className="sm-cp"><div className="sm-cp-h"><h3>Машины</h3></div><div className="sm-cp-b"><span className="muted">Текущего выпуска нет.</span></div></section>}
                        <div className="sm-ucol">
                            <section className="sm-cp">
                                <div className="sm-cp-h"><h3>Выпуски</h3><span className="end">{data.releases.length}</span></div>
                                <p className="sm-cp-d">Загруженные на сервер. Текущий — последний не отозванный.</p>
                                <div className="sm-cp-b">
                                    {data.releases.length ? <div className="sm-ulist">{data.releases.map(r => (
                                        <div key={r.tag} className={`sm-uitem${r.current ? ' is-cur' : ''}`}>
                                            <span className="w">
                                                <span className="t"><b className="num" title={r.tag}>{versionText(r.tag, r.version)}</b>
                                                    {r.current ? <span className="tag is-acc">текущий</span> : null}
                                                    {r.recalled ? <span className="tag is-err" title={r.recalled.reason || undefined}>отозван</span> : null}</span>
                                                <small>{date(r.uploaded_at)} · {r.files.map(fileText).join(', ')}{r.recalled?.reason ? ` · ${r.recalled.reason}` : ''}</small>
                                            </span>
                                            <span className="cnt"><span>установлен <b>{r.installed}</b></span><span>доставлен <b>{r.delivered}</b></span></span>
                                            <button className="icon-btn" aria-label="Действия" onClick={e => setMenu({ el: e.currentTarget, release: r })}><Icon name="dots" size={15} /></button>
                                        </div>
                                    ))}</div> : <span className="muted">Выпусков нет. Машины не получают обновлений.</span>}
                                </div>
                                <div className="sm-cp-f"><UploadButton kind="releases" onDone={refresh} /></div>
                            </section>
                            <section className="sm-cp">
                                <div className="sm-cp-h"><h3>Профили</h3><span className="end">{data.profiles.length}</span></div>
                                <p className="sm-cp-d">Настройки машин. Новые ревизии машины с этим профилем скачивают сами.</p>
                                <div className="sm-cp-b">
                                    {data.profiles.length ? <div className="sm-ulist">{data.profiles.map(p => (
                                        <div key={p.key} className="sm-uitem">
                                            <span className="w"><span className="t"><b title={p.key}>{p.name}</b></span>
                                                <small>{p.series || 'без серии'} · r{p.revision}{p.assigned ? ` · назначен: ${p.assigned}` : ''}</small></span>
                                            <span className="cnt"><span>применён <b>{p.applied}</b></span></span>
                                            <button className="icon-btn" aria-label="Действия" onClick={e => setMenu({ el: e.currentTarget, profile: p })}><Icon name="dots" size={15} /></button>
                                        </div>
                                    ))}</div> : <span className="muted">Профилей нет. Другой профиль назначается на карточке машины.</span>}
                                </div>
                                <div className="sm-cp-f"><UploadButton kind="profiles" onDone={refresh} /></div>
                            </section>
                        </div>
                    </div>
                </div>
            </div>
            {menu ? (
                <Pop anchor={menu.el} onClose={() => setMenu(null)}>
                    {menu.profile ? <>
                        <button onClick={() => { setRevisionsOf(menu.profile!.key); setMenu(null); }}><Icon name="up" size={14} />Ревизии и веса</button>
                        <button className="is-err" onClick={() => { setRemoving({ profile: menu.profile }); setMenu(null); }}><Icon name="trash" size={14} />Удалить ревизию r{menu.profile.revision}</button>
                    </> : null}
                    {menu.release ? <>
                        {menu.release.recalled
                            ? <button onClick={() => { void unrecall(menu.release!); setMenu(null); }}><Icon name="up" size={14} />Снять отзыв</button>
                            : <button className="is-err" onClick={() => { setRecalling(menu.release!); setMenu(null); }}><Icon name="warn" size={14} />Отозвать выпуск</button>}
                        <div className="sep" />
                        {menu.release.files.map(f => (
                            <button key={f.id} className="is-err" onClick={() => { setRemoving({ release: menu.release, file: f }); setMenu(null); }}>
                                <Icon name="trash" size={14} />{menu.release!.files.length > 1 ? `Удалить файл ${fileText(f)}` : 'Удалить выпуск'}
                            </button>
                        ))}
                    </> : null}
                </Pop>
            ) : null}
            {asking ? <InstallModal machines={asking.machines} what="release" expected={m => ({ sha256: asking.shas[m.id] })} onClose={() => setAsking(null)}
                title={asking.machines.length > 1 ? `Установить ${asking.tag} на ${asking.machines.length} машины?` : `Установить ${asking.tag} на «${asking.machines[0].name}»?`} /> : null}
            {recalling ? <RecallModal release={recalling} onClose={() => setRecalling(null)} onDone={refresh} /> : null}
            {revisionsOf && data.profiles.some(p => p.key === revisionsOf) ? (
                <RevisionsModal profile={data.profiles.find(p => p.key === revisionsOf)!} onClose={() => setRevisionsOf(null)} onChanged={refresh} />
            ) : null}
            {removing ? (
                <Modal title={removing.release && removing.file
                    ? removing.release.files.length > 1 ? `Удалить файл ${fileText(removing.file)} релиза ${removing.release.tag}?` : `Удалить релиз ${removing.release.tag}?`
                    : `Удалить ревизию r${removing.profile!.revision} профиля «${removing.profile!.name}»?`}
                    onClose={() => setRemoving(null)} className="sm-confirm"
                    footer={<><button className="btn btn--ghost spacer" onClick={() => setRemoving(null)}>Отмена</button><button className="btn btn--err" onClick={() => void remove()}>Удалить</button></>}>
                    <div className="modal-b"><p className="modal-text" style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
                        {removing.release
                            ? (removing.release.files.length > 1 ? 'Машины, которым он доставался, получат другой файл этого релиза, если он подходит к их версии. '
                                : removing.release.current ? 'Текущим станет предыдущий загруженный релиз. ' : '') + 'Доставленные на машины файлы останутся там до установки или замены.'
                            : removing.profile!.revisions.length > 1
                                ? `Машины получат предыдущую ревизию r${removing.profile!.revisions[1].revision}. Уже загруженные на машины версии останутся.`
                                : 'Это последняя ревизия: назначение профиля снимется с карточек. Уже загруженные на машины версии останутся.'}
                    </p></div>
                </Modal>
            ) : null}
        </section>
    );
}
