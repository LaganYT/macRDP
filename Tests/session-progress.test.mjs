import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = name => readFileSync(new URL('../Sources/' + name + '.swift', import.meta.url), 'utf8');
const main = source('main'), viewer = source('DesktopViewer');
function between(s, a, b) {
    const i = s.indexOf(a), j = s.indexOf(b, i + a.length);
    assert.ok(i >= 0 && j > i, a);
    return s.slice(i, j);
}

test('real AppKit progress view lays out, yields to login dialogs and clears on pixels or failure', () => {
    const overlay = between(viewer, 'final class SessionProgressView', '\n#endif');
    const logic = between(viewer, 'private enum ConnectionPhase', '    /// Bumped whenever');
    const swift = `
import AppKit
${overlay}
final class Harness {
    let window = NSWindow(contentRect: NSRect(x:0,y:0,width:520,height:360),
                          styleMask: [.titled], backing:.buffered, defer:false)
    var targetAccount = "test", stopped = false, frameSeen = false
    ${logic}
    func run() {
        let parent = window.contentView!
        let overlay = sessionProgress
        var actions = 0
        overlay.show(in: parent, title:"Connecting · test", message:"Checking settings…",
                     buttonTitle:"Cancel") { actions += 1 }
        parent.layoutSubtreeIfNeeded()
        precondition(overlay.frame == parent.bounds)
        func descendants(_ v: NSView) -> [NSView] { v.subviews.flatMap { [$0] + descendants($0) } }
        let children = descendants(overlay)
        let button = children.compactMap { $0 as? NSButton }.first!
        let labels = children.compactMap { $0 as? NSTextField }
        let title = labels.first { $0.stringValue == "Connecting · test" }!
        let spinner = children.first { $0 is NSProgressIndicator }!
        let icon = children.first { $0 is NSImageView }!
        func checkAlignment() {
            parent.layoutSubtreeIfNeeded()
            func box(_ v: NSView) -> NSRect { v.convert(v.bounds, to: overlay) }
            for view in [icon, button] + labels where !view.isHidden {
                guard box(view).width > 0, abs(box(view).midX - overlay.bounds.midX) <= 1 else {
                    print("Off center", title.stringValue, box(view), overlay.bounds)
                    exit(1)
                }
            }
            precondition(box(spinner).minX >= 0 && box(spinner).maxX < box(title).minX)
            precondition(abs(box(spinner).midY - box(title).midY) <= 1)
        }
        checkAlignment()
        precondition(button.title == "Cancel" && button.frame.width > 0)
        precondition(overlay.bounds.contains(button.convert(button.bounds, to:overlay)))
        button.performClick(nil)
        precondition(actions == 1)
        connectionPhase = .connecting
        checkAlignment()
        precondition(!overlay.isHidden && button.isHidden)
        waitingForUser = true
        precondition(overlay.isHidden)
        waitingForUser = false
        connectionPhase = .connected
        checkAlignment()
        precondition(!overlay.isHidden)
        frameSeen = true
        refreshSessionProgress()
        precondition(overlay.isHidden)
        frameSeen = false
        connectionPhase = .reconnecting
        checkAlignment()
        precondition(!overlay.isHidden)
        connectionPhase = .disconnected
        precondition(overlay.isHidden)
        overlay.show(in:parent, title:"Still working · test", message:"Waiting for macOS…",
                     buttonTitle:"Hide") { actions += 10 }
        precondition(!button.isHidden && button.title == "Hide")
        checkAlignment()
        button.performClick(nil)
        precondition(actions == 11)
        overlay.show(in:parent, title:"Signing in · " + String(repeating:"w", count:50), message:"Waiting…")
        checkAlignment()
        overlay.hide()
        button.performClick(nil)
        precondition(actions == 11 && overlay.isHidden)
    }
}
_ = NSApplication.shared
Harness().run()
`;
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-session-'));
    try {
        writeFileSync(join(dir, 'main.swift'), swift);
        execFileSync('swiftc', ['-D','RMACDP_EXPERIMENTAL','main.swift','-o','progress'], {cwd:dir});
        execFileSync(join(dir,'progress'), [], {timeout:15000});
    } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('cancel invalidates checks before probe and startup and never closes apps', () => {
    const cancel = between(main, 'private func connecting(', 'private func endConnecting');
    assert.match(cancel,/connectionTicket = UUID\(\)[\s\S]*pending\?\.cancel\(\)[\s\S]*stopViewer/);
    assert.doesNotMatch(cancel, /closeApps|CloseAppsRequest/);
    const open = main.slice(main.indexOf('private func openViewer(username:'));
    assert.equal(open.match(/guard ticket == (?:self\.)?connectionTicket/g)?.length,4);
    assert.match(main,/nonisolated private func displayDecision\(.*async/);
    assert.match(viewer,/await fixedResolutionProblem\(\)[\s\S]*guard !stopped, !startupSettled[\s\S]*webView\.load/);
});
