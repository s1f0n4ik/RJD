// Идентификатор нового видеопотока: из названия или пары «конфигурация_камера», без совпадения с занятыми.
// Мастер поток с занятым идентификатором другого устройства отвергает (409), своего — молча перезаписывает

const TRANSLIT: Record<string, string> = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
    р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** Кириллица транслитом, латиница и цифры как есть (в нижнем регистре), прочее — «_» */
export const slugOf = (name: string) => [...name.toLowerCase()].map(ch => TRANSLIT[ch] ?? ch).join('')
    .replace(/[^a-z0-9_-]+/g, '_').replace(/_+/g, '_').replace(/^[_-]+|[_-]+$/g, '');

/** Занятый идентификатор получает номер: stroyka → stroyka_2, stroyka_3… */
export function freeId(base: string, taken: Iterable<string>): string {
    const used = new Set(taken);
    if (!base || !used.has(base)) return base;
    let n = 2;
    while (used.has(`${base}_${n}`)) n++;
    return `${base}_${n}`;
}
