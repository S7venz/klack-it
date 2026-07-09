'use strict';

// KlackIt main process entry point. Owns the window lifecycle, tray, global
// hook, IPC surface, global shortcut and the --smoke-test harness.

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, globalShortcut, shell } = require('electron');

const settings = require('./settings');
const keyhook = require('./keyhook');
const tray = require('./tray');

// Autoplay policy MUST be set before the app is ready so the renderer's
// AudioContext starts without a user gesture (the window is often hidden).
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// The UI is a small static panel: software rendering costs nothing here and
// avoids a class of GPU-compositor glitches on Windows (frameless window
// painted blank or with its content vertically offset on some drivers).
app.disableHardwareAcceleration();

const isSmokeTest = process.argv.includes('--smoke-test');
const launchHidden = process.argv.includes('--hidden');

let win = null;
let isQuitting = false;
let packsManifest = { packs: [], common: {} };
// While true, the app must not auto-show the window (login-item / smoke launch).
// Cleared the first time the window is explicitly shown.
let suppressInitialShow = launchHidden || isSmokeTest;

// Smoke-test bookkeeping.
let smokeReady = false;
let smokePacks = 0;
let smokeAudioState = 'unknown';

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('activate', () => {
    if (!suppressInitialShow) {
      showWindow();
    }
  });
  // Keep running in the tray when the window is closed/hidden; quitting is explicit.
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => {
    isQuitting = true;
  });
  app.on('will-quit', onWillQuit);
  app.whenReady().then(onReady);
}

function onReady() {
  settings.load();
  loadPacks();
  registerIpc();
  createWindow();
  createTray();
  registerShortcut();

  const status = keyhook.start({
    getSettings: settings.getAll,
    onKey: (payload) => broadcast('key-event', payload),
    onMouse: (payload) => broadcast('mouse-event', payload)
  });

  if (isSmokeTest) {
    console.log('SMOKE: hook=' + status);
    setTimeout(evaluateSmoke, 8000);
  }
}

function onWillQuit() {
  globalShortcut.unregisterAll();
  keyhook.stop();
  tray.destroy();
  settings.saveNow();
}

function loadPacks() {
  const packsPath = path.join(__dirname, '..', '..', 'assets', 'sounds', 'packs.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(packsPath, 'utf8'));
    packsManifest = {
      packs: Array.isArray(parsed && parsed.packs) ? parsed.packs : [],
      common: parsed && parsed.common && typeof parsed.common === 'object' ? parsed.common : {}
    };
  } catch (err) {
    // Missing or invalid manifest — run with an empty pack list.
    packsManifest = { packs: [], common: {} };
  }
}

function createWindow() {
  if (win) {
    return win;
  }

  const isMac = process.platform === 'darwin';
  const options = {
    width: 440,
    height: 620,
    resizable: false,
    show: false,
    backgroundColor: '#0E0E13',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: path.join(__dirname, '..', 'preload.js'),
      backgroundThrottling: false
    }
  };

  if (isMac) {
    options.titleBarStyle = 'hiddenInset';
  } else {
    options.frame = false;
  }

  win = new BrowserWindow(options);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    if (suppressInitialShow) {
      if (process.platform === 'darwin' && app.dock) {
        app.dock.hide();
      }
    } else {
      showWindow();
    }
  });

  // Closing the window hides it to the tray unless we're really quitting.
  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      hideWindow();
    }
  });

  win.on('closed', () => {
    win = null;
  });

  // Self-heal: if the renderer ever dies or hangs, reload it instead of
  // leaving a dead window (sounds come back with it).
  win.webContents.on('render-process-gone', (event, details) => {
    if (details.reason !== 'clean-exit' && win && !win.isDestroyed()) {
      win.webContents.reload();
    }
  });

  win.on('unresponsive', () => {
    if (win && !win.isDestroyed()) {
      win.webContents.reload();
    }
  });

  return win;
}

function createTray() {
  try {
    tray.create({
      getSettings: settings.getAll,
      setSettings: applySettings,
      getPacks: () => packsManifest.packs,
      showWindow,
      toggleWindow,
      quit: quitApp
    });
  } catch (err) {
    // Tray creation can fail if the icon asset is missing; keep the app alive.
  }
}

function showWindow() {
  suppressInitialShow = false;
  createWindow();
  if (process.platform === 'darwin' && app.dock) {
    app.dock.show();
  }
  win.show();
  win.focus();
}

function hideWindow() {
  if (win) {
    win.hide();
  }
  if (process.platform === 'darwin' && app.dock) {
    app.dock.hide();
  }
}

function toggleWindow() {
  if (win && win.isVisible()) {
    hideWindow();
  } else {
    showWindow();
  }
}

function quitApp() {
  isQuitting = true;
  app.quit();
}

function broadcast(channel, payload) {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

// Single funnel for every settings mutation (IPC, tray, global shortcut):
// persist, refresh the tray menu, and broadcast to the renderer.
function applySettings(partial) {
  const merged = settings.update(partial || {});
  tray.rebuildMenu();
  broadcast('settings-changed', merged);
  return merged;
}

function registerIpc() {
  ipcMain.handle('get-settings', () => ({
    ...settings.getAll(),
    _hookStatus: keyhook.getStatus()
  }));

  ipcMain.handle('set-settings', (event, partial) => applySettings(partial));

  ipcMain.handle('get-packs', () => packsManifest);

  ipcMain.handle('get-platform', () => process.platform);

  ipcMain.handle('quit-app', () => {
    quitApp();
  });

  ipcMain.handle('open-accessibility-settings', () => {
    if (process.platform === 'darwin') {
      shell.openExternal(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
      );
    }
  });

  ipcMain.handle('renderer-ready', (event, info) => {
    onRendererReady(info || {});
  });
}

function registerShortcut() {
  try {
    globalShortcut.register('CommandOrControl+Alt+K', () => {
      applySettings({ enabled: !settings.getAll().enabled });
    });
  } catch (err) {
    // Another app may already own the shortcut; not fatal.
  }
}

function onRendererReady(info) {
  smokeReady = true;
  smokePacks = typeof info.packsLoaded === 'number' ? info.packsLoaded : 0;
  smokeAudioState = typeof info.audioState === 'string' ? info.audioState : 'unknown';
  if (isSmokeTest) {
    console.log('SMOKE: renderer-ready packs=' + smokePacks + ' audio=' + smokeAudioState);
  }
}

function evaluateSmoke() {
  const hook = keyhook.getStatus();
  const reasons = [];
  if (!smokeReady) {
    reasons.push('renderer-ready not received');
  }
  if (smokePacks < 8) {
    reasons.push('packs=' + smokePacks);
  }
  if (smokeAudioState !== 'running') {
    reasons.push('audio=' + smokeAudioState);
  }
  if (hook === 'error') {
    reasons.push('hook=error');
  }

  if (reasons.length === 0) {
    console.log('SMOKE OK');
    app.exit(0);
  } else {
    console.log('SMOKE FAIL: ' + reasons.join(', '));
    app.exit(1);
  }
}
