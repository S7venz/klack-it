'use strict';

// Context-isolated bridge exposed to the renderer as `window.klackit`.
// The renderer has no Node access, so file reads and IPC are funneled here.

const { contextBridge, ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');

// preload.js lives in src/, so assets/ is one level up from here.
const ASSETS_DIR = path.join(__dirname, '..', 'assets');

// Reads a file relative to the app's assets/ directory and returns a standalone
// ArrayBuffer (fetch on file:// is blocked, so the renderer can't do this).
async function readAsset(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new Error('readAsset: a non-empty path is required');
  }
  // Path-traversal guard.
  if (relPath.includes('..')) {
    throw new Error('readAsset: path traversal is not allowed');
  }
  const absolute = path.join(ASSETS_DIR, relPath);
  const buffer = await fs.promises.readFile(absolute);
  // Slice to the exact bytes so we don't leak Node's shared buffer pool.
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

// Subscribe to a main→renderer channel, delivering only the payload.
// Returns an unsubscribe function.
function subscribe(channel, callback) {
  if (typeof callback !== 'function') {
    return () => {};
  }
  const listener = (event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api = {
  // Renderer → Main (invoke).
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setSettings: (partial) => ipcRenderer.invoke('set-settings', partial),
  getPacks: () => ipcRenderer.invoke('get-packs'),
  quitApp: () => ipcRenderer.invoke('quit-app'),
  getPlatform: () => ipcRenderer.invoke('get-platform'),
  openAccessibilitySettings: () => ipcRenderer.invoke('open-accessibility-settings'),
  rendererReady: (info) => ipcRenderer.invoke('renderer-ready', info),
  readAsset,

  // Main → Renderer (subscriptions).
  onKeyEvent: (callback) => subscribe('key-event', callback),
  onMouseEvent: (callback) => subscribe('mouse-event', callback),
  onSettingsChanged: (callback) => subscribe('settings-changed', callback)
};

contextBridge.exposeInMainWorld('klackit', api);
