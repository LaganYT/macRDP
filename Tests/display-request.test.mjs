// Offline tests for the experimental display request path.
//
// The production Swift block marked `experimental-display-request` in
// Sources/DesktopViewer.swift is extracted, compiled with swiftc, and driven
// through every supported request shape. No browser, network, app launch, or
// live display is involved.
//
// It also checks the handoff from Sources/main.swift: main is the sibling that
// finishes a menu choice by appending "@1", and the viewer must accept exactly
// what main can produce (and reject the bare size or an "@2" scale).

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerSource = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const mainSource = fs.readFileSync(path.join(root, 'Sources/main.swift'), 'utf8');

function markedBlock(source, name) {
    const match = source.match(
        new RegExp(`// BEGIN ${name}\\s*\\n([\\s\\S]*?)\\n// END ${name}`));
    assert.ok(match, `${name} markers are missing`);
    return match[1];
}

const requestBlock = markedBlock(viewerSource, 'experimental-display-request');

// main.swift is the sibling that builds the request strings. Parse its real
// constants instead of duplicating them, so a menu change cannot drift away
// from the viewer's accepted set silently.
const choicesMatch = mainSource.match(/experimentalResolutionChoices = \[([^\]]*)\]/);
assert.ok(choicesMatch, 'main.swift resolution choices are missing');
const choices = [...choicesMatch[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
const defaultResolution = mainSource.match(/defaultExperimentalResolution = "([^"]+)"/)?.[1];
assert.ok(defaultResolution, 'main.swift default resolution is missing');

// Mirrors AppDelegate.experimentalViewerResolutions: one entry
// with the "@1" scale suffix.
function mainResolutions(size) {
    return [`${size}@1`];
}

// ---------------------------------------------------------------------------
// Swift harness

const harnessSource = `
import Foundation

${requestBlock}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let mode = arguments.first else {
    print("error:missing-mode")
    exit(64)
}
let requested = Array(arguments.dropFirst())
let request: [String]? = requested.isEmpty ? nil : requested

switch mode {
case "sizes":
    for size in ExperimentalDisplayRequest.supportedSizes.sorted() { print(size) }
case "validate":
    do {
        if let validated = try ExperimentalDisplayRequest.validate(requested) {
            print("valid:" + validated.joined(separator: ","))
        } else {
            print("automatic")
        }
    } catch {
        print("error:" + error.localizedDescription)
        exit(2)
    }
case "query":
    let base = [URLQueryItem(name: "base", value: "1")]
    for item in ExperimentalDisplayRequest.queryItems(base: base, request: request) {
        print("\\(item.name)=\\(item.value ?? "")")
    }
default:
    print("error:unknown-mode")
    exit(64)
}
`;

let temporaryDirectory;
let harness;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-display-request-'));
    const sourcePath = path.join(temporaryDirectory, 'RequestHarness.swift');
    harness = path.join(temporaryDirectory, 'request-harness');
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
    return {
        status: result.status,
        lines: result.stdout.trim() === '' ? [] : result.stdout.trim().split('\n'),
    };
}

function expectValid(values) {
    const result = run('validate', ...values);
    assert.equal(result.status, 0, `expected ${JSON.stringify(values)} to validate`);
    return result.lines[0];
}

function expectInvalid(values) {
    const result = run('validate', ...values);
    assert.equal(result.status, 2, `expected ${JSON.stringify(values)} to be rejected`);
    assert.ok(result.lines[0].startsWith('error:'), 'rejection must carry a message');
    return result.lines[0];
}

// ---------------------------------------------------------------------------
// Resolution validation

test('empty request is automatic, not an error', () => {
    assert.equal(expectValid([]), 'automatic');
});

test('one supported display is accepted', () => {
    assert.equal(expectValid(['1920x1080@1']), 'valid:1920x1080@1');
});

test('@2 scale is rejected with an actionable message', () => {
    const message = expectInvalid(['1280x720@2']);
    assert.match(message, /1280x720@2/);
    assert.match(message, /not supported/);
    assert.match(message, /Automatic/);
    assert.match(message, /1280x720/);
});

test('unknown sizes and overlong requests are rejected whole', () => {
    expectInvalid(['999x999@1']);
    expectInvalid(['1280x720']);
    expectInvalid(['1280x720@1', '1366x768@1']);
});

// ---------------------------------------------------------------------------
// URL query creation

test('automatic request leaves the standard query untouched', () => {
    assert.deepEqual(run('query').lines, ['base=1']);
});

test('single display adds only ardResolution', () => {
    assert.deepEqual(run('query', '1920x1080@1').lines, [
        'base=1',
        'ardResolution=1920x1080@1',
    ]);
});

// ---------------------------------------------------------------------------
// Handoff from main.swift

test('viewer accepts exactly the sizes main.swift offers', () => {
    const offered = choices.map((choice) => `${choice}@1`).sort();
    assert.deepEqual(run('sizes').lines, offered);
});

test('main.swift finishes menu choices with the @1 scale', () => {
    assert.ok(mainSource.includes('["\\(size)@1"]'),
              'main.swift must append @1 to the display size');
    assert.ok(!mainSource.includes('@2'), 'main.swift must never request a 2x scale');

    for (const choice of choices) {
        expectValid([`${choice}@1`]);
        // The bare size is what main starts from; the viewer requires the
        // suffix, which proves main is the sibling finishing the string.
        expectInvalid([choice]);
    }
});

test('every request main.swift can build is accepted by the viewer', () => {
    for (const choice of choices) expectValid(mainResolutions(choice));
    assert.ok(choices.includes(defaultResolution),
              'the default must be one of the offered sizes');
});
