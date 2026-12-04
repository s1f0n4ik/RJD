import type { IconName } from '@rjd/app/Icons';
import { CARD_LABELS, compareReleases, deliveryText, dur, percent, profileText, versionText, when, type Machine } from '../model';
import { diskText } from './parts';
import rsmArt from '../assets/machines/rsm-2000-iso.webp';
import acArt from '../assets/machines/ac-01-iso.webp';
import mptArt from '../assets/machines/mpt-iso.webp';

// Общее для плитки парка и паспорта карточки: картинка, имя, связь и гирлянда состояния

// Изометрия машины по виду (как картинки машин на платах): своя у РСМ-2000 и у Искры (АС-01), у остальных — чертёж МПТ.
// Вид — из карточки; без него — по профилю
export const artOf = (series: string, profileId?: string | null) => {
    const kind = (series || profileId || '').toLowerCase();
    return /рсм|rsm/.test(kind) ? rsmArt : /ас-?01|искра|iskra|ac-?01/.test(kind) ? acArt : mptArt;
};
export const artFor = (m: Machine) => artOf(m.series, m.profile.id);

// Имя машины: у карточки на сервере — вид и заводской номер, иначе имя, которое ввели при приёме
const carded = (m: Machine) => !!(m.api.card && m.series && m.serial);
export const machineTitle = (m: Machine) => (carded(m) ? `${m.series} № ${m.serial}` : m.name);
export function Title({ m, as: Tag = 'b' }: { m: Machine; as?: 'b' | 'h1' }) {
    return carded(m) ? <Tag>{m.series}<span className="no">№ {m.serial}</span></Tag> : <Tag>{m.name}</Tag>;
}

export function LinkText({ m }: { m: Machine }) {
    if (m.state === 'on') return <>на связи <span className="num muted">{dur(m.link)}</span></>;
    if (m.state === 'off') return <>нет связи <span className="num muted">{m.api.last_seen_at ? dur(m.link) : '—'}</span></>;
    return <>отключена на сервере</>;
}
export const LINK_TIP = { on: 'На связи', off: 'Нет связи', disabled: 'Отключена на сервере' };

// ── Гирлянда: постоянные места, горит то, что требует внимания ──

export type Tone = 'err' | 'warn' | 'acc';
type Found = [Tone, string];
export type SlotKey = 'boards' | 'video' | 'services' | 'disk' | 'pos' | 'profile' | 'release' | 'card';
// short — короткое значение для чипа паспорта, lines — подробности для подсказки
export interface Slot { key: SlotKey; icon: IconName; title: string; tone: Tone | null; lines: string[]; short: string }
const RANK: Record<Tone, number> = { err: 3, warn: 2, acc: 1 };
const err = (text: string): Found => ['err', text];
const warn = (text: string): Found => ['warn', text];
const acc = (text: string): Found => ['acc', text];

// Место гирлянды: тон — самый тревожный из найденного; без находок — строка о том, что всё в порядке
function slot(key: SlotKey, icon: IconName, title: string, found: Found[], ok: string, short: string): Slot {
    const tone = found.reduce<Tone | null>((top, [t]) => (!top || RANK[t] > RANK[top] ? t : top), null);
    return { key, icon, title, tone, lines: found.length ? found.map(([, text]) => text) : [ok], short };
}

const RELEASE_BUSY = new Set(['downloading', 'transferring', 'installing']);
const PROFILE_BUSY = new Set(['downloading', 'loading', 'applying']);

// Те же правила, что у неполадок сервера (fleet.problems), плюс доставка, отзыв выпуска и карточка
export function garland(m: Machine): Slot[] {
    const s = m.api.snapshot;
    const boards = s?.boards ?? [];
    const offBoards = boards.filter(b => !b.online);
    const services = s?.services ?? [];
    const badServices = services.filter(x => !x.ok);
    const lost = m.cams?.lost ?? [];
    const pos = m.pos;
    const note = s?.position_note || m.api.identity.position_note;
    const pd = m.api.delivery?.profile;
    const rd = m.api.delivery?.release;
    const offer = m.api.release;
    const recalled = m.api.version?.recalled;
    const card = m.api.card;
    const request = card?.request;
    const current = m.api.identity.machine;
    const profile: Found[] = [];
    if (pd?.state === 'conflict') profile.push(err(`Конфликт с правками на машине${pd.conflicts?.length ? `: ${pd.conflicts.join(', ')}` : ''}`));
    else if (pd?.state === 'error') profile.push(warn(`Доставка r${pd.revision}: ${deliveryText('profile', pd).text}`));
    else if (pd && PROFILE_BUSY.has(pd.state)) profile.push(acc(`Доставка r${pd.revision}: ${deliveryText('profile', pd).text}`));
    else if (pd?.state === 'delivered') profile.push(acc(`Ревизия r${pd.revision} доставлена, ждёт применения`));
    if (m.profile.changed) profile.push(warn(m.profile.version ? `Изменён на машине после v${m.profile.version}` : 'Изменён на машине'));
    const release: Found[] = [];
    if (recalled != null) release.push(err(`Выпуск отозван${recalled ? `: ${recalled}` : ''}`));
    if (offer?.missing && compareReleases(m.ver, offer.tag) < 0) release.push(warn(`Нет файла ${offer.tag} для версии этой машины`));
    if (rd?.state === 'error') release.push(warn(deliveryText('release', rd).text));
    else if (rd && RELEASE_BUSY.has(rd.state)) release.push(acc(`${deliveryText('release', rd).text} ${rd.tag}${rd.state === 'installing' ? '' : ` — ${percent(rd)} %`}`));
    else if (rd?.state === 'delivered') release.push(acc(`Доставлен ${rd.tag}, ждёт установки`));
    if (s?.update.last_error) release.push(warn(s.update.last_error.text || 'Последнее обновление завершилось ошибкой'));
    const ver = m.ver ? versionText(m.ver, m.api.version?.number) : '—';
    return [
        slot('boards', 'dev', 'Платы', offBoards.map(b => err(`«${b.name || b.id}» не на связи`)), `Все на связи: ${boards.length}`,
            boards.length ? `${boards.length - offBoards.length}/${boards.length}` : '—'),
        slot('video', 'cam', 'Видео', lost.length ? [err(lost.length === 1 ? `Нет потока «${lost[0]}»` : `Нет потоков: ${lost.join(', ')}`)] : [],
            m.cams ? `Потоки идут: ${m.cams.on} из ${m.cams.all}` : 'Нет данных', m.cams ? `${m.cams.on}/${m.cams.all}` : '—'),
        slot('services', 'kit', 'Службы', badServices.map(x => err(x.text || `Служба ${x.name} не работает`)), 'Работают',
            services.length ? `${services.length - badServices.length}/${services.length}` : '—'),
        slot('disk', 'save', 'Диск', m.disk != null && m.disk >= 90 ? [warn(`Заполнен на ${diskText(m.disk)}`)] : [],
            m.disk == null ? 'Нет данных' : `Заполнен на ${diskText(m.disk)}`, m.disk == null ? '—' : diskText(m.disk)),
        slot('pos', 'cursor', 'Координаты', !pos ? [warn(`Нет координат${note ? `: ${note}` : ''}`)]
            : pos.stale ? [warn(pos.age == null ? 'Положение устарело, время точки неизвестно' : `Положение устарело: точка ${dur(pos.age)} назад`)] : [],
            pos?.age != null ? `Точка ${dur(pos.age)} назад` : 'Точка свежая', !pos ? 'нет' : pos.age != null ? dur(pos.age) : 'есть'),
        slot('profile', 'layers', 'Профиль', profile, profileText(m.profile),
            pd?.state === 'conflict' ? 'конфликт' : m.profile.changed ? 'изменён' : m.profile.version ? `v${m.profile.version}` : '—'),
        slot('release', 'up', 'Версия', release, m.ver ? `Версия ${ver}` : 'Версия неизвестна',
            recalled != null ? 'отозвана' : rd && RELEASE_BUSY.has(rd.state) ? (rd.state === 'installing' ? 'ставится' : `↓ ${percent(rd)} %`)
                : rd?.state === 'delivered' ? 'доставлен' : ver),
        slot('card', 'file', 'Карточка', request
            ? [warn('Машина просит сменить карточку'), ...CARD_LABELS.filter(([k]) => request[k] !== current[k])
                .map(([k, label]) => warn(`${label}: ${current[k] || 'пусто'} → ${request[k] || 'пусто'}`))]
            : card?.pending ? [acc('Правка ещё не дошла до машины')] : [], 'Совпадает с паспортом машины',
            request ? 'запрос' : card?.pending ? 'ждёт машину' : 'совпадает'),
    ];
}

// Состояние неизвестно (нет связи, отключена, снимка нет): огоньки гаснут, подсказка говорит почему
export function unknownWhy(m: Machine): string[] | null {
    if (m.state === 'on' && m.api.snapshot) return null;
    const why = [m.state === 'disabled' ? 'Машина отключена на сервере' : m.state === 'off' ? 'Нет связи — состояние неизвестно'
        : m.problems[0]?.t ?? 'Снимка состояния ещё нет'];
    if (m.state !== 'on' && m.api.snapshot_at) why.push(`Последний снимок ${when(m.api.snapshot_at)}`);
    return why;
}
