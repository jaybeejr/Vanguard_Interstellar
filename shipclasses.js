/* Ship classes for the "Our Ships" lists on the division pages.

   Ships are saved as plain names, so this list decides which class each one falls under. A ship matches a class when
   its name contains one of that class's words (whole words only, so "ion" will not match "Constellation").
   If several words match, the longest one wins: "Cutlass Red" goes to Medical & Support even though "cutlass" is
   listed under Multi-role. A ship that matches nothing is shown under "Other".

   To fix a wrong class or add a new ship, add its name (lower case) to the right list below. The order of the
   classes here is the order they appear on the page. */
(function () {
  'use strict';
  var CLASSES = [
    ['Capital Ships', ['idris', 'javelin', 'polaris', 'perseus', 'bengal', 'kraken', 'liberator', 'pioneer']],
    ['Fighters', ['gladius', 'arrow', 'hornet', 'f7a', 'f7c', 'f8c', 'lightning', 'sabre', 'buccaneer', 'vanguard', 'hurricane',
      'talon', 'blade', 'scythe', 'glaive', 'ares', 'hawk']],
    ['Bombers', ['eclipse', 'retaliator', 'vanguard harbinger', 'a2 hercules', 'a1 spirit']],
    ['Gunships & Dropships', ['redeemer', 'hammerhead', 'valkyrie', 'm2 hercules', 'hoplite']],
    ['Multi-role', ['aurora', '100i', '125a', '135c', '300i', '315p', '325a', '350r', 'avenger', 'cutlass', 'freelancer', 'constellation',
      'mustang', 'corsair', 'zeus', 'spirit', 'nomad', 'starlancer', 'mercury', 'herald', 'cutter', 'defender', 'syulen']],
    ['Cargo & Haulers', ['c2 hercules', 'caterpillar', 'hull a', 'hull b', 'hull c', 'hull d', 'hull e', 'freelancer max', 'starlancer max',
      'c1 spirit', 'raft', 'mule', 'constellation taurus']],
    ['Mining', ['prospector', 'mole', 'roc', 'golem', 'orion']],
    ['Salvage', ['vulture', 'reclaimer']],
    ['Medical & Support', ['apollo', 'cutlass red', 'starfarer', 'vulcan']],
    ['Exploration', ['carrack', '400i', '600i', 'terrapin', 'odyssey', 'pathfinder', 'expanse', 'constellation aquila', 'endeavor']],
    ['Snubs & Racers', ['merlin', 'archimedes', '85x', 'razor', 'nox', 'pisces', 'dragonfly']],
    ['Ground Vehicles', ['ursa', 'cyclone', 'nova', 'ballista', 'tonk', 'pulse', 'lynx', 'hoverquad', 'storm', 'centurion', 'spartan']]
  ];
  var OTHER = 'Other';

  function norm(s) { return ' ' + String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' '; }
  var rules = [];
  CLASSES.forEach(function (c) {
    c[1].forEach(function (w) { var k = norm(w); rules.push({ cls: c[0], key: k, len: k.length }); });
  });

  function classOf(ship) {
    var name = norm(ship), best = null;
    rules.forEach(function (r) {
      if (name.indexOf(r.key) !== -1 && (!best || r.len > best.len)) best = r;
    });
    return best ? best.cls : OTHER;
  }
  window.vanguardShipClass = classOf;
  window.vanguardShipClassOrder = CLASSES.map(function (c) { return c[0]; }).concat([OTHER]);
})();
