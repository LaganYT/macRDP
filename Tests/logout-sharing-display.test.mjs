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

test('the Screen Sharing display is removed before logout, and a stuck one is reported', () => {
    const helper = src.slice(src.indexOf('enum SharingDisplay'), src.indexOf('/// Closes regular user apps'));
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

test('logout never runs while the Screen Sharing display is attached', () => {
    const agent = src.slice(src.indexOf('final class RemoteLogoutAgent'), src.indexOf('let agent = RemoteLogoutAgent()'))
        .replaceAll('/Library/Application Support/RmacDP/', './')
        .replace('st.st_uid == 0', 'st.st_uid == getuid()')
        .replace('currentStat.st_uid == 0', 'currentStat.st_uid == getuid()')
        .replace(/private var isOffConsole: Bool \{[^]*?\n    \}/, 'private var isOffConsole: Bool { true }')
        .replaceAll('NSAppleScript', 'FakeScript');
    runSwift(String.raw`
import Foundation
var events: [String] = []
enum AutomationReadiness: String { case ready, denied, unknown }
enum ReadinessReporter {
    static func current() -> AutomationReadiness { .ready }
    @discardableResult static func publish(_ readiness: AutomationReadiness) -> Bool { true }
}
struct FakeScript {
    static let errorMessage = "error"
    init?(source: String) {}
    func executeAndReturnError(_ error: inout NSDictionary?) -> Int? { events.append("logout"); return 1 }
}
${agent}
try FileManager.default.createDirectory(atPath: "acks", withIntermediateDirectories: true)
let worker = RemoteLogoutAgent()
var removed = false
worker.onBeforeLogout = { events.append("apps") }
worker.removeSharingDisplay = { events.append("display"); return removed }
func poll(_ nonce: String) throws -> String {
    try "\(nonce):\(Date().timeIntervalSince1970 - 1)".write(
        toFile: "logout-request-\(getuid())", atomically: true, encoding: .utf8)
    worker.poll()
    return try String(contentsOfFile: "acks/logout-ack-\(getuid())", encoding: .utf8)
}
let refused = try poll("stuck")
precondition(events == ["apps", "display"] && refused.hasPrefix("stuck:err:The Screen Sharing display"))
events = []; removed = true
let accepted = try poll("clear")
precondition(events == ["apps", "display", "logout"] && accepted == "clear:ok\n")
`);
});
