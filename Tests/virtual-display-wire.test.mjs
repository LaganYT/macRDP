#!/usr/bin/env node
// Offline wire tests for the virtual-display request in
// Vendor/noVNC-ARD/ard/ard-patch.js and the URL values that feed it.
//
// The real request method, session setup and URL helper are lifted out of the
// shipped sources and run in a VM against stubs. The real message builder from
// ard/hp/virtual-display.js produces the bytes, which these tests decode
// independently. No browser, socket, timer, build, app launch, or network.

import { describe, it } from 'node:test';
import { deepStrictEqual, equal, ok, strictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import {
    MSG_VIRTUAL_DISPLAY,
    buildVirtualDisplayMessage,
    parseDisplayRequest,
    virtualDisplayFor,
} from '../Vendor/noVNC-ARD/ard/hp/virtual-display.js';

const SRC = readFileSync(
    new URL('../Vendor/noVNC-ARD/ard/ard-patch.js', import.meta.url), 'utf8');
const HTML = readFileSync(
    new URL('../Vendor/noVNC-ARD/ard.html', import.meta.url), 'utf8');

// ard-constants.js: sessionCmdConnectToVirtualDisplay
const VIRTUAL_LOGIN = 2;

// Slice a top-level `X = function (...) { ... };` assignment out of the file.
function extract(marker, end = '\n};') {
    const start = SRC.indexOf(marker);
    if (start < 0) throw new Error('missing in ard-patch.js: ' + marker);
    const endAt = SRC.indexOf(end, start);
    if (endAt < 0) throw new Error('unterminated: ' + marker);
    return SRC.slice(start, endAt + end.length);
}

const METHODS = [
    'RFB.prototype._ardHpWanted = function',
    'RFB.prototype._ardHpRequestVirtualDisplay = function',
    'RFB.prototype._ardSendSessionSetup = function',
    'RFB.prototype._ardNormalInit = function',
    'RFB.prototype._ardPostSessionInit = function',
];

// The real case-insensitive URL helper from the inline module in ard.html.
function getParamCISource() {
    const match = /function getParamCI\(name\) \{[\s\S]*?\n        \}/.exec(HTML);
    if (!match) throw new Error('getParamCI not found in ard.html');
    return match[0];
}

function urlGetter(search) {
    const context = { urlParams: new URLSearchParams(search) };
    vm.createContext(context);
    vm.runInContext(getParamCISource() + '\nthis.__get = getParamCI;', context);
    return context.__get;
}

// ---------------------------------------------------------------------------
// Independent decoder for the bytes buildVirtualDisplayMessage produces.
// ---------------------------------------------------------------------------

function decodeVirtualDisplay(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    equal(bytes[0], MSG_VIRTUAL_DISPLAY, 'message type');
    equal(view.getUint16(2), bytes.length - 4, 'length of everything after it');
    equal(view.getUint16(4), 1, 'constant 1');
    const count = view.getUint16(6);
    const displays = [];
    let offset = 12;
    for (let i = 0; i < count; i++) {
        const length = view.getUint16(offset);
        const name = String.fromCharCode(
            ...bytes.subarray(offset + 2, offset + 130)).replace(/\0+$/, '');
        const modeCount = view.getUint16(offset + 154);
        const modes = [];
        let modeAt = offset + 156;
        for (let m = 0; m < modeCount; m++) {
            modes.push({
                pixelWidth: view.getUint32(modeAt),
                pixelHeight: view.getUint32(modeAt + 4),
                width: view.getUint32(modeAt + 8),
                height: view.getUint32(modeAt + 12),
                refresh: view.getFloat64(modeAt + 16),
            });
            modeAt += 28;
        }
        displays.push({
            offset,
            length,
            name,
            widthMm: view.getFloat32(offset + 130),
            heightMm: view.getFloat32(offset + 134),
            largestWidth: view.getUint32(offset + 138),
            largestHeight: view.getUint32(offset + 142),
            seven: view.getUint16(offset + 152),
            modes,
        });
        offset += length;
    }
    equal(offset, bytes.length, 'records fill the message');
    return displays;
}

function recordShape(display) {
    return {
        name: display.name,
        mode: display.modes[0],
        largest: [display.largestWidth, display.largestHeight],
        seven: display.seven,
    };
}

function near(actual, expected, what) {
    ok(Math.abs(actual - expected) < 1e-3, what + ': ' + actual + ' != ' + expected);
}

// ---------------------------------------------------------------------------
// Harness: real ard-patch methods, stub socket/messages/globals.
// ---------------------------------------------------------------------------

function makeHarness() {
    const order = [];
    const timers = new Map();
    let nextTimer = 1;

    const sock = {
        sQpushBytes() {},
        flush() {},
    };

    const messages = {
        ardViewerInfo() { order.push(['viewerInfo']); },
        ardSetMode(_sock, mode) { order.push(['setMode', mode]); },
        ardSetDisplay(_sock, displayId) { order.push(['setDisplay', displayId]); },
        ardAutoPasteboard(_sock, value) { order.push(['autoPasteboard', value]); },
        pixelFormat(_sock, depth, native) { order.push(['pixelFormat', depth, native]); },
        ardSetEncryption(_sock, cmd) { order.push(['setEncryption', cmd]); },
        fbUpdateRequest(_sock, incremental, x, y, w, h) {
            order.push(['fbUpdate', incremental, x, y, w, h]);
        },
        ardAutoFBUpdate(_sock, enabled, x, y, w, h) {
            order.push(['autoFB', enabled, x, y, w, h]);
        },
        ardVirtualDisplay(_sock, bytes) { order.push(['virtualDisplay', bytes]); },
    };

    const context = {
        RFB: { prototype: {}, messages },
        Log: { Info() {}, Debug() {}, Warn() {}, Error() {} },
        sessionCmdConnectToVirtualDisplay: VIRTUAL_LOGIN,
        virtualDisplayFor,
        buildVirtualDisplayMessage,
        ardUpdateInfoPanel() {},
        setTimeout(callback, delay) {
            const id = nextTimer++;
            timers.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    };

    vm.createContext(context);
    for (const marker of METHODS) vm.runInContext(extract(marker), context);
    return { context, RFB: context.RFB, order, messages, sock, timers };
}

function makeRfb(h, overrides = {}) {
    const rfb = Object.create(h.RFB.prototype);
    Object.assign(rfb, {
        _sock: h.sock,
        _ardQualityPreset: 'adaptive',
        _ardHpAllowed: false,
        _ardHpMediaUrl: null,
        _ardHpFailed: false,
        _ardServerOffersHp: true,
        _ardHpVirtualDisplay: true,
        _ardHpDisplay: null,
        _ardSessionType: VIRTUAL_LOGIN,
        _ardControlMode: 1,
        _ardSelectedDisplay: null,
        _ardAuthKey: null,
        _ardEncryptionMode: 0,
        _ardVirtualDisplayAsked: false,
        _ardDeferredFBURequest: false,
        _fbWidth: 0,
        _fbHeight: 0,
        _FBU: { rects: 0 },
        _sendEncodings() { h.order.push(['encodings']); },
        _ardRequestFullUpdate(w, hgt) { h.order.push(['requestFullUpdate', w, hgt]); },
        _updateConnectionState(state) { h.order.push(['connectionState', state]); },
        _ardPauseForSessionChoice() { return false; },
        _ardHpOffered() { return this._ardServerOffersHp; },
        ...overrides,
    });
    return rfb;
}

function sentDisplays(h) {
    const sent = h.order.filter(entry => entry[0] === 'virtualDisplay');
    equal(sent.length, 1, 'exactly one VirtualDisplay message');
    return decodeVirtualDisplay(sent[0][1]);
}

function kinds(h) {
    return h.order.map(entry => entry[0]);
}

// ---------------------------------------------------------------------------
// URL values
// ---------------------------------------------------------------------------

describe('URL values that feed the request', () => {
    it('reads the display URL case-insensitively', () => {
        const get = urlGetter(
            '?ardSessionType=virtual&ardControlMode=0&view_only=true&ardResolution=1280x720@1');
        strictEqual(get('ardResolution'), '1280x720@1');
        strictEqual(get('ARDRESOLUTION'), '1280x720@1');
        strictEqual(get('missing'), null);
    });

    it('parses the request', () => {
        const get = urlGetter('?ardResolution=1280x720@1');
        deepStrictEqual(parseDisplayRequest(get('ardResolution')),
            { width: 1280, height: 720, scale: 1 });
    });
});

// ---------------------------------------------------------------------------
// One record
// ---------------------------------------------------------------------------

describe('display request', () => {
    it('a request produces one complete record', () => {
        const get = urlGetter('?ardResolution=1280x720@1');
        const h = makeHarness();
        const rfb = makeRfb(h, { _ardHpDisplay: parseDisplayRequest(get('ardResolution')) });
        rfb._ardHpRequestVirtualDisplay();
        strictEqual(rfb._ardVirtualDisplayAsked, true);

        const displays = sentDisplays(h);
        equal(displays.length, 1);
        deepStrictEqual(recordShape(displays[0]), {
            name: 'Screen Sharing Virtual Display',
            mode: { pixelWidth: 1280, pixelHeight: 720, width: 1280, height: 720, refresh: 60 },
            largest: [7680, 4320],
            seven: 7,
        });
        equal(displays[0].offset, 12);
        equal(displays[0].length, 184);
        near(displays[0].widthMm, 1280 * 25.4 / 132, 'width mm');
    });

    it('a window-sized request uses the viewport', () => {
        const get = urlGetter('?ardResolution=window');
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardHpDisplay: parseDisplayRequest(get('ardResolution'), { width: 1440, height: 900 }),
        });
        rfb._ardHpRequestVirtualDisplay();
        const displays = sentDisplays(h);
        equal(displays.length, 1);
        deepStrictEqual(displays[0].modes[0], {
            pixelWidth: 1440, pixelHeight: 900, width: 1440, height: 900, refresh: 60,
        });
    });

    it('a non-virtual session never requests a display', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardSessionType: 1,
            _ardHpDisplay: { width: 1280, height: 720, scale: 1 },
        });
        rfb._ardHpRequestVirtualDisplay();
        equal(h.order.some(entry => entry[0] === 'virtualDisplay'), false);
        strictEqual(rfb._ardVirtualDisplayAsked, false);
    });

    it('no size in Standard quality requests nothing', () => {
        const h = makeHarness();
        const rfb = makeRfb(h);
        rfb._ardHpRequestVirtualDisplay();
        equal(h.order.some(entry => entry[0] === 'virtualDisplay'), false);
    });
});

// ---------------------------------------------------------------------------
// High Performance
// ---------------------------------------------------------------------------

describe('High Performance', () => {
    it('HP wanted: the HP display is requested', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardQualityPreset: 'highperf',
            _ardHpAllowed: true,
            _ardHpMediaUrl: 'media',
            _ardHpDisplay: { width: 1280, height: 720, scale: 2 },
        });
        rfb._ardHpRequestVirtualDisplay();
        const displays = sentDisplays(h);
        equal(displays.length, 1);
        equal(displays[0].name, 'Screen Sharing Virtual Display');
        deepStrictEqual(displays[0].modes[0], {
            pixelWidth: 2560, pixelHeight: 1440, width: 1280, height: 720, refresh: 60,
        });
    });

    it('HP not wanted: the Standard virtual login carries the display', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardQualityPreset: 'highperf',
            _ardHpAllowed: false,
            _ardHpDisplay: { width: 1280, height: 720, scale: 1 },
        });
        rfb._ardHpRequestVirtualDisplay();
        const displays = sentDisplays(h);
        equal(displays.length, 1);
    });

    it('ardHpVirtualDisplay=false falls back to the Standard virtual login', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardQualityPreset: 'highperf',
            _ardHpAllowed: true,
            _ardHpMediaUrl: 'media',
            _ardHpVirtualDisplay: false,
            _ardHpDisplay: { width: 1280, height: 720, scale: 1 },
        });
        rfb._ardHpRequestVirtualDisplay();
        const displays = sentDisplays(h);
        equal(displays.length, 1);
    });

    it('no display and HP on asks for the default display once', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardQualityPreset: 'highperf',
            _ardHpAllowed: true,
            _ardHpMediaUrl: 'media',
        });
        rfb._ardHpRequestVirtualDisplay();
        const displays = sentDisplays(h);
        equal(displays.length, 1);
        deepStrictEqual(displays[0].modes[0], {
            pixelWidth: 3840, pixelHeight: 2160, width: 1920, height: 1080, refresh: 60,
        });
    });
});

// ---------------------------------------------------------------------------
// Protocol order
// ---------------------------------------------------------------------------

describe('protocol order', () => {
    it('VirtualDisplay goes between SetMode and SetDisplay', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardHpDisplay: { width: 1280, height: 720, scale: 1 },
        });
        rfb._ardSendSessionSetup();
        deepStrictEqual(kinds(h), [
            'viewerInfo', 'setMode', 'virtualDisplay', 'setDisplay',
            'autoPasteboard', 'encodings', 'pixelFormat', 'encodings',
        ]);
        deepStrictEqual(h.order[1], ['setMode', 1]);
        deepStrictEqual(h.order[3], ['setDisplay', null]);
        deepStrictEqual(h.order[4], ['autoPasteboard', 1]);
    });

    it('Observe (mode 0) is sent as 0 and does not change the request', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardControlMode: 0,
            _ardHpDisplay: { width: 1280, height: 720, scale: 1 },
        });
        rfb._ardSendSessionSetup();
        deepStrictEqual(h.order[1], ['setMode', 0]);
        const displays = sentDisplays(h);
        equal(displays.length, 1);
    });

    it('encryption is requested after encodings and before the first update', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardAuthKey: 'secret',
            _ardEncryptionMode: 2,
            _ardHpDisplay: { width: 1280, height: 720, scale: 1 },
        });
        rfb._ardNormalInit(1280, 720);
        deepStrictEqual(kinds(h), [
            'viewerInfo', 'setMode', 'virtualDisplay', 'setDisplay',
            'autoPasteboard', 'encodings', 'pixelFormat', 'encodings',
            'setEncryption', 'requestFullUpdate', 'connectionState',
        ]);
        deepStrictEqual(h.order[8], ['setEncryption', 1]);
    });

    it('normal init sends the first update after setup when the size is known', () => {
        const h = makeHarness();
        const rfb = makeRfb(h);
        strictEqual(rfb._ardNormalInit(1280, 720), true);
        deepStrictEqual(kinds(h), [
            'viewerInfo', 'setMode', 'setDisplay', 'autoPasteboard',
            'encodings', 'pixelFormat', 'encodings',
            'requestFullUpdate', 'connectionState',
        ]);
        deepStrictEqual(h.order[7], ['requestFullUpdate', 1280, 720]);
        strictEqual(rfb._ardDeferredFBURequest, false);
    });

    it('normal init defers the update at 0x0', () => {
        const h = makeHarness();
        const rfb = makeRfb(h);
        rfb._ardNormalInit(0, 0);
        equal(h.order.some(entry => entry[0] === 'requestFullUpdate'), false);
        strictEqual(rfb._ardDeferredFBURequest, true);
        deepStrictEqual(h.order.at(-1), ['connectionState', 'connected']);
    });

    it('session-select post init sends setup and defers the update', () => {
        const h = makeHarness();
        const rfb = makeRfb(h, {
            _ardHpDisplay: { width: 1280, height: 720, scale: 1 },
        });
        rfb._ardPostSessionInit();
        equal(h.order.some(entry => entry[0] === 'requestFullUpdate'), false);
        strictEqual(rfb._ardDeferredFBURequest, true);
        ok(h.order.some(entry => entry[0] === 'virtualDisplay'));
        deepStrictEqual(h.order.at(-1), ['connectionState', 'connected']);
    });
});
