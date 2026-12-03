// The theme toggle. The first paint is set by the inline script in each page's head (dark unless a choice
// was stored); this only flips it and remembers the choice.
(function () {
  var root = document.documentElement;
  function label(btn) {
    var dark = root.getAttribute('data-theme') !== 'light';
    var text = dark ? 'Switch to light mode' : 'Switch to dark mode';
    btn.setAttribute('aria-label', text);
    btn.setAttribute('title', text);
  }
  document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
    label(btn);
    btn.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      root.setAttribute('data-theme', next);
      try {
        localStorage.setItem('cb-theme', next);
      } catch (e) {}
      label(btn);
    });
  });
})();
