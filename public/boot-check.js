// Classic (non-module) watchdog: if the app module fails to load (for example a server started
// from an older checkout, or a missing file), say so instead of showing "Connecting…" forever.
// It cannot import i18n.js (that is part of the module graph that may have failed), so it carries
// its own two strings and reads the language the app cached in localStorage.
(function () {
  var text = {
    en: {
      label: 'Not connected',
      note: 'The app did not finish loading. Stop the server (Ctrl+C), run "npm start" again, then open the new launch URL or refresh this page.',
    },
    my: {
      label: 'မချိတ်ဆက်ရသေးပါ',
      note: 'App ကို load လုပ်၍ မပြီးဆုံးပါ။ Server ကို ရပ်ပါ (Ctrl+C)၊ "npm start" ကို ပြန် run ပြီး launch URL အသစ်ကို ဖွင့်ပါ သို့မဟုတ် ဤစာမျက်နှာကို refresh လုပ်ပါ။',
    },
  };
  window.setTimeout(function () {
    if (window.__commandCenterBooted) return;
    var language = 'en';
    try {
      if (window.localStorage.getItem('command-center.ui-language') === 'my') language = 'my';
    } catch (error) {
      language = 'en';
    }
    var label = document.getElementById('connection');
    if (label) label.textContent = text[language].label;
    var note = document.getElementById('notice');
    if (note) {
      note.textContent = text[language].note;
      note.hidden = false;
    }
  }, 8000);
})();
