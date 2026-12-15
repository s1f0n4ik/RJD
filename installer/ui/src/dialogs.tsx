import { useRef, useState } from 'react';
import { call, gb, mb, uploadUsbFile, usbKind, useJob, type Job, type ProfileFile, type ReleaseView, type UsbInfo } from './api';
import type { Fleet } from './App';
import { Banner, Ico, JobPanel, Modal } from './parts';

export function LoginDialog({ fleet, usb, onClose }: { fleet: Fleet | null; usb: UsbInfo | null; onClose: () => void }) {
    const [address, setAddress] = useState(fleet?.address || usb?.settings.server || '');
    const [login, setLogin] = useState(fleet?.login || usb?.settings.login || '');
    const [password, setPassword] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [jobId, setJobId] = useState<string | null>(null);
    const job = useJob(jobId);

    const signIn = async () => {
        setBusy(true);
        setError(null);
        try {
            await call('/api/fleet/login', { address, login, password });
            setPassword('');
            onClose();
        } catch (e) {
            setError((e as Error).message);
        }
        setBusy(false);
    };
    const sync = async () => {
        try {
            setJobId((await call<Job>('/api/sync', {})).id);
        } catch (e) {
            setError((e as Error).message);
        }
    };

    if (fleet?.signed_in) {
        return <Modal title="Сервер парка" onClose={onClose} footer={<>
            <button className="btn" onClick={async () => { await call('/api/fleet/logout', {}); onClose(); }}>Выйти</button>
            <button className="btn btn--acc spacer" onClick={sync} disabled={job?.state === 'running'}>Скачать новые версии и профили</button>
        </>}>
            <div className="kv"><span className="k">Сервер</span><span className="v">{fleet.address}</span></div>
            <div className="kv"><span className="k">Вошли как</span><span className="v">{fleet.login}</span></div>
            <p className="hint">Скачиваются файлы последнего выпуска и последние ревизии стандартных профилей. То, что уже на флешке, повторно не качается.</p>
            {error && <Banner kind="err" icon="x">{error}</Banner>}
            {job && <div style={{ marginTop: 12 }}><JobPanel job={job} /></div>}
        </Modal>;
    }
    return <Modal title="Вход на сервер парка" onClose={onClose} footer={<>
        <button className="btn spacer" onClick={onClose}>Отмена</button>
        <button className="btn btn--acc" onClick={signIn} disabled={busy || !address || !login || !password}>{busy ? 'Вхожу…' : 'Войти'}</button>
    </>}>
        <div className="login">
            <p className="muted" style={{ fontSize: 12.5 }}>Нужен, чтобы скачать новые выпуски и профили и подключить изделие к серверу. Без входа приложение работает с тем, что уже на флешке.</p>
            <label className="lf"><span>Адрес сервера</span><input className="inp inp--wide inp--text" value={address} onChange={e => setAddress(e.target.value)} placeholder="monitor.example.ru" /></label>
            <label className="lf"><span>Логин</span><input className="inp inp--wide inp--text" value={login} onChange={e => setLogin(e.target.value)} /></label>
            <label className="lf"><span>Пароль</span><input className="inp inp--wide inp--text" type="password" value={password}
                onChange={e => setPassword(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') signIn(); }} /></label>
            <div className="hint">Пароль не сохраняется: вход действует, пока открыто приложение.</div>
            {error && <Banner kind="err" icon="x">{error}</Banner>}
        </div>
    </Modal>;
}

interface Added {
    name: string;
    state: 'wait' | 'run' | 'ok' | 'err';
    progress: number;
    text: string;
}

function addedText(file: File, result: ReleaseView | ProfileFile): string {
    if (usbKind(file.name) === 'release') {
        const r = result as ReleaseView;
        return `Выпуск ${r.label} · ${r.kind === 'full' ? 'полный' : `разница от ${r.base_label}`} → ${r.name}`;
    }
    const p = result as ProfileFile;
    return `Профиль «${p.name || p.file}»${p.version ? `, версия ${p.version}` : ''} → Свои`;
}

// Содержимое флешки и добавление файлов: выпуски (полные и разницы) и свои профили, без сервера парка
export function UsbDialog({ usb, onChanged, onClose }: { usb: UsbInfo | null; onChanged: () => void; onClose: () => void }) {
    const [added, setAdded] = useState<Added[]>([]);
    const [over, setOver] = useState(false);
    const input = useRef<HTMLInputElement>(null);
    const busy = added.some(a => a.state === 'wait' || a.state === 'run');
    const set = (i: number, patch: Partial<Added>) => setAdded(list => list.map((a, j) => j === i ? { ...a, ...patch } : a));

    const add = async (files: File[]) => {
        if (!files.length || busy) return;
        setAdded(files.map(f => ({ name: f.name, state: 'wait', progress: 0, text: '' })));
        // По одному: два файла сразу на флешку пишутся медленнее, чем подряд
        for (const [i, file] of files.entries()) {
            set(i, { state: 'run' });
            try {
                const result = await uploadUsbFile(file, share => set(i, { progress: share }));
                set(i, { state: 'ok', progress: 1, text: addedText(file, result) });
            } catch (e) {
                set(i, { state: 'err', text: (e as Error).message });
            }
        }
        onChanged();
    };

    const releases = usb?.releases || [];
    const latest = usb?.latest;
    const noFull = latest && !releases.some(r => r.tag === latest.tag && r.kind === 'full');
    return <Modal title="Флешка" mid onClose={busy ? undefined : onClose} footer={<>
        <span className="muted" style={{ fontSize: 12 }}>Свободно {gb(usb?.free)}</span>
        <button className="btn spacer" onClick={onClose} disabled={busy}>Закрыть</button>
    </>}>
        <input ref={input} type="file" accept=".tar,.varan" multiple hidden onChange={e => { void add([...(e.target.files || [])]); e.target.value = ''; }} />
        <button type="button" className={`pf-drop ${over ? 'is-over' : ''}`} style={{ marginTop: 0 }} disabled={busy} onClick={() => input.current?.click()}
            onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={e => { e.preventDefault(); setOver(false); void add([...e.dataTransfer.files]); }}>
            <Ico name="plus" />Добавить выпуск .tar или профиль .varan<span>или перетащите файлы сюда</span></button>
        {added.length > 0 && <div className="usb-added">{added.map((a, i) => <div key={i} className={`usb-row is-${a.state}`}>
            <b>{a.name}</b>
            {a.state === 'run' || a.state === 'wait'
                ? <div className="bar sm"><i style={{ width: `${Math.round(a.progress * 100)}%` }} /></div>
                : <span>{a.state === 'ok' ? '✓ ' : '✕ '}{a.text}</span>}
        </div>)}</div>}

        <div className="sect-t">Выпуски</div>
        {noFull && <Banner kind="warn" icon="pkg">У выпуска {latest.label} на флешке только разница. Платы не на её базе и новые платы обновить
            нечем: добавьте полный файл этого выпуска.</Banner>}
        {releases.length === 0 ? <p className="hint">Выпусков нет. Добавьте файл varan-update-….tar или скачайте с сервера парка.</p>
            : <div className="usb-list">{releases.map(r => <div key={r.name} className="usb-row">
                <b>{r.label}{r.tag === latest?.tag && <span className="tag is-acc">последний</span>}</b>
                <span>{r.kind === 'full' ? 'полный' : `разница от ${releases.find(x => x.tag === r.base)?.label || r.base_label}`} · {mb(r.size)}</span>
                <span className="usb-f">{r.name}</span>
            </div>)}</div>}
        <p className="hint">Обновление берёт самый новый выпуск: разницу, если все платы изделия на её базе, иначе полный файл.</p>

        <div className="sect-t">Профили</div>
        <div className="usb-list">
            {[...(usb?.profiles.standard || []), ...(usb?.profiles.own || [])].map(p => <div key={p.source + p.file} className="usb-row">
                <b>{p.name || p.file}<span className="tag">{p.source === 'standard' ? 'стандартный' : 'свой'}</span></b>
                <span>{p.ok ? (p.server ? `ред. ${p.server.revision}` : p.version ? `версия ${p.version}` : 'без версии') : p.error}</span>
                <span className="usb-f">{p.file}</span>
            </div>)}
        </div>
        <p className="hint">Файл профиля ложится в «Свои». Файл с тем же именем заменяется — так ставится новая версия своего профиля.
            Стандартные приходят с сервера парка.</p>
    </Modal>;
}

export function SettingsDialog({ usb, nets, onClose }: { usb: UsbInfo | null; nets: string[]; onClose: () => void }) {
    const [subnet, setSubnet] = useState(usb?.settings.subnet || '');
    const [autoPlaces, setAutoPlaces] = useState(usb?.settings.auto_places ?? true);
    const save = async () => {
        await call('/api/settings', { subnet, auto_places: autoPlaces });
        await call('/api/refresh', {});
        onClose();
    };
    return <Modal title="Настройки" mid onClose={onClose} footer={<>
        <button className="btn spacer" onClick={onClose}>Отмена</button>
        <button className="btn btn--acc" onClick={save}>Сохранить</button>
    </>}>
        <div className="sect-t">Сеть стенда</div>
        <label className="lf"><span>Подсеть стенда (пусто — заново обойти все подсети ноутбука и выбрать)</span>
            <input className="inp inp--wide" value={subnet} onChange={e => setSubnet(e.target.value)} placeholder="192.168.1.0/24" /></label>
        <div className="hint">Сейчас обхожу: {nets.join(', ') || 'нет подсетей'}.</div>
        <div className="sect-t">Профиль: места → платы</div>
        <button className={`sw ${autoPlaces ? 'is-on' : ''}`} onClick={() => setAutoPlaces(v => !v)}><i />Расставлять платы по местам сами</button>
        <div className="hint">Мастер с ядром встаёт на место мастера в профиле. Если остаётся один исполнитель и одно место — он встаёт на него.
            Несколько исполнителей расставляете вы. Выключено — все места выбираются вручную.</div>
        <div className="sect-t">Флешка</div>
        <div className="kv"><span className="k">Папка</span><span className="v">{usb?.root}</span></div>
        <div className="kv"><span className="k">Свободно</span><span className="v">{gb(usb?.free)}</span></div>
        <div className="kv"><span className="k">Выпуски</span><span className="v">{usb?.releases.map(r => `${r.label} ${r.kind === 'full' ? 'полный' : 'от ' + r.base_label} (${mb(r.size)})`).join('; ') || 'нет'}</span></div>
        <div className="kv"><span className="k">Профили</span><span className="v">стандартных {usb?.profiles.standard.length || 0}, своих {usb?.profiles.own.length || 0}</span></div>
        <div className="kv"><span className="k">Карта</span><span className="v">{usb?.maps.tiles ? gb(usb.maps.tiles_size) : 'нет'}</span></div>
        <div className="kv"><span className="k">Наборы проверки</span><span className="v">{usb?.kits.map(k => k.name).join(', ') || 'нет'}</span></div>
    </Modal>;
}
