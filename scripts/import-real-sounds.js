'use strict';

/*
 * import-real-sounds.js — builds assets/sounds/ from real mechanical-switch
 * recordings (vendor/kbsim-audio, from the MIT-licensed tplai/kbsim project).
 *
 * Requires ffmpeg + ffprobe on PATH. For each source MP3:
 *   1. ffprobe/volumedetect measures the true peak,
 *   2. ffmpeg trims leading silence, applies the exact gain to hit the
 *      category's target peak, and writes 48 kHz / 16-bit / mono WAV.
 * Mouse clicks are derived from the release sample (trimmed + quieter).
 *
 * Usage: node scripts/import-real-sounds.js [sourceDir]
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SRC = process.argv[2] || path.join(ROOT, 'vendor', 'kbsim-audio');
const OUT = path.join(ROOT, 'assets', 'sounds');

// Target peaks per category (dBFS).
const PEAK_DOWN = -3;
const PEAK_UP = -10.5;
const PEAK_MOUSE_DOWN = -16;
const PEAK_MOUSE_UP = -19;

const PACKS = [
  { id: 'topre',      src: 'topre',      name: 'Topre',           emoji: '🍮', color: '#8B5CF6',
    description: { en: 'The electrocapacitive thock', fr: 'Le thock électrocapacitif' } },
  { id: 'holypanda',  src: 'holypanda',  name: 'Holy Panda',      emoji: '🐼', color: '#10B981',
    description: { en: 'Legendary tactile bump', fr: 'La bosse tactile légendaire' } },
  { id: 'cream',      src: 'cream',      name: 'NK Cream',        emoji: '🍦', color: '#F59E0B',
    description: { en: 'Signature creamy POM', fr: 'Le POM crémeux signature' } },
  { id: 'alpaca',     src: 'alpaca',     name: 'Alpaca',          emoji: '🦙', color: '#EC4899',
    description: { en: 'Creamy, thocky linear', fr: 'Linéaire crémeux et thocky' } },
  { id: 'blackink',   src: 'blackink',   name: 'Black Ink',       emoji: '🖋️', color: '#64748B',
    description: { en: 'Deep, silky linear', fr: 'Linéaire profond et soyeux' } },
  { id: 'redink',     src: 'redink',     name: 'Red Ink',         emoji: '🌹', color: '#EF4444',
    description: { en: 'Lively, rounded linear', fr: 'Linéaire vif et rond' } },
  { id: 'turquoise',  src: 'turquoise',  name: 'Tealios',         emoji: '💠', color: '#14B8A6',
    description: { en: 'Silky-smooth teal linear', fr: 'Linéaire turquoise ultra fluide' } },
  { id: 'mxblack',    src: 'mxblack',    name: 'MX Black',        emoji: '⚫', color: '#52525B',
    description: { en: 'Classic firm linear', fr: 'Linéaire classique et ferme' } },
  { id: 'mxbrown',    src: 'mxbrown',    name: 'MX Brown',        emoji: '🍂', color: '#A16207',
    description: { en: 'Understated everyday tactile', fr: 'Tactile discret du quotidien' } },
  { id: 'mxblue',     src: 'mxblue',     name: 'MX Blue',         emoji: '🔵', color: '#3B82F6',
    description: { en: 'The iconic click', fr: 'Le click iconique' } },
  { id: 'boxnavy',    src: 'boxnavy',    name: 'Box Navy',        emoji: '⚓', color: '#1D4ED8',
    description: { en: 'Thick, heavy click', fr: 'Click épais et massif' } },
  { id: 'bluealps',   src: 'bluealps',   name: 'Alps Blue',       emoji: '🏔️', color: '#38BDF8',
    description: { en: 'Vintage Alps click', fr: 'Le click vintage Alps' } },
  { id: 'buckling',   src: 'buckling',   name: 'Buckling Spring', emoji: '🗿', color: '#9CA3AF',
    description: { en: 'IBM-style buckling spring', fr: 'Ressort à flambage façon IBM' } }
];

// ffmpeg writes volumedetect results to stderr; measure the true peak in dBFS.
function peakDb(file) {
  const args = ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'];
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  if (r.error) throw new Error('ffmpeg not found on PATH');
  const m = ((r.stderr || '') + (r.stdout || '')).match(/max_volume:\s*(-?[\d.]+)\s*dB/);
  if (!m) throw new Error('volumedetect failed for ' + file);
  return parseFloat(m[1]);
}

function convert(srcFile, dstFile, targetPeakDb, extraFilters) {
  const gain = (targetPeakDb - peakDb(srcFile)).toFixed(2);
  const filters = [
    'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.002'
  ].concat(extraFilters || [], ['volume=' + gain + 'dB']);
  const r = spawnSync('ffmpeg', [
    '-hide_banner', '-y', '-i', srcFile,
    '-af', filters.join(','),
    '-ar', '48000', '-ac', '1', '-sample_fmt', 's16',
    dstFile
  ], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error('ffmpeg failed for ' + srcFile + ':\n' + r.stderr);
  }
}

function main() {
  if (!fs.existsSync(SRC)) {
    console.error('Source dir not found: ' + SRC);
    process.exit(1);
  }

  // Wipe old pack dirs (keep common/ — the ding is ours).
  for (const entry of fs.readdirSync(OUT, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== 'common') {
      fs.rmSync(path.join(OUT, entry.name), { recursive: true, force: true });
    }
  }

  const manifest = { packs: [], common: { ding: 'common/ding.wav' } };
  let fileCount = 0;

  for (const pack of PACKS) {
    const srcDir = path.join(SRC, pack.src);
    const dstDir = path.join(OUT, pack.id);
    fs.mkdirSync(dstDir, { recursive: true });

    const sounds = {
      down: [], up: [],
      space_down: [], space_up: [],
      enter_down: [], enter_up: [],
      backspace_down: [], backspace_up: [],
      mouse_down: [], mouse_up: []
    };

    const jobs = [];
    for (let i = 0; i < 5; i++) {
      jobs.push(['press/GENERIC_R' + i + '.mp3', 'down_' + (i + 1) + '.wav', PEAK_DOWN, null, 'down']);
    }
    jobs.push(
      ['release/GENERIC.mp3', 'up_1.wav', PEAK_UP, null, 'up'],
      ['press/SPACE.mp3', 'space_down_1.wav', PEAK_DOWN, null, 'space_down'],
      ['release/SPACE.mp3', 'space_up_1.wav', PEAK_UP, null, 'space_up'],
      ['press/ENTER.mp3', 'enter_down_1.wav', PEAK_DOWN, null, 'enter_down'],
      ['release/ENTER.mp3', 'enter_up_1.wav', PEAK_UP, null, 'enter_up'],
      ['press/BACKSPACE.mp3', 'backspace_down_1.wav', PEAK_DOWN, null, 'backspace_down'],
      ['release/BACKSPACE.mp3', 'backspace_up_1.wav', PEAK_UP, null, 'backspace_up'],
      // Mouse clicks: derived from the release click — short and discreet.
      ['release/GENERIC.mp3', 'mouse_down_1.wav', PEAK_MOUSE_DOWN,
        ['atrim=0:0.06', 'afade=t=out:st=0.045:d=0.015'], 'mouse_down'],
      ['release/GENERIC.mp3', 'mouse_up_1.wav', PEAK_MOUSE_UP,
        ['atrim=0:0.04', 'afade=t=out:st=0.028:d=0.012'], 'mouse_up']
    );

    for (const [rel, out, target, filters, category] of jobs) {
      let srcFile = path.join(srcDir, rel);
      if (!fs.existsSync(srcFile)) {
        // Some switches ship only generic samples (e.g. mxblue) — fall back.
        const generic = rel.startsWith('release/') ? 'release/GENERIC.mp3' : 'press/GENERIC_R0.mp3';
        srcFile = path.join(srcDir, generic);
        if (!fs.existsSync(srcFile)) throw new Error('Missing source: ' + srcFile);
      }
      convert(srcFile, path.join(dstDir, out), target, filters);
      sounds[category].push(out);
      fileCount++;
    }

    manifest.packs.push({
      id: pack.id,
      name: pack.name,
      emoji: pack.emoji,
      color: pack.color,
      description: pack.description,
      sounds
    });
    console.log('pack ' + pack.id + ' ok (' + jobs.length + ' files)');
  }

  fs.writeFileSync(path.join(OUT, 'packs.json'), JSON.stringify(manifest, null, 2));

  // Attribution required by the source's MIT license.
  const lic = fs.readFileSync(path.join(SRC, 'LICENSE'), 'utf8');
  fs.writeFileSync(path.join(OUT, 'ATTRIBUTION.md'),
    '# Sound attribution\n\n' +
    'The switch recordings in this directory are converted from the\n' +
    '[kbsim](https://github.com/tplai/kbsim) project by Thomas Lai (MIT license).\n\n' +
    '```\n' + lic.trim() + '\n```\n');

  console.log('DONE: ' + manifest.packs.length + ' packs, ' + fileCount + ' files + ding');
}

main();
