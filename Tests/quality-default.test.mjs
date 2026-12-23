// Offline tests for the experimental launch quality default.
//
// A Standard (ordinary virtual login) session with one fixed 1920x1080@1
// display starts at the 16-bit "thousands" quality to cut rendering cost.
// Everything else keeps "adaptive". The pure Swift block is extracted from
// Sources/DesktopViewer.swift, compiled with swiftc, and driven directly; the
// vendor's real quality parsing, preset assignment and live-switch setter are
// extracted from ard.html / ard-patch.js and run in a VM.
//
// Nothing here connects, launches the app, builds a bundle, or touches a
// display. No network, browser, socket or timer.
//
// What is covered:
//   * only a single fixed 1920x1080@1 request selects thousands;
//   * automatic, other sizes, other scales and malformed requests keep
//     the adaptive default;
//   * the launch query replaces ardQuality in place (order kept, no duplicate,
//     every other parameter untouched);
//   * the vendor really consumes ardQuality=thousands, and High Performance
//     still owns quality when it is chosen;
//   * the live quality switch (slider and menu) still works from thousands;
//   * the override stays inside the experimental gate, the stable base query
//     stays adaptive, and the fixed-resolution recheck still runs before load.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { LOW_RESOURCE_QUALITY_CHOICES } from '../Vendor/noVNC-ARD/ard/rmacdp-display.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerSource = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const ardHtml = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard.html'), 'utf8');
const ardPatch = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');

function markedBlock(source, name) {
    const match = source.match(
        new RegExp(`// BEGIN ${name}\\s*\\n([\\s\\S]*?)\\n// END ${name}`));
    assert.ok(match, `${name} markers are missing`);
    return match[1];
}

function functionSlice(source, signature) {
    const start = source.indexOf(signature);
    assert.notEqual(start, -1, `missing ${signature}`);
    const rest = source.slice(start);
    const next = rest.slice(1).search(/\n    (?:@objc )?(?:private )?(?:func|var|let) /);
    return next === -1 ? rest : rest.slice(0, next + 1);
}

const requestBlock = markedBlock(viewerSource, 'experimental-display-request');
const qualityBlock = markedBlock(viewerSource, 'launch-quality-default');

// ---------------------------------------------------------------------------
// Swift harness

const harnessSource = `
import Foundation

${requestBlock}

${qualityBlock}

let args = Array(CommandLine.arguments.dropFirst())
guard let mode = args.first else { exit(64) }
switch mode {
case "quality":
    print(LaunchQualityDefault.quality(for: Array(args.dropFirst())))
case "quality-nil":
    print(LaunchQualityDefault.quality(for: nil))
case "query", "prefer":
    let base = [
        URLQueryItem(name: "autoconnect", value: "true"),
        URLQueryItem(name: "ardQuality", value: "adaptive"),
        URLQueryItem(name: "resize", value: "scale"),
    ]
    for item in LaunchQualityDefault.queryItems(base: base,
                                                request: Array(args.dropFirst()), preferThousands: mode == "prefer") {
        print("\\(item.name)=\\(item.value ?? "")")
    }
default:
    exit(64)
}
`;

let temporaryDirectory;
let harness;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-quality-swift-'));
    const sourcePath = path.join(temporaryDirectory, 'QualityHarness.swift');
    harness = path.join(temporaryDirectory, 'QualityHarness');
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
    assert.equal(result.status, 0, `harness failed: ${result.stderr}`);
    return result.stdout.trim();
}

const quality = (...request) => run('quality', ...request);
const query = (...request) => run('query', ...request).split('\n');

// ---------------------------------------------------------------------------
// Launch default selection

test('only a single fixed 1920x1080@1 request starts at thousands', () => {
    assert.equal(quality('1920x1080@1'), 'thousands');
    for (const other of ['1280x720@1', '1366x768@1', '1600x900@1']) {
        assert.equal(quality(other), 'adaptive', other);
    }
});

test('automatic requests keep the adaptive default', () => {
    assert.equal(run('quality-nil'), 'adaptive');
    assert.equal(quality(), 'adaptive');
});

test('a non-1x, malformed or oversized request never selects thousands', () => {
    assert.equal(quality('1920x1080@2'), 'adaptive');
    assert.equal(quality('1920x1080'), 'adaptive');
    assert.equal(quality('3840x2160@1'), 'adaptive');
    assert.equal(quality('1920x1080@1', '1920x1080@1'), 'adaptive');
});

// ---------------------------------------------------------------------------
// Launch query

test('the launch query replaces ardQuality in place without duplicates', () => {
    assert.deepEqual(query('1920x1080@1'), [
        'autoconnect=true',
        'ardQuality=thousands',
        'resize=scale',
    ]);
});

test('16-bit opt-in covers all sizes and automatic without changing resolution', () => {
    for (const request of [[], ['1280x720@1'], ['1366x768@1'], ['1600x900@1'],
                           ['1920x1080@1']]) {
        assert.equal(run('prefer', ...request), 'autoconnect=true\nardQuality=thousands\nresize=scale');
    }
    assert.match(viewerSource, /request: experimentalRequest,\s+preferThousands: preferThousands/);
});

test('non-qualifying requests leave the launch query untouched', () => {
    const base = ['autoconnect=true', 'ardQuality=adaptive', 'resize=scale'];
    for (const request of [[], ['1280x720@1'], ['1920x1080@1', '1280x720@1']]) {
        assert.deepEqual(query(...request), base, request.join(','));
    }
});

// ---------------------------------------------------------------------------
// Vendor consumption (real snippets, run in a VM)

const qualityParamSource = ardHtml.match(
    /const ardQualityParam = getParamCI\('ardQuality'\);\n\s*const ardInitialQuality = \[[^\]]*\]\.includes\(ardQualityParam\)\n\s*\? ardQualityParam : 'adaptive';/);
assert.ok(qualityParamSource, 'ard.html no longer parses ardQuality');

const presetAssignmentSource = ardHtml.match(
    /rfb\._ardQualityPreset = hp \? 'highperf'\n\s*: \(ardInitialQuality === 'highperf' \? 'adaptive' : ardInitialQuality\);/);
assert.ok(presetAssignmentSource, 'ard.html no longer consumes ardInitialQuality');

function ardInitialQuality(value) {
    const context = vm.createContext({
        getParamCI: (name) => name === 'ardQuality' ? value : null,
    });
    return vm.runInContext(`${qualityParamSource[0]}\nardInitialQuality;`, context);
}

function launchPreset({ hp = false, initial = 'thousands' } = {}) {
    const context = vm.createContext({ hp, ardInitialQuality: initial, rfb: {} });
    vm.runInContext(presetAssignmentSource[0], context);
    return context.rfb._ardQualityPreset;
}

test('the vendor accepts thousands as an initial quality', () => {
    assert.equal(ardInitialQuality('thousands'), 'thousands');
    assert.equal(ardInitialQuality('adaptive'), 'adaptive');
    assert.equal(ardInitialQuality('bogus'), 'adaptive');
    assert.equal(ardInitialQuality(null), 'adaptive');
});

test('the vendor applies the launch quality to a Standard session', () => {
    assert.equal(launchPreset(), 'thousands');
    assert.equal(launchPreset({ initial: 'adaptive' }), 'adaptive');
    // High Performance owns quality; a Standard fallback never keeps it.
    assert.equal(launchPreset({ hp: true }), 'highperf');
    assert.equal(launchPreset({ initial: 'highperf' }), 'adaptive');
});

// ---------------------------------------------------------------------------
// Live switching stays possible (real ard-patch.js setter)

function balancedStatement(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, `missing in vendor source: ${marker}`);
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let index = open; index < source.length; index += 1) {
        if (source[index] === '{') depth += 1;
        else if (source[index] === '}') {
            depth -= 1;
            if (depth === 0) {
                const end = source.indexOf(';', index);
                assert.notEqual(end, -1, `unterminated statement: ${marker}`);
                return source.slice(start, end + 1);
            }
        }
    }
    assert.fail(`unterminated block: ${marker}`);
}

const setterSource = balancedStatement(
    ardPatch, "Object.defineProperty(RFB.prototype, 'ardQualityPreset'");

function qualityRfb(overrides = {}) {
    const switches = [];
    const rfb = {
        _ardQualityPreset: 'thousands',
        _rfbConnectionState: 'connected',
        _rfbAppleARD: true,
        _ardHp: false,
        _ardQualitySwitch() { switches.push(this._ardQualityPreset); },
        ...overrides,
    };
    const context = vm.createContext({
        RFB: { prototype: rfb },
        Log: { Warn() {} },
    });
    vm.runInContext(setterSource, context);
    return { rfb, switches };
}

test('live quality switching still works from the thousands default', () => {
    const { rfb, switches } = qualityRfb();
    rfb.ardQualityPreset = 'adaptive';
    assert.equal(rfb.ardQualityPreset, 'adaptive');
    rfb.ardQualityPreset = 'millions';
    assert.deepEqual(switches, ['adaptive', 'millions']);
});

test('the live switch rejects invalid presets and no-ops on repeats', () => {
    const { rfb, switches } = qualityRfb();
    rfb.ardQualityPreset = 'thousands';
    rfb.ardQualityPreset = 'bogus';
    assert.equal(rfb.ardQualityPreset, 'thousands');
    assert.deepEqual(switches, []);
});

test('High Performance keeps ownership of quality while connected', () => {
    const { rfb, switches } = qualityRfb({ _ardHp: true });
    rfb.ardQualityPreset = 'gray';
    assert.equal(rfb.ardQualityPreset, 'thousands');
    assert.deepEqual(switches, []);
});

test('the slider, the menu and the quality list still offer the presets', () => {
    assert.match(ardHtml, /UI\.rfb\.ardQualityPreset = pending;/);
    assert.match(ardHtml, /UI\.rfb\.ardQualityPreset = e\.target\.value;/);
    assert.ok(LOW_RESOURCE_QUALITY_CHOICES.some((choice) => choice.preset === 'thousands'));
    assert.ok(LOW_RESOURCE_QUALITY_CHOICES.some((choice) => choice.preset === 'adaptive'));
});

// ---------------------------------------------------------------------------
// Wiring in the real viewer

test('the override is experimental-only and the stable base stays adaptive', () => {
    const show = functionSlice(viewerSource, 'private func show(port: UInt16) async -> Bool');
    const adaptive = show.indexOf('URLQueryItem(name: "ardQuality", value: "adaptive")');
    assert.notEqual(adaptive, -1, 'the adaptive base query is missing');
    const gate = show.indexOf('#if RMACDP_EXPERIMENTAL');
    const gateEnd = show.indexOf('#endif', gate);
    assert.ok(gate !== -1 && gateEnd !== -1, 'the experimental gate is missing');
    const override = show.indexOf('LaunchQualityDefault.queryItems');
    assert.ok(override > gate && override < gateEnd,
              'the quality override must stay inside the experimental gate');
    assert.ok(adaptive < gate, 'the adaptive base must stay outside the gate');
});

test('the fixed-resolution recheck still runs after the query and before load', () => {
    const show = functionSlice(viewerSource, 'private func show(port: UInt16) async -> Bool');
    const override = show.indexOf('LaunchQualityDefault.queryItems');
    const recheck = show.indexOf('if let problem = await fixedResolutionProblem()');
    const load = show.indexOf('webView.load');
    assert.ok(override !== -1 && recheck !== -1 && load !== -1);
    assert.ok(override < recheck, 'the query must be built before the recheck');
    assert.ok(recheck < load, 'the recheck must stay immediately before load');
});
