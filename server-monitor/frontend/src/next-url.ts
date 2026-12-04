// После входа — туда, откуда пришли: страница портала, машина на поддомене из одной метки с тем же портом или,
// без домена, машина на порту машин того же адреса; адрес разбирается так же, как его разберёт браузер, и в навигацию
// идёт именно проверенный абсолютный адрес
export function safeNext(next: string | null, domain: string, here: { href: string; origin: string; port: string; hostname: string },
                         machinesPort: number | null = null): URL | null {
    if (!next) return null;
    let url: URL;
    try {
        url = new URL(next, here.href);
    } catch {
        return null;
    }
    if (url.username || url.password) return null;
    if (url.origin === here.origin) return url;
    if (url.protocol !== 'https:') return null;
    const label = domain && url.hostname.endsWith('.' + domain) ? url.hostname.slice(0, -domain.length - 1) : '';
    if (/^[a-z0-9-]+$/.test(label) && url.port === here.port) return url;
    // Порт 443 браузер в адресе не пишет
    if (!domain && machinesPort && url.hostname === here.hostname && url.port === (machinesPort === 443 ? '' : String(machinesPort))) return url;
    return null;
}
