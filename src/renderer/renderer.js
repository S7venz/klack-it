/*
 * renderer.js — KlackIt UI controller.
 *
 * Wires the DOM to settings (via window.klackit IPC), the audio engine, and the
 * global key/mouse events forwarded from the main process. No require(), no
 * network — only the window.klackit contract, window.i18n and window.klackitAudio.
 */
(function () {
  'use strict';

  var DEFAULTS = {
    enabled: true,
    packId: 'topre',
    volume: 0.7,
    keyUpSounds: true,
    mouseSounds: false,
    enterDing: false,
    pitchVariation: true,
    launchAtLogin: false,
    language: 'auto'
  };

  var CHECK_SVG =
    '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">' +
    '<path d="M5 12.5 L10 17 L19 7" fill="none" stroke="currentColor" ' +
    'stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  var audio = window.klackitAudio;
  var i18n = window.i18n;

  // ---- Runtime state ----
  var state = Object.assign({}, DEFAULTS);
  var platform = 'win32';
  var shortcutText = 'Ctrl+Alt+K';
  var packCards = [];            // { el, pack, descEl }
  var caps = [];                 // test-area keycap elements
  var capByKeycode = {};         // keycode -> cap element (for press/release pairing)
  var lastCapIndex = -1;
  var volumeDragging = false;
  var volTimer = null;

  // ---- Element refs (filled on init) ----
  var el = {};

  function $(id) { return document.getElementById(id); }

  function cacheElements() {
    el.app = $('app');
    el.closeBtn = $('closeBtn');
    el.permBanner = $('permBanner');
    el.permBtn = $('permBtn');
    el.powerBtn = $('powerBtn');
    el.heroTitle = $('heroTitle');
    el.heroSub = $('heroSub');
    el.shortcutChip = $('shortcutChip');
    el.packGrid = $('packGrid');
    el.volValue = $('volValue');
    el.volSlider = $('volSlider');
    el.optKeyUp = $('optKeyUp');
    el.optMouse = $('optMouse');
    el.optDing = $('optDing');
    el.optPitch = $('optPitch');
    el.optLaunch = $('optLaunch');
    el.langSeg = $('langSeg');
    el.keycaps = $('keycaps');
    el.spacebar = $('spacebar');
    el.quitBtn = $('quitBtn');
    caps = Array.prototype.slice.call(el.keycaps.querySelectorAll('.cap'));
  }

  // ---- Localization ----

  function translateStatic() {
    var textNodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < textNodes.length; i++) {
      textNodes[i].textContent = i18n.t(textNodes[i].getAttribute('data-i18n'));
    }
    var ariaNodes = document.querySelectorAll('[data-i18n-aria]');
    for (var j = 0; j < ariaNodes.length; j++) {
      ariaNodes[j].setAttribute('aria-label', i18n.t(ariaNodes[j].getAttribute('data-i18n-aria')));
    }
  }

  function localizedPackDesc(pack) {
    var d = pack.description || {};
    return d[i18n.lang] || d.en || '';
  }

  function updatePackDescriptions() {
    for (var i = 0; i < packCards.length; i++) {
      packCards[i].descEl.textContent = localizedPackDesc(packCards[i].pack);
    }
  }

  // ---- Rendering (pure UI sync from state) ----

  function render() {
    var enabled = !!state.enabled;
    el.app.classList.toggle('is-enabled', enabled);
    el.powerBtn.setAttribute('aria-checked', enabled ? 'true' : 'false');
    el.heroTitle.textContent = i18n.t(enabled ? 'hero.onTitle' : 'hero.offTitle');
    el.heroSub.textContent = i18n.t(enabled ? 'hero.onSub' : 'hero.offSub');

    var pct = Math.round(state.volume * 100);
    el.volValue.textContent = pct + '%';
    if (!volumeDragging) el.volSlider.value = String(pct);
    el.volSlider.style.setProperty('--fill', pct + '%');

    el.optKeyUp.checked = !!state.keyUpSounds;
    el.optMouse.checked = !!state.mouseSounds;
    el.optDing.checked = !!state.enterDing;
    el.optPitch.checked = !!state.pitchVariation;
    el.optLaunch.checked = !!state.launchAtLogin;

    var segButtons = el.langSeg.querySelectorAll('.seg-btn');
    for (var i = 0; i < segButtons.length; i++) {
      segButtons[i].classList.toggle('active', segButtons[i].getAttribute('data-lang') === state.language);
    }

    renderPackSelection();
  }

  function renderPackSelection() {
    for (var i = 0; i < packCards.length; i++) {
      var selected = packCards[i].pack.id === state.packId;
      packCards[i].el.classList.toggle('selected', selected);
      packCards[i].el.setAttribute('aria-checked', selected ? 'true' : 'false');
    }
  }

  // ---- State transitions ----

  /*
   * Merge a partial into state, apply side-effects for changed fields, re-render,
   * and optionally persist. opts: { persist, debounce, preview }.
   */
  function setState(partial, opts) {
    opts = opts || {};
    var prev = state;
    state = Object.assign({}, state, partial);

    if (state.volume !== prev.volume) audio.setVolume(state.volume);
    if (state.pitchVariation !== prev.pitchVariation) audio.setPitchVariation(state.pitchVariation);

    if (state.packId !== prev.packId) {
      audio.setPack(state.packId).then(function () {
        if (opts.preview) audio.play('down');
      });
    } else if (opts.preview) {
      audio.setPack(state.packId).then(function () { audio.play('down'); });
    }

    if (state.language !== prev.language) {
      i18n.setLanguage(state.language);
      document.documentElement.lang = i18n.lang;
      translateStatic();
      updatePackDescriptions();
    }

    render();

    if (opts.persist) {
      if (opts.debounce) scheduleVolumePersist();
      else window.klackit.setSettings(partial);
    }
  }

  function scheduleVolumePersist() {
    if (volTimer) clearTimeout(volTimer);
    volTimer = setTimeout(function () {
      volTimer = null;
      window.klackit.setSettings({ volume: state.volume });
    }, 120);
  }

  // ---- Pack grid ----

  function buildPackGrid(packs) {
    el.packGrid.textContent = '';
    packCards = [];

    packs.forEach(function (pack) {
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'pack-card';
      card.setAttribute('role', 'radio');
      card.setAttribute('aria-checked', 'false');
      card.setAttribute('data-pack-id', pack.id);
      card.style.setProperty('--pack-color', pack.color || '#8B5CF6');

      var top = document.createElement('div');
      top.className = 'pack-top';

      var emoji = document.createElement('span');
      emoji.className = 'pack-emoji';
      emoji.textContent = pack.emoji || '🎹';

      var check = document.createElement('span');
      check.className = 'pack-check';
      check.innerHTML = CHECK_SVG;

      top.appendChild(emoji);
      top.appendChild(check);

      var name = document.createElement('span');
      name.className = 'pack-name';
      name.textContent = pack.name || pack.id;

      var desc = document.createElement('span');
      desc.className = 'pack-desc';
      desc.textContent = localizedPackDesc(pack);

      card.appendChild(top);
      card.appendChild(name);
      card.appendChild(desc);

      card.addEventListener('click', function () {
        setState({ packId: pack.id }, { preview: true, persist: pack.id !== state.packId });
      });

      el.packGrid.appendChild(card);
      packCards.push({ el: card, pack: pack, descEl: desc });
    });
  }

  // ---- Test-area animation ----

  function flash(node) {
    node.classList.remove('flash');
    // Force reflow so the animation restarts on rapid repeats.
    void node.offsetWidth;
    node.classList.add('flash');
  }

  function pickCap() {
    if (caps.length === 0) return null;
    var idx = Math.floor(Math.random() * caps.length);
    if (caps.length > 1 && idx === lastCapIndex) idx = (idx + 1) % caps.length;
    lastCapIndex = idx;
    return caps[idx];
  }

  function pressVisual(ev) {
    if (ev.key === 'space') {
      flash(el.spacebar);
      el.spacebar.classList.add('is-down');
      return;
    }
    var cap = pickCap();
    if (!cap) return;
    capByKeycode[ev.keycode] = cap;
    flash(cap);
    cap.classList.add('is-down');
  }

  function releaseVisual(ev) {
    if (ev.key === 'space') {
      el.spacebar.classList.remove('is-down');
      return;
    }
    var cap = capByKeycode[ev.keycode];
    if (cap) {
      cap.classList.remove('is-down');
      delete capByKeycode[ev.keycode];
    }
  }

  // ---- Global event handlers (from main process) ----

  // On a very quick tap the physical up-click lands on top of the down
  // transient and reads as one smeared hit. Enforce a minimum press→release
  // sound gap: late-schedule the up sound (sample-accurate via AudioContext)
  // and soften it slightly.
  var MIN_UP_GAP_MS = 70;
  var downAt = {};             // keycode -> performance.now() at keydown

  function upOptions(keycode) {
    var pressed = downAt[keycode];
    delete downAt[keycode];
    if (!pressed) return undefined;
    var held = performance.now() - pressed;
    if (held >= MIN_UP_GAP_MS) return undefined;
    return { delaySec: (MIN_UP_GAP_MS - held) / 1000, gainScale: 0.8 };
  }

  function handleKeyEvent(ev) {
    if (ev.type === 'down') {
      downAt[ev.keycode] = performance.now();
      if (ev.key === 'space') audio.play('space_down');
      else if (ev.key === 'enter') {
        audio.play('enter_down');
        if (state.enterDing) audio.playDing();
      } else if (ev.key === 'backspace') audio.play('backspace_down');
      else audio.play('down');
      pressVisual(ev);
    } else {
      if (state.keyUpSounds) {
        var opts = upOptions(ev.keycode);
        if (ev.key === 'space') audio.play('space_up', opts);
        else if (ev.key === 'enter') audio.play('enter_up', opts);
        else if (ev.key === 'backspace') audio.play('backspace_up', opts);
        else audio.play('up', opts);
      } else {
        delete downAt[ev.keycode];
      }
      releaseVisual(ev);
    }
  }

  function handleMouseEvent(ev) {
    // Main only forwards mouse events when mouseSounds is enabled.
    audio.play(ev.type === 'down' ? 'mouse_down' : 'mouse_up');
  }

  function updateBanner(settings) {
    if (platform !== 'darwin') return;
    if (typeof settings._hookStatus === 'undefined') return;
    el.permBanner.hidden = settings._hookStatus !== 'permission-needed';
  }

  // ---- Wiring ----

  function bindControls() {
    el.powerBtn.addEventListener('click', function () {
      setState({ enabled: !state.enabled }, { persist: true });
    });

    el.closeBtn.addEventListener('click', function () {
      // Main intercepts window 'close' and hides to tray.
      window.close();
    });

    el.quitBtn.addEventListener('click', function () {
      window.klackit.quitApp();
    });

    el.permBtn.addEventListener('click', function () {
      window.klackit.openAccessibilitySettings();
    });

    bindToggle(el.optKeyUp, 'keyUpSounds');
    bindToggle(el.optMouse, 'mouseSounds');
    bindToggle(el.optDing, 'enterDing');
    bindToggle(el.optPitch, 'pitchVariation');
    bindToggle(el.optLaunch, 'launchAtLogin');

    var segButtons = el.langSeg.querySelectorAll('.seg-btn');
    for (var i = 0; i < segButtons.length; i++) {
      segButtons[i].addEventListener('click', function (e) {
        setState({ language: e.currentTarget.getAttribute('data-lang') }, { persist: true });
      });
    }

    el.volSlider.addEventListener('input', function () {
      volumeDragging = true;
      var v = Number(el.volSlider.value) / 100;
      setState({ volume: v }, { persist: true, debounce: true });
    });

    el.volSlider.addEventListener('change', function () {
      volumeDragging = false;
      if (volTimer) { clearTimeout(volTimer); volTimer = null; }
      window.klackit.setSettings({ volume: state.volume });
    });
  }

  function bindToggle(input, key) {
    input.addEventListener('change', function () {
      var partial = {};
      partial[key] = input.checked;
      setState(partial, { persist: true });
    });
  }

  function bindGlobalEvents() {
    window.klackit.onKeyEvent(handleKeyEvent);
    window.klackit.onMouseEvent(handleMouseEvent);
    window.klackit.onSettingsChanged(function (settings) {
      updateBanner(settings);
      setState(settings, { persist: false });
    });
  }

  function installGestureResume() {
    function resume() {
      if (audio.ctx && audio.ctx.state === 'suspended') audio.ctx.resume();
    }
    window.addEventListener('pointerdown', resume, { once: true });
    window.addEventListener('keydown', resume, { once: true });
  }

  // ---- Boot ----

  function normalize(settings) {
    var merged = Object.assign({}, DEFAULTS);
    if (settings) {
      Object.keys(DEFAULTS).forEach(function (k) {
        if (typeof settings[k] !== 'undefined') merged[k] = settings[k];
      });
    }
    return merged;
  }

  // Only .content may ever scroll. Focus handling can programmatically
  // scroll other ancestors (including the viewport, despite overflow
  // rules) — snap any such scroll back to zero the instant it happens.
  function installScrollGuard() {
    document.addEventListener('scroll', function (e) {
      var t = e.target;
      if (t === document || t === document.documentElement || t === document.body) {
        var se = document.scrollingElement || document.documentElement;
        if (se.scrollTop) se.scrollTop = 0;
        if (se.scrollLeft) se.scrollLeft = 0;
      } else if (t === el.app) {
        t.scrollTop = 0;
        t.scrollLeft = 0;
      }
    }, true);
  }

  function init() {
    cacheElements();
    bindControls();
    installScrollGuard();

    window.klackit.getPlatform().then(function (p) {
      platform = p || 'win32';
      document.documentElement.dataset.platform = platform;
      shortcutText = platform === 'darwin' ? '⌘⌥K' : 'Ctrl+Alt+K';
      el.shortcutChip.textContent = shortcutText;
      return window.klackit.getSettings();
    }).then(function (settings) {
      state = normalize(settings);
      i18n.setLanguage(state.language);
      document.documentElement.lang = i18n.lang;
      updateBanner(settings || {});

      audio.init();
      audio.setVolume(state.volume);
      audio.setPitchVariation(state.pitchVariation);

      return audio.fetchPacks();
    }).then(function (packs) {
      // A persisted pack id may no longer exist after a pack-set update.
      if (packs.length && !packs.some(function (p) { return p.id === state.packId; })) {
        setState({ packId: packs[0].id }, { persist: true });
      }
      buildPackGrid(packs);
      translateStatic();
      render();
      bindGlobalEvents();
      installGestureResume();
      return audio.start(state.packId);
    }).catch(function (err) {
      // Surface unexpected boot failures without leaving a blank window.
      console.error('KlackIt renderer failed to start:', err);
      translateStatic();
      render();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
