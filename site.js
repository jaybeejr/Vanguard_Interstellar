/* Small helpers for every page: the Divisions drop-down and photo fallbacks. */
(function () {
  'use strict';

  // ----- Divisions drop-down (a native <details> menu) -----
  var menus = document.querySelectorAll('details.dd');
  document.addEventListener('click', function (e) {
    menus.forEach(function (m) { if (m.open && !m.contains(e.target)) m.open = false; });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    menus.forEach(function (m) { if (m.open) { m.open = false; m.querySelector('summary').focus(); } });
  });

  // ----- Division photos -----
  // Looks for images/<name>.jpg, then .jpeg, .png, .webp, and shows a placeholder until you add your own.
  var EXT = ['jpg', 'jpeg', 'png', 'webp'];
  function next(img) {
    var base = img.getAttribute('data-base');
    var i = Number(img.getAttribute('data-i') || 0) + 1;
    img.setAttribute('data-i', i);
    img.src = i < EXT.length ? base + '.' + EXT[i] : base + '-placeholder.svg';
  }
  window.divisionPhotoMissing = function (img) { if (img.getAttribute('data-done')) return; if (Number(img.getAttribute('data-i') || 0) >= EXT.length) { img.setAttribute('data-done', '1'); return; } next(img); };
  document.querySelectorAll('img[data-base]').forEach(function (img) {
    // The image may have failed before this script ran.
    if (img.complete && img.naturalWidth === 0) window.divisionPhotoMissing(img);
  });
})();
