// Remote auto-clicker for the macRDP viewer.
//
// The controller is exported without touching the DOM so it can be tested
// offline. The browser bootstrap below runs only when a document exists.

const DEFAULT_INTERVAL_MS = 500;

// A swallowed selection release is only ours for this long. After that it is
// treated as lost, so a stale flag cannot eat a later click's mouse-up.
const RELEASE_SWALLOW_MS = 1000;

// Display switch states reported by ARD's window events. A switch holds every
// clicker action until the Mac confirms the new picture; a timeout keeps them
// held until the session is torn down.
const DISPLAY_SWITCH_IDLE = 'idle';
const DISPLAY_SWITCH_PENDING = 'pending';
const DISPLAY_SWITCH_BLOCKED = 'blocked';
const DISPLAY_SWITCH_MESSAGE =
    'Display switching. Input is off until the Mac confirms.';
const DISPLAY_BLOCKED_MESSAGE =
    'Display change was not confirmed. Reconnect to the Mac.';

export function createClicker({
    ui,
    isConnected,
    intervalMs = DEFAULT_INTERVAL_MS,
    setIntervalFn = (callback, delay) => setInterval(callback, delay),
    clearIntervalFn = (id) => clearInterval(id),
    clearTimeoutFn = (id) => clearTimeout(id),
    now = () => Date.now(),
    onChange = () => {},
}) {
    const state = {
        choosing: false,
        timer: null,
        client: null,
        canvas: null,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        background: false,
        optInBackground: false,
        releaseTargetClick: false,
        releaseTargetAt: 0,
        display: null,
        displaySwitch: DISPLAY_SWITCH_IDLE,
        message: '',
    };

    function client() {
        return ui.rfb || null;
    }

    function connected() {
        return Boolean(isConnected() && client());
    }

    function controlling() {
        return connected() && !client().viewOnly;
    }

    function snapshot() {
        return {
            hasConnection: connected(),
            controlling: controlling(),
            autoClicking: state.timer !== null,
            choosing: state.choosing,
            background: state.background,
            optInBackground: state.optInBackground,
            displaySwitch: state.displaySwitch,
            message: state.message,
        };
    }

    function displaySwitching() {
        return state.displaySwitch !== DISPLAY_SWITCH_IDLE;
    }

    function displaySwitchMessage() {
        return state.displaySwitch === DISPLAY_SWITCH_BLOCKED
            ? DISPLAY_BLOCKED_MESSAGE : DISPLAY_SWITCH_MESSAGE;
    }

    function notify() {
        onChange(snapshot());
    }

    // Apply a control mode through the settings UI, then through ARD's own
    // SetMode. ARD keeps the server mode and noVNC's local viewOnly gate as
    // separate values: the viewOnly setter grabs or releases the keyboard,
    // while the ardControlMode setter only changes the wire mode.
    function applyMode(mode) {
        const rfb = client();
        if (!rfb) return;
        ui.forceSetting('view_only', mode === 0);
        if (typeof ui.updateViewOnly === 'function') ui.updateViewOnly();
        if (rfb._rfbAppleARD) {
            if (typeof rfb.ardControlMode === 'number' && rfb.ardControlMode !== mode) {
                rfb.ardControlMode = mode;
            }
            if (rfb.viewOnly !== (mode === 0)) rfb.viewOnly = (mode === 0);
        }
    }

    // Release held keys while the local gate is still open. noVNC's viewOnly
    // setter stores the flag first and only then ungrabs the keyboard, whose
    // key-up events are dropped by sendKey while the flag is set. Releasing
    // first is the difference between a clean hand-off and a stuck key on the
    // remote desktop.
    function releaseKeys(rfb) {
        const keyboard = rfb._keyboard;
        if (!keyboard) return;
        const wasBlocked = rfb.viewOnly;
        if (wasBlocked) rfb._viewOnly = false;
        try {
            if (typeof keyboard._allKeysUp === 'function') {
                keyboard._allKeysUp();
                return;
            }
            const held = keyboard._keyDownList;
            if (!held || typeof rfb.sendKey !== 'function') return;
            for (const code of Object.keys(held)) {
                const keysym = held[code];
                delete held[code];
                rfb.sendKey(keysym, code, false);
            }
        } finally {
            if (wasBlocked) rfb._viewOnly = true;
        }
    }

    // Release a mouse button that was still held when focus was lost. RFB
    // tracks the mask on the client; the server only learns about the release
    // if a pointer event with mask 0 is sent. A press does not update
    // _mousePos, so a drag can have a held mask and no usable position: send
    // the release anyway, or the remote button stays down.
    function releasePointer(rfb) {
        const mask = rfb._mouseButtonMask | 0;
        if (!mask) return;
        const position = rfb._mousePos;
        const x = position && Number.isFinite(position.x) ? position.x : 0;
        const y = position && Number.isFinite(position.y) ? position.y : 0;
        const wasBlocked = rfb.viewOnly;
        if (wasBlocked) rfb._viewOnly = false;
        try {
            rfb._sendMouse(x, y, 0);
        } finally {
            rfb._mouseButtonMask = 0;
            if (wasBlocked) rfb._viewOnly = true;
        }
    }

    // A delayed mouse move would otherwise fire after the hand-off and send at
    // the old position with whatever mask is current by then.
    function clearPendingMouseMove(rfb) {
        if (rfb._mouseMoveTimer === null || rfb._mouseMoveTimer === undefined) return;
        clearTimeoutFn(rfb._mouseMoveTimer);
        rfb._mouseMoveTimer = null;
    }

    function releaseControl() {
        const rfb = client();
        if (!rfb) return;
        // Return held keys and buttons first, then always restore Observe even
        // if a release write fails on a dead connection.
        try { releaseKeys(rfb); } catch { /* still restore the mode */ }
        try { releasePointer(rfb); } catch { /* still restore the mode */ }
        clearPendingMouseMove(rfb);
        applyMode(0);
    }

    // Keep the ARD session able to accept synthetic clicks, but block ordinary
    // keyboard and mouse input locally. Releasing the held input first keeps
    // the key-up and pointer-up from being dropped by the gate below.
    function blockInput(rfb) {
        try { releaseKeys(rfb); } catch { /* still block input */ }
        try { releasePointer(rfb); } catch { /* still block input */ }
        clearPendingMouseMove(rfb);
        if (rfb._rfbAppleARD && typeof rfb.ardControlMode === 'number' &&
            rfb.ardControlMode !== 1) {
            rfb.ardControlMode = 1;
        }
        if (!rfb.viewOnly) rfb.viewOnly = true;
    }

    // Display identity and topology. ARD ids change when the display setup
    // does (locking the screen is enough), and a different display can have
    // exactly the same framebuffer size, so canvas width/height alone cannot
    // tell that the selected target moved.
    function displayTarget(rfb) {
        if (!rfb || !rfb._rfbAppleARD) return null;
        const selected = typeof rfb._ardSelectedDisplay === 'number'
            ? rfb._ardSelectedDisplay : null;
        const displays = Array.isArray(rfb._ardDisplays) ? rfb._ardDisplays : [];
        const topology = displays
            .map(d => [d.id, d.x, d.y, d.fbX, d.fbY, d.w, d.h].join(':'))
            .sort()
            .join('|');
        return String(selected) + '@' + topology;
    }

    function stop(message = '') {
        if (state.timer !== null) clearIntervalFn(state.timer);
        state.timer = null;
        state.client = null;
        state.canvas = null;
        state.choosing = false;
        state.background = false;
        state.releaseTargetClick = false;
        state.releaseTargetAt = 0;
        state.display = null;
        if (message) state.message = message;
        notify();
    }

    function toggleControl() {
        if (!connected()) return;
        if (displaySwitching()) {
            state.message = displaySwitchMessage();
            notify();
            return;
        }
        const rfb = client();

        if (!rfb.viewOnly) {
            releaseControl();
            stop('Control released.');
            return;
        }

        if (state.timer !== null) stop('Control resumed; auto-click stopped.');
        state.background = false;
        applyMode(1);
        if (typeof rfb.focus === 'function') rfb.focus({ preventScroll: true });
        state.message = 'Control on.';
        notify();
    }

    function toggleAutoClick() {
        if (displaySwitching()) {
            state.message = displaySwitchMessage();
            notify();
            return;
        }
        if (state.timer !== null || state.choosing) {
            cancel();
            return;
        }
        if (!controlling()) {
            state.message = 'Choose Control remote first.';
            notify();
            return;
        }
        state.choosing = true;
        state.releaseTargetClick = false;
        state.releaseTargetAt = 0;
        state.message = 'Click a point on this desktop.';
        notify();
    }

    function setBackgroundOptIn(enabled) {
        state.optInBackground = Boolean(enabled);
        if (!state.optInBackground && state.background) {
            releaseControl();
            stop('Background clicking disabled.');
            return;
        }
        notify();
    }

    function selectTarget(event) {
        if (displaySwitching()) return false;
        if (!state.choosing || !controlling() || event.button !== 0) return false;
        const canvas = event.target;
        if (!canvas || canvas.tagName !== 'CANVAS') return false;

        event.preventDefault();
        event.stopImmediatePropagation();
        state.releaseTargetClick = true;
        state.releaseTargetAt = now();

        const bounds = canvas.getBoundingClientRect();
        if (!bounds.width || !bounds.height || !canvas.width || !canvas.height) {
            stop('Desktop is unavailable.');
            return true;
        }

        state.choosing = false;
        state.client = client();
        state.canvas = canvas;
        state.width = canvas.width;
        state.height = canvas.height;
        state.x = (event.clientX - bounds.left) / bounds.width;
        state.y = (event.clientY - bounds.top) / bounds.height;
        state.display = displayTarget(state.client);

        // The target click is swallowed above, so put focus back on the canvas
        // ourselves for subsequent keyboard input.
        if (typeof state.client.focus === 'function') {
            state.client.focus({ preventScroll: true });
        }

        state.timer = setIntervalFn(tick, intervalMs);
        state.message = '2 clicks/sec';
        notify();
        return true;
    }

    function tick() {
        // A tick queued before a switch can still run after the interval was
        // cleared. Never bypass the local gate for it.
        if (displaySwitching()) return;
        const rfb = state.client;
        const canvas = state.canvas;
        if (!rfb || !canvas || !connected() || client() !== rfb ||
            canvas.isConnected === false ||
            canvas.width !== state.width || canvas.height !== state.height ||
            displayTarget(rfb) !== state.display) {
            const wasBackground = state.background;
            if (wasBackground) releaseControl();
            stop('Desktop changed. Select the point again.');
            return;
        }

        const bounds = canvas.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return;
        const x = state.x * bounds.width;
        const y = state.y * bounds.height;

        // noVNC blocks synthetic input while viewOnly is set. Clear only the
        // local gate for the duration of this tick, then restore it before any
        // other event can run.
        const wasBlocked = rfb.viewOnly;
        if (wasBlocked) rfb._viewOnly = false;
        try {
            rfb._sendMouse(x, y, 1);
            rfb._sendMouse(x, y, 0);
        } catch {
            try {
                rfb._sendMouse(x, y, 0);
            } catch {
                // The connection is gone; keep the local state consistent.
            }
            rfb._mouseButtonMask = 0;
            if (state.background) releaseControl();
            stop('Click failed. Select the point again.');
        } finally {
            if (wasBlocked) rfb._viewOnly = true;
        }
    }

    function cancel(message = '') {
        const wasBackground = state.background;
        if (wasBackground) releaseControl();
        stop(message || (wasBackground ? 'Auto-click stopped.' : ''));
    }

    function onWindowBlur() {
        state.releaseTargetClick = false;
        state.releaseTargetAt = 0;
        if (!connected()) {
            stop();
            return;
        }
        if (state.choosing) {
            stop('Selection cancelled.');
            return;
        }
        if (state.timer !== null && state.optInBackground) {
            blockInput(client());
            state.background = true;
            state.message = 'Input paused. Background clicks are running.';
            notify();
            return;
        }
        const wasControlling = !client().viewOnly;
        if (wasControlling) releaseControl();
        stop(wasControlling ? 'Input paused.' : '');
    }

    function onWindowFocus() {
        // Never regain control silently: the user must press Control remote.
        if (state.background) {
            state.message = 'Input paused. Click Control remote to resume.';
            notify();
        }
    }

    // ARD dispatches these synchronously from the protocol layer. The switch
    // event arrives while input is still allowed, before ARD closes its own
    // guard, so held input must be returned here: releaseControl goes through
    // the still-open gate first and only then restores Observe.
    function onDisplaySwitch() {
        if (state.displaySwitch !== DISPLAY_SWITCH_BLOCKED) {
            state.displaySwitch = DISPLAY_SWITCH_PENDING;
        }
        // Cancel even when the display goes A→B→A between ticks: the tick's
        // topology check cannot see a switch that completed between runs.
        releaseControl();
        stop(displaySwitchMessage());
    }

    // A confirmed switch ends the pending hold but never gives control back:
    // the user has to press Control remote again.
    function onDisplayReady() {
        if (state.displaySwitch !== DISPLAY_SWITCH_PENDING) return;
        state.displaySwitch = DISPLAY_SWITCH_IDLE;
        state.message = 'Display ready. Press Control remote to resume.';
        notify();
    }

    // Fail closed: after a timeout the clicker stays blocked, even if a late
    // ready arrives, until the session is torn down.
    function onDisplayTimeout(detail) {
        state.displaySwitch = DISPLAY_SWITCH_BLOCKED;
        releaseControl();
        stop((detail && detail.message) || DISPLAY_BLOCKED_MESSAGE);
    }

    function onDisconnect() {
        releaseControl();
        state.displaySwitch = DISPLAY_SWITCH_IDLE;
        stop();
    }

    function refreshConnection() {
        if (!connected()) {
            if (state.timer !== null || state.choosing) releaseControl();
            state.displaySwitch = DISPLAY_SWITCH_IDLE;
            stop();
            return;
        }
        if (state.timer !== null && state.client !== client()) {
            if (state.background) releaseControl();
            stop('Desktop changed. Select the point again.');
            return;
        }
        notify();
    }

    function consumeSelectionRelease(button) {
        if (!state.releaseTargetClick || button !== 0) return false;
        state.releaseTargetClick = false;
        // If the selection's own mouseup was lost (released outside the
        // window), do not swallow a later click's release and strand the
        // remote button down.
        return now() - state.releaseTargetAt <= RELEASE_SWALLOW_MS;
    }

    // Any new press means the selection's mouseup never arrived: forget the
    // pending swallow so the new click's release reaches the server.
    function onPointerDown(event) {
        if (!state.releaseTargetClick) return;
        const selecting = state.choosing && event && event.target &&
            event.target.tagName === 'CANVAS';
        if (selecting) return;
        state.releaseTargetClick = false;
        state.releaseTargetAt = 0;
    }

    return {
        toggleControl,
        toggleAutoClick,
        setBackgroundOptIn,
        selectTarget,
        onWindowBlur,
        onWindowFocus,
        onDisplaySwitch,
        onDisplayReady,
        onDisplayTimeout,
        onDisconnect,
        refreshConnection,
        cancel,
        consumeSelectionRelease,
        onPointerDown,
        state: snapshot,
    };
}

async function bootstrap() {
    const { default: UI } = await import('./noVNC/app/ui.js');
    if (document.getElementById('rmacdp-clicker')) return;

    const container = document.getElementById('noVNC_container');
    if (!container) return;

    const controls = document.createElement('div');
    controls.id = 'rmacdp-clicker';
    const control = document.createElement('button');
    const action = document.createElement('button');
    const backgroundLabel = document.createElement('label');
    const background = document.createElement('input');
    const feedback = document.createElement('span');
    controls.style.cssText = [
        'position:fixed', 'top:12px', 'right:12px', 'z-index:12', 'display:flex',
        'align-items:center', 'gap:8px', 'background:#20252d', 'color:white',
        'padding:8px', 'border-radius:6px', 'font:13px system-ui',
    ].join(';');
    action.type = 'button';
    control.type = 'button';
    background.type = 'checkbox';
    backgroundLabel.textContent = 'Keep clicking in background';
    backgroundLabel.title = 'Continue the selected clicks when this window loses focus. Ordinary input stays off.';
    backgroundLabel.append(background);
    feedback.setAttribute('role', 'status');
    controls.append(control, action, backgroundLabel, feedback);
    document.body.append(controls);

    const clicker = createClicker({
        ui: UI,
        isConnected: () => document.documentElement.classList.contains('noVNC_connected') &&
            Boolean(UI.rfb),
        onChange: refresh,
    });

    function refresh(current = clicker.state()) {
        const switching = current.displaySwitch !== 'idle';
        controls.hidden = !current.hasConnection;
        controls.style.display = current.hasConnection ? 'flex' : 'none';
        control.disabled = switching;
        action.disabled = switching;
        control.textContent = current.controlling ? 'Release control' : 'Control remote';
        action.hidden = !(current.controlling || current.autoClicking);
        action.textContent = current.autoClicking || current.choosing
            ? 'Stop Auto-click' : 'Auto-click';
        backgroundLabel.hidden = !current.autoClicking;
        background.checked = current.optInBackground;
        feedback.textContent = current.message;
    }

    action.addEventListener('click', () => clicker.toggleAutoClick());
    control.addEventListener('click', () => {
        if (clicker.state().hasConnection) clicker.toggleControl();
    });
    background.addEventListener('change', () => {
        clicker.setBackgroundOptIn(background.checked);
    });
    window.addEventListener('mousedown', event => clicker.onPointerDown(event), true);
    container.addEventListener('mousedown', event => clicker.selectTarget(event), true);
    window.addEventListener('mouseup', event => {
        if (!clicker.consumeSelectionRelease(event.button)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
    }, true);
    window.addEventListener('keydown', event => {
        const current = clicker.state();
        if (event.key === 'Escape' && (current.choosing || current.autoClicking)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            clicker.cancel();
        }
    }, true);
    window.addEventListener('blur', () => clicker.onWindowBlur());
    window.addEventListener('focus', () => clicker.onWindowFocus());
    window.addEventListener('pagehide', () => clicker.onDisconnect());
    // ARD dispatches these synchronously around a display switch. They are
    // handled in order: switch, then ready or timeout.
    window.addEventListener('rmacdp-display-switch', () => clicker.onDisplaySwitch());
    window.addEventListener('rmacdp-display-ready', event =>
        clicker.onDisplayReady(event && event.detail));
    window.addEventListener('rmacdp-display-timeout', event =>
        clicker.onDisplayTimeout(event && event.detail));
    new MutationObserver(() => clicker.refreshConnection())
        .observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    refresh();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    bootstrap().catch(() => {});
}
