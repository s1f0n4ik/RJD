// Экран «Обновления и профили» (макет: экран «Обновления»): релизы и профили сервера, текущий релиз по машинам.
// Машины скачивают сами; «Установить» запускает штатный update-master на машине, если там установка разрешена
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@rjd/app/Icons';
import { Modal } from '@rjd/app/Modal';
import { Select } from '@rjd/app/Select';
import { useToast } from '@rjd/app/Toast';
import { api, ApiError, uploadFile } from '../api';
import { useFleet } from '../fleet';
import { compareReleases, date, fileText, shortVer, versionText, type ApiProfile, type ApiProfileRevision, type ApiRelease, type ApiReleaseFile, type Machine } from '../model';
import { DeliveryCell, errorText, InstallModal, useCatalog } from './delivery';
import { Pop, useAlive } from './parts';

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

function CurrentRelease({ release, machines, loaded }: { release: ApiRelease; machines: Machine[]; loaded: boolean }) {
    const navigate = useNavigate();
    // Предмет подтверждения запоминается при нажатии: файл каждой машины на тот момент; сменившийся тем временем не
    // подменяет подтверждённый
    const [asking, setAsking] = useState<{ machines: Machine[]; shas: Record<number, string>; tag: string } | null>(null);
    const ask = (list: Machine[]) => setAsking({ machines: list, shas: Object.fromEntries(list.map(m => [m.id, offerOf(m, release.tag)?.sha256 ?? ''])), tag: release.tag });
    // Машины, которым нужен текущий релиз (версия старше или неизвестна, как считает агент); на более новом — отдельно.
    // Отключённые карточки не участвуют
    const active = machines.filter(m => m.state !== 'disabled');
    const targets = active.filter(m => compareReleases(m.ver, release.tag) < 0);
    const same = active.filter(m => compareReleases(m.ver, release.tag) === 0).length;
    const newer = active.filter(m => compareReleases(m.ver, release.tag) > 0).length;
    const missing = targets.filter(m => m.api.release?.missing).length;
    const ready = targets.filter(m => m.state === 'on' && m.install && m.api.delivery?.release?.state === 'delivered'
        && m.api.delivery.release.sha256 === offerOf(m, release.tag)?.sha256);
    const end = !loaded ? '' : !active.length ? 'машин нет'
        : targets.length ? `не установлен на ${targets.length}${newer ? `, новее: ${newer}` : ''}`
            : !same ? 'все машины на более новом релизе' : `установлен везде${newer ? `, новее: ${newer}` : ''}`;
    return (
        <section className="sm-panel">
            <div className="sm-panel-h"><h3 title={release.tag}>{versionText(release.tag, release.version)}</h3><span className="end">{end}</span></div>
            <div className="sm-upd-bar">
                <span className="tag is-acc"><Icon name="down" size={13} />машины скачивают сами</span><span className="spacer" />
                <button className="btn btn--sm btn--acc" disabled={!ready.length} onClick={() => ask(ready)}>Установить на доставленных: {ready.length}</button>
            </div>
            {missing ? <div className="banner is-err" style={{ margin: '0 14px 10px' }}><Icon name="warn" size={15} />
                Для {missing} {missing === 1 ? 'машины' : 'машин'} нет подходящего файла: загрузите к этому релизу полный файл или дельту от их версии.</div> : null}
            {targets.length ? (
                <table className="tab">
                    <thead><tr><th>Машина</th><th>Сейчас</th><th>Файл</th><th>Доставка</th><th>Установка</th></tr></thead>
                    <tbody>
                        {targets.map(m => {
                            const d = m.api.delivery?.release;
                            const o = offerOf(m, release.tag);
                            return (
                                <tr key={m.id}>
                                    <td className="nm"><button className="sm-link" onClick={() => navigate(`/machines/${m.id}`)}>{m.name}</button></td>
                                    <td className="src">{shortVer(m.ver)}</td>
                                    <td>{o ? fileText(o) : m.api.release?.missing ? <span className="sm-err">нет файла для её версии</span> : <span className="muted">—</span>}</td>
                                    <td>{d && o && d.sha256 === o.sha256 ? <DeliveryCell what="release" d={d} />
                                        : <span className="muted">{!o ? '—' : m.state === 'on' ? 'ещё не начата' : 'ждёт связи'}</span>}</td>
                                    <td>{installCell(m, o?.sha256, x => ask([x]))}</td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            ) : !loaded ? <div style={{ padding: 14 }}><div className="skel" style={{ width: '60%' }} /></div>
                : <div className="sm-li muted" style={{ padding: 14 }}>
                    {!active.length ? 'В парке нет действующих карточек.' : newer ? 'Остальные машины на этом релизе или новее.' : 'Все машины парка на этом релизе.'}
                </div>}
            {asking ? <InstallModal machines={asking.machines} what="release" expected={m => ({ sha256: asking.shas[m.id] })} onClose={() => setAsking(null)}
                title={asking.machines.length > 1 ? `Установить ${asking.tag} на ${asking.machines.length} машины?` : `Установить ${asking.tag} на «${asking.machines[0].name}»?`} /> : null}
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
    const { machines, updatedAt, loaded } = useFleet();
    const toast = useToast();
    const [bump, setBump] = useState(0);
    const catalog = useCatalog(`${updatedAt}:${bump}`);
    const [menu, setMenu] = useState<{ el: HTMLElement; release?: ApiRelease; file?: ApiReleaseFile; profile?: ApiProfile } | null>(null);
    const [removing, setRemoving] = useState<{ release?: ApiRelease; file?: ApiReleaseFile; profile?: ApiProfile } | null>(null);
    // Окно ревизий — по ключу профиля: после изменения показывает свежий список
    const [revisionsOf, setRevisionsOf] = useState<string | null>(null);
    const refresh = () => setBump(n => n + 1);
    const [recalling, setRecalling] = useState<ApiRelease | null>(null);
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
    return (
        <section className="screen">
            <div className={`sm-scroll${catalog.error ? ' sm-stale' : ''}`}>
                {catalog.error ? <div className="banner is-err" style={{ marginBottom: 14 }}><Icon name="warn" size={15} />Список не обновился, показан прежний.
                    <button className="btn btn--sm" onClick={refresh}>Повторить</button></div> : null}
                <div className="sm-split">
                    <div className="sm-col">
                        <section className="sm-panel">
                            <div className="sm-panel-h"><h3>Релизы</h3><span className="sm-count">{data.releases.length}</span><span className="spacer" /><UploadButton kind="releases" onDone={refresh} /></div>
                            {data.releases.length ? (
                                <table className="tab sm-rel">
                                    <thead><tr><th>Тег</th><th className="r">Доставлен</th><th className="r">Установлен</th><th /></tr></thead>
                                    <tbody>
                                        {/* Строка на файл выпуска: тег и «установлен» — у первого, доставлен — у каждого файла */}
                                        {data.releases.map(r => r.files.map((f, i) => (
                                            <tr key={f.id} className={r.current ? 'is-sel' : ''}>
                                                <td className="nm" title={`загрузил ${f.uploaded_by} ${date(f.uploaded_at)}${f.base ? `, дельта от ${f.base}` : ', полный файл'}${r.prev ? `; собран после ${r.prev}` : ''}`}>
                                                    {i === 0 ? <>{r.version ? <b>{r.version} </b> : null}<span className={r.version ? 'muted' : ''}>{r.tag}</span></> : null}
                                                    <span className="sm-rel-sub">{i === 0 && r.current ? <span className="tag is-acc sm-cur">текущий</span> : null}
                                                        {i === 0 && r.recalled ? <span className="tag is-err sm-cur" title={r.recalled.reason || undefined}>отозван</span> : null}
                                                        {fileText(f)} · {date(f.uploaded_at)}</span>
                                                </td>
                                                <td className="r num">{f.delivered}</td>
                                                <td className="r num">{i === 0 ? r.installed : null}</td>
                                                <td><button className="icon-btn" aria-label="Действия" onClick={e => setMenu({ el: e.currentTarget, release: r, file: f })}><Icon name="dots" size={15} /></button></td>
                                            </tr>
                                        )))}
                                    </tbody>
                                </table>
                            ) : <div className="sm-li muted" style={{ padding: 14 }}>Релизов нет. Машины не получают обновлений.</div>}
                        </section>
                        <section className="sm-panel">
                            <div className="sm-panel-h"><h3>Профили</h3><span className="sm-count">{data.profiles.length}</span><span className="spacer" /><UploadButton kind="profiles" onDone={refresh} /></div>
                            {data.profiles.length ? (
                                <table className="tab">
                                    <thead><tr><th>Профиль</th><th>Серия</th><th className="r">Ревизия</th><th className="r">Применён на</th><th /></tr></thead>
                                    <tbody>
                                        {data.profiles.map(p => (
                                            <tr key={p.key}>
                                                <td className="nm" title={p.key}>{p.name}{p.assigned ? <span className="muted"> · назначен: {p.assigned}</span> : null}</td>
                                                <td>{p.series || <span className="muted">—</span>}</td>
                                                <td className="r num">r{p.revision}</td>
                                                <td className="r num">{p.applied}</td>
                                                <td><button className="icon-btn" aria-label="Действия" onClick={e => setMenu({ el: e.currentTarget, profile: p })}><Icon name="dots" size={15} /></button></td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            ) : <div className="sm-li muted" style={{ padding: 14 }}>Профилей нет. Новые ревизии профиля машины скачивают сами, другой профиль назначается на карточке.</div>}
                        </section>
                    </div>
                    {current ? <CurrentRelease release={current} machines={machines} loaded={loaded} />
                        : <section className="sm-panel"><div className="sm-panel-h"><h3>Текущий релиз</h3></div><div className="sm-li muted" style={{ padding: 14 }}>Загрузите релиз — он станет текущим.</div></section>}
                </div>
            </div>
            {menu ? (
                <Pop anchor={menu.el} onClose={() => setMenu(null)}>
                    {menu.profile ? <button onClick={() => { setRevisionsOf(menu.profile!.key); setMenu(null); }}><Icon name="up" size={14} />Ревизии и веса</button> : null}
                    {menu.release ? (menu.release.recalled
                        ? <button onClick={() => { void unrecall(menu.release!); setMenu(null); }}><Icon name="up" size={14} />Снять отзыв</button>
                        : <button className="is-err" onClick={() => { setRecalling(menu.release!); setMenu(null); }}><Icon name="warn" size={14} />Отозвать выпуск</button>) : null}
                    <button className="is-err" onClick={() => { setRemoving({ release: menu.release, file: menu.file, profile: menu.profile }); setMenu(null); }}>
                        <Icon name="trash" size={14} />{menu.release ? (menu.release.files.length > 1 ? 'Удалить файл' : 'Удалить релиз') : `Удалить ревизию r${menu.profile!.revision}`}
                    </button>
                </Pop>
            ) : null}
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
