const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));

function load(file, replacements, extra = {}) {
    const context = { module: { exports: {} }, require: name => replacements[name] || require(name),
        console: { log() {}, error() {} }, URLSearchParams, process, Buffer, setTimeout, clearTimeout, setImmediate, setInterval, ...extra };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
    return context.module.exports;
}
function worker(options = {}, backpressure = false, extra = {}) {
    const children = [];
    const Worker = load('PHPWorker.js', {
        './config': { systemRootPath: '/test/' },
        child_process: { spawn() {
            const child = new EventEmitter();
            const failure = options.spawnError?.();
            if (failure === 'throw') throw Error('EAGAIN');
            if (failure === 'no pipes') { children.push(child); return child; }
            if (failure !== 'no pid') child.pid = children.length + 1;
            child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
            for (const stream of [child.stdout, child.stderr, child.stdin]) {
                stream.destroy = () => { stream.destroyed = true; };
            }
            child.lines = []; child.stdin.write = line => { child.lines.push(JSON.parse(line)); return !backpressure; };
            child.kill = signal => { child.killed = signal; };
            children.push(child); return child;
        } }
    }, extra);
    const instance = new Worker(options);
    const reply = (child, value) => child.stdout.emit('data', Buffer.from(JSON.stringify({ id: child.lines.at(-1).id, response: value }) + '\n'));
    return { instance, children, reply };
}
const retiring = '{"id":null,"error":false,"msg":"Worker retiring","retiring":true,"response":null}\n';
const retire = child => child.stdout.emit('data', Buffer.from(retiring));
function timedWorker(options, backpressure = false) {
    const timers = new Map(); const logs = [];
    let now = 0;
    const fixture = worker(options, backpressure, {
        Date: { now: () => now },
        setTimeout: (fn, delay) => { timers.set(fn, now + delay); return fn; },
        clearTimeout: fn => timers.delete(fn),
        console: { error: (...args) => logs.push(args.join(' ')) }
    });
    function advance(ms) {
        now += ms;
        for (const [fn, time] of timers) {
            if (time > now) continue;
            timers.delete(fn);
            fn();
        }
    }
    return { ...fixture, advance, logs, timers };
}
test('same-millisecond requests have unique IDs and FIFO callbacks', async () => {
    const { instance: w, children, reply } = worker();
    const results = [];
    for (let i = 0; i < 100; i++) w.send('read', {}, value => results.push(value));
    assert.equal(children[0].lines.length, 1);
    for (let i = 0; i < 100; i++) { reply(children[0], i); await tick(); }
    assert.equal(new Set(children[0].lines.map(line => line.id)).size, 100);
    assert.deepEqual(results, Array.from({ length: 100 }, (_, i) => i)); w.close();
});
test('fragmented UTF-8 and multiple lines do not lose responses', () => {
    const { instance: w, children } = worker(); let result;
    w.send('read', {}, value => { result = value; });
    const data = Buffer.from('notice\nnull\n' + JSON.stringify({ id: children[0].lines[0].id, response: 'olá 🌍' }) + '\n');
    for (const byte of data) children[0].stdout.emit('data', Buffer.from([byte]));
    assert.equal(result, 'olá 🌍'); w.close();
});
test('stdin backpressure waits for drain', async () => {
    const { instance: w, children, reply } = worker({}, true);
    w.send('a'); w.send('b'); reply(children[0], 1); await tick();
    assert.equal(children[0].lines.length, 1);
    children[0].stdin.emit('drain'); assert.equal(children[0].lines.length, 2); w.close();
});
test('bounded queue reports overflow, and close completes pending requests once', async () => {
    const { instance: w } = worker({ maxQueueSize: 2 }); const errors = [];
    for (let i = 0; i < 3; i++) w.send('read', {}, (_, error) => errors.push(error?.message));
    await tick(); assert.deepEqual(errors, ['PHP queue full']); w.close(); w.close();
    assert.deepEqual(errors, ['PHP queue full', 'PHP worker closed', 'PHP worker closed']);
});
test('protocol 2 retirement retries only the unanswered request first, with one callback', async () => {
    const { instance: w, children, reply, logs, timers } = timedWorker();
    const first = children[0]; const results = [];
    w.send('API', { workerProtocol: 1 }, (value, error) => results.push([value, error]));
    w.send('next');
    assert.equal(first.lines[0].workerProtocol, 2);
    retire(first);
    first.stdin.emit('drain'); w.send('last');
    assert.equal(first.lines.length, 1);
    assert.equal(children.length, 1);
    first.emit('exit', 0);
    first.emit('close', 0);
    assert.deepEqual(children[1].lines, first.lines);
    reply(first, 'stale'); reply(children[1], 'done'); await tick();
    assert.deepEqual(results, [['done', null]]);
    assert.equal(children[1].lines[1].action, 'next');
    assert.equal(children[1].lines[1].workerProtocol, 2);
    assert.deepEqual(logs, []); w.close(); assert.equal(timers.size, 0);
});
test('an unreadable answer before retirement must never replay a possibly completed action', async () => {
    for (const line of ['', 'corrupt', '{"id":"unexpected"}']) {
        const { instance: w, children, reply, logs } = timedWorker();
        const results = [];
        w.send('first'); w.send('API', {}, (_, error) => results.push(error?.message)); w.send('next');
        reply(children[0], true); await tick();
        assert.equal(children[0].lines.length, 2);
        children[0].stdout.emit('data', Buffer.from(line + '\r\n'));
        retire(children[0]); children[0].emit('exit', 0);
        assert.equal(children[1].lines[0].action, 'next');
        assert.deepEqual(results, ['PHP worker answer unreadable']);
        assert.ok(!logs.some(message => message.includes('corrupt')));
        w.close();
    }
});
test('a retiring flag on a reply or unrelated JSON does not authorize replay', () => {
    const { instance: w, children, advance } = timedWorker();
    const results = [];
    w.send('API', {}, (value, error) => results.push(error ? error.message : value));
    const first = children[0];
    first.stdout.emit('data', Buffer.from('{"retiring":true}\n'));
    const answer = { id: first.lines[0].id, retiring: true, response: 42 };
    first.stdout.emit('data', Buffer.from(JSON.stringify(answer) + '\n'));
    first.emit('close', 1); advance(100);
    assert.deepEqual(results, [42]);
    assert.equal(children[1].lines.length, 0);
    w.close();
});
test('an incomplete retirement notice never authorizes replay', () => {
    for (const change of [{ id: 1 }, { id: undefined }, { error: true }, { msg: 'Shutting down' }, { retiring: 1 }, { response: {} }]) {
        const { instance: w, children, advance } = timedWorker(); const errors = [];
        w.send('API', {}, (_, error) => errors.push(error?.message)); w.send('next');
        const notice = JSON.stringify({ ...JSON.parse(retiring), ...change }) + '\n';
        children[0].stdout.emit('data', Buffer.from(notice));
        children[0].emit('exit', 0); children[0].emit('close', 0); advance(100);
        assert.deepEqual(errors, ['PHP worker exited']);
        assert.equal(children[1].lines[0].action, 'next'); w.close();
    }
});
test('a retirement lookalike with extra fields cannot suppress a matching answer or cause replay', () => {
    const { instance: w, children, advance } = timedWorker(); const results = [];
    w.send('API', {}, (value, error) => results.push(error?.message ?? value));
    w.send('next');
    const first = children[0];
    const lookalike = JSON.stringify({ ...JSON.parse(retiring), headers: null });
    const answer = JSON.stringify({ id: first.lines[0].id, error: false, response: 1 });
    first.stdout.emit('data', Buffer.from(lookalike + '\n' + answer + '\n'));
    first.emit('exit', 0); first.emit('close', 0); advance(100);
    assert.deepEqual(results, [1]);
    assert.equal(children[1].lines[0].action, 'next'); w.close();
});
test('close during serialization completes the request once even if serialization then throws', async () => {
    for (const fail of [false, true]) {
        const { instance: w, children, timers } = timedWorker(); const errors = [];
        w.send('API', { get value() { w.close(); if (fail) throw Error(); return 1; } },
            (_, error) => errors.push(error?.message));
        await tick();
        assert.deepEqual(errors, ['PHP worker closed']);
        assert.equal(w.queue.length, 0); assert.equal(children[0].lines.length, 0); assert.equal(timers.size, 0);
    }
});
test('a nested send during serialization respects FIFO and the queue limit', async () => {
    for (const maxQueueSize of [1, 2]) {
        const { instance: w, children, reply } = timedWorker({ maxQueueSize }); const results = [];
        w.send('first', { get value() {
            w.send('second', {}, (_, error) => results.push(error?.message ?? 2));
            return 1;
        } }, (_, error) => results.push(error?.message ?? 1));
        const child = children[0];
        assert.equal(child.lines[0].action, 'first');
        reply(child, true); await tick();
        assert.equal(child.lines.length, maxQueueSize);
        if (maxQueueSize === 2) reply(child, true);
        assert.deepEqual(results, [1, maxQueueSize === 1 ? 'PHP queue full' : 2]); w.close();
    }
});
test('serialization errors and top-level toJSON cannot replace the protocol or block queued work', async () => {
    const { instance: w, children, reply } = timedWorker(); const results = [];
    const record = (_, error) => results.push(!!error);
    w.send('API', { toJSON() { return {}; } }, record);
    w.send('API', { get value() { w.send('next', {}, record); return 1n; } }, record);
    await tick();
    assert.deepEqual(results, [true, true]);
    assert.equal(children[0].lines.length, 1);
    assert.equal(children[0].lines[0].action, 'next');
    assert.equal(children[0].lines[0].workerProtocol, 2);
    reply(children[0], true); w.close(); assert.deepEqual(results, [true, true, false]);
});
test('only the exact startup message leaves an unanswered request safe to retry', () => {
    const started = { error: false, msg: 'PHP Worker started', response: null };
    for (const [line, safe] of [[started, true], [{ ...started, id: null }, false],
        [{ msg: started.msg }, false], [{ ...started, error: true }, false],
        [{ ...started, response: 1 }, false], [{ ...started, retiring: true }, false]]) {
        const { instance: w, children } = timedWorker(); const errors = [];
        w.send('API', {}, (_, error) => errors.push(error?.message)); w.send('next');
        children[0].stdout.emit('data', Buffer.from(JSON.stringify(line) + '\n' + retiring));
        children[0].emit('exit', 0);
        assert.deepEqual(errors, safe ? [] : ['PHP worker answer unreadable']);
        assert.equal(children[1].lines[0].action, safe ? 'API' : 'next'); w.close();
    }
});
test('a second startup line or one after an answer cannot hide an ambiguous action', async () => {
    const started = '{"error":false,"msg":"PHP Worker started","response":null}\n';
    for (const prior of ['startup', 'answer']) {
        const { instance: w, children, reply } = timedWorker(); const errors = [];
        if (prior === 'startup') children[0].stdout.emit('data', Buffer.from(started));
        else { w.send('first'); reply(children[0], true); await tick(); }
        w.send('API', {}, (_, error) => errors.push(error?.message)); w.send('next');
        children[0].stdout.emit('data', Buffer.from(started + retiring));
        children[0].emit('exit', 0);
        assert.deepEqual(errors, ['PHP worker answer unreadable']);
        assert.equal(children[1].lines[0].action, 'next'); w.close();
    }
});
test('process and stream errors during retirement do not turn it into a crash', () => {
    const { instance: w, children, logs } = timedWorker();
    w.send('API'); retire(children[0]);
    children[0].stderr.emit('data', 'late');
    for (const source of [children[0], children[0].stdout, children[0].stderr, children[0].stdin]) source.emit('error', new Error());
    assert.equal(children[0].killed, undefined);
    children[0].emit('exit', 0);
    assert.deepEqual(children[1].lines, children[0].lines);
    assert.deepEqual(logs, []); w.close();
});
test('a send inside an answer callback can be retried, then closed from its own callback', async () => {
    const { instance: w, children, timers, reply, logs } = timedWorker();
    const first = children[0]; const results = [];
    w.send('read', {}, value => {
        results.push(value);
        w.send('API', {}, result => { results.push(result); w.close(); });
        w.send('pending', {}, (_, error) => results.push(error?.message));
    });
    const answer = JSON.stringify({ id: first.lines[0].id, response: 1 });
    first.stdout.emit('data', Buffer.from(answer + '\n' + retiring));
    assert.equal(first.lines.length, 2);
    first.emit('exit', 0);
    assert.equal(children[1].lines[0].id, first.lines[1].id);
    reply(children[1], 2); await tick();
    assert.deepEqual(results, [1, 2, 'PHP worker closed']);
    assert.equal(timers.size, 0); assert.equal(children.length, 2);
    assert.deepEqual(logs, []);
});
test('exit before final stdout preserves the answer and retirement without replay', async () => {
    const { instance: w, children, logs } = timedWorker();
    const first = children[0]; const results = [];
    w.send('answered', {}, value => results.push(value)); w.send('next');
    first.emit('exit', 0);
    const answer = JSON.stringify({ id: first.lines[0].id, response: 42 });
    first.stdout.emit('data', Buffer.from(answer + '\n' + retiring.slice(0, 10)));
    await tick();
    assert.equal(first.lines.length, 1);
    first.stdout.emit('data', Buffer.from(retiring.slice(10)));
    assert.deepEqual(results, [42]);
    assert.equal(children[1].lines[0].action, 'next');
    first.emit('close', 0);
    assert.deepEqual(logs, []); w.close();
});
test('a stuck retiring worker is killed after two seconds and the original deadline still applies', () => {
    const { instance: w, children, advance, logs } = timedWorker({ requestTimeout: 2500 });
    const errors = [];
    w.send('API', {}, (_, error) => errors.push(error?.message));
    advance(100);
    children[0].stdin.emit('error', { code: 'EPIPE' });
    retire(children[0]); advance(1999);
    assert.equal(children[0].killed, undefined);
    advance(1);
    assert.equal(children[0].killed, 'SIGKILL');
    assert.deepEqual(children[1].lines, children[0].lines);
    children[0].emit('close', 0);
    assert.deepEqual(logs, []);
    advance(399); assert.deepEqual(errors, []);
    advance(1); assert.deepEqual(errors, ['PHP request timeout']); w.close();
});
test('queue deadlines apply while waiting for retirement, final output or restart', () => {
    for (const state of ['retiring', 'exited', 'backoff']) {
        const { instance: w, children, advance, timers } = timedWorker({ requestTimeout: 50 });
        const errors = []; const first = children[0];
        if (state === 'exited') first.emit('exit', 1);
        if (state === 'backoff') first.emit('close', 1);
        w.send('API', {}, (_, error) => errors.push(error?.message));
        if (state === 'retiring') retire(first);
        advance(49); assert.deepEqual(errors, []);
        w.send('next'); advance(1);
        assert.deepEqual(errors, ['PHP queue timeout']);
        if (state === 'retiring') {
            first.emit('exit', 0);
            assert.equal(children[1].lines[0].action, 'next');
        }
        w.close(); assert.equal(timers.size, 0);
    }
});
test('a queue timeout under backpressure can close the worker before drain', async () => {
    const { instance: w, children, reply, advance, timers, logs } = timedWorker({ requestTimeout: 50 }, true);
    const errors = [];
    w.send('first');
    w.send('waiting', {}, (_, error) => { errors.push(error?.message); w.close(); });
    w.send('last', {}, (_, error) => errors.push(error?.message));
    reply(children[0], true); await tick();
    advance(49); assert.deepEqual(errors, []);
    advance(1);
    assert.deepEqual(errors, ['PHP queue timeout', 'PHP worker closed']);
    children[0].stdin.emit('drain'); advance(2000);
    assert.deepEqual(errors, ['PHP queue timeout', 'PHP worker closed']);
    assert.equal(children[0].lines.length, 1); assert.equal(children.length, 1);
    assert.equal(timers.size, 0); assert.deepEqual(logs, []);
});
test('expired callbacks can enqueue more work without recursing through the queue', () => {
    const { instance: w, children, advance, logs, timers } = timedWorker({ requestTimeout: 50 });
    let expired = 0; let closed = 0;
    w.send('stuck');
    for (let i = 0; i < 4999; i++) {
        w.send('read', {}, (_, error) => {
            if (error?.message === 'PHP queue timeout') expired++;
            w.send('next', {}, (_, failure) => { if (failure?.message === 'PHP worker closed') closed++; });
        });
    }
    children[0].emit('close', 1);
    advance(50); // Expire before the 100 ms restart can pump the queue.
    assert.equal(expired, 4999);
    assert.equal(children.length, 1);
    assert.equal(logs.length, 1);
    w.close(); assert.equal(closed, 4999); assert.equal(timers.size, 0);
});
test('a fourth retirement fails the request and lets the queue proceed', () => {
    const { instance: w, children } = timedWorker(); const errors = [];
    w.send('API', {}, (_, error) => errors.push(error?.message)); w.send('next');
    for (let i = 0; i < 4; i++) {
        assert.deepEqual(errors, []);
        assert.deepEqual(children[i].lines, children[0].lines);
        retire(children[i]); children[i].emit('close', 0);
    }
    assert.deepEqual(errors, ['PHP worker restarted too often']);
    assert.equal(children[4].lines[0].action, 'next'); w.close();
});
test('close during retirement fails all pending requests once and cancels restart', () => {
    const { instance: w, children, advance } = timedWorker(); const errors = [];
    for (let i = 0; i < 2; i++) w.send('read', {}, (_, error) => errors.push(error?.message));
    retire(children[0]); w.close(); children[0].emit('close', 0); advance(30000);
    assert.deepEqual(errors, ['PHP worker closed', 'PHP worker closed']);
    assert.equal(children.length, 1);
});
test('worker crash fails in-flight action without replay and resumes queued work', () => {
    const { instance: w, children, reply, advance } = timedWorker(); let failures = 0; let value;
    w.send('API', {}, (_, error) => { if (error) failures++; });
    w.send('read', {}, response => { value = response; });
    children[0].emit('exit', 1);
    children[0].emit('close', 1);
    advance(100);
    assert.equal(children.length, 2); assert.equal(children[1].lines[0].action, 'read');
    reply(children[1], 42); assert.equal(value, 42); assert.equal(failures, 1); w.close();
});
test('a broken pipe without a retirement notice never authorizes a retry', () => {
    const { instance: w, children, advance } = timedWorker(); const errors = [];
    w.send('API', {}, (_, error) => errors.push(error?.message)); w.send('next');
    children[0].stdin.emit('error', { code: 'EPIPE' });
    children[0].emit('close', 1); advance(100);
    assert.deepEqual(errors, ['PHP input closed']);
    assert.equal(children[1].lines[0].action, 'next'); w.close();
});
test('a worker whose stdout stays open after exit is replaced after two seconds', () => {
    for (const active of [true, false]) {
        const { instance: w, children, reply, advance, timers } = timedWorker(); const results = [];
        const record = (value, error) => results.push(error ? error.message : value);
        if (active) w.send('API', {}, record);
        children[0].emit('exit', 1);
        w.send('next', {}, record);
        advance(1999); assert.deepEqual(results, []);
        advance(1); assert.deepEqual(results, active ? ['PHP worker exited'] : []);
        advance(100);
        assert.equal(children[1].lines[0].action, 'next');
        reply(children[1], 'done'); children[0].emit('close', 1);
        assert.deepEqual(results.slice(active ? 1 : 0), ['done']);
        assert.equal(children.length, 2);
        w.close(); assert.equal(timers.size, 0);
    }
});
test('discarded workers release inherited pipes and old stream errors cannot stop the replacement', () => {
    for (const clean of [true, false]) {
        const { instance: w, children, advance, timers } = timedWorker();
        const old = children[0];
        old.emit('exit', 0);
        assert.ok(!old.stdout.destroyed);
        if (clean) retire(old);
        else { advance(2000); advance(100); }
        assert.ok(old.stdout.destroyed && old.stderr.destroyed);
        w.send('next');
        old.stdout.emit('error', new Error()); old.stderr.emit('error', new Error());
        assert.equal(children[1].killed, undefined);
        w.close(); assert.equal(timers.size, 0);
    }
});
test('output stream errors fail the active action once and never retry it', () => {
    for (const stream of ['stdout', 'stderr']) {
        const { instance: w, children, advance, logs } = timedWorker();
        const results = [];
        w.send('API', {}, (_, error) => results.push(!!error)); w.send('next');
        children[0][stream].emit('error', new Error('private data'));
        retire(children[0]); children[0].emit('close', 1); advance(100);
        assert.deepEqual(results, [true]);
        assert.equal(children[1].lines[0].action, 'next');
        assert.equal(logs.length, 1);
        assert.ok(!logs[0].includes('private data')); w.close();
    }
});
test('a broken pipe between the final answer and notice still permits a clean restart', () => {
    const { instance: w, children, reply, logs } = timedWorker();
    w.send('read'); reply(children[0], 1);
    children[0].stdin.emit('error', { code: 'EOF' });
    w.send('next'); retire(children[0]); children[0].emit('exit', 0);
    assert.equal(children[0].lines.length, 1);
    assert.deepEqual(logs, []);
    assert.equal(children[1].lines[0].action, 'next'); w.close();
});
test('a write error before the notice is retried on Linux and Windows, and otherwise fails in two seconds', () => {
    for (const code of ['EPIPE', 'EOF']) {
        const { instance: w, children, advance, logs } = timedWorker(); const errors = [];
        w.send('API', {}, (_, error) => errors.push(error?.message));
        children[0].stdin.emit('error', { code });
        retire(children[0]); children[0].emit('exit', 0);
        assert.deepEqual(children[1].lines, children[0].lines);
        advance(2000); assert.equal(children.length, 2);
        assert.deepEqual(errors, []); assert.deepEqual(logs, []);
        children[1].stdin.emit('error', { code });
        advance(1999); assert.deepEqual(errors, []);
        advance(1); assert.deepEqual(errors, ['PHP input closed']);
        assert.equal(children[1].killed, 'SIGKILL'); w.close();
    }
});
test('a synchronous write failure allows replay only after a broken pipe and a valid notice', () => {
    for (const code of ['EPIPE', 'EOF', 'EIO']) {
        const { instance: w, children, advance, logs, timers } = timedWorker(); const errors = [];
        const first = children[0];
        first.stdin.write = () => { throw Object.assign(new Error(), { code }); };
        w.send('API', {}, (_, error) => errors.push(error?.message)); w.send('next');
        assert.deepEqual(errors, code === 'EIO' ? ['PHP input write failed'] : []);
        assert.equal(timers.size, 2);
        retire(first); first.emit('exit', 0); advance(100);
        assert.equal(children[1].lines[0].action, code === 'EIO' ? 'next' : 'API');
        assert.equal(logs.length, code === 'EIO' ? 1 : 0); w.close(); assert.equal(timers.size, 0);
    }
});
test('output after the retirement notice is never taken as an answer', () => {
    const { instance: w, children, reply, timers } = timedWorker(); const results = [];
    w.send('API', {}, value => results.push(value));
    const late = JSON.stringify({ id: children[0].lines[0].id, response: 'late' }) + '\n';
    children[0].stdout.emit('data', Buffer.from(retiring + late + retiring));
    children[0].stdout.emit('data', Buffer.from(late + retiring));
    children[0].emit('exit', 0);
    children[0].stdout.emit('data', Buffer.from(late));
    assert.deepEqual(results, []);
    reply(children[1], 'done'); assert.deepEqual(results, ['done']);
    w.close(); assert.equal(timers.size, 0);
});
test('an answer after a broken pipe is delivered and queued work waits for the next child', async () => {
    const { instance: w, children, reply, advance } = timedWorker(); const results = [];
    w.send('API', {}, value => results.push(value)); w.send('next');
    children[0].stdin.emit('error', { code: 'EPIPE' });
    reply(children[0], 'done'); await tick();
    assert.deepEqual(results, ['done']); assert.equal(children[0].lines.length, 1);
    advance(2000); advance(100);
    assert.equal(children[1].lines[0].action, 'next'); w.close();
});
test('a failed spawn keeps the retried and queued requests and backs off instead of crashing', () => {
    for (const failure of ['throw', 'no pipes', 'no pid']) {
        let mode;
        const { instance: w, children, advance, logs, timers, reply } = timedWorker({ spawnError: () => mode });
        const results = [];
        w.send('API', {}, (value, error) => results.push(error?.message ?? value));
        advance(20);
        w.send('next', {}, (_, error) => results.push(error?.message));
        const first = children[0];
        retire(first); mode = failure;
        first.emit('exit', 0);
        // A failed spawn can still return pipes and emit its error on the next tick.
        if (failure === 'no pid') {
            assert.equal(children[1].lines.length, 0);
            assert.ok(children[1].stdin.destroyed && children[1].stdout.destroyed && children[1].stderr.destroyed);
        }
        if (failure !== 'throw') children[1].emit('error', new Error('spawn failed'));
        advance(100);
        assert.deepEqual(logs, Array(2).fill('[PHPWorker] PHP worker could not start'));
        mode = null;
        const count = children.length;
        advance(199); assert.equal(children.length, count);
        advance(1); assert.equal(children.length, count + 1);
        assert.deepEqual(children.at(-1).lines, first.lines);
        assert.deepEqual([...timers.values()], [30000]);
        if (failure !== 'throw') {
            children[2].emit('error', new Error());
            children[2].stdout?.emit('error', new Error());
            children[2].emit('close', 1);
        }
        reply(children.at(-1), 'done'); assert.deepEqual(results, ['done']);
        mode = failure; children.at(-1).emit('close', 1);
        advance(100); w.close();
        assert.deepEqual(results, ['done', 'PHP worker closed']);
        assert.equal(timers.size, 0);
    }
});
test('failed starts respect queue deadlines, late errors and close during backoff', () => {
    for (const failure of ['throw', 'no pipes', 'no pid']) {
        let attempts = 0;
        const { instance: w, children, advance, timers, logs } = timedWorker({
            requestTimeout: 150, spawnError: () => { attempts++; return failure; }
        });
        const errors = [];
        w.send('first', {}, (_, error) => errors.push(error?.message));
        advance(99); assert.equal(attempts, 1);
        advance(1); assert.equal(attempts, 2);
        w.send('second', {}, (_, error) => errors.push(error?.message));
        advance(49); assert.deepEqual(errors, []);
        advance(1); assert.deepEqual(errors, ['PHP queue timeout']);
        w.close();
        for (const child of children) { child.emit('error', new Error()); child.emit('close', 1); }
        advance(5000);
        assert.deepEqual(errors, ['PHP queue timeout', 'PHP worker closed']);
        assert.equal(attempts, 2); assert.equal(timers.size, 0); assert.equal(logs.length, 2);
    }
});
test('close leaves no timer behind in any worker state', () => {
    const states = [() => {}, child => child.emit('exit', 1), child => child.stdin.emit('error', { code: 'EPIPE' }),
        retire, child => { child.emit('exit', 1); child.emit('close', 1); }];
    for (const enter of states) {
        const { instance: w, children, advance, timers } = timedWorker(); let calls = 0;
        w.send('API', {}, () => calls++); w.send('next', {}, () => calls++);
        enter(children[0]); w.close();
        assert.equal(timers.size, 0); assert.equal(calls, 2);
        children[0].emit('exit', 0); children[0].emit('close', 0); advance(30000);
        assert.equal(timers.size, 0); assert.equal(calls, 2); assert.equal(children.length, 1);
    }
});
test('crash backoff doubles to five seconds and resets on success or clean retirement', () => {
    const { instance: w, children, reply, advance, logs } = timedWorker();
    function crash(delay) {
        const count = children.length; const child = children.at(-1);
        const before = logs.length;
        child.stderr.emit('data', 'private data');
        child.stderr.emit('data', 'private data');
        child.emit('exit', 1); child.emit('close', 1);
        // One warning per child, and its loss is still reported.
        assert.deepEqual(logs.slice(before), ['[PHPWorker] PHP reported an error; check the AVideo log.',
            '[PHPWorker] PHP worker exited']);
        advance(delay - 1); assert.equal(children.length, count);
        advance(1); assert.equal(children.length, count + 1);
    }
    for (const delay of [100, 200, 400, 800, 1600, 3200, 5000, 5000]) crash(delay);
    w.send('read'); reply(children.at(-1), true);
    crash(100); crash(200);
    w.send('read');
    const failed = JSON.stringify({ id: children.at(-1).lines[0].id, error: true }) + '\n';
    children.at(-1).stdout.emit('data', Buffer.from(failed));
    crash(400);
    retire(children.at(-1)); children.at(-1).emit('exit', 0);
    crash(100);
    const count = children.length;
    children.at(-1).emit('close', 1); w.close(); advance(5000);
    assert.equal(children.length, count);
});
test('timeout fails stuck and expired requests without hanging callbacks', () => {
    const { instance: w, children, advance, timers } = timedWorker({ requestTimeout: 20 });
    const results = [];
    w.send('API', {}, (_, error) => results.push(error?.message));
    w.send('read', {}, (_, error) => results.push(error?.message));
    advance(19); assert.deepEqual(results, []);
    advance(1); assert.deepEqual(results, ['PHP request timeout', 'PHP queue timeout']);
    advance(100); assert.equal(children[1].lines.length, 0);
    w.close(); assert.equal(timers.size, 0);
});
test('late events from a killed worker cannot disturb its replacement', async () => {
    const { instance: w, children, reply, advance, logs, timers } = timedWorker({ requestTimeout: 50 }, true);
    const results = []; const old = children[0];
    w.send('stuck', {}, (_, error) => results.push(error?.message));
    advance(50); advance(100);
    assert.ok(old.killed && old.stdin.destroyed);
    w.send('API', {}, value => results.push(value)); w.send('next');
    const before = logs.length;
    old.stderr.emit('data', 'late'); old.stdin.emit('error', { code: 'EPIPE' });
    old.emit('error', new Error()); old.emit('exit', null, 'SIGKILL'); old.emit('close', null, 'SIGKILL');
    reply(children[1], 'done'); await tick();
    old.stdin.emit('drain');
    assert.equal(children[1].lines.length, 1, 'only its own drain unblocks the replacement');
    children[1].stdin.emit('drain');
    assert.equal(children[1].lines[1].action, 'next');
    assert.deepEqual(results, ['PHP request timeout', 'done']);
    assert.equal(logs.length, before); assert.equal(children.length, 2);
    w.close(); assert.equal(timers.size, 0);
});
test('a retried request expires at its original deadline while the worker is still retiring', () => {
    const { instance: w, children, advance, timers } = timedWorker({ requestTimeout: 1000 }); const errors = [];
    w.send('API', {}, (_, error) => errors.push(error?.message));
    advance(100); retire(children[0]);
    advance(899); assert.deepEqual(errors, []);
    advance(1); assert.deepEqual(errors, ['PHP queue timeout']);
    children[0].emit('exit', 0);
    assert.equal(children[1].lines.length, 0); w.close(); assert.equal(timers.size, 0);
});
test('a request retired under backpressure is sent to the replacement without waiting for drain', () => {
    const { instance: w, children } = timedWorker({}, true);
    w.send('API'); retire(children[0]); children[0].emit('exit', 0);
    assert.deepEqual(children[1].lines, children[0].lines); w.close();
});
test('output while idle is ignored and does not taint the next request', () => {
    const { instance: w, children } = timedWorker(); const errors = [];
    children[0].stdout.emit('data', Buffer.from('\nnotice\n{"id":"unexpected"}\n'));
    w.send('API', {}, (_, error) => errors.push(error?.message));
    retire(children[0]); children[0].emit('exit', 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(children[1].lines, children[0].lines); w.close();
});
test('close inside an answer callback discards a notice from the same chunk', () => {
    const { instance: w, children, timers } = timedWorker(); const results = [];
    w.send('API', {}, value => { results.push(value); w.close(); });
    w.send('next', {}, (_, error) => results.push(error?.message));
    const answer = JSON.stringify({ id: children[0].lines[0].id, response: 1 });
    children[0].stdout.emit('data', Buffer.from(answer + '\n' + retiring));
    assert.deepEqual(results, [1, 'PHP worker closed']);
    assert.equal(timers.size, 0); assert.equal(children.length, 1);
});
test('an unexpected input error or oversized output fails at once and is never retried', () => {
    for (const reason of ['PHP input closed', 'PHP response exceeded the buffer limit']) {
        const { instance: w, children, advance } = timedWorker(); const errors = [];
        w.send('API', {}, (_, error) => errors.push(error?.message)); w.send('next');
        if (reason === 'PHP input closed') children[0].stdin.emit('error', { code: 'EIO' });
        else children[0].stdout.emit('data', Buffer.alloc(8 * 1024 * 1024 + 1, 'x'));
        assert.deepEqual(errors, [reason]);
        retire(children[0]); advance(100);
        assert.equal(children[1].lines[0].action, 'next'); w.close();
    }
});
test('stdin errors neither extend the drain limit nor discard final output', () => {
    // The limit starts with the first sign of loss, not with the last one.
    let { instance: w, children, advance, timers } = timedWorker(); const errors = [];
    w.send('API', {}, (_, error) => errors.push(error?.message));
    children[0].stdin.emit('error', { code: 'EPIPE' });
    advance(1000); children[0].emit('exit', 1);
    advance(999); assert.deepEqual(errors, []);
    advance(1); assert.deepEqual(errors, ['PHP input closed']); w.close(); assert.equal(timers.size, 0);
    // After exit any stdin error is expected, and a notice can still arrive.
    ({ instance: w, children, advance, timers } = timedWorker());
    w.send('API');
    children[0].emit('exit', 0); children[0].stdin.emit('error', { code: 'EIO' });
    retire(children[0]); assert.deepEqual(children[1].lines, children[0].lines);
    // A broken pipe during retirement must leave no timer for the replacement.
    retire(children[1]); children[1].stdin.emit('error', { code: 'EPIPE' });
    assert.equal(timers.size, 2, 'only the retirement and queue timers');
    children[1].emit('exit', 0);
    assert.deepEqual(children[2].lines, children[0].lines); w.close(); assert.equal(timers.size, 0);
});

function handler(extra = {}) {
    const auth = [];
    const intervals = [];
    const log = new Proxy({}, { get: () => () => {} });
    const Handler = load('MessageHandler.js', { './PHPWorker': class {}, './logger': log,
        './SocketMessageType': require('../SocketMessageType') }, { setInterval: fn => intervals.push(fn), ...extra });
    const h = new Handler({}, { serverVersion: 'test' }, 'test', { send: (action, params, cb) => auth.push(cb) });
    const listeners = {}; const emitted = [];
    const s = { id: 's1', handshake: { query: { webSocketToken: 'token' } },
        on: (event, fn) => { listeners[event] = fn; }, emit: (...args) => emitted.push(args),
        join() {}, disconnect: () => listeners.disconnect('test') };
    return { h, s, listeners, emitted, auth, intervals };
}
test('early messages wait for authentication and retain order', async () => {
    const { h, s, listeners, auth } = handler(); const seen = [];
    h.processIncomingMessage = (_, message) => seen.push(message.n);
    h.onConnection(s);
    for (let n = 0; n < 10; n++) listeners.message([JSON.stringify({ webSocketToken: 'token', n })]);
    assert.equal(seen.length, 0); assert.equal(auth.length, 1);
    auth[0]({ from_users_id: 1 });
    for (let i = 0; i < 12; i++) await tick();
    assert.deepEqual(seen, Array.from({ length: 10 }, (_, i) => i));
});
test('short-lived PHP sender delivers accepted messages without becoming a ghost client', async () => {
    const { h, s, listeners, auth } = handler(); let delivered = 0;
    h.processIncomingMessage = () => delivered++; h.onConnection(s);
    listeners.message({ webSocketToken: 'token' }); listeners.disconnect('transport close');
    auth[0]({ from_users_id: 1 }); await tick();
    assert.equal(delivered, 1); assert.equal(h.clients.size, 0); assert.equal(h.getTotals().total_users_online, 0);
});
test('invalid authentication never routes queued messages or joins online clients', () => {
    const { h, s, listeners, auth } = handler(); let delivered = 0;
    h.processIncomingMessage = () => delivered++; h.onConnection(s);
    listeners.message({ webSocketToken: 'token' }); auth[0](null, new Error('timeout'));
    assert.equal(delivered, 0); assert.equal(h.clients.size, 0); assert.equal(s.yptQueue.length, 0);
});
test('presence uses the PHP-validated selfURI and ignores handshake URL overrides', () => {
    const { h, s, auth } = handler();
    const selfURI = 'https://example.test/chat?room_users_id=5#chat';
    s.handshake.query.webSocketSelfURI = 'https://example.test/other';
    h.onConnection(s);
    auth[0]({ from_users_id: 1, selfURI });
    assert.equal(h.clients.get(s.id).selfURI, selfURI);
    assert.equal(h.getUsersInfo().users_id_online[0].selfURI, selfURI);
});
test('concurrent token lookups share one PHP request', () => {
    const { h, auth } = handler(); let callbacks = 0;
    for (let i = 0; i < 50; i++) h.getDecryptedInfo('same', () => callbacks++);
    assert.equal(auth.length, 1); auth[0]({ from_users_id: 1 }); assert.equal(callbacks, 50);
});
test('admin token validation returns to PHP instead of using the five-minute cache', () => {
    const { h, auth } = handler();
    let result;
    h.getDecryptedInfo('admin', value => { result = value; });
    auth[0]({ from_users_id: 1, isAdmin: true });
    assert.equal(result.isAdmin, true);
    // PHP can reject this same token on the next request when its lifetime has ended.
    h.getDecryptedInfo('admin', value => { result = value; });
    assert.equal(auth.length, 2);
    auth[1](false);
    assert.equal(result, false);
});
test('ordinary token validation retains its five-minute cache', () => {
    const { h, auth } = handler();
    const info = { from_users_id: 2, isAdmin: false };
    h.getDecryptedInfo('ordinary', () => {});
    auth[0](info);
    let result;
    h.getDecryptedInfo('ordinary', value => { result = value; });
    assert.equal(auth.length, 1);
    assert.equal(result, info);
});
test('a silent admin connection closes at its validated deadline', () => {
    const timers = new Map(); let next = 0;
    const { h, s, auth } = handler({ Date: { now: () => 1000000 },
        setTimeout: (fn, delay) => { const id = ++next; timers.set(id, { fn, delay }); return id; },
        clearTimeout: id => timers.delete(id) });
    h.onConnection(s);
    auth[0]({ from_users_id: 1, isAdmin: true, socketTokenExpiresAt: 1060 });
    assert.equal(h.clients.size, 1);
    assert.equal(timers.get(1).delay, 61000);
    timers.get(1).fn();
    assert.equal(h.clients.size, 0);
    assert.equal(timers.size, 0);
});
test('only a fresh admin token can extend an existing admin connection', () => {
    const timers = new Map(); let next = 0;
    const { h, s, auth } = handler({ Date: { now: () => 1000000 },
        setTimeout: (fn, delay) => { const id = ++next; timers.set(id, { fn, delay }); return id; },
        clearTimeout: id => timers.delete(id) });
    h.onConnection(s);
    auth[0]({ from_users_id: 1, isAdmin: true, socketTokenExpiresAt: 1060 });
    h.processIncomingMessage = () => {};
    h.onMessage(s, { webSocketToken: 'ordinary' });
    auth[1]({ from_users_id: 2, isAdmin: false });
    h.onMessage(s, { webSocketToken: 'ordinary' }); // Cache hit.
    assert.equal(auth.length, 2);
    assert.equal(timers.size, 1);
    assert.equal(timers.get(1).delay, 61000);
    h.onMessage(s, { webSocketToken: 'renewed-admin' });
    auth[2]({ from_users_id: 1, isAdmin: true, socketTokenExpiresAt: 1120 });
    assert.equal(timers.has(1), false);
    assert.equal(timers.get(2).delay, 121000);
});
test('an admin sender that disconnected before validation leaves no timer behind', async () => {
    const timers = new Map(); let next = 0; let delivered = 0;
    const { h, s, listeners, auth } = handler({
        setTimeout: (fn, delay) => { const id = ++next; timers.set(id, { fn, delay }); return id; },
        clearTimeout: id => timers.delete(id) });
    const info = { from_users_id: 1, isAdmin: true, socketTokenExpiresAt: Math.floor(Date.now() / 1000) + 43200 };
    h.processIncomingMessage = () => delivered++;
    h.onConnection(s);
    listeners.message({ webSocketToken: 'token' }); listeners.disconnect('transport close');
    auth[0](info); auth[1](info); await tick();
    assert.equal(delivered, 1);
    assert.equal(timers.size, 0);
});
test('reconnect keeps only the new admin timer when old message validation completes late', () => {
    const timers = new Map();
    const { h, s, listeners, auth } = handler({ Date: { now: () => 1000000 },
        setTimeout: (fn, delay) => { timers.set(fn, delay); return fn; },
        clearTimeout: fn => timers.delete(fn) });
    const info = { from_users_id: 1, isAdmin: true, socketTokenExpiresAt: 1060 };
    h.onConnection(s);
    auth[0](info);
    assert.equal(timers.size, 1);
    listeners.message({ webSocketToken: 'token', msg: 'accepted' });
    listeners.disconnect('transport close');
    assert.equal(timers.size, 0);

    const next = new EventEmitter();
    next.id = 's2';
    next.handshake = { query: { webSocketToken: 'renewed' } };
    next.join = () => {};
    next.disconnect = () => next.emit('disconnect', 'closed');
    h.onConnection(next);
    auth[2]({ ...info, socketTokenExpiresAt: 1120 });
    const activeTimer = next.yptAdminTimer;
    auth[1](info);
    assert.equal(timers.size, 1);
    assert.equal(timers.get(activeTimer), 121000);
    assert.equal(h.msgToAllQueue.at(-1).msg, 'accepted');
    activeTimer();
    assert.equal(timers.size, 0);
    assert.equal(h.clients.size, 0);
});
test('ordinary and anonymous connections have no admin expiry timer', () => {
    for (const from_users_id of [0, 2]) {
        const { h, s, auth } = handler({ setTimeout: () => { throw Error('Unexpected admin timer'); } });
        h.onConnection(s);
        auth[0]({ from_users_id, isAdmin: false });
        assert.equal(h.clients.size, 1);
    }
});
test('cache hits avoid full scans and expired tokens are still rejected immediately', () => {
    const { h } = handler();
    for (let i = 0; i < 10000; i++) h.decryptedInfoCache.set(String(i), { data: {}, createdAt: Date.now() });
    h.cleanupOldCache(); let scans = 0;
    const iterate = h.decryptedInfoCache[Symbol.iterator].bind(h.decryptedInfoCache);
    h.decryptedInfoCache[Symbol.iterator] = () => { scans++; return iterate(); };
    for (let i = 0; i < 1000; i++) assert.ok(h.getCachedDecryptedInfo('1'));
    assert.equal(scans, 0);
    h.decryptedInfoCache.set('expired', { data: {}, createdAt: Date.now() - 300001 });
    assert.equal(h.getCachedDecryptedInfo('expired'), null);
});
test('totals cache invalidates on connect and disconnect', () => {
    const { h, s, auth, listeners } = handler(); const before = h.getTotals();
    h.onConnection(s); auth[0]({ from_users_id: 1 });
    assert.equal(h.getTotals().total_users_online, 1); assert.notEqual(h.getTotals(), before);
    assert.equal(h.getTotals(), h.getTotals()); listeners.disconnect('test');
    assert.equal(h.getTotals().total_users_online, 0);
});
test('broadcast reaches admins once and keeps their metadata out of the public room', () => {
    const { h, intervals } = handler(); const deliveries = [];
    h.io = { to: room => {
        const delivery = { room };
        const target = { except: excluded => { delivery.excluded = excluded; return target; },
            emit: (_, message) => deliveries.push({ ...delivery, message }) };
        return target;
    } };
    h.startPeriodicBroadcast(); h.msgToAllQueue.push({ msg: 'test' }); intervals[0]();
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[0].room, 'globalRoom'); assert.equal(deliveries[0].excluded, 'adminsRoom');
    assert.equal('users_uri' in deliveries[0].message, false);
    assert.equal(deliveries[1].room, 'adminsRoom'); assert.ok(deliveries[1].message.users_uri);
});
test('sending to multiple tabs computes totals only once', () => {
    const { h } = handler(); let totals = 0; let sent = 0;
    h.getTotals = () => { totals++; return {}; };
    for (let i = 0; i < 10; i++) h.clients.set(String(i), { users_id: 1, id: String(i), socket: { emit: () => sent++ } });
    h.clients.forEach(client => h.indexClient(client));
    h.msgToUsers_id({}, 1); assert.equal(sent, 10); assert.equal(totals, 1);
});

test('resource routing preserves the requested recipient and sender metadata', () => {
    const { h, s } = handler(); const received = [];
    s.clientInfo = { id: s.id, users_id: 1 };
    for (const id of [s.id, 'recipient']) h.clients.set(id, { id, socket: { emit: (_, msg) => received.push({ id, msg }) } });
    h.processIncomingMessage(s, { resourceId: 'recipient', msg: 'hello' });
    assert.equal(received.length, 1); assert.equal(received[0].id, 'recipient');
    assert.equal(received[0].msg.resourceId, s.id);
});

test('destination-free broadcast and live redirect are not replaced by sender resourceId', () => {
    const { h, s } = handler(); s.clientInfo = { id: s.id, users_id: 1 };
    let redirect; h.msgToAllSameLive = (...args) => redirect = args;
    h.processIncomingMessage(s, { msg: 'broadcast' }); assert.equal(h.msgToAllQueue.length, 1);
    h.processIncomingMessage(s, { json: { redirectLive: { live_key: 'live', live_servers_id: 2 } } });
    assert.equal(redirect[0], 'live'); assert.equal(redirect[1], 2);
});

test('numeric and string user IDs deliver equally without changing special destinations', () => {
    const { h } = handler(); const received = [];
    h.clients.set('r', { users_id: 7, id: 'r', socket: { emit: () => received.push('r') } });
    h.indexClient(h.clients.get('r'));
    for (const id of [7, '7', '007']) h.msgToUsers_id({}, id);
    for (const id of [-1, '-1', false, null, '', '7invalid', 7.5]) h.msgToUsers_id({}, id);
    assert.equal(received.length, 3);
});

test('minimal Send Viewers messages use the explicit broadcast destination without a live key', () => {
    const { h, s } = handler();
    s.clientInfo = { id: s.id, users_id: 1 };
    h.msgToAllSameLive = () => assert.fail('Explicit broadcast must not require a live key');
    const redirectLive = { viewerUrl: 'https://example.invalid/next', customMessage: 'Watch next',
        users_id: 9, live_servers_id: 3, row: { users_id: 9 } };
    h.processIncomingMessage(s, { to_users_id: 0, callback: 'redirectLive', json: { redirectLive } });
    assert.equal(h.msgToAllQueue.length, 1);
    assert.equal(h.msgToAllQueue[0].json.redirectLive, redirectLive);
    assert.equal('live_key' in h.msgToAllQueue[0].json.redirectLive, false);
});

test('literal percent signs and malformed escapes cannot crash connection setup', () => {
    for (const title of ['50% discount', '%E0%A4%A', '100%25%20ready']) {
        const { h, s, auth } = handler(); s.handshake.query.page_title = title;
        assert.doesNotThrow(() => h.onConnection(s)); auth[0]({ from_users_id: 7 });
        assert.ok(h.clients.get(s.id).page_title);
    }
});

test('presence snapshots agree with totals and publish departures without another message', () => {
    const { h, s, auth, listeners, intervals, emitted } = handler(); const messages = [];
    h.io = { to: () => ({ except() { return this; }, emit: (_, msg) => messages.push(msg) }) };
    h.startPeriodicBroadcast(); h.onConnection(s); auth[0]({ from_users_id: 7, ip: '127.0.0.1', yptDeviceId: 'device' });
    assert.equal(emitted.find(event => event[0] === 'yptReady')[1].resourceId, s.id);
    intervals[0]();
    assert.equal(messages[0].autoUpdateOnHTML.total_devices_online, 1);
    assert.equal(messages[0].users_id_online[0].users_id, 7);
    assert.equal(messages[0].messages.length, 0);
    listeners.disconnect('test'); intervals[0]();
    assert.equal(messages[2].users_id_online.length, 0);
    assert.equal(messages[2].autoUpdateOnHTML.total_users_online, 0);
    intervals[0](); assert.equal(messages.length, 4, 'idle server avoids repeated snapshots');
});

test('indexed private delivery preserves tabs, payloads and cleanup without scanning other users', () => {
    const { h } = handler(); const received = [];
    function connect(id, user) {
        const socket = { id, yptQueue: [], emit: (event, message) => { if (event === 'message') received.push({ id, message }); }, join() {} };
        h.finishConnection(socket, { from_users_id: user, ip: '127.0.0.1', yptDeviceId: id }, 'Chat');
        return socket;
    }
    const tab1 = connect('tab1', 7), tab2 = connect('tab2', '7');
    for (let i = 0; i < 1000; i++) connect('other-' + i, i + 100);
    h.getTotals(); // Presence snapshot computed once; routing must not scan it.
    const originalValues = h.clients.values;
    h.clients.values = () => { throw Error('Private routing scanned all users'); };
    const payload = { msg: { id: 42 }, resourceId: 'sender', autoUpdateOnHTML: { custom: 9 } };
    h.msgToUsers_id(payload, '007'); h.msgToUsers_id(payload, 99999);
    assert.deepEqual(received.map(item => item.id), ['tab1', 'tab2']);
    assert.equal(received[0].message.resourceId, 'sender');
    assert.equal(received[0].message.autoUpdateOnHTML.custom, 9);
    assert.equal(received[0].message.autoUpdateOnHTML.socket_resourceId, 'tab1');
    assert.equal(received[0].message.autoUpdateOnHTML.total_users_online, 1002);
    h.clients.values = originalValues;
    h.onDisconnect(tab1, 'test'); received.length = 0;
    h.msgToUsers_id(payload, 7); assert.deepEqual(received.map(item => item.id), ['tab2']);
    h.onDisconnect(tab2, 'test'); assert.equal(h.clientsByUser.has(7), false);
    connect('reconnected', 7); received.length = 0;
    h.msgToUsers_id(payload, 7); assert.deepEqual(received.map(item => item.id), ['reconnected']);
    assert.equal(payload.autoUpdateOnHTML.socket_resourceId, undefined, 'Caller payload remains unchanged');
});

test('unauthenticated or already disconnected sockets never enter the recipient index', () => {
    const { h, s, auth, listeners } = handler();
    h.onConnection(s); assert.equal(h.clientsByUser.size, 0);
    listeners.disconnect('transport close'); auth[0]({ from_users_id: 7 });
    assert.equal(h.clientsByUser.size, 0);
});
