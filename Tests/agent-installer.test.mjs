// Offline tests for the background agent installer.
//
// The `agent-installer-core` block is extracted from
// install-agent.sh and driven through tiny /bin/sh harnesses. The
// LaunchAgent plist is validated with plutil. Source checks cover the stable
// agent copy, the per-user LaunchAgent location, and the refusal to force a
// start into a running GUI.
//
// Nothing is installed, no privileges are requested, no account is read, and
// no launchd job is loaded or started.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const installerSource = fs.readFileSync(
    new URL('../install-agent.sh', import.meta.url), 'utf8');

function markedBlock(source, name) {
    const begin = source.indexOf(`# BEGIN ${name}`);
    const end = source.indexOf(`# END ${name}`);
    assert.notEqual(begin, -1, `missing # BEGIN ${name}`);
    assert.notEqual(end, -1, `missing # END ${name}`);
    assert.ok(end > begin, `# END ${name} precedes # BEGIN ${name}`);
    return source.slice(begin, end);
}

const core = markedBlock(installerSource, 'agent-installer-core');
let temporaryDirectory;
let drivers;

function shellDriver(name, body) {
    const file = path.join(temporaryDirectory, `${name}.sh`);
    fs.writeFileSync(file, `#!/bin/sh\n${core}\n${body}\n`);
    return file;
}

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-logout-agent-installer-'));
    drivers = {
        mode: shellDriver('mode',
            'if rmacdp_arguments_valid "$@"; then printf "valid\\n"; else printf "usage\\n"; fi'),
        target: shellDriver('target',
            'if rmacdp_agent_target_allowed "$@"; then printf "allowed\\n"; else printf "refused\\n"; fi'),
        launcherPath: shellDriver('launcher-path', 'rmacdp_launch_agent_path "$1"'),
        plist: shellDriver('plist', 'rmacdp_launch_agent_plist "$1"'),
        fileName: shellDriver('file-name',
            'if rmacdp_is_plain_file_name "$1"; then printf "valid\\n"; else printf "invalid\\n"; fi'),
        legacy: shellDriver('legacy',
            'if rmacdp_is_legacy_agent_plist "$@"; then printf "legacy\\n"; else printf "current\\n"; fi'),
        invoker: shellDriver('invoker',
            'if value=$(rmacdp_invoker "$@"); then printf "%s\\n" "$value"; else printf "invalid\\n"; fi'),
    };
});

after(() => {
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

function runShell(driverPath, arguments_ = []) {
    const result = spawnSync('/bin/sh', [driverPath, ...arguments_], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.replace(/\n$/, '');
}

// ---------------------------------------------------------------------------
// Argument parsing and target rules

test('the installer takes an account and an app, and only --invoker after them', () => {
    const app = '/Applications/RmacDP Logout Agent.app';
    assert.equal(runShell(drivers.mode, ['test', app]), 'valid');
    assert.equal(runShell(drivers.mode, ['test', app, '--invoker', 'owner']), 'valid');
    for (const bad of [[], ['test'], ['test', app, '--invoker'], ['test', app, '--wrong', 'owner'],
                       ['test', app, '--invoker', 'owner', 'extra']]) {
        assert.equal(runShell(drivers.mode, bad), 'usage');
    }
});

test('the invoker comes from sudo, or from --invoker only without sudo', () => {
    assert.equal(runShell(drivers.invoker, ['owner', '']), 'owner');
    assert.equal(runShell(drivers.invoker, ['owner', 'owner']), 'owner');
    assert.equal(runShell(drivers.invoker, ['owner', 'test']), 'invalid');
    assert.equal(runShell(drivers.invoker, ['', 'test']), 'test');
    assert.equal(runShell(drivers.invoker, ['', '']), 'invalid');
});

test('only the exact obsolete viewer logout job is treated as legacy', () => {
    const label = 'local.rmacdp.logout-agent';
    assert.equal(runShell(drivers.legacy,
        [label, '/Applications/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental',
         '--logout-agent']), 'legacy');
    assert.equal(runShell(drivers.legacy,
        [label, '/Applications/RmacDP.app/Contents/MacOS/RmacDP', '--logout-agent']), 'legacy');
    assert.equal(runShell(drivers.legacy,
        [label, '/usr/local/libexec/rmacdp-logout-agent/RmacDP Logout Agent.app/Contents/MacOS/RmacDP Logout Agent',
         '--logout-agent']), 'current');
    assert.equal(runShell(drivers.legacy,
        [label, '/Applications/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental',
         '--resolution-agent']), 'current');
    assert.equal(runShell(drivers.legacy,
        ['local.other', '/Applications/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental',
         '--logout-agent']), 'current');
});

test('the agent target cannot be root or the installing account', () => {
    assert.equal(runShell(drivers.target, ['test', 'owner']), 'allowed');
    assert.equal(runShell(drivers.target, ['root', 'owner']), 'refused');
    assert.equal(runShell(drivers.target, ['owner', 'owner']), 'refused');
    assert.equal(runShell(drivers.target, ['', 'owner']), 'refused');
});

test('a bundle executable name may contain spaces but not a path', () => {
    assert.equal(runShell(drivers.fileName, ['RmacDP Experimental']), 'valid');
    assert.equal(runShell(drivers.fileName, ['RmacDP']), 'valid');
    assert.equal(runShell(drivers.fileName, ['../RmacDP']), 'invalid');
    assert.equal(runShell(drivers.fileName, ['-oops']), 'invalid');
    assert.equal(runShell(drivers.fileName, ['']), 'invalid');
});

// ---------------------------------------------------------------------------
// LaunchAgent shape

test('the LaunchAgent lives in the target account launch agents directory', () => {
    assert.equal(runShell(drivers.launcherPath, ['/Users/test']),
                 '/Users/test/Library/LaunchAgents/local.rmacdp.logout-agent.plist');
});

test('the LaunchAgent runs the stable agent copy in Aqua without forcing a start', () => {
    const agentPath = '/usr/local/libexec/rmacdp-logout-agent/rmacdp-logout-agent';
    const plist = runShell(drivers.plist, [agentPath]);
    const plistPath = path.join(temporaryDirectory, 'launch-agent.plist');
    fs.writeFileSync(plistPath, `${plist}\n`);

    const lint = spawnSync('/usr/bin/plutil', ['-lint', plistPath], { encoding: 'utf8' });
    assert.equal(lint.status, 0, lint.stderr);

    assert.match(plist, /<string>local\.rmacdp\.logout-agent<\/string>/);
    assert.ok(plist.includes(`<string>${agentPath}</string>`));
    assert.match(plist, /<string>--logout-agent<\/string>/);
    assert.match(plist, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<false\/>/);
    assert.doesNotMatch(plist, /RmacDP Experimental\.app/,
                        'the agent must not run from the viewer bundle');
});

// ---------------------------------------------------------------------------
// Source rules

test('the installer stores root-owned requests outside the user-owned Shared directory', () => {
    assert.ok(installerSource.includes("request_dir='/Library/Application Support/RmacDP'"));
    assert.ok(installerSource.includes('ack_dir="$request_dir/acks"'));
    assert.doesNotMatch(installerSource.replace(/^old_viewer=.*$/m, ''), /\/Users\/Shared/);
    assert.deepEqual(installerSource.match(/.*\bchown\b.*/g)?.map(x => x.trim()), [
        '/usr/sbin/chown root:wheel "$temporary_marker"',
        '/usr/sbin/chown -Rh root:wheel "$staged"',
        '/usr/sbin/chown root:wheel "$legacy_backup"',
    ]);
});

test('the installer copies the agent once to a stable root-owned location', () => {
    assert.ok(installerSource.includes('rmacdp_agent_dir=/usr/local/libexec/rmacdp-logout-agent'));
    assert.ok(installerSource.includes('cmp -s "$app_executable" "$rmacdp_agent_path"'));
    assert.ok(installerSource.includes('ditto --noacl "$app_path" "$staged"'));
    assert.ok(installerSource.includes('codesign --verify --deep --strict "$staged"'));
    assert.ok(installerSource.includes('mv "$staged" "$rmacdp_agent_bundle"'));
});

test('the installer writes a target-owned LaunchAgent and never forces it to start', () => {
    assert.ok(installerSource.includes('launch_agents_dir=$library_dir/LaunchAgents'));
    assert.ok(installerSource.includes(
        '/usr/bin/sudo -u "$target_name" /usr/bin/install -m 0644 "$temporary_plist" "$plist_path"'));
    assert.doesNotMatch(installerSource, /install -o "\$target_name"/);
    assert.match(installerSource, /plutil -lint/);
    assert.deepEqual(installerSource.match(/.*launchctl.*/g), [
        '    if /bin/launchctl print "gui/$1/$rmacdp_launch_agent_label" >/dev/null 2>&1; then',
    ]);
    assert.doesNotMatch(installerSource, /\/Library\/LaunchDaemons/);
    assert.ok(installerSource.includes('It was not started in the current session.'));
});

test('shared agent replacement checks loaded jobs, including other accounts, without starting them', () => {
    const dir = fs.mkdtempSync(path.join(temporaryDirectory, 'jobs-'));
    fs.writeFileSync(path.join(dir, 'installed-502'), '502');
    const script = core.replace('/bin/launchctl print', 'probe print') + `
        set -eu
        probe() { case "$2" in gui/501/*) return "$first";; *) return "$second";; esac; }
        id() { echo "$2"; }
        die() { echo "$1" >&2; exit 1; }
        request_dir=$1; target_uid=501; first=$2; second=$3
        rmacdp_agent_bundle="$request_dir/agent"
        rmacdp_check_replacement
    `;
    const check = (a,b) => spawnSync('/bin/sh', ['-c', script, 'guard', dir, String(a), String(b)], {encoding:'utf8'});
    assert.equal(check(0,0).status, 0, 'fresh install');
    fs.mkdirSync(path.join(dir, 'agent'));
    assert.equal(check(112,113).status, 0, 'no domain or service');
    assert.equal(check(125,112).status, 0, 'signed-out gui domain returns 125 on macOS 26+');
    assert.match(check(0,112).stderr, /501 is still signed in[^]*restart this Mac/);
    assert.match(check(113,0).stderr, /502 is still signed in/);
    for (const code of [1,127]) {
        assert.match(check(code,112).stderr, /Could not check/);
    }
    assert.ok(installerSource.indexOf('if ! rmacdp_agent_current') < installerSource.indexOf('install -d -o root'));
    assert.match(installerSource, /rmacdp_check_replacement\s+if \[ -e "\$rmacdp_agent_bundle"/);
});

test('the installer verifies the dedicated agent bundle before copying anything', () => {
    assert.match(installerSource, /local\.rmacdp\.logout-agent/);
    assert.match(installerSource, /CFBundleExecutable/);
    assert.ok(installerSource.includes('Contents/MacOS/RmacDP Logout Agent'));
    assert.ok(!installerSource.replace(/^old_label=.*$/m, '').includes('local.rmacdp.experimental'));
    assert.match(installerSource, /codesign --verify --deep --strict/);
    assert.match(installerSource, /target_home=\$\(\/usr\/bin\/dscl/);
    assert.match(installerSource, /target_home.*owned by \$target_name|is not owned by \$target_name/);
});

test('the installer records who may close apps, then removes the old sign-out helper', () => {
    assert.ok(installerSource.includes('rmacdp_write_record "$request_dir/controller-$target_uid" "$resolved_sudo_uid"'));
    assert.ok(installerSource.includes('rmacdp_write_record "$request_dir/installed-$target_uid" "$target_uid"'));
    assert.deepEqual(installerSource.match(/^rmacdp_remove_old_file .*$/gm), [
        'rmacdp_remove_old_file "$old_sudoers_path"',
        'rmacdp_remove_old_file "$old_helper_path"',
        'rmacdp_remove_old_file "$request_dir/logout-request-$target_uid"',
    ]);
    assert.doesNotMatch(installerSource, /NOPASSWD|visudo/);

    const dir = fs.mkdtempSync(path.join(temporaryDirectory, 'records-'));
    fs.symlinkSync('/etc/hosts', path.join(dir, 'linked'));
    fs.writeFileSync(path.join(dir, 'old'), 'x');
    const script = core.replace('/usr/sbin/chown', ':') + `
        set -eu
        die() { echo "$1" >&2; exit 1; }
        request_dir=$1
        rmacdp_write_record "$1/controller-502" 501
        rmacdp_remove_old_file "$1/old"
        rmacdp_remove_old_file "$1/never-there"
        rmacdp_write_record "$1/linked" 501
    `;
    const result = spawnSync('/bin/sh', ['-c', script, 'records', dir], {encoding: 'utf8'});
    assert.match(result.stderr, /linked is a symlink/);
    assert.equal(fs.readFileSync(path.join(dir, 'controller-502'), 'utf8'), '501\n');
    assert.equal(fs.statSync(path.join(dir, 'controller-502')).mode & 0o777, 0o644);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['controller-502', 'linked']);
});

test('the installer preserves an exact legacy agent plist before replacing it', () => {
    assert.match(installerSource, /rmacdp_is_legacy_agent_plist/);
    assert.match(installerSource, /backup_dir="\$request_dir\/backups"/);
    assert.match(installerSource, /cp -p "\$plist_path" "\$legacy_backup"/);
    assert.match(installerSource, /Preserved the legacy LaunchAgent/);
});

test('the installer keeps ordinary sudo authoritative over --invoker', () => {
    assert.match(installerSource, /rmacdp_invoker "\$env_sudo_user" "\$invoker_arg"/);
    assert.match(installerSource, /does not match SUDO_USER/);
    assert.match(installerSource, /SUDO_UID/);
    assert.match(installerSource, /\[ "\$sudo_user" != 'root' \]/);
});


test('only the exact duplicate Shared login job is moved, as its owner', () => {
    const block = installerSource.slice(installerSource.indexOf('old_label='), installerSource.indexOf('rmacdp_write_record "$request_dir/controller'));
    assert.ok(block.includes('local.rmacdp.experimental.logout-agent'));
    assert.ok(block.includes('/Users/Shared/RmacDP/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental'));
    for (const field of ['Label', 'ProgramArguments:0', 'ProgramArguments:1', 'ProgramArguments:2', 'Program']) {
        assert.ok(block.includes('old_field ' + field));
    }
    assert.ok(block.includes('/usr/bin/sudo -u "$target_name" /bin/mv "$old_job"'));
    assert.ok(!block.includes('rm -'));
});
