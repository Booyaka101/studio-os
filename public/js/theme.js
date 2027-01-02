(function () {
  var root = document.documentElement;
  var toggleBtn = document.getElementById('theme-toggle');
  var sun = document.getElementById('icon-sun');
  var moon = document.getElementById('icon-moon');

  function syncThemeIcons() {
    var dark = root.dataset.theme === 'dark';
    if (sun) sun.classList.toggle('hidden', !dark);
    if (moon) moon.classList.toggle('hidden', dark);
    if (toggleBtn) toggleBtn.setAttribute('aria-pressed', String(dark));
  }

  syncThemeIcons();

  if (toggleBtn) {
    toggleBtn.addEventListener('click', function () {
      var next = root.dataset.theme === 'dark' ? 'light' : 'dark';
      root.dataset.theme = next;
      try { localStorage.setItem('booyaka:theme', next); } catch (e) {}
      syncThemeIcons();
      var frames = document.querySelectorAll('iframe');
      for (var i = 0; i < frames.length; i++) {
        try {
          frames[i].contentWindow.postMessage({ type: 'booyaka:theme', theme: next }, window.location.origin);
        } catch (e) {}
      }
    });
  }

  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var onMq = function (ev) {
      var saved = null;
      try { saved = localStorage.getItem('booyaka:theme'); } catch (e) {}
      if (saved !== 'dark' && saved !== 'light') {
        root.dataset.theme = ev.matches ? 'dark' : 'light';
        syncThemeIcons();
      }
    };
    if (mq.addEventListener) mq.addEventListener('change', onMq);
  }

  window.addEventListener('message', function (ev) {
    if (ev.origin !== window.location.origin) return;
    if (ev.data && ev.data.type === 'booyaka:theme' && (ev.data.theme === 'light' || ev.data.theme === 'dark')) {
      root.dataset.theme = ev.data.theme;
      syncThemeIcons();
    }
  });
})();
