#!/usr/bin/env node
// Offline regression tests for the display-switch control block.
//
// The real display-block section is parsed out of Vendor/noVNC-ARD/ard.html
// and run in a vm with a fake DOM, fake UI and fake window.
//
// Offline only: no network, no browser, no build.

import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARD_HTML = path.join(HERE, '..', 'Vendor', 'noVNC-ARD', 'ard.html');

// ---------------------------------------------------------------------------
// The real ard.html section
// ---------------------------------------------------------------------------

function section(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.ok(start >= 0, 'missing ' + startMarker);
    const end = source.indexOf(endMarker, start);
    assert.ok(end >= 0, 'missing ' + endMarker);
    return source.slice(start, end + endMarker.length);
}

function makeElement(id) {
    const classes = new Set();
    const attrs = new Map();
    return {
        id,
        disabled: false,
        inert: false,
        textContent: '',
        style: {pointerEvents: ''},
        classList: {
            add(...names) { names.forEach((name) => classes.add(name)); },
            remove(...names) { names.forEach((name) => classes.delete(name)); },
            contains(name) { return classes.has(name); },
        },
        setAttribute(name, value) { attrs.set(name, value); },
        getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
        removeAttribute(name) { attrs.delete(name); },
        querySelectorAll() { return []; },
    };
}

function loadPage() {
    const html = fs.readFileSync(ARD_HTML, 'utf8');
    const code = section(html, 'const ARD_SWITCH_BLOCKED_IDS',
        "window.addEventListener('rmacdp-display-timeout', ardOnDisplayTimeout);");

    const elements = new Map();
    const document = {
        documentElement: makeElement('html'),
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, makeElement(id));
            return elements.get(id);
        },
    };
    const clicker = document.getElementById('rmacdp-clicker');
    const clickerButton = makeElement('clicker button');
    const clickerInput = makeElement('clicker input');
    clicker.querySelectorAll = () => [clickerButton, clickerInput];

    const statuses = [];
    const UI = {
        rfb: {viewOnly: true},
        connected: true,
        showStatus(...args) { statuses.push(args); },
    };
    const listeners = new Map();
    const window = {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
    };
    const context = {
        window,
        document,
        UI,
        ardUpdateDisplayMenu: () => {},
    };
    vm.createContext(context);
    vm.runInContext(code + `
        globalThis.__test = {
            reasons: () => [...ardControlBlockReasons].join('|'),
            switchBlocked: (blocked) => ardSetSwitchControlsBlocked(blocked),
            saved: () => ardSwitchBlocked,
            onTimeout: ardOnDisplayTimeout,
        };
    `, context);

    return {
        test: context.__test,
        document,
        elements,
        UI,
        statuses,
        clicker,
        clickerButton,
        clickerInput,
    };
}

test('the switch blocks the controls and gives them back', () => {
    const page = loadPage();
    assert.equal(page.test.reasons(), '');

    page.test.switchBlocked(true);
    assert.equal(page.test.reasons(), 'display-switch');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, true);
    page.test.switchBlocked(false);
    assert.equal(page.test.reasons(), '');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, false);
});

test('the timeout status uses the event message when there is no reason', () => {
    const page = loadPage();
    page.test.onTimeout({detail: {
        displayId: 5,
        message: 'The Mac did not confirm the display change. Reconnect to the Mac to choose a display again.',
    }});
    const [text] = page.statuses.at(-1);
    assert.match(text, /timed out/);
    assert.match(text, /The Mac did not confirm the display change/);
    assert.match(text, /Reconnect/);
    assert.match(text, /Observe mode stays on/);
    assert.equal(page.test.reasons(), 'display-switch');
});

test('an older timeout reason still reads the same', () => {
    const page = loadPage();
    page.test.onTimeout({detail: {displayId: 5, reason: 'no frame'}});
    assert.match(page.statuses.at(-1)[0], /\(no frame\)/);
});
