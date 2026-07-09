'use strict';

// Settings persistence for KlackIt.
// - Loads settings.json from the userData directory, merged over defaults.
// - Ignores unknown keys and defensively validates types.
// - Debounced save (200 ms) so rapid slider drags don't hammer the disk.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULTS = Object.freeze({
  enabled: true,
  packId: 'topre',
  volume: 0.7,
  keyUpSounds: true,
  mouseSounds: false,
  enterDing: false,
  pitchVariation: true,
  launchAtLogin: false,
  language: 'auto'
});

const LANGUAGES = ['auto', 'en', 'fr'];
const SAVE_DEBOUNCE_MS = 200;

let current = { ...DEFAULTS };
let cachedPath = null;
let saveTimer = null;

function filePath() {
  if (!cachedPath) {
    cachedPath = path.join(app.getPath('userData'), 'settings.json');
  }
  return cachedPath;
}

// Merge an arbitrary object over the defaults, keeping only known keys whose
// type matches the default's type. Also clamps/normalizes constrained fields.
function sanitize(raw) {
  const out = { ...DEFAULTS };
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      if (Object.prototype.hasOwnProperty.call(raw, key)) {
        const value = raw[key];
        if (typeof value === typeof DEFAULTS[key]) {
          out[key] = value;
        }
      }
    }
  }
  out.volume = Math.min(1, Math.max(0, out.volume));
  if (!LANGUAGES.includes(out.language)) {
    out.language = DEFAULTS.language;
  }
  return out;
}

function applyLoginItem() {
  try {
    app.setLoginItemSettings({ openAtLogin: !!current.launchAtLogin });
  } catch (err) {
    // Not supported on every platform; ignore.
  }
}

function load() {
  try {
    const raw = fs.readFileSync(filePath(), 'utf8');
    current = sanitize(JSON.parse(raw));
  } catch (err) {
    // Missing or corrupt file — fall back to defaults.
    current = { ...DEFAULTS };
  }
  applyLoginItem();
  return getAll();
}

function getAll() {
  return { ...current };
}

function update(partial) {
  const previousLaunchAtLogin = current.launchAtLogin;
  current = sanitize({ ...current, ...partial });
  if (current.launchAtLogin !== previousLaunchAtLogin) {
    applyLoginItem();
  }
  scheduleSave();
  return getAll();
}

function scheduleSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(saveNow, SAVE_DEBOUNCE_MS);
  // Don't keep the process alive solely for a pending save; we flush on quit.
  if (saveTimer && typeof saveTimer.unref === 'function') {
    saveTimer.unref();
  }
}

function saveNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    fs.writeFileSync(filePath(), JSON.stringify(current, null, 2), 'utf8');
  } catch (err) {
    // Best-effort persistence; never crash on a write failure.
  }
}

module.exports = { DEFAULTS, load, getAll, update, saveNow };
