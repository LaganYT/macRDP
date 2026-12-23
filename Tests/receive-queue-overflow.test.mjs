#!/usr/bin/env node
// Offline tests for explicit receive-queue overflow handling.
//
// The real Websock overflow check and the ard-patch wrappers are exercised
// without a browser, socket, build, app launch or network. A queue overflow
// loses bytes, so the only safe outcome is an explicit connection failure;
// silently continuing would parse the next message against a gap.

import { describe, it } from 'node:test';
import { equal, ok, strictEqual, throws } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const PATCH_SRC = readFileSync(
    new URL('../Vendor/noVNC-ARD/ard/ard-patch.js', import.meta.url), 'utf8');

// Slice a top-level `X = function (...) { ... };` assignment out of a file.
function extractAssignment(source, marker) {
    const start = source.indexOf(marker);
    if (start < 0) throw new Error('missing assignment: ' + marker);
    const end = source.indexOf('\n};', start);
    if (end < 0) throw new Error('unterminated assignment: ' + marker);
    return source.slice(start, end + 3);
}

function overflowError() {
    return Object.assign(
        new Error('Receive queue buffer exceeded 41943040 bytes'),
        { ardReceiveOverflow: true });
}

// ---------------------------------------------------------------------------
// The receive queue raises a marked error at its hard limit

describe('receive queue overflow error', () => {
    it('is marked when the queue cannot grow further', async () => {
        // logging.js reads window.console at import time.
        globalThis.window = { console };
        const { default: Websock, ReceiveQueueOverflowError } = await import(
            '../Vendor/noVNC-ARD/noVNC/core/websock.js');

        const sock = new Websock();
        sock._rQbufferSize = 40 * 1024 * 1024;
        sock._rQlen = sock._rQbufferSize;
        sock._rQi = 0;

        throws(() => sock._expandCompactRQ(1), (err) => {
            ok(err instanceof ReceiveQueueOverflowError);
            strictEqual(err.ardReceiveOverflow, true);
            strictEqual(err.name, 'ReceiveQueueOverflowError');
            return true;
        });
    });
});

// ---------------------------------------------------------------------------
// Websock._recvMessage: overflow is reported, other errors still propagate

function makeRecvHarness({ encrypted = false } = {}) {
    const reported = [];
    const decrypted = [];

    const context = {
        Websock: { prototype: {} },
        Uint8Array,
        _origWsRecvMessage() {
            throw overflowError();
        },
    };
    vm.createContext(context);
    vm.runInContext(extractAssignment(
        PATCH_SRC, 'Websock.prototype._recvMessage = function'), context);

    const sock = Object.create(context.Websock.prototype);
    sock._encCipher = encrypted ? {} : null;
    sock._eventHandlers = { error: (err) => reported.push(err) };
    sock._encryptedRecv = (u8) => { decrypted.push(u8); };
    return { sock, context, reported, decrypted };
}

describe('receive message overflow', () => {
    it('reports a plain-path overflow instead of throwing', () => {
        const h = makeRecvHarness();
        h.sock._recvMessage({ data: new ArrayBuffer(0) });
        equal(h.reported.length, 1);
        strictEqual(h.reported[0].ardReceiveOverflow, true);
    });

    it('still propagates a non-overflow error', () => {
        const h = makeRecvHarness();
        h.context._origWsRecvMessage = () => { throw new Error('boom'); };
        throws(() => h.sock._recvMessage({ data: new ArrayBuffer(0) }),
               /boom/);
        equal(h.reported.length, 0);
    });

    it('reports an overflow from the encrypted path too', () => {
        const h = makeRecvHarness({ encrypted: true });
        h.sock._encryptedRecv = () => { throw overflowError(); };
        h.sock._recvMessage({ data: [1, 2, 3] });
        equal(h.reported.length, 1);
        strictEqual(h.reported[0].ardReceiveOverflow, true);
    });
});

// ---------------------------------------------------------------------------
// RFB._socketError: an overflow fails the embedded viewer explicitly

function makeSocketErrorHarness() {
    const original = [];
    const failures = [];

    const context = {
        RFB: { prototype: {} },
        _origSocketError(e) { original.push(e); },
    };
    vm.createContext(context);
    vm.runInContext(extractAssignment(
        PATCH_SRC, 'RFB.prototype._socketError = function'), context);

    const make = (overrides) => Object.assign(
        Object.create(context.RFB.prototype),
        { _ardEmbeddedViewer: true, _fail: (msg) => failures.push(msg) },
        overrides);
    return { make, original, failures };
}

describe('socket error handling', () => {
    it('fails the embedded viewer with a clear overflow message', () => {
        const h = makeSocketErrorHarness();
        h.make()._socketError(overflowError());

        equal(h.failures.length, 1);
        ok(/Receive queue overflow/.test(h.failures[0]));
        equal(h.original.length, 0, 'no generic warning path');
    });

    it('keeps upstream behaviour for a standalone viewer', () => {
        const h = makeSocketErrorHarness();
        const err = overflowError();
        throws(() => h.make({ _ardEmbeddedViewer: false })._socketError(err),
               (thrown) => thrown === err);
        equal(h.original.length, 0);
    });

    it('passes other socket errors to the original handler', () => {
        const h = makeSocketErrorHarness();
        const err = new Error('network');
        h.make()._socketError(err);

        equal(h.failures.length, 0);
        equal(h.original.length, 1);
        strictEqual(h.original[0], err);
    });
});
