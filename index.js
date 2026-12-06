/**
 * Vanguard Interstellar account service (Cloudflare Worker).
 *
 * Accounts are created and signed in through your Discord bot. There are no passwords.
 *
 *   /register username:YourName   Creates your account (members only) and gives you a sign-in code.
 *   /login                        Gives you a new sign-in code.
 *
 * Commands only work inside your Discord server, so they prove the person is a member.
 * The website sends the code to /api/signin and receives a signed session token.
 *
 * Secrets (set with `wrangler secret put`): SIGNING_SECRET, and PAYOUT_WEBHOOK_URL (optional, for payout notices).
 * Admins: usernames listed in ADMIN_USERNAMES (wrangler.toml) are the only accounts that can use the Admin page.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0 or 1, so codes are easy to read
const CODE_TTL_SECONDS = 600;          // sign-in codes last 10 minutes
const SESSION_SECONDS = 30 * 86400;    // website sessions last 30 days
const NAME_RE = /^[A-Za-z0-9_-]{3,20}$/;

// ---------- helpers ----------
function hexToBytes(hex) {
  if (!/^([0-9a-fA-F]{2})+$/.test(hex || '')) throw new Error('bad hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function b64url(bytes) {
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlToBytes(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(s); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Discord signs every request. Anything unsigned or wrongly signed is rejected.
async function validSignature(publicKeyHex, signatureHex, message) {
  const attempts = [{ name: 'Ed25519' }, { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' }];
  for (const algo of attempts) {
    try {
      const key = await crypto.subtle.importKey('raw', hexToBytes(publicKeyHex), algo, false, ['verify']);
      return await crypto.subtle.verify(algo.name, key, hexToBytes(signatureHex), message);
    } catch (e) { /* try the next name */ }
  }
  return false;
}

function makeCode() {
  const chars = [];
  while (chars.length < 8) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    for (const b of bytes) if (b < 248 && chars.length < 8) chars.push(ALPHABET[b % ALPHABET.length]); // 248 = 31 * 8, no bias
  }
  return chars.slice(0, 4).join('') + '-' + chars.slice(4).join('');
}
const normalizeCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...extra } });
}
const corsHeaders = (env) => ({
  'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Vary': 'Origin'
});
// Only the person who ran the command can see this reply.
const secretReply = (content) => json({ type: 4, data: { content, flags: 64 } });

// ---------- session tokens (signed, not encrypted: they only hold the username) ----------
async function hmacKey(env) {
  if (!env.SIGNING_SECRET) throw new Error('SIGNING_SECRET is not set');
  return crypto.subtle.importKey('raw', enc.encode(env.SIGNING_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function signToken(env, payload) {
  const p = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(p));
  return p + '.' + b64url(new Uint8Array(sig));
}
async function verifyToken(env, token) {
  try {
    const [p, s] = String(token || '').split('.');
    if (!p || !s) return null;
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), b64urlToBytes(s), enc.encode(p));
    if (!ok) return null;
    const payload = JSON.parse(dec.decode(b64urlToBytes(p)));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (e) { return null; }
}
const bearer = (request) => (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');

// ---------- accounts ----------
const getAccount = (env, id) => env.CODES.get('acct:' + id, 'json');

async function issueCode(env, discordId) {
  const previous = await env.CODES.get('user:' + discordId); // a new code cancels the old one
  if (previous) await env.CODES.delete('code:' + previous);
  const code = makeCode(), norm = normalizeCode(code), ttl = { expirationTtl: CODE_TTL_SECONDS };
  await env.CODES.put('code:' + norm, JSON.stringify({ discordId }), ttl);
  await env.CODES.put('user:' + discordId, norm, ttl);
  return code;
}

// ---------- Discord slash commands ----------
async function handleInteraction(env, i) {
  if (i.type === 1) return json({ type: 1 }); // Discord's "ping" check

  if (i.type === 2 && i.data && (i.data.name === 'register' || i.data.name === 'login')) {
    if (!env.GUILD_ID || i.guild_id !== env.GUILD_ID) return secretReply('Please use this command inside the Vanguard Interstellar Discord server.');
    const member = i.member, user = member && member.user;
    if (!user) return secretReply('I could not read your account. Please try again.');
    if (env.REQUIRED_ROLE_ID && !(member.roles || []).includes(env.REQUIRED_ROLE_ID)) {
      return secretReply('You need the member role first. Ask an officer for it.');
    }
    const discordName = member.nick || user.global_name || user.username;
    const existing = await getAccount(env, user.id);

    if (i.data.name === 'register') {
      if (existing) return secretReply('You already have an account: **' + existing.username + '**. Use /login to get a sign-in code.');
      const opt = (i.data.options || []).find((o) => o.name === 'username');
      const wanted = String(opt && opt.value || '').trim();
      if (!NAME_RE.test(wanted)) return secretReply('Username must be 3 to 20 letters, numbers, underscores or hyphens.');
      const nameKey = 'name:' + wanted.toLowerCase();
      if (await env.CODES.get(nameKey)) return secretReply('That username is already taken. Pick another one.');
      const record = { username: wanted, discordName, created: Date.now() };
      await env.CODES.put('acct:' + user.id, JSON.stringify(record), { metadata: record });
      await env.CODES.put(nameKey, user.id);
      const code = await issueCode(env, user.id);
      return secretReply('Account **' + wanted + '** created!\nYour sign-in code is **' + code + '**\nEnter it on the website under ACCOUNT. It works once and expires in 10 minutes. Do not share it.');
    }

    // /login
    if (!existing) return secretReply('You do not have an account yet. Use **/register username:YourName** first.');
    const code = await issueCode(env, user.id);
    return secretReply('Your sign-in code is **' + code + '**\nEnter it on the website under ACCOUNT. It works once and expires in 10 minutes. Do not share it.');
  }
  return secretReply('Unknown command.');
}

// ---------- website endpoints ----------
async function handleSignin(env, request) {
  const cors = corsHeaders(env);
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400, cors); }
  const code = normalizeCode(body.code);
  if (code.length !== 8) return json({ ok: false, error: 'Enter the 8-character code from Discord.' }, 400, cors);
  const rec = await env.CODES.get('code:' + code, 'json');
  const bad = () => json({ ok: false, error: 'That code is not valid or has expired. Run /login in Discord for a new one.' }, 404, cors);
  if (!rec) return bad();
  const account = await getAccount(env, rec.discordId);
  if (!account) return bad();

  await env.CODES.delete('code:' + code); // one use only
  await env.CODES.delete('user:' + rec.discordId);
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const token = await signToken(env, { sub: rec.discordId, name: account.username, exp });
  return json({ ok: true, username: account.username, discordName: account.discordName, token, expires: exp }, 200, cors);
}

async function handleMe(env, request) {
  const cors = corsHeaders(env);
  const payload = await verifyToken(env, bearer(request));
  if (!payload) return json({ ok: false, error: 'Session expired.' }, 401, cors);
  const account = await getAccount(env, payload.sub); // deleted accounts stop working
  if (!account || account.username !== payload.name) return json({ ok: false, error: 'Account not found.' }, 401, cors);
  return json({ ok: true, username: account.username }, 200, cors);
}

// Compare two secrets without leaking where they differ.
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const ax = new Uint8Array(x), ay = new Uint8Array(y); let d = 0;
  for (let i = 0; i < ax.length; i++) d |= ax[i] ^ ay[i];
  return d === 0;
}

// ---------- admin access: the ADMIN_KEY (if you set one) or accounts on the ADMIN_USERNAMES list ----------
async function requireAdmin(env, request) {
  const cors = corsHeaders(env);
  const supplied = bearer(request);
  if (env.ADMIN_KEY && supplied && await safeEqual(supplied, env.ADMIN_KEY)) return { account: { username: 'admin key' } };
  const payload = await verifyToken(env, bearer(request));
  const account = payload && await getAccount(env, payload.sub);
  if (!account || account.username !== payload.name) return { error: json({ ok: false, error: 'Please sign in.' }, 401, cors) };
  const allowed = String(env.ADMIN_USERNAMES || '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(account.username.toLowerCase())) return { error: json({ ok: false, error: 'This account does not have access.' }, 403, cors) };
  return { account };
}

async function handleAdminCheck(env, request) {
  const a = await requireAdmin(env, request);
  if (a.error) return a.error;
  return json({ ok: true, username: a.account.username }, 200, corsHeaders(env));
}

async function handleAdminList(env, request) {
  const a = await requireAdmin(env, request);
  if (a.error) return a.error;
  const list = await env.CODES.list({ prefix: 'acct:', limit: 1000 });
  const accounts = list.keys.map((k) => ({ discordId: k.name.slice(5), ...(k.metadata || {}) }))
    .sort((x, y) => String(x.username).localeCompare(String(y.username)));
  return json({ ok: true, accounts, truncated: !list.list_complete }, 200, corsHeaders(env));
}

async function handleAdminDelete(env, request) {
  const cors = corsHeaders(env);
  const a = await requireAdmin(env, request);
  if (a.error) return a.error;
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400, cors); }
  const nameKey = 'name:' + String(body.username || '').trim().toLowerCase();
  const id = await env.CODES.get(nameKey);
  if (!id) return json({ ok: false, error: 'No such account.' }, 404, cors);
  await env.CODES.delete('acct:' + id);
  await env.CODES.delete(nameKey);
  await env.CODES.delete('user:' + id);
  await env.CODES.delete('hangar:' + id);
  return json({ ok: true }, 200, cors);
}


// ---------- hangars: ships saved to an account, shown publicly on the division pages ----------
const DIVISIONS = ['Navy', 'Logistics'];
const MAX_SHIPS = 100;
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function cleanShips(input) {
  if (!Array.isArray(input) || input.length > MAX_SHIPS) return null;
  const out = [];
  for (const s of input) {
    if (!s || typeof s !== 'object') return null;
    const ship = clean(s.ship, 60);
    if (!ship) continue;
    out.push({
      id: String(s.id || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 24) || makeCode().replace('-', '').toLowerCase(),
      ship,
      nick: clean(s.nick, 40),
      division: DIVISIONS.includes(s.division) ? s.division : '',
      notes: clean(s.notes, 200),
      source: s.source === 'fleetyards' ? 'fleetyards' : '',
      added: Number.isFinite(Number(s.added)) ? Number(s.added) : Date.now()
    });
  }
  return out;
}

async function requireUser(env, request) {
  const payload = await verifyToken(env, bearer(request));
  const account = payload && await getAccount(env, payload.sub);
  if (!account || account.username !== payload.name) return { error: json({ ok: false, error: 'Please sign in.' }, 401, corsHeaders(env)) };
  return { id: payload.sub, account };
}

// The signed-in member's own list
async function handleHangarGet(env, request) {
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const rec = await env.CODES.get('hangar:' + u.id, 'json');
  return json({ ok: true, ships: rec && Array.isArray(rec.ships) ? rec.ships : [], fleetyards: rec && rec.fleetyards || '' }, 200, corsHeaders(env));
}

async function handleHangarSave(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const text = await request.text();
  if (text.length > 60000) return json({ ok: false, error: 'That is too much data.' }, 413, cors);
  let body; try { body = JSON.parse(text); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400, cors); }
  const ships = cleanShips(body && body.ships);
  if (!ships) return json({ ok: false, error: 'Your hangar can hold up to ' + MAX_SHIPS + ' ships.' }, 400, cors);
  const prev = await env.CODES.get('hangar:' + u.id, 'json');
  if (ships.length) await env.CODES.put('hangar:' + u.id, JSON.stringify({ username: u.account.username, ships, updated: Date.now(), fleetyards: prev && prev.fleetyards || '' }));
  else await env.CODES.delete('hangar:' + u.id);
  return json({ ok: true, ships }, 200, cors);
}

// ---------- import a hangar from FleetYards ----------
// RSI keeps hangars private and has no way to read them, and we never ask for an RSI password. Members import their
// RSI hangar into a FleetYards account (FleetYards provides a browser extension for that), make it public, and this
// reads that public hangar.
const FY_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SYNCS_PER_MINUTE = 3;

async function fetchFleetyardsHangar(name) {
  const ships = [], seen = new Set();
  const base = 'https://api.fleetyards.net/v1/public/hangars/' + encodeURIComponent(name);
  let sawItems = 0, sample = '';

  // One request to FleetYards. Returns { r } or { error, status }.
  async function call(url) {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      return { r: await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'VanguardInterstellar/1.0' }, signal: ctrl.signal }) };
    } catch (e) { return { error: 'FleetYards did not answer. Try again in a moment.', status: 502 }; }
    finally { clearTimeout(timer); }
  }

  for (let page = 1; page <= 10; page++) {
    let got = await call(base + '?perPage=100&page=' + page);
    if (got.r && (got.r.status === 400 || got.r.status === 422)) got = await call(base + '?page=' + page); // some servers dislike perPage
    if (got.error) return got;
    const r = got.r;
    if (r.status === 404) return { error: 'No public hangar was found for that FleetYards username. Check the spelling and make sure your hangar is set to public.', status: 404 };
    const type = String(r.headers.get('content-type') || '');
    if (r.status === 401 || r.status === 403) {
      return type.includes('html')
        ? { error: 'FleetYards blocked this request (status ' + r.status + '). This is on their side. Try again later, or tell the site owner.', status: 502 }
        : { error: 'FleetYards says that hangar is not public. In FleetYards, open your settings and make your hangar public, then try again.', status: 403 };
    }
    if (!r.ok) {
      let snip = ''; try { snip = (await r.text()).replace(/\s+/g, ' ').slice(0, 120); } catch (e) {}
      return { error: 'FleetYards returned an error (status ' + r.status + ')' + (snip ? ': ' + snip : '') + '. Try again later.', status: 502 };
    }
    let data; try { data = await r.json(); } catch (e) { return { error: 'FleetYards sent a reply this site could not read (not JSON).', status: 502 }; }
    const items = Array.isArray(data) ? data
      : data && Array.isArray(data.items) ? data.items
      : data && Array.isArray(data.vehicles) ? data.vehicles
      : data && data.data && Array.isArray(data.data.items) ? data.data.items : null;
    if (!items) return { error: 'FleetYards sent a reply in a format this site does not know. It contained: ' + Object.keys(data || {}).slice(0, 12).join(', ') + '.', status: 502 };
    let fresh = 0;
    for (const v of items) {
      if (!v || typeof v !== 'object') continue;
      const key = String(v.id || '') || (page + ':' + sawItems + ':' + fresh);
      if (seen.has(key)) continue;
      seen.add(key); fresh++; sawItems++;
      if (!sample) sample = Object.keys(v).slice(0, 14).join(', ');
      if (v.purchased === false) continue; // wish-list entries are not owned ships
      const model = clean((v.model && v.model.name) || v.modelName || v.model_name || v.modelSlug, 60);
      if (!model) continue;
      ships.push({ ship: model, nick: clean(v.name, 40) });
    }
    if (!fresh) break; // no new ships: that was the last page (or the service ignores paging)
  }
  if (!ships.length) {
    return sawItems
      ? { error: 'FleetYards listed ' + sawItems + ' items but no ship names could be read from them. Each item contained: ' + sample + '.', status: 502 }
      : { error: 'That FleetYards hangar has no ships in it yet. Import your RSI hangar into FleetYards first, then sync again.', status: 404 };
  }
  return { ships };
}

async function handleHangarSync(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400, cors); }
  const fy = String(body && body.fleetyards || '').trim();
  if (!FY_NAME_RE.test(fy)) return json({ ok: false, error: 'Enter your FleetYards username (letters, numbers, - and _).' }, 400, cors);
  const rlKey = 'rls:' + u.id;
  const used = Number(await env.CODES.get(rlKey)) || 0;
  if (used >= SYNCS_PER_MINUTE) return json({ ok: false, error: 'Slow down. Try again in a minute.' }, 429, cors);
  await env.CODES.put(rlKey, String(used + 1), { expirationTtl: 60 });

  const got = await fetchFleetyardsHangar(fy);
  if (got.error) return json({ ok: false, error: got.error }, got.status, cors);

  const rec = await env.CODES.get('hangar:' + u.id, 'json');
  const existing = rec && Array.isArray(rec.ships) ? rec.ships : [];
  const kept = existing.filter((s) => s.source !== 'fleetyards');           // ships added by hand stay
  const oldDivision = new Map();                                            // keep a division you already chose for an imported ship
  for (const s of existing) if (s.source === 'fleetyards' && s.division) oldDivision.set(String(s.ship).toLowerCase(), s.division);
  const fallback = DIVISIONS.includes(body.division) ? body.division : '';
  const now = Date.now();
  let imported = got.ships.map((v) => ({
    id: newId(), ship: v.ship, nick: v.nick, division: oldDivision.get(v.ship.toLowerCase()) || fallback,
    notes: '', source: 'fleetyards', added: now
  }));
  let truncated = false;
  if (kept.length + imported.length > MAX_SHIPS) { imported = imported.slice(0, Math.max(0, MAX_SHIPS - kept.length)); truncated = true; }
  const ships = kept.concat(imported);
  if (ships.length) await env.CODES.put('hangar:' + u.id, JSON.stringify({ username: u.account.username, ships, updated: now, fleetyards: fy }));
  return json({ ok: true, imported: imported.length, ships, truncated, fleetyards: fy }, 200, cors);
}

// Public: every ship in every hangar, grouped by division. One row per ship, with all the owners' names.
async function handleHangarsPublic(env) {
  const list = await env.CODES.list({ prefix: 'hangar:', limit: 1000 });
  const records = await Promise.all(list.keys.map((k) => env.CODES.get(k.name, 'json')));
  const groups = {};
  for (const rec of records) {
    if (!rec || !Array.isArray(rec.ships) || !rec.username) continue;
    for (const s of rec.ships) {
      const div = DIVISIONS.includes(s.division) ? s.division : 'Unassigned';
      const key = String(s.ship).toLowerCase().replace(/\s+/g, ' ');
      const g = (groups[div] = groups[div] || {});
      const row = (g[key] = g[key] || { ship: s.ship, players: new Set() });
      row.players.add(rec.username);
    }
  }
  const divisions = {};
  for (const div of [...DIVISIONS, 'Unassigned']) {
    divisions[div] = Object.values(groups[div] || {})
      .map((r) => ({ ship: r.ship, players: [...r.players].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())) }))
      .sort((a, b) => a.ship.toLowerCase().localeCompare(b.ship.toLowerCase()));
  }
  return json({ ok: true, divisions, updated: Date.now() }, 200, { ...corsHeaders(env), 'Cache-Control': 'no-cache' });
}

// ---------- Discord payout notices: "@payer owes @player X aUEC for "op"" in your payout channel ----------
// Uses a Discord channel webhook (secret PAYOUT_WEBHOOK_URL), so no bot token is stored here.
const WEBHOOK_RE = /^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/;
const MAX_PAYOUTS_PER_NOTICE = 25;
const NOTICES_PER_MINUTE = 10;
const fmtAmount = (n) => Math.round(n).toLocaleString('en-US');

// Builds the "PAYOUT ORDER" card and posts it to your payout channel.
// The card is a Discord "container" message, because mentions inside a classic embed never notify anyone,
// while mentions inside a container do. If Discord refuses that format, a classic embed is posted instead.
// Returns 'ok', 'not-configured', 'nothing', 'rate' or 'discord-error'. Never throws.
const CARD_COLOR = 0xD1202F;
const IS_COMPONENTS_V2 = 1 << 15;

async function announce(env, u, op, people, meta = {}) {
  try {
    if (!WEBHOOK_RE.test(String(env.PAYOUT_WEBHOOK_URL || ''))) return 'not-configured';
    // Stop anyone from flooding the channel.
    const rlKey = 'rl:' + u.id;
    const used = Number(await env.CODES.get(rlKey)) || 0;
    if (used >= NOTICES_PER_MINUTE) return 'rate';
    await env.CODES.put(rlKey, String(used + 1), { expirationTtl: 60 });

    // No Discord formatting or pings can be smuggled in through the operation name.
    const cleanOp = clean(op, 80).replace(/[\\`*_~|<>@]/g, ' ').replace(/\s+/g, ' ').trim();
    const payer = u.account.username;
    const pingIds = new Set();          // people owed money: the only ones who get a real notification
    const groups = new Map();           // role -> lines
    let total = 0, count = 0;

    for (const item of people) {
      const name = String(item && item.player || '').trim();
      const amount = Math.round(Number(item && item.amount));
      if (!NAME_RE.test(name) || !(amount >= 1 && amount <= 1e9)) continue;
      if (name.toLowerCase() === payer.toLowerCase()) continue; // nobody owes themselves
      const id = await env.CODES.get('name:' + name.toLowerCase()); // mention them if they have an account
      if (id) pingIds.add(id);
      let role = clean(item.role, 40).replace(/[\\`*_~|<>@]/g, ' ').trim() || 'Payouts';
      if (!groups.has(role) && groups.size >= 8) role = 'More';
      if (!groups.has(role)) groups.set(role, []);
      groups.get(role).push('\u203A ' + (id ? '<@' + id + '>' : '**' + name + '**') + ' \u2014 **' + fmtAmount(amount) + ' aUEC**');
      total += amount; count++;
    }
    if (!count) return 'nothing';

    const when = /^\d{4}-\d{2}-\d{2}$/.test(String(meta.date || '')) ? Math.floor(Date.parse(meta.date + 'T12:00:00Z') / 1000) : Math.floor(Date.now() / 1000);
    const details = [];
    if (cleanOp) details.push('**Operation:** ' + cleanOp);
    details.push('**Date:** <t:' + when + ':D>');
    if (meta.division) details.push('**Division:** ' + meta.division);
    if (meta.vehicle) details.push('**Vehicle:** ' + meta.vehicle);
    details.push('**Paid by:** <@' + u.id + '>');
    details.push('**Total owed:** ' + fmtAmount(total) + ' aUEC');
    details.push('**Payouts:** ' + count);
    const title = 'PAYOUT ORDER | ' + (cleanOp || 'Payout');
    const goTo = '**Go to <@' + u.id + '> to get paid.**\nTrack what you are owed on the Payouts page of the website.';
    const mentions = { users: [...pingIds].slice(0, 100) };

    // ----- the card (container message): mentions in it notify the people owed -----
    const text = (content) => ({ type: 10, content: content.slice(0, 1500) });
    const divider = { type: 14, divider: true, spacing: 1 };
    const inner = [text('## ' + title.slice(0, 200)), divider, text(details.join('\n')), divider];
    for (const [role, lines] of groups) {
      let chunk = [], len = 0, part = 0;
      const flush = () => { if (chunk.length) { inner.push(text('**' + role.toUpperCase() + ' (' + lines.length + ')' + (part ? ' (cont.)' : '') + '**\n' + chunk.join('\n'))); chunk = []; len = 0; part++; } };
      for (const line of lines) { if (len + line.length + 1 > 1300) flush(); chunk.push(line); len += line.length + 1; }
      flush();
    }
    inner.push(divider, text(goTo), text('-# Vanguard Interstellar \u2022 Payouts \u2022 <t:' + Math.floor(Date.now() / 1000) + ':f>'));
    const card = { username: 'Vanguard Payouts', flags: IS_COMPONENTS_V2, components: [{ type: 17, accent_color: CARD_COLOR, components: inner.slice(0, 38) }], allowed_mentions: mentions };

    let r = await fetch(env.PAYOUT_WEBHOOK_URL + '?with_components=true', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(card) });
    if (r.ok) return 'ok';

    // ----- fallback: a classic embed (mentions in it show names but do not notify) -----
    const fields = [];
    for (const [role, lines] of groups) {
      let chunk = [], len = 0, part = 0;
      const flush = () => { if (chunk.length) { fields.push({ name: (role.toUpperCase() + ' (' + lines.length + ')' + (part ? ' (cont.)' : '')).slice(0, 256), value: chunk.join('\n'), inline: true }); chunk = []; len = 0; part++; } };
      for (const line of lines) { if (len + line.length + 1 > 1000) flush(); chunk.push(line); len += line.length + 1; }
      flush();
    }
    const embed = {
      title: title.slice(0, 256), description: (details.join('\n') + '\n\n' + goTo).slice(0, 4000), color: CARD_COLOR,
      fields: fields.slice(0, 25), footer: { text: 'Vanguard Interstellar \u2022 Payouts' }, timestamp: new Date().toISOString()
    };
    r = await fetch(env.PAYOUT_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Vanguard Payouts', embeds: [embed], allowed_mentions: mentions }) });
    return r.ok ? 'ok' : 'discord-error';
  } catch (e) {
    return 'discord-error';
  }
}

// Older website versions call this directly. Newer ones get the notice automatically when they save a payout.
async function handlePayoutNotify(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const text = await request.text();
  if (text.length > 20000) return json({ ok: false, error: 'That is too much data.' }, 413, cors);
  let body; try { body = JSON.parse(text); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400, cors); }
  if (!body || !Array.isArray(body.payouts) || body.payouts.length > MAX_PAYOUTS_PER_NOTICE) {
    return json({ ok: false, error: 'Send up to ' + MAX_PAYOUTS_PER_NOTICE + ' payouts at a time.' }, 400, cors);
  }
  const status = await announce(env, u, body.op, body.payouts);
  if (status === 'rate') return json({ ok: false, error: 'Slow down. Try again in a minute.' }, 429, cors);
  if (status === 'ok') return json({ ok: true, notified: true }, 200, cors);
  return json({ ok: true, notified: false, reason: status }, 200, cors);
}

// ---------- payouts: shared by everyone who is signed in ----------
// Anyone signed in can read the list and add payouts (the payer is always the signed-in account).
// Only the person paying, or an admin, can mark a payout paid. Paid payouts move to an archive after 24 hours.
const PAY_DIVISIONS = ['Logistics', 'Navy', 'Other'];
const PAY_VEHICLES = ['MOLE', 'Reclaimer', 'Other'];
const DAY_MS = 86400000;
const CREATES_PER_MINUTE = 20;

const newId = () => Date.now().toString(36) + Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
const publicPayout = (r) => { const { payerId, ...rest } = r; return rest; };
const adminNames = (env) => String(env.ADMIN_USERNAMES || '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean);
const isAdminName = (env, name) => adminNames(env).includes(String(name).toLowerCase());

// Each payout is its own KV entry. Its details are kept in the key's metadata, so one list call returns everything.
async function putPayout(env, prefix, rec) {
  const body = JSON.stringify(rec);
  await env.CODES.put(prefix + rec.id, body, { metadata: rec });
}
async function listAll(env, prefix, max = 5000) {
  const out = []; let cursor;
  while (out.length < max) {
    const res = await env.CODES.list({ prefix, limit: 1000, cursor });
    for (const k of res.keys) if (k.metadata) out.push(k.metadata);
    if (res.list_complete || !res.cursor) break;
    cursor = res.cursor;
  }
  return out;
}
async function archivePayout(env, rec) {
  await putPayout(env, 'archive:', { ...rec, archivedAt: Date.now() });
  await env.CODES.delete('payout:' + rec.id);
}
// Paid more than 24 hours ago: move to the archive.
async function sweepPayouts(env, records) {
  const now = Date.now(), keep = []; let moved = 0;
  for (const r of records) {
    if (r.paid && r.paidAt && now - r.paidAt >= DAY_MS && moved < 50) { await archivePayout(env, r); moved++; }
    else keep.push(r);
  }
  return keep;
}
const newestFirst = (a, b) => (b.created || 0) - (a.created || 0);

async function handlePayoutsList(env, request) {
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const recs = (await sweepPayouts(env, await listAll(env, 'payout:'))).sort(newestFirst);
  return json({ ok: true, me: u.account.username, canManage: isAdminName(env, u.account.username), payouts: recs.map(publicPayout) }, 200, { ...corsHeaders(env), 'Cache-Control': 'no-cache' });
}

async function handlePayoutsCreate(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const text = await request.text();
  if (text.length > 30000) return json({ ok: false, error: 'That is too much data.' }, 413, cors);
  let body; try { body = JSON.parse(text); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400, cors); }
  if (!body || !Array.isArray(body.items) || !body.items.length || body.items.length > MAX_PAYOUTS_PER_NOTICE) {
    return json({ ok: false, error: 'Send between 1 and ' + MAX_PAYOUTS_PER_NOTICE + ' payouts at a time.' }, 400, cors);
  }
  const rlKey = 'rlc:' + u.id;
  const used = Number(await env.CODES.get(rlKey)) || 0;
  if (used >= CREATES_PER_MINUTE) return json({ ok: false, error: 'Slow down. Try again in a minute.' }, 429, cors);
  await env.CODES.put(rlKey, String(used + 1), { expirationTtl: 60 });

  const op = clean(body.op, 80);
  const division = PAY_DIVISIONS.includes(body.division) ? body.division : 'Other';
  const vehicle = PAY_VEHICLES.includes(body.vehicle) ? body.vehicle : '';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : new Date().toISOString().slice(0, 10);
  const now = Date.now(), created = [];
  for (const it of body.items) {
    const player = String(it && it.player || '').trim();
    const amount = Math.round(Number(it && it.amount));
    if (!NAME_RE.test(player) || !(amount >= 1 && amount <= 1e9)) {
      return json({ ok: false, error: 'Check each username (letters, numbers, - and _) and amount (1 or more).' }, 400, cors);
    }
    const paid = !!(it && it.paid);
    created.push({
      id: newId(), date, player, payer: u.account.username, payerId: u.id, op, division,
      vehicle: PAY_VEHICLES.includes(it.vehicle) ? it.vehicle : vehicle, role: clean(it.role, 40),
      amount, paid, paidAt: paid ? now : null, created: now
    });
  }
  for (const rec of created) await putPayout(env, 'payout:', rec);

  const owed = created.filter((r) => !r.paid).map((r) => ({ player: r.player, amount: r.amount, role: r.role }));
  const status = owed.length ? await announce(env, u, op, owed, { division, vehicle, date }) : 'nothing';
  return json({ ok: true, created: created.map(publicPayout), notified: status === 'ok', notifyReason: status === 'ok' ? '' : status }, 200, cors);
}

async function handlePayoutsStatus(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400, cors); }
  const id = String(body && body.id || '');
  if (!/^[a-z0-9]{6,30}$/.test(id)) return json({ ok: false, error: 'Bad request.' }, 400, cors);
  const rec = await env.CODES.get('payout:' + id, 'json');
  if (!rec) return json({ ok: false, error: 'That payout was not found. It may have been archived.' }, 404, cors);
  if (rec.payerId !== u.id && !isAdminName(env, u.account.username)) {
    return json({ ok: false, error: 'Only the person paying this out can mark it paid.' }, 403, cors);
  }
  rec.paid = !!body.paid; rec.paidAt = rec.paid ? Date.now() : null;
  await putPayout(env, 'payout:', rec);
  return json({ ok: true, payout: publicPayout(rec) }, 200, cors);
}

// ----- admin side (admin key or admin username) -----
async function handleAdminPayouts(env, request) {
  const a = await requireAdmin(env, request);
  if (a.error) return a.error;
  const recs = (await sweepPayouts(env, await listAll(env, 'payout:'))).sort(newestFirst);
  const archived = (await listAll(env, 'archive:')).length;
  return json({ ok: true, payouts: recs.map(publicPayout), archived }, 200, { ...corsHeaders(env), 'Cache-Control': 'no-cache' });
}
async function handleAdminArchive(env, request) {
  const a = await requireAdmin(env, request);
  if (a.error) return a.error;
  const recs = (await listAll(env, 'archive:')).sort((x, y) => (y.archivedAt || 0) - (x.archivedAt || 0));
  return json({ ok: true, archive: recs.map(publicPayout) }, 200, { ...corsHeaders(env), 'Cache-Control': 'no-cache' });
}
async function handleAdminPayoutsMark(env, request) {
  const cors = corsHeaders(env);
  const a = await requireAdmin(env, request);
  if (a.error) return a.error;
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400, cors); }
  const player = String(body && body.player || '').trim().toLowerCase();
  if (!player) return json({ ok: false, error: 'Bad request.' }, 400, cors);
  let n = 0;
  for (const rec of await listAll(env, 'payout:')) {
    if (rec.player.toLowerCase() === player && !rec.paid) { rec.paid = true; rec.paidAt = Date.now(); await putPayout(env, 'payout:', rec); n++; }
  }
  return json({ ok: true, marked: n }, 200, cors);
}
async function handleAdminPayoutsDelete(env, request) {
  const cors = corsHeaders(env);
  const a = await requireAdmin(env, request);
  if (a.error) return a.error;
  let body; try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'Bad request.' }, 400, cors); }
  const scope = body && body.scope;
  if (scope !== 'paid' && scope !== 'all') return json({ ok: false, error: 'Bad request.' }, 400, cors);
  let n = 0;
  for (const rec of await listAll(env, 'payout:')) {
    if (scope === 'paid') { if (rec.paid) { await archivePayout(env, rec); n++; } }
    else { await env.CODES.delete('payout:' + rec.id); n++; }
  }
  return json({ ok: true, removed: n }, 200, cors);
}

// ---------- operations: created on the website, joined as pilot or crew ----------
// One KV entry per op, with everyone who joined stored inside it. Each member has at most one spot per op.
// Pilots bring a ship (and optionally limit crew seats). Crew pick a role and, optionally, a pilot to ride with.
// Crew with no pilot are listed as "joined, not placed" so leadership can sort them out.
// Ops are removed automatically 3 days after they start.
const OP_DIVISIONS = ['Navy', 'Logistics', 'Joint'];
const CREW_ROLES = ['Gunner', 'Engineer', 'Turret', 'Laser', 'Salvage', 'Box jock', 'Medic', 'FPS', 'Other'];
const MAX_OPS = 40, MAX_OP_PEOPLE = 80, OP_OVER_MS = 6 * 3600000, OP_KEEP_MS = 3 * DAY_MS, OP_CREATES_PER_HOUR = 10;

const publicOp = (o) => ({
  id: o.id, name: o.name, division: o.division, when: o.when, staging: o.staging, notes: o.notes, host: o.host, created: o.created,
  people: o.people.map((p) => { const { uid, ...rest } = p; return rest; })
});

async function putOp(env, o) {
  const ttl = Math.max(60, Math.floor((o.when + OP_KEEP_MS - Date.now()) / 1000));
  await env.CODES.put('oprec:' + o.id, JSON.stringify(o), { expirationTtl: ttl });
}
async function getOp(env, id) {
  if (!/^[a-z0-9]{6,30}$/.test(id)) return null;
  return await env.CODES.get('oprec:' + id, 'json');
}
async function listOps(env) {
  const out = []; let cursor;
  while (out.length < MAX_OPS) {
    const res = await env.CODES.list({ prefix: 'oprec:', limit: MAX_OPS, cursor });
    for (const k of res.keys) {
      if (out.length >= MAX_OPS) break;
      const o = await env.CODES.get(k.name, 'json');
      if (o && Array.isArray(o.people)) out.push(o);
    }
    if (res.list_complete || !res.cursor) break;
    cursor = res.cursor;
  }
  return out;
}
// Take a member out of an op. If they were a pilot, their crew become unplaced (unless the pilot is just changing ship).
function dropUser(o, uid, keepCrew) {
  const mine = o.people.find((p) => p.uid === uid);
  o.people = o.people.filter((p) => p.uid !== uid);
  if (mine && mine.type === 'pilot' && !keepCrew) {
    o.people.forEach((p) => { if (p.type === 'crew' && p.pilot === mine.user) p.pilot = ''; });
  }
}
async function readOpBody(request, cors) {
  const text = await request.text();
  if (text.length > 8000) return { error: json({ ok: false, error: 'That is too much data.' }, 413, cors) };
  try { const body = JSON.parse(text); if (body && typeof body === 'object') return { body }; } catch (e) { /* fall through */ }
  return { error: json({ ok: false, error: 'Bad request.' }, 400, cors) };
}
const canManageOp = (env, u, o) => o.hostId === u.id || isAdminName(env, u.account.username);

async function handleOpsList(env, request) {
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const cutoff = Date.now() - OP_KEEP_MS;
  const ops = (await listOps(env)).filter((o) => o.when > cutoff).sort((a, b) => a.when - b.when);
  return json({ ok: true, me: u.account.username, canManage: isAdminName(env, u.account.username), ops: ops.map(publicOp) }, 200, { ...corsHeaders(env), 'Cache-Control': 'no-cache' });
}

async function handleOpsCreate(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const b = await readOpBody(request, cors);
  if (b.error) return b.error;
  const body = b.body, now = Date.now();
  const name = clean(body.name, 80);
  const when = Math.round(Number(body.when));
  if (name.length < 3) return json({ ok: false, error: 'Give the op a name (at least 3 characters).' }, 400, cors);
  if (!Number.isFinite(when) || when < now - OP_OVER_MS || when > now + 90 * DAY_MS) {
    return json({ ok: false, error: 'Pick a start time that is not in the past and is within the next 90 days.' }, 400, cors);
  }
  const rlKey = 'rlo:' + u.id;
  const used = Number(await env.CODES.get(rlKey)) || 0;
  if (used >= OP_CREATES_PER_HOUR) return json({ ok: false, error: 'Slow down. Try again later.' }, 429, cors);
  await env.CODES.put(rlKey, String(used + 1), { expirationTtl: 3600 });
  const existing = await env.CODES.list({ prefix: 'oprec:', limit: MAX_OPS });
  if (existing.keys.length >= MAX_OPS) return json({ ok: false, error: 'There are too many ops open. Delete an old one first.' }, 400, cors);

  const o = {
    id: newId(), name, division: OP_DIVISIONS.includes(body.division) ? body.division : 'Joint', when,
    staging: clean(body.staging, 80), notes: clean(body.notes, 300),
    host: u.account.username, hostId: u.id, created: now, people: []
  };
  await putOp(env, o);
  return json({ ok: true, op: publicOp(o) }, 200, cors);
}

async function handleOpsJoin(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const b = await readOpBody(request, cors);
  if (b.error) return b.error;
  const body = b.body;
  const o = await getOp(env, String(body.id || ''));
  if (!o) return json({ ok: false, error: 'That op was not found. It may have ended.' }, 404, cors);
  if (Date.now() > o.when + OP_OVER_MS) return json({ ok: false, error: 'That op is over.' }, 400, cors);
  const type = body.type === 'pilot' ? 'pilot' : body.type === 'crew' ? 'crew' : '';
  if (!type) return json({ ok: false, error: 'Choose pilot or crew.' }, 400, cors);
  if (!o.people.some((p) => p.uid === u.id) && o.people.length >= MAX_OP_PEOPLE) {
    return json({ ok: false, error: 'This op is full.' }, 400, cors);
  }

  let entry;
  if (type === 'pilot') {
    const ship = clean(body.ship, 60);
    if (!ship) return json({ ok: false, error: 'Choose or enter the ship you are flying.' }, 400, cors);
    const seats = Math.max(0, Math.min(20, Math.floor(Number(body.seats) || 0))); // 0 = no limit
    entry = { uid: u.id, user: u.account.username, type: 'pilot', ship, seats };
  } else {
    const role = CREW_ROLES.includes(body.role) ? body.role : '';
    if (!role) return json({ ok: false, error: 'Choose a role.' }, 400, cors);
    let pilot = '';
    const want = clean(body.pilot, 20).toLowerCase();
    if (want) {
      const p = o.people.find((x) => x.type === 'pilot' && x.uid !== u.id && x.user.toLowerCase() === want);
      if (!p) return json({ ok: false, error: 'That pilot is not in this op.' }, 400, cors);
      const taken = o.people.filter((x) => x.type === 'crew' && x.uid !== u.id && x.pilot === p.user).length;
      if (p.seats > 0 && taken >= p.seats) return json({ ok: false, error: 'That ship has no crew seats left.' }, 409, cors);
      pilot = p.user;
    }
    entry = { uid: u.id, user: u.account.username, type: 'crew', role, pilot };
  }
  dropUser(o, u.id, type === 'pilot');
  o.people.push(entry);
  await putOp(env, o);
  return json({ ok: true, op: publicOp(o) }, 200, cors);
}

async function handleOpsLeave(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const b = await readOpBody(request, cors);
  if (b.error) return b.error;
  const o = await getOp(env, String(b.body.id || ''));
  if (!o) return json({ ok: false, error: 'That op was not found. It may have ended.' }, 404, cors);
  dropUser(o, u.id, false);
  await putOp(env, o);
  return json({ ok: true, op: publicOp(o) }, 200, cors);
}

// The host (or an admin) can remove someone from the roster.
async function handleOpsRemove(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const b = await readOpBody(request, cors);
  if (b.error) return b.error;
  const o = await getOp(env, String(b.body.id || ''));
  if (!o) return json({ ok: false, error: 'That op was not found. It may have ended.' }, 404, cors);
  if (!canManageOp(env, u, o)) return json({ ok: false, error: 'Only the host or an admin can remove people.' }, 403, cors);
  const who = clean(b.body.user, 20).toLowerCase();
  const person = o.people.find((p) => p.user.toLowerCase() === who);
  if (!person) return json({ ok: false, error: 'That person is not in this op.' }, 404, cors);
  dropUser(o, person.uid, false);
  await putOp(env, o);
  return json({ ok: true, op: publicOp(o) }, 200, cors);
}

async function handleOpsDelete(env, request) {
  const cors = corsHeaders(env);
  const u = await requireUser(env, request);
  if (u.error) return u.error;
  const b = await readOpBody(request, cors);
  if (b.error) return b.error;
  const o = await getOp(env, String(b.body.id || ''));
  if (!o) return json({ ok: true }, 200, cors);
  if (!canManageOp(env, u, o)) return json({ ok: false, error: 'Only the host or an admin can delete this op.' }, 403, cors);
  await env.CODES.delete('oprec:' + o.id);
  return json({ ok: true }, 200, cors);
}

// ---------- router ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(env) });

    try {
      if (url.pathname === '/interactions' && request.method === 'POST') {
        const body = await request.text();
        const ok = await validSignature(
          env.DISCORD_PUBLIC_KEY,
          request.headers.get('X-Signature-Ed25519') || '',
          enc.encode((request.headers.get('X-Signature-Timestamp') || '') + body)
        );
        if (!ok) return new Response('Invalid request signature', { status: 401 });
        return await handleInteraction(env, JSON.parse(body));
      }
      if (url.pathname === '/api/signin' && request.method === 'POST') return await handleSignin(env, request);
      if (url.pathname === '/api/me' && request.method === 'GET') return await handleMe(env, request);
      if (url.pathname === '/api/payout-notify' && request.method === 'POST') return await handlePayoutNotify(env, request);
      if (url.pathname === '/api/payouts' && request.method === 'GET') return await handlePayoutsList(env, request);
      if (url.pathname === '/api/payouts' && request.method === 'POST') return await handlePayoutsCreate(env, request);
      if (url.pathname === '/api/payouts/status' && request.method === 'POST') return await handlePayoutsStatus(env, request);
      if (url.pathname === '/api/admin/payouts' && request.method === 'GET') return await handleAdminPayouts(env, request);
      if (url.pathname === '/api/admin/payouts/archive' && request.method === 'GET') return await handleAdminArchive(env, request);
      if (url.pathname === '/api/admin/payouts/mark' && request.method === 'POST') return await handleAdminPayoutsMark(env, request);
      if (url.pathname === '/api/admin/payouts/delete' && request.method === 'POST') return await handleAdminPayoutsDelete(env, request);
      if (url.pathname === '/api/hangar' && request.method === 'GET') return await handleHangarGet(env, request);
      if (url.pathname === '/api/hangar' && request.method === 'POST') return await handleHangarSave(env, request);
      if (url.pathname === '/api/hangar/sync' && request.method === 'POST') return await handleHangarSync(env, request);
      if (url.pathname === '/api/hangars' && request.method === 'GET') return await handleHangarsPublic(env);
      if (url.pathname === '/api/ops' && request.method === 'GET') return await handleOpsList(env, request);
      if (url.pathname === '/api/ops' && request.method === 'POST') return await handleOpsCreate(env, request);
      if (url.pathname === '/api/ops/join' && request.method === 'POST') return await handleOpsJoin(env, request);
      if (url.pathname === '/api/ops/leave' && request.method === 'POST') return await handleOpsLeave(env, request);
      if (url.pathname === '/api/ops/remove' && request.method === 'POST') return await handleOpsRemove(env, request);
      if (url.pathname === '/api/ops/delete' && request.method === 'POST') return await handleOpsDelete(env, request);
      if (url.pathname === '/api/admin/check' && request.method === 'GET') return await handleAdminCheck(env, request);
      if (url.pathname === '/api/admin/accounts' && request.method === 'GET') return await handleAdminList(env, request);
      if (url.pathname === '/api/admin/delete' && request.method === 'POST') return await handleAdminDelete(env, request);
    } catch (e) {
      return json({ ok: false, error: 'The service had a problem. Check that SIGNING_SECRET is set.' }, 500, corsHeaders(env));
    }
    return new Response('Vanguard Interstellar account service is running.', { status: 200 });
  }
};
