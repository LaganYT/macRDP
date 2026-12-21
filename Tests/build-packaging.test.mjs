// Offline tests for viewer packaging and shared signing.
//
// The real build scripts run in a scratch copy of the repository. swiftc and
// codesign are stubs, so nothing is compiled or signed for real, and no app
// bundle outside the scratch directory is written.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));
const identities = [
    'Developer ID Application: Example Corp (TEAM1)',
    'Apple Development: Other Person (TEAM2)',
];

let root;
let copy;
let bin;
let home;
let codesignLog;
let swiftcLog;

function writeExecutable(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    fs.chmodSync(file, 0o755);
}

function agentExecutable(directory = copy) {
    return path.join(directory, 'RmacDP Logout Agent.app', 'Contents', 'MacOS', 'RmacDP Logout Agent');
}

function createAgent() {
    fs.rmSync(path.join(copy, 'RmacDP Logout Agent.app'), { recursive: true, force: true });
    writeExecutable(agentExecutable(), '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(path.join(copy, 'RmacDP Logout Agent.app', 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.rmacdp.logout-agent</string>
<key>CFBundleExecutable</key><string>RmacDP Logout Agent</string>
</dict></plist>
`);
}

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readLog(file) {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function resetLogs() {
    fs.rmSync(codesignLog, { force: true });
    fs.rmSync(swiftcLog, { force: true });
}

function run(script, arguments_ = [], extraEnvironment = {}) {
    if (script === 'build-experimental.sh') arguments_ = ['--system-node', ...arguments_];
    const environment = {
        ...process.env,
        HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        RMACDP_SWIFTC: path.join(bin, 'swiftc'),
        RMACDP_CODESIGN: path.join(bin, 'codesign'),
        CODESIGN_LOG: codesignLog,
        SWIFTC_LOG: swiftcLog,
    };
    delete environment.RMACDP_SIGN_IDENTITY;
    delete environment.RMACDP_SIGNING_CONFIG;
    delete environment.XDG_CONFIG_HOME;
    Object.assign(environment, extraEnvironment);
    return spawnSync('/bin/bash', [path.join(copy, script), ...arguments_], {
        cwd: copy,
        encoding: 'utf8',
        env: environment,
    });
}

before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-build-packaging-'));
    copy = path.join(root, 'repo');
    bin = path.join(root, 'bin');
    home = path.join(root, 'home');
    codesignLog = path.join(root, 'codesign.log');
    swiftcLog = path.join(root, 'swiftc.log');
    fs.mkdirSync(copy, { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    for (const file of ['build-app.sh', 'build-experimental.sh', 'build-logout-agent.sh', 'signing-identity.sh']) {
        fs.copyFileSync(path.join(repository, file), path.join(copy, file));
        fs.chmodSync(path.join(copy, file), 0o755);
    }

    fs.mkdirSync(path.join(copy, 'Sources'), { recursive: true });
    fs.copyFileSync(path.join(repository, 'Sources', 'Info.plist'),
                    path.join(copy, 'Sources', 'Info.plist'));
    for (const file of ['DesktopViewer.swift', 'main.swift', 'remote-clicker.js', 'viewer-relay.mjs']) {
        fs.writeFileSync(path.join(copy, 'Sources', file), `// scratch ${file}\n`);
    }
    fs.cpSync(path.join(repository, 'Sources', 'Icons'), path.join(copy, 'Sources', 'Icons'), {recursive: true});
    fs.mkdirSync(path.join(copy, 'Sources', 'LogoutAgent'), { recursive: true });
    fs.writeFileSync(path.join(copy, 'Sources', 'LogoutAgent', 'main.swift'), '// scratch agent\n');
    fs.mkdirSync(path.join(copy, 'Sources', 'WindowRepair'), { recursive: true });
    fs.writeFileSync(path.join(copy, 'Sources', 'WindowRepair', 'main.swift'), '// scratch repair\n');
    writeExecutable(path.join(copy, 'install-logout-helper.sh'),
                    '#!/bin/sh\n# bundled installer marker\nexit 0\n');
    writeExecutable(path.join(copy, 'Sources', 'rmacdp-logout'),
                    '#!/bin/sh\n# bundled helper marker\nexit 0\n');
    fs.mkdirSync(path.join(copy, 'Vendor', 'noVNC-ARD'), { recursive: true });
    fs.writeFileSync(path.join(copy, 'Vendor', 'noVNC-ARD', 'README.md'), 'scratch vendor\n');

    createAgent();

    writeExecutable(path.join(bin, 'swiftc'), `#!/bin/bash
out=
previous=
for argument in "$@"; do
    if [ "$previous" = "-o" ]; then out=$argument; fi
    previous=$argument
done
printf '%s\\n' "$*" >>"$SWIFTC_LOG"
[ -n "$out" ] || exit 1
mkdir -p "$(dirname "$out")"
printf '#!/bin/sh\\nexit 0\\n' >"$out"
chmod 755 "$out"
`);

    writeExecutable(path.join(bin, 'codesign'), `#!/bin/bash
printf '%s\\n' "$*" >>"$CODESIGN_LOG"
case " $* " in
    *" -dv "*) printf 'Identifier=local.rmacdp.experimental\\n' ;;
esac
exit 0
`);

    writeExecutable(path.join(bin, 'security'), `#!/bin/sh
if [ "$1" = find-identity ]; then
    cat <<'LIST'
  1) 1111111111111111111111111111111111111111 "${identities[0]}"
  2) 2222222222222222222222222222222222222222 "${identities[1]}"
     2 valid identities found
LIST
    exit 0
fi
exit 1
`);
});

after(() => {
    if (root) {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('the viewer bundles the logout setup and leaves the independent agent alone', () => {
    resetLogs();
    createAgent();
    const originalHash = sha256(agentExecutable());
    const originalMtime = fs.statSync(agentExecutable()).mtimeMs;

    const result = run('build-experimental.sh');
    assert.equal(result.status, 0, result.stderr);

    const built = path.join(copy, 'dist', 'RmacDP.app');
    for (const icon of ['RmacDPDark.icns', 'RmacDPLight.icns']) {
        assert.equal(sha256(path.join(built, 'Contents', 'Resources', icon)),
                     sha256(path.join(repository, 'Sources', 'Icons', icon)));
    }
    const bundledAgent = agentExecutable(path.join(built, 'Contents', 'Helpers'));
    assert.equal(sha256(bundledAgent), originalHash);
    assert.equal(sha256(agentExecutable()), originalHash);
    assert.equal(fs.statSync(agentExecutable()).mtimeMs, originalMtime);
    assert.ok(!readLog(swiftcLog).includes('LogoutAgent/main.swift'),
              'a viewer rebuild must not recompile the independent logout agent');

    const repair = path.join(built, 'Contents', 'Helpers', 'rmacdp-window-repair');
    assert.ok(fs.statSync(repair).mode & 0o111, 'the window repair tool is bundled');
    assert.match(readLog(codesignLog), /--identifier local\.rmacdp\.window-repair/);

    const setup = path.join(built, 'Contents', 'Resources', 'LogoutSetup');
    assert.equal(fs.readFileSync(path.join(setup, 'install-logout-helper.sh'), 'utf8'),
                 fs.readFileSync(path.join(copy, 'install-logout-helper.sh'), 'utf8'));
    assert.equal(fs.readFileSync(path.join(setup, 'Sources', 'rmacdp-logout'), 'utf8'),
                 fs.readFileSync(path.join(copy, 'Sources', 'rmacdp-logout'), 'utf8'));
    assert.ok(fs.statSync(path.join(setup, 'install-logout-helper.sh')).mode & 0o111);
    assert.ok(fs.statSync(path.join(setup, 'Sources', 'rmacdp-logout')).mode & 0o111);

    const installerSource = fs.readFileSync(path.join(repository, 'install-logout-helper.sh'), 'utf8');
    assert.ok(installerSource.includes('helper_source=$repo_dir/Sources/rmacdp-logout'),
              'the bundled layout must match the installer source resolution');

    assert.match(readLog(codesignLog), /--sign - /, 'unconfigured builds stay ad-hoc');
});

test('a missing agent is built once and bundled', () => {
    resetLogs();
    fs.rmSync(path.join(copy, 'RmacDP Logout Agent.app'), { recursive: true, force: true });

    const result = run('build-experimental.sh');
    assert.equal(result.status, 0, result.stderr);
    assert.match(readLog(swiftcLog), /LogoutAgent\/main\.swift/);
    assert.ok(fs.existsSync(agentExecutable()));
    assert.ok(fs.existsSync(agentExecutable(path.join(copy, 'dist', 'RmacDP.app', 'Contents', 'Helpers'))));
});

test('a stale agent stops the viewer build instead of being rebuilt', () => {
    resetLogs();
    createAgent();
    const source = path.join(copy, 'Sources', 'LogoutAgent', 'main.swift');
    const original = fs.statSync(source);
    const hash = sha256(agentExecutable());
    try {
        const future = new Date(Date.now() + 60_000);
        fs.utimesSync(source, future, future);
        const result = run('build-experimental.sh');
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /build-logout-agent\.sh/);
        assert.equal(sha256(agentExecutable()), hash);
        assert.equal(readLog(swiftcLog), '');
    } finally {
        fs.utimesSync(source, original.atime, original.mtime);
    }
});

test('an explicit identity reaches the viewer and the agent', () => {
    resetLogs();
    createAgent();
    const viewer = run('build-experimental.sh', [], { RMACDP_SIGN_IDENTITY: identities[0] });
    assert.equal(viewer.status, 0, viewer.stderr);
    const agent = run('build-logout-agent.sh', [], { RMACDP_SIGN_IDENTITY: identities[0] });
    assert.equal(agent.status, 0, agent.stderr);

    const log = readLog(codesignLog);
    assert.match(log, /--sign Developer ID Application: Example Corp \(TEAM1\)/);
    assert.doesNotMatch(log, /--sign - /);
});

test('a saved identity is used when the environment is silent', () => {
    resetLogs();
    createAgent();
    const config = path.join(root, 'saved-identity');
    const saved = run('signing-identity.sh', ['save', identities[1]],
                      { RMACDP_SIGNING_CONFIG: config });
    assert.equal(saved.status, 0, saved.stderr);

    const viewer = run('build-experimental.sh', [], { RMACDP_SIGNING_CONFIG: config });
    assert.equal(viewer.status, 0, viewer.stderr);
    assert.match(readLog(codesignLog), /--sign Apple Development: Other Person \(TEAM2\)/);
});

test('an invalid identity stops the build before the app is replaced', () => {
    resetLogs();
    const built = path.join(copy, 'dist', 'RmacDP.app');
    const marker = path.join(built, 'Contents', 'Resources', 'marker.txt');
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, 'previous build\n');

    const result = run('build-experimental.sh', [], { RMACDP_SIGN_IDENTITY: 'No Such Identity' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not a valid code-signing identity/);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'previous build\n');
    assert.equal(readLog(codesignLog), '');
});
