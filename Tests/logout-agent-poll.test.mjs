import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

test('agent acknowledges once and rechecks the console before sending', () => {
    const src = readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');
    const dir = mkdtempSync(join(tmpdir(), 'logout-poll-'));
    const agent = src.slice(src.indexOf('final class RemoteLogoutAgent'), src.indexOf('let agent = RemoteLogoutAgent()'))
        .replaceAll('/Library/Application Support/RmacDP/', './')
        .replace('st.st_uid == 0', 'st.st_uid == getuid()')
        .replace(/var isOffConsole: Bool \{[^]*?\n    \}/, 'var isOffConsole: Bool { checks.removeFirst() }')
        .replaceAll('NSAppleScript', 'FakeScript');
    assert.ok(agent.includes('FakeScript(source:'));
    assert.ok(!agent.includes('/Library/') && !agent.includes('NSAppleScript'));
    try {
        writeFileSync(join(dir, 'main.swift'), String.raw`
import Foundation
var checks = [true, false, true, true]
var calls = 0
let ack = "acks/logout-ack-\(getuid())"
enum AutomationReadiness: String { case ready, denied, unknown }
enum ReadinessReporter {
    static func current() -> AutomationReadiness { .ready }
    @discardableResult static func publish(_ readiness: AutomationReadiness) -> Bool { true }
}
struct FakeScript {
    static let errorMessage = "error"
    init?(source: String) { precondition(source.contains("timeout of 25 seconds")) }
    func executeAndReturnError(_ error: inout NSDictionary?) -> Int? {
        let value = try! String(contentsOfFile: ack, encoding: .utf8)
        precondition(value == "valid:accepted\n")
        calls += 1
        error = ["error":"denied"]
        return nil
    }
}
${agent}
try FileManager.default.createDirectory(atPath: "acks", withIntermediateDirectories: true)
let worker = RemoteLogoutAgent()
func poll(_ nonce: String, _ offset: Double) throws {
    try "\(nonce):\(Date().timeIntervalSince1970 + offset)".write(
        toFile: "logout-request-\(getuid())", atomically: true, encoding: .utf8)
    worker.poll()
}
try poll("old", -60)
try poll("future", 10)
try poll("switch", -1)
precondition(calls == 0 && checks.count == 2)
try poll("valid", -1)
worker.poll()
let result = try String(contentsOfFile: ack, encoding: .utf8)
precondition(calls == 1 && result == "valid:err:denied\n")
`);
        execFileSync('swift', ['main.swift'], {cwd: dir, timeout: 30000});
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});

test('poll is non-reentrant, retries a failed accepted ack, and rechecks the request after preparation', () => {
    const src = readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');
    const dir = mkdtempSync(join(tmpdir(), 'logout-poll-reentry-'));
    const agent = src.slice(src.indexOf('final class RemoteLogoutAgent'), src.indexOf('let agent = RemoteLogoutAgent()'))
        .replaceAll('/Library/Application Support/RmacDP/', './')
        .replace('st.st_uid == 0', 'st.st_uid == getuid()')
        .replace('currentStat.st_uid == 0', 'currentStat.st_uid == getuid()')
        .replace(/var isOffConsole: Bool \{[^]*?\n    \}/, 'var isOffConsole: Bool { true }')
        .replaceAll('NSAppleScript', 'FakeScript');
    assert.ok(agent.includes('handlingRequest'));
    try {
        writeFileSync(join(dir, 'main.swift'), String.raw`
import Foundation
var scriptCalls = 0
var nestedPolls = 0
let uid = getuid()
let ack = "acks/logout-ack-\(uid)"
enum AutomationReadiness: String { case ready, denied, unknown }
enum ReadinessReporter {
    static func current() -> AutomationReadiness { .ready }
    @discardableResult static func publish(_ readiness: AutomationReadiness) -> Bool { true }
}
struct FakeScript {
    static let errorMessage = "error"
    init?(source: String) { precondition(source.contains("timeout of 25 seconds")) }
    func executeAndReturnError(_ error: inout NSDictionary?) -> Int? {
        scriptCalls += 1
        let value = try! String(contentsOfFile: ack, encoding: .utf8)
        precondition(value == "retry:accepted\n")
        error = ["error":"denied"]
        return nil
    }
}
${agent}
let request = "logout-request-\(uid)"
let worker = RemoteLogoutAgent()

// Missing ack directory makes the accepted write fail. The nonce must not be
// consumed, so a later poll can handle the same request after the write works.
try "retry:\(Date().timeIntervalSince1970 - 1)".write(
    toFile: request, atomically: true, encoding: .utf8)
worker.poll()
precondition(scriptCalls == 0, "failed accepted ack must not run script")
precondition(!FileManager.default.fileExists(atPath: ack), "ack cannot exist before directory")
try FileManager.default.createDirectory(atPath: "acks", withIntermediateDirectories: true)

// A reentrant poll during preparation must return without running the script.
worker.onBeforeLogout = {
    if nestedPolls == 0 {
        nestedPolls += 1
        worker.poll()
    }
}
worker.poll()
precondition(nestedPolls == 1, "nested poll should be ignored")
precondition(scriptCalls == 1, "retry should run script once")
let deniedAck = try! String(contentsOfFile: ack, encoding: .utf8)
precondition(deniedAck == "retry:err:denied\n", "unexpected denied ack: \(deniedAck)")

// The handled nonce is remembered; repeating the same poll does nothing.
worker.poll()
precondition(scriptCalls == 1, "repeat poll must not rerun script")

// A request replaced during onBeforeLogout must not run logout, even if its
// contents and timestamp were valid when accepted.
let reopened = RemoteLogoutAgent()
try "changed:\(Date().timeIntervalSince1970 - 1)".write(
    toFile: request, atomically: true, encoding: .utf8)
reopened.onBeforeLogout = {
    try! "replacement:\(Date().timeIntervalSince1970 - 1)".write(
        toFile: request, atomically: true, encoding: .utf8)
}
reopened.poll()
precondition(scriptCalls == 1, "a replaced request must not reach the logout script")
let changedAck = try! String(contentsOfFile: ack, encoding: .utf8)
precondition(changedAck == "changed:err:Session or request changed during logout preparation.\n",
    "unexpected changed ack: \(changedAck)")
`);
        execFileSync('swift', ['main.swift'], {cwd: dir, timeout: 30000});
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
