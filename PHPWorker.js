const { spawn } = require("child_process");
const { StringDecoder } = require("string_decoder");
const dbConfig = require('./config');
const path = require('path');

class PHPWorker {
    constructor(options = {}) {
        this.scriptPath = path.resolve(`${dbConfig.systemRootPath}plugin/YPTSocket/worker.php`);
        this.requestTimeout = options.requestTimeout || 30000;
        this.maxQueueSize = options.maxQueueSize || 5000;
        this.queue = [];
        this.active = null;
        this.sequence = 0;
        this.closed = false;
        this.blocked = false;
        this.phpProcess = null;
        this.restartDelay = 100;
        this.start();
    }

    start() {
        if (this.closed || this.phpProcess) return;
        this.decoder = new StringDecoder('utf8');
        this.buffer = '';
        this.blocked = false;
        this.exited = false;
        this.inputClosed = false;
        this.awaitingStartup = true;
        this.loggedError = false;
        let child;
        try {
            child = spawn("php", [this.scriptPath]);
        } catch {}
        if (!child?.pid || !child.stdout) {
            // A failed spawn may return no pipes (EMFILE) or pipes but no process (ENOENT).
            child?.on('error', () => {});
            for (const pipe of [child?.stdin, child?.stdout, child?.stderr]) {
                pipe?.on('error', () => {});
                pipe?.destroy();
            }
            this.scheduleRestart('PHP worker could not start');
            return;
        }
        this.phpProcess = child;
        child.stdout.on('data', data => {
            if (this.phpProcess === child && !this.retireTimer) this.onData(data);
        });
        child.stderr.on('data', () => {
            // PHP also writes to AVideo's log; do not copy response data/tokens here.
            if (this.phpProcess === child && !this.retireTimer) this.logError('PHP reported an error; check the AVideo log.');
        });
        child.stdout.on('error', () => this.failProcess(child, 'PHP output failed'));
        child.stderr.on('error', () => this.failProcess(child, 'PHP error stream failed'));
        child.stdin.on('drain', () => {
            if (this.phpProcess !== child) return;
            this.blocked = false;
            this.pump();
        });
        child.stdin.on('error', error => this.inputError(child, error, 'PHP input closed'));
        child.on('error', () => this.failProcess(child, 'PHP worker could not start'));
        child.on('exit', () => {
            if (this.phpProcess !== child) return;
            this.exited = true;
            if (this.retireTimer) this.finishRetirement(child);
            else this.awaitClose(child);
        });
        // Only close guarantees stdout has drained. Until then a final answer or notice can arrive.
        child.on('close', () => {
            if (this.phpProcess !== child) return;
            if (this.retireTimer) this.finishRetirement(child);
            else this.failStopped(child);
        });
    }

    awaitClose(child) {
        // A process started by PHP can inherit stdout and delay close long after PHP is gone.
        if (!this.drainTimer) this.drainTimer = setTimeout(() => this.failStopped(child), 2000);
    }

    failStopped(child) {
        this.failProcess(child, this.inputClosed ? 'PHP input closed' : 'PHP worker exited');
    }

    clearDrainTimer() {
        clearTimeout(this.drainTimer);
        this.drainTimer = null;
    }

    inputError(child, error, reason) {
        if (this.phpProcess !== child || this.retireTimer || this.exited) return;
        // A broken pipe (EOF on Windows) can precede the retirement notice. Give it time to arrive.
        if (['EPIPE', 'EOF'].includes(error?.code)) {
            this.inputClosed = true;
            this.awaitClose(child);
        } else this.failProcess(child, reason);
    }

    logError(reason) {
        if (!this.loggedError) console.error('[PHPWorker]', reason);
        this.loggedError = true;
    }

    retire(child) {
        this.clearDrainTimer();
        this.retireTimer = setTimeout(() => {
            if (this.phpProcess !== child) return;
            child.kill('SIGKILL');
            this.finishRetirement(child);
        }, 2000);
        // Only this notice guarantees that an unanswered action was never run.
        const request = this.active;
        this.active = null;
        if (request) {
            clearTimeout(request.timer);
            if (request.unreadable) this.complete(request, null, new Error('PHP worker answer unreadable'));
            else if (++request.retirements <= 3) this.queue.unshift(request);
            else this.complete(request, null, new Error('PHP worker restarted too often'));
        }
        if (this.exited) this.finishRetirement(child);
        else this.pump();
    }

    releaseChild(child) {
        this.phpProcess = null;
        // Descendants can keep inherited pipes (and this worker's listeners) alive indefinitely.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
    }

    finishRetirement(child) {
        if (this.phpProcess !== child) return;
        clearTimeout(this.retireTimer);
        this.retireTimer = null;
        this.releaseChild(child);
        this.restartDelay = 100;
        this.start();
        this.pump();
    }

    onData(data) {
        this.buffer += this.decoder.write(data);
        if (this.buffer.length > 8 * 1024 * 1024) {
            this.failProcess(this.phpProcess, 'PHP response exceeded the buffer limit');
            return;
        }
        let newline;
        while ((newline = this.buffer.indexOf('\n')) !== -1) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            let response;
            try {
                response = line ? JSON.parse(line) : null;
            } catch (error) {
                this.logError('Invalid JSON line from PHP.');
            }
            if (response?.retiring === true && response.id === null && response.error === false &&
                response.msg === 'Worker retiring' && response.response === null && Object.keys(response).length === 5) {
                this.retire(this.phpProcess);
                return;
            }
            // PHP announces startup once, before its first reply. Lookalikes are ambiguous.
            if (this.awaitingStartup && response?.msg === 'PHP Worker started' &&
                response.error === false && response.response === null && Object.keys(response).length === 3) {
                this.awaitingStartup = false;
                continue;
            }
            if (!this.active) continue;
            if (response?.id !== this.active.id) {
                // PHP json_encode can fail after the action ran, leaving just a newline.
                // A later matching reply is still valid, but a notice alone is now ambiguous.
                this.active.unreadable = true;
                continue;
            }
            this.awaitingStartup = false;
            const request = this.active;
            this.active = null;
            if (!response.error) this.restartDelay = 100;
            this.complete(request, response.response, response.error ? new Error('PHP request failed') : null);
            // Yield between requests so socket events and disconnects can run.
            setImmediate(() => this.pump());
        }
    }

    send(action, params = {}, callback) {
        if (this.closed || this.queue.length + (this.active ? 1 : 0) >= this.maxQueueSize) {
            setImmediate(() => this.complete({ callback }, null, new Error(this.closed ? 'PHP worker closed' : 'PHP queue full')));
            return;
        }
        const request = {
            id: `${Date.now()}-${++this.sequence}`,
            callback,
            retirements: 0,
            deadline: Date.now() + this.requestTimeout,
        };
        // Getters and nested toJSON methods can call send() or close() during serialization.
        this.queue.push(request);
        try {
            const message = { ...params, id: request.id, action, workerProtocol: 2 };
            if (typeof message.toJSON === 'function') throw new TypeError('Cannot replace the PHP request envelope');
            request.line = JSON.stringify(message) + '\n';
        } catch (error) {
            const index = this.queue.indexOf(request);
            if (index === -1) return; // Already completed by close() or expiration.
            this.queue.splice(index, 1);
            setImmediate(() => this.complete(request, null, error));
        }
        this.pump();
    }

    pump() {
        if (this.closed || this.active || this.expiring) return;
        clearTimeout(this.queueTimer);
        // A timeout callback may enqueue another request. Let this loop drain the expired prefix.
        this.expiring = true;
        while (this.queue.length && this.queue[0].deadline <= Date.now()) {
            this.complete(this.queue.shift(), null, new Error('PHP queue timeout'));
        }
        this.expiring = false;
        if (!this.queue[0]?.line) return; // Empty or still being serialized.
        if (this.blocked || this.restartTimer || this.retireTimer || this.exited || this.inputClosed) {
            this.queueTimer = setTimeout(() => this.pump(), Math.max(1, this.queue[0].deadline - Date.now()));
            return;
        }
        const child = this.phpProcess;
        const request = this.queue.shift();
        this.active = request;
        request.timer = setTimeout(() => this.failProcess(child, 'PHP request timeout'), Math.max(1, request.deadline - Date.now()));
        try {
            this.blocked = !child.stdin.write(request.line);
        } catch (error) {
            this.inputError(child, error, 'PHP input write failed');
        }
    }

    complete(request, response, error = null) {
        clearTimeout(request.timer);
        try {
            if (typeof request.callback === 'function') request.callback(response, error);
        } catch {
            console.error('[PHPWorker] Request callback failed.');
        }
    }

    scheduleRestart(reason) {
        // Always report why a child was lost, even if it already logged a warning.
        console.error('[PHPWorker]', reason);
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            this.start();
            this.pump();
        }, this.restartDelay);
        this.restartDelay = Math.min(this.restartDelay * 2, 5000);
    }

    failProcess(child, reason) {
        if (!child || this.phpProcess !== child) return;
        if (this.retireTimer && !this.closed) return;
        clearTimeout(this.retireTimer);
        this.clearDrainTimer();
        this.releaseChild(child);
        this.blocked = false;
        this.buffer = '';
        // Only stop the child owned by this instance, never another server's worker.
        child.kill('SIGKILL');
        const request = this.active;
        this.active = null;
        if (!this.closed) this.scheduleRestart(reason);
        // Never replay an in-flight API action: it may already have changed state.
        if (request) this.complete(request, null, new Error(reason));
        this.pump();
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.restartTimer);
        clearTimeout(this.queueTimer);
        this.failProcess(this.phpProcess, 'PHP worker closed');
        const pending = this.queue.splice(0);
        pending.forEach(request => this.complete(request, null, new Error('PHP worker closed')));
    }
}

module.exports = PHPWorker;
