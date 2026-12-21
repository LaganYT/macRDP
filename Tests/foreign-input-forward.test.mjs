// Offline regression tests for Experimental cross-user foreign input forwarding:
//   1. Swift ForeignInputTranslator (compiled from Sources/main.swift)
//   2. JS RFB.prototype.ardForwardForeignInput (lifted from ard-patch.js)
//   3. Source wiring across main.swift, DesktopViewer.swift, ard.html

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe, it } from 'node:test';
import vm from 'node:vm';

const mainSource = fs.readFileSync(new URL('../Sources/main.swift', import.meta.url), 'utf8');
const viewerSource = fs.readFileSync(new URL('../Sources/DesktopViewer.swift', import.meta.url), 'utf8');
const ardHtmlSource = fs.readFileSync(new URL('../Vendor/noVNC-ARD/ard.html', import.meta.url), 'utf8');
const ardPatchSource = fs.readFileSync(new URL('../Vendor/noVNC-ARD/ard/ard-patch.js', import.meta.url), 'utf8');

function markedBlock(text, name) {
    const begin = text.indexOf(`// BEGIN ${name}`);
    const end = text.indexOf(`// END ${name}`);
    assert.notEqual(begin, -1, `missing // BEGIN ${name}`);
    assert.notEqual(end, -1, `missing // END ${name}`);
    assert.ok(end > begin, `// END ${name} precedes // BEGIN ${name}`);
    return text.slice(begin, end);
}

function extractPatchFunction(marker, end = '\n};') {
    const start = ardPatchSource.indexOf(marker);
    assert.notEqual(start, -1, `missing in ard-patch.js: ${marker}`);
    const endAt = ardPatchSource.indexOf(end, start);
    assert.notEqual(endAt, -1, `unterminated in ard-patch.js: ${marker}`);
    return ardPatchSource.slice(start, endAt + end.length);
}

// ===================================================================
//  1. Swift ForeignInputTranslator tests
// ===================================================================

const translatorBlock = markedBlock(mainSource, 'foreign-input-translator');

const swiftHarness = `
import Foundation

${translatorBlock}

let args = Array(CommandLine.arguments.dropFirst())
guard let mode = args.first else { exit(64) }

switch mode {
case "shouldDrop":
    let pid = Int64(args[1])!
    let uid = Int64(args[2])!
    let current = uid_t(args[3])!
    print(ForeignInputTranslator.shouldDrop(sourcePID: pid, sourceUID: uid, currentUID: current) ? "drop" : "pass")

case "mouseSeq":
    var t = ForeignInputTranslator()
    let seq: [(uid_t, ForeignInputTranslator.MouseAction, Double, Double)] = [
        (504, .leftDown, 100.4, 200.6),
        (504, .leftDragged, 150.0, 210.0),
        (504, .rightDown, 150.0, 210.0),
        (505, .otherDown, 10.0, 20.0),
        (504, .leftUp, 150.0, 210.0),
        (504, .moved, 160.0, 220.0),
        (504, .rightUp, 160.0, 220.0),
    ]
    for (uid, action, x, y) in seq {
        let ev = t.translateMouse(uid: uid, action: action, x: x, y: y)
        print("\\(uid):\\(ev.jsonString() ?? "nil")")
    }
    t.reset(uid: 505)
    let afterReset = t.translateMouse(uid: 505, action: .moved, x: 11.0, y: 21.0)
    print("505-reset:\\(afterReset.jsonString() ?? "nil")")

case "key":
    var t = ForeignInputTranslator()
    let keyCode = Int64(args[1])!
    let down = args[2] == "1"
    let flags = UInt64(args[3])!
    if let ev = t.translateKey(uid: 504, keyCode: keyCode, down: down, flagsRaw: flags),
       let json = ev.jsonString() {
        print(json)
    } else {
        print("nil")
    }

case "shiftChord":
    var t = ForeignInputTranslator()
    // Press 'W' (0x0D) with Shift held, then release 'W' after Shift is released.
    let down = t.translateKey(uid: 504, keyCode: 0x0D, down: true, flagsRaw: ForeignInputTranslator.flagShift)!
    let up = t.translateKey(uid: 504, keyCode: 0x0D, down: false, flagsRaw: 0)!
    print(down.jsonString()!)
    print(up.jsonString()!)

case "flags":
    var t = ForeignInputTranslator()
    let keyCode = Int64(args[1])!
    let flags = UInt64(args[2])!
    let events = t.translateFlagsChanged(uid: 504, keyCode: keyCode, flagsRaw: flags)
    if events.isEmpty {
        print("nil")
    } else {
        for ev in events { print(ev.jsonString() ?? "nil") }
    }

case "dualShift":
    var t = ForeignInputTranslator()
    let s = ForeignInputTranslator.flagShift
    // Press Left Shift (0x38), then Right Shift (0x3C), then release Left Shift
    // while aggregate Shift flag is still set, then release Right Shift.
    for ev in t.translateFlagsChanged(uid: 504, keyCode: 0x38, flagsRaw: s) { print(ev.jsonString()!) }
    for ev in t.translateFlagsChanged(uid: 504, keyCode: 0x3C, flagsRaw: s) { print(ev.jsonString()!) }
    for ev in t.translateFlagsChanged(uid: 504, keyCode: 0x38, flagsRaw: s) { print(ev.jsonString()!) }
    for ev in t.translateFlagsChanged(uid: 504, keyCode: 0x3C, flagsRaw: 0) { print(ev.jsonString()!) }

case "drainRelease":
    var t = ForeignInputTranslator()
    _ = t.translateKey(uid: 504, keyCode: 0x0D, down: true, flagsRaw: 0)
    _ = t.translateFlagsChanged(uid: 504, keyCode: 0x38, flagsRaw: ForeignInputTranslator.flagShift)
    _ = t.translateMouse(uid: 504, action: .leftDown, x: 100.0, y: 200.0)
    for ev in t.drainReleaseEvents(for: 504) { print(ev.jsonString()!) }

case "scroll":
    let t = ForeignInputTranslator()
    let ev = t.translateScroll(x: Double(args[1])!, y: Double(args[2])!,
                               dx: Int64(args[3])!, dy: Int64(args[4])!)
    print(ev.jsonString() ?? "nil")

default:
    exit(64)
}
`;

let tmpDir;
let swiftBin;

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-foreign-input-'));
    const swiftPath = path.join(tmpDir, 'harness.swift');
    swiftBin = path.join(tmpDir, 'harness');
    fs.writeFileSync(swiftPath, swiftHarness);
    const compiled = spawnSync('swiftc', [swiftPath, '-o', swiftBin], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, `swiftc failed:\n${compiled.stderr}`);
});

after(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function runSwift(...args) {
    const res = spawnSync(swiftBin, args, { encoding: 'utf8' });
    assert.equal(res.status, 0, `harness failed: ${res.stderr}`);
    return res.stdout.trim();
}

describe('Swift ForeignInputTranslator', () => {
    it('drops only synthetic events from other non-root accounts', () => {
        // Hardware input (PID 0) always passes
        assert.equal(runSwift('shouldDrop', '0', '504', '501'), 'pass');
        assert.equal(runSwift('shouldDrop', '0', '501', '501'), 'pass');
        // Root / system events (UID 0) always pass
        assert.equal(runSwift('shouldDrop', '123', '0', '501'), 'pass');
        // Console user's own synthetic events pass
        assert.equal(runSwift('shouldDrop', '999', '501', '501'), 'pass');
        // Foreign user's synthetic events drop
        assert.equal(runSwift('shouldDrop', '57120', '504', '501'), 'drop');
    });

    it('tracks per-UID mouse button masks in ARD bit order and resets cleanly', () => {
        const lines = runSwift('mouseSeq').split('\n');
        assert.deepEqual(lines, [
            '504:{"kind":"mouse","mask":1,"x":100,"y":201}',
            '504:{"kind":"mouse","mask":1,"x":150,"y":210}',
            '504:{"kind":"mouse","mask":3,"x":150,"y":210}',
            '505:{"kind":"mouse","mask":4,"x":10,"y":20}',
            '504:{"kind":"mouse","mask":2,"x":150,"y":210}',
            '504:{"kind":"mouse","mask":2,"x":160,"y":220}',
            '504:{"kind":"mouse","mask":0,"x":160,"y":220}',
            '505-reset:{"kind":"mouse","mask":0,"x":11,"y":21}',
        ]);
    });

    it('translates ANSI letters, digits, navigation, function keys, and shift state', () => {
        const SHIFT = String(0x00020000);
        // 'a' (0x00) unshifted vs shifted
        assert.equal(runSwift('key', '0', '1', '0'), '{"down":true,"keysym":97,"kind":"key"}');
        assert.equal(runSwift('key', '0', '0', SHIFT), '{"down":false,"keysym":65,"kind":"key"}');
        // '1' (0x12) unshifted vs shifted ('!')
        assert.equal(runSwift('key', '18', '1', '0'), '{"down":true,"keysym":49,"kind":"key"}');
        assert.equal(runSwift('key', '18', '1', SHIFT), '{"down":true,"keysym":33,"kind":"key"}');
        // Space (0x31), Return (0x24), Escape (0x35), Left Arrow (0x7B), F1 (0x7A)
        assert.equal(runSwift('key', '49', '1', '0'), '{"down":true,"keysym":32,"kind":"key"}');
        assert.equal(runSwift('key', '36', '1', '0'), '{"down":true,"keysym":65293,"kind":"key"}');
        assert.equal(runSwift('key', '53', '1', '0'), '{"down":true,"keysym":65307,"kind":"key"}');
        assert.equal(runSwift('key', '123', '1', '0'), '{"down":true,"keysym":65361,"kind":"key"}');
        assert.equal(runSwift('key', '122', '1', '0'), '{"down":true,"keysym":65470,"kind":"key"}');
        // Unknown keycode returns nil
        assert.equal(runSwift('key', '255', '1', '0'), 'nil');
    });

    it('releases the exact keysym pressed on keyDown even if Shift changes before keyUp', () => {
        const lines = runSwift('shiftChord').split('\n');
        assert.deepEqual(lines, [
            '{"down":true,"keysym":87,"kind":"key"}',
            '{"down":false,"keysym":87,"kind":"key"}',
        ]);
    });

    it('translates flagsChanged modifier presses and releases', () => {
        const SHIFT = String(0x00020000);
        const CMD = String(0x00100000);
        // Left Shift (0x38 = 56) press & release
        assert.equal(runSwift('flags', '56', SHIFT), '{"down":true,"keysym":65505,"kind":"key"}');
        assert.equal(runSwift('flags', '56', '0'), '{"down":false,"keysym":65505,"kind":"key"}');
        // Left Command (0x37 = 55) press & release -> XK_Super_L (0xFFEB = 65515)
        assert.equal(runSwift('flags', '55', CMD), '{"down":true,"keysym":65515,"kind":"key"}');
        assert.equal(runSwift('flags', '55', '0'), '{"down":false,"keysym":65515,"kind":"key"}');
        // Non-modifier keycode returns nil
        assert.equal(runSwift('flags', '0', SHIFT), 'nil');
    });

    it('tracks Left/Right modifiers independently so releasing one never sticks', () => {
        assert.deepEqual(runSwift('dualShift').split('\n'), [
            '{"down":true,"keysym":65505,"kind":"key"}',
            '{"down":true,"keysym":65506,"kind":"key"}',
            '{"down":false,"keysym":65505,"kind":"key"}',
            '{"down":false,"keysym":65506,"kind":"key"}',
        ]);
    });

    it('drains release events for all held keys, modifiers, and mouse buttons', () => {
        assert.deepEqual(runSwift('drainRelease').split('\n'), [
            '{"down":false,"keysym":119,"kind":"key"}',
            '{"down":false,"keysym":65505,"kind":"key"}',
            '{"kind":"mouse","mask":0,"x":100,"y":200}',
        ]);
    });

    it('translates scroll wheel events into JSON payloads', () => {
        assert.equal(
            runSwift('scroll', '500.2', '300.8', '-10', '45'),
            '{"dx":-10,"dy":45,"kind":"scroll","x":500,"y":301}'
        );
    });
});

// ===================================================================
//  2. JS RFB.prototype.ardForwardForeignInput tests
// ===================================================================

function makeRfbHarness(overrides = {}) {
    const sent = [];
    const sock = { id: 'sock' };
    const RFB = {
        prototype: {},
        messages: {
            ardSetMode(s, mode) { sent.push(['ardSetMode', mode]); },
            pointerEvent(s, x, y, mask) { sent.push(['pointerEvent', x, y, mask]); },
            keyEvent(s, keysym, down) { sent.push(['keyEvent', keysym, down]); },
            encryptedEvent(s, subType, bytes) { sent.push(['encryptedEvent', subType, Array.from(bytes)]); },
            ardGestureCompactScroll(s, sx, sy, sp, mp, x, y) {
                sent.push(['compactScroll', sx, sy, sp, mp, x, y]);
            },
            ardGestureScrollWheel(s, lx, ly, fx, fy, px, py, sp, mp, flags, x, y) {
                sent.push(['scrollWheel', lx, ly, fx, fy, px, py, sp, mp, flags, x, y]);
            },
        },
    };

    const fnSource = extractPatchFunction('RFB.prototype.ardForwardForeignInput = function');
    const context = vm.createContext({
        RFB,
        ardScrollPixelsPerLine: 45,
        ardKeysym: (k) => k,
    });
    vm.runInContext(fnSource, context);

    const rfb = Object.assign(Object.create(RFB.prototype), {
        _rfbAppleARD: true,
        _ardEmbeddedViewer: true,
        _rfbConnectionState: 'connected',
        _ardDisplaySwitch: null,
        _sock: sock,
        _fbWidth: 1920,
        _fbHeight: 1080,
        _viewOnly: true,
        _ardControlMode: 0,
        _ardServerControlMode: 0,
        _ardAuthKey: null,
        _ardEncryptionEnabled: true,
        _ardDrawRemotePointer() {},
        _getArdECBCipher() {
            return { encrypt: (payload) => payload.map((b) => b ^ 0xaa) };
        },
        _buildEncryptedKeyPayload(keysym, down) {
            return [down ? 1 : 0, (keysym >> 8) & 0xff, keysym & 0xff];
        },
    }, overrides);

    return { rfb, sent };
}

describe('JS RFB.prototype.ardForwardForeignInput', () => {
    it('delivers F1 through F12 in order with balanced key releases', () => {
        const { rfb, sent } = makeRfbHarness({ _ardServerControlMode: 1, _ardEncryptionEnabled: true });
        const expected = [];
        for (let keysym = 0xffbe; keysym <= 0xffc9; keysym++) {
            for (const down of [true, false]) {
                assert.equal(rfb.ardForwardForeignInput({ kind: 'key', keysym, down }), true);
                expected.push(['keyEvent', keysym, Number(down)]);
            }
        }
        assert.deepEqual(sent, expected);
        assert.equal(rfb._ardForeignKeys.size, 0);
    });
    it('auto-promotes server mode to Control (1) once while keeping local viewOnly true', () => {
        const { rfb, sent } = makeRfbHarness();
        assert.equal(rfb.ardForwardForeignInput({ kind: 'mouse', x: 400, y: 300, mask: 1 }), true);
        assert.equal(rfb.ardForwardForeignInput({ kind: 'mouse', x: 400, y: 300, mask: 0 }), true);

        assert.equal(rfb._viewOnly, true, 'local viewOnly must remain true in Observe mode');
        assert.deepEqual({ ...rfb._ardRemotePointerPos }, { x: 400, y: 300 });
        assert.equal(rfb._ardControlMode, 0, 'UI control mode must remain Observe');
        assert.equal(rfb._ardServerControlMode, 1, 'server control mode tracks promotion');
        assert.deepEqual(sent, [
            ['ardSetMode', 1],
            ['pointerEvent', 400, 300, 1],
            ['pointerEvent', 400, 300, 0],
        ]);
    });

    it('clamps out-of-bounds mouse coordinates and preserves ARD button bit order', () => {
        const { rfb, sent } = makeRfbHarness({ _ardServerControlMode: 1 });
        // Right button is bit 1 (mask=2) in ARD; must not be swapped to bit 2
        assert.equal(rfb.ardForwardForeignInput({ kind: 'mouse', x: -50, y: 9999, mask: 2 }), true);
        assert.deepEqual(sent, [
            ['pointerEvent', 0, 1079, 2],
        ]);
    });

    it('sends plain keyEvent when tunnel encryption is active or no ARD auth key', () => {
        const { rfb, sent } = makeRfbHarness({ _ardServerControlMode: 1, _ardEncryptionEnabled: true });
        assert.equal(rfb.ardForwardForeignInput({ kind: 'key', keysym: 0x0061, down: true }), true);
        assert.equal(rfb.ardForwardForeignInput({ kind: 'key', keysym: 0x0061, down: false }), true);
        assert.deepEqual(sent, [
            ['keyEvent', 0x0061, 1],
            ['keyEvent', 0x0061, 0],
        ]);
    });

    it('sends encryptedEvent when ARD key-only encryption is active', () => {
        const { rfb, sent } = makeRfbHarness({
            _ardServerControlMode: 1,
            _ardAuthKey: new Uint8Array(16),
            _ardEncryptionEnabled: false,
        });
        assert.equal(rfb.ardForwardForeignInput({ kind: 'key', keysym: 0x0061, down: true }), true);
        assert.deepEqual(sent, [
            ['encryptedEvent', 0, [1 ^ 0xaa, 0x00 ^ 0xaa, 0x61 ^ 0xaa]],
        ]);
    });

    it('forwards scroll events as compact + detailed ARD gesture messages', () => {
        const { rfb, sent } = makeRfbHarness({ _ardServerControlMode: 1 });
        assert.equal(rfb.ardForwardForeignInput({ kind: 'scroll', x: 500, y: 600, dx: 0, dy: 90 }), true);
        assert.deepEqual(sent, [
            ['compactScroll', 0, 2, 0, 0, 500, 600],
            ['scrollWheel', 0, 2, 0, 131072, 0, 90, 0, 0, 0, 500, 600],
        ]);
    });

    it('refuses forwarding when disconnected, non-embedded, or during a display switch', () => {
        const cases = [
            { _rfbConnectionState: 'disconnected' },
            { _rfbAppleARD: false },
            { _ardEmbeddedViewer: false },
            { _ardDisplaySwitch: { displayId: 2 } },
            { _fbWidth: 0, _fbHeight: 0 },
        ];
        for (const overrides of cases) {
            const { rfb, sent } = makeRfbHarness(overrides);
            assert.equal(rfb.ardForwardForeignInput({ kind: 'mouse', x: 10, y: 10, mask: 1 }), false);
            assert.deepEqual(sent, []);
        }
    });
});

describe('JS RFB.prototype._ardCheckReceiveBackpressure', () => {
    it('pauses AutoFBUpdate at high water and resumes at low water without colliding with hidden pause', () => {
        const sent = [];
        let qlen = 0;
        const RFB = {
            prototype: {},
            messages: {
                ardAutoFBUpdate(s, enabled, x, y, w, h) {
                    sent.push(['ardAutoFBUpdate', enabled, x, y, w, h]);
                },
            },
        };
        const fnSource = extractPatchFunction('RFB.prototype._ardCheckReceiveBackpressure = function');
        const context = vm.createContext({
            RFB,
            Log: { Info() {} },
            ardBackpressureHighWater: 10 * 1024 * 1024,
            ardBackpressureLowWater: 2 * 1024 * 1024,
        });
        vm.runInContext(fnSource, context);

        const rfb = Object.assign(Object.create(RFB.prototype), {
            _rfbAppleARD: true,
            _ardEmbeddedViewer: true,
            _ardHp: null,
            _rfbConnectionState: 'connected',
            _sock: { rQlen: () => qlen },
            _fbWidth: 1920,
            _fbHeight: 1080,
            _ardUpdatesPaused: false,
            _ardBackpressurePaused: false,
        });

        // Below high water: no action
        qlen = 5 * 1024 * 1024;
        rfb._ardCheckReceiveBackpressure();
        assert.deepEqual(sent, []);

        // Hits high water: pauses once
        qlen = 11 * 1024 * 1024;
        rfb._ardCheckReceiveBackpressure();
        rfb._ardCheckReceiveBackpressure();
        assert.equal(rfb._ardBackpressurePaused, true);
        assert.deepEqual(sent, [['ardAutoFBUpdate', 0, 0, 0, 0, 0]]);

        // Still above low water: stays paused
        qlen = 4 * 1024 * 1024;
        rfb._ardCheckReceiveBackpressure();
        assert.equal(rfb._ardBackpressurePaused, true);
        assert.equal(sent.length, 1);

        // Drains below low water while visible: resumes
        qlen = 1 * 1024 * 1024;
        rfb._ardCheckReceiveBackpressure();
        assert.equal(rfb._ardBackpressurePaused, false);
        assert.deepEqual(sent, [
            ['ardAutoFBUpdate', 0, 0, 0, 0, 0],
            ['ardAutoFBUpdate', 1, 0, 0, 1920, 1080],
        ]);
    });
});

describe('JS RFB.prototype.ardSetManualVideoPaused', () => {
    it('pauses and resumes AutoFBUpdate manually without overriding hidden/backpressure pauses', () => {
        const sent = [];
        const RFB = {
            prototype: {},
            messages: {
                ardAutoFBUpdate(s, enabled, x, y, w, h) {
                    sent.push(['ardAutoFBUpdate', enabled, x, y, w, h]);
                },
                fbUpdateRequest(s, inc, x, y, w, h) {
                    sent.push(['fbUpdateRequest', inc, x, y, w, h]);
                },
            },
        };
        const fnSource = extractPatchFunction('RFB.prototype.ardSetManualVideoPaused = function');
        const context = vm.createContext({ RFB, Log: { Info() {} } });
        vm.runInContext(fnSource, context);

        const rfb = Object.assign(Object.create(RFB.prototype), {
            _rfbAppleARD: true,
            _ardEmbeddedViewer: true,
            _ardHp: null,
            _rfbConnectionState: 'connected',
            _sock: {},
            _fbWidth: 1366,
            _fbHeight: 768,
            _ardUpdatesPaused: false,
            _ardBackpressurePaused: false,
            _ardManualVideoPaused: false,
        });

        assert.equal(rfb.ardSetManualVideoPaused(true), true);
        assert.equal(rfb._ardManualVideoPaused, true);
        assert.deepEqual(sent, [['ardAutoFBUpdate', 0, 0, 0, 0, 0]]);

        assert.equal(rfb.ardSetManualVideoPaused(false), true);
        assert.equal(rfb._ardManualVideoPaused, false);
        assert.deepEqual(sent, [
            ['ardAutoFBUpdate', 0, 0, 0, 0, 0],
            ['fbUpdateRequest', false, 0, 0, 1366, 768],
            ['ardAutoFBUpdate', 1, 0, 0, 1366, 768],
        ]);
    });
});

describe('JS window.__rmacdpSetLocalViewOnly', () => {
    function loadLocalViewOnly(rfb) {
        const start = ardHtmlSource.indexOf('window.__rmacdpSetLocalViewOnly = (viewOnly) => {');
        assert.notEqual(start, -1, 'missing __rmacdpSetLocalViewOnly in ard.html');
        const end = ardHtmlSource.indexOf('\n        };', start);
        assert.notEqual(end, -1, 'unterminated __rmacdpSetLocalViewOnly in ard.html');
        const source = ardHtmlSource.slice(start, end + '\n        };'.length);
        const lookedUp = [];
        const document = {
            getElementById(id) {
                lookedUp.push(id);
                return { checked: false, dispatchEvent() {} };
            },
        };
        const window = {};
        vm.runInContext(source, vm.createContext({ UI: { rfb }, window, document }));
        return { setLocalViewOnly: window.__rmacdpSetLocalViewOnly, lookedUp };
    }

    it('normal pause/resume toggles viewOnly cleanly and never sends ardSetMode', () => {
        const sent = [];
        const rfb = {
            viewOnly: false,
            ardControlMode: 1,
            _ardDisplaySwitch: null,
            ardSetMode(...args) { sent.push(args); },
        };
        const { setLocalViewOnly, lookedUp } = loadLocalViewOnly(rfb);

        assert.equal(setLocalViewOnly(true), true);
        assert.equal(rfb._ardPauseViewOnly, true);
        assert.equal(rfb.viewOnly, true);

        assert.equal(setLocalViewOnly(false), true);
        assert.equal(rfb._ardPauseViewOnly, false);
        assert.equal(rfb.viewOnly, false);

        assert.deepEqual(sent, [], 'local pause must not change the remote control mode');
        assert.deepEqual(lookedUp, [], 'local pause must not toggle the shared setting');
    });

    it('keeps viewOnly on resume while a display switch or Observe mode owns the gate', () => {
        for (const overrides of [
            { _ardDisplaySwitch: { displayId: 2 } },
            { ardControlMode: 0 },
        ]) {
            const rfb = {
                viewOnly: true,
                ardControlMode: 1,
                _ardDisplaySwitch: null,
                ...overrides,
            };
            const { setLocalViewOnly } = loadLocalViewOnly(rfb);

            assert.equal(setLocalViewOnly(true), true);
            assert.equal(setLocalViewOnly(false), true);
            assert.equal(rfb._ardPauseViewOnly, false, JSON.stringify(overrides));
            assert.equal(rfb.viewOnly, true, JSON.stringify(overrides));
        }
    });

    function loadArdControlMode(overrides = {}) {
        const sent = [];
        const RFB = {
            prototype: {},
            messages: {
                ardSetMode(s, mode) { sent.push(['ardSetMode', mode]); },
            },
        };
        vm.runInContext(
            extractPatchFunction(
                "Object.defineProperty(RFB.prototype, 'ardControlMode'", '\n});'),
            vm.createContext({ RFB, Log: { Warn() {} }, ardUpdateInfoPanel() {} }));
        const rfb = Object.assign(Object.create(RFB.prototype), {
            _ardControlMode: 0,
            _viewOnly: true,
            _ardDisplaySwitch: null,
            _ardPauseViewOnly: true,
            _rfbConnectionState: 'connected',
            _rfbAppleARD: true,
            _sock: { flush() {} },
        }, overrides);
        return { rfb, sent };
    }

    it('a control-mode change while paused cannot clear viewOnly', () => {
        const { rfb, sent } = loadArdControlMode();

        rfb.ardControlMode = 1;
        assert.equal(rfb._ardControlMode, 1);
        assert.equal(rfb._viewOnly, true, 'pause owns the local gate');
        assert.deepEqual(sent, [['ardSetMode', 1]],
            'the requested server mode still reaches screensharingd');

        rfb.ardControlMode = 0;
        assert.equal(rfb._viewOnly, true);
    });

    it('an unpaused control-mode change still drives viewOnly', () => {
        const { rfb } = loadArdControlMode({ _ardPauseViewOnly: false });

        rfb.ardControlMode = 1;
        assert.equal(rfb._viewOnly, false);
        rfb.ardControlMode = 0;
        assert.equal(rfb._viewOnly, true);
    });

    function loadInputLock(rfb) {
        const start = ardHtmlSource.indexOf('window.__rmacdpSetInputLocked = (locked) => {');
        assert.notEqual(start, -1, 'missing __rmacdpSetInputLocked in ard.html');
        const end = ardHtmlSource.indexOf('\n        };', start) + '\n        };'.length;
        const window = {};
        const document = { documentElement: { classList: { toggle() {} } } };
        vm.runInContext('let ardInputLocked = false;\n' + ardHtmlSource.slice(start, end),
                        vm.createContext({ UI: { rfb }, window, document }));
        return window.__rmacdpSetInputLocked;
    }

    it('View Only releases held input, then blocks it without changing the server mode', () => {
        const { rfb, sent } = loadArdControlMode({ _ardControlMode: 1, _ardPauseViewOnly: false });
        const calls = [];
        Object.defineProperty(rfb, 'viewOnly', {
            get() { return this._viewOnly; },
            set(value) { calls.push(value); this._viewOnly = value; },
        });
        rfb._viewOnly = false;
        rfb._ardReleaseHeldInput = () => calls.push('release');
        const setInputLocked = loadInputLock(rfb);

        assert.equal(setInputLocked(true), true);
        assert.deepEqual(calls, ['release', true]);
        assert.deepEqual(sent, []);

        rfb.ardControlMode = 1;
        assert.equal(rfb._viewOnly, true, 'a mode change must not reopen input');

        setInputLocked(false);
        assert.equal(rfb._viewOnly, false);
    });

    it('View Only and Pause Video do not release each other', () => {
        const rfb = { viewOnly: false, ardControlMode: 1, _ardDisplaySwitch: null };
        const { setLocalViewOnly } = loadLocalViewOnly(rfb);
        const setInputLocked = loadInputLock(rfb);

        setInputLocked(true);
        setLocalViewOnly(true);
        setLocalViewOnly(false);
        assert.equal(rfb.viewOnly, true, 'resuming the picture keeps View Only');

        setLocalViewOnly(true);
        setInputLocked(false);
        assert.equal(rfb.viewOnly, true, 'the pause still owns the gate');
        setLocalViewOnly(false);
        assert.equal(rfb.viewOnly, false);
    });

    function loadSendMouse(rfb) {
        const source = extractPatchFunction('RFB.prototype._sendMouse = function')
            .replace('RFB.prototype._sendMouse =', 'globalThis.send =');
        const sent = [];
        const context = vm.createContext({
            _origSendMouse(x, y, mask) { if (!this._viewOnly) sent.push([x, y, mask]); },
        });
        vm.runInContext(source, context);
        return { sent, send: (...args) => context.send.call(rfb, ...args) };
    }

    it('remembers where this viewer left the remote pointer', () => {
        const rfb = {
            _rfbAppleARD: true, _ardDisplaySwitch: null, _viewOnly: false,
            _rfbConnectionState: 'connected', _ardRemotePointerPos: { x: 0, y: 0 },
            _display: { absX: x => x * 2, absY: y => y * 2 },
        };
        const { sent, send } = loadSendMouse(rfb);
        send(100, 50, 0);
        assert.equal(sent.length, 1);
        assert.deepEqual({ ...rfb._ardRemotePointerPos }, { x: 200, y: 100 });

        rfb._viewOnly = true;
        send(5, 5, 0);
        assert.deepEqual({ ...rfb._ardRemotePointerPos }, { x: 200, y: 100 },
                         'a blocked move must not move the drawn pointer');
    });

    it('macro input forwarded from other apps still reaches the desktop in View Only', () => {
        const forward = extractPatchFunction('RFB.prototype.ardForwardForeignInput = function', '\n};');
        assert.doesNotMatch(forward, /_ardInputLocked/);
    });

    it('reports failure without a connection instead of throwing', () => {
        const { setLocalViewOnly } = loadLocalViewOnly(null);
        assert.equal(setLocalViewOnly(true), false);
    });
});

// ===================================================================
//  3. Source wiring assertions
// ===================================================================

test('source wiring connects ForeignInputShield -> DesktopViewer -> ard.html -> ard-patch.js', () => {
    assert.match(ardHtmlSource, /window\.__rmacdpForwardForeignInput\s*=/);
    assert.match(ardHtmlSource, /window\.__rmacdpForwardForeignInputBatch\s*=/);
    assert.match(ardHtmlSource, /window\.__rmacdpSetVideoPaused\s*=/);
    assert.match(ardHtmlSource, /UI\.rfb\.ardForwardForeignInput/);
    assert.match(viewerSource, /func forwardForeignInput\(_ jsonPayload: String\)/);
    assert.match(viewerSource, /func forwardForeignInputBatch\(_ jsonArrayPayload: String\)/);
    assert.match(viewerSource, /func requestLogoutShortcut/);
    assert.doesNotMatch(viewerSource, /quitFrontmostBatch|didSendLogoutShortcut/);
    assert.match(viewerSource, /LogoutDelivery\.payload/);
    assert.match(viewerSource, /func windowShouldClose\(_ sender: NSWindow\) -> Bool/);
    assert.match(viewerSource, /func toggleManualVideoPause\(\)/);
    assert.match(viewerSource, /method_getTypeEncoding/);
    assert.match(viewerSource, /onRequestClose/);
    assert.match(ardPatchSource, /_ardForeignKeys/);
    assert.match(mainSource, /func watchLogoutCompletion\(/);
    assert.match(mainSource, /defaultExperimentalResolution = "1920x1080"/);
    assert.match(mainSource, /logoutAttempts\[userID\]/);
    assert.match(mainSource, /shieldBadge/);
    assert.match(viewerSource, /guard !stopped, connectionUp else \{ return \}/);
    assert.match(viewerSource, /guard !stopped, connectionUp else \{ return \}/);
    assert.match(viewerSource, /disableBackgroundThrottling\(on: configuration\.preferences\)/);
    assert.match(viewerSource, /disableWindowOcclusionDetection\(on: webView\)/);
    assert.match(viewerSource, /_setWindowOcclusionDetectionEnabled:/);
    assert.match(viewerSource, /_setPageVisibilityBasedProcessSuppressionEnabled:/);
    assert.match(viewerSource, /_setHiddenPageDOMTimerThrottlingEnabled:/);
    assert.match(viewerSource, /latencyCritical/);
    assert.match(viewerSource, /ProcessInfo\.processInfo\.endActivity\(latencyActivity\)/);
    assert.match(mainSource, /tap:\s*\.cghidEventTap/);
    assert.match(mainSource, /rmacdp\.foreign-input-shield/);
    assert.match(mainSource, /type == \.tapDisabledByUserInput/);
    assert.match(mainSource, /if AXIsProcessTrusted\(\)/);
    assert.match(mainSource, /inputShield\.onForwardBatch\s*=\s*\{/);
    assert.match(mainSource, /desktopViewers\[userID\]\?\.forwardForeignInputBatch\(jsonArrayPayload\)/);
    assert.match(mainSource, /inputShield\.resetAll\(\)/);
    assert.match(mainSource, /inputShield\.reset\(uid: userID\)/);
});

test('stable Swift build (without -D RMACDP_EXPERIMENTAL) typechecks cleanly', () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const res = spawnSync('/usr/bin/swiftc', [
        '-typecheck',
        'Sources/DesktopViewer.swift',
        'Sources/main.swift',
    ], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(res.status, 0, `stable swiftc -typecheck failed:\n${res.stderr}`);
});
