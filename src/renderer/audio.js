/*
 * audio.js — Web Audio engine for KlackIt.
 *
 * Owns the AudioContext, decodes every pack's WAV variations, and plays a
 * keystroke sound on demand. Master gain follows a perceptual curve (volume^2).
 * Fully offline: buffers are read through window.klackit.readAsset() and decoded
 * with decodeAudioData — never fetch() (blocked on file://).
 *
 * Exposes window.klackitAudio.
 */
(function () {
  'use strict';

  var VOICE_CAP = 32;          // max simultaneously playing sources
  var GAIN_JITTER_DB = 1.5;    // per-hit random gain, +/- dB
  var PITCH_MIN = 0.97;        // playbackRate range when pitch variation is on
  var PITCH_MAX = 1.03;
  var DING_GAIN = 0.5;         // Enter ding level, before master
  var PAN_SPREAD = 0.12;       // subtle random stereo placement per hit

  function dbToGain(db) {
    return Math.pow(10, db / 20);
  }

  var engine = {
    ctx: null,
    master: null,
    packs: [],                 // manifest packs array (from packs.json)
    commonPaths: {},           // { ding: 'common/ding.wav' }
    buffers: {},               // packId -> { down: [AudioBuffer], up: [...], ... }
    loading: {},               // packId -> Promise (in-flight loads, deduped)
    dingBuffer: null,
    currentPackId: null,
    volume: 0.7,
    pitchVariation: true,
    lastIndex: {},             // "packId:category" -> last chosen variation index
    activeVoices: 0,

    /* Create the AudioContext + master gain. Idempotent. */
    init: function () {
      if (this.ctx) return;
      var Ctx = window.AudioContext || window.webkitAudioContext;
      try {
        this.ctx = new Ctx({ sampleRate: 48000, latencyHint: 'interactive' });
      } catch (e) {
        // Some platforms reject an explicit sample rate — fall back to default.
        this.ctx = new Ctx();
      }
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume * this.volume;
      this.master.connect(this.ctx.destination);
    },

    /* Fetch the pack manifest once. Returns the packs array for the UI grid. */
    fetchPacks: function () {
      var self = this;
      return window.klackit.getPacks().then(function (manifest) {
        self.packs = (manifest && manifest.packs) || [];
        self.commonPaths = (manifest && manifest.common) || {};
        return self.packs;
      });
    },

    packById: function (id) {
      for (var i = 0; i < this.packs.length; i++) {
        if (this.packs[i].id === id) return this.packs[i];
      }
      return null;
    },

    /* Decode a single WAV asset into an AudioBuffer. */
    _decode: function (relPath) {
      var ctx = this.ctx;
      return window.klackit.readAsset(relPath).then(function (arrayBuffer) {
        // decodeAudioData returns a Promise in modern Chromium.
        return ctx.decodeAudioData(arrayBuffer);
      });
    },

    /* Load and decode every variation of one pack. Deduped + cached. */
    loadPack: function (packId) {
      if (this.buffers[packId]) return Promise.resolve();
      if (this.loading[packId]) return this.loading[packId];

      var self = this;
      var pack = this.packById(packId);
      if (!pack || !pack.sounds) return Promise.resolve();

      var categories = Object.keys(pack.sounds);
      var slot = {};
      var tasks = [];

      categories.forEach(function (category) {
        var files = pack.sounds[category] || [];
        slot[category] = [];
        files.forEach(function (file, i) {
          var rel = 'sounds/' + packId + '/' + file;
          tasks.push(
            self._decode(rel).then(function (buf) {
              slot[category][i] = buf;
            }).catch(function () {
              // A missing/corrupt variation must not abort the whole pack.
              slot[category][i] = null;
            })
          );
        });
      });

      var p = Promise.all(tasks).then(function () {
        // Drop any failed decodes so playback only ever sees valid buffers.
        Object.keys(slot).forEach(function (category) {
          slot[category] = slot[category].filter(Boolean);
        });
        self.buffers[packId] = slot;
        delete self.loading[packId];
      });
      this.loading[packId] = p;
      return p;
    },

    _loadDing: function () {
      if (this.dingBuffer || !this.commonPaths.ding) return Promise.resolve();
      var self = this;
      return this._decode('sounds/' + this.commonPaths.ding).then(function (buf) {
        self.dingBuffer = buf;
      }).catch(function () { /* ding is optional */ });
    },

    /*
     * Boot: load the selected pack (and ding) first so typing is instant, then
     * signal readiness, then lazily decode the remaining packs in the background.
     */
    start: function (selectedPackId) {
      var self = this;
      this.currentPackId = selectedPackId;

      return this.loadPack(selectedPackId)
        .then(function () { return self._loadDing(); })
        .then(function () { return self._ensureRunning(); })
        .then(function () {
          window.klackit.rendererReady({
            packsLoaded: self.packs.length,
            audioState: self.ctx ? self.ctx.state : 'closed'
          });
          self._lazyLoadRest(selectedPackId);
        });
    },

    /* Decode the non-selected packs one at a time to keep CPU calm. */
    _lazyLoadRest: function (selectedPackId) {
      var self = this;
      var rest = this.packs
        .map(function (p) { return p.id; })
        .filter(function (id) { return id !== selectedPackId; });

      (function next(i) {
        if (i >= rest.length) return;
        self.loadPack(rest[i]).then(function () { next(i + 1); });
      })(0);
    },

    _ensureRunning: function () {
      if (this.ctx && this.ctx.state === 'suspended') {
        return this.ctx.resume().catch(function () {});
      }
      return Promise.resolve();
    },

    /* Switch active pack, ensuring it is decoded before use. */
    setPack: function (packId) {
      this.currentPackId = packId;
      return this.loadPack(packId);
    },

    setVolume: function (v) {
      this.volume = v;
      if (this.master && this.ctx) {
        // Smooth ramp avoids zipper noise while dragging the slider.
        var target = v * v;
        this.master.gain.setTargetAtTime(target, this.ctx.currentTime, 0.012);
      }
    },

    setPitchVariation: function (on) {
      this.pitchVariation = !!on;
    },

    /* Pick a variation index for a category, never repeating the previous one. */
    _pickIndex: function (packId, category, count) {
      if (count <= 1) return 0;
      var key = packId + ':' + category;
      var prev = this.lastIndex[key];
      var idx = Math.floor(Math.random() * count);
      if (idx === prev) idx = (idx + 1) % count;
      this.lastIndex[key] = idx;
      return idx;
    },

    _spawn: function (buffer, gain, rate, startAt) {
      var ctx = this.ctx;
      if (this.activeVoices >= VOICE_CAP) return;

      var src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = rate;

      var g = ctx.createGain();
      g.gain.value = gain;

      // Subtle random placement in the stereo field makes a stream of
      // keystrokes feel physical instead of a single point source.
      var pan = ctx.createStereoPanner();
      pan.pan.value = (Math.random() * 2 - 1) * PAN_SPREAD;

      src.connect(g);
      g.connect(pan);
      pan.connect(this.master);

      var self = this;
      this.activeVoices++;
      src.onended = function () {
        self.activeVoices--;
        src.disconnect();
        g.disconnect();
        pan.disconnect();
      };
      src.start(startAt || 0);
    },

    /*
     * Play one keystroke sound. category is a key from a pack's sounds object,
     * e.g. 'down', 'up', 'space_down', 'enter_up', 'mouse_down'.
     * opts (optional): { delaySec, gainScale } — used to keep quick taps
     * articulate (the up sound is scheduled, sample-accurately, a beat later).
     */
    play: function (category, opts) {
      if (!this.ctx) return;
      var slot = this.buffers[this.currentPackId];
      if (!slot) return;
      var variations = slot[category];
      if (!variations || variations.length === 0) return;

      var idx = this._pickIndex(this.currentPackId, category, variations.length);
      var buffer = variations[idx];
      if (!buffer) return;

      var gain = dbToGain((Math.random() * 2 - 1) * GAIN_JITTER_DB);
      if (opts && opts.gainScale) gain *= opts.gainScale;
      var rate = this.pitchVariation
        ? PITCH_MIN + Math.random() * (PITCH_MAX - PITCH_MIN)
        : 1;
      var startAt = opts && opts.delaySec
        ? this.ctx.currentTime + opts.delaySec
        : 0;

      this._spawn(buffer, gain, rate, startAt);
    },

    /* Play the Enter ding at a fixed level (still routed through master). */
    playDing: function () {
      if (!this.ctx || !this.dingBuffer) return;
      this._spawn(this.dingBuffer, DING_GAIN, 1);
    }
  };

  window.klackitAudio = engine;
})();
