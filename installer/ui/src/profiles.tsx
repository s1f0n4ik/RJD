import { useRef, useState, type ReactNode } from 'react';
import { CORES, short, uploadProfile, type ProfileFile, type UsbInfo } from './api';
import { Banner, BlinkButton, Ico, Select } from './parts';

function emptyProfile(core: string, name: string): ProfileFile {
    return { file: '', source: 'empty', core, name, ok: true, error: null, server: null, places: [] };
}

// Карточка выбора: рамка видна всегда, слева кружок выбора — сразу понятно, где кончается вариант и куда нажать
function Choice({ on, disabled, bad, onPick, children }: { on: boolean; disabled?: boolean; bad?: boolean; onPick: () => void; children: ReactNode }) {
    return <button type="button" role="radio" aria-checked={on} className={`pfc ${on ? 'is-sel' : ''} ${bad ? 'is-bad' : ''}`} disabled={disabled} onClick={onPick}>
        <span className="pfc-r" />
        <span className="pfc-b">{children}</span>
    </button>;
}

function EmptyPicker({ value, onChange }: { value: ProfileFile | null; onChange: (p: ProfileFile | null) => void }) {
    const chosen = value?.source === 'empty' ? value : null;
    return <>
        <div className="pf-list" role="radiogroup">
            {CORES.map(c => <Choice key={c.id || 'free'} on={!!chosen && chosen.core === c.id}
                onPick={() => onChange(emptyProfile(c.id, chosen?.name && !CORES.some(x => chosen.name === `Пустой · ${x.title}`) ? chosen.name : `Пустой · ${c.title}`))}>
                <span className="pfc-t"><b>{c.title}</b></span>
                <span className="pfc-m">{c.sub}</span>
            </Choice>)}
        </div>
        {chosen && <label className="lf" style={{ marginTop: 10 }}>
            <span>Название профиля</span>
            <input className={`inp inp--wide inp--text ${chosen.name?.trim() ? '' : 'is-err'}`} maxLength={64} value={chosen.name || ''}
                onChange={e => onChange(emptyProfile(chosen.core || '', e.target.value))} />
        </label>}
    </>;
}

// Справа вместо мест: пустой профиль места не раскладывает — мастер берёт все платы реестра
export function EmptyProfileNote({ profile }: { profile: ProfileFile }) {
    const core = CORES.find(c => c.id === profile.core);
    return <div className="empty"><b>Пустой профиль · ядро «{core?.title || profile.core}»</b>
        <p>Мастер создаст профиль «{profile.name}» сам, как «Новый профиль → Пустой» в своём интерфейсе: все платы изделия и
            умолчания ядра{profile.core ? ' (правила АС КРСПС)' : ''}, без камер. Камеры, тех. зрение, 360 и отображения настраиваются потом в интерфейсе мастера.</p></div>;
}

export function ProfilePicker({ usb, value, onChange, activeName, onUploaded }: {
    usb: UsbInfo | null; value: ProfileFile | null; onChange: (p: ProfileFile | null) => void; activeName?: string; onUploaded?: () => void;
}) {
    const [tab, setTab] = useState<'standard' | 'own' | 'empty'>(value?.source || 'standard');
    const [error, setError] = useState<string | null>(null);
    const [extra, setExtra] = useState<ProfileFile[]>([]);
    const [over, setOver] = useState(false);
    const input = useRef<HTMLInputElement>(null);
    const lists = { standard: usb?.profiles.standard || [], own: [...(usb?.profiles.own || []), ...extra.filter(e => !(usb?.profiles.own || []).some(o => o.file === e.file))] };
    const seg = <div className="seg pf-seg">
        <button className={tab === 'standard' ? 'is-on' : ''} onClick={() => setTab('standard')}>Стандартные <span className="num">{lists.standard.length}</span></button>
        <button className={tab === 'own' ? 'is-on' : ''} onClick={() => setTab('own')}>Свои <span className="num">{lists.own.length}</span></button>
        <button className={tab === 'empty' ? 'is-on' : ''} onClick={() => setTab('empty')}>Пустой</button>
    </div>;
    if (tab === 'empty') return <div className="pf-pick">{seg}<EmptyPicker value={value} onChange={onChange} /></div>;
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
        {seg}
        <div className="pf-list" role="radiogroup">
            {items.length === 0 && <div className="empty" style={{ padding: 20 }}><p>{tab === 'standard'
                ? 'На флешке нет стандартных профилей. Войдите на сервер парка и скачайте их.' : 'Своих профилей нет. Загрузите файл .varan, выгруженный с мастера.'}</p></div>}
            {items.map(p => <Choice key={p.source + p.file} on={value?.file === p.file && value.source === p.source} disabled={!p.ok} bad={!p.ok} onPick={() => onChange(p)}>
                <span className="pfc-t"><b>{p.name || p.file}</b>
                    {activeName && p.name === activeName && <span className="tag is-acc">активен</span>}
                    {p.server && <span className="tag">ред. {p.server.revision}</span>}</span>
                {p.ok ? <>
                    <span className="pfc-m">{p.cameras} {plural(p.cameras || 0, 'камера', 'камеры', 'камер')}{p.neural?.length ? ' · нейросеть' : ''}</span>
                    <span className="pfc-pl">{(p.places || []).map(pl => <span key={pl.key} className={pl.master ? 'is-m' : ''} title={pl.master ? 'Место мастера' : undefined}>
                        <i />{pl.name}</span>)}</span>
                </> : <span className="pfc-m is-err">{p.error}</span>}
                <span className="pfc-f">{p.server ? 'с сервера парка' : p.version ? `версия ${p.version}` : 'файл'} · {p.file}</span>
            </Choice>)}
        </div>
        <input ref={input} type="file" accept=".varan" hidden onChange={e => upload(e.target.files?.[0])} />
        <button type="button" className={`pf-drop ${over ? 'is-over' : ''}`} onClick={() => input.current?.click()}
            onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={e => { e.preventDefault(); setOver(false); void upload(e.dataTransfer.files[0]); }}>
            <Ico name="file" />Загрузить файл .varan<span>или перетащите сюда</span></button>
        {error && <Banner kind="err" icon="x">{error}</Banner>}
    </div>;
}

function plural(n: number, one: string, few: string, many: string): string {
    return n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many;
}

function placesWord(n: number): string {
    return plural(n, 'место', 'места', 'мест');
}

// Места по ролям первого шага: мастер с ядром — на место мастера, оставшийся один исполнитель — на оставшееся одно место.
// Остальное расставляет пользователь. auto выключен — всё вручную
export function autoPlaces(profile: ProfileFile | null, boards: string[], master: string, auto: boolean): Record<string, string> {
    const out: Record<string, string> = {};
    const list = profile?.places || [];
    if (!auto || !list.length) return out;
    const own = list.find(p => p.master);
    if (own && boards.includes(master)) out[own.key] = master;
    const places = list.filter(p => !out[p.key]);
    const rest = boards.filter(ip => !Object.values(out).includes(ip));
    if (places.length === 1 && rest.length === 1) out[places[0].key] = rest[0];
    return out;
}

// roles — что выбрано на первом шаге: «мастер + исполнитель», «исполнитель»
export function PlacesEditor({ profile, boards, roles, places, onChange }: {
    profile: ProfileFile; boards: string[]; roles: Record<string, string>; places: Record<string, string>; onChange: (p: Record<string, string>) => void;
}) {
    const list = profile.places || [];
    const used = new Set(Object.values(places));
    const free = boards.filter(ip => !used.has(ip));
    const missing = list.filter(p => !places[p.key]);
    const holder = (ip: string) => list.find(p => places[p.key] === ip);
    // Плата уже стоит на другом месте — места меняются платами; у этого места платы не было — другое остаётся пустым
    const pick = (key: string, ip: string) => {
        const next = { ...places };
        const before = next[key];
        const other = list.find(p => p.key !== key && next[p.key] === ip);
        if (ip) next[key] = ip; else delete next[key];
        if (other) { if (before) next[other.key] = before; else delete next[other.key]; }
        onChange(next);
    };
    return <>
        {list.length > boards.length && <Banner kind="err" icon="x">В профиле {list.length} {placesWord(list.length)}, плат {boards.length}. Не хватает плат для: {list.slice(boards.length).map(p => `«${p.name}»`).join(', ')}.</Banner>}
        <div className="sect-t">{profile.name} · места → платы</div>
        <div className="places">{list.map(p => {
            const ip = places[p.key] || '';
            const options = [{ value: '', label: 'нет платы' }, ...boards.map(b => {
                const at = holder(b);
                return { value: b, label: b, hint: [roles[b] || 'плата', at && at.key !== p.key ? (ip ? `стоит на «${at.name}» — поменяются` : `перейдёт с «${at.name}»`) : ''].filter(Boolean).join(' · ') };
            })];
            return <div key={p.key} className={`place ${ip ? '' : 'is-empty'}`}>
                <div className="p"><b>{p.name}{p.master && <span className="tag is-acc">место мастера</span>}</b>
                    <span>{p.cameras.length} {plural(p.cameras.length, 'камера', 'камеры', 'камер')} · {p.modules.join(', ') || 'без модулей'}</span></div>
                <Select value={ip} options={options} invalid={!ip} onChange={v => pick(p.key, v)}
                    display={ip ? <span className="pl-v" title={roles[ip]}><b>{ip}</b><span>{roles[ip]?.replace('+ исполнитель', '+ исп.')}</span></span> : <span className="muted">выберите плату</span>} />
                {ip ? <BlinkButton ip={ip} label /> : <span />}
            </div>;
        })}</div>
        {missing.length > 0 && list.length <= boards.length && <div className="hint is-err">Выберите плату для мест: {missing.map(p => `«${p.name}»`).join(', ')}</div>}
        {free.length > 0 && missing.length === 0 && <div className="hint">Профилем не используются: {free.map(short).join(', ')}</div>}
    </>;
}
