// Offline tests for the Pause Video titlebar accessory.
//
// The geometry/state block marked `pause-video-titlebar` in
// Sources/DesktopViewer.swift is extracted and compiled with AppKit. The
// harness measures the real NSButton for both titles, lays it out with the
// real container constraints, and drives the confirmation reducer through
// connect, reconnect, refusal, and stop cases. No window is created or shown,
// no app is built or launched, and no remote session is involved.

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

const titlebarBlock = markedBlock(viewerSource, 'pause-video-titlebar');

// ---------------------------------------------------------------------------
// Swift harness

const harnessSource = `
import AppKit

${titlebarBlock}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("FAIL: " + message + "\\n").utf8))
    exit(1)
}

func makeButton() -> NSButton {
    let button = NSButton(title: PauseVideoTitlebar.pauseTitle, target: nil, action: nil)
    button.bezelStyle = .texturedRounded
    button.controlSize = .small
    button.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
    button.imagePosition = .imageLeading
    return button
}

func apply(_ button: NSButton, paused: Bool) {
    let title = paused ? PauseVideoTitlebar.resumeTitle : PauseVideoTitlebar.pauseTitle
    button.title = title
    button.image = NSImage(systemSymbolName: paused ? "play.fill" : "pause.fill",
                           accessibilityDescription: title)
}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let mode = arguments.first else { fail("missing mode") }

switch mode {
case "measure":
    let button = makeButton()
    var widths: [CGFloat] = []
    for paused in [false, true] {
        apply(button, paused: paused)
        let size = button.intrinsicContentSize
        guard size.width > 0, size.height > 0 else { fail("empty intrinsic size") }
        widths.append(size.width)
        print((paused ? "resume" : "pause") + "=" + String(Double(size.width))
              + "x" + String(Double(size.height)))
    }
    print("container=" + String(Int(PauseVideoTitlebar.containerWidth(buttonWidths: widths)))
          + "x" + String(Int(PauseVideoTitlebar.height)))
case "layout":
    let button = makeButton()
    let widths = [false, true].map { paused -> CGFloat in
        apply(button, paused: paused)
        return button.intrinsicContentSize.width
    }
    let container = NSView(frame: NSRect(
        x: 0, y: 0,
        width: PauseVideoTitlebar.containerWidth(buttonWidths: widths),
        height: PauseVideoTitlebar.height))
    PauseVideoTitlebar.install(button: button, in: container)
    for paused in [false, true] {
        apply(button, paused: paused)
        container.layoutSubtreeIfNeeded()
        let frame = button.frame
        let bounds = container.bounds
        let alignment = button.alignmentRectInsets
        guard frame.minX >= PauseVideoTitlebar.leadingInset - alignment.left - 0.5 else {
            fail("leading edge clipped: " + String(describing: frame))
        }
        guard frame.maxX <= bounds.maxX - PauseVideoTitlebar.trailingInset
                + alignment.right + 0.5 else {
            fail("trailing edge clipped: " + String(describing: frame))
        }
        guard frame.minX >= 0, frame.maxX <= bounds.maxX,
              frame.minY >= 0, frame.maxY <= bounds.maxY else {
            fail("button leaves the container: " + String(describing: frame))
        }
        guard frame.width >= button.intrinsicContentSize.width - 0.5 else {
            fail("button narrower than its content: " + String(describing: frame))
        }
        print((paused ? "resume" : "pause") + "=ok")
    }
case "accessory":
    let container = NSView(frame: NSRect(x: 0, y: 0,
                                        width: PauseVideoTitlebar.minimumWidth,
                                        height: PauseVideoTitlebar.height))
    let accessory = NSTitlebarAccessoryViewController()
    accessory.view = container
    accessory.layoutAttribute = .trailing
    guard accessory.layoutAttribute == .trailing else { fail("accessory is not trailing") }
    guard accessory.view === container else { fail("accessory lost its container") }
    print("accessory=trailing")
case "confirm":
    guard arguments.count == 5 else { fail("confirm needs 4 flags") }
    let requested = arguments[1] == "true"
    let page = arguments[2] == "true"
    let up = arguments[3] == "true"
    let stopped = arguments[4] == "true"
    switch PauseVideoTitlebar.confirmation(requested: requested, pageConfirmed: page,
                                          connectionUp: up, stopped: stopped) {
    case .paused: print("paused")
    case .resumed: print("resumed")
    case .rejected: print("rejected")
    }
case "proofs":
    guard arguments.count == 6 else { fail("proofs needs 5 flags") }
    let complete = PauseVideoTitlebar.proofsComplete(
        frameSeen: arguments[1] == "true",
        dualMode: arguments[2] == "true",
        dualVerified: arguments[3] == "true",
        fixedMode: arguments[4] == "true",
        fixedVerified: arguments[5] == "true")
    print(complete ? "complete" : "incomplete")
case "enabled":
    guard arguments.count == 9 else { fail("enabled needs 8 flags") }
    let enabled = PauseVideoTitlebar.buttonEnabled(
        stopped: arguments[1] == "true",
        connectionUp: arguments[2] == "true",
        paused: arguments[3] == "true",
        frameSeen: arguments[4] == "true",
        dualMode: arguments[5] == "true",
        dualVerified: arguments[6] == "true",
        fixedMode: arguments[7] == "true",
        fixedVerified: arguments[8] == "true")
    print(enabled ? "enabled" : "disabled")
case "width":
    let widths = arguments.dropFirst().map { CGFloat(Double($0) ?? 0) }
    print(String(Int(PauseVideoTitlebar.containerWidth(buttonWidths: Array(widths)))))
default:
    fail("unknown mode: " + mode)
}
`;

let temporaryDirectory;
let harness;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-pause-titlebar-'));
    const sourcePath = path.join(temporaryDirectory, 'PauseTitlebarHarness.swift');
    harness = path.join(temporaryDirectory, 'pause-titlebar-harness');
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

// ---------------------------------------------------------------------------
// Container width

test('container width never falls below the stable minimum', () => {
    assert.equal(run('width')[0], '128');
    assert.equal(run('width', '10', '20')[0], '128');
});

test('container width grows past the minimum for a wide state', () => {
    // 200 + leading 4 + trailing 8, rounded up.
    assert.equal(run('width', '200')[0], '212');
    assert.equal(run('width', '199.5')[0], '212');
});

// ---------------------------------------------------------------------------
// Real AppKit sizing and layout (views only, no window, nothing shown)

test('real NSButton intrinsics fit the measured container', () => {
    const lines = run('measure');
    const values = Object.fromEntries(lines.map((line) => {
        const [name, size] = line.split('=');
        const [width, height] = size.split('x').map(Number);
        return [name, { width, height }];
    }));
    assert.ok(values.pause.width > 0 && values.resume.width > 0);
    assert.ok(values.container.width >= values.pause.width + 4 + 8);
    assert.ok(values.container.width >= values.resume.width + 4 + 8);
    assert.ok(values.container.height >= Math.max(values.pause.height, values.resume.height));
});

test('both titles lay out inside the container without clipping', () => {
    assert.deepEqual(run('layout'), ['pause=ok', 'resume=ok']);
});

test('the accessory keeps its container and stays trailing', () => {
    assert.deepEqual(run('accessory'), ['accessory=trailing']);
});

// ---------------------------------------------------------------------------
// Confirmation reducer: connect, reconnect, refusal, stop

test('a confirmed page answer is the only source of a pause state', () => {
    assert.equal(run('confirm', 'true', 'true', 'true', 'false')[0], 'paused');
    assert.equal(run('confirm', 'false', 'true', 'true', 'false')[0], 'resumed');
});

test('a dropped connection or stopped viewer rejects the answer', () => {
    assert.equal(run('confirm', 'true', 'true', 'false', 'false')[0], 'rejected');
    assert.equal(run('confirm', 'true', 'true', 'true', 'true')[0], 'rejected');
});

test('a page that refuses the call rejects the answer', () => {
    assert.equal(run('confirm', 'true', 'false', 'true', 'false')[0], 'rejected');
    assert.equal(run('confirm', 'false', 'false', 'true', 'false')[0], 'rejected');
});

// ---------------------------------------------------------------------------
// Source wiring

test('the accessory installs the measured frame instead of a magic size', () => {
    assert.match(viewerSource,
                 /width: PauseVideoTitlebar\.containerWidth\(buttonWidths: widths\)/);
    assert.match(viewerSource, /height: PauseVideoTitlebar\.height/);
    assert.match(viewerSource, /PauseVideoTitlebar\.install\(button: button, in: container\)/);
    assert.match(viewerSource, /accessory\.layoutAttribute = \.trailing/);
    assert.match(viewerSource, /window\.addTitlebarAccessoryViewController\(accessory\)/);
    assert.doesNotMatch(viewerSource,
                        /container\.translatesAutoresizingMaskIntoConstraints\s*=\s*false/);
});

test('the button is labelled, hinted, and identified for assistive tech', () => {
    assert.match(viewerSource, /setAccessibilityIdentifier\("rmacdp\.pauseVideo"\)/);
    assert.match(viewerSource, /setAccessibilityHelp\(/);
    assert.match(viewerSource, /setAccessibilityLabel\(title\)/);
    assert.match(viewerSource, /button\.toolTip =/);
    assert.match(viewerSource, /accessibilityDescription: title/);
});

test('a stale page answer can never relabel a reconnect', () => {
    assert.match(viewerSource, /pauseToggleGeneration \+= 1/);
    assert.match(viewerSource, /self\.pauseToggleGeneration == generation/);
    assert.match(viewerSource, /if !connectionUp \{ resetManualVideoPause\(\) \}/);
    assert.match(viewerSource, /PauseVideoTitlebar\.confirmation\(/);
    assert.match(viewerSource, /case \.rejected:/);
    assert.match(viewerSource, /resetManualVideoPause\(\)/);
});

test('pause needs a first frame before it can suspend anything', () => {
    assert.equal(run('proofs', 'false', 'false', 'false', 'false', 'false')[0], 'incomplete');
    assert.equal(run('proofs', 'true', 'false', 'false', 'false', 'false')[0], 'complete');
});

test('pause waits for the second display in dual mode', () => {
    assert.equal(run('proofs', 'true', 'true', 'false', 'false', 'false')[0], 'incomplete');
    assert.equal(run('proofs', 'true', 'true', 'true', 'false', 'false')[0], 'complete');
});

test('pause waits for the fixed size in fixed mode', () => {
    assert.equal(run('proofs', 'true', 'false', 'false', 'true', 'false')[0], 'incomplete');
    assert.equal(run('proofs', 'true', 'false', 'false', 'true', 'true')[0], 'complete');
});

test('the pause button only enables once pausing cannot hide a pending proof', () => {
    // Connected and unpaused without proofs: disabled.
    assert.equal(run('enabled', 'false', 'true', 'false',
                     'false', 'false', 'false', 'false', 'false')[0], 'disabled');
    // First frame in: enabled for a stable session.
    assert.equal(run('enabled', 'false', 'true', 'false',
                     'true', 'false', 'false', 'false', 'false')[0], 'enabled');
    // Paused: Resume stays available even after a proof is lost.
    assert.equal(run('enabled', 'false', 'true', 'true',
                     'true', 'true', 'false', 'false', 'false')[0], 'enabled');
    // Disconnected or stopped: disabled even while paused.
    assert.equal(run('enabled', 'false', 'false', 'true',
                     'true', 'false', 'false', 'false', 'false')[0], 'disabled');
    assert.equal(run('enabled', 'true', 'true', 'true',
                     'true', 'false', 'false', 'false', 'false')[0], 'disabled');
});

test('pause never cancels a loss deadline and resume re-arms what is unverified', () => {
    const start = viewerSource.indexOf('func toggleManualVideoPause');
    const toggle = viewerSource.slice(start,
                                      viewerSource.indexOf('private static func invokeBoolSetter'));
    assert.match(toggle, /PauseVideoTitlebar\.proofsComplete\(/);
    assert.doesNotMatch(toggle, /cancelFirstFrameDeadline\(\)/);
    assert.doesNotMatch(toggle, /cancelDualDeadline\(\)/);
    assert.doesNotMatch(toggle, /cancelFixedDeadline\(\)/);
    assert.match(toggle, /armFirstFrameDeadline\(\)/);
    assert.match(toggle, /dualCheckpoint\(\)/);
    assert.match(toggle, /armFixedDeadline\(\)/);
});

test('the button state is derived from the proof gate, not raw connectivity', () => {
    assert.match(viewerSource, /PauseVideoTitlebar\.buttonEnabled\(/);
    assert.doesNotMatch(viewerSource, /button\.isEnabled = !stopped && connectionUp/);
});

test('stable, input, login, and foreground safeguards are preserved', () => {
    assert.match(viewerSource, /latencyCritical/);
    assert.match(viewerSource, /disableBackgroundThrottling\(on: configuration\.preferences\)/);
    assert.match(viewerSource, /disableWindowOcclusionDetection\(on: webView\)/);
    assert.match(viewerSource, /func forwardForeignInput\(_ jsonPayload: String\)/);
    assert.match(viewerSource, /func forwardForeignInputBatch\(_ jsonArrayPayload: String\)/);
    assert.match(viewerSource, /func windowShouldClose\(_ sender: NSWindow\) -> Bool/);
    assert.match(viewerSource, /guard !stopped, connectionUp else \{ return \}/);
});
