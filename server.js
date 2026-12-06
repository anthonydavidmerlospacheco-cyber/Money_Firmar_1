'use strict';
/* Money Firmar - servidor multijugador
   - Sirve los archivos de /public
   - API de salas / partidas guardadas (HTTP)
   - Tiempo real: dinero compartido, camas y jugadores (WebSocket en /ws) */
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const Z = require('./zombies');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
const WORLDS = ['Mundo Normal', 'Mundo Navideño', 'Mundo Phonk'];
const PUBLIC_ROOMS = [
  { id: 'publico-normal', sn: 'Sala pública', w: 'Mundo Normal' },
  { id: 'publico-navidad', sn: 'Sala pública', w: 'Mundo Navideño' },
  { id: 'publico-phonk', sn: 'Sala pública', w: 'Mundo Phonk' },
  // Minijuegos (parkour): salas públicas fijas, ocultas de la lista de servidores
  { id: 'publico-parkour-torre', sn: 'Parkour · Torre Espiral', w: 'Minijuegos' },
  { id: 'publico-parkour-nubes', sn: 'Parkour · Nubes Locas', w: 'Minijuegos' },
  { id: 'publico-parkour-neon', sn: 'Parkour · Circuito Neón', w: 'Minijuegos' },
  // Minijuego de zombis (oleadas): sala propia, no comparte nada con los mundos
  { id: 'publico-zombies', sn: 'Zombies · Oleadas', w: 'Minijuegos' }
];

/* ---------- base de datos en archivo ---------- */
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'db.json');
let db = { rooms: {}, saves: {} }, dirty = false;
try { const j = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); if (j && j.rooms) db = { rooms: j.rooms, saves: j.saves || {} }; } catch (e) {}
PUBLIC_ROOMS.forEach(p => {
  if (!db.rooms[p.id]) db.rooms[p.id] = { id: p.id, sn: p.sn, w: p.w, max: 20, pv: 'Público', cc: '', owner: '', money: null, created: Date.now(), t: Date.now() };
});
function saveDb() {
  if (!dirty) return;
  dirty = false;
  try { fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DB_FILE + '.tmp', DB_FILE); }
  catch (e) { console.error('No se pudo guardar:', e.message); dirty = true; }
}
setInterval(saveDb, 5000);

/* ---------- estado en vivo ---------- */
const live = new Map(); // roomId -> Map(playerId -> player)
const liveCoins = new Map(); // roomId -> { n, m: Map(gid -> {ty,x,z}) }
const MAX_COINS = 120;
const coinsOf = id => { let c = liveCoins.get(id); if (!c) { c = { n: 0, m: new Map() }; liveCoins.set(id, c); } return c; };
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const liveCount = id => (live.get(id) ? live.get(id).size : 0);
function send(ws, m) { if (ws.readyState === 1) ws.send(JSON.stringify(m)); }
function bcast(roomId, m, exceptId) {
  const r = live.get(roomId); if (!r) return;
  const s = JSON.stringify(m);
  r.forEach(p => { if (p.id !== exceptId && p.ws.readyState === 1) p.ws.send(s); });
}
function rosterOf(roomId) {
  const r = live.get(roomId); if (!r) return [];
  return [...r.values()].map(p => ({ id: p.id, name: p.name, slot: p.slot, x: p.x, y: p.y, z: p.z, r: p.r, s: p.s, c: p.c, ap: p.ap }));
}
function roomPublic(r) {
  return { id: r.id, sn: r.sn, w: r.w, max: r.max, pv: r.pv, count: liveCount(r.id) };
}
function cleanAp(a) {
  a = a || {};
  return { sh: (+a.sh >>> 0) & 0xffffff, cr: a.cr ? 1 : 0, sd: a.sd ? 1 : 0, cp: a.cp ? 1 : 0 };
}
function authOk(room, cc) { return room && (room.pv !== 'Privado' || String(cc || '') === room.cc); }

/* ---------- HTTP ---------- */
function readBody(req, limit) {
  return new Promise((ok, no) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > limit) { no(new Error('big')); req.destroy(); } else ch.push(c); });
    req.on('end', () => ok(Buffer.concat(ch).toString('utf8')));
    req.on('error', no);
  });
}
function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(b);
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav' };
const gzCache = new Map();
function serveStatic(req, res, pathname) {
  let p = decodeURIComponent(pathname);
  if (p === '/' || p === '') p = '/Menu.html';
  const file = path.normalize(path.join(PUB, p));
  if (file.indexOf(PUB + path.sep) !== 0) { res.writeHead(403); return res.end('403'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('No encontrado'); }
    const ext = path.extname(file).toLowerCase();
    const etag = 'W/"' + st.size + '-' + Math.floor(st.mtimeMs) + '"';
    const h = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'ETag': etag, 'Cache-Control': 'no-cache' };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, h); return res.end(); }
    const wantGz = /\bgzip\b/.test(req.headers['accept-encoding'] || '') && /\.(html|js|css|json|svg)$/.test(ext);
    if (!wantGz) { res.writeHead(200, Object.assign({ 'Content-Length': st.size }, h)); return fs.createReadStream(file).pipe(res); }
    const c = gzCache.get(file);
    const done = buf => { res.writeHead(200, Object.assign({ 'Content-Encoding': 'gzip', 'Content-Length': buf.length, 'Vary': 'Accept-Encoding' }, h)); res.end(buf); };
    if (c && c.etag === etag) return done(c.buf);
    fs.readFile(file, (e2, data) => {
      if (e2) { res.writeHead(500); return res.end('error'); }
      zlib.gzip(data, { level: 6 }, (e3, buf) => {
        if (e3) { res.writeHead(500); return res.end('error'); }
        gzCache.set(file, { etag, buf }); done(buf);
      });
    });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), pn = u.pathname, q = u.searchParams;
    if (pn === '/health') return json(res, 200, { ok: true });

    if (pn === '/api/rooms' && req.method === 'GET') {
      return json(res, 200, { rooms: Object.values(db.rooms).map(roomPublic) });
    }
    if (pn === '/api/rooms' && req.method === 'POST') {
      const b = JSON.parse(await readBody(req, 4096) || '{}');
      const sn = clean(b.sn, 30), w = WORLDS.includes(b.w) ? b.w : null;
      const max = Math.max(1, Math.min(20, parseInt(b.max, 10) || 10));
      const pv = b.pv === 'Privado' ? 'Privado' : 'Público', cc = clean(b.cc, 20);
      if (!sn || !w || (pv === 'Privado' && !cc)) return json(res, 400, { error: 'datos' });
      const ids = Object.keys(db.rooms);
      if (ids.length >= 300) return json(res, 503, { error: 'lleno' });
      const id = crypto.randomBytes(4).toString('hex'), owner = crypto.randomBytes(12).toString('hex');
      db.rooms[id] = { id, sn, w, max, pv, cc: pv === 'Privado' ? cc : '', owner, money: null, created: Date.now(), t: Date.now() };
      dirty = true;
      return json(res, 200, { id, owner });
    }
    let m = pn.match(/^\/api\/rooms\/([a-z0-9-]+)$/);
    if (m && req.method === 'DELETE') {
      const r = db.rooms[m[1]];
      if (!r) return json(res, 404, { error: 'noroom' });
      if (!r.owner || q.get('key') !== r.owner) return json(res, 403, { error: 'owner' });
      const lr = live.get(r.id);
      if (lr) lr.forEach(p => { send(p.ws, { t: 'err', code: 'deleted' }); p.ws.close(); });
      delete db.rooms[r.id]; delete db.saves[r.id]; liveCoins.delete(r.id); dirty = true;
      return json(res, 200, { ok: true });
    }
    if (pn === '/api/saves' && req.method === 'GET') {
      const out = [];
      Object.keys(db.saves).forEach(id => {
        const r = db.rooms[id], s = db.saves[id];
        const names = Object.keys(s || {});
        if (!r || !names.length) return;
        out.push({ room: id, sn: r.sn, w: r.w, max: r.max, pv: r.pv, names, t: Math.max.apply(null, names.map(n => s[n].t || 0)) });
      });
      return json(res, 200, { saves: out });
    }
    if (pn === '/api/save') {
      const room = db.rooms[q.get('room')], name = clean(q.get('name'), 14);
      if (!room) return json(res, 404, { error: 'noroom' });
      if (!authOk(room, q.get('cc'))) return json(res, 403, { error: 'code' });
      if (!name) return json(res, 400, { error: 'name' });
      if (req.method === 'GET') {
        const e = (db.saves[room.id] || {})[name];
        return json(res, 200, { blob: e ? e.blob : null });
      }
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req, 600 * 1024) || '{}');
        if (!b || typeof b !== 'object') return json(res, 400, { error: 'blob' });
        const blob = {};
        Object.keys(b).slice(0, 40).forEach(k => { if (typeof b[k] === 'string') blob[clean(k, 40)] = b[k]; });
        if (!db.saves[room.id]) db.saves[room.id] = {};
        if (Object.keys(db.saves[room.id]).length >= 40 && !db.saves[room.id][name]) return json(res, 503, { error: 'lleno' });
        db.saves[room.id][name] = { blob, t: Date.now() };
        room.t = Date.now(); dirty = true;
        return json(res, 200, { ok: true });
      }
    }
    if (pn.indexOf('/api/') === 0) return json(res, 404, { error: 'nf' });
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(req, res, pn);
  } catch (e) {
    try { json(res, 400, { error: 'bad' }); } catch (_) {}
  }
});

/* ---------- WebSocket ---------- */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 24 * 1024 });
let nextId = 1;
wss.on('connection', ws => {
  ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
  let me = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hello') {
      if (me) return;
      const room = db.rooms[clean(m.room, 40)], name = clean(m.name, 14) || 'Jugador';
      if (!room) { send(ws, { t: 'err', code: 'noroom' }); return ws.close(); }
      if (!authOk(room, m.cc)) { send(ws, { t: 'err', code: 'code' }); return ws.close(); }
      let lr = live.get(room.id); if (!lr) { lr = new Map(); live.set(room.id, lr); }
      lr.forEach(p => { if (p.name.toLowerCase() === name.toLowerCase()) { send(p.ws, { t: 'err', code: 'dup' }); lr.delete(p.id); p.ws.close(); } });
      if (lr.size >= room.max) { send(ws, { t: 'err', code: 'full' }); return ws.close(); }
      const used = new Set([...lr.values()].map(p => p.slot)); let slot = 0; while (used.has(slot)) slot++;
      if (room.money == null) room.money = isFinite(+m.money) ? +m.money : 0;
      me = { id: 'p' + (nextId++), name, slot, ws, room: room.id, x: 0, y: 0, z: 0, r: 0, s: 2, c: 0, ap: cleanAp(m.ap), dirty: false, bucket: 300, bt: Date.now() };
      lr.set(me.id, me); dirty = true; room.t = Date.now();
      const cs = coinsOf(room.id), coins = [];
      cs.m.forEach((c, g) => coins.push({ g, ty: c.ty, x: c.x, z: c.z }));
      send(ws, { t: 'welcome', id: me.id, slot, money: room.money, max: room.max, sn: room.sn, players: rosterOf(room.id), coins });
      bcast(room.id, { t: 'roster', p: rosterOf(room.id) }, me.id);
      if (Z.isRoom(room.id)) Z.join(me);
      return;
    }
    if (!me) return;
    if (me.zg && typeof m.t === 'string' && m.t.charAt(0) === 'z' && Z.handle(me, m)) return;
    const room = db.rooms[me.room]; if (!room) return;
    if (m.t === 'd') {
      const d = +m.d; if (!isFinite(d) || Math.abs(d) > 1e13) return;
      room.money = (room.money || 0) + d; dirty = true;
      bcast(me.room, { t: 'd', d }, me.id);
    } else if (m.t === 'p') {
      const f = v => (isFinite(+v) ? Math.max(-1000, Math.min(1000, +v)) : 0);
      me.x = f(m.x); me.y = f(m.y); me.z = f(m.z); me.r = f(m.r); me.s = m.s | 0; me.c = m.c ? 1 : 0; me.dirty = true;
    } else if (m.t === 'ap') {
      me.ap = cleanAp(m.ap);
      bcast(me.room, { t: 'roster', p: rosterOf(me.room) });
    } else if (m.t === 'mg') { // minijuegos: avisos de meta, etc. (máx. 1 cada 400 ms)
      const now = Date.now(); if (now - (me.mgT || 0) < 400) return; me.mgT = now;
      bcast(me.room, { t: 'mg', id: me.id, name: me.name, k: clean(m.k, 12), c: clean(m.c, 12), v: isFinite(+m.v) ? Math.max(0, Math.min(1e7, +m.v)) : 0 }, me.id);
    } else if (m.t === 'spawn' || m.t === 'take' || m.t === 'th') {
      const now = Date.now();
      me.bucket = Math.min(300, me.bucket + (now - me.bt) * 0.3); me.bt = now; // limite de mensajes
      if (me.bucket < 1) return;
      me.bucket -= 1;
      const cs = coinsOf(me.room);
      if (m.t === 'spawn') {
        const ty = clean(m.ty, 6), f = v => (isFinite(+v) ? Math.max(-300, Math.min(300, +v)) : 0);
        if (!ty || cs.m.size >= MAX_COINS) return;
        const g = ++cs.n, c = { ty, x: f(m.x), z: f(m.z) };
        cs.m.set(g, c);
        bcast(me.room, { t: 'coin', g, ty: c.ty, x: c.x, z: c.z });
      } else if (m.t === 'take') {
        const g = +m.g;
        if (cs.m.has(g)) { cs.m.delete(g); bcast(me.room, { t: 'gone', g }, me.id); }
        else send(ws, { t: 'deny', g });
      } else if (Array.isArray(m.a)) {
        const a = m.a.slice(0, 12).filter(x => Array.isArray(x) && x.length === 15);
        if (a.length) bcast(me.room, { t: 'th', id: me.id, a }, me.id);
      }
    }
  });
  ws.on('close', () => {
    if (!me) return;
    const lr = live.get(me.room);
    if (lr && lr.get(me.id) === me) {
      Z.leave(me);
      lr.delete(me.id);
      if (lr.size === 0) { live.delete(me.room); liveCoins.delete(me.room); } else bcast(me.room, { t: 'roster', p: rosterOf(me.room) });
    }
  });
  ws.on('error', () => {});
});
Z.init({ live, bcast, send });
setInterval(() => { // posiciones de todos, 10 veces por segundo
  live.forEach((lr, id) => {
    const arr = [];
    lr.forEach(p => { if (p.dirty) { p.dirty = false; arr.push([p.id, p.x, p.y, p.z, p.r, p.s, p.c]); } });
    if (arr.length) bcast(id, { t: 'p', p: arr });
  });
}, 100);
setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; ws.ping(); });
}, 25000);
setInterval(() => { // limpia salas vacías sin partidas guardadas, de más de 1 hora
  const now = Date.now();
  Object.keys(db.rooms).forEach(id => {
    const r = db.rooms[id];
    if (r.owner && !liveCount(id) && !(db.saves[id] && Object.keys(db.saves[id]).length) && now - r.t > 3600000) { delete db.rooms[id]; dirty = true; }
  });
}, 600000);

function bye() { saveDb(); process.exit(0); }
process.on('SIGTERM', bye); process.on('SIGINT', bye);
server.listen(PORT, '0.0.0.0', () => console.log('Money Firmar escuchando en el puerto ' + PORT + ' · datos en ' + DATA_DIR));
