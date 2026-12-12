/* "Pick an op" drop-down shared by the calculator and the payouts form.
   Lists ops that are running now, starting within the hour, or started in the last 24 hours (payouts usually
   happen after the op). The drop-down stays hidden when there is no such op, or when the bot service is off. */
(function () {
  'use strict';
  var API = String((window.VANGUARD_CONFIG && window.VANGUARD_CONFIG.verifyApi) || '').replace(/\/+$/, '');
  var AHEAD = 60 * 60 * 1000, BACK = 24 * 60 * 60 * 1000;

  function token() {
    try {
      var s = JSON.parse(sessionStorage.getItem('vanguardSession') || localStorage.getItem('vanguardSession') || 'null');
      return s && typeof s === 'object' && s.token ? s.token : '';
    } catch (e) { return ''; }
  }
  function localDate(ms) { return new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 10); }
  function option(value, label) { var o = document.createElement('option'); o.value = value; o.textContent = label; return o; }

  // cfg: { select, wrap, onPick(op, { date }) }
  function attach(cfg) {
    if (!API || !cfg || !cfg.select || !cfg.wrap) return;
    var ops = [];
    function build() {
      cfg.select.innerHTML = '';
      cfg.select.appendChild(option('', 'Not tied to an op'));
      ops.forEach(function (o) {
        var when = new Date(o.when).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        cfg.select.appendChild(option(o.id, o.name + ' (' + o.division + ', ' + when + ')'));
      });
      cfg.wrap.hidden = !ops.length;
    }
    function load() {
      fetch(API + '/api/ops', { headers: { Authorization: 'Bearer ' + token() } })
        .then(function (r) { return r.json(); })
        .then(function (res) {
          if (!res || !res.ok) return;
          var now = Date.now();
          ops = (res.ops || []).filter(function (o) { return o.when <= now + AHEAD && o.when >= now - BACK; })
            .sort(function (a, b) { return b.when - a.when; });
          build();
        })
        .catch(function () { /* the picker just stays hidden */ });
    }
    cfg.select.addEventListener('change', function () {
      var op = ops.filter(function (o) { return o.id === cfg.select.value; })[0];
      if (op && cfg.onPick) cfg.onPick(op, { date: localDate(op.when) });
    });
    window.addEventListener('vanguard-auth', load);
    if (window.vanguardUser) load();
  }
  window.vanguardOps = { attach: attach };
})();
