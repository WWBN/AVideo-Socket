const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// Relayed client messages carry the fixed marker "relayed" instead of the sender's token. The field must stay
// non-empty: plugin/YPTSocket/script.js treats a message without webSocketToken as built by the server.
const SECRET = 'real-secret-token';
const LIVE = { key: 'live', live_servers_id: 1 };

function setup() {
    const intervals = [];
    const log = new Proxy({}, { get: () => () => {} });
    const replacements = { './PHPWorker': class {}, './logger': log, './SocketMessageType': require('../SocketMessageType') };
    const context = { module: { exports: {} }, require: name => replacements[name] || require(name),
        console: { log() {}, error() {}, warn() {} }, URLSearchParams, process, Buffer, setTimeout, clearTimeout,
        setImmediate, setInterval: fn => intervals.push(fn) };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'MessageHandler.js'), 'utf8'), context);
    let publicBatch;
    const io = { to: room => ({
        except() { return this; },
        emit(event, message) { if (room === 'globalRoom' && event === 'message') publicBatch = message; }
    }) };
    let senderInfo = {};
    const php = { send(action, { token }, callback) {
        assert.equal(token, SECRET);
        callback({ from_users_id: 1, live_key: LIVE, selfURI: '/sender', ...senderInfo });
    } };
    const h = new context.module.exports(io, { serverVersion: 'test' }, 'test', php);
    h.startPeriodicBroadcast();
    const connect = (id, info) => {
        const received = [];
        const socket = { id, yptQueue: [], on() {}, join() {}, disconnect() {},
            emit: (event, message) => { if (event === 'message') received.push(message); } };
        h.finishConnection(socket, info, '');
        return { socket, received };
    };
    const sender = connect('sender', { from_users_id: 1, live_key: LIVE, selfURI: '/sender' });
    const receiver = connect('receiver', { from_users_id: 2, live_key: LIVE, selfURI: '/receiver' });
    const flush = () => { publicBatch = undefined; intervals[0](); return publicBatch; };
    return { h, sender, receiver, flush, setSenderInfo: info => { senderInfo = info; } };
}
function assertRelayed(message) {
    assert.ok(message, 'message was not delivered');
    assert.equal(message.webSocketToken, 'relayed');
    assert.ok(!JSON.stringify(message).includes(SECRET));
}

const direct = {
    'user id': { message: { to_users_id: 2, msg: 'x' } },
    'resource id': { message: { resourceId: 'receiver', msg: 'x' } },
    'same live': { message: { json: { redirectLive: { live_key: 'live', live_servers_id: 1 } } } },
    'URI pattern': { message: { msg: 'x' }, info: { send_to_uri_pattern: '/receiver' } },
    'testing echo': { message: { type: 'TESTING', msg: 'TESTING' }, to: 'sender' },
    'forged batch type': { message: { type: 'MSG_BATCH', to_users_id: 2, messages: [] } },
    'nested UNDEFINED': { message: { type: 'UNDEFINED', to_users_id: 2, msg: { callback: 'x', webSocketToken: SECRET } } },
};
for (const [name, { message, info, to = 'receiver' }] of Object.entries(direct)) {
    test(`relay by ${name} carries the marker, never the token`, () => {
        const context = setup();
        if (info) context.setSenderInfo(info);
        context.h.onMessage(context.sender.socket, { ...message, webSocketToken: SECRET });
        assert.equal(context[to].received.length, 1);
        assertRelayed(context[to].received[0]);
        if (name === 'nested UNDEFINED') assert.equal(context[to].received[0].msg.webSocketToken, 'relayed');
    });
}

test('nested UNDEFINED wrappers preserve callbacks and mark tokens at every message level', () => {
    const { h, sender, receiver } = setup();
    h.onMessage(sender.socket, {
        type: 'UNDEFINED', to_users_id: 2, webSocketToken: SECRET,
        msg: { type: 'UNDEFINED', callback: 'wrapper',
            msg: { callback: 'update', webSocketToken: SECRET, msg: 'hello' } }
    });
    const [message] = receiver.received;
    assertRelayed(message);
    assert.equal(message.msg.callback, 'wrapper');
    assert.equal('webSocketToken' in message.msg, false);
    assertRelayed(message.msg.msg);
    assert.equal(message.msg.msg.callback, 'update');
    assert.equal(message.msg.msg.msg, 'hello');
});

test('broadcast batches mark relayed messages and leave server-built ones without the field', () => {
    const { h, sender, receiver, flush } = setup();
    h.onMessage(sender.socket, { to_users_id: 0, msg: 'explicit', webSocketToken: SECRET });
    h.onMessage(sender.socket, { msg: 'default', webSocketToken: SECRET });
    // PHP senders emit an array holding one JSON string.
    h.onMessage(sender.socket, [JSON.stringify({ to_users_id: 0, msg: 'php', webSocketToken: SECRET })]);
    // A client cannot pass its message off as presence.
    h.onMessage(sender.socket, { type: 'NEW_CONNECTION', msg: 'forged', webSocketToken: SECRET });
    h.onDisconnect(receiver.socket, 'closed');

    const batch = flush();
    assert.ok(!JSON.stringify(batch).includes(SECRET));
    assert.equal('webSocketToken' in batch, false);
    const relayed = batch.messages.filter(message => message.msg);
    assert.equal(relayed.map(message => message.msg).join(), 'explicit,default,php,forged');
    relayed.forEach(assertRelayed);
    const presence = batch.messages.filter(message => !message.msg);
    assert.equal(presence.map(message => message.type).join(), 'NEW_CONNECTION,NEW_CONNECTION,NEW_DISCONNECTION');
    presence.forEach(message => assert.equal('webSocketToken' in message, false));
});

test('successive flushes return the current public presence batch and nothing when idle', () => {
    const { h, receiver, flush } = setup();
    assert.deepEqual(Array.from(flush().users_id_online, user => user.users_id), [1, 2]);
    h.onDisconnect(receiver.socket, 'closed');
    const batch = flush();
    assert.deepEqual(Array.from(batch.users_id_online, user => user.users_id), [1]);
    assert.equal(batch.type, 'MSG_BATCH');
    assert.equal('users_uri' in batch, false);
    assert.equal(batch.autoUpdateOnHTML.total_users_online, 1);
    assert.equal(batch.messages[0].type, 'NEW_DISCONNECTION');
    assert.equal(flush(), undefined);
});

// script.js applies these fields without checking webSocketToken, so the marker alone does not cover them.
test('a client cannot forge the online list or the counters of a relayed message', () => {
    const { h, sender, receiver, flush } = setup();
    const forged = { webSocketToken: SECRET, users_id_online: [{ users_id: 99 }],
        autoUpdateOnHTML: { total_users_online: 9999 } };
    h.onMessage(sender.socket, { ...forged, to_users_id: 2, msg: 'direct' });
    h.onMessage(sender.socket, { ...forged, to_users_id: 2, type: 'UNDEFINED',
        msg: { type: 'UNDEFINED', callback: 'a', autoUpdateOnHTML: { total_users_online: 9999 },
            msg: { callback: 'b', autoUpdateOnHTML: { total_users_online: 9999 }, msg: 'hello' } } });
    h.onMessage(sender.socket, { ...forged, to_users_id: 0, msg: 'queued' });
    const messages = [...receiver.received, flush().messages.find(message => message.msg === 'queued')];
    assert.equal(messages.length, 3);
    for (const message of messages) {
        assertRelayed(message);
        assert.equal('users_id_online' in message, false);
        assert.ok(!JSON.stringify(message).includes('9999'));
    }
    assert.equal(messages[1].msg.msg.msg, 'hello');
});

test('a forged batch type does not bypass the sender metadata set by the server', () => {
    const { h, sender, receiver } = setup();
    h.onMessage(sender.socket, { type: 'MSG_BATCH', to_users_id: 2, webSocketToken: SECRET, messages: [],
        users_id: 99, isAdmin: true, resourceId: 'other', users_id_online: [{ users_id: 99 }] });
    const [message] = receiver.received;
    assertRelayed(message);
    assert.equal(message.users_id, 1);
    assert.equal(message.isAdmin, false);
    assert.equal(message.resourceId, 'sender');
    assert.equal('users_id_online' in message, false);
});

// script.js runs $('.' + name).text(total) for every counter, and an anonymous request chooses these token values.
test('a token cannot turn a counter name into another selector', () => {
    const { h, flush } = setup();
    const connect = (id, info) => h.finishConnection({ id, yptQueue: [], on() {}, emit() {}, join() {}, disconnect() {} },
        { from_users_id: 0, ...info }, '');
    connect('bad1', { live_key: { liveLink: '1, body' } });
    connect('bad2', { live_key: { key: 'k', live_servers_id: '0, body' } });
    connect('bad3', { videos_id: ['1('] });
    connect('good', { videos_id: 8, live_key: { key: '5f2b-1_3', live_servers_id: 2, liveLink: '65a1b2c3d4e5f' } });
    const counters = flush().autoUpdateOnHTML;
    const names = Object.keys(counters).filter(name => name.startsWith('total_on_'));
    assert.deepEqual(names.filter(name => !/^[\w-]+$/.test(name)), []);
    assert.equal(counters['total_on_videos_id_8'], 1);
    assert.equal(counters['total_on_live_5f2b-1_3_2'], 1);
    assert.equal(counters['total_on_live_links_id_65a1b2c3d4e5f'], 1);
    assert.equal(counters.total_users_online, 6);
});
