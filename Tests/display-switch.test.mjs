// Offline regression tests for the ARD display-switch guard in
// Vendor/noVNC-ARD/ard/ard-patch.js.
//
// No browser, DOM, socket, or real timer. The real function sources are
// lifted out of ard-patch.js and run in a VM against stubs, so the tests
// exercise the shipped code rather than a copy of it.

import { describe, it } from 'node:test';
import { deepStrictEqual, equal, ok, strictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { displayRole, reconcileSelection } from '../Vendor/noVNC-ARD/ard/display-info.js';

const SRC = readFileSync(
    new URL('../Vendor/noVNC-ARD/ard/ard-patch.js', import.meta.url), 'utf8');

// Slice a top-level `X = function (...) { ... };` assignment out of the file.
function extract(marker, end = '\n};') {
    const start = SRC.indexOf(marker);
    if (start < 0) throw new Error('missing in ard-patch.js: ' + marker);
    const endAt = SRC.indexOf(end, start);
    if (endAt < 0) throw new Error('unterminated: ' + marker);
    return SRC.slice(start, endAt + end.length);
}

const METHODS = [
    'RFB.prototype._ardDispatchWindowEvent = function',
    'RFB.prototype._ardRemotePixelCount = function',
    'RFB.prototype._ardWatchRemotePixels = function',
    'RFB.prototype._ardRestoreRemoteObserver = function',
    'RFB.prototype._ardReleaseHeldInput = function',
    'RFB.prototype._ardCancelDisplaySwitch = function',
    'RFB.prototype._ardBeginDisplaySwitch = function',
    'RFB.prototype._ardCheckDisplaySwitch = function',
    'RFB.prototype._ardOnRemotePixels = function',
    'RFB.prototype._ardFinishDisplaySwitch = function',
    'RFB.prototype._ardDisplaySwitchTimeout = function',
    'RFB.prototype._ardSetSelectedDisplay = function',
    'RFB.prototype._sendMouse = function',
    'RFB.prototype.sendKey = function',
    'RFB.prototype._handleWheel = function',
    'RFB.prototype._updateConnectionState = function',
    'RFB.prototype._ardUpdateRect = function',
    'RFB.prototype._ardRequestPicture = function',
    'RFB.prototype._ardApplyDisplayInfo2 = function',
    'RFB.prototype._ardHandleDisplayInfo = function',
];

const PROPERTIES = [
    ["Object.defineProperty(RFB.prototype, 'ardSelectedDisplay'", '\n});'],
    ["Object.defineProperty(RFB.prototype, 'ardControlMode'", '\n});'],
];

const DISPLAY_MAIN = { id: 3, main: true, x: 0, y: 0, fbX: 0, fbY: 0, w: 100, h: 100 };
const DISPLAY_LEFT = { id: 5, main: false, x: -100, y: 0, fbX: 100, fbY: 0, w: 80, h: 60 };

function makeHarness() {
    const order = [];
    const events = [];
    const timers = new Map();
    let nextTimer = 1;

    const sock = {
        sQpushBytes(bytes) { order.push(['bytes', Array.from(bytes)]); },
        flush() { order.push(['flush']); },
    };

    const RFB = {
        prototype: {},
        messages: {
            ardSetDisplay(sock, displayId) { order.push(['SetDisplay', displayId]); },
            ardSetMode(sock, mode) { order.push(['SetMode', mode]); },
            fbUpdateRequest(sock, incremental, x, y, w, h) {
                order.push(['fbUpdate', incremental, x, y, w, h]);
            },
            ardAutoFBUpdate(sock, enabled, x, y, w, h) {
                order.push(['autoFB', enabled, x, y, w, h]);
            },
        },
    };

    const window = {
        dispatchEvent(event) {
            events.push(event);
            order.push(['window', event.type]);
            return true;
        },
    };

    class CustomEvent {
        constructor(type, init) {
            this.type = type;
            this.detail = init && init.detail;
        }
    }

    const Log = { Info() {}, Debug() {}, Warn() {}, Error() {} };

    const context = {
        RFB, Log, window, CustomEvent,
        displayRole, reconcileSelection,
        ardDisplaySwitchTimeoutMs: 10000,
        ardUpdateKeyPanel() {},
        ardUpdateInfoPanel() {},
        ardKeysym: (keysym) => keysym,
        performance: { now: () => 0 },
        setTimeout(callback, delay) {
            const id = nextTimer++;
            timers.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
        _origSendMouse(x, y, mask) { order.push(['origMouse', x, y, mask]); },
        _origSendKey(keysym, code, down) { order.push(['origKey', keysym, code, down]); },
        _origHandleWheel() { order.push(['origWheel']); },
        _origUpdateConnectionState(state) { order.push(['connState', state]); },
    };

    vm.createContext(context);
    for (const marker of METHODS) vm.runInContext(extract(marker), context);
    for (const [marker, end] of PROPERTIES) {
        vm.runInContext(extract(marker, end), context);
    }

    return { context, RFB, order, events, timers, sock };
}

function makeRfb(h, overrides = {}) {
    const rfb = Object.create(h.RFB.prototype);
    Object.assign(rfb, {
        _rfbAppleARD: true,
        _rfbConnectionState: 'connected',
        _sock: h.sock,
        _ardDisplays: [DISPLAY_MAIN, DISPLAY_LEFT],
        _ardSelectedDisplay: null,
        _ardSelectedRole: null,
        _ardDisplayAutoSelected: false,
        _ardAutoSelectDisplay: false,
        _ardDisplayInfo2Seen: false,
        _ardDisplaySwitch: null,
        _ardDeferredFBURequest: false,
        _ardControlMode: 1,
        _viewOnly: false,
        _mouseButtonMask: 0,
        _mousePos: { x: 11, y: 22 },
        _mouseMoveTimer: null,
        _fbWidth: 200,
        _fbHeight: 100,
        _FBU: { rects: 0 },
        _display: { _remotePixelFrames: 0, onremoteupdate: null, absX: x => x, absY: y => y },
        _keyboard: {
            _allKeysUp() { h.order.push(['allKeysUp']); },
        },
        _resize(w, h2) {
            h.order.push(['resize', w, h2]);
            this._fbWidth = w;
            this._fbHeight = h2;
        },
        dispatchEvent(event) { h.order.push(['event', event.type]); },
        focus() {},
        ...overrides,
    });
    // The real RFB's viewOnly setter also updates the local gate flag.
    Object.defineProperty(rfb, 'viewOnly', {
        get() { return this._viewOnly; },
        set(value) { this._viewOnly = value; },
        configurable: true,
    });
    return rfb;
}

// A receive queue for the message handlers, with no socket behind it.
function makeReadSock(bytes) {
    const data = Uint8Array.from(bytes);
    let pos = 0;
    return {
        rQwait(name, n) { return data.length - pos < n; },
        rQpeekBytes(n) { return data.subarray(pos, pos + n); },
        rQskipBytes(n) { pos += n; },
        rQshift16() {
            const value = new DataView(data.buffer, data.byteOffset + pos, 2).getUint16(0);
            pos += 2;
            return value;
        },
        rQshift32() {
            const value = new DataView(data.buffer, data.byteOffset + pos, 4).getUint32(0);
            pos += 4;
            return value;
        },
    };
}

function displayInfoBytes(width, height, displays = []) {
    const bytes = new Uint8Array(8 + displays.length * 28);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, width);
    view.setUint16(2, height);
    view.setUint16(4, displays.length);
    view.setUint16(6, 0); // flags
    let at = 8;
    for (const display of displays) {
        view.setUint32(at, display.id);
        view.setUint16(at + 4, display.w);
        view.setUint16(at + 6, display.h);
        at += 28; // 4 magic + 16 pixel format stay zero
    }
    return bytes;
}

function displayInfo2(width, height, displays) {
    return { width, height, displays };
}

describe('display switch start', () => {
    it('releases held input, cancels the clicker, forces Observe, then sends SetDisplay', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, { _mouseButtonMask: 1 });

        rfb.ardSelectedDisplay = 5;

        deepStrictEqual(h.order, [
            ['allKeysUp'],
            ['origMouse', 11, 22, 0],
            ['window', 'rmacdp-display-switch'],
            ['SetMode', 0],
            ['SetDisplay', 5],
            ['flush'],
        ]);
        strictEqual(rfb._ardControlMode, 0);
        strictEqual(rfb._viewOnly, true);
        strictEqual(rfb._ardSelectedDisplay, 5);
        strictEqual(rfb._mouseButtonMask, 0);
        ok(rfb._ardDisplaySwitch);
        strictEqual(rfb._ardDisplaySwitch.displayId, 5);
        strictEqual(h.events[0].type, 'rmacdp-display-switch');
        strictEqual(h.events[0].detail.displayId, 5);
    });

    it('does not arm the guard for a reconciled selection at login', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, { _ardAutoSelectDisplay: true });

        rfb._ardApplyDisplayInfo2(
            displayInfo2(200, 100, [DISPLAY_MAIN, DISPLAY_LEFT]), 0, 0);

        strictEqual(rfb._ardDisplaySwitch, null);
        equal(h.events.some(event => event.type === 'rmacdp-display-switch'), false);
        strictEqual(rfb._ardSelectedDisplay, 3, 'the main display is chosen');
        ok(h.order.some(call => call[0] === 'SetDisplay' && call[1] === 3));
        // Ordinary input is not blocked by an initial selection.
        rfb._sendMouse(1, 2, 0);
        ok(h.order.some(call => call[0] === 'origMouse'));
    });
});

describe('input is blocked during a switch', () => {
    it('drops mouse, keyboard and wheel even when the local gate is bypassed', () => {
        const h = makeHarness();
        const rfb = makeRfb(h);
        rfb.ardSelectedDisplay = 5;
        const before = h.order.length;

        // The clicker clears _viewOnly for the duration of a tick.
        rfb._viewOnly = false;
        rfb._sendMouse(7, 8, 1);
        rfb.sendKey(65, 'KeyA', true);
        rfb._handleWheel({});

        strictEqual(h.order.length, before,
                      'nothing reached the original senders');
    });

    it('ignores control mode changes while the switch waits', () => {
        const h = makeHarness();
        const rfb = makeRfb(h);
        rfb.ardSelectedDisplay = 5;
        const before = h.order.length;

        rfb.ardControlMode = 1;

        strictEqual(rfb._ardControlMode, 0);
        strictEqual(h.order.length, before, 'no SetMode(1) was sent');
    });
});

describe('confirmation', () => {
    it('needs matching display info and a fresh pixel frame, even at the same size', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, { _fbWidth: 80, _fbHeight: 60 });
        rfb.ardSelectedDisplay = 5;

        // A frame drawn before the list arrived is not fresh.
        rfb._display._remotePixelFrames = 1;
        rfb._display.onremoteupdate(1);

        rfb._ardApplyDisplayInfo2(
            displayInfo2(80, 60, [DISPLAY_MAIN, DISPLAY_LEFT]), 0, 0);

        equal(h.order.some(call => call[0] === 'resize'), false,
              'a same-size switch must not depend on a resize');
        equal(h.events.some(event => event.type === 'rmacdp-display-ready'), false,
              'the display list alone is not proof of the new picture');

        // The frame count did not move past the baseline: still not fresh.
        rfb._display.onremoteupdate(1);
        equal(h.events.some(event => event.type === 'rmacdp-display-ready'), false);

        rfb._display._remotePixelFrames = 2;
        rfb._display.onremoteupdate(2);

        ok(h.events.some(event => event.type === 'rmacdp-display-ready'));
        strictEqual(rfb._ardDisplaySwitch, null);
        strictEqual(rfb._ardControlMode, 0, 'control is not regained silently');
        strictEqual(rfb._viewOnly, true);
    });

    it('finds the selected display again by role when its id changes', () => {
        const h = makeHarness();
        const rfb = makeRfb(h);
        rfb.ardSelectedDisplay = 5;

        const renamed = { ...DISPLAY_LEFT, id: 7 };
        rfb._ardApplyDisplayInfo2(
            displayInfo2(80, 60, [DISPLAY_MAIN, renamed]), 0, 0);

        strictEqual(rfb._ardSelectedDisplay, 7);
        strictEqual(rfb._ardDisplaySwitch.matched, true);
        strictEqual(rfb._ardDisplaySwitch.displayId, 7);

        rfb._display._remotePixelFrames = 1;
        rfb._display.onremoteupdate(1);
        ok(h.events.some(event => event.type === 'rmacdp-display-ready'));
    });

    it('keeps an explicit All Displays choice when the list grows', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardSelectedDisplay: 5,
            _ardSelectedRole: { main: false, rank: 0 },
            _ardAutoSelectDisplay: true,
        });

        rfb.ardSelectedDisplay = null; // the user asks for all displays
        rfb._ardApplyDisplayInfo2(
            displayInfo2(200, 100, [DISPLAY_MAIN, DISPLAY_LEFT]), 0, 0);

        strictEqual(rfb._ardSelectedDisplay, null,
                      'the start-up auto-selection must not override the user');
        strictEqual(rfb._ardDisplaySwitch.matched, true);
    });

    it('chains an existing pixel observer instead of replacing it', () => {
        const h = makeHarness();
        const seen = [];
        const existing = (count) => seen.push(count);
        const rfb = makeRfb(h);
        rfb._display.onremoteupdate = existing;

        rfb.ardSelectedDisplay = 5;
        const chained = rfb._display.onremoteupdate;
        ok(chained !== existing);

        chained(3);
        deepStrictEqual(seen, [3], 'the page observer still runs');

        rfb._ardCheckDisplaySwitch();
        rfb._display._remotePixelFrames = 4;
        chained(4);

        strictEqual(rfb._display.onremoteupdate, existing,
                    'the page observer is restored');
        deepStrictEqual(seen, [3, 4]);
    });

    it('does not clobber an observer the page installed during the switch', () => {
        const h = makeHarness();
        const rfb = makeRfb(h);
        rfb.ardSelectedDisplay = 5;
        const replacement = () => {};
        rfb._display.onremoteupdate = replacement;

        rfb._ardFinishDisplaySwitch();

        strictEqual(rfb._display.onremoteupdate, replacement);
    });
});

describe('timeout', () => {
    it('fails closed with an actionable message', () => {
        const h = makeHarness();
        const rfb = makeRfb(h);
        rfb.ardSelectedDisplay = 5;

        const [timer] = h.timers.values();
        equal(timer.delay, 10000);
        timer.callback();

        const timeout = h.events.find(event => event.type === 'rmacdp-display-timeout');
        ok(timeout, 'a timeout event is dispatched');
        ok(timeout.detail.message.includes('Reconnect'));
        equal(timeout.detail.message.includes('Choose a display again'), false,
              'a timed-out switch cannot be retried without reconnecting');

        strictEqual(rfb._viewOnly, true);
        strictEqual(rfb._ardControlMode, 0);
        ok(rfb._ardDisplaySwitch, 'the guard stays armed');

        const before = h.order.length;
        rfb._viewOnly = false; // a bypass must not get through either
        rfb._sendMouse(0, 0, 1);
        strictEqual(h.order.length, before);
    });

    it('is terminal until disconnect: no late ready and no reselect', () => {
        const h = makeHarness();
        const seen = [];
        const pageObserver = (count) => seen.push(count);
        const rfb = makeRfb(h);
        rfb._display.onremoteupdate = pageObserver;
        rfb.ardSelectedDisplay = 5;

        [...h.timers.values()][0].callback();

        // The page's own frame observer is handed back, not left wrapped.
        strictEqual(rfb._display.onremoteupdate, pageObserver);

        // A late DisplayInfo2 plus a fresh pixel frame must not finish it.
        rfb._ardApplyDisplayInfo2(
            displayInfo2(80, 60, [DISPLAY_MAIN, DISPLAY_LEFT]), 0, 0);
        rfb._display._remotePixelFrames = 1;
        pageObserver(1);
        equal(h.events.some(event => event.type === 'rmacdp-display-ready'), false,
              'a late confirmation is ignored');

        // Neither the same display nor another one starts a new attempt.
        const switches = h.events.filter(
            event => event.type === 'rmacdp-display-switch').length;
        rfb.ardSelectedDisplay = 5;
        rfb.ardSelectedDisplay = 3;
        strictEqual(rfb._ardSelectedDisplay, 5, 'the selection does not move');
        strictEqual(h.events.filter(
            event => event.type === 'rmacdp-display-switch').length, switches,
            'no new switch is armed');
        strictEqual(rfb._ardDisplaySwitch.timedOut, true);

        // A bypassed gate stays closed for mouse and keyboard too.
        const before = h.order.length;
        rfb._viewOnly = false;
        rfb._sendMouse(0, 0, 1);
        rfb.sendKey(65, 'KeyA', true);
        strictEqual(h.order.length, before);

        // Only the session ending clears the guard.
        rfb._updateConnectionState('disconnected');
        strictEqual(rfb._ardDisplaySwitch, null);
    });
});

describe('display info ordering and authority', () => {
    it('reconciles the selection before asking for the full update', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _fbWidth: 80,
            _fbHeight: 60,
            _ardSelectedDisplay: 5,
            _ardSelectedRole: { main: false, rank: 0 },
        });

        rfb._ardApplyDisplayInfo2(
            displayInfo2(80, 60, [DISPLAY_MAIN, { ...DISPLAY_LEFT, id: 7 }]), 0, 0);

        const setDisplayAt = h.order.findIndex(call => call[0] === 'SetDisplay');
        const fbUpdateAt = h.order.findIndex(call => call[0] === 'fbUpdate');
        ok(setDisplayAt >= 0, 'the reconciled display is sent');
        ok(fbUpdateAt >= 0, 'the picture is requested');
        ok(setDisplayAt < fbUpdateAt,
           'the update must be for the reconciled display, not the old one');
        strictEqual(rfb._ardSelectedDisplay, 7);
    });

    it('resizes from DisplayInfo until DisplayInfo2 becomes authoritative', () => {
        const before = makeHarness();
        const rfbBefore = makeRfb(before, {
            _sock: makeReadSock(displayInfoBytes(999, 777)),
        });
        rfbBefore._ardHandleDisplayInfo();
        deepStrictEqual(before.order.find(call => call[0] === 'resize'),
                        ['resize', 999, 777]);

        const after = makeHarness();
        const rfbAfter = makeRfb(after, {
            _sock: makeReadSock(displayInfoBytes(999, 777)),
            _ardDisplayInfo2Seen: true,
        });
        rfbAfter._ardHandleDisplayInfo();
        equal(after.order.some(call => call[0] === 'resize'), false,
              'a stale DisplayInfo must not resize after DisplayInfo2');
        strictEqual(rfbAfter._fbWidth, 200);
        strictEqual(rfbAfter._fbHeight, 100);
    });

    it('does not treat a legacy DisplayInfo as switch confirmation', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, { _fbWidth: 80, _fbHeight: 60 });
        rfb.ardSelectedDisplay = 5;

        rfb._sock = makeReadSock(
            displayInfoBytes(80, 60, [DISPLAY_MAIN, DISPLAY_LEFT]));
        rfb._ardHandleDisplayInfo();
        rfb._sock = h.sock;

        strictEqual(rfb._ardDisplaySwitch.matched, false,
                      'the older list format carries no authoritative match');
        equal(h.events.some(event => event.type === 'rmacdp-display-ready'), false);

        // Fresh pixels alone cannot complete an unmatched switch either.
        rfb._display._remotePixelFrames = 1;
        rfb._display.onremoteupdate(1);
        equal(h.events.some(event => event.type === 'rmacdp-display-ready'), false);

        // The authoritative DisplayInfo2 still confirms it afterwards.
        rfb._ardApplyDisplayInfo2(
            displayInfo2(80, 60, [DISPLAY_MAIN, DISPLAY_LEFT]), 0, 0);
        rfb._display._remotePixelFrames = 2;
        rfb._display.onremoteupdate(2);
        ok(h.events.some(event => event.type === 'rmacdp-display-ready'));
    });
});

describe('disconnect', () => {
    it('cancels a waiting switch and restores the observer', () => {
        const h = makeHarness();
        const closes = [];
        const rfb = makeRfb(h, { _ardHp: { close() { closes.push(true); } } });
        rfb.ardSelectedDisplay = 5;
        ok(rfb._display.onremoteupdate);

        rfb._updateConnectionState('disconnected');

        strictEqual(rfb._ardDisplaySwitch, null);
        strictEqual(rfb._display.onremoteupdate, null);
        strictEqual(h.timers.size, 0);
        deepStrictEqual(closes, [true]);
        ok(h.order.some(call => call[0] === 'connState' && call[1] === 'disconnected'));
    });
});
