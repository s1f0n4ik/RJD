// Адрес возврата после входа: только портал этого сервера, машина на поддомене из одной метки с тем же портом или, без
// домена, машина на порту машин того же адреса. Проверяется конечный адрес навигации: тот, что откроет браузер по href
// node tests/next-url-check.ts
import assert from 'node:assert/strict';
import { safeNext } from '../src/next-url.ts';

const portal = new URL('https://monitor.test:18443/login?next=x');
const plain = new URL('https://10.1.2.3:18443/login');
const cases: [string | null, string, URL, string | null, number | null][] = [
    [null, 'monitor.test', portal, null, null],
    ['/admins', 'monitor.test', portal, 'https://monitor.test:18443/admins', null],
    ['https://m1.monitor.test:18443/kzt', 'monitor.test', portal, 'https://m1.monitor.test:18443/kzt', null],
    // Абсолютный адрес портала с двойной косой в пути остаётся на портале
    ['https://monitor.test:18443//evil.test/x', 'monitor.test', portal, 'https://monitor.test:18443//evil.test/x', null],
    // Другой порт, вложенный поддомен, чужой домен, http, учётные данные в адресе
    ['https://m1.monitor.test:9443/kzt', 'monitor.test', portal, null, null],
    ['https://a.b.monitor.test:18443/', 'monitor.test', portal, null, null],
    ['https://evil.test:18443/', 'monitor.test', portal, null, null],
    ['https://monitor.test.evil.test:18443/', 'monitor.test', portal, null, null],
    ['http://m1.monitor.test:18443/', 'monitor.test', portal, null, null],
    ['https://u:p@m1.monitor.test:18443/', 'monitor.test', portal, null, null],
    ['https://u:p@monitor.test:18443/', 'monitor.test', portal, null, null],
    // С доменом порт машин не действует
    ['https://monitor.test:18445/', 'monitor.test', portal, null, 18445],
    // Обратная косая, протокол-относительный адрес, управляющие символы, javascript:
    ['/\\evil.test/', 'monitor.test', portal, null, null],
    ['//evil.test/', 'monitor.test', portal, null, null],
    ['\t//evil.test/', 'monitor.test', portal, null, null],
    ['javascript:alert(1)', 'monitor.test', portal, null, null],
    // Без домена: машина — на порту машин того же адреса; поддомены, другой адрес и другой порт не принимаются
    ['https://10.1.2.3:18445/translation?x=1', '', plain, 'https://10.1.2.3:18445/translation?x=1', 18445],
    ['https://10.1.2.3:18445/', '', plain, null, null],
    ['https://10.1.2.4:18445/', '', plain, null, 18445],
    ['https://10.1.2.3:9443/', '', plain, null, 18445],
    ['http://10.1.2.3:18445/', '', plain, null, 18445],
    ['https://u:p@10.1.2.3:18445/', '', plain, null, 18445],
    ['https://m1.monitor.test:18443/', '', plain, null, 18445],
];
for (const [next, domain, here, expected, machinesPort] of cases) {
    const url = safeNext(next, domain, here, machinesPort);
    assert.equal(url ? url.href : null, expected, `${next} on ${here.href}`);
    if (url) {
        // Повторный разбор того, что уйдёт в location.assign, даёт тот же origin
        const final = new URL(url.href, here.href);
        assert.equal(final.origin, url.origin, `re-parse of ${url.href}`);
        assert.ok(final.origin === here.origin || final.hostname.endsWith('.' + domain) || final.hostname === here.hostname, `final origin of ${url.href}`);
    }
}
console.log('next-url-check: OK');
