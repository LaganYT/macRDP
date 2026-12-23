import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const agent = read('../Sources/LogoutAgent/main.swift');
const main = read('../Sources/main.swift');
const block = (source, name) => {
    const parts = source.split(`// BEGIN ${name}`);
    assert.equal(parts.length, 2, name);
    return parts[1].slice(0, parts[1].search(/\n\/\/ END /));
};

test('the agent closes apps only for a fresh request from the account that set it up', () => {
    const dir = mkdtempSync(join(tmpdir(), 'close-apps-'));
    try {
        writeFileSync(join(dir, 'main.swift'), String.raw`
import Darwin
import Foundation
enum AgentSetup { static let support = "." }
${block(agent, 'agent-files')}
${block(agent, 'close-apps-watcher')}
${block(main, 'close-apps-request')}
let me = getuid()
let request = CloseAppsRequest.requestPath(me, directory: ".")
let answer = CloseAppsRequest.answerPath(me, directory: ".")
var away = true, closed = 0, reenter: () -> Void = {}
let watcher = CloseAppsWatcher(uid: me, shared: ".", support: ".", controllerOwner: me,
                               offConsole: { away }, closeApps: { closed += 1; reenter(); return 2 })
func write(_ text: String, to path: String, mode: mode_t = 0o644) {
    unlink(path)
    try! text.write(toFile: path, atomically: true, encoding: .utf8)
    chmod(path, mode)
}
func send(_ nonce: String = UUID().uuidString, age: TimeInterval = 0) -> String {
    write(CloseAppsRequest.text(nonce: nonce, now: Date().addingTimeInterval(-age)), to: request)
    return nonce
}
func check(_ expected: Int, _ why: String) {
    watcher.check()
    precondition(closed == expected, why)
}
let controller = "./controller-\(me)"

_ = send()
check(0, "no recorded controller")
write("\(me + 1)\n", to: controller)
check(0, "the request belongs to a different account")
write("\(me)\n", to: controller, mode: 0o666)
check(0, "anyone could have changed the record")

write("\(me)\n", to: controller)
let nonce = send()
reenter = { watcher.check() }
check(1, "a valid request")
let reply = try! String(contentsOfFile: answer, encoding: .utf8)
precondition(CloseAppsRequest.remaining(reply, nonce: nonce) == 2)
precondition(CloseAppsRequest.remaining(reply, nonce: UUID().uuidString) == nil, "an answer to another request")
check(1, "the same request must not close apps twice")

away = false
_ = send()
check(1, "the account is on the physical display")
away = true
check(2, "it can be handled once the account is away again")

_ = send(age: 60)
check(2, "an old request")
_ = send(age: -60)
check(2, "a request from the future")
write(String(repeating: "a", count: 300), to: request)
check(2, "too long")
for text in ["", "x:1", "\(UUID().uuidString)", "\(UUID().uuidString):1:2", "\(UUID().uuidString):nan"] {
    write(text, to: request)
    check(2, "malformed: " + text)
}
write(CloseAppsRequest.text(nonce: UUID().uuidString), to: request, mode: 0o666)
check(2, "a request that others can edit")
write(CloseAppsRequest.text(nonce: UUID().uuidString), to: "real")
unlink(request)
symlink("real", request)
check(2, "a link")
unlink(request)
mkfifo(request, 0o644)
check(2, "a pipe must not hang the agent")
`);
        execFileSync('swift', ['main.swift'], {cwd: dir, timeout: 60000});
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});

test('the app waits longer than the agent can take', () => {
    const waits = agent.match(/func closeUserApps\(graceful: TimeInterval = (\d+), forced: TimeInterval = (\d+)\)/);
    const limit = main.match(/let deadline = Date\(\)\.addingTimeInterval\((\d+)\)\n\s*let timer = Timer\(timeInterval: 0\.5/);
    assert.ok(Number(waits[1]) + Number(waits[2]) < Number(limit[1]));
});

test('closing apps is off until someone turns it on, and an old sign-out choice is ignored', () => {
    assert.match(main, /closeAppsOnClose/);
    assert.doesNotMatch(main, /logOutOnClose/);
    const close = main.slice(main.indexOf('private func closeViewer('), main.indexOf('/// Asks the account\'s own agent'));
    assert.match(close, /if closeAppsOnClose\.state == \.on \{ closeApps/);
});
