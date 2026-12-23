#!/usr/bin/env node
// Offline regression tests for the display panel and control-mode wiring in
// Vendor/noVNC-ARD/ard.html.
//
// The real inline module is parsed out of ard.html, its imports are replaced
// with the real pure display helpers plus fakes, and it runs against a fake
// DOM, fake UI and fake window. The tests drive the same entry points the
// browser drives: the rmacdp-display-* window events, the control checkboxes,
// the quality slider sync and the display panel refresh.
//
// Offline only: no network, no browser, no build.

import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as Display from '../Vendor/noVNC-ARD/ard/rmacdp-display.js';
import {reconnectDelay} from '../Vendor/noVNC-ARD/ard/reconnect-delay.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARD_HTML = path.join(HERE, '..', 'Vendor', 'noVNC-ARD', 'ard.html');
const EMBEDDED_SEARCH =
    '?ardSessionType=virtual&ardControlMode=0&view_only=true';

// ---------------------------------------------------------------------------
// The real inline module, with its imports made injectable.
// ---------------------------------------------------------------------------

function viewerSource() {
    const html = fs.readFileSync(ARD_HTML, 'utf8');
    const blocks = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi);
    for (const [, attrs, body] of blocks) {
        if (!/type\s*=\s*["']module["']/i.test(attrs)) continue;
        if (!/import\s+UI\s+from/.test(body)) continue;
        return rewriteImports(body);
    }
    throw new Error('inline viewer module not found in ' + ARD_HTML);
}

function rewriteImports(body) {
    body = body.replace(/^\s*import\s+['"][^'"]+['"];\s*$/gm, '');
    body = body.replace(
        /^\s*import\s+([\s\S]*?)\s+from\s+['"][^'"]+['"];\s*$/gm,
        (whole, clause) => {
            clause = clause.trim();
            if (clause.startsWith('* as ')) {
                const name = clause.slice('* as '.length).trim();
                return `const ${name} = __imports.${name};`;
            }
            if (clause === 'UI') return 'const UI = __imports.UI;';
            if (clause.startsWith('{')) return `const ${clause} = __imports;`;
            throw new Error('unhandled import: ' + whole.trim());
        });
    return body;
}

// Runs after the real script: hands the test the page's own functions and
// the state they keep.
const EPILOGUE = `
    return {
        UI,
        elements: __elements,
        window: __window,
        display: {
            switchState: () => ardDisplaySwitchState,
            blocked: () => ardSwitchBlocked,
            setBlocked: ardSetSwitchControlsBlocked,
            clear: ardClearDisplaySwitch,
            localScaleState: ardLocalScaleState,
            scaleChoices: ardScaleChoices,
            updateControls: ardUpdateDisplayControls,
            updateMenu: ardUpdateDisplayMenu,
            syncQuality: ardSyncQualityStops,
        },
        control: {
            set: ardSetControlModeUI,
            current: () => ardCurrentControlMode,
            lastNonExclusive: () => ardLastNonExclusiveMode,
        },
    };
`;

// ---------------------------------------------------------------------------
// Fakes: a DOM that absorbs page wiring, a UI that behaves like upstream's.
// ---------------------------------------------------------------------------

function makeElement(id, elements) {
    const classes = new Set();
    const listeners = new Map();
    const attrs = new Map();
    const target = {
        id,
        dataset: {},
        style: {setProperty() {}},
        classList: {
            add(...names) { names.forEach((n) => classes.add(n)); },
            remove(...names) { names.forEach((n) => classes.delete(n)); },
            toggle(name, force) {
                const on = force === undefined ? !classes.has(name) : !!force;
                if (on) classes.add(name);
                else classes.delete(name);
                return on;
            },
            contains(name) { return classes.has(name); },
        },
    };
    const proxy = new Proxy(target, {
        get(t, prop) {
            if (prop in t) return t[prop];
            switch (prop) {
            case 'addEventListener':
                return (type, fn) => {
                    if (!listeners.has(type)) listeners.set(type, []);
                    listeners.get(type).push(fn);
                };
            case 'removeEventListener':
                return (type, fn) => {
                    const fns = listeners.get(type) || [];
                    const i = fns.indexOf(fn);
                    if (i >= 0) fns.splice(i, 1);
                };
            case 'dispatchEvent': return () => true;
            case 'closest': return () => proxy;
            case 'querySelector': return (sel) => makeElement(`${id} ${sel}`, elements).proxy;
            case 'querySelectorAll': return () => makeNodeList();
            case 'getBoundingClientRect':
                return () => ({top: 0, left: 0, width: 100, height: 100});
            case 'getContext': return () => makeElement(`${id} context`, elements).proxy;
            case 'setAttribute': return (name, value) => attrs.set(name, value);
            case 'getAttribute': return (name) => attrs.get(name) ?? null;
            case 'removeAttribute': return (name) => attrs.delete(name);
            case 'append':
            case 'appendChild':
            case 'insertBefore':
            case 'replaceChildren':
            case 'remove':
            case 'focus':
            case 'blur':
            case 'click':
            case 'select':
            case 'scrollIntoView':
                return () => {};
            case 'value': return '';
            case 'checked': return false;
            case 'textContent':
            case 'innerHTML':
                return '';
            case 'options': return [];
            case 'selectedIndex': return 0;
            case 'files':
            case 'children':
                return [];
            case 'parentElement':
            case 'parentNode':
                return null;
            case 'type': return 'checkbox';
            case 'disabled': return false;
            case Symbol.iterator: return function* () {};
            case Symbol.toPrimitive: return () => '';
            default:
                return () => undefined;
            }
        },
        set(t, prop, value) { t[prop] = value; return true; },
    });
    const state = {proxy, classes, listeners, target};
    elements.set(id, state);
    return state;
}

function makeNodeList() {
    return {
        length: 0,
        forEach() {},
        [Symbol.iterator]: function* () {},
    };
}

function makeDocument(elements) {
    const docTarget = {
        getElementById: (id) => (elements.get(id) || makeElement(id, elements)).proxy,
        querySelector: (sel) => makeElement(`query:${sel}`, elements).proxy,
        querySelectorAll: () => makeNodeList(),
        createElement: (tag) => makeElement(`new:${tag}`, elements).proxy,
        documentElement: makeElement('html', elements).proxy,
        activeElement: makeElement('activeElement', elements).proxy,
        title: '',
        addEventListener() {},
    };
    return new Proxy(docTarget, {
        get(t, prop) {
            if (prop in t) return t[prop];
            return () => undefined;
        },
        set(t, prop, value) { t[prop] = value; return true; },
    });
}

function makeTimers() {
    let nextId = 1;
    const pending = new Map();
    const schedule = (kind) => (fn, delay, ...args) => {
        const id = nextId++;
        pending.set(id, {kind, fn, delay, args});
        return id;
    };
    return {
        pending,
        setTimeout: schedule('timeout'),
        clearTimeout: (id) => pending.delete(id),
        setInterval: schedule('interval'),
        clearInterval: (id) => pending.delete(id),
        runAll() {
            let guard = 0;
            while (pending.size && guard++ < 100) {
                const [id, timer] = pending.entries().next().value;
                pending.delete(id);
                timer.fn(...timer.args);
            }
        },
    };
}

function makeRFB() {
    const listeners = new Map();
    return {
        _rfbAppleARD: true,
        _rfbConnectionState: 'connecting',
        _ardDisplays: [],
        _ardSelectedDisplay: null,
        _ardHp: null,
        ardControlMode: 1,
        ardQualityPreset: 'adaptive',
        ardSelectedDisplay: null,
        viewOnly: false,
        listeners,
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        sendCredentials() {},
        focus() {},
        disconnect() { this.disconnected = true; },
        ardOnVirtualDisplay() { return false; },
        _ardHpOffered() { return true; },
        requestFullUpdate() {},
    };
}

function makeUI(timers, settings = {}) {
    return {
        connected: false,
        desktopName: 'Test Mac',
        rfb: undefined,
        settings: {...settings},
        statuses: [],
        forced: [],
        updated: [],
        disabled: [],
        start() {},
        updateVisualState() {},
        showStatus(...args) { this.statuses.push(args); },
        openControlbar() {},
        keepControlbar() {},
        openConnectPanel() {},
        closeControlbar() {},
        updateViewOnly() {},
        getSetting(name) { return this.settings[name]; },
        forceSetting(name, value) { this.forced.push([name, value]); this.settings[name] = value; },
        updateSetting(name) { this.updated.push(name); },
        disableSetting(name) { this.disabled.push(name); },
        enableSetting() {},
        setCredentials() {},
        credentials() {},
        connect() {
            if (typeof this.rfb === 'undefined') this.rfb = makeRFB();
        },
        disconnect() {
            if (this.rfb) this.rfb.disconnect();
            this.connected = false;
        },
        connectFinished() { this.connected = true; },
        disconnectFinished() {
            this.connected = false;
            this.rfb = undefined;
        },
    };
}

function makeLocalStorage() {
    const data = new Map();
    return {
        data,
        getItem: (key) => (data.has(key) ? data.get(key) : null),
        setItem: (key, value) => data.set(key, String(value)),
        removeItem: (key) => data.delete(key),
        clear: () => data.clear(),
    };
}

// ---------------------------------------------------------------------------
// Load one viewer page.
// ---------------------------------------------------------------------------

async function loadViewer({search = '', settings = {}} = {}) {
    const elements = new Map();
    const timers = makeTimers();
    const document = makeDocument(elements);
    const windowListeners = new Map();
    const window = {
        location: {
            search,
            href: 'http://localhost/ard.html' + search,
            protocol: 'http:',
            hostname: 'localhost',
            port: '',
            pathname: '/ard.html',
        },
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const fns = windowListeners.get(type) || [];
            const i = fns.indexOf(fn);
            if (i >= 0) fns.splice(i, 1);
        },
        dispatch(type, detail) {
            for (const fn of [...(windowListeners.get(type) || [])]) {
                fn({type, detail});
            }
        },
        listenerCount(type) { return (windowListeners.get(type) || []).length; },
    };
    const UI = makeUI(timers, settings);
    const Log = {Error() {}, Warn() {}, Info() {}, Debug() {}};
    const imports = {
        UI,
        Log,
        encodingArdHalftone: 9,
        encodingArdGray16: 10,
        encodingArdThousands: 11,
        displayPanelEntries: Display.displayPanelEntries,
        displayStatus: Display.displayStatus,
        displayPickerVisible: Display.displayPickerVisible,
        resolutionModel: Display.resolutionModel,
        localScaleChoices: Display.localScaleChoices,
        localScaleId: Display.localScaleId,
        lowResourceQualityChoices: Display.lowResourceQualityChoices,
        additionalDisplayModel: Display.additionalDisplayModel,
        VideoSink: {isSupported: () => Promise.resolve(false)},
        MEDIA_SUBPROTOCOL: 'media',
        parseDisplayRequest: () => null,
        reconnectDelay,
    };
    const performance = {now: () => 0};
    const localStorage = makeLocalStorage();
    const navigator = {clipboard: {readText: async () => ''}};
    const fetch = async () => ({ok: true, json: async () => ({})});

    const factory = new Function(
        '__imports', '__elements', '__timers', '__window',
        'window', 'document', 'localStorage', 'navigator', 'performance', 'fetch',
        'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Image',
        'return (async () => {\n' + viewerSource() + EPILOGUE + '\n})();');

    const viewer = await factory(
        imports, elements, timers, window,
        window, document, localStorage, navigator, performance, fetch,
        timers.setTimeout, timers.clearTimeout, timers.setInterval,
        timers.clearInterval, () => makeElement('image', elements).proxy);

    return {viewer, UI, elements, timers, localStorage, window};
}

// A remote-clicker overlay with the DOM shape remote-clicker.js builds:
// a container, unlabelled buttons and checkboxes.
function addClicker(elements) {
    const clicker = elements.get('rmacdp-clicker') ||
        makeElement('rmacdp-clicker', elements);
    const button = makeElement('rmacdp-clicker button', elements);
    const checkbox = makeElement('rmacdp-clicker input', elements);
    clicker.target.querySelectorAll = () => [button.proxy, checkbox.proxy];
    return {clicker, button, checkbox};
}

// An element the page has not touched yet is not in the map; the fake
// document would create it on demand, so do the same here.
function element(elements, id) {
    return elements.get(id) || makeElement(id, elements);
}

function connectARD(viewer) {
    viewer.UI.connect();
    const rfb = viewer.UI.rfb;
    rfb._rfbAppleARD = true;
    rfb._ardDisplays = [];
    rfb.ardQualityPreset = 'adaptive';
    return rfb;
}

// ---------------------------------------------------------------------------
// Display switch events
// ---------------------------------------------------------------------------

test('display-switch events are wired on window', async () => {
    const {viewer} = await loadViewer();

    assert.equal(viewer.window.listenerCount('rmacdp-display-switch'), 1);
    assert.equal(viewer.window.listenerCount('rmacdp-display-ready'), 1);
    assert.equal(viewer.window.listenerCount('rmacdp-display-timeout'), 1);
});

test('switching blocks control buttons and the clicker but keeps Disconnect', async () => {
    const {viewer, elements} = await loadViewer();
    const {clicker, button, checkbox} = addClicker(elements);

    viewer.window.dispatch('rmacdp-display-switch',
        {displayId: 3, width: 1920, height: 1080});

    assert.equal(elements.get('noVNC_quality_button').target.disabled, true);
    assert.equal(elements.get('noVNC_display_button').target.disabled, true);
    assert.equal(elements.get('noVNC_keyboard_button').target.disabled, true);
    assert.equal(button.target.disabled, true);
    assert.equal(checkbox.target.disabled, true);
    assert.equal(clicker.proxy.getAttribute('inert'), '');
    assert.equal(clicker.proxy.getAttribute('aria-disabled'), 'true');
    assert.equal(clicker.target.style.pointerEvents, 'none');
    assert.equal(elements.get('html').classes.has('ard_display_switching'), true);

    // Recovery must stay possible while the picture is stale.
    assert.ok(!element(elements, 'noVNC_disconnect_button').target.disabled);

    const [text] = viewer.UI.statuses.at(-1);
    assert.match(text, /Switching to display 3/);
    assert.match(text, /paused/);
});

test('ready restores each control to its previous state and clears the overlay', async () => {
    const {viewer, elements} = await loadViewer();
    const {clicker, button} = addClicker(elements);
    // A control that was legitimately disabled must stay disabled.
    elements.get('noVNC_quality_button').target.disabled = true;

    viewer.window.dispatch('rmacdp-display-switch', {displayId: 2});
    viewer.window.dispatch('rmacdp-display-ready',
        {displayId: 2, width: 2560, height: 1440});

    assert.equal(elements.get('noVNC_quality_button').target.disabled, true);
    assert.equal(elements.get('noVNC_display_button').target.disabled, false);
    assert.equal(button.target.disabled, false);
    assert.equal(clicker.proxy.getAttribute('inert'), null);
    assert.equal(clicker.proxy.getAttribute('aria-disabled'), null);
    assert.equal(elements.get('html').classes.has('ard_display_switching'), false);
    assert.equal(viewer.display.switchState(), null);

    const [text] = viewer.UI.statuses.at(-1);
    assert.match(text, /Display ready/);
    assert.match(text, /2560 × 1440/);
});

test('ready while observing says the observer stays view-only', async () => {
    const {viewer, UI} = await loadViewer();
    const rfb = connectARD(viewer);
    rfb.viewOnly = true;

    viewer.window.dispatch('rmacdp-display-switch', {displayId: 1});
    viewer.window.dispatch('rmacdp-display-ready', {displayId: 1});

    const [text] = UI.statuses.at(-1);
    assert.match(text, /Still observing/);
});

test('timeout keeps controls blocked and gives reconnect guidance', async () => {
    const {viewer, UI, elements} = await loadViewer();
    const rfb = connectARD(viewer);
    rfb.viewOnly = true;

    viewer.window.dispatch('rmacdp-display-switch', {displayId: 4});
    viewer.window.dispatch('rmacdp-display-timeout',
        {displayId: 4, reason: 'no frame'});

    assert.equal(elements.get('noVNC_quality_button').target.disabled, true);
    assert.ok(!element(elements, 'noVNC_disconnect_button').target.disabled);
    assert.notEqual(viewer.display.switchState(), null);

    const [text, type] = UI.statuses.at(-1);
    assert.equal(type, 'warn');
    assert.match(text, /timed out/);
    assert.match(text, /no frame/);
    assert.match(text, /Reconnect/);
    assert.match(text, /Observe mode stays on/);
});

test('teardown clears a pending switch and unblocks controls', async () => {
    const {viewer, UI, elements} = await loadViewer({search: EMBEDDED_SEARCH});
    connectARD(viewer);
    viewer.window.dispatch('rmacdp-display-switch', {displayId: 9});
    assert.equal(elements.get('noVNC_quality_button').target.disabled, true);

    UI.disconnectFinished({detail: {clean: false}});

    assert.equal(viewer.display.blocked(), null);
    assert.equal(viewer.display.switchState(), null);
    assert.equal(elements.get('noVNC_quality_button').target.disabled, false);
    assert.equal(elements.get('html').classes.has('ard_display_switching'), false);
});

test('a new connection clears a stale switch block', async () => {
    const {viewer} = await loadViewer();
    viewer.window.dispatch('rmacdp-display-switch', {displayId: 1});
    assert.notEqual(viewer.display.blocked(), null);

    viewer.UI.connect();

    assert.equal(viewer.display.blocked(), null);
});

// ---------------------------------------------------------------------------
// Quality list, scale labels and the panel's availability
// ---------------------------------------------------------------------------

test('quality slider sync updates the panel quality list', async () => {
    const {viewer, UI, elements} = await loadViewer();
    const rfb = connectARD(viewer);
    const select = elements.get('noVNC_display_quality');
    select.target.dataset.filled = '1';
    select.target.options = [
        {value: 'adaptive'}, {value: 'millions'}, {value: 'gray'},
    ];

    rfb.ardQualityPreset = 'gray';
    viewer.display.syncQuality();

    assert.equal(select.target.value, 'gray');
});

test('scale labels tell remote resizing apart from actual size and clipping', async () => {
    const {viewer} = await loadViewer();
    const state = viewer.display.localScaleState;

    assert.equal(state('scale', false).id, 'fit');
    assert.equal(state('remote', true).id, 'remote');
    assert.equal(state('remote', true).resize, 'remote');
    assert.equal(state('off', true).id, 'actual');
    assert.equal(state('off', false).id, 'actual-overflow');

    const remote = viewer.display.scaleChoices('remote')
        .find(c => c.id === 'remote');
    assert.match(remote.label, /Remote resizing/);
    assert.match(remote.label, /not negotiated/);
    assert.match(remote.hint, /does not negotiate/);
    assert.equal(remote.clip, null, 'remote must not decide clipping');

    const overflow = viewer.display.scaleChoices('actual-overflow')
        .find(c => c.id === 'actual-overflow');
    assert.match(overflow.label, /not clipped/);
    assert.equal(overflow.clip, false);

    // The extra entries exist only while the setting needs them.
    assert.equal(viewer.display.scaleChoices('fit').some(c => c.id === 'remote'), false);
});

test('the panel stays available for Standard scale and quality without a display list', async () => {
    const {viewer, UI, elements} = await loadViewer({
        search: '?showArdDisplaySelect=false',
    });
    const rfb = connectARD(viewer);

    viewer.display.updateMenu();

    assert.equal(elements.get('noVNC_display_button').classes.has('noVNC_hidden'), false);
    assert.match(elements.get('noVNC_display_status').target.textContent,
        /No display list/);
    assert.equal(elements.get('noVNC_display_quality_row').classes.has('noVNC_hidden'), false);
    assert.equal(elements.get('noVNC_display_scale').target.dataset.filled, '1');
    assert.equal(elements.get('noVNC_display_scale').target.value, 'fit');
    assert.equal(elements.get('noVNC_display_quality').target.value, 'adaptive');
    assert.equal(rfb._ardDisplays.length, 0);
});

test('the panel reports remote resizing from the real resize setting', async () => {
    const {viewer, UI, elements} = await loadViewer();
    connectARD(viewer);
    UI.settings.resize = 'remote';
    UI.settings.view_clip = true;

    viewer.display.updateControls();

    assert.equal(elements.get('noVNC_display_scale').target.value, 'remote');
    assert.match(elements.get('noVNC_display_scale').target.dataset.choices, /remote/);
    assert.match(elements.get('noVNC_display_scale_hint').target.textContent,
        /does not negotiate/);
});

// ---------------------------------------------------------------------------
// Shared / exclusive / view-only checkboxes
// ---------------------------------------------------------------------------

test('one mode is reflected by exactly one checkbox', async () => {
    const {viewer, UI, elements} = await loadViewer();
    connectARD(viewer);

    for (const mode of [0, 1, 2]) {
        viewer.control.set(mode);
        const checked = ['noVNC_setting_view_only', 'noVNC_setting_shared',
                         'noVNC_setting_exclusive_control']
            .filter(id => elements.get(id).target.checked);
        assert.equal(checked.length, 1, 'mode ' + mode + ' must check exactly one box');
        assert.equal(UI.rfb.ardControlMode, mode);
        assert.equal(viewer.control.current(), mode);
    }
});

test('unchecking Exclusive returns to Observe, not silently to Shared', async () => {
    const {viewer, UI, elements} = await loadViewer();
    connectARD(viewer);
    viewer.control.set(0);

    const exclusive = elements.get('noVNC_setting_exclusive_control');
    exclusive.target.checked = true;
    exclusive.listeners.get('change')[0]();
    assert.equal(UI.rfb.ardControlMode, 2);
    assert.equal(viewer.control.lastNonExclusive(), 0);

    exclusive.target.checked = false;
    exclusive.listeners.get('change')[0]();
    assert.equal(UI.rfb.ardControlMode, 0);
    assert.equal(elements.get('noVNC_setting_view_only').target.checked, true);
});

test('unchecking Shared goes to Observe and unchecking View only returns to Shared', async () => {
    const {viewer, UI, elements} = await loadViewer();
    connectARD(viewer);

    viewer.control.set(1);
    const shared = elements.get('noVNC_setting_shared');
    shared.target.checked = false;
    shared.listeners.get('change')[0]();
    assert.equal(UI.rfb.ardControlMode, 0);

    viewer.control.set(0);
    const viewOnly = elements.get('noVNC_setting_view_only');
    viewOnly.target.checked = false;
    viewer.UI.updateViewOnly();
    assert.equal(UI.rfb.ardControlMode, 1);
    assert.equal(elements.get('noVNC_setting_shared').target.checked, true);
});

test('refreshing the boxes without apply changes no session mode', async () => {
    const {viewer, UI, elements} = await loadViewer();
    connectARD(viewer);
    UI.rfb.ardControlMode = 1;

    viewer.control.set(0, {apply: false});

    assert.equal(UI.rfb.ardControlMode, 1);
    assert.equal(elements.get('noVNC_setting_view_only').target.checked, true);
    assert.equal(elements.get('noVNC_setting_shared').target.checked, false);
});
