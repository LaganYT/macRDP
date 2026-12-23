#!/usr/bin/env node
// Offline safeguards for the embedded viewer's fixed-size Standard virtual
// display request.
//
// The real methods are lifted out of Vendor/noVNC-ARD/ard/ard-patch.js and run
// in a VM against stubs. The real message builder produces the 0x1d bytes.
// No browser, socket, timer, build, app launch, network or system change.

import { describe, it } from 'node:test';
import { deepStrictEqual, equal, ok, strictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { buildVirtualDisplayMessage, virtualDisplayFor } from
    '../Vendor/noVNC-ARD/ard/hp/virtual-display.js';
import { sessionSelectAction } from '../Vendor/noVNC-ARD/ard/session-select.js';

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
    'RFB.prototype._ardHpWanted = function',
    'RFB.prototype._ardHpRequestVirtualDisplay = function',
    'RFB.prototype._ardFixedVirtualRequestGate = function',
    'RFB.prototype._ardSendSessionSetup = function',
    'RFB.prototype._ardNormalInit = function',
    'RFB.prototype._ardPostSessionInit = function',
];

// ard-constants.js values used by the extracted code.
const CONNECT_TO_CONSOLE = 1;
const CONNECT_TO_VIRTUAL = 2;
const NO_VIRTUAL_DISPLAY = 0x08;

function makeHarness() {
    const order = [];
    const failures = [];
    const sock = { sQpushBytes() {}, flush() {} };

    const messages = {
        ardViewerInfo() { order.push(['viewerInfo']); },
        ardSetMode(_sock, mode) { order.push(['setMode', mode]); },
        ardSetDisplay(_sock, displayId) { order.push(['setDisplay', displayId]); },
        ardAutoPasteboard(_sock, value) { order.push(['autoPasteboard', value]); },
        pixelFormat(_sock, depth, native) { order.push(['pixelFormat', depth, native]); },
        ardSetEncryption(_sock, cmd) { order.push(['setEncryption', cmd]); },
        fbUpdateRequest(_sock, incremental, x, y, w, h) {
            order.push(['fbUpdate', incremental, x, y, w, h]);
        },
        ardAutoFBUpdate(_sock, enabled, x, y, w, h) {
            order.push(['autoFB', enabled, x, y, w, h]);
        },
        ardVirtualDisplay(_sock, bytes) { order.push(['virtualDisplay', bytes]); },
        ardSessionCommand(_sock, command, user) {
            order.push(['sessionCommand', command, user]);
        },
    };

    const context = {
        RFB: { prototype: {}, messages },
        Log: { Info() {}, Debug() {}, Warn() {}, Error() {} },
        sessionCmdConnectToConsole: CONNECT_TO_CONSOLE,
        sessionCmdConnectToVirtualDisplay: CONNECT_TO_VIRTUAL,
        sessionCmdRequestConsole: 0,
        serverFlagNoVirtualDisplay: NO_VIRTUAL_DISPLAY,
        sessionStatusGranted: 0,
        sessionStatusPending: 2,
        sessionStatusPendingAlt: 3,
        sessionStatusGrantedAfterPending: 4,
        sessionSelectAction,
        virtualDisplayFor,
        buildVirtualDisplayMessage,
        ardUpdateInfoPanel() {},
        setTimeout() { return 1; },
        clearTimeout() {},
    };

    vm.createContext(context);
    for (const marker of METHODS) vm.runInContext(extract(marker), context);
    return { context, RFB: context.RFB, order, messages, sock, failures };
}

// A connection in the state the embedded viewer reaches after sign-in and a
// granted virtual session, unless an override says otherwise.
function makeRfb(h, overrides = {}) {
    const rfb = Object.create(h.RFB.prototype);
    Object.assign(rfb, {
        _sock: h.sock,
        _viewOnly: true,
        _ardControlMode: 0,
        _ardQualityPreset: 'adaptive',
        _ardHpAllowed: false,
        _ardHpMediaUrl: null,
        _ardHpFailed: false,
        _ardHpVirtualDisplay: true,
        _ardHpDisplay: { width: 1280, height: 720, scale: 1 },
        _ardSessionType: CONNECT_TO_VIRTUAL,
        _ardSessionGranted: true,
        _ardSessionGrantedCommand: CONNECT_TO_VIRTUAL,
        _ardSessionAllowedCmds: 0b111,
        _ardServerFlags: 0,
        _ardSessionSelectConsoleUser: 'someone-else',
        _rfbCredentials: { username: 'rmacdp-user' },
        _ardVirtualDisplayAsked: false,
        _ardSelectedDisplay: null,
        _ardAuthKey: null,
        _ardEncryptionMode: 0,
        _ardDeferredFBURequest: false,
        _fbWidth: 0,
        _fbHeight: 0,
        _FBU: { rects: 0 },
        _sendEncodings() { h.order.push(['encodings']); },
        _ardRequestFullUpdate(w, hgt) { h.order.push(['requestFullUpdate', w, hgt]); },
        _updateConnectionState(state) { h.order.push(['connectionState', state]); },
        _ardPauseForSessionChoice() { return false; },
        _ardHpOffered() { return false; },
        _fail(reason) { h.failures.push(reason); return false; },
        ...overrides,
    });
    return rfb;
}

const kinds = h => h.order.map(entry => entry[0]);
const has = (h, kind) => kinds(h).includes(kind);

function sentDisplays(h) {
    const sent = h.order.filter(entry => entry[0] === 'virtualDisplay');
    equal(sent.length, 1, 'exactly one VirtualDisplay message');
    return sent[0][1];
}

function displayCount(h) {
    const bytes = sentDisplays(h);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(6);
}

// ---------------------------------------------------------------------------
// The gate itself, through the real request method
// ---------------------------------------------------------------------------

describe('fixed Standard virtual request: gate passes', () => {
    it('sends 0x1d for a granted virtual session with a known, different console user', () => {
        const h = makeHarness();
        const rfb = makeRfb(h);
        strictEqual(rfb._ardHpRequestVirtualDisplay(), true);
        equal(has(h, 'virtualDisplay'), true);
        strictEqual(rfb._ardVirtualDisplayAsked, true);
        deepStrictEqual(h.failures, []);
        equal(displayCount(h), 1);
    });

    it('allows an empty console user (nobody is using the display)', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, { _ardSessionSelectConsoleUser: '' });
        strictEqual(rfb._ardHpRequestVirtualDisplay(), true);
        equal(has(h, 'virtualDisplay'), true);
        deepStrictEqual(h.failures, []);
    });

    it('treats an absent ServerInit flag word as no explicit no-virtual flag', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, { _ardServerFlags: undefined });
        strictEqual(rfb._ardHpRequestVirtualDisplay(), true);
        equal(has(h, 'virtualDisplay'), true);
        deepStrictEqual(h.failures, []);
    });
});

describe('fixed Standard virtual request: gate refuses', () => {
    function refused(overrides) {
        const h = makeHarness();
        const rfb = makeRfb(h, overrides);
        strictEqual(rfb._ardHpRequestVirtualDisplay(), false, 'request refused');
        equal(has(h, 'virtualDisplay'), false, 'no 0x1d was sent');
        strictEqual(rfb._ardVirtualDisplayAsked, false);
        equal(h.failures.length, 1, 'one visible failure');
        ok(h.failures[0].length > 0, 'failure has a reason');
        return h.failures[0];
    }

    it('without a granted session', () => {
        refused({ _ardSessionGranted: false });
    });

    it('when the grant was for the console, not the virtual display', () => {
        refused({ _ardSessionGrantedCommand: CONNECT_TO_CONSOLE });
    });

    it('when ServerInit explicitly sets serverFlagNoVirtualDisplay', () => {
        const reason = refused({ _ardServerFlags: NO_VIRTUAL_DISPLAY });
        ok(/no virtual display/.test(reason), reason);
    });

    it('when the allowed-command bitmap does not permit the virtual command', () => {
        refused({ _ardSessionAllowedCmds: 0b011 }); // console + request only
        refused({ _ardSessionAllowedCmds: 0 });
        refused({ _ardSessionAllowedCmds: undefined });
    });

    it('when the console user is the account that was authenticated', () => {
        const reason = refused({ _ardSessionSelectConsoleUser: 'rmacdp-user' });
        ok(/console user/.test(reason), reason);
    });

    it('compares the console user and the submitted RFB username case-insensitively', () => {
        refused({ _ardSessionSelectConsoleUser: 'RmacDP-User' });
    });

    it('when the submitted RFB username is missing', () => {
        refused({ _rfbCredentials: {} });
        refused({ _rfbCredentials: { username: '' } });
        refused({ _rfbCredentials: undefined });
    });

    it('does not read the console user from a nonzero ServerInit size', () => {
        // A known successful off-console session began at 3360x2100, so the
        // size proves nothing. The same size must not change either answer.
        for (const size of [{}, { _fbWidth: 3360, _fbHeight: 2100 }]) {
            const allowed = makeHarness();
            const okRfb = makeRfb(allowed, size);
            strictEqual(okRfb._ardHpRequestVirtualDisplay(), true);
            equal(has(allowed, 'virtualDisplay'), true);

            const h = makeHarness();
            const rfb = makeRfb(h, {
                ...size,
                _ardSessionSelectConsoleUser: 'rmacdp-user',
            });
            strictEqual(rfb._ardHpRequestVirtualDisplay(), false);
            equal(has(h, 'virtualDisplay'), false);
        }
    });
});

// ---------------------------------------------------------------------------
// A refusal is visible and never becomes a shared session
// ---------------------------------------------------------------------------

describe('fixed Standard virtual request: no fallback sharing', () => {
    const rejecting = {
        _ardSessionSelectConsoleUser: 'rmacdp-user',
    };

    it('session setup stops after the refusal', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, rejecting);
        strictEqual(rfb._ardSendSessionSetup(), false);
        deepStrictEqual(kinds(h), ['viewerInfo', 'setMode']);
        equal(has(h, 'setDisplay'), false);
        equal(has(h, 'encodings'), false);
        equal(has(h, 'pixelFormat'), false);
        equal(h.failures.length, 1);
    });

    it('post-session init never reports the connection as connected', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, rejecting);
        rfb._ardPostSessionInit();
        equal(has(h, 'connectionState'), false);
        strictEqual(rfb._ardDeferredFBURequest, false);
        equal(h.failures.length, 1);
    });

    it('normal init returns false and never requests a frame', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, rejecting);
        strictEqual(rfb._ardNormalInit(1280, 720), false);
        equal(has(h, 'requestFullUpdate'), false);
        equal(has(h, 'connectionState'), false);
        equal(h.failures.length, 1);
    });
});

// ---------------------------------------------------------------------------
// Other paths keep their old behaviour
// ---------------------------------------------------------------------------

describe('fixed Standard virtual request: other paths preserved', () => {
    // State that would refuse the embedded fixed request if the gate applied.
    const refusingState = {
        _ardSessionGranted: false,
        _ardSessionGrantedCommand: null,
        _ardSessionAllowedCmds: 0,
        _ardServerFlags: NO_VIRTUAL_DISPLAY,
        _ardSessionSelectConsoleUser: 'rmacdp-user',
        _rfbCredentials: {},
    };

    it('Automatic sizing sends no 0x1d and does not fail', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, { ...refusingState, _ardHpDisplay: null });
        rfb._ardHpRequestVirtualDisplay();
        equal(has(h, 'virtualDisplay'), false);
        deepStrictEqual(h.failures, []);
    });

    it('a standalone viewer is not gated', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            ...refusingState,
            _viewOnly: false,
            _ardControlMode: 1,
        });
        strictEqual(rfb._ardHpRequestVirtualDisplay(), true);
        equal(has(h, 'virtualDisplay'), true);
        deepStrictEqual(h.failures, []);
    });

    it('High Performance is not gated', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            ...refusingState,
            _ardQualityPreset: 'highperf',
            _ardHpAllowed: true,
            _ardHpMediaUrl: 'media',
            _ardHpOffered() { return true; },
        });
        strictEqual(rfb._ardHpRequestVirtualDisplay(), true);
        equal(has(h, 'virtualDisplay'), true);
        deepStrictEqual(h.failures, []);
    });
});

// ---------------------------------------------------------------------------
// The grant the gate reads is the one the real SessionResult sets
// ---------------------------------------------------------------------------

class BufferSock {
    constructor() { this.buf = new Uint8Array(0); this.pos = 0; }
    feed(bytes) {
        const rest = this.buf.slice(this.pos);
        this.buf = Uint8Array.from([...rest, ...bytes]);
        this.pos = 0;
    }
    get available() { return this.buf.length - this.pos; }
    rQwait(_name, n) { return this.available < n; }
    rQpeekBytes(n) { return this.buf.slice(this.pos, this.pos + n); }
    rQskipBytes(n) { this.pos += n; }
    rQshift16() {
        const v = (this.buf[this.pos] << 8) | this.buf[this.pos + 1];
        this.pos += 2;
        return v;
    }
    rQshift32() {
        const b = this.buf;
        const p = this.pos;
        const v = ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
        this.pos += 4;
        return v;
    }
    rQshiftStr(n) {
        const out = String.fromCharCode(...this.buf.slice(this.pos, this.pos + n));
        this.pos += n;
        return out;
    }
}

// SessionResult: [u16be bodySize][u16be ver][u32be status][reserved...]
function sessionResult(status, reserved = 0) {
    const bodySize = 6 + reserved;
    const bytes = [
        (bodySize >> 8) & 0xff, bodySize & 0xff,
        0x01, 0x00,
        (status >>> 24) & 0xff, (status >>> 16) & 0xff,
        (status >>> 8) & 0xff, status & 0xff,
    ];
    for (let i = 0; i < reserved; i++) bytes.push(0);
    return bytes;
}

function makeSelectHarness() {
    const calls = [];
    const sock = new BufferSock();
    const context = {
        RFB: {
            prototype: {},
            messages: {
                ardSessionCommand(_sock, command, user) {
                    calls.push(['sessionCommand', command, user]);
                },
            },
        },
        Log: { Info() {}, Debug() {}, Warn() {}, Error() {} },
        sessionCmdConnectToConsole: CONNECT_TO_CONSOLE,
        sessionCmdConnectToVirtualDisplay: CONNECT_TO_VIRTUAL,
        sessionCmdRequestConsole: 0,
        sessionStatusGranted: 0,
        sessionStatusPending: 2,
        sessionStatusPendingAlt: 3,
        sessionStatusGrantedAfterPending: 4,
        sessionSelectAction,
    };
    vm.createContext(context);
    vm.runInContext(extract('RFB.prototype._ardSessionSelect = function'), context);
    return { context, RFB: context.RFB, sock, calls };
}

function makeSelectRfb(h, overrides = {}) {
    const rfb = Object.create(h.RFB.prototype);
    Object.assign(rfb, {
        _sock: h.sock,
        _ardSessionSelectStage: 'readResult',
        _ardSessionType: CONNECT_TO_VIRTUAL,
        _ardSessionGranted: false,
        _ardSessionGrantedCommand: null,
        _ardSessionSelectConsoleUser: 'someone-else',
        _ardSessionAllowedCmds: 0b111,
        _ardVirtualLogin: 1,
        _ardAskSessionChoice: false,
        _ardSessionChoiceMade: false,
        _ardPostSessionInit() { h.calls.push(['postInit']); },
        _fail(reason) { h.calls.push(['fail', reason]); return false; },
        ...overrides,
    });
    return rfb;
}

describe('SessionResult sets the grant the gate reads', () => {
    it('a granted virtual result records the granted virtual command', () => {
        const h = makeSelectHarness();
        const rfb = makeSelectRfb(h);
        h.sock.feed(sessionResult(0));
        strictEqual(rfb._ardSessionSelect(), true);
        strictEqual(rfb._ardSessionGranted, true);
        strictEqual(rfb._ardSessionGrantedCommand, CONNECT_TO_VIRTUAL);
        deepStrictEqual(h.calls, [['postInit']]);
    });

    it('granted-after-pending also counts', () => {
        const h = makeSelectHarness();
        const rfb = makeSelectRfb(h);
        h.sock.feed(sessionResult(4));
        strictEqual(rfb._ardSessionSelect(), true);
        strictEqual(rfb._ardSessionGranted, true);
    });

    it('a pending result records no grant', () => {
        const h = makeSelectHarness();
        const rfb = makeSelectRfb(h);
        h.sock.feed(sessionResult(2));
        strictEqual(rfb._ardSessionSelect(), true);
        strictEqual(rfb._ardSessionGranted, false);
        strictEqual(rfb._ardSessionGrantedCommand, null);
        deepStrictEqual(h.calls, []);
    });

    it('a console grant records the console command, which the gate rejects', () => {
        const h = makeSelectHarness();
        const rfb = makeSelectRfb(h, { _ardSessionType: CONNECT_TO_CONSOLE });
        h.sock.feed(sessionResult(0));
        strictEqual(rfb._ardSessionSelect(), true);
        strictEqual(rfb._ardSessionGrantedCommand, CONNECT_TO_CONSOLE);
        // The same state through the real gate refuses a virtual 0x1d.
        const gateHarness = makeHarness();
        const gateRfb = makeRfb(gateHarness, {
            _ardSessionGranted: true,
            _ardSessionGrantedCommand: rfb._ardSessionGrantedCommand,
        });
        strictEqual(gateRfb._ardHpRequestVirtualDisplay(), false);
        equal(has(gateHarness, 'virtualDisplay'), false);
    });

    it('a denied result fails visibly and records no grant', () => {
        const h = makeSelectHarness();
        const rfb = makeSelectRfb(h);
        h.sock.feed(sessionResult(1));
        strictEqual(rfb._ardSessionSelect(), false);
        strictEqual(rfb._ardSessionGranted, false);
        equal(h.calls.length, 1);
        strictEqual(h.calls[0][0], 'fail');
    });
});
