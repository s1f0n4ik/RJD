// После входа — туда, откуда пришли: адрес портала (без домена — и путь машины) или машина на поддомене
// из одной метки с тем же портом; адрес разбирается так же, как его разберёт браузер, и в навигацию идёт
// именно проверенный абсолютный адрес
export function safeNext(next: string | null, domain: string, here: { href: string; origin: string; port: string }): URL | null {
    if (!next) return null;
    let url: URL;
    try {
        url = new URL(next, here.href);
    } catch {
        return null;
    }
    if (url.username || url.password) return null;
    if (url.origin === here.origin) return url;
    const label = domain && url.hostname.endsWith('.' + domain) ? url.hostname.slice(0, -domain.length - 1) : '';
    if (url.protocol === 'https:' && /^[a-z0-9-]+$/.test(label) && url.port === here.port) return url;
    return null;
}
