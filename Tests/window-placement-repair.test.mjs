import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

const src = readFileSync(new URL('../Sources/main.swift', import.meta.url), 'utf8');
const tool = readFileSync(new URL('../Sources/WindowRepair/main.swift', import.meta.url), 'utf8');
const block = tool.slice(tool.indexOf('enum WindowPlacementRepair'), tool.indexOf('\nexit('));

function runSwift(code) {
    const dir = mkdtempSync(join(tmpdir(), 'window-placement-'));
    try {
        writeFileSync(join(dir, 'main.swift'), code);
        execFileSync('swift', ['main.swift'], {cwd: dir, timeout: 60000});
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
}

test('repairs only placement that stays broken, a bounded number of times', () => {
    runSwift(String.raw`
import AppKit
${block}
func run(stuckAt: (Int) -> Bool, repairWorks: Bool = true) -> (repairs: [Int], ended: Int) {
    var time = 0, repairs: [Int] = []
    WindowPlacementRepair.watch(now: { TimeInterval(time) }, wait: { _ in time += 1 },
                                isStuck: { stuckAt(time) },
                                repair: { repairs.append(time); return repairWorks })
    return (repairs, time)
}
let healthy = run(stuckAt: { _ in false })
precondition(healthy.repairs.isEmpty && healthy.ended == 45)
let brief = run(stuckAt: { $0 == 5 })
precondition(brief.repairs.isEmpty, "a brief glitch must not flicker the screen")
var fixed = false
var time = 0, repairs: [Int] = []
WindowPlacementRepair.watch(now: { TimeInterval(time) }, wait: { _ in time += 1 },
                            isStuck: { time >= 16 && !fixed },
                            repair: { repairs.append(time); fixed = true; return true })
precondition(repairs == [17], "the display can go away 15 seconds after the viewer closes")
let hopeless = run(stuckAt: { _ in true })
precondition(hopeless.repairs.count == 2 && hopeless.ended < 15)
let refused = run(stuckAt: { _ in true }, repairWorks: false)
precondition(refused.repairs.count == 1)

typealias Mode = WindowPlacementRepair.Mode
func mode(_ w: Int, _ h: Int, _ scale: Int, _ hz: Double = 60) -> Mode {
    Mode(width: w, height: h, pixelWidth: w * scale, pixelHeight: h * scale, refreshRate: hz)
}
let current = mode(1710, 1112, 2)
let modes = [current, mode(1470, 918, 2), mode(1710, 1068, 1), mode(1710, 1068, 2, 47), mode(1710, 1068, 2)]
precondition(WindowPlacementRepair.closestMode(to: current, in: modes) == 4)
precondition(WindowPlacementRepair.closestMode(to: current, in: [current]) == nil)
`);
});

test('a window stuck anywhere but where it was asked to be counts', () => {
    runSwift(String.raw`
import AppKit
${block}
func misplaced(_ x: CGFloat, _ y: CGFloat) -> Bool {
    WindowPlacementRepair.isMisplaced(CGPoint(x: x, y: y), requested: CGPoint(x: 855, y: 556),
                                      height: 8, screenHeight: 1112)
}
precondition(!misplaced(855, 548) && !misplaced(856, 547.5))
precondition(misplaced(0, 0) && misplaced(825, 536))
`);
});

test('every way a viewer closes starts the repair', () => {
    const app = src.slice(src.indexOf('final class AppDelegate'), src.indexOf('enum WindowPlacementRepair'));
    const stops = app.match(/desktopViewers\.values \{ viewer\.stop\(\) \}\n\s*if !desktopViewers\.isEmpty \{ WindowPlacementRepair\.launch\(\) \}/g);
    assert.equal(stops?.length, 2, 'disconnecting all viewers and quitting');
    assert.match(app, /desktopViewers\.removeValue\(forKey: userID\) \{\s*viewer\.stop\(\)\s*WindowPlacementRepair\.launch\(\)/);
    assert.equal(app.match(/desktopViewers\.values \{ viewer\.stop\(\) \}/g).length, 2);
});

test('each check and repair runs in a new process', () => {
    // A process connected before the display went away sees no problem itself.
    const run = block.slice(block.indexOf('static func run(_ step'));
    const watcher = run.slice(run.indexOf('// Two repairs at once'));
    assert.match(watcher, /isStuck: \{ status\(of: checkArgument\) == stuckStatus \}/);
    assert.match(watcher, /status\(of: refreshArgument\) == 0/);
    assert.doesNotMatch(watcher, /placementIsStuck|refreshDisplayConfiguration|NSApplication/);
});

test('an account that signs out by itself is noticed once', () => {
    const watch = src.slice(src.indexOf('struct ViewedSessionWatch'), src.indexOf('#endif', src.indexOf('struct ViewedSessionWatch')));
    runSwift(String.raw`
import Foundation
struct ConsoleSessionEntry { var userID: uid_t? }
${watch}
var watch = ViewedSessionWatch()
let both = [ConsoleSessionEntry(userID: 501), ConsoleSessionEntry(userID: 502)]
let main = [ConsoleSessionEntry(userID: 501), ConsoleSessionEntry(userID: nil)]
precondition(watch.ended(viewed: [502], entries: main).isEmpty, "still signing in")
precondition(watch.ended(viewed: [502], entries: both).isEmpty)
precondition(watch.ended(viewed: [502], entries: nil).isEmpty, "an unreadable list proves nothing")
precondition(watch.ended(viewed: [502], entries: main) == [502])
precondition(watch.ended(viewed: [502], entries: main).isEmpty)
precondition(watch.ended(viewed: [502], entries: both).isEmpty)
precondition(watch.ended(viewed: [], entries: main).isEmpty, "a closed viewer is not our concern")
`);
    assert.match(src, /for userID in ended \{\s*self\.stopViewer\(for: userID\)/);
});
