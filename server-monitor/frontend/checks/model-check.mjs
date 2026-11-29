// Модель машины и фильтры портала (B3): возраст и устаревание точки как на сервере, неизвестное — не ноль и не «нет»,
// порог диска по точному значению, время журнала машины без пояса браузера. model.ts и filters.ts переводятся TypeScript
// во временный каталог и запускаются в Node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'model-check-'));
try {
for (const name of ['model', 'filters']) {
    const code = ts.transpileModule(fs.readFileSync(path.join(src, `${name}.ts`), 'utf8'),
        { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
    fs.writeFileSync(path.join(out, `${name}.mjs`), code.replace(/from '\.\/(\w+)'/g, "from './$1.mjs'"));
}
const model = await import(pathToFileURL(path.join(out, 'model.mjs')).href);
const filters = await import(pathToFileURL(path.join(out, 'filters.mjs')).href);
const check = (ok, what) => { if (!ok) throw new Error(`model-check: FAIL ${what}`); };

const now = 1_800_000_000_000;
const identity = { machine: { series: 'РСМ-2000', serial: '1', imei: '' }, position: null, position_note: '', profile: null, host: 'h', tag: '', boards: null, cameras: null };
const base = {
    id: 1, name: 'РСМ-2000 №1', identity, org: '', note: '', host_name: 'm1', state: 'on', key_fp: 'SHA256:x', key_by: 'a', key_at: 1,
    created_by: 'a', created_at: 1, connected_at: now - 60_000, last_seen_at: now, ip: '', rtt_ms: 3, snapshot: null, snapshot_at: null, problems: [],
};
const snapshot = extra => ({
    position: null, boards: [], cameras: [], services: [], disks: [], profile: null, version: 'v', install_allowed: false,
    update: { phase: null, target: null, last_error: null }, detections: { day: null, last: [] }, ...extra,
});

// Возраст точки снимка растёт от времени снимка; неизвестный возраст остаётся неизвестным; старше часа — устарела
let m = model.toMachine({ ...base, snapshot: snapshot({ position: { lat: 1, lon: 2, valid: true, age_ms: 1000 } }), snapshot_at: now - 2 * 3600_000 }, now);
check(m.pos.age === 1000 + 2 * 3600_000 && m.pos.stale, 'old valid point is stale');
m = model.toMachine({ ...base, snapshot: snapshot({ position: { lat: 1, lon: 2, valid: true, age_ms: null } }), snapshot_at: now }, now);
check(m.pos.age === null && !m.pos.stale, 'unknown age stays unknown');
// Точка из сведений заявки: переданный возраст — нижняя граница, больше часа — устарела
m = model.toMachine({ ...base, identity: { ...identity, position: { lat: 1, lon: 2, valid: true, age_ms: 2 * 3600_000 } } }, now);
check(m.pos.age === 2 * 3600_000 && m.pos.stale, 'identity point keeps its known age');
m = model.toMachine({ ...base, identity: { ...identity, position: { lat: 1, lon: 2, valid: true, age_ms: null } } }, now);
check(m.pos.age === null && !m.pos.stale, 'identity point without age');
// Без снимка: установка, обнаружения, диск — неизвестно; фильтр «нет обнаружений» такую машину не берёт
m = model.toMachine(base, now);
check(m.install === null && m.det.day === null && m.disk === null && m.cams === null, 'no snapshot means unknown');
const empty = filters.emptyFilters();
check(!filters.match({ ...empty, det: 'no' }, m) && !filters.match({ ...empty, det: 'yes' }, m) && filters.match(empty, m), 'unknown detections in filters');
// Неизвестный поток — не пропавший; порог диска — по точному значению
m = model.toMachine({ ...base, snapshot: snapshot({ cameras: [{ name: 'a', stream: true }, { name: 'b', stream: null }, { name: 'c', stream: false }], disks: [{ board: 'x', volume: 'v', used_pct: 89.6, writing: true }] }), snapshot_at: now }, now);
check(m.cams.on === 1 && m.cams.all === 3 && m.cams.lost.join() === 'c', 'unknown stream is not lost');
check(m.disk === 89.6 && m.disk < 90, 'disk keeps precision');
// Время журнала: настенное время машины как UTC, всегда с датой
check(model.wallWhen(Date.UTC(2026, 10, 29, 23, 55)) === '29.11 23:55', 'wall time');
console.log('model-check: OK');
} finally {
    fs.rmSync(out, { recursive: true, force: true });
}
