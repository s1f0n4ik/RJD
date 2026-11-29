// Адрес возврата после входа: только портал этого сервера или машина на поддомене из одной метки с тем же портом.
// Проверяется конечный адрес навигации: тот, что откроет браузер по возвращённому href
// node tests/next-url-check.ts
import assert from 'node:assert/strict';
import { safeNext } from '../src/next-url.ts';

const portal = new URL('https://monitor.test:18443/_monitor/login?next=x');
const plain = new URL('https://10.1.2.3:18443/_monitor/login');
const cases: [string | null, string, URL, string | null][] = [
    [null, 'monitor.test', portal, null],
    ['/_monitor/admins', 'monitor.test', portal, 'https://monitor.test:18443/_monitor/admins'],
    ['/translation?x=1', '', plain, 'https://10.1.2.3:18443/translation?x=1'],
    ['https://m1.monitor.test:18443/kzt', 'monitor.test', portal, 'https://m1.monitor.test:18443/kzt'],
    // Абсолютный адрес портала с двойной косой в пути остаётся на портале
    ['https://monitor.test:18443//evil.test/x', 'monitor.test', portal, 'https://monitor.test:18443//evil.test/x'],
    // Другой порт, вложенный поддомен, чужой домен, http, учётные данные в адресе
    ['https://m1.monitor.test:9443/kzt', 'monitor.test', portal, null],
    ['https://a.b.monitor.test:18443/', 'monitor.test', portal, null],
    ['https://evil.test:18443/', 'monitor.test', portal, null],
    ['https://monitor.test.evil.test:18443/', 'monitor.test', portal, null],
    ['http://m1.monitor.test:18443/', 'monitor.test', portal, null],
    ['https://u:p@m1.monitor.test:18443/', 'monitor.test', portal, null],
    ['https://u:p@monitor.test:18443/_monitor/', 'monitor.test', portal, null],
    // Обратная косая, протокол-относительный адрес, управляющие символы, javascript:
    ['/\\evil.test/', 'monitor.test', portal, null],
    ['//evil.test/', 'monitor.test', portal, null],
    ['\t//evil.test/', 'monitor.test', portal, null],
    ['javascript:alert(1)', 'monitor.test', portal, null],
    // Без домена поддомены не принимаются
    ['https://m1.monitor.test:18443/', '', plain, null],
];
for (const [next, domain, here, expected] of cases) {
    const url = safeNext(next, domain, here);
    assert.equal(url ? url.href : null, expected, `${next} on ${here.href}`);
    if (url) {
        // Повторный разбор того, что уйдёт в location.assign, даёт тот же origin
        const final = new URL(url.href, here.href);
        assert.equal(final.origin, url.origin, `re-parse of ${url.href}`);
        assert.ok(final.origin === here.origin || final.hostname.endsWith('.' + domain), `final origin of ${url.href}`);
    }
}
console.log('next-url-check: OK');
