import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

const src = readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');

function runSwift(code) {
    const dir = mkdtempSync(join(tmpdir(), 'logout-display-'));
    try {
        writeFileSync(join(dir, 'main.swift'), code);
        execFileSync('swift', ['main.swift'], {cwd: dir, timeout: 60000});
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
}

test('the Screen Sharing display is removed before a sign-out, and a stuck one is reported', () => {
    const helper = src.slice(src.indexOf('enum SharingDisplay'), src.indexOf('/// Publishes where this account'));
    assert.ok(helper.includes('static func remove'));
    runSwift(String.raw`
import CoreGraphics
import Darwin
import Foundation
${helper}
func run(_ states: [Bool?]) -> (Bool, [Int32], TimeInterval) {
    var remaining = states, signals: [Int32] = [], waited = 0.0
    let result = SharingDisplay.remove(
        isAttached: { remaining.count > 1 ? remaining.removeFirst() : remaining[0] },
        signal: { signals.append($0) }, wait: { waited += $0 })
    return (result, signals, waited)
}
let absent = run([false])
precondition(absent.0 && absent.1.isEmpty && absent.2 == 0)
let graceful = run([true, true, false])
precondition(graceful.0 && graceful.1 == [SIGTERM])
let stubborn = run([Bool?](repeating: true, count: 11) + [false])
precondition(stubborn.0 && stubborn.1 == [SIGTERM, SIGKILL])
let stuck = run([true])
precondition(!stuck.0 && stuck.1 == [SIGTERM, SIGKILL] && stuck.2 < 2.5)
let unreadable = run([nil])
precondition(!unreadable.0, "an unreadable display list must not count as removed")
`);
});

test('the display is also removed when the account signs out by itself', () => {
    assert.match(src, /willPowerOffNotification[\s\S]{0,120}guard isOffConsole\(\) else \{ return \}\s*if !SharingDisplay\.remove\(\)/);
});
