'use strict';

/*
 * KlackIt — procedural mechanical-keyboard sound generator.
 *
 * Pure Node.js, zero dependencies. Writes 16-bit PCM mono WAV files at 48000 Hz.
 * Deterministic (seeded mulberry32 PRNG) so regeneration is byte-reproducible.
 *
 * A real keystroke is a SUM OF DISTINCT ACOUSTIC EVENTS; each is synthesised as
 * its own layer so the result rings out like an actual switch instead of a chirp:
 *
 *   1. Stem/housing tick   — a 1-6 ms band-passed noise burst (1.5-5 kHz).
 *   2. Bottom-out thump    — a fast-attack (<5 ms) low body impact (90-300 Hz)
 *                            that decays over 40-90 ms.
 *   3. Case/plate ring     — 3-5 exponentially damped modes at INHARMONIC ratios
 *                            (~[1, 1.46, 2.28, 3.6, 5.1]), each with its own decay
 *                            (higher modes die faster) and ±2 % per-variation
 *                            detune. This is the layer that "rings out fully".
 *                            A short comb (2-6 ms, 0.3-0.5 fb) adds boxiness.
 *   4. Spring ping         — a quiet 2.2-6 kHz damped sine (clicky/tactile/topre/
 *                            typewriter), ~30 dB below peak, 60-150 ms decay.
 *   5. Keycap micro-rattle — 1-2 tiny secondary ticks inside the first 15 ms.
 *   + pack-specific colour  (click jacket, cup-spring purr, metallic ring, ...).
 *
 * Every voice is peak-normalised to -3 dBFS with a ~0.5 ms fade-in and a smooth
 * cosine fade-out; the modal ring is coupled to the buffer length so the tail
 * always decays to true zero (well below -60 dBFS) before the buffer ends — no
 * hard truncation, no end clicks. Down strokes are 180-350 ms (space up to
 * 400 ms), up strokes are a lighter 60-140 ms event with the body 10 dB down.
 */

const fs = require('fs');
const path = require('path');

const SR = 48000;
const TWO_PI = Math.PI * 2;

const ROOT = path.resolve(__dirname, '..');
const SOUNDS_DIR = path.join(ROOT, 'assets', 'sounds');
const COMMON_DIR = path.join(SOUNDS_DIR, 'common');

// ---------------------------------------------------------------------------
// Deterministic PRNG
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Small DSP helpers
// ---------------------------------------------------------------------------

function dbToLin(db) {
  return Math.pow(10, db / 20);
}

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

// Cap a decay time so a layer always dies out inside its buffer (leaving room
// for the fade-out); prevents a long extra/ping tail from being hard-truncated.
function capDecay(decayMs, durMs) {
  return Math.min(decayMs, durMs * 0.26);
}

// Generic transposed-direct-form-II biquad. Coefficients follow the RBJ cookbook;
// a0 is divided out here so callers pass raw (un-normalised) coefficients.
function biquad(input, b0, b1, b2, a0, a1, a2) {
  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;
  const out = new Float64Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x = input[i];
    const y = nb0 * x + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    out[i] = y;
  }
  return out;
}

function lowpass(input, fc, q) {
  const w0 = (TWO_PI * fc) / SR;
  const cw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const b1 = 1 - cw;
  const b0 = b1 / 2;
  return biquad(input, b0, b1, b0, 1 + alpha, -2 * cw, 1 - alpha);
}

function bandpass(input, fc, q) {
  const w0 = (TWO_PI * fc) / SR;
  const cw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  return biquad(input, alpha, 0, -alpha, 1 + alpha, -2 * cw, 1 - alpha);
}

// Additively mix `src` into `dst` starting at sample `offset`.
function mix(dst, src, offset) {
  const start = Math.max(0, offset);
  for (let i = 0; i < src.length; i++) {
    const j = start + i;
    if (j >= dst.length) break;
    dst[j] += src[i];
  }
}

// Short cosine fade on the last `ms` of a buffer — kills the micro-click that a
// hard-cut noise burst would otherwise leave.
function fadeTail(buf, ms) {
  const outN = Math.min(buf.length, Math.max(1, Math.round((ms / 1000) * SR)));
  for (let i = 0; i < outN; i++) {
    const w = 0.5 * (1 - Math.cos((Math.PI * i) / outN));
    buf[buf.length - 1 - i] *= w;
  }
}

// One struck resonant mode: a sine with a fast (sub-ms→few-ms) attack and an
// exponential decay. `attackMs` keeps the onset click-free; `decayMs` sets ring.
function addRing(buf, offset, freq, amp, attackMs, decayMs, phase) {
  const start = Math.max(0, offset);
  const w = (TWO_PI * freq) / SR;
  const atk = Math.max(1e-5, attackMs / 1000);
  const dec = decayMs / 1000;
  for (let i = start; i < buf.length; i++) {
    const t = (i - start) / SR;
    const env = (1 - Math.exp(-t / atk)) * Math.exp(-t / dec);
    if (t > atk * 6 && env < 6e-5) break;
    buf[i] += amp * env * Math.sin(w * (i - start) + phase);
  }
}

// A sinusoid that glides f0 -> f1 over `glideTime` seconds (the "bubble pop").
function addGlidingSine(buf, offset, f0, f1, glideTime, amp, decay, phase) {
  const start = Math.max(0, offset);
  let ph = phase;
  for (let i = start; i < buf.length; i++) {
    const t = (i - start) / SR;
    const env = Math.exp(-t / decay);
    if (env < 1e-4) break;
    const frac = glideTime > 0 ? Math.min(1, t / glideTime) : 1;
    const f = f0 + (f1 - f0) * frac;
    buf[i] += amp * env * Math.sin(ph);
    ph += (TWO_PI * f) / SR;
  }
}

// A band-passed exponential noise burst — the percussive "tick" transient.
function makeTransient(fc, q, decayMs, durMs, gain, rng) {
  const n = Math.max(1, Math.round((durMs / 1000) * SR));
  const decay = decayMs / 1000;
  const noise = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    noise[i] = (rng() * 2 - 1) * Math.exp(-t / decay);
  }
  const filtered = bandpass(noise, fc, q);
  for (let i = 0; i < n; i++) filtered[i] *= gain;
  fadeTail(filtered, 0.6);
  return filtered;
}

// Low-passed exponential noise burst — the dull thud of the case/plate.
function makeCaseNoise(lpFc, decayMs, gain, rng) {
  const durMs = Math.min(70, decayMs * 2.2);
  const n = Math.max(1, Math.round((durMs / 1000) * SR));
  const decay = decayMs / 1000;
  const noise = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    noise[i] = (rng() * 2 - 1) * Math.exp(-t / decay);
  }
  const filtered = lowpass(noise, lpFc, 0.9);
  for (let i = 0; i < n; i++) filtered[i] *= gain;
  fadeTail(filtered, 0.8);
  return filtered;
}

// Short feedback-comb "boxiness": a 2 ms noise seed rattling around the case at
// SR/delay Hz, decaying via the comb feedback plus an exponential envelope.
function makeBoxiness(delayMs, feedback, decayMs, lpFc, gain, rng) {
  const durMs = 42;
  const n = Math.round((durMs / 1000) * SR);
  const D = Math.max(1, Math.round((delayMs / 1000) * SR));
  const src = new Float64Array(n);
  const exN = Math.round(0.002 * SR);
  for (let i = 0; i < exN; i++) src[i] = rng() * 2 - 1;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let y = src[i];
    if (i - D >= 0) y += feedback * out[i - D];
    out[i] = y;
  }
  const dec = decayMs / 1000;
  for (let i = 0; i < n; i++) out[i] *= Math.exp(-(i / SR) / dec);
  const filtered = lowpass(out, lpFc, 0.9);
  for (let i = 0; i < n; i++) filtered[i] *= gain;
  fadeTail(filtered, 1.0);
  return filtered;
}

function peakNormalize(buf, targetDb) {
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    if (a > peak) peak = a;
  }
  if (peak <= 0) return;
  const g = dbToLin(targetDb) / peak;
  for (let i = 0; i < buf.length; i++) buf[i] *= g;
}

// ~0.5 ms cosine fade-in and a smooth cosine fade-out to guarantee true zero at
// both ends (last sample is exactly 0). Fades are raised-cosine so there is no
// slope discontinuity that would click.
function applyFades(buf, inMs, outMs) {
  const inN = Math.min(buf.length, Math.max(1, Math.round((inMs / 1000) * SR)));
  const outN = Math.min(buf.length, Math.max(1, Math.round((outMs / 1000) * SR)));
  for (let i = 0; i < inN; i++) {
    const w = 0.5 * (1 - Math.cos((Math.PI * i) / inN));
    buf[i] *= w;
  }
  for (let i = 0; i < outN; i++) {
    const w = 0.5 * (1 - Math.cos((Math.PI * i) / outN));
    buf[buf.length - 1 - i] *= w;
  }
}

function scaleBuf(buf, g) {
  if (g === 1) return;
  for (let i = 0; i < buf.length; i++) buf[i] *= g;
}

// ---------------------------------------------------------------------------
// WAV writer (16-bit PCM mono)
// ---------------------------------------------------------------------------

function writeWav(filePath, samples) {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(SR, 24); // sample rate
  buf.writeUInt32LE(SR * 2, 28); // byte rate (SR * blockAlign)
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    let v = Math.round(s < 0 ? s * 32768 : s * 32767);
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    buf.writeInt16LE(v, off);
    off += 2;
  }
  fs.writeFileSync(filePath, buf);
  return buf.length;
}

// ---------------------------------------------------------------------------
// Pack definitions — each row is a distinct switch/board voice.
//   fund/modeRatios/modeAmps/modeDecayFactors : the inharmonic case-plate ring.
//   ringAmp/ringDamp : overall ring loudness / extra damping (soft is damped).
//   thumpDecayMs/thumpAmp : the fast-attack bottom-out impact (at the fundamental,
//                           phase-locked to the ring so the two never beat).
//   tick* : the band-passed stem/housing click.
//   caseLP/caseDecayMs/caseAmp : broadband case thud noise.
//   comb : short feedback-comb boxiness.
//   ping : optional spring ping { f, decayMs, amp }.
//   toneLP : global voice low-pass (muting); >=18k = off.
//   extra  : pack-specific colour layer (see applyExtra).
//   downMs : base ring-out length for a normal down stroke.
// ---------------------------------------------------------------------------

const BASE_RATIOS = [1, 1.46, 2.28, 3.6, 5.1];

const PACKS = [
  {
    id: 'thocky',
    name: 'Thocky',
    emoji: '🍡',
    color: '#8B5CF6',
    description: { en: 'Deep, muted thock', fr: 'Thock profond et feutré' },
    // Deep marshmallow thock with a round low ring.
    fund: 125,
    modeRatios: BASE_RATIOS,
    modeAmps: [1.0, 0.42, 0.24, 0.13, 0.07],
    modeDecayFactors: [1.0, 0.65, 0.45, 0.3, 0.2],
    ringAmp: 0.8,
    detune: 0.02,
    thumpDecayMs: 55,
    thumpAmp: 0.95,
    tickFc: 1900,
    tickQ: 1.0,
    tickDecayMs: 2.2,
    tickDurMs: 5,
    tickAmp: 0.22,
    caseLP: 700,
    caseDecayMs: 30,
    caseAmp: 0.14,
    comb: { delayMs: 5.2, feedback: 0.42, decayMs: 34, lp: 1400, amp: 0.11 },
    ping: null,
    toneLP: 4200,
    extra: null,
    downMs: 283,
  },
  {
    id: 'creamy',
    name: 'Creamy',
    emoji: '🧈',
    color: '#F59E0B',
    description: { en: 'Smooth, rounded, plasticky', fr: 'Doux, rond et légèrement plastique' },
    // Smooth plasticky mid-body, gently rounded.
    fund: 205,
    modeRatios: BASE_RATIOS,
    modeAmps: [1.0, 0.5, 0.3, 0.16],
    modeDecayFactors: [1.0, 0.6, 0.42, 0.28],
    ringAmp: 0.7,
    detune: 0.018,
    thumpDecayMs: 48,
    thumpAmp: 0.85,
    tickFc: 2900,
    tickQ: 1.3,
    tickDecayMs: 1.9,
    tickDurMs: 4,
    tickAmp: 0.34,
    caseLP: 1200,
    caseDecayMs: 26,
    caseAmp: 0.18,
    comb: { delayMs: 4.2, feedback: 0.4, decayMs: 26, lp: 2200, amp: 0.1 },
    ping: null,
    toneLP: 6800,
    extra: null,
    downMs: 235,
  },
  {
    id: 'clicky',
    name: 'Clicky',
    emoji: '🔵',
    color: '#38BDF8',
    description: { en: 'Crisp, sharp MX-blue click', fr: 'Clic net et vif façon MX Blue' },
    // Crisp click-jacket with a bright spring ping.
    fund: 235,
    modeRatios: BASE_RATIOS,
    modeAmps: [1.0, 0.45, 0.22],
    modeDecayFactors: [1.0, 0.5, 0.35],
    ringAmp: 0.6,
    detune: 0.02,
    thumpDecayMs: 42,
    thumpAmp: 0.6,
    tickFc: 4200,
    tickQ: 2.2,
    tickDecayMs: 1.8,
    tickDurMs: 5,
    tickAmp: 0.6,
    caseLP: 2000,
    caseDecayMs: 18,
    caseAmp: 0.16,
    comb: { delayMs: 3.5, feedback: 0.35, decayMs: 18, lp: 3000, amp: 0.08 },
    ping: { f: 4200, decayMs: 100, amp: 0.05 },
    toneLP: 18000,
    extra: 'clicky',
    downMs: 215,
  },
  {
    id: 'tactile',
    name: 'Tactile',
    emoji: '🐼',
    color: '#10B981',
    description: { en: 'Pronounced tactile bump', fr: 'Bosse tactile prononcée' },
    // Double-transient bump then a solid body.
    fund: 190,
    modeRatios: BASE_RATIOS,
    modeAmps: [1.0, 0.48, 0.26, 0.14],
    modeDecayFactors: [1.0, 0.62, 0.44, 0.3],
    ringAmp: 0.72,
    detune: 0.02,
    thumpDecayMs: 50,
    thumpAmp: 0.8,
    tickFc: 2600,
    tickQ: 1.5,
    tickDecayMs: 1.9,
    tickDurMs: 5,
    tickAmp: 0.24,
    caseLP: 1400,
    caseDecayMs: 24,
    caseAmp: 0.17,
    comb: { delayMs: 4.6, feedback: 0.4, decayMs: 26, lp: 1800, amp: 0.1 },
    ping: { f: 3000, decayMs: 90, amp: 0.04 },
    toneLP: 8000,
    extra: 'tactile',
    downMs: 245,
  },
  {
    id: 'linear',
    name: 'Linear Ink',
    emoji: '🖊️',
    color: '#6366F1',
    description: { en: 'Fast, smooth, clean linear', fr: 'Linéaire rapide, doux et net' },
    // Quiet glide, clean bottom-out, minimal ring.
    fund: 195,
    modeRatios: BASE_RATIOS,
    modeAmps: [1.0, 0.4, 0.2],
    modeDecayFactors: [1.0, 0.55, 0.38],
    ringAmp: 0.6,
    detune: 0.016,
    thumpDecayMs: 44,
    thumpAmp: 0.82,
    tickFc: 2800,
    tickQ: 1.1,
    tickDecayMs: 1.6,
    tickDurMs: 3,
    tickAmp: 0.28,
    caseLP: 1000,
    caseDecayMs: 16,
    caseAmp: 0.1,
    comb: { delayMs: 4.0, feedback: 0.33, decayMs: 20, lp: 1600, amp: 0.07 },
    ping: null,
    toneLP: 6500,
    extra: null,
    downMs: 196,
  },
  {
    id: 'topre',
    name: 'Electro Dome',
    emoji: '🔔',
    color: '#EC4899',
    description: { en: 'Topre thock-purr with shimmer', fr: 'Thock-ronron Topre chatoyant' },
    // Dome thock with a silky cup-spring purr.
    fund: 152,
    modeRatios: BASE_RATIOS,
    modeAmps: [1.0, 0.42, 0.22, 0.12, 0.06],
    modeDecayFactors: [1.0, 0.66, 0.46, 0.32, 0.22],
    ringAmp: 0.82,
    detune: 0.018,
    thumpDecayMs: 55,
    thumpAmp: 0.92,
    tickFc: 2200,
    tickQ: 1.0,
    tickDecayMs: 2.6,
    tickDurMs: 6,
    tickAmp: 0.28,
    caseLP: 900,
    caseDecayMs: 30,
    caseAmp: 0.15,
    comb: { delayMs: 5.5, feedback: 0.44, decayMs: 34, lp: 1300, amp: 0.1 },
    ping: { f: 2400, decayMs: 130, amp: 0.045 },
    toneLP: 5200,
    extra: 'topre',
    downMs: 270,
  },
  {
    id: 'typewriter',
    name: 'Typewriter',
    emoji: '📜',
    color: '#EAB308',
    description: { en: 'Vintage metallic typebar', fr: 'Frappe métallique vintage' },
    // Metallic clack with a long faint ring (upper modes emphasised).
    fund: 210,
    modeRatios: [1, 1.51, 2.34, 3.72, 5.35],
    modeAmps: [0.8, 0.6, 0.5, 0.4, 0.28],
    modeDecayFactors: [1.0, 0.72, 0.56, 0.42, 0.32],
    ringAmp: 0.85,
    detune: 0.024,
    thumpDecayMs: 52,
    thumpAmp: 0.7,
    tickFc: 5000,
    tickQ: 2.0,
    tickDecayMs: 1.8,
    tickDurMs: 6,
    tickAmp: 0.55,
    caseLP: 2600,
    caseDecayMs: 22,
    caseAmp: 0.2,
    comb: { delayMs: 3.2, feedback: 0.45, decayMs: 30, lp: 3200, amp: 0.09 },
    ping: { f: 4600, decayMs: 140, amp: 0.05 },
    toneLP: 18000,
    extra: 'typewriter',
    downMs: 328,
  },
  {
    id: 'beige',
    name: 'Retro Beige',
    emoji: '🖥️',
    color: '#A8A29E',
    description: { en: 'Hollow 80s beige board', fr: 'Clavier beige creux des années 80' },
    // Hollow 80s case resonance, papery transient.
    fund: 165,
    modeRatios: BASE_RATIOS,
    modeAmps: [0.9, 0.55, 0.45, 0.3, 0.18],
    modeDecayFactors: [1.0, 0.68, 0.5, 0.36, 0.26],
    ringAmp: 0.9,
    detune: 0.02,
    thumpDecayMs: 54,
    thumpAmp: 0.8,
    tickFc: 3400,
    tickQ: 1.0,
    tickDecayMs: 2.3,
    tickDurMs: 6,
    tickAmp: 0.32,
    caseLP: 1600,
    caseDecayMs: 32,
    caseAmp: 0.24,
    comb: { delayMs: 5.8, feedback: 0.48, decayMs: 38, lp: 1500, amp: 0.15 },
    ping: null,
    toneLP: 9000,
    extra: 'beige',
    downMs: 305,
  },
  {
    id: 'pop',
    name: 'Bubble Pop',
    emoji: '🫧',
    color: '#F43F5E',
    description: { en: 'Playful rounded marble pop', fr: 'Pop de bille rond et joueur' },
    // Playful pitchy marble pop.
    fund: 300,
    modeRatios: BASE_RATIOS,
    modeAmps: [1.0, 0.4, 0.2],
    modeDecayFactors: [1.0, 0.5, 0.34],
    ringAmp: 0.6,
    detune: 0.016,
    thumpDecayMs: 40,
    thumpAmp: 0.7,
    tickFc: 3200,
    tickQ: 1.6,
    tickDecayMs: 1.8,
    tickDurMs: 4,
    tickAmp: 0.3,
    caseLP: 1200,
    caseDecayMs: 16,
    caseAmp: 0.12,
    comb: { delayMs: 3.0, feedback: 0.35, decayMs: 18, lp: 2400, amp: 0.08 },
    ping: null,
    toneLP: 8500,
    extra: 'pop',
    downMs: 206,
  },
  {
    id: 'soft',
    name: 'Soft Touch',
    emoji: '🤫',
    color: '#94A3B8',
    description: { en: 'Dampened, felt-like, quiet', fr: 'Amorti, feutré et discret' },
    // Felt-dampened, barely-there — everything heavily muted.
    fund: 140,
    modeRatios: BASE_RATIOS,
    modeAmps: [1.0, 0.35, 0.16],
    modeDecayFactors: [1.0, 0.5, 0.34],
    ringAmp: 0.55,
    ringDamp: 0.6,
    detune: 0.015,
    thumpDecayMs: 46,
    thumpAmp: 0.85,
    tickFc: 1800,
    tickQ: 0.9,
    tickDecayMs: 2.0,
    tickDurMs: 5,
    tickAmp: 0.15,
    caseLP: 700,
    caseDecayMs: 22,
    caseAmp: 0.13,
    comb: { delayMs: 5.0, feedback: 0.3, decayMs: 24, lp: 900, amp: 0.08 },
    ping: null,
    toneLP: 3000,
    soft: true,
    extra: null,
    downMs: 188,
  },
];

// Per-role character. pitchMul keeps the same physical key recognisable across
// down/up; `up` marks a lighter release event, `deeper` a bigger key (enter),
// `stabilizer` the space-bar double-tick, `mouse` the tiny click category.
const ROLES = {
  down: { pitchMul: 1.0, up: false },
  up: { pitchMul: 1.02, up: true },
  space_down: { pitchMul: 0.7, up: false, stabilizer: true },
  space_up: { pitchMul: 0.72, up: true, stabilizer: true },
  enter_down: { pitchMul: 0.86, up: false, deeper: true },
  enter_up: { pitchMul: 0.9, up: true, deeper: true },
  backspace_down: { pitchMul: 0.95, up: false },
  backspace_up: { pitchMul: 0.97, up: true },
  mouse_down: { pitchMul: 1.12, up: false, mouse: true },
  mouse_up: { pitchMul: 1.14, up: true, mouse: true },
};

// Total duration per role, derived from the pack's down length and clamped into
// the SPEC target windows (down 180-350, space up to 400, up 60-140, mouse tiny).
function roleDurMs(pack, roleName) {
  const d = pack.downMs;
  switch (roleName) {
    case 'down':
      return d;
    case 'up':
      return clamp(Math.round(d * 0.42), 64, 138);
    case 'space_down':
      return clamp(Math.round(d * 1.22), 300, 400);
    case 'space_up':
      return clamp(Math.round(d * 0.46), 70, 138);
    case 'enter_down':
      return clamp(Math.round(d * 1.12), 190, 346);
    case 'enter_up':
      return clamp(Math.round(d * 0.46), 66, 138);
    case 'backspace_down':
      return clamp(Math.round(d * 0.96), 184, 346);
    case 'backspace_up':
      return clamp(Math.round(d * 0.42), 64, 138);
    case 'mouse_down':
      return 46;
    case 'mouse_up':
      return 34;
    default:
      return d;
  }
}

// Which files each pack ships, in generation order.
const FILE_PLAN = [
  { role: 'down', prefix: 'down', count: 6, key: 'down' },
  { role: 'up', prefix: 'up', count: 4, key: 'up' },
  { role: 'space_down', prefix: 'space_down', count: 2, key: 'space_down' },
  { role: 'space_up', prefix: 'space_up', count: 2, key: 'space_up' },
  { role: 'enter_down', prefix: 'enter_down', count: 2, key: 'enter_down' },
  { role: 'enter_up', prefix: 'enter_up', count: 1, key: 'enter_up' },
  { role: 'backspace_down', prefix: 'backspace_down', count: 2, key: 'backspace_down' },
  { role: 'backspace_up', prefix: 'backspace_up', count: 1, key: 'backspace_up' },
  { role: 'mouse_down', prefix: 'mouse_down', count: 1, key: 'mouse_down' },
  { role: 'mouse_up', prefix: 'mouse_up', count: 1, key: 'mouse_up' },
];

// ---------------------------------------------------------------------------
// Pack-specific extra colour layers
// ---------------------------------------------------------------------------

function applyExtra(pack, buf, pitch, up, durMs, rng) {
  switch (pack.extra) {
    case 'clicky': {
      // Sharp secondary "jacket" click a hair after the main tick.
      mix(
        buf,
        makeTransient(4600 * (1 + (rng() * 2 - 1) * 0.02), 6, 3.2, 5, up ? 0.48 : 0.42, rng),
        Math.round(0.0016 * SR)
      );
      break;
    }
    case 'topre': {
      // Cup-spring purr: quiet 1.4-2 kHz partials with a long silky tail.
      if (!up) {
        const off = Math.round(0.002 * SR);
        addRing(buf, off, 1450 + rng() * 300, 0.12, 0.6, capDecay(110, durMs), rng() * TWO_PI);
        addRing(buf, off, 1900 + rng() * 300, 0.07, 0.6, capDecay(90, durMs), rng() * TWO_PI);
      }
      break;
    }
    case 'typewriter': {
      // Metallic ring: two detuned high partials that sustain past the body.
      if (!up) {
        addRing(buf, 0, 3500 * (1 + (rng() * 2 - 1) * 0.02), 0.1, 0.5, capDecay(200, durMs), rng() * TWO_PI);
        addRing(buf, 0, 4700 * (1 + (rng() * 2 - 1) * 0.02), 0.07, 0.5, capDecay(180, durMs), rng() * TWO_PI);
      }
      break;
    }
    case 'beige': {
      // Hollow mid case resonance with a longer decay.
      if (!up) {
        addRing(buf, 0, 470 * pitch * (1 + (rng() * 2 - 1) * 0.02), 0.22, 0.8, capDecay(130, durMs), rng() * TWO_PI);
      }
      break;
    }
    case 'tactile': {
      // Double transient: a light tactile bump, then a heavier bottom-out.
      mix(buf, makeTransient(1800, 3, 6, 8, up ? 0.22 : 0.34, rng), 0);
      mix(buf, makeTransient(2900, 4, 5, 7, up ? 0.3 : 0.52, rng), Math.round(0.0045 * SR));
      break;
    }
    case 'pop': {
      // Pitchy gliding sine that rises quickly — the marble "pop".
      const glideDecay = capDecay((up ? 0.03 : 0.07) * 1000, durMs) / 1000;
      addGlidingSine(buf, 0, 240 * pitch, 330 * pitch, 0.018, 0.26, glideDecay, rng() * TWO_PI);
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Core keystroke synthesis — sum of the distinct acoustic events.
// ---------------------------------------------------------------------------

function synth(pack, roleName, rng) {
  const role = ROLES[roleName];
  const up = !!role.up;
  const mouse = !!role.mouse;

  // Per-variation randomisation (SPEC: pitch +-4%, decay +-15%, transient +-2 dB).
  const vPitch = 1 + (rng() * 2 - 1) * 0.04;
  const vDecay = 1 + (rng() * 2 - 1) * 0.15;
  const vTrans = dbToLin((rng() * 2 - 1) * 2);
  const vTick = 1 + (rng() * 2 - 1) * 0.06;
  const pitch = role.pitchMul * vPitch;

  const durMs = roleDurMs(pack, roleName);
  const n = Math.round((durMs / 1000) * SR);
  const buf = new Float64Array(n);

  // A key-up is a lighter event: body down 10 dB, everything shorter/brighter.
  const bodyLin = (up ? dbToLin(-10) : 1) * (role.deeper ? 1.1 : 1) * (mouse ? 0.6 : 1);
  const decayScale = (up ? 0.45 : 1) * vDecay * (role.deeper ? 1.15 : 1) * (mouse ? 0.5 : 1);
  const ringDamp = pack.ringDamp || 1;

  // 1. Bottom-out thump — a fast-attack impact at the fundamental, phase-locked
  //    (phase 0) to the fundamental ring mode below so the punch reinforces the
  //    ring instead of beating against it.
  const thumpF = pack.fund * pitch;
  const thumpDecay = Math.min(pack.thumpDecayMs * decayScale, durMs / 5.5);
  addRing(buf, 0, thumpF, pack.thumpAmp * bodyLin, 2.2, thumpDecay, 0);

  // 2. Case/plate modal ring — inharmonic modes, higher modes die faster. Decay
  //    is coupled to the buffer length so the tail always reaches ~0 by the end.
  const ringTau = (durMs / 6.2) * ringDamp;
  const modeCount = up ? Math.min(2, pack.modeAmps.length) : pack.modeAmps.length;
  for (let k = 0; k < modeCount; k++) {
    const ratio = pack.modeRatios[k];
    const detune = 1 + (rng() * 2 - 1) * pack.detune;
    const f = pack.fund * pitch * ratio * detune;
    const amp = pack.modeAmps[k] * pack.ringAmp * bodyLin * (up ? 0.9 : 1);
    const dec = ringTau * pack.modeDecayFactors[k];
    // Fundamental is phase-locked to the thump; upper modes get random phase.
    const phase = k === 0 ? 0 : rng() * TWO_PI;
    addRing(buf, 0, f, amp, 0.6, dec, phase);
  }

  // 3. Comb boxiness, blended low.
  {
    const cb = pack.comb;
    const combAmp = cb.amp * (up ? 0.5 : 1) * (mouse ? 0.4 : 1);
    mix(
      buf,
      makeBoxiness(cb.delayMs, cb.feedback, Math.min(cb.decayMs, durMs / 4), cb.lp, combAmp, rng),
      0
    );
  }

  // 4. Stem/housing tick — brighter and hotter on key-up.
  const tickFc = pack.tickFc * (up ? 1.3 : 1) * vTick;
  const tickGain = pack.tickAmp * vTrans * (up ? 1.4 : 1);
  mix(buf, makeTransient(tickFc, pack.tickQ, pack.tickDecayMs, pack.tickDurMs, tickGain, rng), 0);

  // 5. Keycap micro-rattle — 1-2 tiny secondary ticks in the first 15 ms.
  {
    const rc = 1 + (rng() < 0.5 ? 1 : 0);
    for (let k = 0; k < rc; k++) {
      const delay = Math.round(((3 + rng() * 10) / 1000) * SR);
      mix(
        buf,
        makeTransient(pack.tickFc * (1.1 + rng() * 0.4), pack.tickQ * 0.8, 1.6, 3, 0.05 * vTrans * (up ? 0.7 : 1), rng),
        delay
      );
    }
  }

  // 6. Spring ping (down strokes only — an upstroke has no long ring; the tiny
  //    mouse click has no ping either). Decay is capped to the buffer length.
  if (pack.ping && !up && !mouse) {
    addRing(
      buf,
      Math.round(0.001 * SR),
      pack.ping.f * (1 + (rng() * 2 - 1) * 0.02),
      pack.ping.amp,
      0.5,
      capDecay(pack.ping.decayMs, durMs),
      rng() * TWO_PI
    );
  }

  // 7. Case noise (dull broadband thud).
  const caseDecay = pack.caseDecayMs * (up ? 0.6 : 1) * (mouse ? 0.5 : 1);
  mix(buf, makeCaseNoise(pack.caseLP, caseDecay, pack.caseAmp * (up ? 0.6 : 1), rng), 0);

  // 8. Pack-specific colour (skipped for the tiny mouse click).
  if (!mouse) applyExtra(pack, buf, pitch, up, durMs, rng);

  // 9. Enter/space sub-octave for a bigger, deeper down stroke.
  if (role.deeper && !up) {
    addRing(buf, 0, pack.fund * pitch * 0.5, 0.4 * bodyLin, 1.0, ringTau * 0.9, rng() * TWO_PI);
  }

  // 10. Space stabiliser double-tick: 1-2 delayed micro-transients (<25 ms).
  if (role.stabilizer) {
    const taps = rng() < 0.6 ? 2 : 1;
    for (let k = 0; k < taps; k++) {
      const delay = Math.round(((8 + rng() * 15) / 1000) * SR);
      mix(buf, makeTransient(pack.tickFc * 0.9, pack.tickQ * 0.8, 2.2, 5, tickGain * 0.4, rng), delay);
    }
  }

  // Global tone shaping (voice "muting"); key-up opens the filter (brighter).
  const toneFc = pack.toneLP * (up ? 1.6 : 1);
  if (toneFc < 18000) {
    const shaped = lowpass(buf, toneFc, 0.707);
    for (let i = 0; i < n; i++) buf[i] = shaped[i];
  }

  // ~0.5 ms fade-in, smooth cosine fade-out to true zero. The fade-out is long
  // enough (>=8 ms) that even the shortest buffers reach silence well before the
  // final samples; on a normal ring it only touches the already <-50 dB tail.
  applyFades(buf, 0.5, clamp(durMs * 0.18, 8, 18));
  peakNormalize(buf, -3);

  // Loudness scaling (SPEC): key-up x0.42, mouse x0.5, soft pack x0.6. Mouse is
  // its own category (x0.5) rather than also taking the key-up scale.
  let scale = pack.soft ? 0.6 : 1;
  if (mouse) scale *= 0.5;
  else if (up) scale *= 0.42;
  scaleBuf(buf, scale);

  return buf;
}

// ---------------------------------------------------------------------------
// Common bell ("ding")
// ---------------------------------------------------------------------------

function makeDing() {
  const n = Math.round((520 / 1000) * SR);
  const buf = new Float64Array(n);
  const f0 = 880;
  const partials = [
    { r: 1.0, a: 1.0, d: 0.45 },
    { r: 2.76, a: 0.55, d: 0.32 },
    { r: 5.4, a: 0.28, d: 0.2 },
  ];
  for (const p of partials) addRing(buf, 0, f0 * p.r, p.a, 0.5, p.d * 1000, 0);
  applyFades(buf, 1, 10);
  peakNormalize(buf, -12);
  return buf;
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

function main() {
  fs.mkdirSync(COMMON_DIR, { recursive: true });

  let fileCount = 0;
  let byteCount = 0;
  const manifestPacks = [];

  PACKS.forEach((pack, packIndex) => {
    const dir = path.join(SOUNDS_DIR, pack.id);
    fs.mkdirSync(dir, { recursive: true });

    // One seed per pack: stable across runs, distinct across packs.
    const rng = mulberry32((0x9e3779b1 ^ Math.imul(packIndex + 1, 0x85ebca77)) >>> 0);

    const sounds = {};
    for (const plan of FILE_PLAN) {
      const names = [];
      for (let v = 1; v <= plan.count; v++) {
        const buf = synth(pack, plan.role, rng);
        const name = `${plan.prefix}_${v}.wav`;
        byteCount += writeWav(path.join(dir, name), buf);
        fileCount++;
        names.push(name);
      }
      sounds[plan.key] = names;
    }

    manifestPacks.push({
      id: pack.id,
      name: pack.name,
      emoji: pack.emoji,
      color: pack.color,
      description: pack.description,
      sounds,
    });
  });

  // Common ding.
  byteCount += writeWav(path.join(COMMON_DIR, 'ding.wav'), makeDing());
  fileCount++;

  // Manifest.
  const manifest = { packs: manifestPacks, common: { ding: 'common/ding.wav' } };
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(path.join(SOUNDS_DIR, 'packs.json'), manifestJson);

  const mb = (byteCount / (1024 * 1024)).toFixed(2);
  console.log(
    `Generated ${fileCount} WAV files (${mb} MB) across ${PACKS.length} packs + ding, plus packs.json`
  );
}

main();
