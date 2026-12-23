// Offline tests for the guarded single fixed-resolution request.
//
// Nothing here connects, launches the app, or touches the display. The pure
// guard block from Sources/main.swift and the request/lock blocks from
// Sources/DesktopViewer.swift are extracted, compiled, and driven directly;
// the generated username-lock script runs in a VM against a fake DOM.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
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

const guardBlock = markedBlock(mainSource, 'fixed-resolution-guard');
const requestBlock = markedBlock(viewerSource, 'experimental-display-request');
const lockBlock = markedBlock(viewerSource, 'fixed-resolution-lock');

// ---------------------------------------------------------------------------
// Swift harnesses

const guardHarnessSource = `
import Foundation

${guardBlock}

func text(_ value: String) -> String? { value == "-" ? nil : value }
func decoded(_ value: String) -> String {
    guard let data = text(value).flatMap({ Data(base64Encoded: $0) }) else { return "" }
    return String(data: data, encoding: .utf8) ?? ""
}
func optionalBool(_ value: String) -> Bool? {
    switch value {
    case "true": return true
    case "false": return false
    default: return nil
    }
}
func optionalInt(_ value: String) -> Int32? { text(value).flatMap { Int32($0) } }
func optionalUid(_ value: String) -> uid_t? { text(value).flatMap { uid_t($0) } }
func entries(_ value: String) -> [ConsoleSessionEntry]? {
    guard value != "-" else { return nil }
    guard !value.isEmpty else { return [] }
    return value.split(separator: ";", omittingEmptySubsequences: false).map { item in
        let parts = item.split(separator: "/", omittingEmptySubsequences: false)
            .map(String.init)
        return ConsoleSessionEntry(
            userName: parts[0] == "-" ? nil : parts[0],
            userID: parts[1] == "-" ? nil : uid_t(parts[1]),
            onConsole: parts[2] == "true" ? true : (parts[2] == "false" ? false : nil))
    }
}

func consoleState(_ value: String) -> ConsoleSessionState {
    switch value {
    case "onConsole": return .onConsole
    case "offConsole": return .offConsole
    default: return .unknown
    }
}
func ownerState(_ value: String) -> ConsoleOwnerState {
    switch value {
    case "currentUser": return .currentUser
    case "anotherUser": return .anotherUser
    default: return .unknown
    }
}
func accountState(_ value: String) -> AccountSessionState {
    switch value {
    case "loggedOut": return .loggedOut
    case "loggedIn": return .loggedIn
    default: return .unknown
    }
}

let args = Array(CommandLine.arguments.dropFirst())
guard let mode = args.first else { exit(64) }
switch mode {
case "console":
    switch FixedResolutionGuard.consoleSession(onConsole: optionalBool(args[1])) {
    case .onConsole: print("onConsole")
    case .offConsole: print("offConsole")
    case .unknown: print("unknown")
    }
case "owner":
    switch FixedResolutionGuard.consoleOwner(consoleUserName: text(args[1]),
                                             currentUserName: args[2]) {
    case .currentUser: print("currentUser")
    case .anotherUser: print("anotherUser")
    case .unknown: print("unknown")
    }
case "who":
    print(FixedResolutionGuard.whoLists(decoded(args[2]), user: args[1])
          ? "listed" : "not-listed")
case "domain":
    switch FixedResolutionGuard.launchctlDomain(status: Int32(args[1]) ?? -1,
                                                output: decoded(args[2])) {
    case .exists: print("exists")
    case .absent: print("absent")
    case .inconclusive: print("inconclusive")
    case .denied: print("denied")
    case .unknown: print("unknown")
    }
case "device":
    switch FixedResolutionGuard.consoleDeviceOwner(optionalUid(args[1]),
                                                   currentUID: uid_t(args[2])!) {
    case .currentUser: print("currentUser")
    case .anotherUser: print("anotherUser")
    case .unknown: print("unknown")
    }
case "list":
    switch FixedResolutionGuard.consoleSessionList(
        entries(args[1]), currentUserName: args[2], currentUserID: uid_t(args[3])!,
        targetUserName: args[4], targetUserID: uid_t(args[5])!) {
    case .currentUserOnConsole: print("currentUserOnConsole")
    case .currentUserNotOnConsole: print("currentUserNotOnConsole")
    case .targetPresent: print("targetPresent")
    case .invalid: print("invalid")
    }
case "scan":
    print(FixedResolutionGuard.needsLoginwindowLog(
        owner: optionalUid(args[1]), domain: args[2] == "live" ? .exists : .inconclusive,
        consoleList: .targetPresent, processTable: text(args[3]).map(decoded),
        currentUserID: 501, targetUserID: 504) ? "scan" : "skip")
case "loginwindow":
    switch FixedResolutionGuard.loginwindowTable(
        text(args[1]).map(decoded), currentUserID: uid_t(args[2])!,
        targetUserID: uid_t(args[3])!) {
    case .currentUserOnly: print("currentUserOnly")
    case .targetPresent: print("targetPresent")
    case .currentUserMissing: print("currentUserMissing")
    case .invalid: print("invalid")
    }
case "account":
    switch FixedResolutionGuard.accountSession(
        whoStatus: optionalInt(args[3]),
        whoOutput: text(args[4]).map(decoded),
        launchctlStatus: optionalInt(args[5]),
        launchctlOutput: text(args[6]).map(decoded),
        consoleEntries: entries(args[7]),
        consoleDeviceOwnerUID: optionalUid(args[8]),
        processTableOutput: text(args[9]).map(decoded),
        currentUserName: "owner", currentUserID: 501,
        targetUserName: args[1], targetUserID: uid_t(args[2])!,
        currentSessionOnConsole: args.count > 10 ? optionalBool(args[10]) : nil,
        currentSessionUserName: args.count > 11 ? text(args[11]) : nil,
        loginwindowLogOutput: args.count > 12 ? text(args[12]).map(decoded) : nil) {
    case .loggedOut: print("loggedOut")
    case .loggedIn: print("loggedIn")
    case .unknown: print("unknown")
    }
case "lwlog":
    switch FixedResolutionGuard.loginwindowLog(
        args.count > 3 ? text(args[3]).map(decoded) : nil,
        targetUserName: args[1], targetUserID: uid_t(args[2])!) {
    case .loggedOut: print("loggedOut")
    case .loggedIn: print("loggedIn")
    case .absent: print("absent")
    case .invalid: print("invalid")
    }
case "decide":
    switch FixedResolutionGuard.decide(console: consoleState(args[1]),
                                       owner: ownerState(args[2]),
                                       targetIsCurrentUser: args[3] == "true",
                                       target: accountState(args[4])) {
    case .proceed: print("proceed")
    case .attach: print("attach")
    case .refuse(let message): print("refuse:" + message)
    }
default:
    exit(64)
}
`;

const lockHarnessSource = `
import Foundation

${requestBlock}

${lockBlock}

let args = Array(CommandLine.arguments.dropFirst())
guard let mode = args.first else { exit(64) }
switch mode {
case "fixed":
    if let size = ExperimentalDisplayRequest.singleFixedSize(Array(args.dropFirst())) {
        print("\\(size.width)x\\(size.height)")
    } else {
        print("none")
    }
case "query":
    for item in ExperimentalDisplayRequest.queryItems(base: [],
                                                      request: Array(args.dropFirst())) {
        print("\\(item.name)=\\(item.value ?? "")")
    }
case "lock":
    print(FixedResolutionLock.script(username: args[1], consoleUserName: args[2]))
default:
    exit(64)
}
`;

let temporaryDirectory;
let guardHarness;
let lockHarness;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-fixed-swift-'));
    const compile = (name, source) => {
        const sourcePath = path.join(temporaryDirectory, `${name}.swift`);
        const binary = path.join(temporaryDirectory, name);
        fs.writeFileSync(sourcePath, source);
        const compiled = spawnSync('/usr/bin/swiftc', [sourcePath, '-o', binary],
                                   { encoding: 'utf8' });
        assert.equal(compiled.status, 0, `swiftc ${name} failed:\n${compiled.stderr}`);
        return binary;
    };
    guardHarness = compile('GuardHarness', guardHarnessSource);
    lockHarness = compile('LockHarness', lockHarnessSource);
});

after(() => {
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

function run(harness, ...arguments_) {
    const result = spawnSync(harness, arguments_, { encoding: 'utf8' });
    assert.equal(result.status, 0, `harness failed: ${result.stderr}`);
    return result.stdout.trim();
}

function base64(value) {
    return Buffer.from(value, 'utf8').toString('base64');
}

const guard = (...arguments_) => run(guardHarness, ...arguments_);
const lock = (...arguments_) => run(lockHarness, ...arguments_);

// ---------------------------------------------------------------------------
// Guard rules

test('missing console evidence is unknown, never off-console', () => {
    assert.equal(guard('console', 'nil'), 'unknown');
    assert.equal(guard('console', 'true'), 'onConsole');
    assert.equal(guard('console', 'false'), 'offConsole');
});

test('console owner needs a real name and compares case-insensitively', () => {
    assert.equal(guard('owner', '-', 'owner'), 'unknown');
    assert.equal(guard('owner', '', 'owner'), 'unknown');
    assert.equal(guard('owner', 'Owner', 'owner'), 'currentUser');
    assert.equal(guard('owner', 'someone', 'owner'), 'anotherUser');
});

test('who matches the account name exactly, not as a substring', () => {
    const output = 'owner    console  Dec 12 09:00\nowner2   ttys001  Dec 12 09:01\n';
    assert.equal(guard('who', 'owner', base64(output)), 'listed');
    assert.equal(guard('who', 'OWNER', base64(output)), 'listed');
    assert.equal(guard('who', 'own', base64(output)), 'not-listed');
    assert.equal(guard('who', 'other', base64(output)), 'not-listed');
});

test('launchctl output distinguishes absent, denied, and inconclusive', () => {
    assert.equal(guard('domain', '0', base64('')), 'exists');
    assert.equal(guard('domain', '113',
                       base64('Could not find domain for gui/501')), 'absent');
    assert.equal(guard('domain', '1',
                       base64('Operation not permitted')), 'denied');
    assert.equal(guard('domain', '1', base64('Bootstrap failed: 5: Input/output error')), 'unknown');
});

test('exit 125 after logout is inconclusive, never an existing session', () => {
    assert.equal(guard('domain', '125',
                       base64('Could not print domain: 125: Domain does not support specified action')),
                 'inconclusive');
    assert.equal(guard('domain', '1',
                       base64('Domain does not support specified action')), 'inconclusive');
});

test('/dev/console must belong to the current uid', () => {
    assert.equal(guard('device', '501', '501'), 'currentUser');
    assert.equal(guard('device', '504', '501'), 'anotherUser');
    assert.equal(guard('device', '-', '501'), 'unknown');
});

const cleanList = 'owner/501/true';

test('the session list needs exactly one on-console entry for the current user', () => {
    assert.equal(guard('list', cleanList, 'owner', '501', 'test', '504'),
                 'currentUserOnConsole');
    assert.equal(guard('list', 'owner/501/false', 'owner', '501', 'test', '504'), 'invalid');
    assert.equal(guard('list', 'owner/501/true;other/502/true', 'owner', '501', 'test', '504'),
                 'invalid');
    assert.equal(guard('list', 'other/502/true', 'owner', '501', 'test', '504'),
                 'currentUserNotOnConsole');
    assert.equal(guard('list', '-', 'owner', '501', 'test', '504'), 'invalid');
    assert.equal(guard('list', '', 'owner', '501', 'test', '504'), 'invalid');
    assert.equal(guard('list', 'owner/501/-', 'owner', '501', 'test', '504'), 'invalid');
});

test('the target anywhere in the session list counts as signed in', () => {
    assert.equal(guard('list', 'owner/501/true;test/504/false', 'owner', '501', 'test', '504'),
                 'targetPresent');
    assert.equal(guard('list', 'owner/501/true;someone/504/false', 'owner', '501', 'test', '504'),
                 'targetPresent');
    assert.equal(guard('list', 'owner/501/true;test/-/false', 'owner', '501', 'test', '504'),
                 'targetPresent');
});

const loginwindow = (uid) =>
    `${uid} /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow\n`;
const cleanWindow = base64(loginwindow(501) + '0 /sbin/launchd\n');

test('the loginwindow table must show the current user and no target', () => {
    assert.equal(guard('loginwindow', cleanWindow, '501', '504'), 'currentUserOnly');
    // ps prints the nobody account's ID as -2 while something runs as nobody.
    assert.equal(guard('loginwindow', base64(loginwindow(501) + '   -2 dhcp6d\n'), '501', '504'),
                 'currentUserOnly');
    assert.equal(guard('loginwindow', base64(loginwindow(501) + '   -2 dhcp6d\n' + loginwindow(504)),
                       '501', '504'), 'targetPresent');
    assert.equal(guard('loginwindow', base64(loginwindow(501) + loginwindow(504)), '501', '504'),
                 'targetPresent');
    assert.equal(guard('loginwindow', base64('0 /sbin/launchd\n'), '501', '504'),
                 'currentUserMissing');
    assert.equal(guard('loginwindow', '-', '501', '504'), 'invalid');
    assert.equal(guard('loginwindow', base64(''), '501', '504'), 'invalid');
    assert.equal(guard('loginwindow', base64('not-a-uid /bin/sh\n'), '501', '504'), 'invalid');
});

const cleanWho = base64('owner console Dec 12 09:00\n');
const domain125 = base64('Could not print domain: 125: Domain does not support specified action');

// account(targetName, targetUID, whoStatus, whoOutput, launchctlStatus,
//         launchctlOutput, entries, ownerUID, psOutput)
const account = (...facts) => guard('account', 'test', '504', ...facts);
const proven125 = ['0', cleanWho, '125', domain125, cleanList, '501', cleanWindow];

test('125 plus all five independent readings proves logout', () => {
    assert.equal(account(...proven125), 'loggedOut');
});

test('stale Screen Sharing console entry in who and off-console SessionInfo are tolerated when loginwindow + launchctl prove logout', () => {
    const staleWho = base64('owner console Dec 13 00:24\ntest console Dec 13 00:26\n');
    const staleList = 'test/504/false;owner/501/true';
    assert.equal(account('0', staleWho, '125', domain125, cleanList, '501', cleanWindow), 'loggedOut');
    assert.equal(account('0', staleWho, '125', domain125, staleList, '0', cleanWindow), 'loggedOut');
    // Still refuses if target is on console, owns /dev/console, has a loginwindow, or has a live GUI domain
    assert.equal(account('0', staleWho, '125', domain125, 'test/504/true;owner/501/false', '501', cleanWindow), 'loggedIn');
    assert.equal(account('0', staleWho, '125', domain125, staleList, '504', cleanWindow), 'loggedIn');
    assert.equal(account('0', staleWho, '125', domain125, staleList, '0', base64(loginwindow(501) + loginwindow(504))), 'loggedIn');
    assert.equal(account('0', staleWho, '0', base64(''), staleList, '0', cleanWindow), 'loggedIn');
});

test('125 never allows when any independent reading is missing or unclear', () => {
    const cases = [
        ['1', cleanWho, '125', domain125, cleanList, '501', cleanWindow],
        ['-', '-', '125', domain125, cleanList, '501', cleanWindow],
        ['0', cleanWho, '125', domain125, '-', '501', cleanWindow],
        ['0', cleanWho, '125', domain125, 'owner/501/-', '501', cleanWindow],
        ['0', cleanWho, '125', domain125, cleanList, '-', cleanWindow],
        ['0', cleanWho, '125', domain125, cleanList, '502', cleanWindow],
        ['0', cleanWho, '125', domain125, cleanList, '501', '-'],
        ['0', cleanWho, '125', domain125, cleanList, '501', base64('0 /sbin/launchd\n')],
        ['0', cleanWho, '125', domain125, cleanList, '501', base64('garbage\n')],
    ];
    for (const facts of cases) {
        assert.equal(account(...facts), 'unknown', facts.join(' | '));
    }
});

test('permission denied and unknown launchctl results always refuse', () => {
    assert.equal(account('0', cleanWho, '1', base64('Operation not permitted'),
                         cleanList, '501', cleanWindow), 'unknown');
    assert.equal(account('0', cleanWho, '1', base64('Bootstrap failed: 5: Input/output error'),
                         cleanList, '501', cleanWindow), 'unknown');
    assert.equal(account('0', cleanWho, '-', '-', cleanList, '501', cleanWindow), 'unknown');
});

test('any positive evidence of the target session refuses even at 125', () => {
    assert.equal(account('0', base64('test ttys002 Dec 12 09:02\n'), '125', domain125,
                         cleanList, '501', cleanWindow), 'loggedIn');
    assert.equal(account('0', cleanWho, '125', domain125,
                         'owner/501/false;test/504/true', '501', cleanWindow), 'loggedIn');
    assert.equal(account('0', cleanWho, '125', domain125, cleanList, '501',
                         base64(loginwindow(501) + loginwindow(504))), 'loggedIn');
    assert.equal(account('0', cleanWho, '0', base64(''), cleanList, '501', cleanWindow),
                 'loggedIn');
});

test('a cleanly absent domain keeps the prior who rule', () => {
    const absent = base64('Could not find domain for gui/504');
    assert.equal(account('0', cleanWho, '113', absent, '-', '-', '-'), 'loggedOut');
    assert.equal(account('0', base64('test ttys002 Dec 12 09:02\n'), '113', absent, '-', '-', '-'),
                 'loggedIn');
    assert.equal(account('1', cleanWho, '113', absent, '-', '-', '-'), 'unknown');
});

// loginwindow's unified log: a session dictionary names the account that
// owned a PID, and LogoutComplete ends it. A line from the real live case:
// test's off-console session 88935 logged out at 16:10:36 while owner was on
// the console and /dev/console still belonged to test.
const sessionDictionary = (pid, uid, name) => [
    `2026-12-13 16:05:10.000000-0800 localhost loginwindow[${pid}]: buildSessionDictionary: final sessionDictionary {`,
    `    UserID = ${uid};`,
    `    UserLongName = ${name};`,
    `    UserName = ${name};`,
    `    SessionAgentPID = ${pid};`,
    `    HomeDirectoryPath = "/Users/${name}";`,
    '}',
].join('\n');
const logoutComplete = (pid) =>
    `2026-12-13 16:10:36.000000-0800 localhost loginwindow[${pid}]: ************* logout state: LogoutComplete`;
const liveLog = base64(sessionDictionary(88935, 504, 'test') + '\n' + logoutComplete(88935));
const liveWho = base64('owner console Dec 13 16:00\ntest console Dec 13 16:05\ntest console Dec 13 16:05\n');
const liveEntries = 'owner/501/true;test/504/false';

test('the live stale test session resolves from loginwindow\'s correlated logout', () => {
    assert.equal(account('0', liveWho, '125', domain125, liveEntries, '504', cleanWindow,
                         'true', 'owner', liveLog), 'loggedOut');
    // The same case with the stale SessionInfo entry already gone: the log
    // alone still classifies after macRDP relaunches and the PID is gone.
    assert.equal(account('0', cleanWho, '125', domain125, cleanList, '504', cleanWindow,
                         'true', 'owner', liveLog), 'loggedOut');
});

test('a target-owned /dev/console is never ignored without the logout record', () => {
    assert.equal(account('0', liveWho, '125', domain125, liveEntries, '504', cleanWindow,
                         'true', 'owner', '-'), 'loggedIn');
    assert.equal(account('0', cleanWho, '125', domain125, cleanList, '504', cleanWindow,
                         'true', 'owner', '-'), 'unknown');
});

test('a newer target login after LogoutComplete refuses', () => {
    const relogin = base64(sessionDictionary(88935, 504, 'test') + '\n' + logoutComplete(88935)
        + '\n' + sessionDictionary(90000, 504, 'test'));
    assert.equal(account('0', liveWho, '125', domain125, liveEntries, '504', cleanWindow,
                         'true', 'owner', relogin), 'loggedIn');
});

test('LogoutComplete for another account is not target evidence', () => {
    const other = base64(sessionDictionary(70000, 502, 'other') + '\n' + logoutComplete(70000));
    assert.equal(account('0', liveWho, '125', domain125, liveEntries, '504', cleanWindow,
                         'true', 'owner', other), 'loggedIn');
});

test('the target on console still refuses even with a logout record', () => {
    assert.equal(account('0', liveWho, '125', domain125, 'owner/501/true;test/504/true', '504',
                         cleanWindow, 'true', 'owner', liveLog), 'loggedIn');
});

test('CG must agree the current user is on console before the log can allow', () => {
    for (const [onConsole, name] of [['false', 'owner'], ['true', 'someone'], ['-', '-']]) {
        assert.equal(account('0', cleanWho, '125', domain125, cleanList, '504', cleanWindow,
                             onConsole, name, liveLog), 'unknown',
                     `${onConsole} ${name}`);
    }
});

test('an unrelated /dev/console owner refuses', () => {
    assert.equal(account('0', cleanWho, '125', domain125, cleanList, '502', cleanWindow,
                         'true', 'owner', liveLog), 'unknown');
});

test('loginwindow log parser correlates identity and logout by PID', () => {
    assert.equal(guard('lwlog', 'test', '504', liveLog), 'loggedOut');
    assert.equal(guard('lwlog', 'test', '504',
                       base64(sessionDictionary(88935, 504, 'test'))), 'loggedIn');
    assert.equal(guard('lwlog', 'test', '504',
                       base64(sessionDictionary(70000, 502, 'other') + '\n'
                              + logoutComplete(70000))), 'absent');
    // A recorded user ID is authoritative: the same name on another ID is not
    // the target.
    assert.equal(guard('lwlog', 'test', '504',
                       base64(sessionDictionary(88935, 502, 'test') + '\n'
                              + logoutComplete(88935))), 'absent');
    assert.equal(guard('lwlog', 'test', '504', '-'), 'invalid');
    assert.equal(guard('lwlog', 'test', '504',
                       base64('loginwindow[88935]: final sessionDictionary {\n    UserID = 504;\n')),
                 'invalid');
    assert.equal(guard('lwlog', 'test', '504',
                       base64(sessionDictionary(88935, 504, 'test') + '\n'
                              + sessionDictionary(88935, 502, 'other'))), 'invalid');
    assert.equal(guard('lwlog', 'test', '504',
                       base64(sessionDictionary(88935, 504, 'test')
                              .replace('SessionAgentPID = 88935;', 'SessionAgentPID = 467;'))),
                 'invalid');
});

test('only a fully proven console session and logged-out target proceeds', () => {
    assert.equal(guard('decide', 'onConsole', 'currentUser', 'false', 'loggedOut'),
                 'proceed');
});

test('a signed-in target is attached to, which never sends a size', () => {
    assert.equal(guard('decide', 'onConsole', 'currentUser', 'false', 'loggedIn'), 'attach');
    const open = functionSlice(mainSource, 'private func openViewer(username: String)');
    assert.match(open, /case \.attach:\s*let connectAnyway = isKept\(userID\) \|\| acceptMixedPicture\(username\)[\s\S]*?guard connectAnyway else \{\s*endConnecting\(\)[\s\S]*?return\s*\}\s*pendingDisplayConfiguration = \[\]/,
                 'a mixed picture needs a yes first, unless the helper kept the display');
    const finish = functionSlice(mainSource, 'private func finishProbe');
    assert.match(finish, /case \.attach:[^}]*guard displayConfiguration\.isEmpty else \{\s*endConnecting\(\)/,
                 'a sign-in after the first check must not skip the warning');
    assert.match(finish, /case \.attach: return "/, 'a size already chosen must not load after a sign-in');
});

test('every unknown or conflicting fact refuses', () => {
    const refusals = [
        ['unknown', 'currentUser', 'false', 'loggedOut'],
        ['offConsole', 'currentUser', 'false', 'loggedOut'],
        ['onConsole', 'unknown', 'false', 'loggedOut'],
        ['onConsole', 'anotherUser', 'false', 'loggedOut'],
        ['onConsole', 'currentUser', 'false', 'unknown'],
        ['onConsole', 'currentUser', 'true', 'loggedOut'],
        ['unknown', 'unknown', 'false', 'unknown'],
    ];
    for (const facts of refusals) {
        const result = guard('decide', ...facts);
        assert.match(result, /^refuse:/, `${facts.join(',')} must refuse`);
        assert.ok(result.length > 'refuse:'.length, 'refusal needs a reason');
    }
});

// ---------------------------------------------------------------------------
// Fixed-size request

test('only a single @1 request counts as a fixed size', () => {
    assert.equal(lock('fixed'), 'none');
    assert.equal(lock('fixed', '1920x1080@1'), '1920x1080');
    assert.equal(lock('fixed', '1280x720@1'), '1280x720');
    assert.equal(lock('fixed', '1920x1080@2'), 'none');
    assert.equal(lock('fixed', '1920x1080'), 'none');
    assert.equal(lock('fixed', '1280x720@1', '1920x1080@1'), 'none');
});

test('a single fixed request adds exactly one ardResolution item', () => {
    const items = lock('query', '1920x1080@1').split('\n');
    assert.deepEqual(items, ['ardResolution=1920x1080@1']);
});

// ---------------------------------------------------------------------------
// Username lock

function makeInput(value = '') {
    const listeners = new Map();
    return {
        value,
        readOnly: false,
        attributes: {},
        setAttribute(name, attributeValue) {
            this.attributes[name] = String(attributeValue);
        },
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(listener);
        },
        fire(type) {
            for (const listener of listeners.get(type) ?? []) listener();
        },
    };
}

function runLockScript(script, { search, input = null }) {
    let current = input;
    let observerCallback = null;
    let observer = null;
    const context = {
        URLSearchParams,
        window: { location: { search } },
        document: {
            getElementById: (id) => (id === 'noVNC_username_input' ? current : null),
            documentElement: {},
        },
        MutationObserver: class {
            constructor(callback) { observerCallback = callback; }
            observe() { observer = this; }
            disconnect() { this.disconnected = true; }
        },
    };
    vm.runInNewContext(script, context);
    return {
        get input() { return current; },
        appear(next) { current = next; observerCallback?.(); },
        get observer() { return observer; },
    };
}

const search = (resolution) => `?ardResolution=${encodeURIComponent(resolution)}`;

test('the lock is inert without an ardResolution request', () => {
    const input = makeInput('someone');
    const state = runLockScript(lock('lock', 'target', 'console'), {
        search: '?autoconnect=true', input,
    });
    assert.equal(state.input.value, 'someone');
    assert.equal(state.input.readOnly, false);
    assert.equal(state.input.attributes['aria-readonly'], undefined);
});

test('the lock pins an empty username field to the target', () => {
    const state = runLockScript(lock('lock', 'target', 'console'), {
        search: search('1920x1080@1'), input: makeInput(''),
    });
    assert.equal(state.input.value, 'target');
    assert.equal(state.input.readOnly, true);
    assert.equal(state.input.attributes['aria-readonly'], 'true');
});

test('typing the console account is reverted to the target', () => {
    const input = makeInput('ConSole');
    runLockScript(lock('lock', 'target', 'console'), {
        search: search('1920x1080@1'), input,
    });
    assert.equal(input.value, 'target');
    input.value = 'console';
    input.fire('input');
    assert.equal(input.value, 'target');
    input.value = 'other';
    input.fire('change');
    assert.equal(input.value, 'other');
});

test('a username field that appears later is locked by the observer', () => {
    const state = runLockScript(lock('lock', 'target', 'console'), {
        search: search('1920x1080@1'),
    });
    assert.ok(state.observer, 'observer must be installed while the field is missing');
    state.appear(makeInput('console'));
    assert.equal(state.input.value, 'target');
    assert.equal(state.input.readOnly, true);
    assert.equal(state.observer.disconnected, true);
});

test('quotes and backslashes in account names survive the generated script', () => {
    const backslash = String.fromCharCode(92);
    const username = `a"b${backslash}c'é`;
    const consoleName = `con"sole${backslash}`;
    const state = runLockScript(lock('lock', username, consoleName), {
        search: search('1920x1080@1'), input: makeInput(consoleName),
    });
    assert.equal(state.input.value, username);
});

// ---------------------------------------------------------------------------
// Wiring in the real sources

function functionSlice(source, signature) {
    const start = source.indexOf(signature);
    assert.notEqual(start, -1, `missing ${signature}`);
    const rest = source.slice(start);
    const next = rest.slice(1).search(/\n    (?:@objc )?(?:nonisolated )?(?:private )?(?:func|var|let) /);
    return next === -1 ? rest : rest.slice(0, next + 1);
}

test('main checks the account before the probe, after it, and when the page loads', () => {
    const open = functionSlice(mainSource, 'private func openViewer(username: String)');
    assert.match(open, /await displayDecision\(username: username, userID: userID\)[\s\S]*startProbe\(\)/);
    assert.match(open, /case \.proceed:\s*pendingDisplayConfiguration = requestedDisplays/);

    const finish = functionSlice(mainSource, 'private func finishProbe');
    assert.match(finish, /displayConfiguration = pendingDisplayConfiguration/);
    assert.match(finish, /await displayDecision\(username: username, userID: userID\)[\s\S]*startViewer\(\)/);
    assert.match(finish, /viewer\.fixedResolutionProblem =[\s\S]*await self\.displayDecision/);
    for (const source of [open, finish]) {
        assert.match(source, /case \.refuse\(let problem\):\s*endConnecting\(\)\s*status\.stringValue = problem\s*return/);
    }
});

test('macRDP never signs an account out', () => {
    const agentSource = fs.readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');
    for (const source of [mainSource, viewerSource, agentSource]) {
        assert.doesNotMatch(source, /bootout|aevtrlgo|to log out|NSAppleScript|LogoutShortcut|logOutAccount/);
    }
});

test('skip log scans only on decisive live session evidence, recheck after exit', () => {
    for (const pid of ['', '123 ']) {
        const current = '501 ' + pid + '/System/loginwindow\n';
        const live = current + '504 ' + pid + '/System/loginwindow\n';
        assert.equal(guard('scan','504','125',base64(live)), 'skip');
        assert.equal(guard('scan','504','125',base64(current)), 'scan');
        assert.equal(guard('scan','505','125',base64(live)), 'scan');
        assert.equal(guard('scan','501','125',base64(live + 'invalid')), 'scan');
    }
    assert.equal(guard('scan','504','125','-'), 'scan');
    assert.equal(guard('scan','504','live','-'), 'skip');
    assert.equal(mainSource.match(/FixedResolutionGuard\.needsLoginwindowLog\(/g).length, 1);
});

test('the production guard reads every independent evidence source', () => {
    const problem = functionSlice(mainSource, 'private func displayDecision');
    assert.match(problem, /\/usr\/bin\/who/);
    assert.match(problem, /\/bin\/launchctl/);
    assert.match(problem, /\/bin\/ps/);
    assert.match(problem, /consoleSessionEntries\(\)/);
    assert.match(problem, /consoleDeviceOwnerUID\(\)/);
    assert.match(problem, /whoStatus: who\?\.status/);
    assert.match(problem, /processTableOutput: processTable\?\.output/);
    assert.match(problem, /CGSessionCopyCurrentDictionary/);
    assert.match(problem, /currentSessionOnConsole: loginDone \? onConsole : nil/);
    assert.match(problem, /loginwindowLogOutput\(since:/);

    const log = functionSlice(mainSource, 'private func loginwindowLogOutput');
    assert.match(log, /\/usr\/bin\/log/);
    assert.match(log, /LogoutComplete/);
    assert.match(log, /final sessionDictionary/);
    assert.match(log, /readOnlyCommand/);
});

test('the console evidence is read without changing anything', () => {
    const entries = functionSlice(mainSource, 'private func consoleSessionEntries');
    assert.match(entries, /State:\/Users\/ConsoleUser/);
    assert.match(entries, /SCDynamicStoreCopyValue/);

    const owner = functionSlice(mainSource, 'private func consoleDeviceOwnerUID');
    assert.match(owner, /\/dev\/console/);
    assert.match(owner, /stat\(/);

    const command = functionSlice(mainSource, 'private func readOnlyCommand');
    assert.match(command, /process\.run\(\)/);
    assert.doesNotMatch(command, /launchctl|bootout/);
});

test('the viewer rechecks right before loading and fails through abort', () => {
    const show = functionSlice(viewerSource, 'private func show(port: UInt16) async -> Bool');
    assert.match(show, /configureFixedMode\(ExperimentalDisplayRequest\.singleFixedSize/);
    assert.match(show, /if experimentalRequest != nil \{\s*guard let fixedResolutionProblem else \{ return false \}[\s\S]*?Self\.startupCheckTimeout[\s\S]*?if let problem = await fixedResolutionProblem\(\)/);
    assert.match(show, /startupFailure = FixedResolutionError/);

    const abort = functionSlice(viewerSource, 'private func abort(');
    assert.match(abort, /startupFailure \?\? reason/);

    assert.match(viewerSource, /abort\("fixed-resolution-mismatch"/);
    assert.doesNotMatch(viewerSource, /logOutAccount/);
});

test('the username lock is injected with the target and console account', () => {
    const init = functionSlice(viewerSource, 'init(username: String, password: String? = nil, relay: Relay? = nil)');
    assert.match(init, /FixedResolutionLock\.script\(username: username,[\s\S]*?consoleUserName: NSUserName\(\)\)/);
});

test('both sources typecheck with the experimental flag', () => {
    const result = spawnSync('/usr/bin/swiftc',
                             ['-typecheck', '-D', 'RMACDP_EXPERIMENTAL',
                              'Sources/DesktopViewer.swift', 'Sources/main.swift'],
                             { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
});
