// Список ICE плеера (A-07, B5): первое соединение создаётся после ответа /api/remote/ice (ожидание ограничено), relay на
// удалённом входе — по политике входа, даже если список не получен. WebRTCManager.ts переводится TypeScript и запускается
// в Node с подставными fetch, RTCPeerConnection и политикой входа; каждая группа — свой экземпляр модуля
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataUrl = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const authStub = dataUrl('export const authPolicy = () => globalThis.__policy;');
const source = fs.readFileSync(path.join(root, 'src/components/webrtc/WebRTCManager.ts'), 'utf8')
    .replace("from '../../utils/auth'", `from '${authStub}'`)
    .replace('ICE_WAIT_MS = 3000', 'ICE_WAIT_MS = 300');
if (!source.includes('ICE_WAIT_MS = 300')) throw new Error('webrtc-ice-check: ICE wait not found in WebRTCManager.ts');
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;

globalThis.window = globalThis;
// Журнал модуля в выводе проверки не нужен
const report = console.log.bind(console);
console.log = console.warn = () => {};
const created = [];
globalThis.RTCPeerConnection = class {
    constructor(config) { this.config = config; created.push(config); }
    addTransceiver() {}
    close() {}
};
let instance = 0;
const fresh = () => import(dataUrl(`${output}\n// ${++instance}`));
const handlers = { onSendIce() {}, onSendAnswer() {}, onSendClose() {}, onNeedReconnect() {} };
const assert = (ok, what) => { if (!ok) { console.error(`webrtc-ice-check: FAIL ${what}`); process.exit(1); } };
const SERVER = [{ urls: 'turn:192.168.1.177:3478?transport=udp', username: 'u', credential: 'c' }];
const later = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms));

// Ответ приходит позже открытия плеера: первое соединение ждёт его и создаётся со списком сервера и relay
globalThis.__policy = { entrance: 'remote', login_required: true };
globalThis.fetch = () => later(150, Response.json({ ice_servers: SERVER, relay_only: true }));
let rtc = await fresh();
await rtc.iceConfigReady();
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(JSON.stringify(created.at(-1).iceServers) === JSON.stringify(SERVER) && created.at(-1).iceTransportPolicy === 'relay',
    'first connection waits for the delayed list');

// Список не получен: удалённый вход — всё равно только relay, адреса встроенные
globalThis.fetch = () => Promise.reject(new TypeError('network'));
rtc = await fresh();
await rtc.iceConfigReady();
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(created.at(-1).iceTransportPolicy === 'relay' && created.at(-1).iceServers.length > 0, 'remote entrance without a list is relay only');

// Список не отвечает: ожидание ограничено; ЛВС — без relay
globalThis.__policy = { entrance: 'lan', login_required: false };
globalThis.fetch = () => new Promise(() => {});
rtc = await fresh();
const started = Date.now();
await rtc.iceConfigReady();
assert(Date.now() - started < 2000, 'waiting for a silent list is bounded');
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(created.at(-1).iceTransportPolicy === undefined, 'lan entrance is not relay only');

// ЛВС: список мастера без relay_only — прямые пути разрешены
globalThis.fetch = () => Promise.resolve(Response.json({ ice_servers: SERVER, relay_only: false }));
rtc = await fresh();
await rtc.iceConfigReady();
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(created.at(-1).iceTransportPolicy === undefined && created.at(-1).iceServers[0].urls === SERVER[0].urls, 'lan list');

// B5R1-13: учётные данные на исходе — следующий плеер берёт список заново; свежий список используется повторно
globalThis.__policy = { entrance: 'remote', login_required: true };
let calls = 0;
const issued = (user, ttl) => Response.json({ ice_servers: [{ ...SERVER[0], username: user }], relay_only: true, expires: Date.now() / 1000 + ttl });
globalThis.fetch = () => { calls += 1; return Promise.resolve(calls === 1 ? issued('old', 60) : issued('new', 12 * 3600)); };
rtc = await fresh();
await rtc.iceConfigReady();
await rtc.iceConfigReady();
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(calls === 2 && created.at(-1).iceServers[0].username === 'new', `expiring credentials are not reused (${calls} requests)`);
await rtc.iceConfigReady();
assert(calls === 2, 'fresh credentials are fetched again');

// B5R1-14: запрос завис — он обрывается по сроку, следующий плеер пробует снова и получает список
calls = 0;
globalThis.fetch = (input, init) => {
    calls += 1;
    if (calls === 1) {
        // Висит, пока его не оборвут; без сигнала отмены — навсегда
        return new Promise((resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    }
    return Promise.resolve(issued('after', 12 * 3600));
};
rtc = await fresh();
await rtc.iceConfigReady();
await later(20);
await rtc.iceConfigReady();
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(calls === 2 && created.at(-1).iceServers[0].username === 'after', `stuck request blocks the next ones (${calls} requests)`);

// B5R1-15: список перезагрузили, пока плеер ждал, — плеер ждёт новый, а не завершение прежнего
const pending = [];
globalThis.fetch = () => new Promise(resolve => pending.push(resolve));
rtc = await fresh();
let ready = false;
const waiting = rtc.iceConfigReady().then(() => { ready = true; });
await later(10);
rtc.reloadIceConfig();
pending[0](issued('stale', 12 * 3600));
await later(30);
assert(!ready, 'player went on with the replaced list');
pending[1](issued('reloaded', 12 * 3600));
await waiting;
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(created.at(-1).iceServers[0].username === 'reloaded', 'connection after reload uses the new list');

// B5R2-08: явный пустой список (администратор выключил встроенные) — без серверов; null — встроенные адреса браузера
globalThis.__policy = { entrance: 'lan', login_required: false };
globalThis.fetch = () => Promise.resolve(Response.json({ ice_servers: [], relay_only: false }));
rtc = await fresh();
await rtc.iceConfigReady();
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(created.at(-1).iceServers.length === 0, 'explicitly empty list was replaced by built-in servers');
globalThis.fetch = () => Promise.resolve(Response.json({ ice_servers: null, relay_only: false }));
rtc = await fresh();
await rtc.iceConfigReady();
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(created.at(-1).iceServers.length > 0, 'null list did not fall back to built-in servers');

// B5R2-05: срок учётных данных прошёл, обновление не удалось — в новое соединение они не попадают
globalThis.__policy = { entrance: 'remote', login_required: true };
calls = 0;
globalThis.fetch = () => { calls += 1; return calls === 1 ? Promise.resolve(issued('short', 0.2)) : Promise.reject(new TypeError('network')); };
rtc = await fresh();
await rtc.iceConfigReady();
await later(300);
await rtc.iceConfigReady();
new rtc.WebRTCManager(handlers).createPeerConnection();
assert(calls >= 2 && created.at(-1).iceServers.every(s => s.username !== 'short') && created.at(-1).iceTransportPolicy === 'relay',
    'expired credentials reached a new connection');

// B5R2-06: прежний запрос висит, новый ответил сразу — плеер не ждёт прежний
pending.length = 0;
globalThis.fetch = () => new Promise(resolve => pending.push(resolve));
rtc = await fresh();
const begun = Date.now();
const awaiting = rtc.iceConfigReady();
await later(10);
rtc.reloadIceConfig();
pending[1](issued('fresh', 12 * 3600));
await awaiting;
assert(Date.now() - begun < 200, `player waited for the replaced request (${Date.now() - begun} ms)`);
report('webrtc-ice-check: OK');
process.exit(0);
