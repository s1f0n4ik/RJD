import { useState } from 'react';
import { call, gb, mb, useJob, type Job, type UsbInfo } from './api';
import type { Fleet } from './App';
import { Banner, JobPanel, Modal } from './parts';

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

export function SettingsDialog({ usb, nets, onClose }: { usb: UsbInfo | null; nets: string[]; onClose: () => void }) {
    const [subnet, setSubnet] = useState(usb?.settings.subnet || '');
    const save = async () => {
        await call('/api/settings', { subnet });
        await call('/api/refresh', {});
        onClose();
    };
    return <Modal title="Настройки" mid onClose={onClose} footer={<>
        <button className="btn spacer" onClick={onClose}>Отмена</button>
        <button className="btn btn--acc" onClick={save}>Сохранить</button>
    </>}>
        <div className="sect-t">Сеть стенда</div>
        <label className="lf"><span>Подсеть стенда (пусто — все подсети ноутбука)</span>
            <input className="inp inp--wide" value={subnet} onChange={e => setSubnet(e.target.value)} placeholder="192.168.1.0/24" /></label>
        <div className="hint">Сейчас обхожу: {nets.join(', ') || 'нет подсетей'}.</div>
        <div className="sect-t">Флешка</div>
        <div className="kv"><span className="k">Папка</span><span className="v">{usb?.root}</span></div>
        <div className="kv"><span className="k">Свободно</span><span className="v">{gb(usb?.free)}</span></div>
        <div className="kv"><span className="k">Выпуски</span><span className="v">{usb?.releases.map(r => `${r.label} ${r.kind === 'full' ? 'полный' : 'от ' + r.base_label} (${mb(r.size)})`).join('; ') || 'нет'}</span></div>
        <div className="kv"><span className="k">Профили</span><span className="v">стандартных {usb?.profiles.standard.length || 0}, своих {usb?.profiles.own.length || 0}</span></div>
        <div className="kv"><span className="k">Карта</span><span className="v">{usb?.maps.tiles ? gb(usb.maps.tiles_size) : 'нет'}</span></div>
        <div className="kv"><span className="k">Наборы проверки</span><span className="v">{usb?.kits.map(k => k.name).join(', ') || 'нет'}</span></div>
    </Modal>;
}
