# KlackIt

[![Build](https://github.com/S7venz/klack-it/actions/workflows/build.yml/badge.svg)](https://github.com/S7venz/klack-it/actions/workflows/build.yml)

**Give every keystroke that satisfying mechanical-keyboard sound — system-wide, on any keyboard.**

KlackIt is a tiny, polished desktop app for **Windows and macOS** that plays crisp, realistic
mechanical-keyboard sounds as you type — in any app, anywhere on your system. Whether you're stuck
with a mushy laptop keyboard or just love the *thock*, KlackIt makes typing feel great again.

Pick from **thirteen real switch recordings** — Topre, Holy Panda, NK Cream, Alpaca, MX Blue,
Buckling Spring and more — tune the volume, and get back to work. KlackIt lives quietly in your
system tray and keeps klacking even when its window is hidden. All sounds are real recordings from
the MIT-licensed [kbsim](https://github.com/tplai/kbsim) project — fully offline, no downloads.

Inspired by [Klack](https://tryklack.com). Built with Electron.

---

## Download

Grab the latest build from the [**Releases**](https://github.com/S7venz/klack-it/releases) page:

- **Windows** — `KlackIt Setup <version>.exe` (installer) or `KlackIt <version>.exe` (portable, no install)
- **macOS** — `KlackIt-<version>-arm64.dmg` (Apple Silicon) or `KlackIt-<version>.dmg` (Intel)

Every push to `main` also produces fresh binaries as [Actions artifacts](https://github.com/S7venz/klack-it/actions).

> The binaries are not code-signed: Windows SmartScreen shows a warning (*More info → Run anyway*),
> and on macOS use *right-click → Open* (or *System Settings → Privacy & Security → Open Anyway*)
> on first launch.

---

## Screenshots

> _Screenshots coming soon._

| Main window | Sound pack picker | Tray menu |
| --- | --- | --- |
| _`docs/screenshot-main.png`_ | _`docs/screenshot-packs.png`_ | _`docs/screenshot-tray.png`_ |

---

## Features

- **System-wide keystroke sounds** — a global keyboard hook plays a sound on every key, in every
  application, without stealing focus.
- **13 real switch packs** — Topre, Holy Panda, NK Cream, Alpaca, Black Ink, Red Ink, Tealios,
  MX Black, MX Brown, MX Blue, Box Navy, Alps Blue, and Buckling Spring — actual recordings of the
  real switches, with five press variations each.
- **Per-key realism** — dedicated press *and release* recordings for Space, Enter, and Backspace,
  subtle per-hit pitch/gain variation and stereo placement so no two presses sound identical, and
  a minimum press→release gap so even the fastest taps stay articulate.
- **Optional mouse clicks** — extend the klack to your mouse buttons.
- **Enter "ding"** — an optional soft bell when you press Enter.
- **Perceptual volume control** — a smooth slider with a natural loudness curve, plus quick
  Soft / Balanced / Loud presets in the tray.
- **Lives in the system tray** — closing the window hides it to the tray; KlackIt keeps running and
  playing. Toggle it, switch packs, or set volume right from the tray menu.
- **Global toggle shortcut** — `Ctrl+Alt+K` (Windows) / `⌘⌥K` (macOS) turns sounds on/off from
  anywhere.
- **Launch at login** — optionally start KlackIt (hidden) when you sign in.
- **Bilingual UI** — full English and French, with an Auto option that follows your system language.
- **Polished dark UI** — a compact ~440×620 window with a live keycap test area.
- **Fully offline & private** — no network requests, no telemetry, no external fonts or CDNs.

---

## Requirements

- **Node.js** 18+ and **npm** (for development / building from source).
- **Windows 10/11** or **macOS 11+** to run the app.
- On **macOS**, KlackIt needs **Accessibility permission** to observe keystrokes
  (System Settings → Privacy & Security → Accessibility). The app shows an in-window banner with a
  shortcut to the right settings pane if the permission is missing.

---

## Development

```bash
# 1. Install dependencies
npm install

# 2. (Only if assets/sounds is missing) import the sound packs — requires ffmpeg on PATH
node scripts/import-real-sounds.js

# 3. Run the app
npm start
```

Asset scripts:

- `node scripts/import-real-sounds.js` — converts the vendored real switch recordings
  (`vendor/kbsim-audio`, from the MIT-licensed [kbsim](https://github.com/tplai/kbsim) project)
  into calibrated 48 kHz WAV packs + `assets/sounds/packs.json`. Requires **ffmpeg**.
- `npm run sounds` — legacy fallback: fully synthesized packs (pure Node, zero deps, no ffmpeg).
- `npm run icons` — writes the tray and application icons into `assets/icons/`.

### Smoke test

```bash
npm run smoke
```

Boots the app headless, verifies the global hook starts, that all packs load, and that the audio
engine reaches the `running` state, then prints `SMOKE OK` and exits `0`.

### Project layout

```
KlackIt/
  scripts/          procedural sound + icon generators (pure Node, no deps)
  assets/
    sounds/         generated WAV packs + packs.json manifest
    icons/          generated tray/app icons
  src/
    main/           main process: window, tray, settings, global hook
    preload.js      context-isolated IPC + asset bridge
    renderer/       UI: HTML, CSS, audio engine, i18n
```

---

## Packaging

KlackIt uses [electron-builder](https://www.electron.build/).

```bash
# Windows installer (NSIS) + portable .exe  → dist/
npm run dist:win

# macOS disk image (.dmg)                    → dist/
npm run dist:mac

# Build for the current platform
npm run dist
```

> **Note:** macOS builds (`npm run dist:mac`) **must be produced on a Mac** — electron-builder
> cannot create a `.dmg` on Windows or Linux. The resulting app also requires the user to grant
> **Accessibility permission** on first launch before keystrokes can be detected.

Windows output includes both a one-click NSIS installer and a portable executable. The app icon and
NSIS options are configured in the `build` section of `package.json`.

---

## Settings

Settings are stored as JSON in Electron's per-user `userData` directory and are loaded on boot,
merged over defaults, and saved (debounced) whenever anything changes:

- **Windows:** `%APPDATA%\KlackIt\settings.json`
  (e.g. `C:\Users\<you>\AppData\Roaming\KlackIt\settings.json`)
- **macOS:** `~/Library/Application Support/KlackIt/settings.json`

Schema (with defaults):

```json
{
  "enabled": true,
  "packId": "topre",
  "volume": 0.7,
  "keyUpSounds": true,
  "mouseSounds": false,
  "enterDing": false,
  "pitchVariation": true,
  "launchAtLogin": false,
  "language": "auto"
}
```

Unknown keys are ignored and values are validated on load, so a corrupt or outdated file falls back
safely to defaults.

---

## Privacy

KlackIt observes key and mouse **events** solely to decide which sound to play. It does **not** log,
store, or transmit what you type. There are no network requests of any kind.

---

## Sound credits

The switch recordings are converted from the [kbsim](https://github.com/tplai/kbsim) project by
Thomas Lai, used under the MIT license. The original recordings are vendored in
`vendor/kbsim-audio/` (license included) and the full notice ships with the app in
`assets/sounds/ATTRIBUTION.md`.

---

## License

[MIT](LICENSE) © Cengizhan Ozbek
