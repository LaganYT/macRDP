// The helper that keeps an account's display alive after its viewer closes.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {constants, createDecipheriv, generateKeyPairSync, privateDecrypt} from 'node:crypto';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join as joinPath} from 'node:path';
import {fileURLToPath} from 'node:url';

const script = fileURLToPath(new URL('../Sources/session-keeper.mjs', import.meta.url));
const main = readFileSync(new URL('../Sources/main.swift', import.meta.url), 'utf8');
const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});

/** A Screen Sharing server that records what the helper sends. */
async function fakeServer({type = 'spki', auth = 0, askSession = true, results = [0]} = {}) {
    const seen = {after: Buffer.alloc(0), joins: 0};
    const sockets = new Set();
    const server = net.createServer(async socket => {
        sockets.add(socket);
        socket.on('error', () => {});
        const iterator = socket[Symbol.asyncIterator]();
        let data = Buffer.alloc(0);
        const read = async n => {
            while (data.length < n) {
                const {value, done} = await iterator.next();
                if (done) throw new Error('client left');
                data = Buffer.concat([data, value]);
            }
            const out = data.subarray(0, n);
            data = data.subarray(n);
            return out;
        };
        const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
        const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
        try {
            socket.write('RFB 003.889\n');
            await read(12);
            socket.write(Buffer.from([2, 30, 33]));
            assert.equal((await read(15))[0], 33);
            const der = publicKey.export({type, format: 'der'});
            const payload = Buffer.concat([Buffer.from([1, 0, 0, 0]), u16(der.length), der, Buffer.from([0])]);
            socket.write(Buffer.concat([u32(payload.length), payload]));
            const blob = await read((await read(4)).readUInt32BE(0));
            const wrapped = blob.subarray(138, 138 + blob.readUInt16LE(136));
            // Node may refuse PKCS#1 decryption, so undo the padding by hand.
            const raw = privateDecrypt({key: privateKey, padding: constants.RSA_NO_PADDING}, wrapped);
            const decipher = createDecipheriv('aes-128-ecb', raw.subarray(-16), null).setAutoPadding(false);
            const plain = Buffer.concat([decipher.update(blob.subarray(8, 136)), decipher.final()]);
            const text = at => plain.toString('utf8', at, plain.indexOf(0, at));
            seen.credentials = [text(0), text(64)];
            socket.write(u32(0));
            socket.write(u32(auth));
            if (auth) return void socket.end();
            seen.init = (await read(1))[0];
            const name = Buffer.alloc(30);
            name[5] = askSession ? 4 : 0;
            socket.write(Buffer.concat([Buffer.alloc(20), u32(name.length), name]));
            if (askSession) {
                const info = Buffer.concat([u16(1), u32(5), u32(0), Buffer.from('owner\0')]);
                socket.write(Buffer.concat([u16(info.length), info]));
                seen.command = await read(74);
                for (const status of results) {
                    const body = Buffer.concat([u16(1), u32(status), Buffer.alloc(74)]);
                    socket.write(Buffer.concat([u16(body.length), body]));
                }
            }
            seen.after = data;
            seen.joins++;
            for (;;) {
                const {value, done} = await iterator.next();
                if (done) return;
                seen.after = Buffer.concat([seen.after, value]);
            }
        } catch (error) { seen.error = error.message; }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {seen, sockets, port: server.address().port,
            close: () => { sockets.forEach(s => s.destroy()); server.close(); }};
}

// The account running the tests is signed in at this Mac's screen.
function runHelper(server, {uid = process.getuid(), ...extra} = {}) {
    const dir = mkdtempSync(joinPath(tmpdir(), 'keep-'));
    const status = joinPath(dir, 'k.sock');
    const marker = joinPath(dir, 'repaired');
    const repair = joinPath(dir, 'repair.sh');
    writeFileSync(repair, `#!/bin/sh\ntouch '${marker}'\n`, {mode: 0o755});
    const child = spawn(process.execPath, [script, String(server.port), status, repair, String(uid)]);
    child.stdin.end(JSON.stringify({username: 'second', password: 'pässword', displays: '1920x1080@1', ...extra}));
    let errors = '';
    child.stderr.on('data', bytes => { errors += bytes; });
    const exited = new Promise(resolve => child.on('exit', code => resolve({code, errors})));
    const held = Promise.race([
        new Promise(resolve => child.stdout.once('data', bytes => resolve(String(bytes)))),
        exited.then(({code}) => `exit ${code}`)]);
    return {child, dir, status, marker, exited, held,
            cleanup: () => { child.kill('SIGKILL'); rmSync(dir, {recursive: true, force: true}); }};
}

const ask = path => new Promise((resolve, reject) => {
    let text = '';
    net.connect(path).on('data', bytes => { text += bytes; }).on('end', () => resolve(text)).on('error', reject);
});

for (const type of ['spki', 'pkcs1']) {
    test(`joins the account's session and only observes (${type} key)`, {timeout: 20000}, async t => {
        const server = await fakeServer({type, results: [2, 4]});
        const helper = runHelper(server);
        t.after(() => { helper.cleanup(); server.close(); });
        assert.equal(await helper.held, 'held\n');
        assert.deepEqual(server.seen.credentials, ['second', 'pässword']);
        assert.equal(server.seen.command[8], 2, 'its own session, never the Mac\'s display');
        // ViewerInfo and SetMode 0 are everything: no display size, picture or input.
        assert.equal(server.seen.after.length, 70);
        assert.equal(server.seen.after[0], 0x21);
        assert.deepEqual([...server.seen.after.subarray(66)], [0x0a, 0, 0, 0]);
        assert.equal(await ask(helper.status), 'held 1920x1080@1\n');

        for (const socket of server.sockets) socket.destroy();
        await new Promise(r => setTimeout(r, 200));
        assert.equal(await ask(helper.status), 'joining\n', 'it never claims a display it may have lost');
        assert.equal(existsSync(helper.marker), false);
        for (let i = 0; i < 120 && await ask(helper.status) !== 'held 1920x1080@1\n'; i++) await new Promise(r => setTimeout(r, 50));
        assert.equal(await ask(helper.status), 'held 1920x1080@1\n', 'it joins again before the display is removed');
        assert.equal(server.seen.joins, 2);

        helper.child.kill('SIGTERM');
        assert.equal((await helper.exited).code, 0, 'macRDP can stop it for good');
        assert.equal(server.sockets.size, 2);
        assert.equal(existsSync(helper.status), false);
        for (let i = 0; i < 40 && !existsSync(helper.marker); i++) await new Promise(r => setTimeout(r, 50));
        assert.ok(existsSync(helper.marker), 'the display went away, so placement is checked');
    });
}

test('it never signs a signed-out account in', {timeout: 20000}, async t => {
    const server = await fakeServer();
    const helper = runHelper(server, {uid: 4_000_000});
    t.after(() => { helper.cleanup(); server.close(); });
    const {code, errors} = await helper.exited;
    assert.equal(code, 1);
    assert.match(errors, /not signed in/);
    assert.equal(server.sockets.size, 0);
});

test('it gives up before macOS would have removed the display', {timeout: 30000}, async t => {
    const server = await fakeServer();
    const helper = runHelper(server);
    t.after(() => { helper.cleanup(); server.close(); });
    assert.equal(await helper.held, 'held\n');
    const dropped = Date.now();
    server.close();
    assert.equal((await helper.exited).code, 0);
    assert.ok(Date.now() - dropped < 15_000);
    assert.equal(existsSync(helper.status), false);
});

test('a refused password is reported apart from other failures', {timeout: 20000}, async t => {
    const refused = await fakeServer({auth: 1});
    const denied = await fakeServer({results: [1]});
    const shared = await fakeServer({askSession: false});
    const helpers = [refused, denied, shared].map(server => runHelper(server));
    t.after(() => { helpers.forEach(h => h.cleanup()); [refused, denied, shared].forEach(s => s.close()); });
    const results = await Promise.all(helpers.map(h => h.exited));
    assert.deepEqual(results.map(r => r.code), [2, 1, 1]);
    assert.match(results[2].errors, /no session to choose/, 'it must never join the Mac\'s own display');
    assert.ok(results.every(r => !r.errors.includes('pässword')));
    assert.ok(helpers.every(h => !existsSync(h.status)));
});

test('macRDP starts the helper, finds it by its answer and can stop it', {timeout: 60000}, async t => {
    const server = await fakeServer();
    const dir = mkdtempSync(joinPath(tmpdir(), 'keep-'));
    t.after(() => { server.close(); rmSync(dir, {recursive: true, force: true}); });
    const core = main.slice(main.indexOf('// BEGIN session-keeper'), main.indexOf('// END session-keeper'));
    // The app always uses port 5900. Only the test points it somewhere else.
    writeFileSync(joinPath(dir, 'main.swift'), String.raw`
import Foundation
${core.replace('"5900"', `"${server.port}"`)}
let dir = URL(fileURLWithPath: "${dir}")
precondition(SessionKeeper.displays(fromAnswer: "held 1x1@1\n") == "1x1@1")
precondition(SessionKeeper.displays(fromAnswer: "") == nil && SessionKeeper.displays(fromAnswer: "no 1") == nil)
precondition(SessionKeeper.held(502, in: dir) == nil)
let process = try SessionKeeper.start(node: "${process.execPath}", script: URL(fileURLWithPath: "${script}"),
    repairTool: URL(fileURLWithPath: "/usr/bin/true"), statusPath: SessionKeeper.statusPath(502, in: dir), userID: getuid(),
    username: "second", password: "secret", displays: "1920x1080@1")
precondition(!(process.arguments ?? []).contains { $0.contains("secret") })
var held: SessionKeeper.Held?
for _ in 0..<100 where held == nil { usleep(100_000); held = SessionKeeper.held(502, in: dir) }
precondition(held == SessionKeeper.Held(pid: process.processIdentifier, displays: "1920x1080@1"))
kill(held!.pid, SIGTERM)
process.waitUntilExit()
precondition(SessionKeeper.held(502, in: dir) == nil)
`);
    // Not execFileSync: the fake server runs in this process.
    const {code, errors} = await new Promise(resolve => {
        const child = spawn('swift', ['main.swift'], {cwd: dir});
        let text = '';
        child.stderr.on('data', bytes => { text += bytes; });
        child.on('exit', status => resolve({code: status, errors: text}));
    });
    assert.equal(code, 0, errors);
});

test('the app starts it only for a signed-in account with its own display', () => {
    const keep = main.slice(main.indexOf('private func keepSessions()'), main.indexOf('private func isKept('));
    assert.match(keep, /consoleSessionEntries\(\)\?\.contains\(where: \{ \$0\.userID == userID \}\) == true/);
    assert.match(keep, /!request\.password\.isEmpty/);
    assert.match(keep, /terminationStatus != SessionKeeper\.refusedStatus/);
    const picture = main.slice(main.indexOf('viewer.onFirstPicture = { [weak self'), main.indexOf('monitorBuiltInDisplay()\n#if'));
    assert.match(picture, /\} else \{\s+self\.keepRequests\[userID\] = /);
    // Without a viewer it may only step in while the display is still there.
    assert.match(keep, /displaySeen\.timeIntervalSinceNow < -SessionKeeper\.displayGrace/);
    const stop = main.slice(main.indexOf('private func stopViewer('), main.indexOf('private func stopViewer(') + 900);
    assert.doesNotMatch(stop, /keepRequests/);
});

test('a safety disconnect lets go of the display, an ordinary one does not', () => {
    assert.equal(main.match(/disconnectViewers\(releasingDisplays: true\)/g).length, 1);
    const user = main.slice(main.indexOf('@objc private func disconnectViewer()'), main.indexOf('/// Disconnects every viewer.'));
    assert.doesNotMatch(user, /releasingDisplays/);
});
