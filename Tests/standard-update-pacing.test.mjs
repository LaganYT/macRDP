#!/usr/bin/env node
// Offline tests for bounded, coalesced update pacing in the embedded
// Standard ARD viewer.
//
// The real methods are lifted out of rfb.js and ard-patch.js and run in a VM
// against fake sockets, clocks and timers. The gate itself is a pure module
// imported for real. No browser, socket, timer, build, app launch or network.
//
// What is covered:
//   * one update per turn, resumed in a later task, in order and with none
//     skipped (delta frames are never dropped);
//   * at most one continuation timer, however many socket messages arrive;
//   * the time budget bounds a turn even inside one large update, at a rect
//     boundary, without re-decoding a rect;
//   * the first update is handled immediately;
//   * teardown cancels the continuation and a late one does nothing;
//   * a finished update is still flipped when the budget expires on its last
//     rect, an incomplete rect resumes in place, and a pending render flush
//     resumes in a later task;
//   * pacing follows the latched embedded identity through Observe, Control,
//     exclusive control, release, independent viewOnly changes and a display
//     switch, and is excluded for High Performance and standalone viewers;
//   * ard.html latches that identity onto each RFB before setup.

import { describe, it } from 'node:test';
import { deepStrictEqual, equal, ok, strictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { standardEmbeddedUpdatePacing, UPDATE_TURN_MAX_MS,
         UPDATE_TURN_MAX_UPDATES } from '../Vendor/noVNC-ARD/ard/update-pacing.js';

const RFB_SRC = readFileSync(
    new URL('../Vendor/noVNC-ARD/noVNC/core/rfb.js', import.meta.url), 'utf8');
const PATCH_SRC = readFileSync(
    new URL('../Vendor/noVNC-ARD/ard/ard-patch.js', import.meta.url), 'utf8');
const ARD_HTML = readFileSync(
    new URL('../Vendor/noVNC-ARD/ard.html', import.meta.url), 'utf8');

// Slice a class method out of rfb.js, balancing its braces.
function extractMethod(source, name) {
    const marker = `    ${name}(`;
    const start = source.indexOf(marker);
    if (start < 0) throw new Error('missing method in rfb.js: ' + name);
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
            depth -= 1;
            if (depth === 0) return source.slice(start, i + 1);
        }
    }
    throw new Error('unterminated method in rfb.js: ' + name);
}

// Slice a top-level `X = function (...) { ... };` assignment out of a file.
function extractAssignment(source, marker) {
    const start = source.indexOf(marker);
    if (start < 0) throw new Error('missing in ard-patch.js: ' + marker);
    const end = source.indexOf('\n};', start);
    if (end < 0) throw new Error('unterminated assignment: ' + marker);
    return source.slice(start, end + 3);
}

// Slice an assignment whose body ends with a line `});` (Object.defineProperty).
function extractProperty(source, marker) {
    const start = source.indexOf(marker);
    if (start < 0) throw new Error('missing property: ' + marker);
    const end = source.indexOf('\n});', start);
    if (end < 0) throw new Error('unterminated property: ' + marker);
    return source.slice(start, end + 4);
}

// Slice `UI.connect = function (...) { ... };` out of the inline module.
function extractConnectWrapper(source) {
    const marker = 'UI.connect = function (evt, password) {';
    const start = source.indexOf(marker);
    if (start < 0) throw new Error('missing UI.connect wrapper in ard.html');
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
            depth -= 1;
            if (depth === 0) {
                const end = source.indexOf(';', i);
                return source.slice(start, end + 1);
            }
        }
    }
    throw new Error('unterminated UI.connect wrapper in ard.html');
}

// Install a real rfb.js method on a fake prototype object.
function installMethod(context, name) {
    const method = extractMethod(RFB_SRC, name).trim();
    const signature = method.replace(/^[A-Za-z0-9_$]+/, '');
    vm.runInContext(`RFB.prototype.${name} = function ${signature};`, context);
}

// ---------------------------------------------------------------------------
// Message loop: pacing, coalescing, order, teardown

function makeLoopHarness({ budget = { updates: 1, ms: 12 }, script = [],
                           channel = false } = {}) {
    const clock = { now: 0 };
    const timers = new Map();
    const channelTasks = [];
    let nextTimer = 1;
    const processed = [];

    // A MessageChannel stand-in: posted tasks run as macrotasks that are not
    // timer-throttled, so they still run while the page is hidden.
    class FakeMessageChannel {
        constructor() {
            this.port1 = {
                onmessage: null,
                closed: false,
                close() { this.closed = true; },
            };
            const port1 = this.port1;
            this.port2 = {
                closed: false,
                postMessage(data) {
                    channelTasks.push({ port1, data });
                },
                close() { this.closed = true; },
            };
        }
    }

    // Visibility is simulated: hiding runs the browser's visibilitychange
    // listener and throttles timer tasks; message tasks keep running.
    const doc = {
        hidden: false,
        setHidden(value) {
            this.hidden = value;
            rfb._handleVisibilityChange();
        },
    };

    const rfb = {
        _rfbConnectionState: 'connected',
        _flushing: false,
        _messageResumePending: false,
        _messageResumeTimer: null,
        _messageResumeRun: null,
        _messageResumeChannel: null,
        _messagePacingActive: false,
        _messageTurnStart: 0,
        _messageTurnBudget: null,
        _messageTurnUpdates: 0,
        _messageYieldRequested: false,
        _sock: {
            rQwait() { return script.length === 0; },
        },
        _normalMsg() {
            if (script.length === 0) return false;
            const message = script.shift();
            processed.push(message.id);
            clock.now += message.cost ?? 1;
            if (message.yield) this._messageYieldRequested = true;
            return message.more !== false;
        },
        _messageWorkBudget() { return budget; },
    };

    const context = {
        RFB: { prototype: rfb },
        Log: { Warn() {}, Error() {}, Debug() {} },
        Date: { now: () => clock.now },
        setTimeout(fn) { const id = nextTimer++; timers.set(id, fn); return id; },
        clearTimeout(id) { timers.delete(id); },
    };
    if (channel) context.MessageChannel = FakeMessageChannel;
    vm.createContext(context);
    for (const name of ['_handleMessage', '_scheduleMessageResume',
                        '_cancelMessageResume', '_handleVisibilityChange']) {
        installMethod(context, name);
    }

    return {
        rfb,
        script,
        processed,
        clock,
        pendingTimers: () => timers.size,
        pendingChannelTasks: () => channelTasks.length,
        // Timer tasks are throttled while the page is hidden; a queued timer
        // stays queued instead of running.
        runNextTimer() {
            if (doc.hidden) return false;
            const entry = timers.entries().next().value;
            if (!entry) throw new Error('no timer pending');
            const [id, fn] = entry;
            timers.delete(id);
            fn();
            return true;
        },
        // Message tasks are not timer-throttled, so they run while hidden.
        runNextChannelTask() {
            const entry = channelTasks.shift();
            if (!entry) throw new Error('no channel task pending');
            if (!entry.port1.closed && entry.port1.onmessage) {
                entry.port1.onmessage(entry.data);
            }
        },
        takeNextTimer() {
            const entry = timers.entries().next().value;
            if (!entry) throw new Error('no timer pending');
            timers.delete(entry[0]);
            return entry[1];
        },
        setChannel(enabled) {
            context.MessageChannel = enabled ? FakeMessageChannel : undefined;
        },
        setHidden(value) { doc.setHidden(value); },
    };
}

describe('paced message loop', () => {
    it('handles one update per turn and resumes in order without skipping', () => {
        const h = makeLoopHarness();
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true },
                      { id: 3, cost: 5, yield: true });

        h.rfb._handleMessage();
        deepStrictEqual(h.processed, [1]);
        equal(h.pendingTimers(), 1, 'one continuation is scheduled');

        h.runNextTimer();
        deepStrictEqual(h.processed, [1, 2]);
        equal(h.pendingTimers(), 1);

        h.runNextTimer();
        deepStrictEqual(h.processed, [1, 2, 3]);
        equal(h.pendingTimers(), 0, 'no continuation without more data');
    });

    it('coalesces socket messages while a continuation is pending', () => {
        const h = makeLoopHarness();
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true });

        h.rfb._handleMessage();
        equal(h.pendingTimers(), 1);

        // A burst of socket messages arrives before the timer runs. Each
        // must leave the queued bytes alone instead of starting a turn.
        for (let i = 0; i < 10; i += 1) h.rfb._handleMessage();
        deepStrictEqual(h.processed, [1]);
        equal(h.pendingTimers(), 1, 'never more than one continuation');

        h.runNextTimer();
        deepStrictEqual(h.processed, [1, 2]);
    });

    it('bounds a turn by time even when updates do not ask to yield', () => {
        const h = makeLoopHarness({ budget: { updates: 10, ms: 12 } });
        h.script.push({ id: 1, cost: 7 },
                      { id: 2, cost: 7 },
                      { id: 3, cost: 7 });

        h.rfb._handleMessage();
        deepStrictEqual(h.processed, [1, 2]);
        equal(h.pendingTimers(), 1);

        h.runNextTimer();
        deepStrictEqual(h.processed, [1, 2, 3]);
    });

    it('handles the first update immediately', () => {
        const h = makeLoopHarness();
        h.script.push({ id: 1, cost: 5, yield: true });

        h.rfb._handleMessage();
        deepStrictEqual(h.processed, [1]);
        equal(h.pendingTimers(), 0, 'nothing to resume');
    });

    it('drains everything when no budget applies', () => {
        const h = makeLoopHarness({ budget: null });
        h.script.push({ id: 1, cost: 5 },
                      { id: 2, cost: 5 },
                      { id: 3, cost: 5 });

        h.rfb._handleMessage();
        deepStrictEqual(h.processed, [1, 2, 3]);
        equal(h.pendingTimers(), 0);
    });

    it('teardown cancels the continuation', () => {
        const h = makeLoopHarness();
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true });

        h.rfb._handleMessage();
        equal(h.pendingTimers(), 1);

        h.rfb._cancelMessageResume();
        equal(h.pendingTimers(), 0);
        deepStrictEqual(h.processed, [1]);
    });

    it('a continuation that runs after disconnect does nothing', () => {
        const h = makeLoopHarness();
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true });

        h.rfb._handleMessage();
        const late = h.takeNextTimer();
        h.rfb._rfbConnectionState = 'disconnected';
        late();

        deepStrictEqual(h.processed, [1]);
        equal(h.pendingTimers(), 0);
    });
});

// ---------------------------------------------------------------------------
// Hidden/occluded page: the continuation is a message task, not a timer

describe('hidden page timer starvation', () => {
    it('uses a message task instead of a timer when available', () => {
        const h = makeLoopHarness({ channel: true });
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true });

        h.rfb._handleMessage();
        deepStrictEqual(h.processed, [1]);
        equal(h.pendingTimers(), 0, 'no timer is queued');
        equal(h.pendingChannelTasks(), 1, 'one message task is queued');

        h.runNextChannelTask();
        deepStrictEqual(h.processed, [1, 2]);
    });

    it('moves an already queued timer continuation when the page hides', () => {
        const h = makeLoopHarness();   // no MessageChannel yet: timer path
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true });

        h.rfb._handleMessage();
        equal(h.pendingTimers(), 1);

        h.setChannel(true);
        h.setHidden(true);
        equal(h.pendingTimers(), 0, 'the clamped timer is cancelled');
        equal(h.pendingChannelTasks(), 1, 'the continuation is a message task');

        // A hidden page throttles timers but still runs message tasks.
        h.runNextChannelTask();
        deepStrictEqual(h.processed, [1, 2]);
    });

    it('runs a starved continuation promptly on return to the foreground', () => {
        const h = makeLoopHarness();
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true });

        h.rfb._handleMessage();
        h.setHidden(true);
        equal(h.runNextTimer(), false, 'the timer is throttled while hidden');

        h.setChannel(true);
        h.setHidden(false);
        equal(h.pendingTimers(), 0, 'the throttled timer is replaced');
        equal(h.pendingChannelTasks(), 1);

        h.runNextChannelTask();
        deepStrictEqual(h.processed, [1, 2]);
    });

    it('keeps order and processes each update once across hide and return', () => {
        const h = makeLoopHarness({ channel: true });
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true },
                      { id: 3, cost: 5, yield: true });

        h.rfb._handleMessage();
        h.setHidden(true);
        h.runNextChannelTask();
        h.setHidden(false);
        h.runNextChannelTask();

        deepStrictEqual(h.processed, [1, 2, 3]);
    });

    it('teardown cancels a queued message task', () => {
        const h = makeLoopHarness({ channel: true });
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true });

        h.rfb._handleMessage();
        equal(h.pendingChannelTasks(), 1);

        h.rfb._cancelMessageResume();
        h.runNextChannelTask();   // the already posted task is a no-op
        deepStrictEqual(h.processed, [1]);
    });

    it('a message task that runs after disconnect does nothing', () => {
        const h = makeLoopHarness({ channel: true });
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true });

        h.rfb._handleMessage();
        h.rfb._rfbConnectionState = 'disconnected';
        h.runNextChannelTask();

        deepStrictEqual(h.processed, [1]);
    });

    it('wires visibility for the connection lifetime and cancels on teardown', () => {
        const connect = extractMethod(RFB_SRC, '_connect');
        const disconnect = extractMethod(RFB_SRC, '_disconnect');
        ok(/addEventListener\(\s*'visibilitychange'/.test(connect));
        ok(/removeEventListener\(\s*'visibilitychange'/.test(disconnect));
        ok(/_cancelMessageResume\(\)/.test(disconnect));
    });

    it('never runs two continuations at once', () => {
        const h = makeLoopHarness({ channel: true });
        h.script.push({ id: 1, cost: 5, yield: true },
                      { id: 2, cost: 5, yield: true });

        h.rfb._handleMessage();
        for (let i = 0; i < 5; i += 1) {
            h.rfb._handleMessage();
            h.setHidden(i % 2 === 0);
        }
        // Stale posted messages may remain, but only one run is pending and
        // each update is processed exactly once.
        strictEqual(h.rfb._messageResumePending, true);
        while (h.pendingChannelTasks() > 0) {
            h.runNextChannelTask();
        }
        deepStrictEqual(h.processed, [1, 2]);
    });
});

// ---------------------------------------------------------------------------
// Framebuffer update: the time budget stops at a rect boundary

function makeFbuHarness({ rects = 3, rectCost = 10,
                          budget = { updates: 1, ms: 12 },
                          incompleteFirst = false,
                          pendingFlush = false } = {}) {
    const clock = { now: 0 };
    let flips = 0;
    let decodedRects = 0;
    let incomplete = incompleteFirst;
    let resumes = 0;
    let directResumes = 0;
    let resolveFlush = null;

    const bytes = [0, (rects >> 8) & 0xFF, rects & 0xFF];
    for (let i = 0; i < rects; i += 1) {
        for (let j = 0; j < 12; j += 1) bytes.push(0);
    }

    const sock = {
        _bytes: Uint8Array.from(bytes),
        _at: 0,
        rQwait(label, n) { return this._bytes.length - this._at < n; },
        rQskipBytes(n) { this._at += n; },
        rQshift16() {
            const value = (this._bytes[this._at] << 8) |
                this._bytes[this._at + 1];
            this._at += 2;
            return value;
        },
        rQshift32() {
            const value = ((this._bytes[this._at] << 24) |
                (this._bytes[this._at + 1] << 16) |
                (this._bytes[this._at + 2] << 8) |
                this._bytes[this._at + 3]) >>> 0;
            this._at += 4;
            return value;
        },
    };

    const rfb = {
        _sock: sock,
        _FBU: { rects: 0, x: 0, y: 0, width: 0, height: 0, encoding: null },
        _display: {
            pending: () => pendingFlush,
            flip: () => { flips += 1; },
            flush: () => new Promise((resolve) => { resolveFlush = resolve; }),
        },
        _handleRect() {
            if (incomplete) {
                incomplete = false;
                return false;
            }
            decodedRects += 1;
            clock.now += rectCost;
            return true;
        },
        _messageWorkBudget() { return budget; },
        _scheduleMessageResume() { resumes += 1; },
        _handleMessage() { directResumes += 1; },
        _messagePacingActive: true,
        _messageTurnBudget: budget,
        _messageTurnStart: 0,
        _messageTurnUpdates: 0,
        _messageYieldRequested: false,
    };

    const context = {
        RFB: { prototype: rfb },
        Log: { Warn() {}, Error() {}, Debug() {} },
        Date: { now: () => clock.now },
    };
    vm.createContext(context);
    installMethod(context, '_framebufferUpdate');

    return {
        rfb,
        clock,
        flips: () => flips,
        decodedRects: () => decodedRects,
        resumes: () => resumes,
        directResumes: () => directResumes,
        resolveFlush() { resolveFlush(); },
        beginTurn() {
            this.rfb._messageTurnStart = this.clock.now;
            this.rfb._messageTurnUpdates = 0;
            this.rfb._messageYieldRequested = false;
        },
    };
}

describe('framebuffer update pacing', () => {
    it('stops at a rect boundary and resumes without decoding a rect twice', () => {
        const h = makeFbuHarness({ rects: 3, rectCost: 10,
                                   budget: { updates: 1, ms: 12 } });

        const first = h.rfb._framebufferUpdate();
        strictEqual(first, false);
        strictEqual(h.rfb._FBU.rects, 1, 'one rect left');
        strictEqual(h.rfb._messageYieldRequested, true);
        equal(h.decodedRects(), 2);
        equal(h.flips(), 0, 'no flip for a partial update');

        h.beginTurn();
        const second = h.rfb._framebufferUpdate();
        strictEqual(second, true);
        equal(h.decodedRects(), 3, 'each rect decoded exactly once');
        equal(h.flips(), 1);
        strictEqual(h.rfb._messageYieldRequested, true,
                    'one update per turn is requested');
    });

    it('does not yield when the update fits the budget', () => {
        const h = makeFbuHarness({ rects: 1, rectCost: 5,
                                   budget: { updates: 2, ms: 12 } });

        strictEqual(h.rfb._framebufferUpdate(), true);
        equal(h.decodedRects(), 1);
        equal(h.flips(), 1);
        strictEqual(h.rfb._messageYieldRequested, false);
        strictEqual(h.rfb._messageTurnUpdates, 1);
    });

    it('flips a finished update when the budget expires on its last rect', () => {
        const h = makeFbuHarness({ rects: 2, rectCost: 13,
                                   budget: { updates: 1, ms: 12 } });

        strictEqual(h.rfb._framebufferUpdate(), false);
        strictEqual(h.rfb._FBU.rects, 1);
        equal(h.flips(), 0);

        h.beginTurn();
        strictEqual(h.rfb._framebufferUpdate(), true,
                    'the last rect completes the update');
        equal(h.decodedRects(), 2);
        equal(h.flips(), 1, 'the finished update is rendered');
        strictEqual(h.rfb._messageYieldRequested, true,
                    'one update per turn is requested');
    });

    it('resumes an incomplete rect in place instead of skipping it', () => {
        const h = makeFbuHarness({ rects: 1, incompleteFirst: true });

        strictEqual(h.rfb._framebufferUpdate(), false);
        equal(h.decodedRects(), 0);
        strictEqual(h.rfb._FBU.rects, 1, 'the rect is still owed');
        ok(h.rfb._FBU.encoding !== null, 'the rect header is kept');

        h.beginTurn();
        strictEqual(h.rfb._framebufferUpdate(), true);
        equal(h.decodedRects(), 1, 'the rect is decoded exactly once');
        equal(h.flips(), 1);
    });

    it('resumes in a later task after a pending render flush', async () => {
        const h = makeFbuHarness({ rects: 1, pendingFlush: true });

        strictEqual(h.rfb._framebufferUpdate(), false);
        strictEqual(h.rfb._flushing, true, 'the flush holds the message loop');

        h.resolveFlush();
        await Promise.resolve();
        await Promise.resolve();

        strictEqual(h.rfb._flushing, false);
        equal(h.resumes(), 1, 'paced resume is scheduled, not run as a microtask');
        equal(h.directResumes(), 0);
    });
});

// ---------------------------------------------------------------------------
// Gate: identity, not the current mode

describe('pacing gate', () => {
    const embeddedStandard = {
        appleARD: true,
        embedded: true,
        highPerformance: false,
    };

    it('applies to the embedded Standard ARD viewer', () => {
        strictEqual(standardEmbeddedUpdatePacing(embeddedStandard), true);
    });

    it('does not apply outside that path', () => {
        strictEqual(standardEmbeddedUpdatePacing(
            { ...embeddedStandard, appleARD: false }), false);
        strictEqual(standardEmbeddedUpdatePacing(
            { ...embeddedStandard, embedded: false }), false);
        strictEqual(standardEmbeddedUpdatePacing(
            { ...embeddedStandard, embedded: undefined }), false,
            'standalone viewers have no latched identity');
        strictEqual(standardEmbeddedUpdatePacing(
            { ...embeddedStandard, highPerformance: true }), false);
    });

    it('ard-patch returns the bounded budget only on that path', () => {
        const context = {
            RFB: { prototype: {} },
            standardEmbeddedUpdatePacing,
            UPDATE_TURN_MAX_MS,
            UPDATE_TURN_MAX_UPDATES,
        };
        vm.createContext(context);
        vm.runInContext(extractAssignment(
            PATCH_SRC, 'RFB.prototype._messageWorkBudget = function'), context);

        const make = (overrides) => Object.assign(
            Object.create(context.RFB.prototype), {
                _rfbAppleARD: true,
                _ardEmbeddedViewer: true,
                _ardHp: null,
            }, overrides);

        const budget = make()._messageWorkBudget();
        equal(budget.updates, UPDATE_TURN_MAX_UPDATES);
        equal(budget.ms, UPDATE_TURN_MAX_MS);
        strictEqual(make({ _ardHp: {} })._messageWorkBudget(), null);
        strictEqual(make({ _ardEmbeddedViewer: false })._messageWorkBudget(),
                    null);
        strictEqual(make({ _rfbAppleARD: false })._messageWorkBudget(), null);
    });

    it('leaves continuous-update semantics and requests alone', () => {
        for (const name of ['_handleMessage', '_framebufferUpdate']) {
            const method = extractMethod(RFB_SRC, name);
            strictEqual(/_enabledContinuousUpdates\s*=/.test(method), false,
                        `${name} does not change continuous-update state`);
            strictEqual(/disableContinuousUpdates/.test(method), false,
                        `${name} does not turn continuous updates off`);
            strictEqual(/fbUpdateRequest/.test(method), false,
                        `${name} does not request an extra update`);
        }
    });

    it('uses a small, non-zero turn budget', () => {
        ok(UPDATE_TURN_MAX_MS > 0 && UPDATE_TURN_MAX_MS <= 16);
        equal(UPDATE_TURN_MAX_UPDATES, 1);
    });
});

// ---------------------------------------------------------------------------
// Real mode transitions through ard-patch's setters

function makeBudgetHarness() {
    const order = [];
    const RFB = {
        prototype: {},
        messages: {
            ardSetMode(sock, mode) { order.push(['SetMode', mode]); },
        },
    };
    const context = {
        RFB,
        Log: { Warn() {}, Info() {}, Debug() {}, Error() {} },
        ardUpdateInfoPanel() {},
        standardEmbeddedUpdatePacing,
        UPDATE_TURN_MAX_MS,
        UPDATE_TURN_MAX_UPDATES,
        _sock: { flush() { order.push(['flush']); } },
    };
    vm.createContext(context);
    vm.runInContext(extractAssignment(
        PATCH_SRC, 'RFB.prototype._messageWorkBudget = function'), context);
    vm.runInContext(extractProperty(
        PATCH_SRC, "Object.defineProperty(RFB.prototype, 'ardControlMode'"),
        context);

    const rfb = Object.create(RFB.prototype);
    Object.assign(rfb, {
        _rfbAppleARD: true,
        _rfbConnectionState: 'connected',
        _ardControlMode: 0,
        _viewOnly: true,
        _ardHp: null,
        _ardDisplaySwitch: null,
        _ardEmbeddedViewer: true,
        _sock: context._sock,
    });
    Object.defineProperty(rfb, 'viewOnly', {
        get() { return this._viewOnly; },
        set(value) { this._viewOnly = value; },
    });
    return { rfb, order };
}

describe('pacing through control-mode transitions', () => {
    it('keeps pacing in Observe, Control, exclusive and after release', () => {
        const { rfb } = makeBudgetHarness();

        ok(rfb._messageWorkBudget(), 'embedded Standard starts paced');

        rfb.ardControlMode = 1;   // Control remote
        strictEqual(rfb._viewOnly, false);
        ok(rfb._messageWorkBudget(), 'active Control is still paced');

        rfb.ardControlMode = 2;   // exclusive control
        ok(rfb._messageWorkBudget(), 'exclusive Control is still paced');

        rfb.ardControlMode = 0;   // Release control
        strictEqual(rfb._viewOnly, true);
        ok(rfb._messageWorkBudget(), 'release is still paced');
    });

    it('keeps pacing when viewOnly changes independently of the mode', () => {
        const { rfb } = makeBudgetHarness();
        rfb.ardControlMode = 1;

        rfb.viewOnly = true;      // a background click / the page setting
        ok(rfb._messageWorkBudget(), 'viewOnly alone cannot stop pacing');

        rfb.viewOnly = false;
        ok(rfb._messageWorkBudget());
    });

    it('keeps pacing through a display switch that forces Observe', () => {
        const { rfb } = makeBudgetHarness();
        rfb.ardControlMode = 1;

        // _ardBeginDisplaySwitch forces Observe directly, then arms the guard.
        rfb._ardControlMode = 0;
        rfb.viewOnly = true;
        rfb._ardDisplaySwitch = { timedOut: false };
        ok(rfb._messageWorkBudget(), 'the switch is still paced');

        // The public setter refuses to leave Observe while the switch is armed.
        rfb.ardControlMode = 2;
        strictEqual(rfb._ardControlMode, 0);
        ok(rfb._messageWorkBudget(), 'a refused mode change cannot stop pacing');

        // _ardFinishDisplaySwitch leaves the session in Observe.
        rfb._ardDisplaySwitch = null;
        ok(rfb._messageWorkBudget(), 'after confirmation is still paced');
    });
});

// ---------------------------------------------------------------------------
// ard.html wiring: the identity is latched once, before setup

function makeConnectHarness() {
    const applied = [];
    const rfb = {
        _ardControlMode: 1,
        _viewOnly: false,
        addEventListener() {},
    };
    const UI = {
        rfb: null,
        connected: true,
        reconnectPassword: null,
        forceSetting() {},
        showStatus() {},
    };
    const context = {
        UI,
        Event,
        _origUIConnect() { UI.rfb = rfb; },
        ardClearDisplaySwitch() {},
        ardApplySessionChoice() { applied.push(UI.rfb._ardEmbeddedViewer); },
        ardOnSessionQuestion() {},
        ardHandleUserInfo() {},
        ardUpdateCurtainButton() {},
        ardUpdateDisplayMenu() {},
        ardOnHpState() {},
        _ardToggle() { return false; },
        ardConnectedBefore: false,
        ardAskOnThisConnect: false,
        ardForcedChoice: false,
        ardHpDisabled: false,
        ardHpAttempt: null,
        ardInhibitReconnect: true,
        ardEmbeddedMode: true,
        ardReconnectAttempt: 0,
        ardReconnectCredentials: null,
        ardInitialControlMode: 0,
        ardAutoSelectDisplay: true,
        showArdDisplaySelect: true,
    };
    vm.createContext(context);
    vm.runInContext(extractConnectWrapper(ARD_HTML), context);
    return { UI, context, rfb, applied };
}

describe('embedded identity wiring', () => {
    it('latches the launch identity before setup on every connection', () => {
        const h = makeConnectHarness();

        h.UI.connect(new Event('connect'));
        strictEqual(h.rfb._ardEmbeddedViewer, true);
        deepStrictEqual(h.applied, [true],
                        'the session choice already sees the latch');

        // Later mode and viewOnly changes do not touch the latch.
        h.rfb._ardControlMode = 1;
        h.rfb._viewOnly = false;
        strictEqual(h.rfb._ardEmbeddedViewer, true);

        // A reconnect builds a fresh RFB and latches it again.
        h.UI.rfb = null;
        h.context.ardEmbeddedMode = false;
        h.UI.connect(new Event('connect'));
        strictEqual(h.rfb._ardEmbeddedViewer, false);
        deepStrictEqual(h.applied, [true, false]);
    });
});
