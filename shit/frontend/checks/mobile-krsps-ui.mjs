// Телефон: главная наблюдателя (вариант B), раздел АС КРСПС с параметрами порта, карточка машины администратора;
// рабочее место: главная наблюдателя и раздел АС КРСПС после выноса общей модели.
// Все запросы /api, /auth, /d и сокет состояния /ws подменяются в браузере, плата не нужна.
// node mobile-krsps-ui.mjs <ui url> [out dir для скриншотов]; Chrome — из CHROME, по умолчанию как у остальных проверок
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [UI, OUT] = process.argv.slice(2);
const port = 9478;
const dir = mkdtempSync(join(tmpdir(), 'mobilekrsps-'));
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const errors = [];
const puts = [];
let ws, id = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'ошибка страницы'); return r.result?.result?.value; };
// При таймауте — начало текста страницы и ошибки: видно, на каком экране застряли
const waitFor = async (expression, label, timeout = 20000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) { if (await ev(expression).catch(() => false)) return; await sleep(150); }
    const page = await ev(`location.pathname + ' · ' + document.body.innerText.replace(/\\s+/g, ' ').slice(0, 240)`).catch(() => '');
    throw new Error(`нет: ${label} [${page}]${errors.length ? ` ошибки: ${errors.join(' | ')}` : ''}`);
};
async function step(name, fn) {
    try { await fn(); results.push(true); console.log(`✓ ${name}`); } catch (failure) { results.push(false); console.log(`✗ ${name}: ${failure.message}`); }
}
const expect = (condition, message) => { if (!condition) throw new Error(message); };
async function shot(name) {
    if (!OUT) return;
    mkdirSync(OUT, { recursive: true });
    const r = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(r.result.data, 'base64'));
}
const text = (selector) => ev(`(document.querySelector(${JSON.stringify(selector)})?.textContent ?? '').trim()`);
const count = (selector) => ev(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
const click = (selector) => ev(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
const clickText = (selector, label) => ev(`(() => { const el = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e => e.textContent.includes(${JSON.stringify(label)})); if (!el) return false; el.click(); return true; })()`);
// Поле мобильной формы по началу подписи
const field = (cap) => `Array.from(document.querySelectorAll('.m-f')).find(f => f.querySelector('.cap')?.textContent.startsWith(${JSON.stringify(cap)}))`;
const typeInto = (cap, value) => ev(`(() => { const input = ${field(cap)}.querySelector('input:not([role])'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
// onBlur React слушает focusout; в фоновом Chrome без фокуса окна blur() его не шлёт
const blur = (cap) => ev(`(() => { const input = ${field(cap)}.querySelector('input:not([role])'); input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); return true; })()`);
const dirty = (cap) => ev(`${field(cap)}.classList.contains('is-dirty')`);
const applyDisabled = () => ev(`document.querySelector('.m-apply .btn--save').disabled`);
const login = (role) => ev(`localStorage.setItem('token', 'e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, role, sub: 'e' })).toString('base64url')}.x'); localStorage.setItem('role','${role}'); localStorage.setItem('username','${role === 'admin' ? 'admin' : 'наблюдатель'}'); localStorage.setItem('expires', String(Date.now() + 3600000)); true`);
const phone = () => send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
const desktop = () => send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
async function open(path, role) {
    await send('Page.navigate', { url: UI + '/app/' });
    await sleep(1200);
    await login(role);
    await send('Page.navigate', { url: UI + path });
    await sleep(1500);
}

// ── Подменённые ответы ──
const NOW = Date.now();
const GB = 1024 ** 3;
const stream = { status: 3, purposes: ['view', 'neural'], codec: 'h264', width: 1920, height: 1080, fps: 25, channel: 1, substream: 1, latency: 0, reconnect: 10, record_path: '', segment: 0 };
const DEVICES = [
    {
        id: 'b1', ip: '192.168.1.2', name: 'Плата 1', modules: ['neural', 'krsps'], status: 'online', last_seen: Math.floor(NOW / 1000), ping_ms: 3, net_rx_bps: 1.5e6, net_tx_bps: 4e5,
        telemetry: { uptime_sec: 3 * 86400 + 4 * 3600, cpu: { cores: 8, load_1: 1, load_5: 1, load_15: 1, percent: 34 }, memory: { total_bytes: 16 * GB, available_bytes: 9.4 * GB }, temperature: [{ zone: 'soc', celsius: 61 }] },
    },
    { id: 'b2', ip: '192.168.1.3', name: 'Плата 2', modules: ['neural'], status: 'offline', last_seen: Math.floor(NOW / 1000) - 420, ping_ms: null, net_rx_bps: null, net_tx_bps: null, telemetry: null },
];
const ROUTING = { birdview: null, neural: 'b1', krsps: 'b1', cameras: 'b1' };
const STATE = {
    cameras: {
        cam1: { display_name: 'Передняя дальняя', device_id: 'b1', device_name: 'Плата 1', streams: { stream_1: stream } },
        cam3: { display_name: 'Левая боковая', device_id: 'b2', device_name: 'Плата 2', offline: true, streams: { stream_1: stream } },
    },
    loaders: [],
    devices: DEVICES,
    routing: ROUTING,
    gateway: { id: 'iskra', modules: 1, connected: 1 },
    neural: { devices: 2, ok: 1, slots: 1, running: 1, failed: 0, offline: 1, missing: 0 },
    active_profile: { id: 'p1', name: 'Страж, 2 устройства', integration: 'iskra', version: 3, saved_at: Math.floor(NOW / 1000) - 86400, machine: { series: 'АС-01', serial: '0142' } },
};
const field28163 = (code, zone) => [
    { label: 'Код', reg: 10, count: 1, kind: 'detection', value: String(code), dict: 'code', brief: true },
    { label: 'Зона', reg: 14, count: 1, kind: 'detection', value: String(zone), dict: 'zone', brief: true },
    { label: 'Объектов', reg: 15, count: 1, kind: 'number', value: '1', brief: true },
];
const record = (number, status, ago) => ({ number, packet: 28163, ts: NOW - ago, regs: [], fields: field28163(3, 2), status });
let modbusConn = { connected: true, enabled: true, url: '/dev/ttyS6 @ 115200 8N1', device: '/dev/ttyS6', baud: 115200, parity: 'none', data_bits: 8, stop_bits: 1, error: '' };
const modbus = () => ({
    id: 'modbus', title: 'Modbus RTU', transport: 'modbus', heartbeat_sec: 0, protocol_versions: [],
    connection: modbusConn,
    stats: { accepted: 0, undelivered: 0, messages: 0, detections: 0, images: 0, bytes: 0, heartbeats: 0, repeats: 0, rejected: 0, recent: [] },
    slave: { address: 20, device_id: 20, version: 10005, release: '1.0.5', limit_records: true, max_records: 1023 },
    master: { online: false, age_ms: 252_000 },
    block: [20, 10005, 32, 4096, 3, 13, 37],
    state: { registers: [{ addr: 0x1007, value: 2, label: 'Общее состояние', ok: false, code: 'problems', reason: ['Плата 2 не в сети'], error: '' }] },
    time: { synced: true, offset_ms: 0, unix_s: Math.floor((NOW - 252_000) / 1000), age_ms: 252_000, updates: 40, invalid: 0 },
    gps: { valid: false, lat: 55.7512, lon: 37.6184, age_ms: 252_000, invalid: 0 },
    queue: {
        total: 37, visible: 37, hidden: 0, window: 4, dropped: 0, next_number: 1881, capacity: 65535,
        recent: [record(1880, 'queued', 20_000), record(1879, 'queued', 60_000), record(1843, 'read', 300_000)],
        head: record(1844, 'queued', 250_000), last_mark: { first: 1840, last: 1843, ok: true, removed: 4, head: 1844, age_ms: 250_000 },
    },
    counters: { requests: 48213, broadcasts: 0, exceptions: 0, crc_errors: 0, garbage_bytes: 0, foreign: 0, foreign_last: 0, marks_ok: 410, marks_rejected: 0 },
    log: [
        { seq: 2, ts: NOW - 252_400, address: 20, function: 16, reg: 0x2000, count: 12, exception: 0, kind: 'time', rx: '', tx: '', detail: { time_ok: true, unix_s: Math.floor((NOW - 252_400) / 1000), gps_ok: false } },
        { seq: 1, ts: NOW - 252_800, address: 20, function: 4, reg: 0x1000, count: 20, exception: 0, kind: 'state', rx: '', tx: '', detail: { count: 37, state: 2 } },
    ],
});
let card = { series: 'АС-01', serial: '0142', imei: '356938035643809', tz_offset_min: 180, remote: { managed: false, request: null, last_request: null } };
const POOL = { device_id: 'b1', volumes: [], unsuitable: [], summary: { state: 'ok', total_bytes: 931 * GB, used_bytes: 412 * GB, free_bytes: 519 * GB, records_bytes: 376 * GB, journal_bytes: 22 * GB, journal_reserve_bytes: 30 * GB, disk_count: 1, writing: null, offline: [] } };
const DETS = Array.from({ length: 5 }, (_, i) => ({
    id: 200 - i, device_id: 'b1', camera_id: 'cam1', config_id: 'iskra', class_id: 0, class_name: 'person', superclass: null, zone: null,
    started_at: NOW - (i + 1) * 300_000, ended_at: NOW - (i + 1) * 300_000 + 15_000, closed_reason: 'removed', late: false, tracks: 1 + (i % 2), images: 0, preview: null, gps: null,
    verdict: 'unverified', verdict_note: null, verdict_at: null, frame_url: null,
}));
const answer = (method, path) => {
    if (path === '/auth/policy') return { entrance: 'lan', login_required: false };
    if (path === '/api/devices') return { devices: DEVICES, routing: ROUTING };
    if (path === '/api/configurations/gateway/status') return { id: 'iskra', title: 'Искра', description: '', modules: [modbus()] };
    if (path === '/api/configurations/gateway/modbus' && method === 'PUT') return { id: 'iskra', title: 'Искра', description: '', modules: [modbus()] };
    if (path === '/api/gateway/integrations') return { active: 'iskra', items: [{ id: 'iskra', title: 'Искра', description: '', connected: true, modules: [{ id: 'modbus', title: 'Modbus RTU', transport: 'modbus' }] }] };
    if (path === '/api/gateway/devices') return { can: [], serial: [{ name: '/dev/ttyS6' }, { name: '/dev/ttyUSB0' }] };
    if (path === '/api/configurations/iskra/rules') return { settings: { dictionaries: { code: [{ number: 3, name: 'Человек без СИЗа' }], zone: [{ number: 2, name: 'Опасная близость' }] } } };
    if (path === '/api/time') {
        return {
            unix_ms: NOW + 3 * 3600_000 + (Date.now() - NOW), unix_s: Math.floor(Date.now() / 1000), iso: '', tz_offset_min: card.tz_offset_min, configured_tz_offset_min: card.tz_offset_min,
            profile_id: 'p1', profile_phase: 'complete', gps: { lat: 55.7512, lon: 37.6184, alt: 0, valid: false, sats: 0, speed: 0, course: 0 }, source: { time: 'modbus', gps: 'modbus' },
        };
    }
    if (path === '/api/neural/status') {
        return { data: { devices: [
            { device_id: 'b1', device_name: 'Плата 1', state: 'ok', slots: [{ stream_id: 's1', config_id: 'iskra', running: true, state: 'running', code: 0, fps: 12.4, infer_ms: 38, tiles: [{ camera: 'cam1' }] }] },
            { device_id: 'b2', device_name: 'Плата 2', state: 'offline', slots: null },
        ] } };
    }
    if (path === '/api/journal/detections') return { detections: DETS, total: DETS.length, limit: 5, offset: 0 };
    // Имена классов журнала: резолвер ждёт список конфигураций и их классы
    if (path === '/api/neural/configurations') return { configurations: [{ id: 'iskra', name: 'Искра' }] };
    if (path === '/api/neural/classes') return { config_id: 'iskra', classes: [{ id: '0', name: 'Человек', color: '#F5A623', superclass: 'person' }] };
    if (path === '/api/neural/superclasses') return { config_id: 'iskra', superclasses: [] };
    if (path === '/d/b1/storage/api/storage/pool') return POOL;
    if (path === '/api/config/machine-card') return card;
    return null;
};
const reply = (body) => body == null
    ? { responseCode: 404, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from('{"detail":"mock"}').toString('base64') }
    : { responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') };

// Сокет состояния: присылает STATE сразу и раз в 1,5 с; остальные сокеты (HMR vite) — настоящие
const FAKE_WS = `(() => {
    const Real = window.WebSocket;
    const state = ${JSON.stringify(STATE)};
    class Fake {
        constructor(url) {
            this.url = url; this.readyState = 0;
            setTimeout(() => { this.readyState = 1; this.onopen && this.onopen({}); this.push('initial_state'); this.timer = setInterval(() => this.push('status_update'), 1500); }, 20);
        }
        push(type) { if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify({ type, data: state }) }); }
        send() {}
        close() { clearInterval(this.timer); this.readyState = 3; }
    }
    function Socket(url, protocols) { return new URL(url, location.href).pathname === '/ws' ? new Fake(url) : new Real(url, protocols); }
    Object.assign(Socket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    window.WebSocket = Socket;
})();`;

try {
    let targets;
    for (let i = 0; i < 40; i++) { try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); break; } catch { await sleep(250); } }
    ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return; }
        if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
        if (d.method !== 'Fetch.requestPaused') return;
        const { requestId, request } = d.params;
        const path = new URL(request.url).pathname;
        if (request.method === 'PUT') {
            const body = request.postData ? JSON.parse(request.postData) : null;
            puts.push({ path, body });
            if (path === '/api/config/machine-card') {
                card = { ...body, remote: card.remote };
                send('Fetch.fulfillRequest', { requestId, ...reply({ card, application_error: null }) });
                return;
            }
        }
        send('Fetch.fulfillRequest', { requestId, ...reply(answer(request.method, path)) });
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_WS });
    await send('Fetch.enable', { patterns: [{ urlPattern: `${UI}/api/*` }, { urlPattern: `${UI}/auth/*` }, { urlPattern: `${UI}/d/*` }] });

    // ── Телефон, наблюдатель ──
    await phone();
    await open('/app/', 'viewer');
    await waitFor(`document.querySelectorAll('.m-blk').length === 7`, 'подсистемы главной наблюдателя');
    await waitFor(`document.querySelectorAll('.m-fault').length >= 2`, 'неисправности');

    await step('Главная наблюдателя: вердикт, неисправности, строки подсистем, вкладка АС КРСПС', async () => {
        const verdict = await text('.m-verdict b');
        expect(verdict.startsWith('2 неисправности'), 'вердикт: ' + verdict);
        expect((await text('.m-fault')).includes('АС КРСПС не в сети'), 'первая неисправность: ' + await text('.m-fault'));
        expect(await count('.m-tab') === 5, 'вкладок: ' + await count('.m-tab'));
        expect((await ev(`Array.from(document.querySelectorAll('.m-tab')).map(t => t.textContent).join('|')`)).includes('АС КРСПС'), 'нет вкладки АС КРСПС');
        // Неисправные подсистемы раскрыты сами: устройства и АС КРСПС
        expect(await count('#m-home-dev .m-cd') === 1 && await count('#m-home-kr .m-cd') === 1, 'неисправные подсистемы не раскрыты');
        expect(await count('#m-home-st .m-cd') === 0, 'исправная подсистема раскрыта');
    });
    await step('Шапка: время от АС КРСПС не приглушено', async () => {
        expect(!(await ev(`document.querySelector('.m-hd .pill.num').classList.contains('is-dim')`)), 'время приглушено');
    });
    await shot('phone-viewer-home');
    await step('Строка подсистемы раскрывается и сворачивается', async () => {
        await click('#m-home-st .m-stat');
        await waitFor(`!!document.querySelector('#m-home-st .m-disk')`, 'накопитель');
        expect((await text('#m-home-st .m-disk .num')).includes('412 / 931'), 'занято: ' + await text('#m-home-st .m-disk .num'));
        await click('#m-home-st .m-stat');
        await waitFor(`!document.querySelector('#m-home-st .m-cd')`, 'свернулось');
    });
    await step('АС КРСПС у наблюдателя: плитки, записи, обмен, без полей', async () => {
        await click('.m-lnk[href="/app/krsps"]');
        await waitFor(`!!document.querySelector('.m-kr-now')`, 'раздел АС КРСПС');
        expect((await text('.m-hd h1')) === 'АС КРСПС', 'заголовок: ' + await text('.m-hd h1'));
        expect(await count('.m-tiles .m-tile') === 4, 'плиток: ' + await count('.m-tiles .m-tile'));
        expect((await text('.m-tile:nth-child(2) b')) === 'Не в сети', 'ведущий: ' + await text('.m-tile:nth-child(2) b'));
        expect((await text('.m-rec .t b')) === 'Человек без СИЗа', 'расшифровка записи: ' + await text('.m-rec .t b'));
        expect(await count('.m-go, .m-f, .m-scroll input') === 0, 'у наблюдателя есть поля или вход в параметры');
        await clickText('.m-scroll .seg button', 'Время');
        await waitFor(`document.querySelectorAll('.m-xch').length === 1`, 'фильтр обмена');
    });
    await shot('phone-viewer-krsps');
    await step('«Время и GPS» у наблюдателя: часы и пояс значением', async () => {
        await clickText('.m-chip', 'Время и GPS');
        await waitFor(`!!document.querySelector('.m-clock')`, 'часы');
        expect(!(await ev(`!!document.querySelector('.m-kv .uisel')`)), 'наблюдателю дан выбор пояса');
        expect((await text('.m-kv .v')).startsWith('UTC+3'), 'пояс: ' + await text('.m-kv .v'));
    });

    // ── Телефон, администратор ──
    await open('/app/', 'admin');
    await waitFor(`!!document.querySelector('.m-mc')`, 'блок «Машина»');

    await step('Главная администратора: блок «Машина» первым, шесть вкладок', async () => {
        expect((await text('.m-mc .ln')).includes('№ 0142') && (await text('.m-mc .im')).includes('UTC+3'), 'блок: ' + await text('.m-mc'));
        expect(await count('.m-tab') === 6, 'вкладок: ' + await count('.m-tab'));
        expect((await text('.m-stat .k small')) === 'АС КРСПС по Modbus', 'источник времени: ' + await text('.m-stat .k small'));
    });
    await shot('phone-admin-home');
    await step('Карточка: правка номера и пояса, IMEI проверяется, «Сохранить» отправляет карточку', async () => {
        await click('.m-mc');
        await waitFor(`document.querySelector('.m-sub h2')?.textContent === 'Карточка машины'`, 'экран карточки');
        expect(await applyDisabled(), 'без правок можно сохранить');
        await typeInto('Номер машины', '0150');
        expect(await dirty('Номер машины'), 'номер не отмечен правкой');
        expect((await text('.m-mc-line .is-dirty')) === '№ 0150', 'сводка: ' + await text('.m-mc-line .is-dirty'));
        await typeInto('IMEI КРСПС', '123');
        await blur('IMEI КРСПС');
        await waitFor(`${field('IMEI КРСПС')}.querySelector('.hint')?.textContent === 'IMEI — 15 цифр'`, 'ошибка IMEI');
        expect(await applyDisabled(), 'с неверным IMEI можно сохранить');
        await typeInto('IMEI КРСПС', '356938035643809');
        await clickText('.pf-tz-i', 'UTC+5');
        expect(await dirty('Пояс'), 'пояс не отмечен правкой');
        await shot('phone-admin-card');
        await click('.m-apply .btn--save');
        await waitFor(`!!document.querySelector('.m-mc')`, 'возврат на главную');
        const put = puts.find(p => p.path === '/api/config/machine-card');
        expect(put && put.body.serial === '0150' && put.body.tz_offset_min === 300 && put.body.imei === '356938035643809', 'запрос: ' + JSON.stringify(put));
        expect((await text('.toast b')) === 'Карточка машины сохранена', 'тост: ' + await text('.toast b'));
        expect((await text('.m-mc .ln')).includes('№ 0150'), 'блок не обновился');
    });
    await step('Карточка: уход по вкладке с правками спрашивает', async () => {
        await click('.m-mc');
        await waitFor(`!!document.querySelector('.m-apply')`, 'экран карточки');
        await typeInto('Тип машины', 'АС-02');
        await clickText('.m-tab', 'Камеры');
        await waitFor(`!!document.querySelector('.modal')`, 'диалог правок');
        expect((await text('.modal')).includes('несохранённые правки'), 'текст: ' + await text('.modal'));
        await clickText('.modal button', 'Отмена');
        await waitFor(`!document.querySelector('.modal')`, 'диалог закрыт');
        expect(await dirty('Тип машины'), 'правка потерялась');
        await click('.m-back');
        await waitFor(`!!document.querySelector('.modal')`, 'диалог по «назад»');
        await clickText('.modal button', 'Не сохранять');
        await waitFor(`!!document.querySelector('.m-mc')`, 'главная');
    });
    await step('Параметры порта: черновик, проверка адреса, «Применить» одним запросом', async () => {
        puts.length = 0;
        await clickText('.m-tab', 'АС КРСПС');
        await waitFor(`!!document.querySelector('.m-go')`, 'вход в параметры');
        expect((await text('.m-go .t span')).includes('115200 8N1'), 'линия: ' + await text('.m-go .t span'));
        await click('.m-go');
        await waitFor(`document.querySelector('.m-sub h2')?.textContent === 'Параметры порта'`, 'экран параметров');
        await waitFor(`!!${field('Порт')}.querySelector('.uisel-btn:not(:disabled)')`, 'поля доступны');
        await clickText('.m-f .seg button', 'Чёт');
        // Подложка выбранного сегмента доезжает под кнопку и по ширине совпадает с ней
        await waitFor(`(() => { const seg = ${field('Чётность')}.querySelector('.seg'); const on = seg.querySelector('button.is-on').getBoundingClientRect(); const pill = seg.querySelector('.seg-pill').getBoundingClientRect(); return Math.abs(on.left - pill.left) < 2 && Math.abs(on.width - pill.width) < 2; })()`, 'подложка под «Чёт»', 3000);
        await ev(`${field('Скорость')}.querySelector('.uisel-btn').click(); true`);
        await waitFor(`!!document.querySelector('.uisel-pop')`, 'список скоростей');
        // Разряды formatInt разделяет неразрывным пробелом
        await ev(`Array.from(document.querySelectorAll('.uisel-pop .uisel-opt')).find(o => o.textContent.replace(/\\s/g, '').startsWith('9600бит')).click(); true`);
        await waitFor(`document.querySelector('.m-line').textContent.includes('9600 8E1')`, 'линия 9600 8E1');
        expect(await dirty('Чётность') && await dirty('Скорость'), 'правки не отмечены');
        await typeInto('Адрес', '300');
        expect((await ev(`${field('Адрес')}.querySelector('.hint')?.textContent`)) === 'Адрес — от 1 до 247' && await applyDisabled(), 'адрес 300 принят');
        await typeInto('Адрес', '21');
        expect(!(await applyDisabled()), 'с верным адресом нельзя применить');
        await shot('phone-admin-port');
        await click('.m-apply .btn--save');
        await waitFor(`!!document.querySelector('.m-go')`, 'возврат к модулю');
        const put = puts.find(p => p.path === '/api/configurations/gateway/modbus');
        expect(put && put.body.parity === 'even' && put.body.baud === 9600 && put.body.slave === 21 && Object.keys(put.body).length === 3, 'запрос: ' + JSON.stringify(put));
        expect(puts.filter(p => p.path === '/api/configurations/gateway/modbus').length === 1, 'запросов: ' + puts.length);
        expect((await text('.toast b')) === 'Настройки применены', 'тост: ' + await text('.toast b'));
    });
    await step('«Время и GPS» у администратора: выбор пояса', async () => {
        await clickText('.m-chip', 'Время и GPS');
        await waitFor(`!!document.querySelector('.m-kv .uisel-btn')`, 'выбор пояса');
    });

    // ── Рабочее место: та же модель главной и тот же опрос шлюза ──
    await desktop();
    await open('/app/', 'viewer');
    await step('Рабочее место: главная наблюдателя считает то же', async () => {
        await waitFor(`document.querySelectorAll('.hm-cell').length === 6`, 'табло');
        await waitFor(`document.querySelectorAll('.hm-fault').length === 2`, 'неисправности');
        expect((await text('.hm-verdict b')).startsWith('2 неисправности'), 'вердикт: ' + await text('.hm-verdict b'));
        expect((await text('#home-kr .hm-tile b')) === 'Не в сети', 'ведущий: ' + await text('#home-kr .hm-tile b'));
    });
    await shot('desktop-viewer-home');
    await open('/app/krsps', 'admin');
    await step('Рабочее место: раздел АС КРСПС на общем опросе', async () => {
        await waitFor(`location.pathname === '/app/krsps/modbus' && document.querySelectorAll('.mb-tile').length === 4`, 'плитки Modbus');
        await waitFor(`!!document.querySelector('.mb-rec .cd')`, 'записи с расшифровкой');
        expect((await text('.mb-rec .cd')).includes('Человек без СИЗа'), 'расшифровка: ' + await text('.mb-rec .cd'));
        await send('Page.navigate', { url: UI + '/app/krsps/time' });
        await waitFor(`!!document.querySelector('.clock') && document.querySelector('.mod-title .pill')?.textContent.includes('АС КРСПС')`, 'время и GPS');
    });

    expect(!errors.length, 'ошибки страницы: ' + errors.join(' | '));
} catch (failure) {
    results.push(false);
    console.log(`✗ ${failure.message}`);
} finally {
    ws?.close();
    chrome.kill();
    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length}`);
    process.exit(ok === results.length ? 0 : 1);
}
