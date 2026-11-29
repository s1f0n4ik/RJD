// Фильтр машин (карточки и карта): поиск, связь, неполадки, обнаружения, серия, профиль, организация — как в макете
import { DAY, hasErr, sorted, type Machine } from './model';

export type FacetKey = 'series' | 'org' | 'profile';
export type GroupKey = 'link' | 'prob' | 'det' | FacetKey;

export interface Filters {
    q: string;
    link: string;
    prob: string;
    det: string;
    series: Set<string>;
    org: Set<string>;
    profile: Set<string>;
}

export const emptyFilters = (): Filters => ({ q: '', link: 'all', prob: 'all', det: 'all', series: new Set(), org: new Set(), profile: new Set() });

export const FACETS: Record<FacetKey, { label: string; of: (m: Machine) => string }> = {
    series: { label: 'Серия', of: m => m.series || 'без серии' },
    org: { label: 'Организация', of: m => m.org || 'без организации' },
    profile: { label: 'Профиль', of: m => m.profile.name || 'без профиля' },
};
export const LINKS: [string, string][] = [['all', 'Все'], ['on', 'На связи'], ['off', 'Нет связи'], ['long', 'Больше суток'], ['disabled', 'Отключены']];
export const DET: [string, string][] = [['all', 'Все'], ['yes', 'Есть'], ['no', 'Нет']];
export const PROB: [string, string][] = [['all', 'Все'], ['err', 'Критичные'], ['any', 'Любые'], ['no', 'Нет']];

export const linkOk = (m: Machine, v: string) => v === 'all' || (v === 'on' && m.state === 'on') || (v === 'off' && m.state === 'off')
    || (v === 'long' && m.state === 'off' && m.link > DAY) || (v === 'disabled' && m.state === 'disabled');
// Число обнаружений неизвестно (нет снимка, журнал не ответил) — машина не попадает ни в «Есть», ни в «Нет»
export const detOk = (m: Machine, v: string) => v === 'all' || (m.det.day != null && (m.det.day > 0) === (v === 'yes'));
export const probOk = (m: Machine, v: string) => v === 'all' || (v === 'err' && hasErr(m)) || (v === 'any' && m.problems.length > 0) || (v === 'no' && !m.problems.length);
export const TESTS: Record<'link' | 'prob' | 'det', (m: Machine, v: string) => boolean> = { link: linkOk, prob: probOk, det: detOk };

export function match(f: Filters, m: Machine, skip?: GroupKey): boolean {
    const q = f.q.trim().toLowerCase();
    if (q && !`${m.name} ${m.serial} ${m.org} ${m.host}`.toLowerCase().includes(q)) return false;
    if (skip !== 'link' && !linkOk(m, f.link)) return false;
    for (const k of Object.keys(FACETS) as FacetKey[]) if (skip !== k && f[k].size && !f[k].has(FACETS[k].of(m))) return false;
    if (skip !== 'det' && !detOk(m, f.det)) return false;
    if (skip !== 'prob' && !probOk(m, f.prob)) return false;
    return true;
}

export const visible = (f: Filters, list: Machine[]) => sorted(list.filter(m => match(f, m)));
export const activeGroups = (f: Filters) => [f.link !== 'all', f.series.size > 0, f.org.size > 0, f.profile.size > 0, f.det !== 'all', f.prob !== 'all'].filter(Boolean).length;
export const facetValues = (k: FacetKey, list: Machine[]) => [...new Set(list.map(FACETS[k].of))].sort((a, b) => a.localeCompare(b, 'ru'));
export const optCount = (f: Filters, list: Machine[], k: GroupKey, v: string) =>
    list.filter(m => match(f, m, k) && (k === 'link' || k === 'prob' || k === 'det' ? TESTS[k](m, v) : FACETS[k].of(m) === v)).length;
