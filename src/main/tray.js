'use strict';

// System-tray icon and its context menu. The menu is rebuilt on every settings
// change so its checkboxes/radios stay in sync with the current state.

const path = require('path');
const { Tray, Menu, nativeImage } = require('electron');

const VOLUME_PRESETS = [
  { label: 'Soft', value: 0.35 },
  { label: 'Balanced', value: 0.7 },
  { label: 'Loud', value: 1.0 }
];

let tray = null;
let context = null;

function iconImage() {
  const iconsDir = path.join(__dirname, '..', '..', 'assets', 'icons');
  const isMac = process.platform === 'darwin';
  const file = isMac ? 'trayTemplate.png' : 'tray.png';
  // createFromPath automatically picks up the matching @2x representation.
  const image = nativeImage.createFromPath(path.join(iconsDir, file));
  if (isMac) {
    image.setTemplateImage(true);
  }
  return image;
}

function safePacks() {
  try {
    const packs = context.getPacks();
    return Array.isArray(packs) ? packs : [];
  } catch (err) {
    return [];
  }
}

function approxEqual(a, b) {
  return Math.abs(a - b) < 0.001;
}

function rebuildMenu() {
  if (!tray) {
    return;
  }

  const settings = context.getSettings();
  const packs = safePacks();

  const packItems = packs.map((pack) => ({
    label: pack.name,
    type: 'radio',
    checked: settings.packId === pack.id,
    click: () => context.setSettings({ packId: pack.id })
  }));

  const volumeItems = VOLUME_PRESETS.map((preset) => ({
    label: preset.label,
    type: 'radio',
    checked: approxEqual(settings.volume, preset.value),
    click: () => context.setSettings({ volume: preset.value })
  }));

  const template = [
    { label: 'KlackIt', enabled: false },
    { type: 'separator' },
    {
      label: 'Enabled',
      type: 'checkbox',
      checked: !!settings.enabled,
      // Displayed only (⌘⌥K / Ctrl+Alt+K); the real hotkey is a globalShortcut.
      accelerator: 'CommandOrControl+Alt+K',
      registerAccelerator: false,
      click: () => context.setSettings({ enabled: !context.getSettings().enabled })
    },
    {
      label: 'Sound pack',
      submenu: packItems.length
        ? packItems
        : [{ label: 'No packs found', enabled: false }]
    },
    {
      label: 'Volume',
      submenu: volumeItems
    },
    { type: 'separator' },
    { label: 'Open KlackIt', click: () => context.showWindow() },
    { label: 'Quit KlackIt', click: () => context.quit() }
  ];

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function create(ctx) {
  context = ctx;
  tray = new Tray(iconImage());
  tray.setToolTip('KlackIt');

  // Left-click toggles the window on Windows (macOS reserves click for the menu).
  if (process.platform === 'win32') {
    tray.on('click', () => context.toggleWindow());
  }

  rebuildMenu();
  return tray;
}

function destroy() {
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

module.exports = { create, rebuildMenu, destroy };
