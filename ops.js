/* Operations page.
   Ops are created here and shared with every signed-in member through the account service (config.js verifyApi).
   Members join as a pilot (choosing a ship from their hangar) or as crew (choosing a role and a pilot). */
(function () {
  'use strict';
  var API = String((window.VANGUARD_CONFIG && window.VANGUARD_CONFIG.verifyApi) || '').replace(/\/+$/, '');
  var CREW_ROLES = ['Gunner', 'Engineer', 'Turret', 'Laser', 'Salvage', 'Box jock', 'Medic', 'FPS', 'Other'];
  var OVER_MS = 6 * 3600000;
  var $ = function (s) { return document.querySelector(s); };

  if (!API) { $('#needsService').hidden = false; $('#opsContent').hidden = true; return; }

  var me = '', canManage = false, ops = [], hangar = [], started = false;

  function say(t) { $('#msg').textContent = t; }
  function token() {
    try {
      var s = JSON.parse(sessionStorage.getItem('vanguardSession') || localStorage.getItem('vanguardSession') || 'null');
      return s && typeof s === 'object' && s.token ? s.token : '';
    } catch (e) { return ''; }
  }
  function service(path, body) {
    var opts = { headers: { Authorization: 'Bearer ' + token() } };
    if (body) { opts.method = 'POST'; opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch(API + path, opts).then(function (r) { return r.json().catch(function () { return { ok: false, error: 'Unexpected reply from the account service.' }; }); });
  }
  function notifyNote(code) {
    var m = {
      'not-configured': ' Discord was not notified: no webhook is set for this division on the bot service.',
      'bad-url': ' Discord was not notified: OPS_WEBHOOK_URL is not a valid Discord webhook link.',
      'discord-error': ' Discord did not accept the notice. The webhook may have been deleted.',
      'rate': ' Discord notice skipped (too many in a minute).'
    };
    return m[code] || '';
  }
  function offline() { say('Could not reach the account service. Try again in a moment.'); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function option(value, label) { var o = document.createElement('option'); o.value = value; o.textContent = label; return o; }
  function fmtWhen(ms) {
    return new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function same(a, b) { return String(a || '').toLowerCase() === String(b || '').toLowerCase(); }
  function replaceOp(updated) {
    var found = false;
    ops = ops.map(function (o) { if (o.id === updated.id) { found = true; return updated; } return o; });
    if (!found) ops.push(updated);
    ops.sort(function (a, b) { return a.when - b.when; });
  }

  // ---------- load ----------
  function refresh() {
    $('#empty').textContent = ops.length ? '' : 'Loading ops...';
    service('/api/ops').then(function (res) {
      if (!res.ok) { say(res.error || 'Could not load ops.'); $('#empty').textContent = ''; return; }
      me = res.me || me; canManage = !!res.canManage; ops = res.ops || [];
      $('#createPanel').hidden = !!res.pass; // operations passes can join ops but not create them
      render();
    }).catch(function () { offline(); $('#empty').textContent = ''; });
  }
  function loadHangar() {
    service('/api/hangar').then(function (res) {
      if (res.ok && Array.isArray(res.ships)) { hangar = res.ships; render(); }
    }).catch(function () {});
  }

  // ---------- roster ----------
  function crewOf(o, pilot) { return o.people.filter(function (p) { return p.type === 'crew' && p.pilot === pilot.user; }); }
  function removeButton(o, p) {
    var b = el('button', 'btn small', 'Remove');
    b.type = 'button';
    b.setAttribute('aria-label', 'Remove ' + p.user + ' from ' + o.name);
    b.addEventListener('click', function () {
      if (!confirm('Remove ' + p.user + ' from this op?')) return;
      service('/api/ops/remove', { id: o.id, user: p.user }).then(function (res) {
        if (!res.ok) { say(res.error || 'Could not remove that person.'); return; }
        replaceOp(res.op); render(); say('Removed ' + p.user + '.');
      }).catch(offline);
    });
    return b;
  }
  function personLine(o, p, text, isHost) {
    var li = el('li', 'person' + (same(p.user, me) ? ' me' : ''));
    li.appendChild(el('span', '', text));
    if (isHost && !same(p.user, me)) li.appendChild(removeButton(o, p));
    return li;
  }
  function roster(o, isHost) {
    var box = el('div', 'roster');
    var pilots = o.people.filter(function (p) { return p.type === 'pilot'; });
    var placedNames = {};
    if (!pilots.length) box.appendChild(el('p', 'help', 'No pilots yet. Sign up as a pilot to bring a ship.'));
    pilots.forEach(function (pl) {
      var crew = crewOf(o, pl);
      crew.forEach(function (c) { placedNames[c.user] = 1; });
      var block = el('div', 'crewblock');
      var head = el('div', 'crewhead');
      head.appendChild(el('strong', '', pl.ship));
      var seats = pl.seats > 0 ? crew.length + '/' + pl.seats + ' crew' : crew.length + ' crew';
      head.appendChild(el('span', '', pl.user + ' - ' + seats));
      if (isHost && !same(pl.user, me)) head.appendChild(removeButton(o, pl));
      block.appendChild(head);
      if (crew.length) {
        var ul = el('ul', 'people');
        crew.forEach(function (c) { ul.appendChild(personLine(o, c, c.role + ': ' + c.user, isHost)); });
        block.appendChild(ul);
      }
      box.appendChild(block);
    });
    var loose = o.people.filter(function (p) { return p.type === 'crew' && !placedNames[p.user]; });
    if (loose.length) {
      var lb = el('div', 'crewblock loose');
      lb.appendChild(el('div', 'crewhead')).appendChild(el('strong', '', 'JOINED, NOT PLACED (' + loose.length + ')'));
      var lu = el('ul', 'people');
      loose.forEach(function (c) { lu.appendChild(personLine(o, c, c.role + ': ' + c.user, isHost)); });
      lb.appendChild(lu); box.appendChild(lb);
    }
    return box;
  }

  // ---------- join form ----------
  function joinForm(o, mine) {
    var d = el('details', 'joinbox');
    d.appendChild(el('summary', 'op-summary', mine ? 'CHANGE MY SPOT' : 'JOIN THIS OP'));
    var form = el('form'); form.autocomplete = 'off';
    var fields = el('div', 'fields');
    var uid = 'j' + o.id;

    function field(labelText, control, id) {
      var w = el('div'); var l = el('label', '', labelText); l.setAttribute('for', id); control.id = id;
      w.appendChild(l); w.appendChild(control); return w;
    }

    // Pilot or crew
    var typeSel = el('select');
    typeSel.appendChild(option('pilot', 'Pilot (I am flying a ship)'));
    typeSel.appendChild(option('crew', 'Crew (I am joining a pilot)'));
    fields.appendChild(field('I am joining as', typeSel, uid + 't'));

    // Pilot fields
    var pilotWrap = el('div', 'subfields');
    var shipSel = el('select');
    hangar.forEach(function (s) { shipSel.appendChild(option(s.ship, s.ship + (s.nick ? ' "' + s.nick + '"' : ''))); });
    shipSel.appendChild(option('', hangar.length ? 'Other ship (type below)' : 'Type your ship below'));
    var shipTxt = el('input'); shipTxt.type = 'text'; shipTxt.maxLength = 60; shipTxt.placeholder = 'Ship name';
    var seats = el('input'); seats.type = 'number'; seats.min = '0'; seats.max = '20'; seats.step = '1'; seats.placeholder = '0 = no limit';
    pilotWrap.appendChild(field('Your ship', shipSel, uid + 's'));
    var shipTxtWrap = field('Ship name', shipTxt, uid + 'n'); pilotWrap.appendChild(shipTxtWrap);
    pilotWrap.appendChild(field('Crew seats (optional)', seats, uid + 'c'));

    // Crew fields
    var crewWrap = el('div', 'subfields');
    var roleSel = el('select');
    CREW_ROLES.forEach(function (r) { roleSel.appendChild(option(r, r)); });
    var pilotSel = el('select');
    pilotSel.appendChild(option('', 'No pilot yet (join not placed)'));
    o.people.filter(function (p) { return p.type === 'pilot' && !same(p.user, me); }).forEach(function (p) {
      var taken = crewOf(o, p).filter(function (c) { return !same(c.user, me); }).length;
      var full = p.seats > 0 && taken >= p.seats;
      var left = p.seats > 0 ? (full ? ' - FULL' : ' - ' + (p.seats - taken) + ' seats left') : '';
      var opt = option(p.user, p.ship + ' (' + p.user + ')' + left);
      opt.disabled = full; pilotSel.appendChild(opt);
    });
    crewWrap.appendChild(field('Your role', roleSel, uid + 'r'));
    crewWrap.appendChild(field('Join this pilot', pilotSel, uid + 'p'));

    fields.appendChild(pilotWrap); fields.appendChild(crewWrap);
    form.appendChild(fields);

    function sync() {
      var pilot = typeSel.value === 'pilot';
      pilotWrap.hidden = !pilot; crewWrap.hidden = pilot;
      shipTxtWrap.hidden = shipSel.value !== '';
    }
    typeSel.addEventListener('change', sync);
    shipSel.addEventListener('change', sync);

    // Fill in what they chose before
    if (mine) {
      typeSel.value = mine.type;
      if (mine.type === 'pilot') {
        var known = hangar.some(function (s) { return s.ship === mine.ship; });
        shipSel.value = known ? mine.ship : '';
        if (!known) shipTxt.value = mine.ship;
        seats.value = mine.seats || '';
      } else {
        roleSel.value = mine.role; pilotSel.value = mine.pilot || '';
      }
    }
    sync();

    var actions = el('div', 'actions');
    var go = el('button', 'btn solid', mine ? 'UPDATE' : 'JOIN'); go.type = 'submit';
    actions.appendChild(go);
    if (mine) {
      var leave = el('button', 'btn', 'LEAVE OP'); leave.type = 'button';
      leave.addEventListener('click', function () {
        leave.disabled = true;
        service('/api/ops/leave', { id: o.id }).then(function (res) {
          leave.disabled = false;
          if (!res.ok) { say(res.error || 'Could not leave that op.'); return; }
          replaceOp(res.op); render(); say('You left ' + o.name + '.');
        }).catch(function () { leave.disabled = false; offline(); });
      });
      actions.appendChild(leave);
    }
    form.appendChild(actions);

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var body = { id: o.id, type: typeSel.value };
      if (body.type === 'pilot') {
        body.ship = (shipSel.value || shipTxt.value).trim();
        body.seats = Number(seats.value) || 0;
        if (!body.ship) { say('Choose or type the ship you are flying.'); return; }
      } else { body.role = roleSel.value; body.pilot = pilotSel.value; }
      go.disabled = true;
      service('/api/ops/join', body).then(function (res) {
        go.disabled = false;
        if (!res.ok) { say(res.error || 'Could not join that op.'); if (/seats|pilot/i.test(res.error || '')) refresh(); return; }
        replaceOp(res.op); render();
        say((body.type === 'pilot' ? 'You are flying ' + body.ship + ' on ' + o.name + '.'
          : 'You joined ' + o.name + ' as ' + body.role + (body.pilot ? ' with ' + body.pilot + '.' : ', not placed yet.')) + notifyNote(res.notify));
      }).catch(function () { go.disabled = false; offline(); });
    });
    d.appendChild(form);
    return d;
  }

  // ---------- one op ----------
  function opCard(o, past) {
    var mine = null;
    o.people.forEach(function (p) { if (same(p.user, me)) mine = p; });
    var isHost = same(o.host, me) || canManage;
    var card = el('article', 'op' + (past ? ' past' : ''));
    var head = el('div', 'ophead');
    head.appendChild(el('h3', '', o.name));
    head.appendChild(el('span', 'tag', o.division.toUpperCase()));
    card.appendChild(head);
    var meta = [fmtWhen(o.when)];
    if (o.staging) meta.push('Staging: ' + o.staging);
    meta.push('Host: ' + o.host);
    card.appendChild(el('p', 'opmeta', meta.join('  |  ')));
    if (o.notes) card.appendChild(el('p', 'opnotes', o.notes));
    var pilots = o.people.filter(function (p) { return p.type === 'pilot'; }).length;
    card.appendChild(el('p', 'opcount', pilots + ' pilots, ' + (o.people.length - pilots) + ' crew'));
    if (mine) {
      card.appendChild(el('p', 'mine', mine.type === 'pilot'
        ? 'You are flying: ' + mine.ship
        : 'You are crew: ' + mine.role + (mine.pilot ? ' with ' + mine.pilot : ' (not placed yet)')));
    }
    card.appendChild(roster(o, isHost && !past));
    if (!past) card.appendChild(joinForm(o, mine));
    if (isHost) {
      var del = el('button', 'btn small', 'END OP'); del.type = 'button';
      del.addEventListener('click', function () {
        if (!confirm('End "' + o.name + '"? This posts the roster overview to Discord and removes the op for everyone.')) return;
        service('/api/ops/delete', { id: o.id }).then(function (res) {
          if (!res.ok) { say(res.error || 'Could not end that op.'); return; }
          ops = ops.filter(function (x) { return x.id !== o.id; }); render(); say('Ended ' + o.name + '.' + notifyNote(res.notify));
        }).catch(offline);
      });
      var a = el('div', 'actions'); a.appendChild(del); card.appendChild(a);
    }
    return card;
  }

  function render() {
    var now = Date.now(), up = $('#upcoming'), pa = $('#past');
    up.innerHTML = ''; pa.innerHTML = '';
    var upcoming = ops.filter(function (o) { return o.when + OVER_MS >= now; });
    var past = ops.filter(function (o) { return o.when + OVER_MS < now; }).reverse();
    upcoming.forEach(function (o) { up.appendChild(opCard(o, false)); });
    past.forEach(function (o) { pa.appendChild(opCard(o, true)); });
    $('#pastSection').hidden = !past.length;
    $('#empty').textContent = upcoming.length ? '' : 'No upcoming ops. Create one above.';
  }

  // ---------- create ----------
  function localInput(ms) {
    var d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
  }
  $('#opWhen').value = localInput(Math.ceil((Date.now() + 3600000) / 900000) * 900000);

  $('#createForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var when = new Date($('#opWhen').value).getTime();
    if (!isFinite(when)) { say('Pick a start date and time.'); return; }
    var btn = $('#createForm button[type=submit]'); btn.disabled = true;
    service('/api/ops', {
      name: $('#opName').value.trim(), division: $('#opDivision').value, when: when,
      staging: $('#opStaging').value.trim(), notes: $('#opNotes').value.trim()
    }).then(function (res) {
      btn.disabled = false;
      if (!res.ok) { say(res.error || 'Could not create that op.'); return; }
      replaceOp(res.op); render();
      $('#opName').value = ''; $('#opStaging').value = ''; $('#opNotes').value = '';
      $('#createPanel').open = false;
      say('Created ' + res.op.name + '. Sign up below as a pilot or crew.' + notifyNote(res.notify));
    }).catch(function () { btn.disabled = false; offline(); });
  });
  $('#refreshBtn').addEventListener('click', refresh);

  function start(u) {
    me = u;
    if (started) return;
    started = true;
    refresh(); loadHangar();
  }
  window.addEventListener('vanguard-auth', function (e) { start(e.detail.username); });
  if (window.vanguardUser) start(window.vanguardUser);
})();
