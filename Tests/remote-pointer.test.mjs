import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const agent = read('../Sources/LogoutAgent/main.swift');
const viewer = read('../Sources/DesktopViewer.swift');
const page = read('../Vendor/noVNC-ARD/ard.html');

test('the agent reports the pointer and the viewer accepts only a current, owned report', () => {
    const reporter = agent.slice(agent.indexOf('final class PointerReporter'),
                                 agent.indexOf('/// Closes regular user apps'));
    const report = viewer.slice(viewer.indexOf('// BEGIN remote-pointer-report'),
                                viewer.indexOf('// END remote-pointer-report'));
    const dir = mkdtempSync(join(tmpdir(), 'remote-pointer-'));
    try {
        writeFileSync(join(dir, 'main.swift'), String.raw`
import CoreGraphics
import Darwin
import Foundation
enum ReadinessReporter { static let directory = "." }
${reporter}
${report}
let uid = getuid(), path = "./pointer-\(uid)"
func read(_ now: Date = Date()) -> RemotePointerReport? { .read(uid: uid, directory: ".", now: now) }
let screen = [CGRect(x: 0, y: 0, width: 1920, height: 1080)]

FileManager.default.createFile(atPath: path, contents: Data("old".utf8))
let reporter = PointerReporter()
precondition(!FileManager.default.fileExists(atPath: path), "an old report must go")
reporter.publish(PointerReporter.record(pointer: CGPoint(x: 1234.6, y: 987), displays: screen))
precondition(read() == RemotePointerReport(x: 1234, y: 987, width: 1920, height: 1080))
reporter.publish(PointerReporter.record(pointer: CGPoint(x: 5, y: 7), displays: screen))
precondition(read() == RemotePointerReport(x: 5, y: 7, width: 1920, height: 1080), "a shorter position replaces the whole record")
precondition(read(Date().addingTimeInterval(60)) == nil, "a stopped agent must not be trusted")
precondition(RemotePointerReport.read(uid: uid + 1, directory: ".") == nil)

let two = PointerReporter.record(pointer: CGPoint(x: -100, y: 20),
    displays: screen + [CGRect(x: -1000, y: 0, width: 1000, height: 800)])!
precondition(RemotePointerReport.parse(two) == RemotePointerReport(x: 900, y: 20, width: 2920, height: 1080))
let outside = PointerReporter.record(pointer: CGPoint(x: 9999, y: -5), displays: screen)!
precondition(RemotePointerReport.parse(outside) == RemotePointerReport(x: 1919, y: 0, width: 1920, height: 1080))
precondition(PointerReporter.record(pointer: .zero, displays: []) == nil)

reporter.publish(nil)
precondition(!FileManager.default.fileExists(atPath: path), "no display, no report")
symlink("/etc/hosts", path)
precondition(read() == nil)
reporter.publish(PointerReporter.record(pointer: .zero, displays: screen))
precondition(read() == nil, "the agent must not write through a link")
for bad in ["", "1 2 3", "1 2 3 4 5", "a 2 3 4", "5 0 5 5", "-1 0 5 5", "0 0 0 0", "1);alert(1 2 3 4"] {
    precondition(RemotePointerReport.parse(bad) == nil, bad)
}
`);
        execFileSync('swift', ['main.swift'], {cwd: dir, timeout: 60000});
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});

test('the page scales a reported pointer to the picture', () => {
    const start = page.indexOf('window.__rmacdpSetRemotePointer = ');
    const end = page.indexOf('\n        };', start) + '\n        };'.length;
    let draws = 0;
    const rfb = {_fbWidth: 3840, _fbHeight: 2160, _ardDrawRemotePointer() { draws++; }};
    const context = vm.createContext({window: {}, UI: {rfb}});
    vm.runInContext(page.slice(start, end), context);
    const set = context.window.__rmacdpSetRemotePointer;
    assert.equal(set(960, 540, 1920, 1080), true);
    assert.deepEqual({...rfb._ardRemotePointerPos}, {x: 1920, y: 1080});
    assert.equal(set(10, 10, 4000, 1080), false, 'one of several displays is on screen');
    assert.deepEqual({...rfb._ardRemotePointerPos}, {x: 1920, y: 1080});
    assert.equal(draws, 1);
    context.UI.rfb = null;
    assert.equal(set(1, 1, 1920, 1080), false);
});
