(function () {
  'use strict';
  var items = [], idleTimer = null;
  var KEY = 'vanguardPayouts', PIN_KEY = 'vanguardAdminPin', TRY_KEY = 'vanguardAdminTries';
  // Default PIN (stored only as a salted SHA-256 hash). Changing the PIN on the admin page overrides it in that browser only.
  var PRESET = { salt: 'a247379eaa42a1a4021b23d3', hash: '381cc15d14994d48bc592d6fa98956cb9d69c2ea9be4730872b3d5c34445bdd3' };
  var MAX_TRIES = 5, LOCK_MS = 60000, IDLE_MS = 10 * 60 * 1000;
  var $ = function (s) { return document.querySelector(s); };
  var fmt = function (n) { return Math.round(n).toLocaleString('en-US'); };
  var items = [], idleTimer = null;
  // The commander's own share is kept in storage but never shown or exported here.
  function shown() { return items.filter(function (x) { return !x.commander; }); }

  // Who may open this page: the adminUsers list in config.js (not case sensitive).
  var ADMINS = ((window.VANGUARD_CONFIG && window.VANGUARD_CONFIG.adminUsers) || ['JayBeeJR', 'Stormbryngr']).map(function (n) { return String(n).toLowerCase(); });
  function getCurrentUser() { return window.vanguardUser || null; }
  function isAdmin(user) { return !!user && ADMINS.indexOf(String(user).toLowerCase()) !== -1; }
  function read(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; }
  }
  function write(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); return true; } catch (e) { return false; }
  }
  function load() { var a = read(KEY, []); return Array.isArray(a) ? a.filter(function (x) { return x && typeof x.player === 'string' && typeof x.amount === 'number'; }) : []; }
  var DAY = 24 * 60 * 60 * 1000, ARCH_KEY = 'vanguardPayoutsArchive';
  function readArchive() { var a = read(ARCH_KEY, []); return Array.isArray(a) ? a : []; }
  function archive(list) {
    var arch = readArchive(), now = Date.now();
    list.forEach(function (x) { var c = {}; for (var k in x) c[k] = x[k]; c.archivedAt = now; arch.push(c); });
    return write(ARCH_KEY, arch);
  }
  function sweep() {
    var now = Date.now(), changed = false, keep = [], gone = [];
    items.forEach(function (x) {
      if (x.paid) {
        if (!x.paidAt) { x.paidAt = now; changed = true; }
        if (now - x.paidAt >= DAY) { gone.push(x); return; }
      }
      keep.push(x);
    });
    if (gone.length) { if (!archive(gone)) return; items = keep; changed = true; }
    if (changed) write(KEY, items);
  }
  function say(sel, t) { $(sel).textContent = t; }

  // ---------- PIN hashing ----------
  function hash(salt, pin) {
    if (!(window.crypto && crypto.subtle && window.TextEncoder)) return Promise.reject(new Error('nosubtle'));
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin)).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  }
  function newSalt() {
    var a = new Uint8Array(12);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a); else for (var i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  var validPin = function (p) { return /^[A-Za-z0-9]{4,12}$/.test(p); };
  var NO_CRYPTO = 'This browser cannot check PINs on this page. Open the site from its normal https web address and try again.';
  function setPin(pin) {
    var salt = newSalt();
    return hash(salt, pin).then(function (h) { return write(PIN_KEY, { salt: salt, hash: h }); });
  }
  function checkPin(pin) {
    var rec = read(PIN_KEY, null) || PRESET;
    if (!rec) return Promise.resolve(false);
    return hash(rec.salt, pin).then(function (h) { return h === rec.hash; });
  }

  // ---------- Attempt limiting ----------
  function waitLeft() {
    var t = read(TRY_KEY, { n: 0, until: 0 });
    return Math.max(0, Math.ceil((t.until - Date.now()) / 1000));
  }
  function failed() {
    var t = read(TRY_KEY, { n: 0, until: 0 });
    t.n = (t.n || 0) + 1;
    if (t.n >= MAX_TRIES) { t.n = 0; t.until = Date.now() + LOCK_MS; }
    write(TRY_KEY, t);
  }
  function cleared() { write(TRY_KEY, { n: 0, until: 0 }); }

  // ---------- Gate ----------
  var setupMode = !read(PIN_KEY, null) && !PRESET;
  function showGate() {
    if (setupMode) {
      $('#gateTitle').textContent = 'CREATE ADMIN PIN';
      $('#pinLabel').textContent = 'Choose a PIN (4 to 12 letters or numbers)';
      $('#pin2Wrap').hidden = false; $('#pin2').required = true;
      $('#gateBtn').textContent = 'SAVE PIN AND UNLOCK';
    }
  }
  $('#gateForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var pin = $('#pin').value;
    if (setupMode) {
      if (!validPin(pin)) { say('#gateMsg', 'Use 4 to 12 letters or numbers for your PIN.'); return; }
      if (pin !== $('#pin2').value) { say('#gateMsg', 'The two PINs do not match.'); return; }
      setPin(pin).then(function (ok) {
        if (!ok) { say('#gateMsg', 'This browser blocked saving the PIN. Allow site storage and try again.'); return; }
        setupMode = false; unlock();
      }).catch(function () { say('#gateMsg', NO_CRYPTO); });
      return;
    }
    var w = waitLeft();
    if (w > 0) { say('#gateMsg', 'Too many wrong tries. Wait ' + w + ' seconds.'); return; }
    checkPin(pin).then(function (ok) {
      if (ok) { cleared(); unlock(); }
      else { failed(); $('#pin').value = ''; var w2 = waitLeft(); say('#gateMsg', w2 > 0 ? 'Too many wrong tries. Wait ' + w2 + ' seconds.' : 'Wrong PIN.'); }
    }).catch(function () { say('#gateMsg', NO_CRYPTO); });
  });

  function unlock() {
    if (!isAdmin(getCurrentUser())) { checkAccess(); return; }

   $('#pin').value = '';
    $('#pin2').value = '';
    say('#gateMsg', '');

   $('#gate').hidden = true;
   $('#adminContent').hidden = false;
    $('#lockBtn').hidden = false;

   document.querySelector('.page-hero p').textContent =
    'Payout overview and controls for leadership.';

   if (API) { items = []; } else { items = load(); sweep(); }
    render();
    resetIdle();
  }
  // Only listed admins ever see the PIN box; everyone else sees "access denied".
  function checkAccess() {
    var u = getCurrentUser();
    if (!u) return;
    var ok = isAdmin(u);
    $('#adminContent').hidden = true;
    $('#gate').hidden = !ok;
    $('#denied').hidden = ok;
  }
  window.addEventListener('vanguard-auth', checkAccess);
  checkAccess();
  function lock() { location.reload(); }
  function resetIdle() { clearTimeout(idleTimer); idleTimer = setTimeout(lock, IDLE_MS); }
  ['click', 'keydown'].forEach(function (ev) { document.addEventListener(ev, function () { if (!$('#adminContent').hidden) resetIdle(); }); });
  $('#lockBtn').addEventListener('click', lock);

  // ---------- Admin view ----------
  function td(tr, text, cls) { var c = document.createElement('td'); c.textContent = text; if (cls) c.className = cls; tr.appendChild(c); return c; }
  function persist() { if (API) return; if (!write(KEY, items)) say('#msg', 'This browser blocked saving. Export a backup so you do not lose data.'); }

  var API = String((window.VANGUARD_CONFIG && window.VANGUARD_CONFIG.verifyApi) || '').replace(/\/+$/, '');
  var srvAccounts = null, adminKey = '', serverArchived = 0;

  function srvFetch(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ Authorization: 'Bearer ' + adminKey }, opts.headers || {});
    return fetch(API + path, opts).then(function (r) { return r.json().catch(function () { return { ok: false, error: 'Unexpected reply from the account service.' }; }); });
  }
  function loadServerAccounts(note) {
    adminKey = $('#adminKey').value;
    if (!adminKey) { say('#msg', 'Enter the admin key first.'); return; }
    say('#msg', 'Loading accounts...');
    srvFetch('/api/admin/accounts').then(function (res) {
      if (!res.ok) { srvAccounts = null; say('#msg', res.error || 'Could not load accounts.'); renderAccounts(); return; }
      srvAccounts = res.accounts || [];
      loadServerPayouts();
      say('#msg', res.truncated ? 'Showing the first 1,000 accounts.' : (typeof note === 'string' ? note : ''));
      renderAccounts();
    }).catch(function () { say('#msg', 'Could not reach the account service.'); });
  }
  function loadServerPayouts() {
    srvFetch('/api/admin/payouts').then(function (res) {
      if (!res.ok) { say('#msg', res.error || 'Could not load payouts.'); return; }
      items = res.payouts || []; serverArchived = res.archived || 0; render(); renderPasses();
    }).catch(function () { say('#msg', 'Could not reach the account service.'); });
  }
  // ---------- operations passes ----------
  function renderPasses() {
    var sec = $('#passSection');
    if (!API) { sec.hidden = true; return; }
    sec.hidden = false;
    var body = $('#passes'); body.innerHTML = '';
    var now = Date.now(), day = function (ms) { return ms ? new Date(ms).toISOString().slice(0, 10) : ''; };
    function status(a) { return a.passEnded ? 'ENDED' : (!a.passExpires || now > a.passExpires ? 'EXPIRED' : 'ACTIVE'); }
    var list = (srvAccounts || []).filter(function (a) { return a.pass; });
    list.sort(function (a, b) {
      var x = status(a) === 'ACTIVE' ? 0 : 1, y = status(b) === 'ACTIVE' ? 0 : 1;
      return x - y || (b.passStarted || 0) - (a.passStarted || 0);
    });
    list.forEach(function (a) {
      var st = status(a), tr = document.createElement('tr');
      var owed = 0;
      items.forEach(function (x) { if (!x.commander && !x.paid && String(x.player).toLowerCase() === String(a.username).toLowerCase()) owed += x.amount; });
      td(tr, a.username); td(tr, a.discordName || '');
      var c = document.createElement('td'), tag = document.createElement('span');
      tag.className = 'tag' + (st === 'ACTIVE' ? '' : ' paid'); tag.textContent = st; c.appendChild(tag); tr.appendChild(c);
      td(tr, day(a.passStarted));
      td(tr, st === 'ENDED' ? 'Ended ' + day(a.passEnded) : day(a.passExpires));
      td(tr, fmt(owed) + ' aUEC', 'num');
      var act = document.createElement('td');
      if (st === 'ACTIVE') {
        var b = document.createElement('button'); b.type = 'button'; b.className = 'btn small'; b.textContent = 'End pass';
        b.addEventListener('click', function () {
          if (!confirm('End the pass for ' + a.username + '? They will be signed out.')) return;
          srvFetch('/api/admin/pass/end', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: a.username }) })
            .then(function (res) { if (res.ok) loadServerAccounts('Ended the pass for ' + a.username + '.'); else say('#msg', res.error || 'Could not end that pass.'); });
        });
        act.appendChild(b);
      }
      tr.appendChild(act); body.appendChild(tr);
    });
    $('#passesEmpty').textContent = list.length ? '' : (srvAccounts ? 'No operations passes yet.' : 'Enter your admin key and press Load accounts.');
  }
  function renderServerAccounts() {
    renderPasses();
    var hs = read('vanguardHangars', {}); if (!hs || typeof hs !== 'object') hs = {};
    var body = $('#accounts'); body.innerHTML = '';
    $('#sAccts').textContent = srvAccounts ? srvAccounts.length : '-';
    $('#accountsNote').textContent = 'These accounts are held by your Discord bot service. Hangars are saved on each player\u2019s own device.';
    if (!srvAccounts) { $('#accountsEmpty').textContent = 'Enter your admin key and press Load accounts.'; return; }
    srvAccounts.forEach(function (a) {
      var tr = document.createElement('tr');
      var ships = Array.isArray(hs[String(a.username).toLowerCase()]) ? hs[String(a.username).toLowerCase()] : null;
      td(tr, a.username); td(tr, a.pass ? 'Operations pass' : 'Discord bot'); td(tr, a.discordName || '');
      td(tr, a.created ? new Date(a.created).toISOString().slice(0, 10) : '');
      td(tr, ships && ships.length ? ships.map(function (s) { return s.ship; }).join(', ') : 'On player device');
      var c = document.createElement('td'), b = document.createElement('button');
      b.type = 'button'; b.className = 'btn small'; b.textContent = 'Remove';
      b.addEventListener('click', function () {
        if (!confirm('Remove the account ' + a.username + '? They will be signed out and the name becomes free.')) return;
        srvFetch('/api/admin/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: a.username }) })
          .then(function (res) { if (res.ok) loadServerAccounts('Removed ' + a.username + '.'); else say('#msg', res.error || 'Could not remove it.'); });
      });
      c.appendChild(b); tr.appendChild(c); body.appendChild(tr);
    });
    $('#accountsEmpty').textContent = srvAccounts.length ? '' : 'No accounts yet.';
  }

  function renderAccounts() {
    if (API) { renderServerAccounts(); return; }
    var us = read('vanguardUsers', {}), hs = read('vanguardHangars', {});
    if (!us || typeof us !== 'object') us = {};
    if (!hs || typeof hs !== 'object') hs = {};
    var keys = Object.keys(us).sort();
    $('#sAccts').textContent = keys.length;
    var body = $('#accounts'); body.innerHTML = '';
    keys.forEach(function (k) {
      var u = us[k] || {}, ships = Array.isArray(hs[k]) ? hs[k] : [];
      var tr = document.createElement('tr');
      td(tr, u.name || k);
      td(tr, u.discord ? 'Discord' : 'Password');
      td(tr, u.verified ? 'Verified: ' + u.verified.discordName : (u.discord ? 'Discord login' : 'Not verified'));
      td(tr, u.created ? new Date(u.created).toISOString().slice(0, 10) : '');
      td(tr, ships.length ? ships.map(function (s) { return s.nick ? s.ship + ' (' + s.nick + ')' : s.ship; }).join(', ') : 'None yet');
      td(tr, '');
      body.appendChild(tr);
    });
    $('#accountsEmpty').textContent = keys.length ? '' : 'No accounts have been created in this browser yet.';
  }

  function render() {
    renderAccounts();
    var owed = 0, paid = 0, players = {}, payers = {}, divs = {};
    shown().forEach(function (x) {
      var p = players[x.player] = players[x.player] || { owed: 0, paid: 0 };
      var d = divs[x.division || 'Other'] = divs[x.division || 'Other'] || { owed: 0, paid: 0 };
      if (x.paid) { paid += x.amount; p.paid += x.amount; d.paid += x.amount; }
      else {
        owed += x.amount; p.owed += x.amount; d.owed += x.amount;
        var k = x.payer || 'Not recorded';
        var q = payers[k] = payers[k] || { n: 0, total: 0 };
        q.n++; q.total += x.amount;
      }
    });
    $('#sOwed').textContent = fmt(owed) + ' aUEC';
    $('#sPaid').textContent = fmt(paid) + ' aUEC';
    $('#sCount').textContent = shown().length;
    $('#archInfo').textContent = 'Archived entries (paid more than 24 hours ago): ' + (API ? serverArchived : readArchive().filter(function (x) { return !x.commander; }).length);

    var bp = $('#byPlayer'); bp.innerHTML = '';
    var names = Object.keys(players).sort();
    names.forEach(function (n) {
      var tr = document.createElement('tr');
      td(tr, n); td(tr, fmt(players[n].owed), 'num'); td(tr, fmt(players[n].paid), 'num');
      var a = document.createElement('td');
      if (players[n].owed > 0) {
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'btn small'; b.textContent = 'Mark all paid';
        b.addEventListener('click', function () {
          if (!confirm('Mark everything owed to ' + n + ' as paid?')) return;
          if (API) {
            srvFetch('/api/admin/payouts/mark', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ player: n }) })
              .then(function (res) { if (res.ok) { loadServerPayouts(); say('#msg', 'Marked all payouts for ' + n + ' as paid.'); } else say('#msg', res.error || 'Could not do that.'); });
            return;
          }
          items.forEach(function (x) { if (x.player === n && !x.paid && !x.commander) { x.paid = true; x.paidAt = Date.now(); } });
          persist(); render(); say('#msg', 'Marked all payouts for ' + n + ' as paid.');
        });
        a.appendChild(b);
      }
      tr.appendChild(a); bp.appendChild(tr);
    });
    $('#byPlayerEmpty').textContent = names.length ? '' : (API ? 'No payouts yet. Enter your admin key and press Load accounts to load them.' : 'No payouts saved in this browser yet.');

    var py = $('#byPayer'); py.innerHTML = '';
    Object.keys(payers).sort().forEach(function (n) {
      var tr = document.createElement('tr'); td(tr, n); td(tr, payers[n].n, 'num'); td(tr, fmt(payers[n].total), 'num'); py.appendChild(tr);
    });
    var dv = $('#byDivision'); dv.innerHTML = '';
    Object.keys(divs).sort().forEach(function (n) {
      var tr = document.createElement('tr'); td(tr, n); td(tr, fmt(divs[n].owed), 'num'); td(tr, fmt(divs[n].paid), 'num'); dv.appendChild(tr);
    });
  }

  var HEAD = ['Date', 'Username', 'Operation', 'Division', 'Amount (aUEC)', 'Status', 'Go to for payment', 'Marked paid', 'Vehicle', 'Role'];
  function stamp(t) { return t ? new Date(t).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : ''; }
  function toRows(list, withArchived) {
    return list.map(function (x) {
      var r = [x.date || '', x.player, x.op || '', x.division || '', x.amount, x.paid ? 'Paid' : 'Owed', x.payer || '', stamp(x.paidAt), x.vehicle || '', x.role || ''];
      if (withArchived) r.push(stamp(x.archivedAt));
      return r;
    });
  }
  $('#exportArchive').addEventListener('click', function () {
    function go(arch) {
      if (!arch.length) { say('#msg', 'The archive is empty.'); return; }
      window.downloadXlsx('vanguard-payouts-archive.xlsx', 'Archive', HEAD.concat(['Archived']), toRows(arch, true));
    }
    if (API) {
      srvFetch('/api/admin/payouts/archive').then(function (res) { if (res.ok) go(res.archive || []); else say('#msg', res.error || 'Could not load the archive. Enter your admin key first.'); })
        .catch(function () { say('#msg', 'Could not reach the account service.'); });
      return;
    }
    go(readArchive().filter(function (x) { return !x.commander; }));
  });
  $('#exportBackup').addEventListener('click', function () {
    if (!shown().length) { say('#msg', 'There are no payouts to export.'); return; }
    window.downloadXlsx('vanguard-payouts-backup.xlsx', 'Payouts', HEAD, toRows(shown(), false));
  });
  $('#delPaid').addEventListener('click', function () {
    var n = items.filter(function (x) { return x.paid; }).length;
    if (!n) { say('#msg', 'There are no paid entries to delete.'); return; }
    if (confirm('Archive and remove ' + n + ' paid entries from the log?')) {
      if (API) {
        srvFetch('/api/admin/payouts/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'paid' }) })
          .then(function (res) { if (res.ok) { loadServerPayouts(); say('#msg', 'Archived and removed ' + res.removed + ' paid entries.'); } else say('#msg', res.error || 'Could not do that.'); });
        return;
      }
      var gone = items.filter(function (x) { return x.paid; });
      if (!archive(gone)) { say('#msg', 'Could not save the archive, so nothing was deleted.'); return; }
      items = items.filter(function (x) { return !x.paid; }); persist(); render(); say('#msg', 'Archived and removed ' + n + ' paid entries.');
    }
  });
  $('#delAll').addEventListener('click', function () {
    if (!items.length) { say('#msg', 'There is nothing to delete.'); return; }
    if (confirm('Delete ALL ' + items.length + ' payout entries' + (API ? ' for everyone' : ' from this browser') + '? This cannot be undone.')) {
      if (API) {
        srvFetch('/api/admin/payouts/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'all' }) })
          .then(function (res) { if (res.ok) { loadServerPayouts(); say('#msg', 'All payouts deleted.'); } else say('#msg', res.error || 'Could not do that.'); });
        return;
      }
      items = []; persist(); render(); say('#msg', 'All payouts deleted.');
    }
  });

  $('#pinForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var cur = $('#curPin').value, a = $('#newPin').value, b = $('#newPin2').value;
    if (!validPin(a)) { say('#pinMsg', 'Use 4 to 12 letters or numbers for the new PIN.'); return; }
    if (a !== b) { say('#pinMsg', 'The new PINs do not match.'); return; }
    checkPin(cur).then(function (ok) {
      if (!ok) { say('#pinMsg', 'Current PIN is wrong.'); return; }
      setPin(a).then(function (saved) {
        say('#pinMsg', saved ? 'PIN changed.' : 'This browser blocked saving the PIN.');
        if (saved) { $('#curPin').value = ''; $('#newPin').value = ''; $('#newPin2').value = ''; }
      });
    }).catch(function () { say('#pinMsg', NO_CRYPTO); });
  });

  if (API) {
    $('#srvTools').hidden = false;
    $('#loadAccounts').addEventListener('click', function () { loadServerAccounts(); });
  }
  showGate();
})();
