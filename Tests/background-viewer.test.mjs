// Closing a viewer hides it. The session, its display and forwarded input stay,
// and only the picture stops.

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const viewer = read('../Sources/DesktopViewer.swift');
const main = read('../Sources/main.swift');
const page = read('../Vendor/noVNC-ARD/ard.html');
const patch = read('../Vendor/noVNC-ARD/ard/ard-patch.js');
function between(source, start, end) {
    const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
    assert.ok(a >= 0 && b > a, start);
    return source.slice(a, b);
}

test('hiding keeps the connection and needs a working picture', () => {
    const hide = between(viewer, 'func hide() -> Bool', '\n    }\n');
    assert.match(hide, /guard !stopped, connectionUp, PauseVideoTitlebar\.proofsComplete/);
    assert.match(hide, /window\.orderOut\(nil\)/);
    assert.doesNotMatch(hide, /stop\(\)|webView|connectionUp = /);

    const shouldClose = between(viewer, 'func windowShouldClose(_ sender: NSWindow) -> Bool', '\n    }\n');
    assert.doesNotMatch(shouldClose, /onRequestClose = nil/, 'the window can be closed again after it is shown');

    const close = between(main, 'private func closeViewer(', '/// Asks the account');
    assert.match(close, /if viewer\.hide\(\) \{[\s\S]*\} else \{\s*stopViewer\(for: userID\)/);
});

test('showing a hidden viewer replaces the background status', () => {
    assert.match(main, /if viewer\.isHidden \{ status\.stringValue = "Desktop connected[^\n]*\}\s*#endif\s*viewer\.activate\(\)/);
});

test('a connection that drops while hidden is reported', () => {
    const observer = between(viewer, 'if !connectionUp, oldValue, isHidden', 'private func ');
    assert.match(observer, /requestUserAttention/);
    assert.match(observer, /self\.abort\("hidden-connection-lost"/);
});

test('a covered window pauses only after the picture is proven, and resumes at once', () => {
    const covered = between(viewer, 'private func setPictureCovered(', '\n    private func installPause');
    assert.match(covered, /if covered \{\s*guard connectionUp, PauseVideoTitlebar\.proofsComplete/);
    const changed = between(viewer, 'func windowDidChangeOcclusionState', 'private func setPictureCovered');
    assert.match(changed, /contains\(\.visible\) \{\s*setPictureCovered\(false\)/);
});

test('the page pauses while hidden or covered and resumes only when neither is true', () => {
    const calls = [];
    const listeners = {};
    const context = vm.createContext({
        window: {},
        document: {hidden: false, addEventListener: (type, fn) => { listeners[type] = fn; }},
        UI: {rfb: {ardSetUpdatesPaused: paused => calls.push(paused)}},
    });
    vm.runInContext(between(page, 'let ardCovered = false;', 'window.__rmacdpForwardForeignInput ='), context);
    context.window.__rmacdpSetCovered(true);
    context.document.hidden = true;
    listeners.visibilitychange();
    context.window.__rmacdpSetCovered(false);
    context.document.hidden = false;
    listeners.visibilitychange();
    assert.deepEqual(calls, [true, true, true, false]);
    context.UI.rfb = null;
    context.window.__rmacdpSetCovered(true);
});

test('no picture request restarts a paused stream', () => {
    const sent = [];
    const timers = [];
    const RFB = {prototype: {}, messages: {
        fbUpdateRequest: (sock, incremental, ...rect) => sent.push(['picture', ...rect]),
        ardAutoFBUpdate: (sock, on, ...rect) => sent.push(['stream', on, ...rect]),
    }};
    vm.runInNewContext(between(patch, 'RFB.prototype._ardRequestFullUpdate = ', '// ======='),
                       {RFB, setTimeout: fn => timers.push(fn)});
    const rfb = Object.assign(Object.create(RFB.prototype),
                              {_sock: {}, _rfbConnectionState: 'connected', _fbWidth: 10, _fbHeight: 20});
    rfb._ardRequestFullUpdate(10, 20);
    assert.deepEqual(sent.splice(0), [['picture', 0, 0, 10, 20], ['stream', 1, 0, 0, 10, 20]]);
    rfb._ardUpdatesPaused = true;
    timers.pop()();
    assert.deepEqual(sent.splice(0), [['picture', 0, 0, 10, 20]], 'hidden before the second request');
    for (const reason of ['_ardUpdatesPaused', '_ardManualVideoPaused', '_ardBackpressurePaused']) {
        Object.assign(rfb, {_ardUpdatesPaused: false, _ardManualVideoPaused: false,
                            _ardBackpressurePaused: false, [reason]: true});
        rfb._ardRequestPicture(1, 2, 3, 4);
        assert.deepEqual(sent.splice(0), [['picture', 1, 2, 3, 4]], reason);
    }
    rfb._ardRequestFullUpdate(10, 20);
    sent.length = 0;
    rfb._sock = {};
    timers.pop()();
    assert.deepEqual(sent, [], 'a new connection asks for itself');
});
