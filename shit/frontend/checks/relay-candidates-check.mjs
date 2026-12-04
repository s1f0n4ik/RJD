// Удалённый вход (только через ретранслятор): кандидаты платы, которым coturn сервера парка откажет, в соединение не
// добавляются, relay — всегда, в ЛВС — всё как раньше. Модуль components/webrtc/WebRTCManager.ts переводится TypeScript
// и запускается в Node с подставным RTCPeerConnection
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMPORT = "import { authPolicy } from '../../utils/auth';";
const source = fs.readFileSync(path.join(root, 'src/components/webrtc/WebRTCManager.ts'), 'utf8');
if (!source.includes(IMPORT)) throw new Error('relay-candidates-check: authPolicy import not found in WebRTCManager.ts');
const output = ts.transpileModule(source.replace(IMPORT, 'const authPolicy = () => globalThis.__policy;'),
    { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;

globalThis.window = globalThis;
globalThis.console = { ...console, log: () => {}, warn: () => {} };
globalThis.fetch = () => Promise.reject(new Error('offline'));
globalThis.RTCIceCandidate = function (init) { return init; };
const added = [];
globalThis.RTCPeerConnection = class {
    constructor(config) { this.config = config; }
    addTransceiver() {}
    addIceCandidate(candidate) { added.push(candidate.candidate); return Promise.resolve(); }
    close() {}
};
const { WebRTCManager, deniedByRelay } = await import(`data:text/javascript;base64,${Buffer.from(output).toString('base64')}`);

// Кандидаты в том виде, в каком их шлёт media-center (адреса заменены)
const board = {
    host: 'candidate:1 1 UDP 2015363327 192.168.1.3 53511 typ host',
    hostTcp: 'candidate:3 1 TCP 1010827519 192.168.1.3 46309 typ host tcptype passive',
    hostV6: 'candidate:4 1 UDP 2015363583 fd00:1:2::3 36460 typ host',
    linkV6: 'candidate:4 1 UDP 2015363583 fe80::1 36460 typ host',
    loopSrflx: 'candidate:7 1 TCP 847249663 127.0.0.1 9 typ srflx raddr 192.168.1.3 rport 9 tcptype active',
    mdns: 'candidate:1 1 udp 2113937151 6f1c2a9e-5b1d-4d3e-9f00-1a2b3c4d5e6f.local 51234 typ host generation 0',
    cgnat: 'candidate:2 1 UDP 1677729535 100.72.1.5 40000 typ srflx raddr 192.168.1.3 rport 53511',
    publicSrflx: 'candidate:2 1 UDP 1677729535 203.0.113.7 40000 typ srflx raddr 192.168.1.3 rport 53511',
    relayServer: 'candidate:9 1 UDP 337641727 172.25.78.169 49408 typ relay raddr 192.168.1.3 rport 9',
    relayPublic: 'candidate:10 1 UDP 337641727 198.51.100.20 61000 typ relay raddr 203.0.113.7 rport 40000',
};
const denied = ['host', 'hostTcp', 'hostV6', 'linkV6', 'loopSrflx', 'mdns', 'cgnat'];
const kept = ['publicSrflx', 'relayServer', 'relayPublic'];
for (const name of denied) if (!deniedByRelay(board[name])) throw new Error(`relay-candidates-check: ${name} must be skipped`);
for (const name of kept) if (deniedByRelay(board[name])) throw new Error(`relay-candidates-check: ${name} must be kept`);

const handlers = { onSendIce() {}, onSendAnswer() {}, onSendClose() {}, onNeedReconnect() {} };
async function deliver(entrance) {
    globalThis.__policy = { entrance, login_required: entrance === 'remote' };
    added.length = 0;
    const rtc = new WebRTCManager(handlers);
    rtc.createPeerConnection();
    for (const candidate of Object.values(board)) await rtc.handleRemoteIce({ candidate, sdpMLineIndex: 0, sdpMid: 'video0' });
    await rtc.handleRemoteIce({ candidate: '', sdpMLineIndex: 0, sdpMid: 'video0' });
    rtc.destroy();
    return [...added];
}

const remote = await deliver('remote');
const expected = [...kept.map(name => board[name]), ''];
if (JSON.stringify(remote) !== JSON.stringify(expected)) throw new Error(`relay-candidates-check: remote entrance added ${JSON.stringify(remote)}`);
const lan = await deliver('lan');
if (lan.length !== Object.keys(board).length + 1) throw new Error(`relay-candidates-check: LAN entrance added ${lan.length} candidates`);

console.info(`relay-candidates-check: OK (${denied.length} skipped, ${kept.length} kept on remote entrance, LAN unchanged)`);
