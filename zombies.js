'use strict';
/* Minijuego "Zombies" - oleadas cooperativas (servidor autoritativo).
   Aparte de los mundos: no comparte dinero ni partidas guardadas con nada.
   - El servidor mueve a los zombies, valida disparos, daño, oleadas y jefe.
   - Los clientes solo envían: posición (mensaje 'p' normal), 'zshoot', 'zreload', 'zequip', 'zbuy'. */
const ROOM_PREFIX = 'publico-zombies';
const ARENA = 54;          // la arena es un cuadrado de ±54 m
const CAP = 28;            // máximo de zombies vivos a la vez (rendimiento)
const DT = 0.05;           // 20 ticks por segundo

const W = [
  { n: 'Pistola',       k: 0,   dmg: 22,  rate: 3.5, pel: 1, spr: .010, mag: 12,  res: -1,  rng: 90,  auto: 0, rl: 1.0, d: 'El arma más básica, pero confiable.' },
  { n: 'Rifle',         k: 40,  dmg: 26,  rate: 8,   pel: 1, spr: .020, mag: 30,  res: 120, rng: 100, auto: 1, rl: 1.6, d: 'Buena cadencia y buen daño a media distancia.' },
  { n: 'Escopeta',      k: 100, dmg: 12,  rate: 1.3, pel: 8, spr: .090, mag: 8,   res: 64,  rng: 32,  auto: 0, rl: 2.2, d: 'Devastadora de cerca: 8 perdigones por disparo.' },
  { n: 'Minigun',       k: 150, dmg: 13,  rate: 20,  pel: 1, spr: .045, mag: 150, res: 300, rng: 80,  auto: 1, rl: 3.2, d: 'Una lluvia de balas para frenar la horda.' },
  { n: 'SMG',           k: 200, dmg: 15,  rate: 13,  pel: 1, spr: .035, mag: 40,  res: 200, rng: 70,  auto: 1, rl: 1.5, d: 'Ligera y rápida, ideal para moverte.' },
  { n: 'Francotirador', k: 250, dmg: 160, rate: .9,  pel: 1, spr: 0,    mag: 5,   res: 30,  rng: 200, auto: 0, rl: 2.4, d: 'Un disparo letal a cualquier distancia.' },
  { n: 'Lanzacohetes',  k: 300, dmg: 140, rate: .8,  pel: 1, spr: .004, mag: 4,   res: 20,  rng: 120, auto: 0, rl: 2.8, ex: 6, d: 'Explosión en área que arrasa grupos.' },
  { n: 'Arma Láser',    k: 350, dmg: 24,  rate: 14,  pel: 1, spr: 0,    mag: 100, res: 400, rng: 90,  auto: 1, rl: 2.0, pierce: 1, d: 'El rayo atraviesa a todos los zombies.' }
];
// tipos: 0 normal · 1 corredor · 2 tanque · 3 JEFE
const ZT = [
  { hp: 60,   sp: 2.4, dmg: 10, r: .55, h: 2.1, rew: 10 },
  { hp: 40,   sp: 4.4, dmg: 8,  r: .50, h: 2.0, rew: 15 },
  { hp: 260,  sp: 1.7, dmg: 20, r: .85, h: 2.9, rew: 30 },
  { hp: 2600, sp: 2.7, dmg: 32, r: 1.4, h: 5.4, rew: 500 }
];
const COST_AMMO = 60, COST_HEAL = 75, START_MONEY = 250;

const games = new Map();   // roomId -> game
let ctx = null;

const rnd = (a, b) => a + Math.random() * (b - a);
const isRoom = id => typeof id === 'string' && id.indexOf(ROOM_PREFIX) === 0;
const newAmmo = () => W.map(w => ({ m: w.mag, r: w.res }));
function newPlayerState() { return { hp: 100, mo: START_MONEY, k: 0, cur: 0, a: newAmmo(), nf: 0, rl: 0, dead: false, dirty: true }; }
function newGame() { return { w: 0, st: 'wait', cd: 10, q: [], zs: new Map(), nid: 1, ev: [], spT: 0, over: 0, n: 0, prof: new Map() }; }

function rayCyl(o, d, cx, cz, r, h, maxT) {
  let t0 = 0, t1 = maxT;
  const ex = o[0] - cx, ez = o[2] - cz, a = d[0] * d[0] + d[2] * d[2];
  if (a > 1e-9) {
    const b = ex * d[0] + ez * d[2], c = ex * ex + ez * ez - r * r, disc = b * b - a * c;
    if (disc < 0) return -1;
    const s = Math.sqrt(disc);
    t0 = Math.max(t0, (-b - s) / a); t1 = Math.min(t1, (-b + s) / a);
  } else if (ex * ex + ez * ez > r * r) return -1;
  if (Math.abs(d[1]) > 1e-9) {
    let y0 = (0 - o[1]) / d[1], y1 = (h - o[1]) / d[1];
    if (y0 > y1) { const k = y0; y0 = y1; y1 = k; }
    t0 = Math.max(t0, y0); t1 = Math.min(t1, y1);
  } else if (o[1] < 0 || o[1] > h) return -1;
  return t0 <= t1 ? t0 : -1;
}

const playersOf = roomId => { const lr = ctx.live.get(roomId); return lr ? [...lr.values()] : []; };

/* ---------- entrar / salir ---------- */
function join(me) {
  if (!isRoom(me.room)) return;
  let g = games.get(me.room); if (!g) { g = newGame(); games.set(me.room, g); }
  const key = me.name.toLowerCase(), pr = g.prof.get(key);
  me.zg = newPlayerState();
  if (pr && Date.now() - pr.t < 600000) { me.zg.k = pr.k; me.zg.mo = pr.mo; me.zg.a = pr.a; me.zg.cur = pr.cur; }
  g.prof.delete(key);
  me.x = 0; me.y = 0; me.z = 18;
  ctx.send(me.ws, { t: 'zinit', w: W.map(w => ({ n: w.n, k: w.k, dmg: w.dmg, rate: w.rate, pel: w.pel, mag: w.mag, res: w.res, auto: w.auto, rl: w.rl, d: w.d })), ca: COST_AMMO, ch: COST_HEAL, arena: ARENA });
}
function leave(me) {
  if (!me.zg) return;
  const g = games.get(me.room); if (!g) return;
  g.prof.set(me.name.toLowerCase(), { k: me.zg.k, mo: me.zg.mo, a: me.zg.a, cur: me.zg.cur, t: Date.now() });
  if (g.prof.size > 60) g.prof.delete(g.prof.keys().next().value);
}

/* ---------- mensajes ---------- */
function startReload(me) {
  const z = me.zg, w = W[z.cur], a = z.a[z.cur], now = Date.now();
  if (z.rl || z.dead || a.m >= w.mag || a.r === 0) return;
  z.rl = now + w.rl * 1000; z.dirty = true;
}
function handle(me, m) {
  if (!me.zg) return false;
  const g = games.get(me.room); if (!g) return false;
  const z = me.zg, now = Date.now();
  if (m.t === 'zshoot') {
    if (z.dead || g.st === 'over' || now < z.nf || z.rl) return true;
    const w = W[z.cur], a = z.a[z.cur];
    if (w.k > z.k) return true;
    if (a.m <= 0) { startReload(me); return true; }
    let dx = +m.dx, dy = +m.dy, dz = +m.dz; const l = Math.hypot(dx, dy, dz);
    if (!(l > .1) || !isFinite(l)) return true;
    dx /= l; dy /= l; dz /= l;
    z.nf = now + 1000 / w.rate * .88; a.m--; z.dirty = true;
    const px = Math.max(-ARENA, Math.min(ARENA, me.x)), pz = Math.max(-ARENA, Math.min(ARENA, me.z));
    const o = [px, 1.5, pz], hitSet = new Set();
    let firstEnd = null;
    for (let p = 0; p < w.pel; p++) {
      let d = [dx, dy, dz];
      if (w.spr) { d = [dx + rnd(-w.spr, w.spr), dy + rnd(-w.spr, w.spr), dz + rnd(-w.spr, w.spr)]; const q = Math.hypot(d[0], d[1], d[2]); d = [d[0] / q, d[1] / q, d[2] / q]; }
      let best = null, bt = w.rng;
      const hits = [];
      g.zs.forEach(zb => {
        const t = rayCyl(o, d, zb.x, zb.z, zb.r, zb.h, w.rng);
        if (t >= 0) { hits.push([t, zb]); if (t < bt) { bt = t; best = zb; } }
      });
      let end;
      if (w.ex) { // cohete: explota en el primer zombi o en el suelo
        let t = bt; if (!best && d[1] < -0.001) t = Math.min(w.rng, -o[1] / d[1]);
        end = [o[0] + d[0] * t, Math.max(0, o[1] + d[1] * t), o[2] + d[2] * t];
        g.ev.push(['x', +end[0].toFixed(1), +end[1].toFixed(1), +end[2].toFixed(1)]);
        [...g.zs.values()].forEach(zb => {
          const dist = Math.hypot(zb.x - end[0], zb.h / 2 - end[1], zb.z - end[2]) - zb.r;
          if (dist < w.ex) { const f = 1 - Math.max(0, dist) / w.ex * .7; hit(g, zb, w.dmg * f, me, false, hitSet); }
        });
      } else if (w.pierce) {
        hits.sort((u, v) => u[0] - v[0]);
        hits.forEach(h => hit(g, h[1], w.dmg, me, false, hitSet));
        end = [o[0] + d[0] * w.rng, o[1] + d[1] * w.rng, o[2] + d[2] * w.rng];
      } else if (best) {
        const hy = o[1] + d[1] * bt, hs = hy > best.h * .78 && w.pel === 1;
        end = [o[0] + d[0] * bt, hy, o[2] + d[2] * bt];
        hit(g, best, w.dmg * (hs ? 1.8 : 1) * (w.pel > 1 && bt > 14 ? .6 : 1), me, hs, hitSet);
      } else {
        const t = d[1] < -0.001 ? Math.min(w.rng, -o[1] / d[1]) : Math.min(w.rng, 60);
        end = [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
      }
      if (!firstEnd) firstEnd = end;
    }
    g.ev.push(['s', me.id, z.cur, +firstEnd[0].toFixed(1), +firstEnd[1].toFixed(1), +firstEnd[2].toFixed(1)]);
    return true;
  }
  if (m.t === 'zstart') { if (g.st === 'wait' && g.cd > 3) g.cd = 3; return true; }
  if (m.t === 'zreload') { startReload(me); return true; }
  if (m.t === 'zequip') {
    const i = m.i | 0;
    if (i >= 0 && i < W.length && W[i].k <= z.k && i !== z.cur) { z.cur = i; z.rl = 0; z.dirty = true; }
    return true;
  }
  if (m.t === 'zbuy') {
    if (m.k === 'ammo' && z.mo >= COST_AMMO) {
      let any = false;
      z.a.forEach((a, i) => { if (W[i].res >= 0 && W[i].k <= z.k && a.r < W[i].res) { a.r = W[i].res; any = true; } });
      if (any) { z.mo -= COST_AMMO; z.dirty = true; }
    } else if (m.k === 'heal' && !z.dead && z.hp < 100 && z.mo >= COST_HEAL) { z.mo -= COST_HEAL; z.hp = 100; z.dirty = true; }
    return true;
  }
  return true;
}

function hit(g, zb, dmg, by, hs, set) {
  if (!g.zs.has(zb.id)) return;
  zb.hp -= dmg;
  if (!set.has(zb.id)) { set.add(zb.id); g.ev.push(['h', by.id, zb.id, hs ? 1 : 0]); }
  if (zb.hp <= 0) {
    g.zs.delete(zb.id);
    by.zg.k++; by.zg.mo += ZT[zb.ty].rew; by.zg.dirty = true;
    g.ev.push(['d', zb.id, +zb.x.toFixed(1), +zb.z.toFixed(1), zb.ty]);
  }
}

/* ---------- oleadas ---------- */
function startWave(g, pl) {
  g.w++; g.st = 'fight'; g.spT = 0;
  const n = 5 * g.w, boss = g.w % 5 === 0, q = [];
  for (let i = 0; i < n; i++) {
    let ty = 0;
    if (g.w >= 3 && Math.random() < Math.min(.35, (g.w - 2) * .08)) ty = 1;
    else if (g.w >= 4 && Math.random() < Math.min(.2, (g.w - 3) * .06)) ty = 2;
    q.push(ty);
  }
  if (boss) q.unshift(3);
  g.q = q;
  g.ev.push(['w', g.w, boss ? 1 : 0]);
}
function spawnZ(g, ty, pl) {
  const np = Math.max(1, pl.filter(p => !p.zg.dead).length), T = ZT[ty], id = g.nid++;
  let x = 0, z = -ARENA + 3;
  if (ty !== 3) {
    for (let k = 0; k < 6; k++) {
      const s = Math.random() * 4 | 0, u = rnd(-ARENA + 3, ARENA - 3);
      x = s === 0 ? u : s === 1 ? u : s === 2 ? -ARENA + 3 : ARENA - 3;
      z = s === 0 ? -ARENA + 3 : s === 1 ? ARENA - 3 : u;
      if (pl.every(p => Math.hypot(p.x - x, p.z - z) > 22)) break;
    }
  }
  let hp = T.hp * (1 + .12 * (g.w - 1)) * (1 + .22 * (np - 1));
  if (ty === 3) hp = T.hp * (g.w / 5) * (1 + .4 * (np - 1));
  g.zs.set(id, { id, ty, x, z, ry: 0, hp, mhp: hp, sp: T.sp * Math.min(1.5, 1 + .03 * (g.w - 1)) * rnd(.92, 1.08), r: T.r, h: T.h, cd: 0, enr: 0, sk: 4, wind: 0 });
}
function killPlayer(g, p) {
  p.zg.hp = 0; p.zg.dead = true; p.zg.rl = 0; p.zg.dirty = true;
  g.ev.push(['k', p.id]);
}
function reviveAll(pl, full) {
  pl.forEach(p => { p.zg.hp = 100; p.zg.dead = false; p.zg.dirty = true; if (full) { p.zg.a = newAmmo(); p.zg.rl = 0; } });
}

function tickGame(roomId, g) {
  const pl = playersOf(roomId); if (!pl.length) { games.delete(roomId); return; }
  g.n++;
  const now = Date.now();
  pl.forEach(p => { // validar zona y recargas
    if (!p.zg) return;
    p.x = Math.max(-ARENA, Math.min(ARENA, p.x)); p.z = Math.max(-ARENA, Math.min(ARENA, p.z));
    if (p.zg.rl && now >= p.zg.rl) {
      const w = W[p.zg.cur], a = p.zg.a[p.zg.cur], need = w.mag - a.m, take = a.r < 0 ? need : Math.min(need, a.r);
      a.m += take; if (a.r >= 0) a.r -= take; p.zg.rl = 0; p.zg.dirty = true;
    }
  });
  const alive = pl.filter(p => p.zg && !p.zg.dead);

  if (g.st === 'wait') {
    g.cd -= DT;
    if (g.cd <= 0 && alive.length) startWave(g, pl);
  } else if (g.st === 'fight') {
    if (!alive.length) { g.st = 'over'; g.over = 7; g.ev.push(['o']); }
    else {
      g.spT -= DT;
      if (g.spT <= 0 && g.q.length && g.zs.size < CAP) { g.spT = Math.max(.25, .7 - g.w * .03); spawnZ(g, g.q.shift(), pl); }
      moveZombies(g, alive);
      if (!g.q.length && !g.zs.size) { // oleada superada
        g.st = 'wait'; g.cd = 15;
        pl.forEach(p => { p.zg.mo += 50 * g.w; });
        reviveAll(pl, false);
        g.ev.push(['c', g.w]);
      }
    }
  } else if (g.st === 'over') {
    g.over -= DT;
    if (g.over <= 0) { g.w = 0; g.zs.clear(); g.q = []; g.st = 'wait'; g.cd = 10; reviveAll(pl, true); g.ev.push(['r']); }
  }

  pl.forEach(p => { if (p.zg && p.zg.dirty) { p.zg.dirty = false; sendMe(p); } });
  if (g.n % 2 === 0) snapshot(roomId, g, pl);
}

function moveZombies(g, alive) {
  const arr = [...g.zs.values()];
  arr.forEach(zb => {
    // objetivo: jugador vivo más cercano
    let tp = null, td = 1e9;
    alive.forEach(p => { const d = Math.hypot(p.x - zb.x, p.z - zb.z); if (d < td) { td = d; tp = p; } });
    if (zb.cd > 0) zb.cd -= DT;
    if (zb.ty === 3) bossLogic(g, zb, alive, td);
    if (!tp) return;
    const dx = tp.x - zb.x, dz = tp.z - zb.z;
    zb.ry = Math.atan2(dx, dz);
    const reach = zb.r + .9;
    if (zb.wind > 0) return; // el jefe está golpeando el suelo
    if (td > reach) {
      const sp = zb.sp * (zb.enr ? 1.4 : 1) * DT;
      zb.x += dx / td * sp; zb.z += dz / td * sp;
    } else if (zb.cd <= 0) {
      zb.cd = zb.ty === 3 ? 1.3 : 1.0;
      tp.zg.hp -= ZT[zb.ty].dmg * (1 + .04 * (g.w - 1)); tp.zg.dirty = true;
      if (tp.zg.hp <= 0) killPlayer(g, tp);
    }
  });
  // separación entre zombies (sin apilarse)
  for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) {
    const a = arr[i], b = arr[j], dx = b.x - a.x, dz = b.z - a.z, m = (a.r + b.r) * .9, d2 = dx * dx + dz * dz;
    if (d2 < m * m && d2 > 1e-6) { const d = Math.sqrt(d2), k = (m - d) * .5 / d; a.x -= dx * k; a.z -= dz * k; b.x += dx * k; b.z += dz * k; }
  }
  arr.forEach(zb => { zb.x = Math.max(-ARENA - 4, Math.min(ARENA + 4, zb.x)); zb.z = Math.max(-ARENA - 4, Math.min(ARENA + 4, zb.z)); });
}

function bossLogic(g, zb, alive, td) {
  if (!zb.enr && zb.hp < zb.mhp * .5) { // furia: más rápido y llama refuerzos
    zb.enr = 1; for (let i = 0; i < 6; i++) g.q.unshift(0);
    g.ev.push(['e', zb.id]);
  }
  if (zb.wind > 0) {
    zb.wind -= DT;
    if (zb.wind <= 0) {
      g.ev.push(['st', +zb.x.toFixed(1), +zb.z.toFixed(1)]);
      alive.forEach(p => { if (Math.hypot(p.x - zb.x, p.z - zb.z) < 9) { p.zg.hp -= 28; p.zg.dirty = true; if (p.zg.hp <= 0) killPlayer(g, p); } });
    }
    return;
  }
  zb.sk -= DT;
  if (zb.sk <= 0 && td < 15) { zb.sk = zb.enr ? 5 : 7.5; zb.wind = 1.0; g.ev.push(['sw', +zb.x.toFixed(1), +zb.z.toFixed(1)]); }
}

function snapshot(roomId, g, pl) {
  const z = [], bb = [];
  g.zs.forEach(zb => z.push([zb.id, zb.ty, +zb.x.toFixed(2), +zb.z.toFixed(2), +zb.ry.toFixed(2), Math.max(1, Math.ceil(zb.hp / zb.mhp * 100))]));
  const p = pl.filter(q => q.zg).map(q => [q.id, Math.ceil(q.zg.hp), q.zg.k, q.zg.cur, q.zg.dead ? 1 : 0]);
  const msg = { t: 'zs', w: g.w, st: g.st, cd: Math.max(0, Math.ceil(g.cd)), rem: g.q.length + g.zs.size, z, p };
  if (g.ev.length) { msg.ev = g.ev; g.ev = []; }
  ctx.bcast(roomId, msg);
}
function sendMe(p) {
  const z = p.zg, now = Date.now();
  ctx.send(p.ws, { t: 'zme', hp: Math.max(0, Math.ceil(z.hp)), mo: z.mo, k: z.k, cur: z.cur, a: z.a.map(a => [a.m, a.r]), rl: z.rl ? Math.max(1, z.rl - now) : 0, dead: z.dead ? 1 : 0 });
}

module.exports = {
  isRoom,
  init(c) { ctx = c; setInterval(() => { games.forEach((g, id) => { try { tickGame(id, g); } catch (e) { console.error('zombies:', e.message); } }); }, DT * 1000); },
  join, leave, handle
};
