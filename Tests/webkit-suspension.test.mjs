// Offline tests for the experimental WebKit suspension mitigation.
//
// The `webkit-suspension-policy` block is extracted from
// Sources/DesktopViewer.swift and compiled with swiftc. The encoding parser is
// driven with real WebKit encodings (which carry numeric frame offsets, e.g.
// `v20@0:8B16`), the strategy reducer is driven through every availability
// combination, and a WebKit introspection harness proves every selector the
// code would call still exists with an encoding the parser accepts. Source
// wiring checks cover the experimental gate, the macOS 14 availability guard,
// the init/stop lifecycle, and the untouched Pause Video and input forwarding
// paths.
//
// No WKWebView is created, no page loads, no app is built, and no window is
// shown: introspection only reads class method tables.
//
// What is covered:
//   * BOOL setter encodings with and without numeric offsets are accepted;
//   * getters, non-BOOL arguments, and trailing junk are rejected;
//   * the public policy always wins when available, private setters are only
//     the pre-macOS-14 fallback, and neither path degrades to a crash;
//   * the mitigation is applied to the configuration before WKWebView reads
//     it, and adds no timer, activity, observer, or visibility spoof;
//   * Pause Video and foreground input forwarding keep their existing gates;
//   * the existing latency activity is still begun once and ended in stop().

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerSource = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');

function markedBlock(source, name) {
    const match = source.match(
        new RegExp(`// BEGIN ${name}\\s*\\n([\\s\\S]*?)\\n// END ${name}`));
    assert.ok(match, `${name} markers are missing`);
    return match[1];
}

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing ${startMarker}`);
    const end = source.indexOf(endMarker, start);
    assert.notEqual(end, -1, `missing ${endMarker} after ${startMarker}`);
    return source.slice(start, end);
}

const policyBlock = markedBlock(viewerSource, 'webkit-suspension-policy');

// ---------------------------------------------------------------------------
// Swift harness

const harnessSource = `
import Foundation
import WebKit
import ObjectiveC

${policyBlock}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let mode = arguments.first else { exit(64) }

func selectorEncoding(_ cls: AnyClass, _ name: String) -> String? {
    let selector = Selector(name)
    guard let method = class_getInstanceMethod(cls, selector),
          let pointer = method_getTypeEncoding(method) else { return nil }
    return String(cString: pointer)
}

switch mode {
case "encoding":
    guard arguments.count == 2 else { exit(64) }
    print(WebKitSuspensionMitigation.isBoolSetterEncoding(arguments[1]) ? "bool" : "reject")
case "strategy":
    guard arguments.count == 3 else { exit(64) }
    switch WebKitSuspensionMitigation.strategy(publicPolicyAvailable: arguments[1] == "true",
                                               privateSetterAvailable: arguments[2] == "true") {
    case .inactiveSchedulingPolicy: print("public")
    case .privatePreferences: print("private")
    case .unavailable: print("unavailable")
    }
case "preference-selectors":
    for name in WebKitSuspensionMitigation.privateSelectors {
        print(name + "=" + (selectorEncoding(WKPreferences.self, name) ?? "missing"))
    }
case "occlusion-selector":
    print(selectorEncoding(WKWebView.self, "_setWindowOcclusionDetectionEnabled:") ?? "missing")
case "public-policy":
    if #available(macOS 14.0, *) {
        print("getter=" + (selectorEncoding(WKPreferences.self, "inactiveSchedulingPolicy") ?? "missing"))
        print("setter=" + (selectorEncoding(WKPreferences.self, "setInactiveSchedulingPolicy:") ?? "missing"))
    } else {
        print("unavailable")
    }
default:
    exit(64)
}
`;

let temporaryDirectory;
let harness;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-webkit-suspension-'));
    const sourcePath = path.join(temporaryDirectory, 'SuspensionHarness.swift');
    harness = path.join(temporaryDirectory, 'suspension-harness');
    fs.writeFileSync(sourcePath, harnessSource);
    const compiled = spawnSync('/usr/bin/swiftc', [sourcePath, '-o', harness],
                               { encoding: 'utf8' });
    assert.equal(compiled.status, 0, `swiftc failed:\n${compiled.stderr}`);
});

after(() => {
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

function run(...arguments_) {
    const result = spawnSync(harness, arguments_, { encoding: 'utf8' });
    assert.equal(result.status, 0,
                 `harness ${arguments_.join(' ')} failed:\n${result.stderr}`);
    return result.stdout.trim() === '' ? [] : result.stdout.trim().split('\n');
}

const encoding = (value) => run('encoding', value)[0];
const strategy = (publicAvailable, privateAvailable) =>
    run('strategy', String(publicAvailable), String(privateAvailable))[0];

// ---------------------------------------------------------------------------
// Objective-C encoding parser

test('real BOOL setter encodings with numeric offsets are accepted', () => {
    for (const value of ['v@:B', 'v@:c', 'v20@0:8B16', 'v20@0:8c16',
                         'v24@0:8B16', 'v20@0:8B']) {
        assert.equal(encoding(value), 'bool', value);
    }
});

test('getters, non-BOOL arguments, and trailing junk are rejected', () => {
    for (const value of ['B16@0:8', 'v16@0:8', 'v24@0:8q16', 'v24@0:8i16',
                         'v@:@', 'v20@0:8B16@24', 'v20@0:8B16x', 'v20@0:8', '']) {
        assert.equal(encoding(value), 'reject', value);
    }
});

// ---------------------------------------------------------------------------
// Strategy reducer

test('the public policy wins whenever it is available', () => {
    assert.equal(strategy(true, true), 'public');
    assert.equal(strategy(true, false), 'public');
});

test('private setters are only the fallback, never a guess', () => {
    assert.equal(strategy(false, true), 'private');
    assert.equal(strategy(false, false), 'unavailable');
});

// ---------------------------------------------------------------------------
// Real WebKit availability (class introspection only; no web view is created)

test('every private preference selector present in this WebKit validates', () => {
    const lines = run('preference-selectors');
    let present = 0;
    for (const line of lines) {
        const [name, value] = line.split('=');
        if (value === 'missing') continue;
        present += 1;
        assert.equal(encoding(value), 'bool', `${name} has encoding ${value}`);
    }
    assert.equal(strategy(false, present > 0), present > 0 ? 'private' : 'unavailable',
                 'availability must feed the same reducer the viewer uses');
});

test('the occlusion selector exists and validates with the same parser', () => {
    const value = run('occlusion-selector')[0];
    if (value === 'missing') return;
    assert.equal(encoding(value), 'bool', value);
});

test('the public policy is an integer setter, so it must use the public API', () => {
    const lines = run('public-policy');
    if (lines[0] === 'unavailable') return;
    const values = Object.fromEntries(lines.map((line) => line.split('=')));
    assert.match(values.getter, /^q\d*@0:8$/, values.getter);
    assert.match(values.setter, /^v\d*@0:8q\d*$/, values.setter);
    assert.equal(encoding(values.setter), 'reject',
                 'a non-BOOL setter must never pass the private BOOL path');
});

// ---------------------------------------------------------------------------
// Source wiring

const invokeSetter = between(viewerSource, 'private static func invokeBoolSetter',
                             'private static func disableWindowOcclusionDetection');
const occlusion = between(viewerSource, 'private static func disableWindowOcclusionDetection',
                          'private static func disableBackgroundThrottling');
const throttling = between(viewerSource, 'private static func disableBackgroundThrottling',
                           '/// Forwards a synthetic input event');

test('the mitigation is experimental-only', () => {
    const start = viewerSource.indexOf('// BEGIN webkit-suspension-policy');
    assert.notEqual(start, -1);
    const gate = viewerSource.lastIndexOf('#if RMACDP_EXPERIMENTAL', start);
    assert.notEqual(gate, -1);
    assert.ok(!viewerSource.slice(gate, start).includes('#endif'),
              'the policy block must be inside the experimental gate');

    const call = viewerSource.indexOf(
        'Self.disableBackgroundThrottling(on: configuration.preferences)');
    assert.notEqual(call, -1);
    const callGate = viewerSource.lastIndexOf('#if RMACDP_EXPERIMENTAL', call);
    const callEnd = viewerSource.indexOf('#endif', callGate);
    assert.ok(call > callGate && call < callEnd,
              'the mitigation call must stay inside the experimental gate');
});

test('the public policy is only set behind the macOS 14 availability guard', () => {
    const guard = throttling.indexOf('if #available(macOS 14.0, *)');
    const set = throttling.indexOf('inactiveSchedulingPolicy = .none');
    assert.notEqual(guard, -1, 'missing the availability guard');
    assert.notEqual(set, -1, 'missing the public policy assignment');
    assert.ok(guard < set, 'the public policy must be inside the availability guard');
    assert.ok(throttling.includes('WebKitSuspensionMitigation.strategy('),
              'the viewer must use the tested strategy reducer');
    assert.ok(throttling.indexOf('case .privatePreferences:') > set,
              'the private fallback must come after the public path');
});

test('the configuration is final before WKWebView reads it', () => {
    const init = between(viewerSource, 'init(username: String, password: String? = nil, relay: Relay? = nil) {', 'func start(relayPort:');
    const call = init.indexOf('Self.disableBackgroundThrottling(on: configuration.preferences)');
    const create = init.indexOf('webView = WKWebView(frame: .zero, configuration: configuration)');
    const occlusionCall = init.indexOf('Self.disableWindowOcclusionDetection(on: webView)');
    assert.ok(call !== -1 && create !== -1 && occlusionCall !== -1);
    assert.ok(call < create, 'preferences must be final before WKWebView copies them');
    assert.ok(create < occlusionCall, 'occlusion detection needs the web view instance');
});

test('the private BOOL setter validates the whole encoding, not a suffix', () => {
    assert.match(invokeSetter,
                 /WebKitSuspensionMitigation\.isBoolSetterEncoding\(encoding\)/);
    assert.doesNotMatch(invokeSetter, /hasSuffix\(":B"\)/);
    assert.doesNotMatch(invokeSetter, /hasSuffix\(":c"\)/);
    assert.match(invokeSetter, /responds\(to: selector\)/);
    assert.match(invokeSetter, /method_getTypeEncoding\(method\)/);
});

test('the preference selectors have one source of truth', () => {
    for (const name of [
        '_setPageVisibilityBasedProcessSuppressionEnabled:',
        '_setHiddenPageDOMTimerThrottlingEnabled:',
        '_setHiddenPageDOMTimerThrottlingAutoIncreases:',
    ]) {
        const occurrences = viewerSource.split(name).length - 1;
        assert.equal(occurrences, 1, `${name} must appear only in the policy block`);
        assert.ok(policyBlock.includes(name), `${name} must be in the policy block`);
    }
});

// ---------------------------------------------------------------------------
// No unnecessary wakeups, no visibility spoofing

test('the mitigation adds no timer, activity, observer, or visibility spoof', () => {
    const mitigation = [policyBlock, invokeSetter, occlusion, throttling].join('\n');
    for (const forbidden of [
        'Timer(', 'asyncAfter', 'DispatchWorkItem', 'beginActivity', 'endActivity',
        'NotificationCenter', 'addObserver', 'NSApp.activate',
        'makeKeyAndOrderFront', 'orderFront', 'deminiaturize', 'miniaturize(',
        'isHidden', 'visibilityState', 'document.hidden', 'Object.defineProperty',
        '__rmacdpSetVideoPaused', '__rmacdpForwardForeignInput', 'evaluateJavaScript',
    ]) {
        assert.ok(!mitigation.includes(forbidden),
                  `the mitigation must not use ${forbidden}`);
    }
});

test('no additional wakeup activity is introduced', () => {
    assert.equal((viewerSource.match(/beginActivity\(/g) ?? []).length, 1);
    assert.equal((viewerSource.match(/endActivity\(/g) ?? []).length, 1);
});

// ---------------------------------------------------------------------------
// Manual Pause Video and foreground input forwarding are preserved

test('Pause Video keeps its own path and generation guard', () => {
    const toggle = between(viewerSource, '@objc private func toggleManualVideoPause',
                           '/// Invokes a private single-BOOL WebKit setter');
    assert.match(toggle, /__rmacdpSetVideoPaused/);
    assert.match(toggle, /PauseVideoTitlebar\.proofsComplete\(/);
    assert.match(toggle, /pauseToggleGeneration \+= 1/);
    assert.match(toggle, /PauseVideoTitlebar\.confirmation\(/);
    for (const pauseToken of ['__rmacdpSetVideoPaused', 'manualVideoPaused',
                              'pauseToggleGeneration', 'PauseVideoTitlebar']) {
        assert.ok(!policyBlock.includes(pauseToken),
                  `the suspension policy must not touch ${pauseToken}`);
    }
});

test('Pause/Resume Video changes only the local viewOnly gate', () => {
    const toggle = between(viewerSource, '@objc private func toggleManualVideoPause',
                           '/// Invokes a private single-BOOL WebKit setter');
    const confirmed = toggle.indexOf('PauseVideoTitlebar.confirmation(');
    const local = toggle.indexOf('__rmacdpSetLocalViewOnly');
    assert.notEqual(local, -1, 'the confirmed pause must toggle the local viewOnly gate');
    assert.ok(confirmed !== -1 && local > confirmed,
              'viewOnly may only change after the page confirms the pause');
    assert.match(toggle, /window\.__rmacdpSetLocalViewOnly && window\.__rmacdpSetLocalViewOnly/);
    assert.match(toggle, /let flag = wantPaused \? "true" : "false"/);
    assert.doesNotMatch(toggle, /noVNC_setting_shared/);
    assert.doesNotMatch(toggle, /dispatchEvent/);
    assert.doesNotMatch(toggle, /ardSetMode/);
});

test('the page pause lock owns viewOnly across control-mode changes', () => {
    const ardHtml = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard.html'), 'utf8');
    const ardPatch = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');

    // ardSetControlModeUI may change the mode while paused, but not the gate.
    const modeUI = between(ardHtml, 'function ardSetControlModeUI(mode,',
                           'function ardUpdateControlSettings()');
    const modeUIGuard = modeUI.indexOf('if (!UI.rfb._ardPauseViewOnly)');
    assert.notEqual(modeUIGuard, -1, 'the mode UI must respect the pause lock');
    assert.ok(modeUIGuard < modeUI.indexOf('UI.rfb.viewOnly = (mode === 0)'),
              'the pause lock must guard the viewOnly assignment');

    // The local-only toggle owns the lock and never talks to the server.
    const localOnly = between(ardHtml, 'window.__rmacdpSetLocalViewOnly = (viewOnly) => {',
                              '//  Wrap UI.disconnect');
    assert.match(localOnly, /UI\.rfb\._ardPauseViewOnly = pause/);
    assert.match(localOnly,
                 /UI\.rfb\._ardDisplaySwitch \|\| UI\.rfb\.ardControlMode === 0/);
    assert.doesNotMatch(localOnly, /ardSetMode/);

    // The public mode setter cannot re-open input behind the pause either.
    const setter = between(ardPatch, "Object.defineProperty(RFB.prototype, 'ardControlMode'",
                           '// ===== Public getter/setter: ardQualityPreset =====');
    const setterGuard = setter.indexOf('if (!this._ardPauseViewOnly)');
    assert.notEqual(setterGuard, -1, 'the ardControlMode setter must respect the pause lock');
    assert.ok(setterGuard < setter.indexOf('this._viewOnly = (mode === 0)'),
              'the pause lock must guard the viewOnly assignment');
});

test('foreground input forwarding is untouched and still connection-gated', () => {
    const single = between(viewerSource, 'func forwardForeignInput(_ jsonPayload: String)',
                           'func forwardForeignInputBatch');
    const batch = between(viewerSource, 'func forwardForeignInputBatch(_ jsonArrayPayload: String)',
                          '/// Idempotent teardown.');
    for (const fn of [single, batch]) {
        assert.match(fn, /guard !stopped, connectionUp else \{ return \}/);
        assert.match(fn, /webView\.evaluateJavaScript\(/);
    }
    assert.match(single, /__rmacdpForwardForeignInput\(/);
    assert.match(batch, /__rmacdpForwardForeignInputBatch\(/);
    assert.ok(!policyBlock.includes('jsonPayload'),
              'the suspension policy must not handle input contents');
});

// ---------------------------------------------------------------------------
// Lifecycle

test('stop() still releases the existing activity and resets the pause claim', () => {
    const stop = between(viewerSource, 'func stop() {', 'func windowShouldClose');
    assert.match(stop, /endActivity\(latencyActivity\)/);
    assert.match(stop, /resetManualVideoPause\(\)/);
    assert.doesNotMatch(stop, /SuspensionMitigation|inactiveSchedulingPolicy/,
                        'configuration-time mitigation has no runtime resource to release');
});
