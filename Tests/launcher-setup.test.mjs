import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const main = readFileSync(new URL('../Sources/main.swift', import.meta.url), 'utf8');
const viewer = readFileSync(new URL('../Sources/DesktopViewer.swift', import.meta.url), 'utf8');
function between(source, start, end) {
    const a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return source.slice(a, b);
}

test('agent setup reports what is missing and isolates shell arguments', () => {
    const dir = mkdtempSync(join(tmpdir(), "User's Mac & files-"));
    try {
        const bundle = join(dir, 'Sample.app');
        const install = join(bundle, 'Contents/Resources/AgentSetup/install-agent.sh');
        const agent = join(bundle, 'Contents/Helpers/RmacDP Logout Agent.app/Contents/MacOS/RmacDP Logout Agent');
        for (const path of [install, agent]) {
            mkdirSync(join(path, '..'), {recursive:true});
            writeFileSync(path, '');
        }
        const harness = `
import Foundation
${between(main,'enum AgentSetup {','// END agent-setup')}
func state(_ installed:Bool, _ files:Bool, _ controller:uid_t?) -> AgentSetup {
    AgentSetup.classify(installed:installed, files:files, controller:controller, current:501)
}
precondition(state(false,true,501) == .install)
precondition(state(true,false,501) == .repair)
precondition(state(true,true,nil) == .update, "agents from earlier versions have no controller record")
precondition(state(true,true,503) == .update, "another account set this one up")
precondition(state(true,true,501) == .ready)
let accounts: [String:(uid_t, String)] = [
    "owner": (501, "/Users/owner"), "macro": (504, "/Users/macro"),
    "old": (505, "/Volumes/External/old"), "staff": (20, "/Users/staff"),
    "another": (506, "/Users/another"), "service": (507, "/var/empty")
]
let candidates = AgentSetup.accountChoices(recent:["old","removed","owner","old"],
    homes:["macro","another","Shared","owner","staff","service","macro"], current:501) { accounts[$0] }
precondition(candidates == ["old","another","macro"])
precondition(AgentSetup.accountChoices(recent:[], homes:["owner","Shared"], current:501) { accounts[$0] }.isEmpty)
let url = URL(fileURLWithPath: CommandLine.arguments[1])
for user in ["", "user;echo", "user name", "-n", "me"] {
    precondition(AgentSetup.arguments(bundle:url, target:user, invoker:"me") == nil)
}
precondition(AgentSetup.arguments(bundle:url.deletingLastPathComponent(), target:"other", invoker:"me") == nil)
let args = AgentSetup.arguments(bundle:url, target:"other", invoker:"me")!
print(String(data:try JSONSerialization.data(withJSONObject:args),encoding:.utf8)!)
`;
        const args = JSON.parse(execFileSync('swift', ['-',bundle], {input:harness, encoding:'utf8'}));
        assert.deepEqual(args.slice(2), [install, 'other', join(agent,'../../..'), 'me']);
        assert.ok(!args[1].includes(dir));
        assert.equal(args[1].match(/quoted form/g)?.length,4);
        // Parse the script without executing it or showing an admin prompt.
        execFileSync('osacompile',['-o',join(dir,'syntax.scpt'),'-e',args[1]]);
    } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('F1/F2 are keyboard-only and the viewer keeps the other titlebar actions', () => {
    assert.doesNotMatch(viewer, /sendFunctionKey|functionKeys|labels: \["F1", "F2"\]/);
    assert.match(viewer, /#selector\(closeFromTitlebar/);
    assert.match(viewer, /#selector\(toggleManualVideoPause/);
    assert.match(viewer, /#selector\(pasteClipboardToRemote/);
});

test('critical memory pressure tears down once per session and never closes apps', () => {
    const handler = between(main,'private func handleMemoryPressure(', '@objc private func reconnectViewer');
    const input = `
import Foundation
final class Harness {
    var desktopViewers = [Int]()
    var preparingViewer: Int?
    var probe: Int?
    var activeConnections = 0
    var disconnects = 0
    final class Label { var stringValue = "" }
    let status = Label()
    func disconnectViewers(closingApps:Bool = false) {
        precondition(!closingApps)
        disconnects += 1
        desktopViewers.removeAll()
        preparingViewer = nil
        probe = nil
        activeConnections = 0
    }
    ${handler}
    func run() {
        for i in 1...100 {
            switch i % 4 {
            case 0: desktopViewers = [504]
            case 1: probe = 1
            case 2: preparingViewer = 1
            default: activeConnections = 1
            }
            handleMemoryPressure(.warning)
            precondition(disconnects == i-1)
            handleMemoryPressure([.warning,.critical])
            handleMemoryPressure(.critical)
            precondition(disconnects == i)
        }
    }
}
Harness().run()
`;
    execFileSync('swift',['-'],{input,encoding:'utf8'});
});

test('password vault encrypts at rest, rejects wrong machine/uid/tampering, and migrates legacy plaintext', () => {
    const vault = between(main, '// BEGIN password-vault', '// END password-vault');
    const input = `
import Foundation
import CryptoKit
import IOKit
import Security
${vault}
let secret = ["macro": "s3cr3t-pass-!@#"]
let sealed = PasswordVault.seal(secret, machineID: "MAC-UUID-A", uid: 501)!
let text = String(decoding: sealed, as: UTF8.self)
precondition(!text.contains("s3cr3t-pass-!@#"), "plaintext leaked into ciphertext")
precondition(!text.contains("macro"), "account name leaked into ciphertext")

let opened = PasswordVault.open(sealed, machineID: "MAC-UUID-A", uid: 501)!
precondition(opened.passwords == secret && !opened.migrated)

// Wrong machine or wrong user cannot decrypt.
precondition(PasswordVault.open(sealed, machineID: "MAC-UUID-B", uid: 501) == nil)
precondition(PasswordVault.open(sealed, machineID: "MAC-UUID-A", uid: 502) == nil)

// Tampering fails authentication tag.
var tampered = sealed
tampered[tampered.count - 1] ^= 0xff
precondition(PasswordVault.open(tampered, machineID: "MAC-UUID-A", uid: 501) == nil)

// Legacy plaintext JSON still opens and flags migration.
let legacy = try! JSONEncoder().encode(secret)
let migrated = PasswordVault.open(legacy, machineID: "MAC-UUID-A", uid: 501)!
precondition(migrated.passwords == secret && migrated.migrated)

// A failed hardware UUID lookup must never seal with an empty machine ID or
// reopen a sealed vault using one.
precondition(PasswordVault.seal(secret, machineID: "", uid: 501) == nil)
precondition(PasswordVault.open(sealed, machineID: "", uid: 501) == nil)
`;
    execFileSync('swift', ['-'], { input, encoding: 'utf8' });
});
