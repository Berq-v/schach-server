// Schach-Server: verbindet Freunde miteinander (Freundesliste, Einladungen, Züge, Chat).
// Er speichert nichts dauerhaft – er leitet nur Nachrichten zwischen Spielern weiter, die gerade online sind.
// Keine zusätzlichen Pakete nötig: läuft mit reinem Node.js (Version 18 oder neuer).
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 9100;
const MAX_MSG = 128 * 1024;          // größte erlaubte Nachricht (128 KB, reicht für Profilbilder)
const ID_RE = /^[A-Z0-9]{8}$/;        // Freundes-Codes: 8 Zeichen

const clients = new Map();   // Code -> Verbindung
const watchers = new Map();  // Code -> Set von Codes, die wissen wollen, ob er online ist

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url.startsWith('/wake') || req.url.startsWith('/health')) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, online: clients.size }));
    return;
  }
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end('Schach-Server läuft ✓  (' + clients.size + ' Spieler online)');
});

// ---------- WebSocket (RFC 6455), ohne Zusatzpakete ----------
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

  const c = { id, sock, buf: Buffer.alloc(0), frags: [], closed: false, watch: new Set(), alive: true, n: 0, t0: Date.now() };
  const old = clients.get(id);
  if (old) closeConn(old);           // gleiches Gerät/Code neu verbunden -> alte Verbindung schließen
  clients.set(id, c);
  notify(id, true);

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
function handle(c, m) {
  if (!m || typeof m.t !== 'string') return;
  // einfacher Schutz gegen Überflutung: höchstens 60 Nachrichten pro 10 Sekunden
  const now = Date.now();
  if (now - c.t0 > 10000) { c.t0 = now; c.n = 0; }
  if (++c.n > 60) return;

  if (m.t === 'ping') { sendJSON(c, { t: 'pong' }); return; }

  if (m.t === 'watch' && Array.isArray(m.ids)) {
    for (const w of c.watch) { const s = watchers.get(w); if (s) { s.delete(c.id); if (!s.size) watchers.delete(w); } }
    c.watch = new Set(m.ids.map(x => String(x).toUpperCase()).filter(x => ID_RE.test(x) && x !== c.id).slice(0, 200));
    const on = [];
    for (const w of c.watch) {
      if (!watchers.has(w)) watchers.set(w, new Set());
      watchers.get(w).add(c.id);
      if (clients.has(w)) on.push(w);
    }
    sendJSON(c, { t: 'presence', on });
    return;
  }

  if (m.t === 'send') {
    const to = String(m.to || '').toUpperCase();
    if (!ID_RE.test(to) || to === c.id) return;
    const target = clients.get(to);
    if (target) sendJSON(target, { t: 'msg', from: c.id, d: m.d });
    else sendJSON(c, { t: 'offline', to, k: m.d && m.d.k });
  }
}

function notify(id, on) {
  const s = watchers.get(id);
  if (!s) return;
  for (const w of s) { const c = clients.get(w); if (c) sendJSON(c, { t: 'pres', id, on }); }
}
function gone(c) {
  if (clients.get(c.id) !== c) return;
  clients.delete(c.id);
  for (const w of c.watch) { const s = watchers.get(w); if (s) { s.delete(c.id); if (!s.size) watchers.delete(w); } }
  notify(c.id, false);
}

// tote Verbindungen aufräumen
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) { closeConn(c); continue; }
    c.alive = false;
    try { c.sock.write(frame(9, Buffer.alloc(0))); } catch (e) {}
  }
}, 30000);

server.listen(PORT, () => console.log('Schach-Server läuft auf Port ' + PORT));
