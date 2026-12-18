// node checks/master-first.mjs из installer, Node.js 24+
import assert from 'node:assert/strict';
import { masterFirst } from '../ui/src/api.ts';

const boards = Object.freeze(['.201', '.207', '.222'].map(ip => ({ ip: '192.168.1' + ip })));
for (const master of boards) {
    const rows = masterFirst(boards, master.ip);
    assert.equal(rows[0], master);
    assert.deepEqual(rows.slice(1), boards.filter(b => b !== master));
}
assert.deepEqual(masterFirst(boards, ''), boards);
assert.deepEqual(masterFirst([boards[0]], boards[0].ip), [boards[0]]);
