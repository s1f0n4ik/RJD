// Вход и выход интерфейса (A-10, A-14, B4): выход подтверждается ответом машины, вход не определён — не «ЛВС»,
// ответ прежней сессии не стирает новую, удалённый вход не хранит токен в общем localStorage, отказы входного прокси
// (X-Monitor-Portal) ведут на портал, вкладка другой машины перезагружается (X-Monitor-Machine), вход и выход — в одной
// очереди, тело ответа ограничено тем же сроком. Модуль utils/auth.ts (без импортов) переводится TypeScript и
// запускается в Node с подставным окружением; каждая группа — свой экземпляр модуля
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'src/utils/auth.ts'), 'utf8')
    .replace('import.meta.env.VITE_FULL_AUTH', '"false"')
    .replace('REQUEST_TIMEOUT_MS = 8_000', 'REQUEST_TIMEOUT_MS = 300');
if (!source.includes('REQUEST_TIMEOUT_MS = 300')) throw new Error('auth-session-check: request timeout not found in auth.ts');
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;

const store = new Map();
const events = [];
const visits = [];
let answer = () => Promise.resolve(new Response(null, { status: 204 }));
const sent = [];
globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
};
// Как в браузере: window — сам глобальный объект, fetch модуля и window.fetch — одно и то же
globalThis.window = globalThis;
Object.defineProperty(globalThis, 'location', {
    value: { href: 'https://m.example/app/settings', origin: 'https://m.example', assign: url => visits.push(url), reload: () => visits.push('reload') },
    configurable: true,
});
const base = (input, init) => { sent.push({ input: String(input), headers: new Headers(init?.headers) }); return answer(input, init); };
globalThis.dispatchEvent = event => events.push(event);
let instance = 0;
const dataUrl = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
let authUrl = '';
// Новый экземпляр модуля: своё состояние (политика, сессия, номер машины, уход со страницы) и свой перехват fetch
const fresh = async () => {
    globalThis.fetch = base;
    instance += 1;
    authUrl = dataUrl(`${output}\n// ${instance}`);
    return import(authUrl);
};
const assert = (ok, what) => { if (!ok) { console.error(`auth-session-check: FAIL ${what}`); process.exit(1); } };
const reply = (status, headers = {}) => () => Promise.resolve(new Response(status === 204 ? null : '', { status, headers }));
const json = (body, headers = {}) => () => Promise.resolve(Response.json(body, { headers }));
// Токен с exp через час: currentSession в ЛВС принимает только непросроченный
const jwt = name => `e30.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sub: name }))}.sig`;
const lost = () => events.filter(e => e.type === 'rjd:session-lost');

// A-14, B4R1-18: политика не получена или не по контракту — null (повтор), а не вход ЛВС
let auth = await fresh();
answer = () => Promise.reject(new TypeError('network'));
assert(await auth.loadAuthPolicy() === null, 'policy on network error');
answer = reply(502);
assert(await auth.loadAuthPolicy() === null, 'policy on 502');
for (const body of [{}, null, { entrance: 'remote' }, { entrance: 'remote', login_required: false }, { entrance: 'lan', login_required: 'no' },
    { entrance: 'wan', login_required: true }, []]) {
    answer = json(body);
    assert(await auth.loadAuthPolicy() === null, `malformed policy ${JSON.stringify(body)}`);
}
assert(auth.authPolicy().entrance === 'lan' && !auth.authPolicy().login_required, 'malformed policy kept the previous one');
// B4R2-11: заголовки пришли, тело остановилось — запрос всё равно ограничен сроком
answer = (input, init) => {
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode('{"entrance":'));
            init.signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
        },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
};
const stalled = Date.now();
assert(await auth.loadAuthPolicy() === null && Date.now() - stalled < 3000, 'stalled policy body is bounded');

// B4R1-17: 401 портала на политике — не «машина не отвечает», а переход на вход портала с возвратом сюда
answer = reply(401, { 'X-Monitor-Portal': 'https://monitor.example/_monitor/login' });
assert(await auth.loadAuthPolicy() === null && visits.length === 1, 'portal 401 on policy leads to the portal login');
const back = new URL(visits[0]);
assert(back.origin === 'https://monitor.example' && back.searchParams.get('next') === 'https://m.example/app/settings', 'portal login keeps next');

// ЛВС: сессия в localStorage, Bearer для ручек с ролью
auth = await fresh();
answer = json({ entrance: 'lan', login_required: false });
assert((await auth.loadAuthPolicy())?.entrance === 'lan', 'lan policy');
const t1 = jwt('t1');
auth.storeSession(t1, 'admin', 'admin');
assert(auth.currentSession()?.role === 'admin' && auth.authHeaders().Authorization === `Bearer ${t1}`, 'lan session and Bearer');

// A-10, B4R1-15: выход подтверждает только 204 машины; 401 без адреса портала — не подтверждение
for (const [what, fake] of [['network', () => Promise.reject(new TypeError('network'))], ['500', reply(500)], ['401', reply(401)], ['200', reply(200)]]) {
    answer = fake;
    assert(await auth.logout() === 'failed' && store.get('token') === t1, `logout on ${what}`);
}
answer = reply(204);
assert(await auth.logout() === 'done' && !store.has('token'), 'logout confirmed');

// B4R1-16, B4R2-09: выход, начатый до входа в другой вкладке, новую сессию не стирает и сообщает о смене
auth.storeSession(t1, 'admin', 'admin');
let release;
answer = () => new Promise(resolve => { release = () => resolve(new Response(null, { status: 204 })); });
const slowLogout = auth.logout();
await new Promise(resolve => setTimeout(resolve, 0));
const t2 = jwt('t2');
store.set('token', t2);
release();
assert(await slowLogout === 'changed' && store.get('token') === t2, 'late logout erased the session of another tab');

// A-14, B4R1-16: 401 запроса, начатого до нового входа (в этой или другой вкладке), новую сессию не стирает
auth.watchAuthResponses(() => {});
answer = () => new Promise(resolve => { release = () => resolve(new Response('', { status: 401 })); });
const stale = window.fetch('/api/devices');
await new Promise(resolve => setTimeout(resolve, 0));
store.set('token', jwt('t3'));
release();
await stale;
assert(lost().length === 0, 'stale 401 dropped the new session');
answer = reply(401);
await window.fetch('/api/devices');
assert(lost().length === 1 && auth.clearStoredSession(lost()[0].detail) && !store.has('token'), 'current 401 is a lost session');
auth.storeSession(jwt('t4'), 'admin', 'admin');
assert(!auth.clearStoredSession(lost()[0].detail) && store.has('token'), 'old lost-session mark cleared a new session');

// B4R1-02: удалённый вход — токен прежних сборок убирается, новый в localStorage не попадает, Bearer не уходит
auth = await fresh();
visits.length = 0;
store.set('token', jwt('machine-a'));
answer = json({ entrance: 'remote', login_required: true }, { 'X-Monitor-Machine': '7' });
auth.watchAuthResponses(() => {});
assert((await auth.loadAuthPolicy())?.entrance === 'remote' && !store.has('token') && !store.has('role'), 'remote policy removed the stored token');
auth.storeSession(jwt('machine-b'), 'operator', 'ivan');
assert(!store.has('token') && Object.keys(auth.authHeaders()).length === 0, 'remote session went to localStorage or Bearer');
assert(auth.currentSession()?.role === 'operator' && auth.currentSession()?.username === 'ivan', 'remote session in memory');

// Удалённый вход: сессия по cookie машины — ответ /auth/me
answer = json({ username: 'admin', role: 'admin' }, { 'X-Monitor-Machine': '7' });
assert(await auth.restoreRemoteSession() === true && auth.currentSession()?.role === 'admin', 'remote session restored');
answer = reply(401, { 'X-Monitor-Machine': '7' });
assert(await auth.restoreRemoteSession() === false && auth.currentSession() === null, 'remote session absent');
answer = reply(500, { 'X-Monitor-Machine': '7' });
assert(await auth.restoreRemoteSession() === null, 'remote session unknown on 500');
answer = json({ username: 1 }, { 'X-Monitor-Machine': '7' });
assert(await auth.restoreRemoteSession() === null, 'remote session unknown on a malformed answer');

// B4R2-01: запросы несут номер машины вкладки; свой 409 машины — обычный ответ; другой номер — перезагрузка
answer = reply(200, { 'X-Monitor-Machine': '7' });
await window.fetch('/api/devices', { method: 'POST' });
assert(sent.at(-1).headers.get('X-Monitor-Machine') === '7', 'request carries the machine of the tab');
answer = reply(409, { 'X-Monitor-Machine': '7' });
assert((await window.fetch('/api/update/start', { method: 'POST' })).status === 409 && visits.length === 0, 'machine 409 reloaded the page');

// B4R2-09: вход и выход — в одной очереди вкладок (Web Locks на https)
const order = [];
let tail = Promise.resolve();
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
Object.defineProperty(globalThis, 'navigator', {
    value: { locks: { request: (name, fn) => { order.push(name); const run = tail.then(fn); tail = run.catch(() => {}); return run; } } },
    configurable: true, writable: true,
});
auth.storeSession('cookie', 'admin', 'admin');
answer = reply(204, { 'X-Monitor-Machine': '7' });
const queued = await auth.withSessionLock(async () => 'login');
assert(queued === 'login' && await auth.logout() === 'done' && order.join() === 'rjd-session,rjd-session', 'login and logout share the session lock');
delete globalThis.navigator;
if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator);

// B4R1-15: 401 портала на выходе — сессия машины не тронута, переход на вход портала
auth.storeSession('cookie', 'admin', 'admin');
answer = reply(401, { 'X-Monitor-Portal': '/_monitor/login' });
assert(await auth.logout() === 'portal' && auth.currentSession()?.role === 'admin' && visits.length === 1, 'portal 401 on logout');
const before = lost().length;
await window.fetch('/api/devices');
assert(lost().length === before, 'portal 401 is not a lost machine session');

// B4R2-01, B4R2-10: машина в браузере сменилась (409 прокси с номером выбранной) — перезагрузка; машина не выбрана —
// список машин портала без next
auth = await fresh();
visits.length = 0;
auth.watchAuthResponses(() => {});
answer = json({ entrance: 'remote', login_required: true }, { 'X-Monitor-Machine': '7' });
await auth.loadAuthPolicy();
answer = reply(409, { 'X-Monitor-Machine': '9' });
await window.fetch('/api/devices', { method: 'POST' });
assert(visits.join() === 'reload', 'another selected machine reloads the tab');
auth = await fresh();
visits.length = 0;
answer = reply(409, { 'X-Monitor-Portal': 'https://m.example/_monitor/machines' });
assert(await auth.loadAuthPolicy() === null && visits.join() === 'https://m.example/_monitor/machines', 'no selected machine leads to the machine list');

// B4R2-12: загрузка файла обновления идёт через XHR, мимо перехвата fetch: номер машины вкладки уходит и с ней, 401 прокси
// с адресом портала ведёт на вход портала, 401 машины — обычная ошибка загрузки. update-api.ts — с этим же экземпляром auth.ts
auth = await fresh();
visits.length = 0;
const updateSource = fs.readFileSync(path.join(root, 'src/screens/settings/update-api.ts'), 'utf8')
    .replace("from 'react'", `from '${dataUrl('export const useCallback = f => f, useEffect = () => {}, useRef = v => ({ current: v }), useState = v => [v, () => {}];')}'`)
    .replace("from '../../utils/same-json'", `from '${dataUrl('export const sameJson = () => false;')}'`)
    .replace("from '../../utils/auth'", `from '${authUrl}'`);
const update = await import(dataUrl(ts.transpileModule(updateSource, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText));
let xhrReply;
const xhrSent = [];
globalThis.XMLHttpRequest = class {
    upload = {};
    headers = {};
    open(method, url) { this.url = url; }
    setRequestHeader(name, value) { this.headers[name] = value; }
    getResponseHeader(name) { return xhrReply.headers[name.toLowerCase()] ?? null; }
    send() {
        xhrSent.push(this.headers);
        Object.assign(this, { status: xhrReply.status, responseText: xhrReply.body });
        setTimeout(() => this.onload(), 0);
    }
};
answer = json({ entrance: 'remote', login_required: true }, { 'X-Monitor-Machine': '7' });
await auth.loadAuthPolicy();
const send = () => update.updateApi.upload({ name: 'update.tar' }, () => {}).then(() => 'resolved', error => error.message);
xhrReply = { status: 401, headers: {}, body: '{"detail":"Not signed in"}' };
assert(await send() === 'Not signed in' && visits.length === 0, 'machine 401 on upload is an upload error');
assert(xhrSent.at(-1)['X-Monitor-Machine'] === '7', 'upload carries the machine of the tab');
xhrReply = { status: 401, headers: { 'x-monitor-portal': 'https://monitor.example/_monitor/login' }, body: '' };
assert(await send() === 'Нужен вход на сервер парка' && visits.length === 1 && new URL(visits[0]).pathname === '/_monitor/login',
    'portal 401 on upload leads to the portal login');
console.log('auth-session-check: OK');
