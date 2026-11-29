// Schach-Server
//  1) verbindet Freunde miteinander (Freundesliste, Einladungen, Züge, Chat) – über WebSocket
//  2) Konten mit Benutzername + Passwort: speichert Einstellungen, Profil, Playlists, Partien und
//     eigene Lieder in einem privaten GitHub-Projekt (Umgebungsvariablen GH_TOKEN und GH_REPO)
// Keine zusätzlichen Pakete nötig: läuft mit reinem Node.js (Version 18 oder neuer).
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 9100;
const MAX_MSG = 128 * 1024;          // größte erlaubte WebSocket-Nachricht (128 KB, reicht für Profilbilder)
const ID_RE = /^[A-Z0-9]{8}$/;        // Freundes-Codes: 8 Zeichen

// ---------- Speicher (GitHub) ----------
const GH_API = (process.env.GH_API || 'https://api.github.com').replace(/\/+$/, '');
const GH_TOKEN = (process.env.GH_TOKEN || '').trim();
const GH_REPO = (process.env.GH_REPO || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
const GH_BRANCH = (process.env.GH_BRANCH || '').trim();
const STORE_OK = !!(GH_TOKEN && /^[\w.-]+\/[\w.-]+$/.test(GH_REPO));
const SECRET = process.env.SECRET || crypto.createHash('sha256').update('schach-konto:' + GH_TOKEN).digest('hex');

const USER_RE = /^[a-z0-9_.-]{3,20}$/;
const SONG_RE = /^[a-z0-9]{4,24}$/;
const MAX_DATA = 4 * 1024 * 1024;      // Einstellungen, Partien, Playlists usw.: höchstens 4 MB pro Konto
const MAX_SONG = 25 * 1024 * 1024;     // ein Lied: höchstens 25 MB
const MAX_SONGS_TOTAL = 400 * 1024 * 1024; // alle Lieder eines Kontos: höchstens 400 MB
const MAX_SONGS_N = 300;

function ghFetch(method, path, body, accept) {
  const q = method === 'GET' && GH_BRANCH ? '?ref=' + encodeURIComponent(GH_BRANCH) : '';
  return fetch(GH_API + '/repos/' + GH_REPO + '/contents/' + path + q, {
    method,
    headers: Object.assign({
      Authorization: 'Bearer ' + GH_TOKEN,
      Accept: accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'schach-server'
    }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
}
function ghErr(r, what) { const e = new Error(what + ': GitHub antwortet ' + r.status); e.status = r.status; return e; }
async function ghGet(path) {
  const r = await ghFetch('GET', path);
  if (r.status === 404) return null;
  if (!r.ok) throw ghErr(r, 'Lesen');
  const j = await r.json();
  if (Array.isArray(j)) return null;
  let buf;
  if (j.encoding === 'base64' && j.content) buf = Buffer.from(j.content, 'base64');
  else {
    const r2 = await ghFetch('GET', path, null, 'application/vnd.github.raw+json');
    if (!r2.ok) throw ghErr(r2, 'Lesen');
    buf = Buffer.from(await r2.arrayBuffer());
  }
  return { sha: j.sha, buf };
}
async function ghRaw(path) {
  const r = await ghFetch('GET', path, null, 'application/vnd.github.raw+json');
  if (r.status === 404) return null;
  if (!r.ok) throw ghErr(r, 'Lesen');
  return Buffer.from(await r.arrayBuffer());
}
async function ghPut(path, buf, sha, msg) {
  const body = { message: msg, content: buf.toString('base64') };
  if (sha) body.sha = sha;
  if (GH_BRANCH) body.branch = GH_BRANCH;
  const r = await ghFetch('PUT', path, body);
  if (!r.ok) throw ghErr(r, 'Speichern');
  const j = await r.json();
  return j.content && j.content.sha;
}
async function ghDel(path, sha, msg) {
  const body = { message: msg, sha };
  if (GH_BRANCH) body.branch = GH_BRANCH;
  const r = await ghFetch('DELETE', path, body);
  if (!r.ok && r.status !== 404) throw ghErr(r, 'Löschen');
}

// Konten im Speicher zwischenspeichern; Schreiben pro Konto nacheinander, damit nichts verloren geht
const users = new Map();   // name -> { rec, sha, dirty, timer, chain }
const userPath = n => 'users/' + n + '.json';
const songPath = (n, id) => 'songs/' + n + '/' + id + '.bin';
function lock(n, fn) {
  let u = users.get(n);
  if (!u) { u = { rec: null, sha: null, loaded: false, chain: Promise.resolve() }; users.set(n, u); }
  const p = u.chain.then(() => fn(u));
  u.chain = p.catch(() => {});
  return p;
}
async function load(u, n) {
  if (u.loaded) return u.rec;
  const f = await ghGet(userPath(n));
  if (f) { u.rec = JSON.parse(f.buf.toString('utf8')); u.sha = f.sha; } else { u.rec = null; u.sha = null; }
  u.loaded = true;
  return u.rec;
}
async function writeNow(u, n) {
  clearTimeout(u.timer); u.timer = null;
  if (!u.dirty) return;
  u.dirty = false;
  const buf = Buffer.from(JSON.stringify(u.rec));
  try { u.sha = await ghPut(userPath(n), buf, u.sha, 'Konto ' + n); }
  catch (e) {
    if (e.status === 409 || e.status === 422) {           // jemand anders hat geschrieben -> neu holen und nochmal
      const f = await ghGet(userPath(n)); u.sha = f ? f.sha : null;
      u.sha = await ghPut(userPath(n), buf, u.sha, 'Konto ' + n);
    } else { u.dirty = true; throw e; }
  }
}
function saveSoon(u, n) {
  u.dirty = true;
  if (!u.timer) u.timer = setTimeout(() => lock(n, uu => writeNow(uu, n)).catch(e => console.log('Speichern fehlgeschlagen:', e.message)), 1500);
}
async function flushAll() {
  await Promise.all([...users.entries()].filter(([, u]) => u.dirty).map(([n]) => lock(n, u => writeNow(u, n)).catch(() => {})));
}

// ---------- Passwörter & Anmelde-Schlüssel ----------
function hashPw(pw, salt) {
  return new Promise((res, rej) => crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => e ? rej(e) : res(k.toString('hex'))));
}
const b64u = s => Buffer.from(s).toString('base64url');
function makeTok(n, pv) {
  const body = b64u(JSON.stringify({ u: n, pv: pv || 0, exp: Date.now() + 365 * 864e5 }));
  return body + '.' + crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
}
function readTok(t) {
  if (typeof t !== 'string') return null;
  const [body, sig] = t.split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try { const o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); if (!o.u || o.exp < Date.now()) return null; return o; } catch (e) { return null; }
}

// einfacher Schutz gegen Passwort-Raten
const tries = new Map();
function tooMany(key) {
  const now = Date.now(); let t = tries.get(key);
  if (!t || now - t.t0 > 10 * 60000) { t = { t0: now, n: 0 }; tries.set(key, t); }
  return ++t.n > 12;
}
setInterval(() => { const now = Date.now(); for (const [k, t] of tries) if (now - t.t0 > 10 * 60000) tries.delete(k); }, 60000);

// ---------- HTTP ----------
function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(obj));
}
function readBody(req, max) {
  return new Promise((res, rej) => {
    const parts = []; let n = 0, done = false;
    req.on('data', d => { if (done) return; n += d.length; if (n > max) { done = true; const e = new Error('zu groß'); e.code = 413; rej(e); req.resume(); return; } parts.push(d); });
    req.on('end', () => { if (!done) { done = true; res(Buffer.concat(parts)); } });
    req.on('error', e => { if (!done) { done = true; rej(e); } });
  });
}
async function readJSON(req, max) { const b = await readBody(req, max); try { return JSON.parse(b.toString('utf8') || '{}'); } catch (e) { const er = new Error('kaputtes JSON'); er.code = 400; throw er; } }
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const publicSongs = rec => rec.songs || {};

async function api(req, res, url) {
  const p = url.pathname.replace(/\/+$/, '');
  if (!STORE_OK) return send(res, 503, { err: 'nostore', msg: 'Auf dem Server ist noch kein Speicher eingerichtet (GH_TOKEN und GH_REPO fehlen).' });

  if (req.method === 'POST' && (p === '/api/register' || p === '/api/login')) {
    const b = await readJSON(req, 4096);
    const n = String(b.u || '').trim().toLowerCase(), pw = String(b.p || '');
    if (!USER_RE.test(n)) return send(res, 400, { err: 'user', msg: 'Der Benutzername braucht 3–20 Zeichen: Buchstaben, Zahlen, Punkt, Strich oder Unterstrich.' });
    if (pw.length < 6 || pw.length > 200) return send(res, 400, { err: 'pass', msg: 'Das Passwort braucht mindestens 6 Zeichen.' });
    if (tooMany(ipOf(req)) || tooMany('u:' + n)) return send(res, 429, { err: 'slow', msg: 'Zu viele Versuche. Warte ein paar Minuten.' });
    if (p === '/api/register') {
      return lock(n, async u => {
        if (await load(u, n)) return send(res, 409, { err: 'taken', msg: 'Diesen Benutzernamen gibt es schon. Nimm einen anderen oder melde dich an.' });
        const salt = crypto.randomBytes(16).toString('hex');
        u.rec = { v: 1, u: n, shown: String(b.u).trim().slice(0, 20), salt, hash: await hashPw(pw, salt), pv: 1, created: Date.now(), keys: {}, songs: {}, dels: [] };
        u.dirty = true;
        try { await writeNow(u, n); } catch (e) { u.loaded = false; u.rec = null; throw e; }
        send(res, 200, { ok: true, u: n, tok: makeTok(n, 1) });
      });
    }
    return lock(n, async u => {
      const rec = await load(u, n);
      const h = rec ? await hashPw(pw, rec.salt) : await hashPw(pw, 'x');
      if (!rec || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(rec.hash))) return send(res, 401, { err: 'wrong', msg: 'Benutzername oder Passwort stimmt nicht.' });
      send(res, 200, { ok: true, u: n, tok: makeTok(n, rec.pv) });
    });
  }

  // ab hier nur angemeldet
  const tok = readTok(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('tok'));
  if (!tok || !USER_RE.test(tok.u)) return send(res, 401, { err: 'auth', msg: 'Bitte melde dich neu an.' });
  const n = tok.u;
  const withUser = fn => lock(n, async u => {
    const rec = await load(u, n);
    if (!rec || (rec.pv || 0) !== (tok.pv || 0)) return send(res, 401, { err: 'auth', msg: 'Bitte melde dich neu an.' });
    return fn(u, rec);
  });

  if (p === '/api/data' && req.method === 'GET')
    return withUser((u, rec) => send(res, 200, { ok: true, u: n, keys: rec.keys || {}, songs: publicSongs(rec), dels: rec.dels || [] }));

  if (p === '/api/data' && req.method === 'POST') {
    const b = await readJSON(req, MAX_DATA);
    return withUser((u, rec) => {
      rec.keys = rec.keys || {};
      const newer = {};
      let changed = false;
      for (const [k, e] of Object.entries(b.keys || {})) {
        if (!/^schach-[a-z0-9-]{1,30}$/.test(k) || !e || typeof e.t !== 'number') continue;
        const cur = rec.keys[k];
        if (cur && cur.t > e.t) { newer[k] = cur; continue; }
        rec.keys[k] = { v: e.v, t: e.t }; changed = true;
      }
      if (Buffer.byteLength(JSON.stringify(rec.keys)) > MAX_DATA) return send(res, 413, { err: 'big', msg: 'Zu viele Daten.' });
      if (changed) saveSoon(u, n);
      send(res, 200, { ok: true, keys: newer });
    });
  }

  if (p === '/api/pass' && req.method === 'POST') {
    const b = await readJSON(req, 4096);
    const np = String(b.p || '');
    if (np.length < 6 || np.length > 200) return send(res, 400, { err: 'pass', msg: 'Das neue Passwort braucht mindestens 6 Zeichen.' });
    return withUser(async (u, rec) => {
      const h = await hashPw(String(b.old || ''), rec.salt);
      if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(rec.hash))) return send(res, 401, { err: 'wrong', msg: 'Das alte Passwort stimmt nicht.' });
      rec.salt = crypto.randomBytes(16).toString('hex'); rec.hash = await hashPw(np, rec.salt); rec.pv = (rec.pv || 0) + 1;
      u.dirty = true; await writeNow(u, n);
      send(res, 200, { ok: true, tok: makeTok(n, rec.pv) });
    });
  }

  const sm = p.match(/^\/api\/song\/([a-z0-9]{4,24})$/);
  if (sm) {
    const id = sm[1];
    if (req.method === 'GET') {
      const meta = await withUser((u, rec) => rec.songs && rec.songs[id]);
      if (res.writableEnded) return;
      if (!meta) return send(res, 404, { err: 'none', msg: 'Lied nicht gefunden.' });
      const buf = await ghRaw(songPath(n, id));
      if (!buf) return send(res, 404, { err: 'none', msg: 'Lied nicht gefunden.' });
      res.statusCode = 200;
      res.setHeader('Content-Type', meta.type || 'audio/mpeg');
      res.setHeader('Content-Length', buf.length);
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      return res.end(buf);
    }
    if (req.method === 'PUT') {
      const buf = await readBody(req, MAX_SONG);
      if (buf.length < 64) return send(res, 400, { err: 'empty', msg: 'Leere Datei.' });
      const nm = String(url.searchParams.get('n') || 'Eigener Titel').slice(0, 60);
      const dur = +url.searchParams.get('dur') || 0, ts = +url.searchParams.get('ts') || Date.now();
      const type = /^audio\/[\w.+-]{1,30}$/.test(req.headers['content-type'] || '') ? req.headers['content-type'] : 'audio/mpeg';
      return withUser(async (u, rec) => {
        rec.songs = rec.songs || {};
        if (rec.songs[id]) return send(res, 200, { ok: true, had: true });
        const all = Object.values(rec.songs);
        if (all.length >= MAX_SONGS_N || all.reduce((a, s) => a + (s.size || 0), 0) + buf.length > MAX_SONGS_TOTAL)
          return send(res, 413, { err: 'full', msg: 'Dein Konto ist voll (höchstens 400 MB Lieder).' });
        const sha = await ghPut(songPath(n, id), buf, null, 'Lied ' + n + '/' + id);
        rec.songs[id] = { n: nm, dur, ts, size: buf.length, type, sha };
        rec.dels = (rec.dels || []).filter(x => x !== id);
        u.dirty = true; await writeNow(u, n);
        send(res, 200, { ok: true });
      });
    }
    if (req.method === 'PATCH') {
      const b = await readJSON(req, 4096);
      return withUser((u, rec) => {
        const s = rec.songs && rec.songs[id];
        if (!s) return send(res, 404, { err: 'none', msg: 'Lied nicht gefunden.' });
        if (typeof b.n === 'string' && b.n.trim()) { s.n = b.n.trim().slice(0, 60); saveSoon(u, n); }
        send(res, 200, { ok: true });
      });
    }
    if (req.method === 'DELETE') {
      return withUser(async (u, rec) => {
        const s = rec.songs && rec.songs[id];
        if (s) { delete rec.songs[id]; try { await ghDel(songPath(n, id), s.sha, 'Lied gelöscht ' + n + '/' + id); } catch (e) { console.log(e.message); } }
        rec.dels = [id].concat((rec.dels || []).filter(x => x !== id)).slice(0, 500);
        u.dirty = true; await writeNow(u, n);
        send(res, 200, { ok: true });
      });
    }
  }
  send(res, 404, { err: 'none', msg: 'Unbekannte Adresse.' });
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    api(req, res, url).catch(e => {
      console.log('Fehler', req.method, url.pathname, e.message);
      if (!res.headersSent) send(res, e.code === 413 ? 413 : e.code === 400 ? 400 : 502, { err: 'fail', msg: e.code === 413 ? 'Die Datei ist zu groß (höchstens 25 MB).' : 'Der Speicher hat gerade nicht geantwortet. Versuch es gleich nochmal.' });
    });
    return;
  }
  if (url.pathname.startsWith('/wake') || url.pathname.startsWith('/health')) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, online: clients.size, konten: STORE_OK }));
    return;
  }
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end('Schach-Server läuft ✓  (' + clients.size + ' Spieler online)\nKonten: ' + (STORE_OK ? 'eingerichtet ✓' : 'noch nicht eingerichtet (GH_TOKEN / GH_REPO fehlen)'));
});

// ---------- WebSocket (RFC 6455), ohne Zusatzpakete ----------
const clients = new Map();   // Code -> Set von Verbindungen (ein Konto kann auf mehreren Geräten gleichzeitig online sein)
const watchers = new Map();  // Code -> Set von Codes, die wissen wollen, ob er online ist

function frame(op, payload) {
  const n = payload.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}
function sendJSON(c, obj) {
  if (!c || c.closed) return;
  try { c.sock.write(frame(1, Buffer.from(JSON.stringify(obj)))); } catch (e) {}
}
function sendAll(id, obj) { const s = clients.get(id); if (s) for (const c of s) sendJSON(c, obj); }
function closeConn(c) {
  if (c.closed) return;
  c.closed = true;
  try { c.sock.write(frame(8, Buffer.alloc(0))); } catch (e) {}
  try { c.sock.end(); } catch (e) {}
  setTimeout(() => { try { c.sock.destroy(); } catch (e) {} }, 1000);
  gone(c);
}

server.on('upgrade', (req, sock) => {
  const url = new URL(req.url, 'http://x');
  const id = String(url.searchParams.get('id') || '').toUpperCase();
  const key = req.headers['sec-websocket-key'];
  if (!url.pathname.startsWith('/ws') || !key || !ID_RE.test(id)) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);

  const c = { id, sock, buf: Buffer.alloc(0), frags: [], closed: false, gone: false, watch: new Set(), alive: true, n: 0, t0: Date.now() };
  let set = clients.get(id);
  const first = !set || !set.size;
  if (!set) { set = new Set(); clients.set(id, set); }
  if (set.size >= 6) closeConn([...set][0]);   // höchstens 6 Geräte gleichzeitig
  set.add(c);
  if (first) notify(id, true);

  sock.on('data', d => {
    c.buf = Buffer.concat([c.buf, d]);
    if (c.buf.length > MAX_MSG + 16) { closeConn(c); return; }
    parse(c);
  });
  sock.on('close', () => { c.closed = true; gone(c); });
  sock.on('error', () => { c.closed = true; gone(c); });
});

function parse(c) {
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const fin = b[0] & 0x80, op = b[0] & 0x0f, masked = b[1] & 0x80;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > BigInt(MAX_MSG)) { closeConn(c); return; } len = Number(big); off = 10; }
    if (len > MAX_MSG || !masked) { closeConn(c); return; }
    if (b.length < off + 4 + len) return;
    const mask = b.slice(off, off + 4), data = Buffer.from(b.slice(off + 4, off + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
    c.buf = b.slice(off + 4 + len);
    c.alive = true;
    if (op === 8) { closeConn(c); return; }
    if (op === 9) { try { c.sock.write(frame(10, data)); } catch (e) {} continue; }
    if (op === 10) continue;
    if (op === 1 || op === 0) {
      c.frags.push(data);
      if (!fin) { if (c.frags.reduce((a, x) => a + x.length, 0) > MAX_MSG) closeConn(c); continue; }
      const text = Buffer.concat(c.frags).toString('utf8'); c.frags = [];
      let m; try { m = JSON.parse(text); } catch (e) { continue; }
      handle(c, m);
    }
  }
}

// ---------- Nachrichten ----------
function unwatch(c) { for (const w of c.watch) { const s = watchers.get(w); if (s) { s.delete(c); if (!s.size) watchers.delete(w); } } }
function handle(c, m) {
  if (!m || typeof m.t !== 'string') return;
  // einfacher Schutz gegen Überflutung: höchstens 60 Nachrichten pro 10 Sekunden
  const now = Date.now();
  if (now - c.t0 > 10000) { c.t0 = now; c.n = 0; }
  if (++c.n > 60) return;

  if (m.t === 'ping') { sendJSON(c, { t: 'pong' }); return; }

  if (m.t === 'watch' && Array.isArray(m.ids)) {
    unwatch(c);
    c.watch = new Set(m.ids.map(x => String(x).toUpperCase()).filter(x => ID_RE.test(x) && x !== c.id).slice(0, 200));
    const on = [];
    for (const w of c.watch) {
      if (!watchers.has(w)) watchers.set(w, new Set());
      watchers.get(w).add(c);
      if (clients.has(w)) on.push(w);
    }
    sendJSON(c, { t: 'presence', on });
    return;
  }

  if (m.t === 'send') {
    const to = String(m.to || '').toUpperCase();
    if (!ID_RE.test(to) || to === c.id) return;
    if (clients.has(to)) sendAll(to, { t: 'msg', from: c.id, d: m.d });
    else sendJSON(c, { t: 'offline', to, k: m.d && m.d.k });
  }
}

function notify(id, on) {
  const s = watchers.get(id);
  if (!s) return;
  for (const c of s) sendJSON(c, { t: 'pres', id, on });
}
function gone(c) {
  if (c.gone) return;
  c.gone = true;
  unwatch(c);
  const set = clients.get(c.id);
  if (!set || !set.has(c)) return;
  set.delete(c);
  if (!set.size) { clients.delete(c.id); notify(c.id, false); }
}

// tote Verbindungen aufräumen
setInterval(() => {
  for (const set of clients.values()) for (const c of set) {
    if (!c.alive) { closeConn(c); continue; }
    c.alive = false;
    try { c.sock.write(frame(9, Buffer.alloc(0))); } catch (e) {}
  }
}, 30000);

// beim Herunterfahren (Render schläft ein) noch offene Änderungen speichern
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { flushAll().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 8000); });

server.listen(PORT, () => console.log('Schach-Server läuft auf Port ' + PORT + (STORE_OK ? ' · Konten-Speicher: ' + GH_REPO : ' · Konten: noch nicht eingerichtet')));
