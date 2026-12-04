import { useRef, useState } from 'react';
import { short, uploadProfile, type ProfileFile, type UsbInfo } from './api';
import { Banner, BlinkButton, Ico } from './parts';

export function ProfilePicker({ usb, value, onChange, activeName, onUploaded }: {
    usb: UsbInfo | null; value: ProfileFile | null; onChange: (p: ProfileFile | null) => void; activeName?: string; onUploaded?: () => void;
}) {
    const [tab, setTab] = useState<'standard' | 'own'>(value?.source || 'standard');
    const [error, setError] = useState<string | null>(null);
    const [extra, setExtra] = useState<ProfileFile[]>([]);
    const input = useRef<HTMLInputElement>(null);
    const lists = { standard: usb?.profiles.standard || [], own: [...(usb?.profiles.own || []), ...extra.filter(e => !(usb?.profiles.own || []).some(o => o.file === e.file))] };
    const items = lists[tab];
    const upload = async (file: File | undefined) => {
        if (!file) return;
        setError(null);
        try {
            const view = await uploadProfile(file);
            setExtra(x => [...x, view]);
            setTab('own');
            onChange(view);
            onUploaded?.();
        } catch (e) {
            setError((e as Error).message);
        }
    };
    return <div className="pf-pick">
        <div className="seg" style={{ marginBottom: 8 }}>
            <button className={tab === 'standard' ? 'is-on' : ''} onClick={() => setTab('standard')}>Стандартные · {lists.standard.length}</button>
            <button className={tab === 'own' ? 'is-on' : ''} onClick={() => setTab('own')}>Свои · {lists.own.length}</button>
        </div>
        <div className="pf-list">
            {items.length === 0 && <div className="empty" style={{ padding: 20 }}><p>{tab === 'standard'
                ? 'На флешке нет стандартных профилей. Войдите на сервер парка и скачайте их.' : 'Своих профилей нет. Загрузите файл .varan, выгруженный с мастера.'}</p></div>}
            {items.map(p => <button key={p.source + p.file} className={`pf ${value?.file === p.file && value.source === p.source ? 'is-sel' : ''}`}
                disabled={!p.ok} onClick={() => onChange(p)}>
                <b>{p.name || p.file}{activeName && p.name === activeName && <span className="tag is-acc" style={{ marginLeft: 6 }}>активен</span>}</b>
                <span>{p.ok ? `${p.cameras} камер · ${p.places?.length} ${placesWord(p.places?.length || 0)}${p.neural?.length ? ' · нейросеть' : ''}` : p.error}</span>
                <span className="src">{p.server ? `ред. ${p.server.revision} · с сервера` : p.version ? `версия ${p.version}` : ''} · {p.file}</span>
            </button>)}
        </div>
        <input ref={input} type="file" accept=".varan" hidden onChange={e => upload(e.target.files?.[0])} />
        <button className="btn btn--sm btn--ghost" style={{ marginTop: 6 }} onClick={() => input.current?.click()}><Ico name="file" />Загрузить файл профиля…</button>
        {error && <Banner kind="err" icon="x">{error}</Banner>}
    </div>;
}

function placesWord(n: number): string {
    return n % 10 === 1 && n % 100 !== 11 ? 'место' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'места' : 'мест';
}

export function PlacesEditor({ profile, boards, places, onChange }: {
    profile: ProfileFile; boards: string[]; places: Record<string, string>; onChange: (p: Record<string, string>) => void;
}) {
    const list = profile.places || [];
    const used = new Set(Object.values(places));
    const free = boards.filter(ip => !used.has(ip));
    const missing = list.filter(p => !places[p.key]);
    return <>
        {list.length > boards.length && <Banner kind="err" icon="x">В профиле {list.length} {placesWord(list.length)}, плат {boards.length}. Не хватает плат для: {list.slice(boards.length).map(p => `«${p.name}»`).join(', ')}.</Banner>}
        <div className="sect-t">{profile.name} · места → платы</div>
        {list.map(p => <div key={p.key} className="place">
            <div className="p"><b>{p.name}</b><span>{p.cameras.length} камер · {p.modules.join(', ') || 'без модулей'}</span></div>
            <select className={`sel ${places[p.key] ? '' : 'is-err'}`} value={places[p.key] || ''} onChange={e => {
                const next = { ...places };
                if (e.target.value) next[p.key] = e.target.value; else delete next[p.key];
                onChange(next);
            }}>
                <option value="">нет платы</option>
                {[places[p.key], ...free].filter(Boolean).map(ip => <option key={ip} value={ip}>{ip}</option>)}
            </select>
            {places[p.key] ? <BlinkButton ip={places[p.key]} label /> : <span />}
        </div>)}
        {missing.length > 0 && list.length <= boards.length && <div className="hint is-err">Выберите плату для мест: {missing.map(p => `«${p.name}»`).join(', ')}</div>}
        {free.length > 0 && missing.length === 0 && <div className="hint">Профилем не используются: {free.map(short).join(', ')}</div>}
    </>;
}
