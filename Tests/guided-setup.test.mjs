import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const main = readFileSync(new URL('../Sources/main.swift', import.meta.url), 'utf8');
test('setup guides only the next missing requirement and respects logout opt-out', () => {
    const source = main.split('// BEGIN guided-setup')[1].split('// END guided-setup')[0];
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-guide-'));
    try {
        const file = join(dir, 'main.swift');
        writeFileSync(file, source + `
func check(_ expected: SetupStep, _ runtime: Bool, _ trusted: Bool, _ shield: Bool,
           _ sharing: Bool?, _ account: Bool, _ logout: Bool) {
    precondition(SetupStep.next(runtime: runtime, trusted: trusted, shield: shield, sharing: sharing,
                                validAccount: account, needsLogout: logout) == expected)
}
check(.runtime, false, false, false, nil, false, true)
check(.accessibility, true, false, false, nil, false, true)
check(.restart, true, true, false, true, true, true)
check(.checking, true, true, true, nil, false, true)
check(.sharing, true, true, true, false, true, true)
check(.account, true, true, true, true, false, false)
check(.logout, true, true, true, true, true, true)
check(.ready, true, true, true, true, true, false)
`);
        execFileSync('swift', [file]);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});

test('guided setup rechecks the next action and leaves system approval to the user', () => {
    const action = main.split('private func continueSetup()')[1].split('private lazy var')[0];
    assert.match(action, /refreshLogoutSetup\(\)\s+guard selected == nextSetupStep, setupAction.isEnabled/);
    assert.match(action, /case .logout: showLogoutHelperHint\(\)/);
    assert.match(action, /case .sharing: openScreenSharingSettings\(\)/);
    assert.match(action, /case .accessibility: requestAccessibilityPermission\(\)/);
    assert.match(main, /needsLogout: logout != .ready/);
    assert.match(main, /setupAction.isEnabled = installingLogoutFor == nil && desktopViewers.isEmpty/);
});
