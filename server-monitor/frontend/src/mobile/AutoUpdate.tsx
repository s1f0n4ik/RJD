import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Switch } from '@rjd/app/Modal';
import { Icon } from '@rjd/app/Icons';
import { useToast } from '@rjd/app/Toast';
import { api } from '../api';
import { useFleet } from '../fleet';
import { versionText, compareReleases, deliveryText } from '../model';
import { useSerialLoad } from '../screens/parts';
import { machineTitle } from '../screens/garland';
import { useCatalog, InstallModal, errorText } from '../screens/delivery';
import { Sheet } from './Phone';
import type { Machine } from '../model';

export function AutoUpdate() {
    const { machines, reload, updatedAt, loaded, error, stale } = useFleet();
    const go = useNavigate(),
        toast = useToast();
    const catalog = useCatalog(updatedAt);
    const release = catalog.data?.releases.find((r) => r.current && !r.recalled);
    const setting = useSerialLoad('fleet-auto', () => api<{ new: boolean }>('/fleet/auto-update'), updatedAt);
    const [busy, setBusy] = useState(false),
        [ask, setAsk] = useState<{ machine: Machine; title: string; sha256: string } | null>(null),
        [all, showAll] = useState(false);
    const [query, search] = useState<string | null>(null),
        [only, setOnly] = useState(false);
    const enabled = machines.filter((m) => m.api.auto_update).length;
    const installed = (m: Machine) => release && compareReleases(m.ver, release.tag) >= 0;
    const done = machines.filter(installed).length;
    const target = release ? versionText(release.tag, release.version) : '';
    const rows = machines.filter(
        (m) => (!only || !installed(m)) && `${machineTitle(m)} ${m.org}`.toLowerCase().includes((query || '').trim().toLowerCase())
    );
    async function change(path: string, on: boolean) {
        setBusy(true);
        try {
            await api(path, { method: 'PUT', json: { on } });
            await reload();
            if (path === '/fleet/auto-update') showAll(false);
        } catch (e) {
            toast('Настройка не сохранена', errorText(e), 'err');
        } finally {
            setBusy(false);
        }
    }
    function row(m: Machine) {
        const d = m.api.delivery?.release,
            o = m.api.release;
        const matches = release && d && o && !o.missing && o.tag === release.tag && d.sha256 === o.sha256;
        const ready = matches && d.state === 'delivered' && m.state === 'on' && m.install && !installed(m);
        let status = 'Ждёт доставки';
        if (m.state === 'disabled') status = 'Отключена';
        else if (installed(m)) status = 'Обновлена';
        else if (!release) status = 'Нет релиза';
        else if (m.state === 'off') status = 'Нет связи';
        else if (m.install == null) status = 'Нет данных';
        else if (!m.install) status = 'Установка запрещена';
        else if (o?.missing) status = 'Нет файла';
        else if (ready) status = 'Готова';
        else if (matches) status = deliveryText('release', d).text;
        return (
            <article key={m.id} data-machine={m.id}>
                <button className="au-name" onClick={() => go('/machines/' + m.id)}>
                    <b>
                        <i className={'sm-link ' + m.state} />
                        {machineTitle(m)}
                    </b>
                    <small>
                        <span className="num">{versionText(m.ver, m.api.version?.number)}</span> ·{' '}
                        <span className={status === 'Обновлена' ? 'sm-ok' : status === 'ставится' ? 'sm-acc' : ''}>{status}</span>
                    </small>
                </button>
                {ready && (
                    <button
                        className="btn btn--sm btn--acc-dim"
                        disabled={busy}
                        onClick={() => setAsk({ machine: m, title: target, sha256: o.sha256 })}
                    >
                        Обновить
                    </button>
                )}
                <Switch disabled={busy} on={!!m.api.auto_update} onToggle={(on) => change(`/machines/${m.id}/auto-update`, on)}>
                    <span className="sr-only">Автообновление {machineTitle(m)}</span>
                </Switch>
            </article>
        );
    }
    if (error || stale || catalog.error || !loaded)
        return (
            <section className="screen au">
                <div className="empty">
                    {!loaded && !error ? (
                        'Загрузка…'
                    ) : (
                        <>
                            <b>Данные парка не обновились</b>
                            <button className="btn" onClick={() => void reload()}>
                                Повторить
                            </button>
                        </>
                    )}
                </div>
            </section>
        );
    return (
        <section className="screen au">
            <div className="au-head">
                <h1>Автообновление</h1>
                <button aria-label="Для всех машин" onClick={() => showAll(true)}>
                    Для всех
                </button>
            </div>
            <div className="au-scroll">
                <div className="au-current">
                    <div>
                        <span>Текущий релиз</span>
                        <b className="num">{target || (catalog.error ? 'Ошибка' : catalog.data ? 'Нет' : '…')}</b>
                    </div>
                    {release && (
                        <>
                            <span>
                                Обновлено {done} из {machines.length}
                            </span>
                            <div className="bar">
                                <i style={{ width: `${(100 * done) / (machines.length || 1)}%` }} />
                            </div>
                        </>
                    )}
                </div>
                <div className="au-options">
                    <span>
                        Автоустановка · {enabled} из {machines.length}
                    </span>
                    <button aria-label="Поиск машины" onClick={() => search(query === null ? '' : null)}>
                        <Icon name="search" size={18} />
                    </button>
                </div>
                {query !== null && (
                    <input
                        autoFocus
                        className="inp"
                        placeholder="Номер, серия, организация"
                        type="search"
                        value={query}
                        onChange={(e) => search(e.target.value)}
                    />
                )}
                <div className="au-label">
                    <button aria-pressed={only} onClick={() => setOnly(!only)}>
                        {only ? 'Все машины' : 'Только без обновления'}
                    </button>
                    <span>Авто</span>
                </div>
                {rows.map(row)}
                {!rows.length && <p className="muted">Подходящих машин нет</p>}
            </div>
            {all && (
                <Sheet title="Автообновление парка" close={() => showAll(false)}>
                    <div className="ph-body au-settings">
                        <p>
                            Включено на {enabled} из {machines.length} машин. Выбор для всех заменит индивидуальные настройки.
                        </p>
                        <p>
                            После включения машины начнут устанавливать доставленный релиз, если установка разрешена. Во время установки
                            службы перезапустятся.
                        </p>
                        <button
                            className="btn btn--acc"
                            disabled={busy || enabled === machines.length}
                            onClick={() => change('/fleet/auto-update', true)}
                        >
                            Включить для всех
                        </button>
                        <button className="btn" disabled={busy || !enabled} onClick={() => change('/fleet/auto-update', false)}>
                            Выключить для всех
                        </button>
                        <Switch
                            disabled={busy || !setting.data}
                            on={!!setting.data?.new}
                            onToggle={(on) => change('/fleet/auto-update-new', on)}
                        >
                            Включать для новых машин
                        </Switch>
                    </div>
                </Sheet>
            )}
            {ask && (
                <InstallModal
                    machines={[ask.machine]}
                    what="release"
                    expected={{ sha256: ask.sha256 }}
                    title={`Установить ${ask.title} на «${machineTitle(ask.machine)}»?`}
                    onClose={() => setAsk(null)}
                />
            )}
        </section>
    );
}
