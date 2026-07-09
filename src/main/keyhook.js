'use strict';

// Global keyboard/mouse hook via uiohook-napi (runs in the main process).
// Filters OS key-repeat, maps special keys, and forwards events to the caller
// only while the relevant settings are enabled.

const { systemPreferences } = require('electron');

// Load the native module defensively so a missing/broken build can never crash
// the app on boot — the hook simply reports 'error' instead.
let uIOhook = null;
let UiohookKey = null;
try {
  ({ uIOhook, UiohookKey } = require('uiohook-napi'));
} catch (err) {
  uIOhook = null;
  UiohookKey = null;
}

let hookStatus = 'ok'; // 'ok' | 'permission-needed' | 'error'
let started = false;
const heldKeys = new Set();

function mapKey(keycode) {
  if (!UiohookKey) {
    return 'generic';
  }
  switch (keycode) {
    case UiohookKey.Space:
      return 'space';
    case UiohookKey.Enter:
      return 'enter';
    case UiohookKey.Backspace:
      return 'backspace';
    default:
      return 'generic';
  }
}

function registerListeners({ getSettings, onKey, onMouse }) {
  uIOhook.on('keydown', (event) => {
    const keycode = event.keycode;
    // OS auto-repeat: the key is already held, so ignore the repeated down.
    if (heldKeys.has(keycode)) {
      return;
    }
    heldKeys.add(keycode);
    if (!getSettings().enabled) {
      return;
    }
    onKey({ type: 'down', key: mapKey(keycode), keycode });
  });

  uIOhook.on('keyup', (event) => {
    const keycode = event.keycode;
    heldKeys.delete(keycode);
    if (!getSettings().enabled) {
      return;
    }
    onKey({ type: 'up', key: mapKey(keycode), keycode });
  });

  uIOhook.on('mousedown', () => {
    const settings = getSettings();
    if (!settings.enabled || !settings.mouseSounds) {
      return;
    }
    onMouse({ type: 'down' });
  });

  uIOhook.on('mouseup', () => {
    const settings = getSettings();
    if (!settings.enabled || !settings.mouseSounds) {
      return;
    }
    onMouse({ type: 'up' });
  });
}

function start({ getSettings, onKey, onMouse }) {
  if (started) {
    return hookStatus;
  }

  const isMac = process.platform === 'darwin';

  // On macOS, accessibility trust is required to receive events. Detect the
  // missing-permission case up front (uIOhook.start() often does not throw in
  // that situation — it simply never delivers events).
  let macTrusted = true;
  if (isMac) {
    try {
      macTrusted = systemPreferences.isTrustedAccessibilityClient(false);
    } catch (err) {
      macTrusted = false;
    }
  }

  if (!uIOhook) {
    hookStatus = 'error';
    return hookStatus;
  }

  registerListeners({ getSettings, onKey, onMouse });

  try {
    uIOhook.start();
    started = true;
    hookStatus = isMac && !macTrusted ? 'permission-needed' : 'ok';
  } catch (err) {
    // On macOS a start failure is virtually always a permissions issue.
    hookStatus = isMac ? 'permission-needed' : 'error';
  }

  return hookStatus;
}

function stop() {
  if (!uIOhook || !started) {
    return;
  }
  try {
    uIOhook.stop();
  } catch (err) {
    // Ignore; we're shutting down.
  }
  started = false;
  heldKeys.clear();
}

function getStatus() {
  return hookStatus;
}

module.exports = { start, stop, getStatus };
