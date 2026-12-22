const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// GHSA-g47w-frrc-8xr7: live counter names reach every client, so they must not carry the transmission key
// when the Streamer sent the public id (live_key.socket_id); older tokens keep the raw key.
function load(file, replacements, extra = {}) {
    const context = { module: { exports: {} }, require: name => replacements[name] || require(name),
        console: { log() {}, error() {}, warn() {} }, URLSearchParams, process, Buffer, setTimeout, clearTimeout, setImmediate, setInterval() {}, ...extra };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
    return context.module.exports;
}
function handler() {
    const log = new Proxy({}, { get: () => () => {} });
    const Handler = load('MessageHandler.js', { './PHPWorker': class {}, './logger': log,
        './SocketMessageType': require('../SocketMessageType') });
    return new Handler({}, { serverVersion: 'test' }, 'test', { send() {} });
}
let n = 0;
function connect(h, live_key, users_id = 0) {
    const socket = { id: `s${++n}`, yptQueue: [], emit() {}, join() {}, on() {}, disconnect() {} };
    h.finishConnection(socket, { from_users_id: users_id, live_key, selfURI: '/live/1/test', yptDeviceId: `d${n}` }, 'Live');
    return socket;
}
const RAW = '5f2b1c3d4e5a6';
const PUBLIC = 'a'.repeat(32) + '0123456789abcdef'.repeat(2);

test('getTotals uses the public counter name when the token has one', () => {
    const h = handler();
    connect(h, { key: RAW, live_servers_id: 2, socket_id: PUBLIC });
    connect(h, { key: RAW, live_servers_id: 2, socket_id: PUBLIC }, 7);
    const totals = h.getTotals();
    assert.equal(totals[`total_on_live_${PUBLIC}_2`], 2);
    assert.ok(!JSON.stringify(totals).includes(RAW));
    const { users_id_online, users_uri } = h.getUsersInfo();
    assert.ok(!JSON.stringify(users_id_online).includes(RAW));
    assert.ok(!JSON.stringify(users_uri).includes(RAW));
});

test('tokens from older Streamers keep the raw counter name', () => {
    const h = handler();
    connect(h, { key: RAW, live_servers_id: 0 });
    connect(h, { key: RAW, live_servers_id: 0, socket_id: 'not-a-hash' });
    assert.equal(h.getTotals()[`total_on_live_${RAW}_0`], 2);
});

test('viewers are still found by the raw key', () => {
    const h = handler();
    const sent = [];
    const s = connect(h, { key: RAW, live_servers_id: 1, socket_id: PUBLIC });
    s.emit = (...args) => sent.push(args);
    connect(h, { key: 'other', live_servers_id: 1, socket_id: PUBLIC.replace(/a/g, 'b') });
    h.msgToAllSameLive(RAW, 1, { msg: 'x' });
    assert.equal(sent.length, 1);
});

test('clients without a live do not create a counter', () => {
    const h = handler();
    connect(h, false);
    assert.ok(!Object.keys(h.getTotals()).some(name => name.startsWith('total_on_live_')));
});

test('presence and relays expose only the public live reference, even after token refresh', () => {
    const h = handler();
    const live = { key: RAW, cleanKey: RAW, live_servers_id: 2, socket_id: PUBLIC };
    const s = connect(h, live, 7);
    const presence = h.msgToAllQueue[0];
    assert.ok(!JSON.stringify(presence).includes(RAW));
    assert.equal(presence.live_key.socket_id, PUBLIC);
    assert.equal(presence.live_key.live_servers_id, 2);
    s.clientInfo = { ...s.clientInfo, live_key: live };
    h.processIncomingMessage(s, { to_users_id: 0, msg: 'hello' });
    const relay = h.msgToAllQueue.at(-1);
    assert.deepEqual(JSON.parse(JSON.stringify(relay.live_key)), { live_servers_id: 2, socket_id: PUBLIC });
    assert.equal(live.key, RAW);
    assert.equal(h.clients.get(s.id).live_key, RAW);
    h.onDisconnect(s, 'closed');
    assert.ok(!JSON.stringify(h.msgToAllQueue).includes(RAW));
});

test('legacy live metadata retains the server id without relaying a key', () => {
    const h = handler();
    const s = connect(h, { key: RAW, live_servers_id: 4 });
    const msg = h.addMetadataToMessage({}, s);
    assert.deepEqual(JSON.parse(JSON.stringify(msg.live_key)), { live_servers_id: 4 });
    assert.equal(h.addMetadataToMessage({}, connect(h, false)).live_key, '');
});

test('an explicitly unavailable public id disables only the counter', () => {
    const h = handler();
    const s = connect(h, { key: RAW, socket_id: '', live_servers_id: 2 });
    assert.ok(!JSON.stringify(h.getTotals()).includes(RAW));
    assert.equal(s.clientInfo.live_key_servers_id, RAW + '_2');
});

test('scalar destinations from the PHP transports only reach matching accounts', () => {
    const h = handler();
    const delivered = [];
    for (const id of [0, 9, 7, 15, 15, 22]) {
        const socket = connect(h, false, id);
        socket.emit = (event, message) => delivered.push([id, message.callback]);
    }
    const event = { callback: 'socketLiveOFFCallback', msg: { key: RAW } };
    h.msgToUsers_id(event, [9, 7, 15]);
    assert.deepEqual(delivered, []);
    for (const id of [9, 7, 15]) h.msgToUsers_id(event, id);
    assert.deepEqual(delivered, [9, 7, 15, 15].map(id => [id, event.callback]));
});
