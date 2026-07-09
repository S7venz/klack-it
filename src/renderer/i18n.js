/*
 * i18n.js — tiny offline localization layer for KlackIt.
 * Exposes window.i18n with EN + FR dictionaries and a t(key, vars) helper.
 * No dependencies, no network. French strings are hand-written, not machine-translated.
 */
(function () {
  'use strict';

  var dictionaries = {
    en: {
      'win.close': 'Close',

      'hero.toggle': 'Toggle sounds',
      'hero.onTitle': 'Sounds on',
      'hero.offTitle': 'Sounds off',
      'hero.onSub': 'KlackIt is klacking on every keystroke',
      'hero.offSub': 'Turn it on to start klacking',
      'hero.hintLabel': 'toggles it anywhere',

      'section.pack': 'Sound pack',
      'section.volume': 'Volume',
      'section.options': 'Options',
      'section.test': 'Give it a try',
      'section.test.hint': 'Type anywhere to hear it',

      'opt.keyUp': 'Key-up sounds',
      'opt.keyUp.desc': 'A softer click when keys release',
      'opt.mouse': 'Mouse clicks',
      'opt.mouse.desc': 'Klack on mouse buttons too',
      'opt.ding': 'Enter ding',
      'opt.ding.desc': 'A soft bell when you press Enter',
      'opt.pitch': 'Pitch variation',
      'opt.pitch.desc': 'Subtle tone shifts for realism',
      'opt.launch': 'Launch at startup',
      'opt.launch.desc': 'Open KlackIt when you sign in',
      'opt.language': 'Language',

      'lang.auto': 'Auto',
      'lang.autoAria': 'Automatic (match system)',
      'lang.enAria': 'English',
      'lang.frAria': 'French',

      'perm.title': 'Accessibility access needed',
      'perm.body': 'KlackIt needs Accessibility permission to detect your keystrokes.',
      'perm.button': 'Open Settings',

      'footer.quit': 'Quit KlackIt'
    },
    fr: {
      'win.close': 'Fermer',

      'hero.toggle': 'Activer ou désactiver les sons',
      'hero.onTitle': 'Sons activés',
      'hero.offTitle': 'Sons désactivés',
      'hero.onSub': 'KlackIt klacke à chaque frappe',
      'hero.offSub': 'Activez-le pour commencer à klacker',
      'hero.hintLabel': 'pour basculer partout',

      'section.pack': 'Pack de sons',
      'section.volume': 'Volume',
      'section.options': 'Options',
      'section.test': 'Essayez',
      'section.test.hint': "Tapez n'importe où pour l'entendre",

      'opt.keyUp': 'Sons au relâchement',
      'opt.keyUp.desc': 'Un clic plus doux au relâchement des touches',
      'opt.mouse': 'Clics de souris',
      'opt.mouse.desc': 'Klacker aussi sur les boutons de la souris',
      'opt.ding': 'Clochette sur Entrée',
      'opt.ding.desc': 'Une clochette douce quand vous appuyez sur Entrée',
      'opt.pitch': 'Variation de hauteur',
      'opt.pitch.desc': 'De légères variations de ton pour plus de réalisme',
      'opt.launch': 'Lancer au démarrage',
      'opt.launch.desc': "Ouvrir KlackIt à l'ouverture de session",
      'opt.language': 'Langue',

      'lang.auto': 'Auto',
      'lang.autoAria': 'Automatique (selon le système)',
      'lang.enAria': 'Anglais',
      'lang.frAria': 'Français',

      'perm.title': "Accès à l'accessibilité requis",
      'perm.body': "KlackIt a besoin de l'autorisation d'accessibilité pour détecter vos frappes.",
      'perm.button': 'Ouvrir les Réglages',

      'footer.quit': 'Quitter KlackIt'
    }
  };

  var i18n = {
    lang: 'en',

    /* Map a settings value ("auto" | "en" | "fr") to an effective language code. */
    resolve: function (setting) {
      if (setting === 'fr') return 'fr';
      if (setting === 'en') return 'en';
      var nav = (navigator.language || 'en').toLowerCase();
      return nav.indexOf('fr') === 0 ? 'fr' : 'en';
    },

    setLanguage: function (setting) {
      this.lang = this.resolve(setting);
      return this.lang;
    },

    /* Translate a key, optionally interpolating {name} placeholders from vars. */
    t: function (key, vars) {
      var table = dictionaries[this.lang] || dictionaries.en;
      var str = table[key];
      if (str == null) str = dictionaries.en[key];
      if (str == null) str = key;
      if (vars) {
        str = str.replace(/\{(\w+)\}/g, function (match, name) {
          return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : match;
        });
      }
      return str;
    }
  };

  window.i18n = i18n;
})();
