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
async function ghList(dir) {
  const r = await ghFetch('GET', dir);
  if (r.status === 404) return [];
  if (!r.ok) throw ghErr(r, 'Auflisten');
  const j = await r.json();
  return Array.isArray(j) ? j.filter(x => x && x.type === 'file').map(x => x.name) : [];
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

// ---------- Rätsel-Fortschritt (schach-prog) schützen ----------
// Kategorien sehen so aus: { n: Anzahl gelöst, r: 'ssese…' (s = ohne Hilfe, e = mit Hilfe) }
const isPz = c => !!c && typeof c === 'object' && typeof c.n === 'number' && typeof c.r === 'string';
const PROG_NUM = ['total', 'streakBest', 'games', 'online', 'onlineWins', 'fern', 'fernWins', 'trnPlayed', 'trnWon'];
// nimmt "hi" als Grundlage und holt aus "lo" alles, was dort weiter ist (gibt hi selbst zurück, wenn nichts fehlt)
function progMerge(lo, hi) {
  const obj = x => !!x && typeof x === 'object' && !Array.isArray(x);
  if (!obj(lo) || !obj(hi)) return hi;
  let out = null; const W = () => out || (out = Object.assign({}, hi));
  for (const [k, c] of Object.entries(lo)) if (isPz(c) && !(isPz(hi[k]) && hi[k].n >= c.n)) W()[k] = c;
  for (const k of PROG_NUM) if (typeof lo[k] === 'number' && !(typeof hi[k] === 'number' && hi[k] >= lo[k])) W()[k] = lo[k];
  if (obj(lo.ach)) for (const [id, t] of Object.entries(lo.ach)) if (!(obj(hi.ach) && hi.ach[id])) { const o = W(); if (o.ach === hi.ach) o.ach = Object.assign({}, hi.ach); o.ach[id] = t; }
  return out || hi;
}
const pzSum = p => { let s = 0; if (p && typeof p === 'object') for (const c of Object.values(p)) if (isPz(c)) s += c.n; return s; };
const pzPath = p => { const c = p && p.path; return isPz(c) ? { n: c.n, acc: c.n ? Math.round((c.r.match(/s/g) || []).length / c.n * 100) : 0 } : { n: 0, acc: 0 }; };
const pzScore = pzSum;
function ghHdr(accept) { return { Authorization: 'Bearer ' + GH_TOKEN, Accept: accept || 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'schach-server' }; }
async function ghCommits(path, page) {
  const r = await fetch(GH_API + '/repos/' + GH_REPO + '/commits?path=' + encodeURIComponent(path) + '&per_page=100&page=' + page + (GH_BRANCH ? '&sha=' + encodeURIComponent(GH_BRANCH) : ''), { headers: ghHdr() });
  if (!r.ok) throw ghErr(r, 'Verlauf');
  const j = await r.json();
  return Array.isArray(j) ? j.map(c => c && c.sha).filter(Boolean) : [];
}
async function ghProgAt(path, sha) {
  const r = await fetch(GH_API + '/repos/' + GH_REPO + '/contents/' + path + '?ref=' + sha, { headers: ghHdr('application/vnd.github.raw+json') });
  if (r.status === 404) return null;
  if (!r.ok) throw ghErr(r, 'Verlauf lesen');
  try { const o = JSON.parse(Buffer.from(await r.arrayBuffer()).toString('utf8')); return o && o.keys && o.keys['schach-prog'] ? o.keys['schach-prog'].v : null; } catch (e) { return null; }
}
// Sucht im Verlauf (neueste zuerst) die letzte Version VOR dem Rückfall, also mit mehr Rätseln als jetzt.
// Grob in Schritten suchen, dann genau eingrenzen. Danach noch ein Stück weiter zurück schauen, ob es noch mehr gab.
async function progFromHistory(path, curScore) {
  const shas = []; let page = 1, end = false;
  const shaAt = async i => { while (!end && shas.length <= i && page <= 60) { const s = await ghCommits(path, page++); if (s.length < 100) end = true; shas.push(...s); } return shas[i]; };
  const cache = new Map();
  const at = async i => { if (cache.has(i)) return cache.get(i); const sha = await shaAt(i); const v = sha ? await ghProgAt(path, sha) : undefined; const o = sha ? { v, s: pzScore(v) } : null; cache.set(i, o); return o; };
  const STEP = 20, t0 = Date.now();
  let lo = 0, hit = -1;
  for (let i = STEP; Date.now() - t0 < 60000; i += STEP) {
    const o = await at(i);
    if (!o) { const last = shas.length - 1; if (last > lo) { const z = await at(last); if (z && z.s > curScore) hit = last; } break; }
    if (o.s > curScore) { hit = i; break; }
    lo = i;
  }
  if (hit < 0) return null;
  // genau eingrenzen: neueste Version mit mehr als jetzt
  let a = lo, bIdx = hit;
  while (bIdx - a > 1) { const mid = (a + bIdx) >> 1, o = await at(mid); if (o && o.s > curScore) bIdx = mid; else a = mid; }
  let best = (await at(bIdx)).v, bs = pzScore(best);
  // ein paar ältere Stände prüfen (falls es zwei Rückfälle gab)
  for (let i = bIdx + STEP; i <= bIdx + STEP * 6 && Date.now() - t0 < 75000; i += STEP) { const o = await at(i); if (!o) break; if (o.s > bs) { best = progMerge(o.v, best); bs = pzScore(best); } }
  return best;
}

// Dateien (Konten, Partien, Turniere, Indizes) im Speicher zwischenspeichern.
// Pro Datei wird nacheinander gearbeitet, und alle Schreibzugriffe auf GitHub laufen über EINE Warteschlange
// (sonst meldet GitHub bei gleichzeitigen Commits Konflikte).
const docs = new Map();   // Pfad -> { obj, sha, loaded, dirty, timer, chain }
const userPath = n => 'users/' + n + '.json';
const songPath = (n, id) => 'songs/' + n + '/' + id + '.bin';
const gamePath = id => 'games/' + id + '.json';
const trnPath = id => 'trn/' + id + '.json';
const idxPath = fid => 'idx/' + fid + '.json';
const chatPath = (a, b) => 'chats/' + [a, b].sort().join('_') + '.json';
let ghQueue = Promise.resolve();
function ghSerial(fn) { const p = ghQueue.then(fn); ghQueue = p.catch(() => {}); return p; }
const wait = ms => new Promise(r => setTimeout(r, ms));
function docLock(path, fn) {
  let d = docs.get(path);
  if (!d) { d = { path, obj: null, sha: null, loaded: false, chain: Promise.resolve() }; docs.set(path, d); }
  const p = d.chain.then(() => fn(d));
  d.chain = p.catch(() => {});
  return p;
}
async function loadDoc(d) {
  if (d.loaded) return d.obj;
  const f = await ghGet(d.path);
  if (f) { d.obj = JSON.parse(f.buf.toString('utf8')); d.sha = f.sha; } else { d.obj = null; d.sha = null; }
  d.loaded = true;
  return d.obj;
}
async function writeDoc(d, msg) {
  clearTimeout(d.timer); d.timer = null;
  if (!d.dirty) return;
  d.dirty = false;
  const buf = Buffer.from(JSON.stringify(d.obj));
  try {
    await ghSerial(async () => {
      for (let i = 0; ; i++) {
        try { d.sha = await ghPut(d.path, buf, d.sha, msg || d.path); return; }
        catch (e) {
          if ((e.status === 409 || e.status === 422) && i < 3) { await wait(400 * (i + 1)); const f = await ghGet(d.path); d.sha = f ? f.sha : null; continue; }
          throw e;
        }
      }
    });
  } catch (e) { d.dirty = true; throw e; }
}
function saveSoon(d, ms) {
  d.dirty = true;
  if (!d.timer) d.timer = setTimeout(() => docLock(d.path, dd => writeDoc(dd)).catch(e => console.log('Speichern fehlgeschlagen:', d.path, e.message)), ms || 1500);
}
async function flushAll() {
  await Promise.all([...docs.values()].filter(d => d.dirty).map(d => docLock(d.path, dd => writeDoc(dd)).catch(() => {})));
}
// kurze Schreibweise für Konten
const lock = (n, fn) => docLock(userPath(n), d => fn(d));
const load = d => loadDoc(d);
const writeNow = d => writeDoc(d, 'Konto');
const fidOfRec = rec => { const p = rec && rec.keys && rec.keys['schach-profile'] && rec.keys['schach-profile'].v; return p && typeof p.fid === 'string' && ID_RE.test(p.fid) ? p.fid : null; };
const nameOfRec = rec => { const p = rec && rec.keys && rec.keys['schach-profile'] && rec.keys['schach-profile'].v; return String(p && p.name || rec.shown || rec.u || 'Spieler').slice(0, 18); };
const avOfRec = rec => { const p = rec && rec.keys && rec.keys['schach-profile'] && rec.keys['schach-profile'].v; const a = p && p.av; if (!a) return null; if (a.t === 'em') return { t: 'em', e: String(a.e || '').slice(0, 8), c: String(a.c || '').slice(0, 7) }; if (a.t === 'p' && Number.isInteger(a.i) && a.i >= 0 && a.i < 64) return { t: 'p', i: a.i, c: /^#[0-9a-fA-F]{6}$/.test(a.c || '') ? a.c : '#5b6b8a' }; return null; };
const TITLE_KEYS = new Set(['freund', 'raetsel', 'jaeger', 'meister', 'elf', 'legende', 'owner', 'brilliant', 'turm', 'kuenstler']);
const TITLE_ONLY = { owner: 'A5BY8RCZ', brilliant: 'WFNSG6PM' };
const titleOfRec = (rec, fid) => { const p = rec && rec.keys && rec.keys['schach-profile'] && rec.keys['schach-profile'].v; if (!p || typeof p.title !== 'string') return null; const t = p.title; if (t === '') return ''; if (t.startsWith('g:')) return GT && fid && GT[fid] && GT[fid] === t.slice(2) ? t : null; if (!TITLE_KEYS.has(t)) return null; if (TITLE_ONLY[t] && TITLE_ONLY[t] !== fid) return null; return t; };

// Index pro Freundes-Code: welches Konto, welche Fernpartien/Turniere, Push-Abos
async function idxUpdate(fid, fn) {
  return docLock(idxPath(fid), async d => {
    const o = (await loadDoc(d)) || { fid, u: null, games: [], trns: [], subs: [] };
    o.games = o.games || []; o.trns = o.trns || []; o.subs = o.subs || [];
    const ch = await fn(o);
    if (ch !== false) { d.obj = o; d.dirty = true; await writeDoc(d, 'Index ' + fid); }
    return o;
  });
}
const idxGet = fid => docLock(idxPath(fid), d => loadDoc(d));

// ---------- Sperren (nur der Owner kann bannen) ----------
const BANS_PATH = 'bans.json';
let BANS = null;
async function bansLoad() { if (BANS) return BANS; BANS = (await docLock(BANS_PATH, d => loadDoc(d))) || {}; return BANS; }
const banActive = b => (b && (!b.until || b.until > Date.now()) ? b : null);
async function banOf(fid) { if (!fid) return null; try { return banActive((await bansLoad())[fid]); } catch (e) { return null; } }
const banMsg = b => 'Du bist ' + (b.until ? 'bis ' + new Date(b.until).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' Uhr' : 'dauerhaft') + (b.scope === 'online' ? ' von Online-Partien' : '') + ' gesperrt.' + (b.reason ? ' Grund: ' + b.reason : '');
const banPub = b => ({ until: b.until || 0, reason: b.reason || '', scope: b.scope, msg: banMsg(b) });
async function bansSave(fn) {
  return docLock(BANS_PATH, async d => { await loadDoc(d); d.obj = d.obj || {}; fn(d.obj); for (const [k, v] of Object.entries(d.obj)) if (!banActive(v)) delete d.obj[k]; BANS = d.obj; d.dirty = true; await writeDoc(d, 'Sperren'); });
}


// ---------- Vom Owner vergebene Titel (titles.json: { FID: 'Titel' }) ----------
const GT_PATH = 'titles.json';
let GT = null;
async function gtLoad() { if (GT) return GT; GT = (await docLock(GT_PATH, d => loadDoc(d))) || {}; return GT; }
const gtClean = t => String(t || '').replace(/[\u0000-\u001f<>"&]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);

// ---------- Zuletzt online (seen.json: { FID: Zeitpunkt }) ----------
const SEEN_PATH = 'seen.json';
function seenMark(fid) {
  if (!ID_RE.test(fid)) return;
  docLock(SEEN_PATH, async d => { const o = (await loadDoc(d)) || {}; o[fid] = Date.now(); d.obj = o; saveSoon(d, 60000); }).catch(e => console.log('Zuletzt online:', e.message));
}
async function seenOf(fid) { try { const o = await docLock(SEEN_PATH, d => loadDoc(d)); return o && num(o[fid]) || 0; } catch (e) { return 0; } }

// ---------- Öffentliche Profile & weltweite Rangliste ----------
const LB_PATH = 'lb.json';
// In den Ranglisten ausgeblendete Spieler: sie tauchen bei anderen nicht auf und sehen selbst nur sich
const LB_HIDDEN = new Set(['FSFM3JAY']);
const num = x => (Number.isFinite(+x) ? +x : 0);
function pubStats(rec) {
  const K = rec.keys || {}, pr = (K['schach-prog'] || {}).v || {}, hi = (K['schach-history'] || {}).v;
  let w = 0, d = 0, l = 0;
  for (const v of Object.values(pr.vs && typeof pr.vs === 'object' ? pr.vs : {})) { if (v) { w += num(v.w); d += num(v.d); l += num(v.l); } }
  const games = (Array.isArray(hi) ? hi : []).filter(g => g && typeof g === 'object').slice(0, 15).map(g => {
    const o = g.over || null, me = g.hc === 'b' ? 'b' : 'w';
    const r = g.mode === 'local' || !o ? '-' : !o.w ? 'd' : o.w === me ? 'w' : 'l';
    const acc = g.acc && (g.mode === 'bot' || g.mode === 'online') ? num(g.acc[me]) || null : null;
    return { m: String(g.mode || '').slice(0, 8), o: String(g.mode === 'bot' && g.bot ? g.bot.name : g.mode === 'online' ? g.opp || 'Freund' : 'Zu zweit').slice(0, 20), b: g.mode === 'bot' && g.bot ? String(g.bot.id || '').slice(0, 10) : null, r, n: Array.isArray(g.moves) ? g.moves.length : 0, t: num(g.t), a: acc };
  });
  const dl = pr.daily && typeof pr.daily === 'object' ? { last: String(pr.daily.last || '').slice(0, 10), streak: num(pr.daily.streak), best: num(pr.daily.best) } : null;
  return {
    elo: Math.round(num(pr.felo) || 1000), fw: w, fd: d, fl: l,
    pz: num(pr.total), ps: num(pr.streak), psb: num(pr.streakBest), dl,
    bots: Object.keys(pr.wins && typeof pr.wins === 'object' ? pr.wins : {}).length,
    ach: Object.keys(pr.ach && typeof pr.ach === 'object' ? pr.ach : {}).length,
    on: num(pr.online), onw: num(pr.onlineWins), fern: num(pr.fern), fernw: num(pr.fernWins),
    tw: num(pr.trnWon), games
  };
}
// Statistik im Index ablegen (nur wenn sich etwas geändert hat) + Rangliste pflegen
function statsPublish(fid, n, rec) {
  const st = pubStats(rec), name = nameOfRec(rec), av = avOfRec(rec), ti = titleOfRec(rec, fid);
  docLock(idxPath(fid), async d => {
    const o = (await loadDoc(d)) || { fid, u: null, games: [], trns: [], subs: [] };
    if (o.u && o.u !== n) return;
    lbPut(fid, { n: name, av, ti, e: st.elo, g: st.fw + st.fd + st.fl, p: st.pz });
    const old = o.st || {}, eh = Array.isArray(o.eh) ? o.eh : [];
    if (!eh.length || eh[eh.length - 1][1] !== st.elo) { eh.push([Date.now(), st.elo]); while (eh.length > 40) eh.shift(); }
    const same = JSON.stringify(old) === JSON.stringify(st) && o.name === name && JSON.stringify(o.av) === JSON.stringify(av) && o.ti === ti && o.eh && o.eh.length === eh.length;
    if (same) return;
    o.u = n; o.name = name; o.av = av; o.ti = ti; o.st = st; o.eh = eh; o.stT = Date.now();
    o.games = o.games || []; o.trns = o.trns || []; o.subs = o.subs || [];
    d.obj = o; saveSoon(d, 15000);
  }).catch(e => console.log('Statistik:', e.message));
}
// einmalig: alle vorhandenen Konten in die Rangliste aufnehmen (auch wer die App lange nicht offen hatte)
let lbFilling = false;
async function lbBackfill() {
  if (lbFilling) return; lbFilling = true;
  try {
    const lb = await docLock(LB_PATH, d => loadDoc(d));
    if (lb && lb.bf >= 1) return;
    const names = (await ghList('users')).filter(x => /\.json$/.test(x)).map(x => x.slice(0, -5)).filter(x => USER_RE.test(x));
    for (const n of names) {
      try { await lock(n, async u => { const rec = await load(u); const fid = rec && fidOfRec(rec); if (fid) statsPublish(fid, n, rec); }); } catch (e) { console.log('Rangliste füllen:', n, e.message); }
      await wait(120);
    }
    await wait(1500);
    await docLock(LB_PATH, async d => { const o = (await loadDoc(d)) || { list: [] }; o.bf = 1; d.obj = o; saveSoon(d, 3000); });
    console.log('Rangliste gefüllt:', names.length, 'Konten');
  } catch (e) { console.log('Rangliste füllen fehlgeschlagen:', e.message); }
  finally { lbFilling = false; }
}
function lbPut(fid, e) {
  return docLock(LB_PATH, async d => {
    const o = (await loadDoc(d)) || { list: [] };
    const L = Array.isArray(o.list) ? o.list : [];
    const i = L.findIndex(x => x.f === fid), cur = i >= 0 ? L[i] : null;
    const ne = Object.assign({ f: fid }, e, { t: cur && cur.e === e.e && cur.g === e.g ? cur.t : Date.now() });
    if (cur && cur.n === ne.n && cur.e === ne.e && cur.g === ne.g && cur.p === ne.p && cur.ti === ne.ti && JSON.stringify(cur.av) === JSON.stringify(ne.av)) return;
    if (i >= 0) L[i] = ne; else L.push(ne);
    L.sort((a, b) => b.e - a.e || b.g - a.g || a.t - b.t);
    o.list = L.slice(0, 2000); d.obj = o; saveSoon(d, 20000);
  }).catch(e => console.log('Rangliste:', e.message));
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
function tooMany(key, max) {
  const now = Date.now(); let t = tries.get(key);
  if (!t || now - t.t0 > 10 * 60000) { t = { t0: now, n: 0 }; tries.set(key, t); }
  return ++t.n > (max || 12);
}
setInterval(() => { const now = Date.now(); for (const [k, t] of tries) if (now - t.t0 > 10 * 60000) tries.delete(k); }, 60000);


// ---------- Web-Push (VAPID + aes128gcm), ohne Zusatzpakete ----------
let VAPID = null;
async function vapid() {
  if (VAPID) return VAPID;
  return docLock('push/vapid.json', async d => {
    if (VAPID) return VAPID;
    let o = await loadDoc(d);
    if (!o || !o.pub || !o.d) {
      const ec = crypto.createECDH('prime256v1'); ec.generateKeys();
      o = { pub: ec.getPublicKey().toString('base64url'), d: ec.getPrivateKey().toString('base64url'), sub: 'mailto:schach@example.com' };
      d.obj = o; d.dirty = true; await writeDoc(d, 'Push-Schlüssel');
    }
    const pub = Buffer.from(o.pub, 'base64url');
    VAPID = { pub: o.pub, sub: o.sub || 'mailto:schach@example.com',
      key: crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: o.d, x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33, 65).toString('base64url') } }) };
    return VAPID;
  });
}
function vapidJwt(v, aud) {
  const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const p = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: v.sub }));
  const sig = crypto.sign('sha256', Buffer.from(h + '.' + p), { key: v.key, dsaEncoding: 'ieee-p1363' });
  return h + '.' + p + '.' + sig.toString('base64url');
}
// verschlüsselt eine Nachricht nach RFC 8291 (aes128gcm)
function pushEncrypt(sub, payload) {
  const uaPub = Buffer.from(sub.keys.p256dh, 'base64url'), auth = Buffer.from(sub.keys.auth, 'base64url');
  const ec = crypto.createECDH('prime256v1'); ec.generateKeys();
  const asPub = ec.getPublicKey(), shared = ec.computeSecret(uaPub), salt = crypto.randomBytes(16);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head, 0); head.writeUInt32BE(4096, 16); head[20] = 65;
  return Buffer.concat([head, asPub, body]);
}
async function pushTo(fid, msg) {
  try {
    if (!STORE_OK || !ID_RE.test(fid || '')) return;
    const ix = await idxGet(fid);
    if (!ix || !ix.subs || !ix.subs.length) return;
    const v = await vapid(), dead = [];
    await Promise.all(ix.subs.map(async sub => {
      try {
        const u = new URL(sub.endpoint);
        const r = await fetch(sub.endpoint, { method: 'POST', headers: {
          TTL: '86400', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
          Authorization: 'vapid t=' + vapidJwt(v, u.origin) + ', k=' + v.pub }, body: pushEncrypt(sub, JSON.stringify(msg)) });
        if (r.status === 404 || r.status === 410) dead.push(sub.endpoint);
        else if (!r.ok) console.log('Push', r.status, await r.text().catch(() => ''));
      } catch (e) { console.log('Push-Fehler', e.message); }
    }));
    if (dead.length) await idxUpdate(fid, o => { o.subs = o.subs.filter(s => !dead.includes(s.endpoint)); });
  } catch (e) { console.log('Push-Fehler', e.message); }
}
const pushLimit = new Map();   // nicht öfter als nötig nerven
function pushOnce(fid, key, ms, msg) { const k = fid + '|' + key, t = pushLimit.get(k) || 0; if (Date.now() - t < ms) return; pushLimit.set(k, Date.now()); pushTo(fid, msg); }

// ---------- Fernschach ----------
const GID_RE = /^[a-z0-9]{10}$/;
const newId = () => { let s = ''; const b = crypto.randomBytes(10); for (const x of b) s += 'abcdefghijkmnpqrstuvwxyz23456789'[x % 32]; return s; };
function gameSummary(g, me) {
  const my = g.w.fid === me ? 'w' : 'b', opp = my === 'w' ? g.b : g.w, n = g.moves.length;
  return { id: g.id, my, opp: { fid: opp.fid, name: opp.name, av: opp.av || null }, n, turn: n % 2 ? 'b' : 'w', over: g.over || null, draw: g.draw || null,
    upd: g.upd, created: g.created, days: g.days, trn: g.trn || null, last: g.moves[n - 1] || null, lb: g.lb || null, w: { fid: g.w.fid, name: g.w.name }, b: { fid: g.b.fid, name: g.b.name } };
}
async function createGame(white, black, days, trn, noIdx) {
  const id = newId(), now = Date.now();
  const g = { id, w: white, b: black, moves: [], created: now, upd: now, days, over: null, draw: null, trn: trn || null };
  await docLock(gamePath(id), async d => { d.obj = g; d.loaded = true; d.dirty = true; await writeDoc(d, 'Fernpartie ' + id); });
  if (!noIdx) for (const p of [white, black]) await idxUpdate(p.fid, o => { o.games = [id].concat(o.games.filter(x => x !== id)).slice(0, 300); });
  return g;
}
function relayNote(fid, d) { sendAll(fid, { t: 'msg', from: 'SERVER00', d }); }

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
        if (await load(u)) return send(res, 409, { err: 'taken', msg: 'Diesen Benutzernamen gibt es schon. Nimm einen anderen oder melde dich an.' });
        const salt = crypto.randomBytes(16).toString('hex');
        u.obj = { v: 1, u: n, shown: String(b.u).trim().slice(0, 20), salt, hash: await hashPw(pw, salt), pv: 1, created: Date.now(), keys: {}, songs: {}, dels: [] };
        u.dirty = true;
        try { await writeNow(u); } catch (e) { u.loaded = false; u.obj = null; throw e; }
        send(res, 200, { ok: true, u: n, tok: makeTok(n, 1) });
      });
    }
    return lock(n, async u => {
      // Nach einer Umbenennung durch den Owner zeigt users/<neuer Name>.json nur auf das eigentliche Konto (alias)
      let rec = await load(u), key = n;
      if (rec && rec.alias) { key = rec.alias; rec = USER_RE.test(key) ? await lock(key, uu => load(uu)) : null; if (rec && rec.loginName !== n) rec = null; }
      else if (rec && rec.loginName && rec.loginName !== n) rec = null;
      const h = rec && rec.hash ? await hashPw(pw, rec.salt) : await hashPw(pw, 'x');
      if (!rec || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(rec.hash))) return send(res, 401, { err: 'wrong', msg: 'Benutzername oder Passwort stimmt nicht.' });
      const bb = await banOf(fidOfRec(rec));
      if (bb && bb.scope === 'all') return send(res, 403, { err: 'banned', msg: banMsg(bb), ban: banPub(bb) });
      send(res, 200, { ok: true, u: n, tok: makeTok(key, rec.pv) });
    });
  }

  // öffentliches Profil eines Spielers
  const pm = p.match(/^\/api\/prof\/([A-Z0-9]{8})$/);
  if (pm && req.method === 'GET') {
    if (tooMany('prof:' + ipOf(req), 200)) return send(res, 429, { err: 'slow', msg: 'Zu viele Anfragen. Warte kurz.' });
    const o = await idxGet(pm[1]);
    if (!o || !o.u) return send(res, 404, { err: 'noprof', msg: 'Dieser Spieler hat noch kein Konto.' });
    let rank = null;
    try { if (!LB_HIDDEN.has(pm[1])) { const lb = await docLock(LB_PATH, d => loadDoc(d)); const i = (lb && lb.list || []).filter(x => !LB_HIDDEN.has(x.f)).findIndex(x => x.f === pm[1]); if (i >= 0) rank = i + 1; } } catch (e) {}
    const onl = clients.has(pm[1]), ls = onl ? Date.now() : await seenOf(pm[1]);
    return send(res, 200, { ok: true, p: { fid: pm[1], name: o.name || 'Spieler', av: o.av || null, ti: o.ti == null ? null : o.ti, st: o.st || null, eh: o.eh || [], rank, since: o.stT || null, on: onl, ls: ls || null } });
  }
  // Zuletzt online für mehrere Spieler (Freundesliste)
  if (p === '/api/seen' && req.method === 'GET') {
    const ids = String(url.searchParams.get('f') || '').toUpperCase().split(',').map(x => x.replace(/[^A-Z0-9]/g, '')).filter(x => ID_RE.test(x)).slice(0, 200);
    let o = {}; try { o = (await docLock(SEEN_PATH, d => loadDoc(d))) || {}; } catch (e) {}
    const out = {}; for (const id of ids) { if (clients.has(id)) out[id] = Date.now(); else if (num(o[id])) out[id] = num(o[id]); }
    return send(res, 200, { ok: true, s: out });
  }
  // vom Owner vergebene Titel (damit jeder sie richtig anzeigt)
  if (p === '/api/titles' && req.method === 'GET') { return send(res, 200, { ok: true, t: await gtLoad() }); }
  // weltweite Rangliste
  if (p === '/api/lb' && req.method === 'GET') {
    const lb = await docLock(LB_PATH, d => loadDoc(d));
    if (!lb || !lb.bf) lbBackfill();
    const ALL = lb && Array.isArray(lb.list) ? lb.list : [];
    const cnt = Math.max(1, Math.min(500, parseInt(url.searchParams.get('n'), 10) || 20));
    const me = String(url.searchParams.get('me') || '');
    const L = LB_HIDDEN.has(me) ? ALL.filter(x => x.f === me) : ALL.filter(x => !LB_HIDDEN.has(x.f));
    const i = ID_RE.test(me) ? L.findIndex(x => x.f === me) : -1;
    const withOn = x => Object.assign({}, x, { on: clients.has(x.f) });
    return send(res, 200, { ok: true, total: L.length, top: L.slice(0, cnt).map(withOn), me: i >= 0 ? { rank: i + 1, e: withOn(L[i]) } : null, filling: !lb || !lb.bf });
  }

  // ab hier nur angemeldet
  const tok = readTok(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('tok'));
  if (!tok || !USER_RE.test(tok.u)) return send(res, 401, { err: 'auth', msg: 'Bitte melde dich neu an.' });
  const n = tok.u;
  const withUser = fn => lock(n, async u => {
    const rec = await load(u);
    if (!rec || (rec.pv || 0) !== (tok.pv || 0)) return send(res, 401, { err: 'auth', msg: 'Bitte melde dich neu an.' });
    const bb = await banOf(fidOfRec(rec));
    if (bb && bb.scope === 'all') return send(res, 403, { err: 'banned', msg: banMsg(bb), ban: banPub(bb) });
    return fn(u, rec);
  });

  if (p === '/api/data' && req.method === 'GET')
    return withUser((u, rec) => { send(res, 200, { ok: true, u: n, keys: rec.keys || {}, songs: publicSongs(rec), dels: rec.dels || [] }); const fid = fidOfRec(rec); if (fid) statsPublish(fid, n, rec); });

  if (p === '/api/data' && req.method === 'POST') {
    const b = await readJSON(req, MAX_DATA);
    return withUser((u, rec) => {
      rec.keys = rec.keys || {};
      const newer = {};
      let changed = false;
      for (const [k, e] of Object.entries(b.keys || {})) {
        if (!/^schach-[a-z0-9-]{1,30}$/.test(k) || !e || typeof e.t !== 'number') continue;
        const cur = rec.keys[k];
        // Rätsel-Fortschritt darf nie kleiner werden (ein Gerät mit altem Stand hat sonst alles überschrieben)
        if (k === 'schach-prog' && cur && cur.v && e.v) {
          const curWins = cur.t > e.t, base = curWins ? cur.v : e.v, m = curWins ? progMerge(e.v, cur.v) : progMerge(cur.v, e.v);
          if (m !== base) { rec.keys[k] = { v: m, t: Math.max(Date.now(), cur.t + 1, e.t + 1) }; newer[k] = rec.keys[k]; changed = true; continue; }
        }
        if (cur && cur.t > e.t) { newer[k] = cur; continue; }
        rec.keys[k] = { v: e.v, t: e.t }; changed = true;
      }
      if (Buffer.byteLength(JSON.stringify(rec.keys)) > MAX_DATA) return send(res, 413, { err: 'big', msg: 'Zu viele Daten.' });
      if (changed) saveSoon(u);
      send(res, 200, { ok: true, keys: newer });
      const fid = fidOfRec(rec);
      if (fid && changed && ['schach-profile', 'schach-prog', 'schach-history'].some(k => (b.keys || {})[k])) statsPublish(fid, n, rec);
      if (fid && (b.keys || {})['schach-profile']) idxUpdate(fid, o => { if (o.u === n && o.name === nameOfRec(rec)) return false; if (o.u && o.u !== n) return false; o.u = n; o.name = nameOfRec(rec); o.av = avOfRec(rec); }).catch(e => console.log(e.message));
    });
  }

  // Owner kann das Passwort eines Kontos (per Freundes-Code) neu setzen, z. B. wenn jemand es vergessen hat
  if (p === '/api/admin/resetpw' && req.method === 'POST') {
    const b = await readJSON(req, 4096);
    const np = String(b.p || ''), fid = String(b.fid || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (np.length < 6 || np.length > 200) return send(res, 400, { err: 'pass', msg: 'Das neue Passwort braucht mindestens 6 Zeichen.' });
    if (!ID_RE.test(fid)) return send(res, 400, { err: 'fid', msg: 'Ungültiger Freundes-Code.' });
    let ok = false;
    await withUser((u, rec) => { ok = fidOfRec(rec) === TITLE_ONLY.owner; if (!ok) send(res, 403, { err: 'forbidden', msg: 'Nur der Owner darf Passwörter zurücksetzen.' }); });
    if (!ok) return;
    const ix = await idxGet(fid), tn = ix && ix.u;
    if (!tn) return send(res, 404, { err: 'none', msg: 'Zu diesem Code gibt es kein Konto.' });
    return lock(tn, async u => {
      const rec = await load(u);
      if (!rec) return send(res, 404, { err: 'none', msg: 'Zu diesem Code gibt es kein Konto.' });
      rec.salt = crypto.randomBytes(16).toString('hex'); rec.hash = await hashPw(np, rec.salt); rec.pv = (rec.pv || 0) + 1;
      u.dirty = true; await writeNow(u);
      console.log('Passwort zurückgesetzt für', tn);
      send(res, 200, { ok: true, u: rec.shown || tn });
    });
  }

  // Owner gibt einem Spieler einen eigenen Titel (leer = wegnehmen)
  if (p === '/api/admin/title' && req.method === 'POST') {
    const b = await readJSON(req, 4096);
    const fid = String(b.fid || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), t = gtClean(b.t);
    if (!ID_RE.test(fid)) return send(res, 400, { err: 'fid', msg: 'Ungültiger Freundes-Code.' });
    let ok = false;
    await withUser((u, rec) => { ok = fidOfRec(rec) === TITLE_ONLY.owner; if (!ok) send(res, 403, { err: 'forbidden', msg: 'Nur der Owner darf Titel vergeben.' }); });
    if (!ok) return;
    const ix = await idxGet(fid), tn = ix && ix.u;
    if (!tn) return send(res, 404, { err: 'none', msg: 'Zu diesem Code gibt es kein Konto.' });
    await gtLoad();
    await docLock(GT_PATH, async d => { const o = (await loadDoc(d)) || {}; if (t) o[fid] = t; else delete o[fid]; GT = o; d.obj = o; d.dirty = true; await writeDoc(d, 'Titel'); });
    return lock(tn, async u => {
      const rec = await load(u);
      if (rec) {
        rec.keys = rec.keys || {};
        const cur = rec.keys['schach-profile'], pv = Object.assign({}, cur && cur.v || {});
        if (t) { pv.title = 'g:' + t; pv.gtSeen = t; } else if (typeof pv.title === 'string' && pv.title.startsWith('g:')) pv.title = '';
        rec.keys['schach-profile'] = { v: pv, t: Math.max(Date.now(), (cur && cur.t || 0) + 1) };
        u.dirty = true; await writeNow(u);
        statsPublish(fid, tn, rec);
      }
      console.log('Titel', t ? 'vergeben' : 'entfernt', fid, t);
      send(res, 200, { ok: true, t });
    });
  }

  // Owner holt verlorenen Rätsel-Fortschritt aus dem GitHub-Verlauf des Kontos zurück
  if (p === '/api/admin/restoreprog' && req.method === 'POST') {
    const b = await readJSON(req, 4096);
    const fid = String(b.fid || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!ID_RE.test(fid)) return send(res, 400, { err: 'fid', msg: 'Ungültiger Freundes-Code.' });
    let ok = false;
    await withUser((u, rec) => { ok = fidOfRec(rec) === TITLE_ONLY.owner; if (!ok) send(res, 403, { err: 'forbidden', msg: 'Nur der Owner darf das.' }); });
    if (!ok) return;
    const ix = await idxGet(fid), tn = ix && ix.u;
    if (!tn) return send(res, 404, { err: 'none', msg: 'Zu diesem Code gibt es kein Konto.' });
    let now = null;
    await lock(tn, async u => { const rec = await load(u); now = rec && rec.keys && rec.keys['schach-prog'] ? rec.keys['schach-prog'].v : {}; });
    let found;
    try { found = await progFromHistory(userPath(tn), pzScore(now)); }
    catch (e) { console.log('Verlauf:', e.message); return send(res, 502, { err: 'gh', msg: 'Der Verlauf konnte nicht gelesen werden. Versuch es gleich nochmal.' }); }
    if (!found) return send(res, 200, { ok: true, none: true, before: pzSum(now), path: pzPath(now) });
    return lock(tn, async u => {
      const rec = await load(u);
      if (!rec) return send(res, 404, { err: 'none', msg: 'Zu diesem Code gibt es kein Konto.' });
      rec.keys = rec.keys || {};
      const cur = rec.keys['schach-prog'], cv = cur && cur.v || {}, m = progMerge(found, cv);
      rec.keys['schach-prog'] = { v: m, t: Math.max(Date.now(), (cur && cur.t || 0) + 1) };
      u.dirty = true; await writeNow(u);
      const f2 = fidOfRec(rec); if (f2) statsPublish(f2, tn, rec);
      console.log('Rätsel-Fortschritt wiederhergestellt für', tn, pzPath(cv), '->', pzPath(m));
      send(res, 200, { ok: true, before: pzPath(cv), path: pzPath(m), sum: pzSum(m) });
    });
  }

  // Owner kann den Benutzernamen (Anmeldename) eines Kontos ändern; die Daten bleiben, wo sie sind
  if (p === '/api/admin/rename' && req.method === 'POST') {
    const b = await readJSON(req, 4096);
    const fid = String(b.fid || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), shown = String(b.u || '').trim(), nn = shown.toLowerCase();
    if (!ID_RE.test(fid)) return send(res, 400, { err: 'fid', msg: 'Ungültiger Freundes-Code.' });
    if (!USER_RE.test(nn)) return send(res, 400, { err: 'user', msg: 'Der Benutzername braucht 3–20 Zeichen: Buchstaben, Zahlen, Punkt, Strich oder Unterstrich.' });
    let ok = false;
    await withUser((u, rec) => { ok = fidOfRec(rec) === TITLE_ONLY.owner; if (!ok) send(res, 403, { err: 'forbidden', msg: 'Nur der Owner darf Benutzernamen ändern.' }); });
    if (!ok) return;
    const ix = await idxGet(fid), tn = ix && ix.u;
    if (!tn) return send(res, 404, { err: 'none', msg: 'Zu diesem Code gibt es kein Konto.' });
    return lock(tn, async u => {
      const rec = await load(u);
      if (!rec || !rec.hash) return send(res, 404, { err: 'none', msg: 'Zu diesem Code gibt es kein Konto.' });
      const cur = rec.loginName || tn;
      if (nn === cur) return send(res, 400, { err: 'same', msg: 'Das ist schon der Benutzername.' });
      // neuen Namen reservieren (außer es ist der ursprüngliche Speichername)
      if (nn !== tn) {
        const taken = await lock(nn, async a => { if (await load(a)) return true; a.obj = { v: 1, alias: tn, at: Date.now() }; a.dirty = true; await writeNow(a); return false; });
        if (taken) return send(res, 409, { err: 'taken', msg: 'Diesen Benutzernamen gibt es schon.' });
      }
      // alten Zusatz-Namen freigeben
      if (cur !== tn) await lock(cur, async a => { const o = await load(a); if (o && o.alias === tn && a.sha) { await ghSerial(() => ghDel(a.path, a.sha, 'Name frei')); a.obj = null; a.sha = null; } });
      if (nn === tn) delete rec.loginName; else rec.loginName = nn;
      rec.shown = shown.slice(0, 20); rec.pv = (rec.pv || 0) + 1;
      u.dirty = true; await writeNow(u);
      console.log('Benutzername geändert:', cur, '->', nn);
      send(res, 200, { ok: true, u: nn });
    });
  }

  if (p === '/api/admin/ban' || p === '/api/admin/unban') {
    const isGet = req.method === 'GET', b = isGet ? {} : await readJSON(req, 4096);
    const fid = String((isGet ? url.searchParams.get('fid') : b.fid) || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!ID_RE.test(fid)) return send(res, 400, { err: 'fid', msg: 'Ungültiger Freundes-Code.' });
    let ok = false;
    await withUser((u, rec) => { ok = fidOfRec(rec) === TITLE_ONLY.owner; if (!ok) send(res, 403, { err: 'forbidden', msg: 'Nur der Owner darf bannen.' }); });
    if (!ok) return;
    if (isGet) { const bb = await banOf(fid); return send(res, 200, { ok: true, ban: bb ? banPub(bb) : null }); }
    if (fid === TITLE_ONLY.owner) return send(res, 400, { err: 'self', msg: 'Den Owner kann man nicht bannen.' });
    if (p === '/api/admin/unban') { await bansSave(B => { delete B[fid]; }); console.log('Bann aufgehoben:', fid); return send(res, 200, { ok: true }); }
    const days = Number(b.days), reason = String(b.reason || '').replace(/\s+/g, ' ').trim().slice(0, 200), scope = b.scope === 'all' ? 'all' : 'online';
    if (!(days === 0 || (days >= 1 && days <= 3650))) return send(res, 400, { err: 'days', msg: 'Ungültige Dauer.' });
    if (reason.length < 2) return send(res, 400, { err: 'reason', msg: 'Bitte gib einen Grund an.' });
    const ban = { until: days ? Date.now() + days * 86400000 : 0, reason, scope, at: Date.now() };
    await bansSave(B => { B[fid] = ban; });
    console.log('Gebannt:', fid, scope, days || 'dauerhaft');
    for (const c of [...(clients.get(fid) || [])]) { c.banned = true; sendJSON(c, Object.assign({ t: 'banned' }, banPub(ban))); setTimeout(() => closeConn(c), 400); }
    return send(res, 200, { ok: true, ban: banPub(ban) });
  }

  if (p === '/api/pass' && req.method === 'POST') {
    const b = await readJSON(req, 4096);
    const np = String(b.p || '');
    if (np.length < 6 || np.length > 200) return send(res, 400, { err: 'pass', msg: 'Das neue Passwort braucht mindestens 6 Zeichen.' });
    return withUser(async (u, rec) => {
      const h = await hashPw(String(b.old || ''), rec.salt);
      if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(rec.hash))) return send(res, 401, { err: 'wrong', msg: 'Das alte Passwort stimmt nicht.' });
      rec.salt = crypto.randomBytes(16).toString('hex'); rec.hash = await hashPw(np, rec.salt); rec.pv = (rec.pv || 0) + 1;
      u.dirty = true; await writeNow(u);
      send(res, 200, { ok: true, tok: makeTok(n, rec.pv) });
    });
  }


  // ---------- Fernschach & Turniere ----------
  if (p === '/api/fern' || p.startsWith('/api/fern/') || p.startsWith('/api/trn') || p.startsWith('/api/push/') || p === '/api/chats' || p.startsWith('/api/chat/')) {
    const me = await withUser((u, rec) => ({ fid: fidOfRec(rec), name: nameOfRec(rec), av: avOfRec(rec), rec }));
    if (res.writableEnded) return;
    if (p === '/api/push/key') return send(res, 200, { ok: true, key: (await vapid()).pub });
    if (!me.fid) return send(res, 400, { err: 'noprof', msg: 'Lege zuerst dein Profil an (Einstellungen → Profil).' });
    if (p.startsWith('/api/fern') || p.startsWith('/api/trn')) { const bo = await banOf(me.fid); if (bo) return send(res, 403, { err: 'banned', msg: banMsg(bo), ban: banPub(bo) }); }
    // Index sicherstellen (Konto <-> Freundes-Code)
    const ix = await idxUpdate(me.fid, o => { if (o.u === n && o.name === me.name) return false; if (o.u && o.u !== n) return false; o.u = n; o.name = me.name; o.av = me.av; });
    if (ix.u !== n) return send(res, 409, { err: 'fidtaken', msg: 'Dieser Freundes-Code gehört schon zu einem anderen Konto.' });
    const meP = { fid: me.fid, u: n, name: me.name, av: me.av };

    if (p === '/api/push/sub' && req.method === 'POST') {
      const b = await readJSON(req, 8192), sub = b.sub;
      if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return send(res, 400, { err: 'sub', msg: 'Ungültiges Abo.' });
      await idxUpdate(me.fid, o => { o.subs = [{ endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } }].concat(o.subs.filter(x => x.endpoint !== sub.endpoint)).slice(0, 6); });
      return send(res, 200, { ok: true });
    }
    if (p === '/api/push/unsub' && req.method === 'POST') {
      const b = await readJSON(req, 8192);
      await idxUpdate(me.fid, o => { const l = o.subs.length; o.subs = o.subs.filter(x => x.endpoint !== b.endpoint); return o.subs.length !== l; });
      return send(res, 200, { ok: true });
    }
    if (p === '/api/push/test' && req.method === 'POST') { await pushTo(me.fid, { title: 'Schach', body: 'Benachrichtigungen funktionieren ✓', tag: 'test', url: './#design' }); return send(res, 200, { ok: true }); }


    // ---------- Chat mit Freunden ----------
    if (p === '/api/chats' && req.method === 'GET') {
      const out = [];
      for (const fid of (ix.chats || []).slice(0, 60)) {
        const c = await docLock(chatPath(me.fid, fid), d => loadDoc(d));
        if (!c || !c.msgs.length) continue;
        const ox = await idxGet(fid);
        const rd = (c.read && c.read[me.fid]) || 0;
        out.push({ fid, name: (ox && ox.name) || 'Freund', av: (ox && ox.av) || null, ti: ox && ox.ti != null ? ox.ti : null, last: c.msgs[c.msgs.length - 1], unread: c.msgs.filter(m => m.f !== me.fid && m.ts > rd).length, upd: c.msgs[c.msgs.length - 1].ts });
      }
      out.sort((a, b) => b.upd - a.upd);
      return send(res, 200, { ok: true, chats: out });
    }
    const cm = p.match(/^\/api\/chat\/([A-Z0-9]{8})(\/read|\/edit|\/del)?$/);
    if (cm) {
      const to = cm[1];
      if (to === me.fid) return send(res, 400, { err: 'self', msg: 'Mit dir selbst chatten geht nicht 😄' });
      if (req.method === 'GET') {
        const c = await docLock(chatPath(me.fid, to), d => loadDoc(d));
        const since = +url.searchParams.get('since') || 0;
        const msgs = c ? c.msgs.filter(m => (m.u || m.ts) > since).slice(-150) : [];
        return send(res, 200, { ok: true, msgs, read: c && c.read || {} });
      }
      // Nachricht bearbeiten oder löschen (nur eigene)
      if (req.method === 'POST' && (cm[2] === '/edit' || cm[2] === '/del')) {
        const b = await readJSON(req, 4096), del = cm[2] === '/del', id = String(b.id || '');
        const tx = String(b.tx || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 1000);
        if (!del && !tx) return send(res, 400, { err: 'empty', msg: 'Leere Nachricht.' });
        let out = null, err = null;
        await docLock(chatPath(me.fid, to), async d => {
          const c = await loadDoc(d); const m = c && c.msgs.find(x => x.id === id);
          if (!m) { err = [404, 'gone', 'Die Nachricht gibt es nicht mehr.']; return; }
          if (m.f !== me.fid) { err = [403, 'notmine', 'Du kannst nur deine eigenen Nachrichten ändern.']; return; }
          if (m.del) { err = [400, 'del', 'Die Nachricht wurde schon gelöscht.']; return; }
          const now = Date.now();
          if (del) { m.del = 1; delete m.tx; delete m.g; delete m.re; delete m.ed; }
          else { if (m.k !== 't') { err = [400, 'kind', 'Nur Textnachrichten kann man bearbeiten.']; return; } m.tx = tx; m.ed = now; }
          m.u = now;
          for (const x of c.msgs) if (x.re && x.re.id === id) { if (del) { x.re.del = 1; delete x.re.tx; } else x.re.tx = tx.slice(0, 90); x.u = now; }
          out = m; d.obj = c; saveSoon(d, 1500);
        });
        if (err) return send(res, err[0], { err: err[1], msg: err[2] });
        relayNote(to, { k: 'chatupd', from: me.fid });
        return send(res, 200, { ok: true, msg: out });
      }
      if (req.method === 'POST' && cm[2]) {
        const b = await readJSON(req, 1024);
        let changed = false;
        await docLock(chatPath(me.fid, to), async d => { const c = await loadDoc(d); if (!c) return; c.read = c.read || {}; const ts = Math.min(+b.ts || Date.now(), Date.now()); if ((c.read[me.fid] || 0) < ts) { c.read[me.fid] = ts; changed = true; saveSoon(d, 4000); } });
        if (changed) relayNote(to, { k: 'chatread', from: me.fid });
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST') {
        const b = await readJSON(req, 8192);
        const ox = await idxGet(to);
        if (!ox || !ox.u) return send(res, 404, { err: 'noacct', msg: 'Dein Freund braucht auch ein Konto, damit ihr chatten könnt.' });
        const k = ['t', 'g'].includes(b.k) ? b.k : 't';
        const msg = { id: newId(), f: me.fid, ts: Date.now(), k };
        if (k === 't') { msg.tx = String(b.tx || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 1000); if (!msg.tx) return send(res, 400, { err: 'empty', msg: 'Leere Nachricht.' }); }
        else {
          const g = b.g || {};
          if (typeof g.m !== 'string' || g.m.length > 1200 || !/^[A-Za-z0-9_-]*$/.test(g.m)) return send(res, 400, { err: 'game', msg: 'Ungültige Partie.' });
          msg.g = { w: String(g.w || 'Weiß').slice(0, 24), b: String(g.b || 'Schwarz').slice(0, 24), m: g.m, fb: /^[.pnbrqkPNBRQK]{64}$/.test(g.fb || '') ? g.fb : null,
            o: g.o && typeof g.o === 'object' ? { t: String(g.o.t || '').slice(0, 40), w: g.o.w === 'w' || g.o.w === 'b' ? g.o.w : null, why: String(g.o.why || '').slice(0, 60) } : null, n: Math.min(999, +g.n || 0) };
        }
        let first = false;
        await docLock(chatPath(me.fid, to), async d => {
          const c = (await loadDoc(d)) || { a: [me.fid, to].sort()[0], b: [me.fid, to].sort()[1], msgs: [], read: {} };
          if (!c.msgs.length) first = true;
          if (b.re) { const r = c.msgs.find(x => x.id === String(b.re)); if (r) msg.re = r.del ? { id: r.id, f: r.f, del: 1 } : { id: r.id, f: r.f, k: r.k, tx: r.k === 't' ? String(r.tx || '').slice(0, 90) : null }; }
          c.msgs.push(msg); if (c.msgs.length > 400) c.msgs = c.msgs.slice(-400);
          c.read = c.read || {}; c.read[me.fid] = msg.ts;
          d.obj = c; saveSoon(d, first ? 300 : 2500);
        });
        if (first || !(ix.chats || []).includes(to)) {
          await idxUpdate(me.fid, o => { o.chats = [to].concat((o.chats || []).filter(x => x !== to)).slice(0, 100); });
          await idxUpdate(to, o => { if ((o.chats || [])[0] === me.fid) return false; o.chats = [me.fid].concat((o.chats || []).filter(x => x !== me.fid)).slice(0, 100); });
        }
        relayNote(to, { k: 'chat', from: me.fid });
        if (!clients.has(to)) pushOnce(to, 'chat' + me.fid, 90000, { title: me.name, body: k === 't' ? msg.tx.slice(0, 120) : 'hat dir eine Partie geschickt ♟️', tag: 'chat-' + me.fid, url: './#chat/' + me.fid });
        return send(res, 200, { ok: true, msg });
      }
    }
    if (p === '/api/fern' && req.method === 'GET') {
      const list = [];
      for (const id of ix.games.slice(0, 120)) { const g = await docLock(gamePath(id), d => loadDoc(d)); if (g) list.push(gameSummary(g, me.fid)); }
      const trns = [];
      for (const id of ix.trns.slice(0, 30)) { const t = await docLock(trnPath(id), d => loadDoc(d)); if (t) trns.push({ id: t.id, name: t.name, players: t.players, created: t.created, done: t.done || false }); }
      return send(res, 200, { ok: true, me: me.fid, games: list, trns });
    }
    if (p === '/api/fern/new' && req.method === 'POST') {
      const b = await readJSON(req, 4096), to = String(b.to || '').toUpperCase();
      if (!ID_RE.test(to) || to === me.fid) return send(res, 400, { err: 'to', msg: 'Ungültiger Freundes-Code.' });
      const ox = await idxGet(to);
      if (!ox || !ox.u) return send(res, 404, { err: 'noacct', msg: 'Dein Freund braucht auch ein Konto (Einstellungen → Konto), damit ihr Fernschach spielen könnt.' });
      const mine = ix.games.length;
      if (mine >= 300) return send(res, 413, { err: 'full', msg: 'Du hast schon sehr viele Fernpartien.' });
      const days = [1, 3, 7].includes(+b.days) ? +b.days : 3;
      const col = b.col === 'w' || b.col === 'b' ? b.col : (Math.random() < .5 ? 'w' : 'b');
      const opp = { fid: to, u: ox.u, name: ox.name || 'Freund', av: ox.av || null };
      const g = await createGame(col === 'w' ? meP : opp, col === 'w' ? opp : meP, days);
      relayNote(to, { k: 'fern', gid: g.id, why: 'new' });
      pushOnce(to, 'new' + g.id, 0, { title: me.name + ' fordert dich zu einer Fernpartie heraus', body: 'Du spielst ' + (col === 'w' ? 'Schwarz' : 'Weiß') + '. Tippe, um die Partie zu öffnen.', tag: 'fern-' + g.id, url: './#fern/' + g.id });
      return send(res, 200, { ok: true, game: gameSummary(g, me.fid) });
    }
    const gm = p.match(/^\/api\/fern\/([a-z0-9]{10})(\/(move|act))?$/);
    if (gm) {
      const id = gm[1];
      return docLock(gamePath(id), async d => {
        const g = await loadDoc(d);
        if (!g || (g.w.fid !== me.fid && g.b.fid !== me.fid)) return send(res, 404, { err: 'none', msg: 'Partie nicht gefunden.' });
        const my = g.w.fid === me.fid ? 'w' : 'b', opp = my === 'w' ? g.b : g.w;
        if (req.method === 'GET') return send(res, 200, { ok: true, game: Object.assign(gameSummary(g, me.fid), { moves: g.moves }) });
        if (g.over) return send(res, 409, { err: 'over', msg: 'Die Partie ist schon vorbei.', game: Object.assign(gameSummary(g, me.fid), { moves: g.moves }) });
        const b = await readJSON(req, 8192);
        const sq = x => Number.isInteger(x) && x >= 0 && x < 64;
        let note = null;
        if (gm[3] === 'move') {
          const turn = g.moves.length % 2 ? 'b' : 'w';
          if (turn !== my) return send(res, 409, { err: 'turn', msg: 'Du bist nicht am Zug.', game: Object.assign(gameSummary(g, me.fid), { moves: g.moves }) });
          if (b.ply !== g.moves.length + 1 || !sq(b.f) || !sq(b.t)) return send(res, 409, { err: 'ply', msg: 'Die Partie hat sich geändert.', game: Object.assign(gameSummary(g, me.fid), { moves: g.moves }) });
          g.moves.push({ f: b.f, t: b.t, p: /^[qrbn]$/.test(b.p || '') ? b.p : null, s: String(b.s || '').slice(0, 10), ts: Date.now() });
          if (typeof b.b === 'string' && /^[.pnbrqkPNBRQK]{64}$/.test(b.b)) g.lb = b.b;
          g.draw = null;
          if (b.over && typeof b.over === 'object') {
            const ov = { t: String(b.over.t || '').slice(0, 40), w: b.over.w === my ? my : null, why: String(b.over.why || '').slice(0, 60) };
            if (ov.t === 'Schachmatt' && ov.w !== my) ov.w = my;
            g.over = ov;
          }
          note = { title: me.name + ' hat gezogen' + (b.s ? ': ' + String(b.s).slice(0, 10) : ''), body: g.over ? (g.over.w ? 'Die Partie ist vorbei – ' + g.over.t + '.' : 'Die Partie endet remis.') : 'Du bist am Zug.' };
        } else {
          const a = b.a;
          if (a === 'resign') { g.over = { t: me.name + ' hat aufgegeben', w: my === 'w' ? 'b' : 'w', why: '' }; note = { title: me.name + ' hat aufgegeben', body: 'Du gewinnst die Fernpartie! 🎉' }; }
          else if (a === 'draw?') { g.draw = my; note = { title: me.name + ' bietet Remis an', body: 'Tippe, um die Partie zu öffnen.' }; }
          else if (a === 'draw!' && g.draw && g.draw !== my) { g.over = { t: 'Remis', w: null, why: 'Remis vereinbart' }; g.draw = null; note = { title: me.name + ' nimmt das Remis an', body: 'Die Fernpartie endet remis.' }; }
          else if (a === 'draw-' && g.draw && g.draw !== my) { g.draw = null; }
          else return send(res, 400, { err: 'act', msg: 'Unbekannte Aktion.' });
        }
        g.upd = Date.now();
        d.dirty = true; await writeDoc(d, 'Fernpartie ' + id);
        if (g.trn && g.over) docLock(trnPath(g.trn), async td => { const t = await loadDoc(td); if (!t) return; const all = []; for (const x of t.games) { const gg = x === g.id ? g : await docLock(gamePath(x), dd => loadDoc(dd)); all.push(gg); } if (all.every(z => z && z.over) && !t.done) { t.done = Date.now(); td.dirty = true; await writeDoc(td, 'Turnier fertig'); } }).catch(() => {});
        relayNote(opp.fid, { k: 'fern', gid: id, why: gm[3] || 'act' });
        if (note) { note.tag = 'fern-' + id; note.url = './#fern/' + id; pushTo(opp.fid, note); }
        send(res, 200, { ok: true, game: Object.assign(gameSummary(g, me.fid), { moves: g.moves }) });
      });
    }
    if (p === '/api/trn/new' && req.method === 'POST') {
      const b = await readJSON(req, 8192);
      const fids = [...new Set((Array.isArray(b.fids) ? b.fids : []).map(x => String(x).toUpperCase()).filter(x => ID_RE.test(x) && x !== me.fid))].slice(0, 7);
      if (fids.length < 2) return send(res, 400, { err: 'few', msg: 'Ein Turnier braucht mindestens 3 Spieler (du + 2 Freunde).' });
      const players = [meP];
      for (const f of fids) { const ox = await idxGet(f); if (!ox || !ox.u) return send(res, 404, { err: 'noacct', msg: (ox && ox.name || 'Ein Freund') + ' hat noch kein Konto. Alle Spieler brauchen ein Konto.' }); players.push({ fid: f, u: ox.u, name: ox.name || 'Freund', av: ox.av || null }); }
      const days = [1, 3, 7].includes(+b.days) ? +b.days : 3;
      const id = newId(), name = String(b.name || '').trim().slice(0, 40) || ('Turnier von ' + me.name);
      const t = { id, name, by: me.fid, players: players.map(x => ({ fid: x.fid, name: x.name, av: x.av })), games: [], created: Date.now(), days, done: false };
      // Jeder gegen jeden, Farben abwechselnd
      for (let i = 0; i < players.length; i++) for (let j = i + 1; j < players.length; j++) {
        const sw = (i + j) % 2 === 1;
        const g = await createGame(sw ? players[j] : players[i], sw ? players[i] : players[j], days, id, true);
        t.games.push(g.id); (players[i].g = players[i].g || []).push(g.id); (players[j].g = players[j].g || []).push(g.id);
      }
      await docLock(trnPath(id), async d => { d.obj = t; d.loaded = true; d.dirty = true; await writeDoc(d, 'Turnier ' + id); });
      for (const pl of players) {
        await idxUpdate(pl.fid, o => { o.trns = [id].concat(o.trns.filter(x => x !== id)).slice(0, 50); o.games = (pl.g || []).concat(o.games.filter(x => !(pl.g || []).includes(x))).slice(0, 300); });
        if (pl.fid !== me.fid) { relayNote(pl.fid, { k: 'fern', trn: id, why: 'trn' }); pushTo(pl.fid, { title: 'Neues Turnier: ' + name, body: me.name + ' hat dich eingeladen. ' + (players.length - 1) + ' Partien warten auf dich.', tag: 'trn-' + id, url: './#trn/' + id }); }
      }
      return send(res, 200, { ok: true, trn: t });
    }
    const tm = p.match(/^\/api\/trn\/([a-z0-9]{10})$/);
    if (tm && req.method === 'GET') {
      const t = await docLock(trnPath(tm[1]), d => loadDoc(d));
      if (!t || !t.players.some(x => x.fid === me.fid)) return send(res, 404, { err: 'none', msg: 'Turnier nicht gefunden.' });
      const games = [];
      for (const id of t.games) { const g = await docLock(gamePath(id), d => loadDoc(d)); if (g) games.push(gameSummary(g, g.w.fid === me.fid || g.b.fid === me.fid ? me.fid : g.w.fid)); }
      return send(res, 200, { ok: true, trn: t, games });
    }
    return send(res, 404, { err: 'none', msg: 'Unbekannte Adresse.' });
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
        u.dirty = true; await writeNow(u);
        send(res, 200, { ok: true });
      });
    }
    if (req.method === 'PATCH') {
      const b = await readJSON(req, 4096);
      return withUser((u, rec) => {
        const s = rec.songs && rec.songs[id];
        if (!s) return send(res, 404, { err: 'none', msg: 'Lied nicht gefunden.' });
        if (typeof b.n === 'string' && b.n.trim()) { s.n = b.n.trim().slice(0, 60); saveSoon(u); }
        send(res, 200, { ok: true });
      });
    }
    if (req.method === 'DELETE') {
      return withUser(async (u, rec) => {
        const s = rec.songs && rec.songs[id];
        if (s) { delete rec.songs[id]; try { await ghDel(songPath(n, id), s.sha, 'Lied gelöscht ' + n + '/' + id); } catch (e) { console.log(e.message); } }
        rec.dels = [id].concat((rec.dels || []).filter(x => x !== id)).slice(0, 500);
        u.dirty = true; await writeNow(u);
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
  if (first) { notify(id, true); seenMark(id); }

  banOf(id).then(b => { if (b && !c.closed) { c.banned = true; sendJSON(c, Object.assign({ t: 'banned' }, banPub(b))); setTimeout(() => closeConn(c), 400); } });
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
  if (!m || typeof m.t !== 'string' || c.banned) return;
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
    else {
      sendJSON(c, { t: 'offline', to, k: m.d && m.d.k });
      const k = m.d && m.d.k, nm = String(m.d && m.d.prof && m.d.prof.name || 'Ein Freund').slice(0, 18);
      if (k === 'inv') pushOnce(to, 'inv' + c.id, 60000, { title: nm + ' will gegen dich spielen', body: 'Öffne die App und fordere ' + nm + ' zurück heraus!', tag: 'inv-' + c.id, url: './#local' });
      else if (k === 'freq') pushOnce(to, 'freq' + c.id, 3600000, { title: nm + ' möchte dein Freund sein', body: 'Öffne die App, um die Anfrage anzunehmen.', tag: 'freq-' + c.id, url: './#local' });
    }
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
  if (!set.size) { clients.delete(c.id); notify(c.id, false); seenMark(c.id); }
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

if (STORE_OK) setTimeout(() => gtLoad().catch(e => console.log('Titel laden:', e.message)), 500);
server.listen(PORT, () => console.log('Schach-Server läuft auf Port ' + PORT + (STORE_OK ? ' · Konten-Speicher: ' + GH_REPO : ' · Konten: noch nicht eingerichtet')));
