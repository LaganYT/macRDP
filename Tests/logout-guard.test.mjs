import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(new URL('../Sources/main.swift', import.meta.url), 'utf8');

function markedBlock(text, name) {
    const begin = text.indexOf(`// BEGIN ${name}`);
    const end = text.indexOf(`// END ${name}`);
    assert.notEqual(begin, -1, `missing // BEGIN ${name}`);
    assert.notEqual(end, -1, `missing // END ${name}`);
    assert.ok(end > begin, `// END ${name} precedes // BEGIN ${name}`);
    return text.slice(begin, end);
}

function swiftFunction(text, signature) {
    const start = text.indexOf(signature);
    assert.notEqual(start, -1, `missing ${signature}`);
    const brace = text.indexOf('{', start);
    assert.notEqual(brace, -1, `missing body for ${signature}`);
    let depth = 0;
    for (let index = brace; index < text.length; index += 1) {
        if (text[index] === '{') depth += 1;
        if (text[index] === '}') {
            depth -= 1;
            if (depth === 0) return text.slice(start, index + 1);
        }
    }
    assert.fail(`unterminated body for ${signature}`);
}

const guardBlock = markedBlock(source, 'fixed-resolution-guard');
const logoutBlock = markedBlock(source, 'logout-guard-core');

const harnessSource = `
import Foundation

${guardBlock}

${logoutBlock}

let args = Array(CommandLine.arguments.dropFirst())
guard let mode = args.first else { exit(64) }
switch mode {
case "precheck":
    let entries: [ConsoleSessionEntry]?
    switch args[1] {
    case "offConsoleTarget":
        entries = [
            ConsoleSessionEntry(userName: "test", userID: 504, onConsole: false),
            ConsoleSessionEntry(userName: "owner", userID: 501, onConsole: true),
        ]
    case "currentOnly":
        entries = [
            ConsoleSessionEntry(userName: "owner", userID: 501, onConsole: true),
        ]
    case "targetOnConsole":
        entries = [
            ConsoleSessionEntry(userName: "test", userID: 504, onConsole: true),
            ConsoleSessionEntry(userName: "owner", userID: 501, onConsole: false),
        ]
    case "otherOnConsole":
        entries = [
            ConsoleSessionEntry(userName: "other", userID: 502, onConsole: true),
            ConsoleSessionEntry(userName: "test", userID: 504, onConsole: false),
        ]
    case "twoOnConsole":
        entries = [
            ConsoleSessionEntry(userName: "owner", userID: 501, onConsole: true),
            ConsoleSessionEntry(userName: "test", userID: 504, onConsole: true),
        ]
    case "malformed":
        entries = [
            ConsoleSessionEntry(userName: "owner", userID: 501, onConsole: nil),
        ]
    default:
        entries = nil
    }
    let decision = LogoutGuard.precheck(
        targetUserID: uid_t(args[2])!, currentUserID: uid_t(args[3])!,
        consoleEntries: entries)
    switch decision {
    case .request: print("request")
    case .refuse(let message): print("refuse:" + message)
    }
case "argv":
    for argument in LogoutGuard.helperCommand(userName: args[1], userID: uid_t(args[2])!) {
        print(argument)
    }
case "adminArgv":
    if let cmd = LogoutGuard.adminPromptCommand(userName: args[1], userID: uid_t(args[2])!, invokerUserID: uid_t(args[3])!) {
        for argument in cmd { print(argument) }
    } else {
        print("nil")
    }
default:
    exit(64)
}
`;

let temporaryDirectory;
let harness;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-logout-swift-'));
    const sourcePath = path.join(temporaryDirectory, 'LogoutHarness.swift');
    harness = path.join(temporaryDirectory, 'LogoutHarness');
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
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}

function precheck(scenario, target, current) {
    return run('precheck', scenario, String(target), String(current));
}

// ---------------------------------------------------------------------------
// Precheck rules

test('a verified off-console target is requested even while present in SessionInfo', () => {
    assert.equal(precheck('offConsoleTarget', 504, 501), 'request');
    assert.equal(precheck('currentOnly', 504, 501), 'request');
});

test('root and the account running RmacDP are never requested', () => {
    assert.match(precheck('offConsoleTarget', 0, 501), /^refuse:.*root/);
    assert.match(precheck('offConsoleTarget', 501, 501), /^refuse:.*running it/);
});

test('the physical console account is never requested', () => {
    assert.match(precheck('targetOnConsole', 504, 501), /^refuse:.*physical display/);
});

test('unknown, malformed, or ambiguous console ownership refuses instead of guessing', () => {
    assert.match(precheck('nil', 504, 501), /^refuse:.*physical display/);
    assert.match(precheck('malformed', 504, 501), /^refuse:.*physical display/);
    assert.match(precheck('twoOnConsole', 504, 501), /^refuse:.*physical display/);
    assert.match(precheck('otherOnConsole', 504, 501), /^refuse:.*console session/);
});

test('the helper argv is exact, with no shell and no wildcard', () => {
    assert.deepEqual(run('argv', 'test', '504').split('\n'), [
        '/usr/bin/sudo',
        '-n',
        '/usr/local/libexec/rmacdp-logout',
        '--user',
        'test',
        '--uid',
        '504',
    ]);
});

// ---------------------------------------------------------------------------
// Wiring rules

test('main drives the viewer through onRequestClose and requestLogoutShortcut', () => {
    assert.match(source, /viewer\.onRequestClose = \{/);
    assert.match(source, /viewer\.requestLogoutShortcut \{/);
    assert.doesNotMatch(source, /didSendLogoutShortcut|sendImmediateLogoutShortcut|shouldSendLogoutOnClose/);
});

test('every logout path runs the positive-evidence guard before sending', () => {
    const begin = swiftFunction(source, 'private func beginLogout(');
    assert.match(begin, /LogoutCoordinator\.startDecision/);
    assert.match(begin, /viewer\.requestLogoutShortcut/);
    assert.ok(begin.indexOf('startDecision') < begin.indexOf('requestLogoutShortcut'),
              'the guard must decide before the shortcut is sent');

    const native = swiftFunction(source, 'private func requestNativeLogout(');
    assert.match(native, /LogoutCoordinator\.fallbackMatches/);
    assert.match(native, /LogoutCoordinator\.startDecision/);
    assert.ok(native.indexOf('fallbackMatches') < native.indexOf('process.run()'),
              'the fallback must re-verify the session before running');
    assert.doesNotMatch(native, /bootout|killall|pkill/);
});

test('the native request uses the macOS admin password prompt and never falls back to bootout', () => {
    const request = swiftFunction(source, 'private func requestNativeLogout(');
    assert.match(request, /LogoutGuard\.adminPromptCommand/);
    assert.doesNotMatch(request, /bootout|killall|pkill|logOutAccount/);

    const promptArgv = run('adminArgv', 'test', '504', '501').split('\n');
    assert.equal(promptArgv[0], '/usr/bin/osascript');
    assert.equal(promptArgv[1], '-e');
    assert.match(promptArgv[2], /with administrator privileges/);
    assert.match(promptArgv[2], /--user test --uid 504 --invoker 501/);
    assert.equal(run('adminArgv', 'test;rm', '504', '501'), 'nil');
});

test('closing or failing a viewer never starts a logout by itself', () => {
    const onCloseStart = source.indexOf('viewer.onClose = {');
    const onFailureStart = source.indexOf('viewer.onFailure = {');
    const startCall = source.indexOf('try viewer.start(', onFailureStart);
    assert.ok(onCloseStart !== -1 && onFailureStart > onCloseStart && startCall > onFailureStart);
    const onClose = source.slice(onCloseStart, onFailureStart);
    const onFailure = source.slice(onFailureStart, startCall);
    assert.doesNotMatch(onClose, /requestNativeLogout|logOutAccount/);
    assert.doesNotMatch(onFailure, /requestNativeLogout|logOutAccount/);
});

test('closing a viewer keeps the account signed in unless the user opts in', () => {
    assert.match(source, /object\(forKey: "logOutOnClose"\) as\? Bool \?\? false/);
    assert.match(source, /if !logsOutOnClose && state == \.ready \{/,
                 'the agent must be installable without automatic logout');
});

test('safety disconnects keep every account signed in', () => {
    assert.equal((source.match(/disconnectViewers\(loggingOut: false\)/g) || []).length, 3,
                 'display guards and memory pressure must not log out');
    assert.match(source,
                 /@objc private func disconnectViewer\(\) \{\s*disconnectViewers\(loggingOut: true\)/);
});

test('safety disconnect cancels pending logout attempts whose viewer already closed', () => {
    const disconnect = swiftFunction(source, 'private func disconnectViewers(');
    const start = disconnect.indexOf('if !loggingOut || !logsOutOnClose');
    const end = disconnect.indexOf('} else {', start);
    assert.ok(start !== -1 && end > start, 'missing opt-out/safety disconnect branch');
    const branch = disconnect.slice(start, end);
    assert.match(branch, /Set\(desktopViewers\.keys\)\.union\(logoutAttempts\.keys\)/);
    assert.ok(branch.indexOf('.union(logoutAttempts.keys)') <
              branch.indexOf('cancelLogoutTracking(for: userID)'),
              'pending attempts must be cancelled before closing viewers');

    const begin = swiftFunction(source, 'private func beginLogout(');
    const delayedStart = begin.indexOf('DispatchQueue.main.asyncAfter(deadline: .now() + 1.5)');
    const delayedEnd = begin.indexOf('viewer.requestLogoutShortcut', delayedStart);
    assert.ok(delayedStart !== -1 && delayedEnd > delayedStart, 'missing delayed helper logout');
    const delayed = begin.slice(delayedStart, delayedEnd);
    assert.match(delayed, /guard self\.logsOutOnClose else/);
    assert.match(delayed, /finishLogoutAttempt\(userID,/);
    assert.match(delayed, /optIn: self\.logsOutOnClose/);
});

test('logout is deduped per account and cancelled by a reopen', () => {
    const begin = swiftFunction(source, 'private func beginLogout(');
    assert.match(begin, /guard logoutRequests\.begin\(userID\) else \{ return \.alreadyInFlight \}/);
    assert.match(source, /cancelLogoutTracking\(for: userID\)/);
    assert.match(swiftFunction(source, 'private func finishLogoutAttempt('),
                 /logoutRequests\.end\(userID\)/);
});

test('completion is bounded and needs positive evidence beyond the loginwindow table', () => {
    assert.match(swiftFunction(source, 'private func watchLogoutCompletion('),
                 /LogoutCompletionTracker\(\)/);
    const verify = swiftFunction(source, 'private func verifyLogoutCompletion(');
    assert.match(verify, /LogoutCoordinator\.completion/);
    assert.match(verify, /case \.unconfirmed/);

    const terminate = swiftFunction(source, 'func applicationShouldTerminate(');
    assert.match(terminate, /\.terminateLater/);
    assert.match(terminate, /Timer\(timeInterval: terminationBound,/);
    assert.match(swiftFunction(source, 'private func maybeFinishTermination('),
                 /reply\(toApplicationShouldTerminate: true\)/);
});

test('quitting outlasts the admin prompt watchdog and the completion watch', () => {
    const terminate = swiftFunction(source, 'func applicationShouldTerminate(');
    assert.match(terminate,
                 /let terminationBound = TimeInterval\(120 \+ LogoutCompletionTracker\.defaultLimit \+ 30\)/);
    assert.match(terminate, /Timer\(timeInterval: terminationBound,/);
});

test('quitting with an already pending attempt waits instead of terminating now', () => {
    const terminate = swiftFunction(source, 'func applicationShouldTerminate(');
    assert.match(terminate,
                 /guard !desktopViewers\.isEmpty \|\| !logoutAttempts\.isEmpty else \{ return \.terminateNow \}/);
    assert.match(terminate,
                 /guard started \|\| !logoutAttempts\.isEmpty else \{ return \.terminateNow \}/);
    assert.ok(terminate.indexOf('!logoutAttempts.isEmpty') < terminate.indexOf('Timer('),
              'the pending-attempt check must gate the termination timer');
});

test('a pending logout reports that it is still waiting', () => {
    const verify = swiftFunction(source, 'private func verifyLogoutCompletion(');
    const pending = verify.indexOf('case .pending:');
    const confirmed = verify.indexOf('case .confirmed:');
    assert.ok(pending !== -1 && confirmed > pending, 'pending case must come before confirmed');
    const pendingBody = verify.slice(pending, confirmed);
    assert.match(pendingBody, /status\.stringValue = "Waiting for /);
    assert.match(pendingBody, /finish logging out/);
});

test('the native request surfaces Automation denial and uncertainty', () => {
    const native = swiftFunction(source, 'private func requestNativeLogout(');
    assert.match(native, /LogoutCoordinator\.nativeOutcome/);
    assert.match(native, /LogoutCoordinator\.nativeMessage/);
    assert.match(native, /process\.terminate\(\)/);
});

test('the Experimental source still typechecks', () => {
    const checked = spawnSync('/usr/bin/swiftc', [
        '-typecheck', '-D', 'RMACDP_EXPERIMENTAL',
        'Sources/DesktopViewer.swift', 'Sources/main.swift',
    ], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr);
});
