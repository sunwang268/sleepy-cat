/*
 * cat-core.js v3 — the shared brain of the sleepy cat.
 *
 * Loaded by the desktop app (Tauri webview) and the browser preview.
 * No DOM or timers: the host calls tick(dt) every frame, feeds input and draws
 * whatever getRenderState() returns. Timings and weights live in cat.json.
 *
 * Alive-ness comes from:
 *  - Mood: energy, annoyance, playfulness drive what it picks next.
 *  - Attention: a sitting cat lazily turns its head toward the cursor / laser dot.
 *  - Surfaces (v3): the tops of other app windows are perches. The cat climbs onto
 *    them, naps draped over them, rides along when a window moves slowly, slips off
 *    when it moves fast or closes, and lands on them when dropped from above.
 *  - Toys (v3): yarn (physics, chasing, bunny kicks), fish (sniffed, usually snubbed),
 *    laser pointer mode, and a cat that comes asking for attention when ignored.
 *
 * Coordinates: host CSS px / points. (x, y) is the point between the cat's feet.
 * Sprites: 192 px cells, feet baseline y=174, anchor (96,174).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CatCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createCat(config, env, options) {
    options = options || {};
    var random = options.random || Math.random;
    var clock = options.hour || function () { return new Date().getHours(); };
    var storage = options.storage || null;
    var clips = config.clips;
    var P = config.personality;
    var M = P.mood, A = P.attention, CL = P.climb, TY = P.toys, LZ = P.laser, SK = P.seek;
    var sheet = config.sheet;

    // ---------- helpers ----------
    function rand(a, b) { return a + (b - a) * random(); }
    function randRange(r) { return rand(r[0], r[1]); }
    function randInt(a, b) { return Math.floor(rand(a, b + 1)); }
    function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
    function chance(p) { return random() < p; }
    function pickWeighted(weights) {
      var total = 0, k;
      for (k in weights) total += Math.max(0, weights[k] || 0);
      if (total <= 0) return null;
      var r = random() * total, last = null;
      for (k in weights) { if (!(weights[k] > 0)) continue; last = k; r -= weights[k]; if (r <= 0) return k; }
      return last;
    }
    function hourIn(h, range) { return range[0] <= range[1] ? h >= range[0] && h < range[1] : h >= range[0] || h < range[1]; }
    function store(key, value) { try { if (storage) storage.set(key, String(value)); } catch (e) { /* no storage */ } }
    function recall(key) { try { return storage ? storage.get(key) : null; } catch (e) { return null; } }

    // ---------- state ----------
    var E = {};
    var cat = { x: 0, y: 0, dir: 1, vx: 0, vy: 0, posture: 'loaf', action: 'loaf', mode: 'auto', justWoke: false, surface: null };
    var mood = { energy: M.startEnergy, annoy: 0, play: 0.3 };
    var now = 0, dt = 16;
    var anim = null, gen = null, lastAction = null;
    var chaseTarget = null, chaseLastMoveAt = 0, chaseLastPoint = null, settlePoint = null;
    var dragOffset = { x: 0, y: 0 }, dragHistory = [];
    var listeners = [];
    var effects = [], nextZ = 0;

    var ptr = null, ptrT = 0, ptrSpeed = 0, ptrMovedAt = -1e9, overSince = null;
    var lastStartle = -1e9, burstArmed = true;
    var LOOK = { up: 0, down: 1, right: 2, left: 3, upRight: 4, upLeft: 5 };
    var look = { col: -1, want: -1, wantSince: 0, react: 400, holdUntil: 0, nextGlance: 0, stareSince: null };

    // Surfaces: windows (top-most first) and the perches computed from them.
    var winList = [], winById = {}, perches = [];
    var shiftX = 0, shiftY = 0;        // accumulated ride movement, so walk targets ride along
    var lastSlip = -1e9, placedUntil = 0, hangX = null;   // hangX: grip point while hanging off a ledge

    // Toys.
    var toys = [], toyId = 1, yarnNovelty = 0, yarnNoveltyAt = 0, pendingToy = null, sniffed = {};
    var wallStart = Date.now();
    var lastEat = Number(recall('sleepycat.lastEat')) || 0;    // wall-clock ms
    if (!lastEat) { lastEat = wallStart; store('sleepycat.lastEat', lastEat); }  // first run: not hungry yet

    // Laser + attention seeking.
    var laserOn = false, pendingSearch = false;
    var lastInteraction = 0, seekAfter = randRange(SK.afterMinutes) * 60000;

    function s(v) { return v * E.scale; }
    function margin() { return s(70); }
    function groundMinX() { return E.left + margin(); }
    function groundMaxX() { return E.right - margin(); }
    function minX() { return cat.surface ? cat.surface.x0 + s(40) : groundMinX(); }
    function maxX() { return cat.surface ? Math.max(cat.surface.x0 + s(40), cat.surface.x1 - s(40)) : groundMaxX(); }
    function clampToFloor(px, py) {
      if (cat.surface) return { x: clamp(px, minX(), maxX()), y: cat.surface.y };
      return { x: clamp(px, groundMinX(), groundMaxX()), y: clamp(py, E.floorMinY, E.floorMaxY) };
    }
    function touch() { lastInteraction = now; seekAfter = randRange(SK.afterMinutes) * 60000; }

    function setEnv(next) {
      E.width = next.width; E.height = next.height;
      E.scale = next.scale || 1;
      E.left = next.left != null ? next.left : 0;
      E.right = next.right != null ? next.right : next.width;
      E.floorMinY = next.floorMinY != null ? next.floorMinY : next.floorY;
      E.floorMaxY = next.floorMaxY != null ? next.floorMaxY : next.floorY;
      E.napSpots = next.napSpots && next.napSpots.length ? next.napSpots : null;
      perches = computePerches(winList);
      if (cat.mode !== 'drag' && !cat.surface && cat.posture !== 'air') {
        var c = clampToFloor(cat.x, cat.y);
        cat.x = c.x; cat.y = c.y;
      }
      for (var i = 0; i < toys.length; i++) if (!toys[i].surface) toys[i].groundY = clamp(toys[i].groundY, E.floorMinY, E.floorMaxY);
    }

    // ---------- animation player ----------
    function baseDuration(def, i) { return def.durations ? def.durations[i] : def.ms; }
    function jittered(def, i) { var j = P.frameJitter || 0; return baseDuration(def, i) * rand(1 - j, 1 + j); }
    function setClip(name, o) {
      o = o || {};
      var def = clips[name];
      if (!def) throw new Error('Unknown clip ' + name);
      var i = o.reverse ? def.frames.length - 1 : 0;
      anim = { name: name, def: def, t: 0, done: false, reverse: !!o.reverse, loop: o.loop != null ? o.loop : def.loop, rate: o.rate || 1, i: i, cur: jittered(def, i) };
    }
    function stepAnim(ms) {
      if (!anim || anim.done) return;
      var def = anim.def, n = def.frames.length, guard = 0;
      anim.t += ms * anim.rate;
      while (anim.t >= anim.cur && guard++ < 64) {
        anim.t -= anim.cur;
        var next = anim.i + (anim.reverse ? -1 : 1);
        if (next >= n || next < 0) {
          if (anim.loop) next = anim.reverse ? n - 1 : 0;
          else { anim.done = true; anim.t = 0; break; }
        }
        anim.i = next;
        anim.cur = jittered(def, next);
      }
    }
    function loopLength(name) { var d = clips[name], t = 0; for (var i = 0; i < d.frames.length; i++) t += baseDuration(d, i); return t; }

    // ---------- primitive steps ----------
    function* play(name, o) { setClip(name, o); while (!anim.done) yield; }
    function* hold(name, ms, o) { setClip(name, o); var end = now + ms; while (now < end) yield; }
    function face(tx) { if (Math.abs(tx - cat.x) > 0.5) cat.dir = tx > cat.x ? 1 : -1; }
    function* moveTo(tx, ty, clipName, speedMul, o) {
      var t = o && o.raw ? { x: clamp(tx, E.left + s(40), E.right - s(40)), y: clamp(ty, E.floorMinY, E.floorMaxY) } : clampToFloor(tx, ty);
      var sx0 = shiftX, sy0 = shiftY;
      face(t.x);
      setClip(clipName, o && o.rate ? { rate: o.rate } : null);
      var speed = s(clips[clipName].speed) * (speedMul || 1);
      if (clipName === 'walk') speed *= 0.8 + 0.3 * mood.energy;
      while (true) {
        var gx = t.x + shiftX - sx0, gy = t.y + shiftY - sy0;   // rides with the window
        var dx = gx - cat.x, dy = gy - cat.y, d = Math.sqrt(dx * dx + dy * dy);
        var step = speed * dt / 1000;
        if (d <= step || d < 0.5) { cat.x = gx; cat.y = gy; break; }
        if (Math.abs(dx) > 0.5) cat.dir = dx > 0 ? 1 : -1;
        cat.x += dx / d * step; cat.y += dy / d * step;
        yield;
      }
    }
    function* jump(distance) {
      setClip('jump');
      var air = clips.jump.airFrames, airMs = 0, i;
      for (i = air[0]; i <= air[1]; i++) airMs += baseDuration(clips.jump, i);
      while (!anim.done) {
        if (anim.i >= air[0] && anim.i <= air[1] && distance) cat.x = clamp(cat.x + cat.dir * s(distance) * dt / airMs, minX(), maxX());
        yield;
      }
      cat.posture = 'stand';
    }

    // ---------- posture transitions ----------
    function sleepClip() { return cat.surface ? 'ledgeDonut' : 'sleep'; }
    function* toStand() {
      if (cat.posture === 'stand') return;
      if (cat.posture === 'sleep') yield* play('stretch');
      else if (cat.posture === 'loaf' && cat.surface) { /* side loaf on a ledge: just get up */ }
      else if (cat.posture === 'loaf') {
        yield* play('sitDown', { reverse: true, rate: 1.4 });
        if (chance(0.2)) yield* play('stretch');
      }
      cat.posture = 'stand';
    }
    function* toLoaf() {
      if (cat.surface && cat.posture !== 'sleep') { if (cat.posture !== 'loaf' || anim.def.row !== 17) setClip('ledgeLoaf'); cat.posture = 'loaf'; return; }
      if (cat.posture === 'loaf') return;
      if (cat.posture === 'sleep') { yield* hold(cat.surface ? 'ledgeLoaf' : 'squint', 500); cat.posture = 'loaf'; return; }
      yield* play('sitDown');
      cat.posture = 'loaf';
    }
    function* toSit() {
      if (cat.posture === 'sit') { setClip('sitUpright'); return; }
      if (cat.posture === 'loaf' && !cat.surface) yield* play('sitDown', { reverse: true, rate: 1.4 });
      else if (cat.posture === 'sleep') yield* play('stretch');
      cat.posture = 'sit';
      setClip('sitUpright');
    }

    function* loafFor(ms) {
      yield* toLoaf();
      var end = now + ms;
      if (cat.surface) {
        // On a window ledge: side loaf, sometimes a paw dangling over the edge.
        while (now < end) yield* hold(chance(0.6) ? 'ledgeLoaf' : 'ledgeDangle', Math.min(end - now, rand(4000, 9000)));
        return;
      }
      setClip('idle');
      var nextBlink = now + randRange(P.blinkEverySeconds) * 1000;
      while (now < end) {
        yield;
        if (now >= nextBlink) {
          if (chance(P.blepChance)) yield* play('blep');
          else yield* play('slowBlink', { rate: 0.7 + 0.5 * mood.energy });
          setClip('idle');
          nextBlink = now + randRange(P.blinkEverySeconds) * 1000;
        }
      }
    }
    function* sitFor(ms) { yield* toSit(); yield* hold('sitUpright', ms); }

    // ---------- shared pieces ----------
    function* groomSeq() {
      yield* toSit();
      yield* play('groomStart');
      yield* hold('groomLoop', loopLength('groomLoop') * randInt(2, 4));
      yield* play('groomEnd');
      cat.posture = 'sit';
      yield* sitFor(rand(800, 1800));
    }
    function* yawnSeq() {
      yield* toSit();
      yield* play('yawn', { rate: 0.8 + 0.3 * mood.energy });
      cat.posture = 'sit';
      setClip('sitUpright');
    }
    function* maybeGroom(p) { if (chance(p == null ? P.groomAfterChance : p)) yield* groomSeq(); }
    function* lookFor(col, ms) { yield* toSit(); look.col = col; look.holdUntil = now + ms; yield* hold('sitUpright', ms); }

    function pickNapSpot() {
      if (E.napSpots) {
        var spot = E.napSpots[Math.floor(random() * E.napSpots.length)];
        var jitter = spot.jitter != null ? spot.jitter : s(40);
        return { x: clamp(spot.x + rand(-jitter, jitter), groundMinX(), groundMaxX()), y: clamp(spot.y != null ? spot.y : E.floorMaxY, E.floorMinY, E.floorMaxY) };
      }
      return { x: cat.x, y: cat.y };
    }

    function pointerRecent(ms) { return ptr && now - ptrMovedAt < (ms || 3000); }
    function headPoint() { return { x: cat.x, y: cat.y - s(125) }; }

    // ---------- surfaces (other apps' windows) ----------
    function subtractRange(segs, a, b) {
      var out = [];
      for (var i = 0; i < segs.length; i++) {
        var g = segs[i];
        if (b <= g[0] || a >= g[1]) { out.push(g); continue; }
        if (a > g[0]) out.push([g[0], a]);
        if (b < g[1]) out.push([b, g[1]]);
      }
      return out;
    }
    function computePerches(list) {
      var out = [];
      if (!E.scale) return out;
      for (var i = 0; i < list.length; i++) {
        var w = list[i], y = w.y, segs = [[w.x, w.x + w.w]];
        if (y < s(100) || y > E.floorMinY - s(60)) continue;           // no headroom / too close to the floor
        for (var j = 0; j < i && segs.length; j++) {
          var o = list[j];
          if (o.y - 2 <= y && y <= o.y + o.h) segs = subtractRange(segs, o.x, o.x + o.w);
        }
        for (var k = 0; k < segs.length; k++) {
          var x0 = Math.max(segs[k][0], E.left), x1 = Math.min(segs[k][1], E.right);
          if (x1 - x0 >= s(120)) out.push({ wid: w.id, x0: x0, x1: x1, y: y });
        }
      }
      return out;
    }
    function findPerchAt(wid, x, y) {
      for (var i = 0; i < perches.length; i++) {
        var p = perches[i];
        if (p.wid === wid && x >= p.x0 - 1 && x <= p.x1 + 1 && Math.abs(p.y - y) < 1) return p;
      }
      return null;
    }
    function perchCrossed(y0, y1, x) {
      var best = null;
      for (var i = 0; i < perches.length; i++) {
        var p = perches[i];
        if (y0 < p.y && y1 >= p.y && x >= p.x0 && x <= p.x1 && (!best || p.y < best.y)) best = p;
      }
      return best;
    }
    // Where did this surface go? Returns the new perch + delta if it moved gently.
    function follow(surface, x, prev) {
      var o = prev[surface.wid], n = winById[surface.wid];
      if (!o || !n) return null;
      var dx = n.x - o.x, dy = n.y - o.y;
      if (Math.abs(dx) > CL.rideMaxStep || Math.abs(dy) > CL.rideMaxStep) return null;
      var p = findPerchAt(surface.wid, x + dx, n.y);
      return p ? { dx: dx, dy: dy, p: p } : null;
    }
    function setSurfaces(list) {
      list = list || [];
      var prev = winById;
      winById = {};
      for (var i = 0; i < list.length; i++) winById[list[i].id] = list[i];
      winList = list;
      perches = computePerches(list);
      if (cat.surface && cat.mode !== 'drag') {
        var r = follow(cat.surface, hangX != null ? hangX : cat.x, prev);
        if (r) { cat.x += r.dx; cat.y += r.dy; shiftX += r.dx; shiftY += r.dy; cat.surface = r.p; if (hangX != null) hangX += r.dx; }
        else {
          cat.surface = null; hangX = null;
          // Already falling? Gravity handles it. Otherwise: slip (again, if need be).
          if (cat.posture !== 'air') start('slip', slipSeq());
        }
      }
      for (var t = 0; t < toys.length; t++) {
        var toy = toys[t];
        if (!toy.surface || toy.held) continue;
        var rr = follow(toy.surface, toy.x, prev);
        if (rr) { toy.x += rr.dx; toy.y += rr.dy; toy.surface = rr.p; }
        else { toy.surface = null; toy.onSurface = false; toy.vy = 0; }
      }
    }
    function sameSurface(a, b) { return (!a && !b) || (a && b && a.wid === b.wid && Math.abs(a.y - b.y) < 1); }

    function reachablePerches() {
      var res = [];
      for (var i = 0; i < perches.length; i++) {
        var p = perches[i];
        if (cat.surface && sameSurface(p, cat.surface)) continue;
        var h = cat.y - p.y;
        if (h <= s(30) || h > s(CL.maxHeight)) continue;
        var lx = clamp(cat.x, p.x0 + s(60), p.x1 - s(60));
        if (Math.abs(lx - cat.x) > s(CL.maxReach)) continue;
        res.push({ p: p, lx: lx, h: h });
      }
      return res;
    }
    function pickPerch(list) {
      var w = {}, i;
      for (i = 0; i < list.length; i++) {
        var o = list[i], k = 1 / (1 + o.h / s(200));
        if (pointerRecent(3000) && ptr.x > o.p.x0 - CL.cursorAvoid && ptr.x < o.p.x1 + CL.cursorAvoid && Math.abs(ptr.y - o.p.y) < 200) k *= 0.1;
        w[i] = k;
      }
      var pick = pickWeighted(w);
      return list[pick == null ? 0 : +pick];
    }

    // Falling under gravity; lands on the first perch crossed, else the floor.
    function* fallPhysics(clipName) {
      cat.posture = 'air';
      cat.surface = null;
      var floorY = clamp(cat.y, E.floorMinY, E.floorMaxY);
      if (cat.y < E.floorMinY) floorY = E.floorMinY + random() * (E.floorMaxY - E.floorMinY) * 0.3;
      setClip(clipName);
      var landed = null;
      while (true) {
        var prevY = cat.y;
        cat.vy += s(P.gravity) * dt / 1000;
        var ny = cat.y + cat.vy * dt / 1000;
        cat.x += cat.vx * dt / 1000;
        cat.vx *= 0.985;
        if (cat.x < E.left + s(40) || cat.x > E.right - s(40)) { cat.x = clamp(cat.x, E.left + s(40), E.right - s(40)); cat.vx = -cat.vx * 0.4; }
        if (Math.abs(cat.vx) > 5) cat.dir = cat.vx > 0 ? 1 : -1;
        if (cat.vy > 0) {
          var p = perchCrossed(prevY, ny, cat.x);
          if (p) { cat.y = p.y; landed = p; break; }
        }
        if (ny >= floorY) { cat.y = floorY; break; }
        cat.y = ny;
        yield;
      }
      cat.vx = 0; cat.vy = 0;
      cat.posture = 'stand';
      if (landed) cat.surface = landed;
      else cat.x = clamp(cat.x, groundMinX(), groundMaxX());
      return landed;
    }
    // Landed close to a ledge end: hang by the front paws, then scramble up.
    function* edgeHang() {
      var p = cat.surface;
      if (!p) return;
      var nearL = cat.x - p.x0 < s(25), nearR = p.x1 - cat.x < s(25);
      if (!nearL && !nearR) { cat.x = clamp(cat.x, minX(), maxX()); return; }
      cat.dir = nearL ? 1 : -1;
      var gripX = nearL ? p.x0 + s(10) : p.x1 - s(10);
      if (gripX - cat.dir * s(sheet.hang.gripX - sheet.anchor.x) < E.left + s(40) || gripX - cat.dir * s(sheet.hang.gripX - sheet.anchor.x) > E.right - s(40)) {
        cat.x = clamp(cat.x, minX(), maxX()); return;   // no room to hang at the screen edge: just land
      }
      var H = sheet.hang;
      cat.x = gripX - cat.dir * s(H.gripX - sheet.anchor.x);
      cat.y = p.y + s(sheet.anchor.y - H.gripY);
      hangX = gripX;
      yield* hold('slipHang', rand(400, 700));
      hangX = null;
      if (!cat.surface) return;
      p = cat.surface;
      yield* play('slipScramble');
      cat.x = nearL ? p.x0 + s(45) : p.x1 - s(45);
      cat.y = p.y;
      yield* play('highLand');
      cat.posture = 'stand';
    }

    function* slipSeq() {
      lastSlip = now; hangX = null;
      mood.annoy = clamp(mood.annoy + 0.15, 0, 1);
      cat.surface = null;
      yield* play('slipStart');
      cat.vx = 0; cat.vy = -s(60);
      var landed = yield* fallPhysics('slipFall');
      if (landed) yield* edgeHang();
      yield* play('slipLand');
      yield* play('slipShame');
      cat.posture = 'sit';
      setClip('sitUpright');
      if (chance(0.7)) yield* groomSeq();
      else yield* sitFor(rand(800, 1500));
    }

    function* climbTo(target) {
      var p = target.p, wid = p.wid, lx = target.lx;
      yield* toStand();
      var dir = lx > cat.x + 1 ? 1 : lx < cat.x - 1 ? -1 : (chance(0.5) ? 1 : -1);
      var takeoff = clampToFloor(lx - dir * s(70), cat.y);
      if (Math.abs(takeoff.x - cat.x) > 2) yield* moveTo(takeoff.x, takeoff.y, 'walk');
      var start0 = winById[wid];
      if (!start0) return;
      var startX = start0.x;
      cat.dir = lx >= cat.x ? 1 : -1;
      yield* hold('highLook', rand(700, 1400));       // calculating
      yield* play('highCrouch');
      yield* hold('stalkWiggle', loopLength('stalkWiggle') * randInt(1, 2));
      yield* play('highLaunch');
      var x0 = cat.x, y0 = cat.y, w0 = winById[wid];
      if (!w0) { yield* fallFromJump(); return; }
      cat.surface = null;
      cat.posture = 'air';
      var T = 260 + 0.6 * Math.max(0, (y0 - w0.y) / E.scale), t = 0;
      setClip('highAir');
      var landX = lx, py = w0.y;
      while (t < T) {
        t += dt;
        var w = winById[wid];
        if (!w) break;
        landX = lx + (w.x - startX); py = w.y;
        var u = Math.min(1, t / T), k = (y0 - py) + s(160);
        cat.x = x0 + (landX - x0) * u;
        cat.y = (1 - u) * y0 + u * py - k * u * (1 - u);
        yield;
      }
      var tp = winById[wid] ? findPerchAt(wid, landX, py) : null;
      if (!tp) { yield* fallFromJump(); return; }
      cat.surface = tp; cat.x = clamp(landX, tp.x0 + s(40), tp.x1 - s(40)); cat.y = tp.y;
      yield* play('highLand');
      yield* play('highProud');
      cat.posture = 'stand';
    }
    function* fallFromJump() {
      cat.vx = 0; cat.vy = 0;
      var landed = yield* fallPhysics('slipFall');
      if (landed) yield* edgeHang();
      yield* play('slipLand');
      yield* play('slipShame');
      cat.posture = 'sit'; setClip('sitUpright');
      yield* maybeGroom(0.6);
    }
    function* hopDownSeq() {
      if (!cat.surface) return;
      yield* toStand();
      var p = cat.surface, left = (cat.x - p.x0) < (p.x1 - cat.x);
      yield* moveTo(left ? p.x0 + s(40) : p.x1 - s(40), p.y, 'walk');
      cat.dir = left ? -1 : 1;
      setClip('jump');
      while (anim.i < 2 && !anim.done) yield;
      cat.vx = cat.dir * s(300); cat.vy = -s(220);
      var landed = yield* fallPhysics('fall');
      if (landed) yield* edgeHang();
      yield* play('land');
      cat.posture = 'stand';
    }

    // ---------- toys ----------
    function findToy(type) { for (var i = 0; i < toys.length; i++) if (toys[i].type === type) return toys[i]; return null; }
    function removeToy(t) { var i = toys.indexOf(t); if (i >= 0) toys.splice(i, 1); }
    function toyBox(t) { var b = sheet.toys.boxes[t.type]; return { w: s(b[0]), h: s(b[1]) }; }
    function toyRect(t, pad) {
      var b = toyBox(t); pad = pad || 0;
      return { x: t.x - b.w / 2 - pad, y: t.y - b.h - pad, width: b.w + pad * 2, height: b.h + pad * 2 };
    }
    function spawnToy(type) {
      var old = findToy(type);
      if (old) removeToy(old);
      var side = chance(0.5) ? 1 : -1;
      var x = cat.x + side * s(rand(120, 220));
      if (x < E.left + s(30) || x > E.right - s(30)) x = cat.x - side * s(rand(120, 220));
      var t = { id: toyId++, type: type, x: clamp(x, E.left + s(30), E.right - s(30)), y: -40, vx: 0, vy: 0, dist: 0, bitten: false,
                surface: null, onSurface: false, held: false, inPaws: false, bounced: false, born: now,
                groundY: cat.surface ? E.floorMaxY : clamp(cat.y, E.floorMinY, E.floorMaxY) };
      toys.push(t);
      if (type === 'yarn') { yarnNovelty = 1; yarnNoveltyAt = now; }
      pendingToy = { type: type, at: now + rand(1500, 4000) };
      touch();
      return t;
    }
    function kickToy(t, vx, vy) { t.vx = vx; t.vy = vy; t.onSurface = false; t.surface = null; t.bounced = false; }
    function landToy(t, p) {
      t.y = p ? p.y : t.groundY;
      var bounce = t.type === 'yarn' ? (t.vy > s(120) ? 0.42 : 0) : (!t.bounced && t.vy > s(200) ? 0.25 : 0);
      if (bounce) { t.vy = -t.vy * bounce; t.bounced = t.type !== 'yarn' || t.bounced; t.surface = p; }
      else { t.vy = 0; t.onSurface = true; t.surface = p; if (t.type !== 'yarn') t.vx = 0; }
    }
    function updateToys() {
      var k = dt / 1000, lo = E.left + s(16), hi = E.right - s(16);
      for (var i = toys.length - 1; i >= 0; i--) {
        var t = toys[i];
        if (t.type === 'fish' && now - t.born > (t.bitten ? TY.bittenLifeMinutes : TY.fishLifeMinutes) * 60000) { toys.splice(i, 1); continue; }
        if (t.held) continue;
        if (t.inPaws) { var hp = hugPoint(); if (hp) { t.x = hp.x; t.y = hp.y + s(17); } continue; }
        var nx = t.x + t.vx * k;
        if (nx < lo) { nx = lo; t.vx = -t.vx * 0.6; }
        if (nx > hi) { nx = hi; t.vx = -t.vx * 0.6; }
        if (!t.onSurface) {
          t.vy += s(P.gravity) * k;
          var ny = t.y + t.vy * k, p = t.vy > 0 ? perchCrossed(t.y, ny, nx) : null;
          t.dist += Math.abs(nx - t.x); t.x = nx;
          if (p) landToy(t, p);
          else if (t.vy > 0 && ny >= t.groundY) landToy(t, null);
          else t.y = ny;
          if (t.y < -200) t.y = -200;
        } else if (t.type === 'yarn' && Math.abs(t.vx) > s(8)) {
          t.dist += Math.abs(nx - t.x); t.x = nx;
          t.vx *= Math.pow(0.985, dt / 16);
          if (t.surface && (t.x < t.surface.x0 || t.x > t.surface.x1)) { t.surface = null; t.onSurface = false; t.vy = 0; }
        } else t.vx = 0;
      }
      if (yarnNovelty < 0.3) yarnNovelty = Math.min(0.3, yarnNovelty + dt / (20 * 60000) * 0.3);
    }
    function toyResting(t) { return t && t.onSurface && !t.held && Math.abs(t.vx) < s(20); }
    function hugPoint() {
      if (!anim || anim.def.row !== 20) return null;
      var col = anim.def.frames[anim.i], h = sheet.bunnyHug[col], flip = isFlipped();
      var drawX = cat.x - (flip ? sheet.cell - sheet.anchor.x : sheet.anchor.x) * E.scale, drawY = cat.y - sheet.anchor.y * E.scale;
      return { x: drawX + (flip ? sheet.cell - h[0] : h[0]) * E.scale, y: drawY + h[1] * E.scale };
    }

    function* pounceTo(getX, maxDist) {
      var tx = getX();
      face(tx);
      var dist = clamp(Math.abs(tx - cat.x) - s(30), s(30), maxDist), dir = cat.dir;
      setClip('pounce');
      var dur = anim.cur;
      while (!anim.done) { cat.x = clamp(cat.x + dir * dist * dt / dur, minX(), maxX()); yield; }
      yield* play('pounceLand');
      cat.posture = 'stand';
    }

    function* yarnPlaySeq() {
      var y = findToy('yarn');
      if (!y) return;
      if (cat.surface && !sameSurface(cat.surface, y.surface)) yield* hopDownSeq();
      y = findToy('yarn');
      if (!y || !sameSurface(cat.surface, y.surface)) { if (y) yield* lookFor(LOOK.up, 1500); return; }
      var rounds = randInt(3, 7), bunny = chance(0.35);
      for (var r = 0; r < rounds; r++) {
        y = findToy('yarn');
        if (!y || y.held) break;
        yield* toStand();
        var dir = y.x >= cat.x ? 1 : -1, d = Math.abs(y.x - cat.x);
        var tx = y.x - dir * s(45);
        if (Math.abs(tx - cat.x) > s(10)) yield* moveTo(tx, y.surface ? cat.y : y.y, d > s(300) ? 'run' : 'walk', 1.2);
        y = findToy('yarn');
        if (!y || y.held) break;
        face(y.x);
        if (bunny && r >= 2 && Math.abs(y.x - cat.x) < s(60) && toyResting(y) && !cat.surface) { yield* bunnySeq(y); break; }
        if (chance(0.5)) {
          yield* play('stalkCrouch', { rate: 1.4 });
          yield* hold('stalkWiggle', loopLength('stalkWiggle') * randInt(1, 2));
          yield* pounceTo(function () { var yy = findToy('yarn'); return yy ? yy.x : cat.x; }, s(220));
        } else { yield* toSit(); yield* play('play'); cat.posture = 'sit'; }
        y = findToy('yarn');
        if (y && !y.held && Math.abs(y.x - cat.x) < s(90)) kickToy(y, cat.dir * s(rand(220, 480)), -s(rand(80, 220)));
        yield* hold('standLook', rand(250, 600));
        cat.posture = 'stand';
      }
      yarnNovelty *= 0.5;
      mood.play *= 0.3;
      yield* maybeGroom(0.4);
    }
    function* bunnySeq(y) {
      y.inPaws = true; y.vx = 0; y.vy = 0;
      cat.posture = 'loaf';
      yield* play('bunnyRoll');
      yield* hold('bunnyKick', rand(2000, 5000));
      if (chance(0.6)) {
        yield* play('bunnyRelax');
        setClip('bunnyDoze');
        updateToys();                 // leave the yarn resting on its chest
        y.inPaws = false; y.onSurface = true; y.surface = cat.surface; y.groundY = Math.max(y.groundY, y.y);
        yield* hold('bunnyDoze', rand(4000, 10000));
        y = findToy('yarn');
        if (y && !y.held && !y.inPaws) { y.onSurface = false; y.vy = 0; }   // rolls off as it gets up
      } else {
        y.inPaws = false;
        kickToy(y, -cat.dir * s(400), -s(150));
        yield* hold('bunnyRelax', 600);
      }
      cat.posture = 'loaf';
      yarnNovelty *= 0.5;
      mood.play *= 0.3;
    }

    function* fishSeq() {
      var f = findToy('fish');
      if (!f) return;
      if (cat.surface && !sameSurface(cat.surface, f.surface)) yield* hopDownSeq();
      f = findToy('fish');
      if (!f || !f.onSurface || !sameSurface(cat.surface, f.surface)) return;
      sniffed[f.id] = now;
      yield* toStand();
      var dir = f.x >= cat.x ? 1 : -1;
      yield* moveTo(f.x - dir * s(50), f.surface ? cat.y : f.y, 'walk', 0.7);
      f = findToy('fish');
      if (!f) return;
      face(f.x); dir = cat.dir;
      yield* play('sniff');
      yield* play('sniffDone');
      yield* toSit();
      yield* hold('sitUpright', 900);                 // looks at you (head-look follows the cursor)
      f = findToy('fish');
      if (!f) return;
      var hungry = (wallStart + now) - lastEat > 3 * 3600000;
      var p = (f.bitten ? TY.bittenEatChance : TY.fishEatChance) * (hungry ? 2 : 1);
      cat.posture = 'stand';
      cat.dir = dir;
      if (chance(p)) {
        yield* hold('nibble', rand(2000, 3000));
        f = findToy('fish');
        if (f) { if (f.bitten) removeToy(f); else { f.bitten = true; f.born = now; } }
        lastEat = wallStart + now; store('sleepycat.lastEat', lastEat);
        yield* groomSeq();
      } else {
        cat.dir = -dir;                               // row 19 frames 4-5 are drawn facing left
        yield* play('rejectTurn');
        setClip('rejectWalk');
        var go = s(rand(120, 220)), moved = 0, sp = s(clips.walk.speed);
        while (moved < go) {
          var step = sp * dt / 1000, nx = clamp(cat.x + cat.dir * step, minX(), maxX());
          if (nx === cat.x) break;
          moved += Math.abs(nx - cat.x); cat.x = nx;
          yield;
        }
        cat.posture = 'stand';
        yield* loafFor(rand(4000, 8000));
      }
    }

    // ---------- behaviors ----------
    var behaviors = {
      loaf: function* () { yield* loafFor(randRange(P.loafSeconds) * 1000); },

      nap: function* () {
        if (cat.surface) {
          yield* toLoaf();
          yield* hold('ledgeLoaf', rand(1000, 2000));
          cat.posture = 'sleep';
          yield* hold(chance(0.5) ? 'ledgeDrape' : 'ledgeDonut', randRange(P.napSeconds) * 1000 * (1.4 - mood.energy));
          cat.justWoke = true;
          return;
        }
        var spot = pickNapSpot();
        if (Math.abs(spot.x - cat.x) > s(30) || Math.abs(spot.y - cat.y) > s(10)) {
          yield* toStand();
          yield* moveTo(spot.x, spot.y, 'walk', 0.85);
        }
        if (chance(P.yawnBeforeNapChance)) yield* yawnSeq();
        if (chance(P.kneadBeforeNapChance)) {
          yield* hold('kneadLoop', loopLength('kneadLoop') * randInt(4, 9));
          yield* play('kneadSettle');
        } else {
          yield* toLoaf();
          var blinks = randInt(P.drowsyBlinksBeforeNap[0], P.drowsyBlinksBeforeNap[1]);
          for (var b = 0; b < blinks; b++) { yield* hold('idle', rand(600, 1400)); yield* play('slowBlink', { rate: 0.7 }); }
        }
        cat.posture = 'sleep';
        yield* hold('sleep', randRange(P.napSeconds) * 1000 * (1.4 - mood.energy));
        cat.justWoke = true;
      },

      wakeUp: function* () {
        yield* toStand();
        var w = P.wake, r = random();
        if (r < w.zoomies && mood.energy > 0.5 && !cat.surface) yield* behaviors.zoomies();
        else if (r < w.zoomies + w.groom) yield* groomSeq();
        else if (r < w.zoomies + w.groom + w.yawn) { yield* yawnSeq(); yield* hold('sitUpright', rand(800, 1600)); }
      },

      wander: function* () {
        yield* toStand();
        var lo = minX(), hi = maxX(), d = Math.min(s(randRange(P.wanderDistance)), (hi - lo) * 0.8), dir = chance(0.5) ? -1 : 1;
        if (cat.x + dir * d > hi || cat.x + dir * d < lo) dir = -dir;
        var ty = E.floorMinY + random() * (E.floorMaxY - E.floorMinY);
        yield* moveTo(cat.x + dir * d, ty, 'walk');
        yield* hold('standLook', rand(500, 1600));
      },

      sitStare: function* () { yield* sitFor(randRange(P.sitStareSeconds) * 1000); },

      stretch: function* () {
        if (cat.posture !== 'stand') yield* toStand();
        if (anim && anim.name !== 'stretch') yield* play('stretch');
        cat.posture = 'stand';
        yield* hold('standLook', rand(300, 900));
      },

      play: function* () {
        yield* toSit();
        var n = chance(0.35) ? 2 : 1;
        for (var k = 0; k < n; k++) yield* play('play');
        cat.posture = 'sit';
        mood.play *= 0.6;
        yield* sitFor(rand(800, 1800));
      },

      zoomies: function* () {
        if (cat.surface) yield* hopDownSeq();
        yield* toStand();
        var legs = randInt(P.zoomiesLegs[0], P.zoomiesLegs[1]);
        for (var k = 0; k < legs; k++) {
          var lo = groundMinX(), hi = groundMaxX(), span = hi - lo;
          var tx = cat.x < lo + span / 2 ? rand(lo + span * 0.55, hi) : rand(lo, lo + span * 0.45);
          var ty = E.floorMinY + random() * (E.floorMaxY - E.floorMinY);
          yield* moveTo(tx, ty, 'run', rand(0.85, 1.15));
          if (chance(0.35)) yield* jump(rand(0, 60));
          else if (chance(0.2)) yield* scratchSeq();
        }
        mood.play *= 0.3;
        yield* sitFor(rand(1200, 2400));
        yield* maybeGroom(0.4);
        yield* loafFor(rand(4000, 9000));
      },

      hop: function* () {
        yield* toStand();
        if (chance(0.5)) cat.dir = -cat.dir;
        yield* jump(randRange(P.hopDistance));
        yield* hold('standLook', rand(400, 1000));
      },

      groom: function* () { yield* groomSeq(); },
      yawn: function* () { yield* yawnSeq(); yield* hold('sitUpright', rand(1000, 2500)); },

      scratch: function* () {
        if (cat.surface) yield* hopDownSeq();
        yield* toStand();
        yield* scratchSeq();
        yield* hold('standLook', rand(600, 1400));
        yield* maybeGroom(0.25);
      },

      hunt: function* () { if (cat.surface) yield* hopDownSeq(); yield* huntSeq(); },

      notice: function* () {
        yield* sitFor(rand(3000, 7000));
        if (mood.play > 0.45 && pointerRecent(1500) && !cat.surface && chance(0.35)) yield* huntSeq();
        else yield* loafFor(rand(3000, 8000));
      },

      climb: function* () {
        var r = reachablePerches();
        if (!r.length) { yield* lookFor(LOOK.up, 2500); return; }
        yield* climbTo(pickPerch(r));
        if (cat.surface) yield* loafFor(rand(3000, 8000));
      },

      hopDown: function* () { yield* hopDownSeq(); yield* hold('standLook', rand(500, 1200)); },
      yarnPlay: function* () { yield* yarnPlaySeq(); },
      fishCheck: function* () { yield* fishSeq(); },

      seekAttention: function* () {
        // "Hey. You. I exist."
        yield* toStand();
        var tx = clampToFloor(ptr ? ptr.x : cat.x, cat.y).x, dir = tx >= cat.x ? 1 : -1;
        tx = clampToFloor(tx - dir * s(60), cat.y).x;
        if (Math.abs(tx - cat.x) > s(20)) yield* moveTo(tx, cat.y, 'walk');
        for (var k = 0; k < 2; k++) {
          yield* toSit();
          yield* play('seek');
          cat.posture = 'sit';
          setClip('sitUpright');
          if (k === 0) yield* hold('sitUpright', rand(3000, 6000));
        }
        yield* hold('sitUpright', SK.waitSeconds * 1000);
        touch();
        yield* reactions.ignore();                   // fine. be that way.
      },

      searchLaser: function* () {
        yield* toStand();
        yield* moveTo(cat.x - s(150), cat.y, 'walk');
        yield* lookFor(LOOK.upLeft, 900);
        yield* toStand();
        yield* moveTo(cat.x + s(300), cat.y, 'walk');
        yield* lookFor(LOOK.upRight, 900);
        yield* toLoaf();
        if (!cat.surface) yield* play('slowBlink');
        yield* loafFor(rand(2000, 4000));
      }
    };

    function* scratchSeq(keepGoing) {
      var right = cat.x > (E.left + E.right) / 2;
      var tx = right ? E.right - s(72) : E.left + s(72);
      if (Math.abs(tx - cat.x) > 2) yield* moveTo(tx, cat.y, mood.energy > 0.7 && chance(0.4) ? 'run' : 'walk', 1.6, { raw: true });
      cat.dir = right ? 1 : -1;
      yield* play('climbUp');
      if (keepGoing) {
        setClip('scratch');
        var end = now + 4000;
        while (now < end && keepGoing()) yield;
      } else yield* hold('scratch', loopLength('scratch') * randInt(P.scratchCycles[0], P.scratchCycles[1]));
      yield* play('climbDown');
      cat.posture = 'stand';
      cat.x = clamp(cat.x, groundMinX(), groundMaxX());
    }

    function* huntSeq() {
      yield* toStand();
      function targetX() {
        if (pointerRecent(4000) && Math.abs(ptr.x - cat.x) < s(A.range)) return clamp(ptr.x, minX(), maxX());
        return clamp(cat.x + (chance(0.5) ? 1 : -1) * s(rand(90, 200)), minX(), maxX());
      }
      var tx = targetX();
      if (Math.abs(tx - cat.x) > s(240)) yield* moveTo(tx - Math.sign(tx - cat.x) * s(190), cat.y, 'walk', 0.5, { rate: 0.6 });
      face(tx);
      yield* play('stalkCrouch');
      var wiggles = randInt(P.huntWiggles[0], P.huntWiggles[1]);
      for (var w = 0; w < wiggles; w++) {
        yield* hold('stalkWiggle', loopLength('stalkWiggle'));
        if (pointerRecent(800)) { tx = targetX(); face(tx); }
      }
      yield* pounceTo(function () { return tx; }, s(200));
      mood.play *= 0.35;
      mood.energy = clamp(mood.energy - 0.04, 0, 1);
      if (chance(0.55)) yield* groomSeq();
      else yield* hold('standLook', rand(500, 1200));
    }

    // ---------- laser pointer ----------
    function laserTarget(dot) {
      if (dot.y > E.floorMinY - s(140)) return { kind: 'ground' };
      for (var i = 0; i < perches.length; i++) {
        var p = perches[i];
        if (dot.x >= p.x0 && dot.x <= p.x1 && dot.y > p.y - s(120) && dot.y < p.y + s(10)) return { kind: 'perch', p: p };
      }
      return { kind: 'high' };
    }
    function nearEdge(x) { return x < E.left + LZ.edge || x > E.right - LZ.edge; }
    function* laserLoop() {
      while (laserOn) {
        if (!ptr) { yield* sitFor(300); continue; }
        var dot = ptr, still = now - ptrMovedAt;
        if (still > LZ.stillLoaf) { yield* loafFor(800); continue; }
        if (still > LZ.stillSit) { yield* sitFor(300); continue; }
        var tgt = laserTarget(dot);
        var same = (tgt.kind === 'ground' && !cat.surface) || (tgt.kind === 'perch' && sameSurface(tgt.p, cat.surface));
        if (same) {
          var d = Math.abs(dot.x - cat.x);
          if (d > s(LZ.run)) {
            if (cat.posture !== 'stand') yield* toStand();
            if (anim.name !== 'run') setClip('run');
            var g = clampToFloor(dot.x, tgt.kind === 'ground' ? dot.y : cat.y);
            face(g.x);
            var dx = g.x - cat.x, dy = g.y - cat.y, dd = Math.sqrt(dx * dx + dy * dy) || 1, st = Math.min(dd, s(clips.run.speed) * dt / 1000);
            cat.x += dx / dd * st; cat.y += dy / dd * st;
            yield;
            continue;
          }
          yield* toStand();
          face(dot.x);
          if (d > s(LZ.pounce)) {
            yield* play('stalkCrouch', { rate: 1.6 });
            yield* hold('stalkWiggle', loopLength('stalkWiggle'));
            yield* pounceTo(function () { return ptr ? ptr.x : cat.x; }, s(220));
          } else if (chance(0.5)) yield* play('pounceLand');
          else { yield* toSit(); yield* play('play', { rate: 1.3 }); cat.posture = 'sit'; }
          yield* hold('standLook', 600);              // where did it go?!
          cat.posture = 'stand';
          continue;
        }
        if (tgt.kind === 'perch') {
          var r = reachablePerches().filter(function (o) { return o.p.wid === tgt.p.wid; })[0];
          if (r) { r.lx = clamp(dot.x, r.p.x0 + s(60), r.p.x1 - s(60)); yield* climbTo(r); continue; }
        }
        if (cat.surface && (tgt.kind === 'ground' || tgt.kind === 'perch')) { yield* hopDownSeq(); continue; }
        if (!cat.surface && tgt.kind === 'high' && nearEdge(dot.x)) {
          yield* scratchSeq(function () { return laserOn && ptr && nearEdge(ptr.x) && ptr.y < E.floorMinY - s(140); });
          continue;
        }
        yield* sitFor(300);                           // can't reach it: sit and stare up at it
      }
    }

    // ---------- reactions ----------
    var reactions = {
      slowBlink: function* () { yield* toLoaf(); if (!cat.surface) yield* play('slowBlink', { rate: 0.8 }); yield* loafFor(rand(3000, 7000)); },
      blep: function* () { yield* toLoaf(); if (!cat.surface) yield* play('blep'); yield* loafFor(rand(3000, 7000)); },
      swat: function* () { yield* toSit(); yield* play('play', { rate: 1.2 }); cat.posture = 'sit'; yield* sitFor(rand(900, 1800)); },
      hop: function* () { yield* toStand(); yield* jump(0); yield* hold('standLook', 700); },
      yawn: function* () { yield* yawnSeq(); yield* loafFor(rand(2500, 5000)); },
      walkAway: function* () {
        yield* toStand();
        var lo = minX(), hi = maxX(), d = Math.min(s(rand(110, 220)), (hi - lo) * 0.6), dir = chance(0.5) ? -1 : 1;
        if (cat.x + dir * d > hi || cat.x + dir * d < lo) dir = -dir;
        yield* moveTo(cat.x + dir * d, cat.y, 'walk', 1.2);
        yield* loafFor(rand(3000, 6000));
      },
      ignore: function* () {
        yield* toSit();
        yield* play('ignoreTurn');
        yield* hold('ignoreSwish', rand(2200, 4200));
        yield* play('sideEye');
        yield* hold('ignoreSwish', rand(1200, 2600));
        yield* play('ignoreBack');
        cat.posture = 'sit';
        mood.annoy *= 0.3;
        yield* sitFor(rand(600, 1200));
        yield* maybeGroom(0.35);
      },
      grumpyWake: function* () {
        yield* hold(cat.surface ? 'ledgeLoaf' : 'squint', 600);
        cat.posture = 'loaf';
        if (!cat.surface) yield* play('slowBlink', { rate: 0.7 });
        if (chance(P.sleepyPokeBackToSleepChance)) {
          yield* hold(cat.surface ? 'ledgeLoaf' : 'idle', rand(800, 1600));
          cat.posture = 'sleep';
          yield* hold(sleepClip(), randRange(P.napSeconds) * 600);
          cat.justWoke = true;
        } else { yield* play('stretch'); cat.posture = 'stand'; }
      },
      resettle: function* () {
        // Poked while napping on a ledge: rolls into the other pose and keeps sleeping.
        yield* hold(anim.name === 'ledgeDrape' ? 'ledgeDonut' : 'ledgeDrape', randRange(P.napSeconds) * 500);
        cat.justWoke = true;
      },
      landed: function* () {
        yield* play('land');
        cat.posture = 'stand';
        yield* sitFor(rand(700, 1200));
        if (chance(0.5)) yield* groomSeq();
        yield* loafFor(rand(1500, 3000));
      },
      landedPerch: function* () {
        // You put it on a window. It looks around, then accepts its new kingdom.
        yield* play('highLand');
        cat.posture = 'stand';
        yield* lookFor(chance(0.5) ? LOOK.left : LOOK.right, rand(700, 1200));
        yield* lookFor(LOOK.down, rand(600, 1000));
        yield* loafFor(rand(4000, 9000));
      },
      startle: function* () {
        cat.posture = 'stand';
        yield* play('startle');
        mood.energy = clamp(mood.energy + 0.1, 0, 1);
        if (chance(0.6)) yield* groomSeq();
        else if (chance(0.5) && !cat.surface) yield* behaviors.zoomies();
        else yield* hold('standLook', rand(800, 1500));
      },
      pet: function* () {
        var asleep = cat.posture === 'sleep';
        if (!asleep) { yield* toLoaf(); if (!cat.surface) setClip('purr'); }
        var lastHeart = 0;
        while (isPetting()) {
          if (now - lastHeart > P.pet.heartEveryMs * (asleep ? 1.8 : 1)) { lastHeart = now; addHeart(); }
          mood.annoy = Math.max(0, mood.annoy - dt / 4000);
          yield;
        }
        if (asleep) { yield* hold(anim.name, randRange(P.napSeconds) * 500); cat.justWoke = true; return; }
        yield* hold(cat.surface ? 'ledgeLoaf' : 'idle', rand(600, 1200));
        if (chance(0.4)) yield* groomSeq();
        else yield* loafFor(rand(4000, 9000));
      },
      thanks: function* () {
        // You answered its call. Purrs for a bit, as if it didn't care.
        yield* toLoaf();
        if (!cat.surface) setClip('purr');
        var end = now + 3000, last = 0;
        while (now < end) { if (now - last > P.pet.heartEveryMs) { last = now; addHeart(); } yield; }
        yield* loafFor(rand(4000, 8000));
      }
    };

    // ---------- choosing what to do ----------
    function shouldSeek() {
      return now - lastInteraction > seekAfter && cat.mode === 'auto' && !cat.surface && cat.posture !== 'sleep' &&
        !laserOn && ptr && now - ptrMovedAt < SK.cursorRecentSeconds * 1000;
    }
    function chooseNext() {
      if (cat.justWoke) { cat.justWoke = false; return 'wakeUp'; }
      if (shouldSeek()) return 'seekAttention';
      var w = {}, k, e = mood.energy, p = mood.play;
      for (k in P.autoActions) w[k] = P.autoActions[k];
      var pb = P.postureBias[cat.posture];
      if (pb) for (k in pb) if (w[k] != null) w[k] *= pb[k];
      w.nap *= 0.3 + 2.7 * (1 - e);
      w.yawn *= 0.4 + 2 * (1 - e);
      w.wander *= 0.5 + e;
      var playful = (0.3 + 2.2 * p) * (0.3 + e);
      w.zoomies *= playful; w.play *= playful; w.hunt *= playful * (pointerRecent(4000) ? 2.5 : 0.6);
      w.scratch *= 0.5 + e;
      var hour = clock(), night = hourIn(hour, P.nightHours);
      if (night) for (k in P.nightBias) if (w[k] != null) w[k] *= P.nightBias[k];
      if (hour === 3) w.zoomies *= 3;
      for (var i = 0; i < P.duskDawnHours.length; i++) if (hourIn(hour, P.duskDawnHours[i])) for (k in P.duskDawnBias) if (w[k] != null) w[k] *= P.duskDawnBias[k];

      var reach = reachablePerches().length > 0;
      w.climb = reach && now - lastSlip > CL.slipCooldownSeconds * 1000 ? w.climb * (0.4 + e) * (night ? 0.3 : 1) : 0;
      if (cat.surface) {
        w.hunt = 0; w.scratch = 0; w.zoomies = 0;
        w.nap *= 1.5; w.loaf *= 1.3;
        w.hopDown *= now < placedUntil ? 0.1 : 1;
      } else w.hopDown = 0;

      var y = findToy('yarn');
      w.yarnPlay = y && !y.held ? TY.yarnWeight * yarnNovelty * (0.3 + p) * (0.4 + e) : 0;
      var f = findToy('fish');
      w.fishCheck = f && f.onSurface && !(sniffed[f.id] && now - sniffed[f.id] < 120000) ? TY.fishWeight : 0;

      if (lastAction && w[lastAction] != null) w[lastAction] *= P.repeatPenalty;
      return pickWeighted(w) || 'loaf';
    }

    function start(name, g) { cat.action = name; gen = g; emit('action', name); }
    function startAuto() { var name = chooseNext(); lastAction = name; start(name, behaviors[name]()); }
    var CALM = { loaf: 1, sitStare: 1, notice: 1, wander: 1, settle: 1, groom: 1, yawn: 1, stretch: 1, play: 1, hop: 1, goto: 1, ignoreYou: 1, wakeUp: 1 };

    // ---------- mood ----------
    function updateMood() {
      var min = dt / 60000, drain;
      if (cat.posture === 'sleep') drain = -M.sleepRecoverPerMin;
      else if (anim && anim.name === 'run') drain = M.runDrainPerMin;
      else if (anim && (anim.name === 'walk' || anim.name === 'scratch' || anim.name === 'stalkWiggle' || anim.name === 'bunnyKick')) drain = M.walkDrainPerMin;
      else drain = M.idleDrainPerMin;
      mood.energy = clamp(mood.energy - drain * min, 0, 1);
      mood.annoy = clamp(mood.annoy - M.annoyDecayPerMin * min, 0, 1);
      if (cat.posture !== 'sleep') mood.play = clamp(mood.play + M.playBuildPerMin * min * (0.4 + mood.energy), 0, 1);
    }

    // ---------- attention ----------
    function lookColFor(p) {
      var h = headPoint(), dx = p.x - h.x, dy = p.y - h.y, ax = Math.abs(dx), ay = Math.abs(dy);
      if (ax < s(45) && ay < s(70)) return -1;
      if (dy < 0 && ay > ax * 2.2) return LOOK.up;
      if (dy < 0 && ay > ax * 0.45) return dx > 0 ? LOOK.upRight : LOOK.upLeft;
      if (dy > 0 && ay > ax * 1.2) return LOOK.down;
      return dx > 0 ? LOOK.right : LOOK.left;
    }
    function updateAttention() {
      var sitting = cat.posture === 'sit' && anim && anim.name === 'sitUpright' && cat.mode !== 'drag';
      if (!sitting) { look.col = -1; look.want = -1; look.stareSince = null; return; }
      if (now < look.holdUntil) return;
      var h = headPoint(), want = -1;
      var tracking = ptr && (laserOn || (now - ptrMovedAt < randRange(A.loseInterestMs) && Math.abs(ptr.x - h.x) < s(A.range)));
      if (tracking) want = lookColFor(ptr);
      if (ptr && !tracking && Math.abs(ptr.x - h.x) < s(90) && Math.abs(ptr.y - h.y) < s(120)) {
        if (look.stareSince == null) look.stareSince = now;
        if (now - look.stareSince > randRange(A.stareContestMs)) {
          look.col = chance(0.5) ? LOOK.left : LOOK.right; look.holdUntil = now + rand(1800, 3000); look.stareSince = null;
          return;
        }
        want = -1;
      } else if (tracking) look.stareSince = null;
      if (!tracking && look.stareSince == null && now > look.nextGlance) {
        look.nextGlance = now + randRange(A.glanceEverySeconds) * 1000;
        if (look.col === -1 && now > 2000) { look.col = [LOOK.up, LOOK.upLeft, LOOK.upRight, LOOK.left, LOOK.right, LOOK.down][randInt(0, 5)]; look.holdUntil = now + rand(700, 1600); return; }
      }
      look.want = want;
      if (look.col !== want && now - look.wantSince > look.react) { look.col = want; look.wantSince = now; look.react = randRange(A.reactMs); }
    }

    function isPetting() {
      return ptr && overSince != null && now - overSince > P.pet.holdMs && now - ptrMovedAt < 2500 && hitTest(ptr.x, ptr.y, 10) && cat.mode !== 'drag';
    }

    // ---------- effects ----------
    function addHeart() {
      var h = headPoint();
      effects.push({ type: 'heart', x: h.x + rand(-24, 24) * E.scale, y: h.y - s(14), vx: rand(-8, 8), vy: -rand(28, 40), born: now, life: 1600 });
    }
    var SLEEPY = { sleep: 1, ledgeDrape: 1, ledgeDonut: 1, bunnyDoze: 1 };
    function updateEffects() {
      if (cat.posture === 'sleep' || (anim && anim.name === 'bunnyDoze')) {
        if (cat.mode !== 'drag' && anim && SLEEPY[anim.name] && now > nextZ) {
          nextZ = now + rand(1500, 2300);
          var flip = isFlipped(), facing = anim.def.faces === 'left' ? (flip ? 1 : -1) : (flip ? -1 : 1);
          effects.push({ type: 'z', x: cat.x + facing * 50 * E.scale, y: cat.y - s(70), vx: facing * rand(6, 12), vy: -rand(14, 20), born: now, life: 2600 });
        }
      }
      for (var i = effects.length - 1; i >= 0; i--) {
        var f = effects[i];
        if (now - f.born > f.life) { effects.splice(i, 1); continue; }
        f.x += f.vx * E.scale * dt / 1000; f.y += f.vy * E.scale * dt / 1000;
      }
    }

    // ---------- chase ----------
    function* chaseLoop() {
      var C = P.chase;
      while (cat.mode === 'chase' && chaseTarget) {
        var t = clampToFloor(chaseTarget.x, chaseTarget.y);
        var dx = t.x - cat.x, dy = t.y - cat.y, d = Math.sqrt(dx * dx + dy * dy);
        var idleFor = (now - chaseLastMoveAt) / 1000;
        if (d > s(C.nearDistance)) {
          if (cat.posture !== 'stand') {
            if (cat.posture === 'sleep' && idleFor < 1) yield* play('stretch');
            else if (cat.posture === 'sleep') { yield; continue; }
            else yield* toStand();
            cat.posture = 'stand';
          }
          var clipName = d > s(C.runDistance) ? 'run' : 'walk';
          if (!anim || anim.name !== clipName) setClip(clipName);
          face(t.x);
          var step = Math.min(d, s(clips[clipName].speed) * dt / 1000);
          cat.x += dx / d * step; cat.y += dy / d * step;
          yield;
        } else {
          if (cat.posture === 'stand') {
            if (chance(C.swatChance)) { yield* play('play'); cat.posture = 'sit'; setClip('sitUpright'); }
            else yield* toSit();
          }
          if (idleFor > C.napAfterSeconds && cat.posture !== 'sleep') {
            yield* toLoaf(); if (!cat.surface) yield* play('slowBlink', { rate: 0.7 });
            cat.posture = 'sleep'; setClip(sleepClip());
          } else if (idleFor > C.boredAfterSeconds && cat.posture === 'sit') {
            yield* toLoaf(); if (!cat.surface) setClip('idle');
          } else if (cat.posture === 'loaf' && anim.name === 'idle' && random() < dt / 6000) {
            yield* play(chance(P.blepChance) ? 'blep' : 'slowBlink'); setClip('idle');
          }
          yield;
        }
      }
    }

    // ---------- public API ----------
    function tick(ms) {
      dt = clamp(ms || 16, 0, 100);
      now += dt;
      stepAnim(dt);
      updateMood();
      updateToys();
      updateEffects();
      if (cat.mode === 'drag') return;
      // A toy just landed: react to it once the cat isn't busy.
      if (pendingToy && now >= pendingToy.at) {
        var pt = pendingToy;
        if (cat.posture === 'sleep' || laserOn) pendingToy = null;
        else if (cat.mode === 'auto' && CALM[cat.action]) {
          pendingToy = null;
          var tt = findToy(pt.type);
          if (tt && tt.onSurface) start(pt.type === 'yarn' ? 'yarnPlay' : 'fishCheck', pt.type === 'yarn' ? yarnPlaySeq() : fishSeq());
        }
      }
      var guard = 0;
      while (guard++ < 4) {
        if (!gen) {
          // Safety net: never stand on thin air.
          if (!cat.surface && cat.y < E.floorMinY - 1 && cat.mode !== 'drag') { start('fall', fall()); continue; }
          if (laserOn && cat.mode === 'auto') start('laser', laserLoop());
          else if (cat.mode === 'chase' && chaseTarget) start('chase', chaseLoop());
          else if (pendingSearch) { pendingSearch = false; start('searchLaser', behaviors.searchLaser()); }
          else if (settlePoint) { var p = settlePoint; settlePoint = null; start('settle', settle(p)); }
          else startAuto();
        }
        var r = gen.next();
        if (!r.done) break;
        gen = null;
      }
      updateAttention();
    }

    function* settle(p) {
      if (cat.posture === 'stand') yield* moveTo(p.x, p.y, 'walk');
      yield* loafFor(rand(5000, 10000));
    }

    function* fall() {
      var landed = yield* fallPhysics('fall');
      if (landed) {
        placedUntil = now + rand(180000, 360000);
        yield* edgeHang();
        yield* reactions.landedPerch();
      } else yield* reactions.landed();
    }

    function poke() {
      if (cat.mode === 'drag') return;
      touch();
      mood.annoy = clamp(mood.annoy + M.annoyPerPoke, 0, 1);
      emit('poke', mood.annoy);
      if (cat.action === 'seekAttention') { start('thanks', reactions.thanks()); return; }
      if (cat.mode === 'chase' || cat.action === 'laser') { start('swat', reactions.swat()); return; }
      if (cat.posture === 'air') return;
      var name;
      if (cat.posture === 'sleep') name = cat.surface && chance(0.5) ? 'resettle' : 'grumpyWake';
      else if (mood.annoy >= M.annoyedAt) name = chance(0.75) ? 'ignore' : 'walkAway';
      else {
        var w = {}, k;
        for (k in P.pokeReactions) w[k] = P.pokeReactions[k];
        w.ignore *= 1 + 6 * mood.annoy;
        w.yawn *= 0.5 + (1 - mood.energy);
        name = pickWeighted(w);
      }
      start(name, reactions[name]());
    }

    var BUSY = { startle: 1, fall: 1, pet: 1, slip: 1, laser: 1, climb: 1 };
    function setPointer(p) {
      if (!p) { ptr = null; overSince = null; return; }
      var moved = ptr ? Math.abs(p.x - ptr.x) + Math.abs(p.y - ptr.y) : 0;
      var span = now - ptrT;
      if (ptr && span > 0) ptrSpeed = ptrSpeed * 0.4 + 0.6 * (moved / span * 1000);
      else if (ptr && moved > 0) ptrSpeed = Math.max(ptrSpeed, moved / 16 * 1000);
      if (!ptr || span > 0) ptrT = now;
      var wasStill = ptr && now - ptrMovedAt > 1500;
      if (!ptr || moved > 0.3) ptrMovedAt = now;
      ptr = { x: p.x, y: p.y };

      var over = hitTest(p.x, p.y, 6);
      overSince = over && ptrSpeed < s(P.pet.maxSpeed) ? (overSince == null ? now : overSince) : (over ? overSince : null);
      if (cat.mode !== 'auto' || !gen || laserOn || cat.posture === 'air') return;

      var cx = cat.x, cy = cat.y - s(70);
      if (moved > 0 && ptrSpeed > s(P.startle.speed) && Math.abs(p.x - cx) < s(P.startle.radius) && Math.abs(p.y - cy) < s(P.startle.radius) &&
          now - lastStartle > P.startle.cooldownSeconds * 1000 && cat.posture !== 'sleep' && !BUSY[cat.action] && !cat.surface) {
        lastStartle = now;
        if (chance(P.startle.chance)) { mood.annoy = clamp(mood.annoy + 0.2, 0, 1); start('startle', reactions.startle()); return; }
      }
      if (!BUSY[cat.action] && cat.action !== 'thanks' && isPetting()) {
        touch();
        if (mood.annoy > 0.7 && cat.posture !== 'sleep') start('ignore', reactions.ignore());
        else start('pet', reactions.pet());
        return;
      }
      if (wasStill) burstArmed = true;
      if (burstArmed && moved > 1.5 && cat.action === 'loaf' && cat.posture === 'loaf' && !cat.surface && Math.abs(p.x - cat.x) < s(A.range)) {
        burstArmed = false;
        if (chance(A.noticeChance * (0.5 + mood.energy))) start('notice', behaviors.notice());
      }
    }

    function grab(px, py) {
      touch();
      cat.mode = 'drag'; cat.posture = 'air'; cat.surface = null; hangX = null; gen = null;
      for (var i = 0; i < toys.length; i++) if (toys[i].inPaws) { toys[i].inPaws = false; toys[i].onSurface = false; }
      dragOffset.x = cat.x - px; dragOffset.y = cat.y - py;
      dragHistory = [{ x: px, y: py, t: now }];
      setClip('dangle');
      cat.action = 'held';
      mood.annoy = clamp(mood.annoy + 0.1, 0, 1);
      emit('action', 'held');
    }
    function dragTo(px, py) {
      if (cat.mode !== 'drag') return;
      var nx = px + dragOffset.x;
      if (Math.abs(nx - cat.x) > 1) cat.dir = nx > cat.x ? 1 : -1;
      cat.x = clamp(nx, E.left + s(40), E.right - s(40));
      cat.y = clamp(py + dragOffset.y, s(120), E.floorMaxY);
      dragHistory.push({ x: px, y: py, t: now });
      if (dragHistory.length > 6) dragHistory.shift();
    }
    function throwVelocity(hist) {
      var a = hist[0], b = hist[hist.length - 1], span = Math.max(16, b.t - a.t);
      return { vx: clamp((b.x - a.x) / span * 1000, -1500, 1500), vy: clamp((b.y - a.y) / span * 1000, -900, 900) };
    }
    function drop() {
      if (cat.mode !== 'drag') return;
      var v = throwVelocity(dragHistory);
      cat.vx = v.vx; cat.vy = v.vy * 0.3;
      cat.mode = chaseTarget ? 'chase' : 'auto';
      start('fall', fall());
    }

    // Toys held by the user.
    var heldToy = null, toyHistory = [], toyOffset = { x: 0, y: 0 };
    function hitToy(px, py) {
      for (var i = toys.length - 1; i >= 0; i--) {
        var r = toyRect(toys[i], 6);
        if (px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height) return toys[i].id;
      }
      return null;
    }
    function grabToy(id, px, py) {
      var t = null;
      for (var i = 0; i < toys.length; i++) if (toys[i].id === id) t = toys[i];
      if (!t) return false;
      touch();
      t.held = true; t.inPaws = false; t.onSurface = false; t.surface = null; t.vx = 0; t.vy = 0;
      heldToy = t; toyOffset.x = t.x - px; toyOffset.y = t.y - py;
      toyHistory = [{ x: px, y: py, t: now }];
      if ((cat.action === 'yarnPlay' || cat.action === 'fishCheck') && cat.mode === 'auto' && cat.posture !== 'air') start('notice', behaviors.notice());
      return true;
    }
    function dragToy(px, py) {
      if (!heldToy) return;
      heldToy.x = clamp(px + toyOffset.x, E.left + s(16), E.right - s(16));
      heldToy.y = clamp(py + toyOffset.y, s(20), E.floorMaxY);
      toyHistory.push({ x: px, y: py, t: now });
      if (toyHistory.length > 6) toyHistory.shift();
    }
    function releaseToy() {
      if (!heldToy) return;
      var t = heldToy, v = throwVelocity(toyHistory);
      heldToy = null;
      t.held = false; t.bounced = false;
      t.vx = v.vx; t.vy = v.vy * 0.5;
      t.groundY = cat.surface ? E.floorMaxY : clamp(t.groundY, E.floorMinY, E.floorMaxY);
      if (t.type === 'yarn') { yarnNovelty = 1; }
      pendingToy = { type: t.type, at: now + rand(800, 2000) };
      touch();
    }

    function setChaseTarget(p) {
      if (laserOn) return;
      if (p) {
        var moved = chaseLastPoint ? Math.abs(p.x - chaseLastPoint.x) + Math.abs(p.y - chaseLastPoint.y) : Infinity;
        var threshold = cat.posture === 'sleep' ? s(P.chase.wakeMoveDistance) : s(4);
        if (moved > threshold) { chaseLastMoveAt = now; chaseLastPoint = { x: p.x, y: p.y }; }
        chaseTarget = { x: p.x, y: p.y };
        if (cat.mode === 'auto' && cat.posture !== 'air') { cat.mode = 'chase'; if (cat.action !== 'fall' && cat.action !== 'slip') gen = null; }
      } else {
        var last = chaseTarget;
        chaseTarget = null; chaseLastPoint = null;
        if (cat.mode === 'chase') {
          cat.mode = 'auto';
          if (cat.action === 'chase') { gen = null; if (last) settlePoint = clampToFloor(last.x, last.y); }
        }
      }
    }

    function setLaser(on) {
      on = !!on;
      if (on === laserOn) return;
      laserOn = on;
      touch();
      if (on) {
        if (cat.mode === 'chase') { cat.mode = 'auto'; chaseTarget = null; }
        if (cat.mode === 'auto' && cat.posture !== 'air' && cat.action !== 'fall' && cat.action !== 'slip') gen = null;
      } else if (cat.action === 'laser') { pendingSearch = true; if (cat.posture !== 'air') gen = null; }   // mid-jump: let it land first
    }

    function goTo(px, py) {
      if (cat.mode !== 'auto' || cat.posture === 'sleep' || cat.posture === 'air' || laserOn) return false;
      touch();
      if (chance(P.tapIgnoreChance + mood.annoy * 0.4)) {
        start('ignoreYou', (function* () { yield* toLoaf(); if (!cat.surface) yield* play('slowBlink'); yield* loafFor(rand(3000, 6000)); })());
        return false;
      }
      var p = clampToFloor(px, py);
      start('goto', (function* () {
        yield* toStand();
        var d = Math.abs(p.x - cat.x) + Math.abs(p.y - cat.y);
        yield* moveTo(p.x, p.y, d > s(P.chase.runDistance) ? 'run' : 'walk');
        yield* loafFor(rand(4000, 9000));
      })());
      return true;
    }

    function command(name) {
      if (name === 'toy:yarn') { spawnToy('yarn'); return true; }
      if (name === 'toy:fish') { spawnToy('fish'); return true; }
      if (name === 'toy:clear') { toys = []; heldToy = null; pendingToy = null; touch(); return true; }
      if (cat.mode === 'drag' || cat.posture === 'air') return false;
      var b = behaviors[name] || reactions[name];
      if (!b) return false;
      touch();
      lastAction = name;
      start(name, b());
      return true;
    }

    // ---------- rendering ----------
    function currentCell() {
      if (look.col >= 0 && anim.name === 'sitUpright') return { row: 9, col: look.col, look: true };
      return { row: anim.def.row, col: anim.def.frames[anim.i] };
    }
    function isFlipped() {
      if (look.col >= 0 && anim.name === 'sitUpright') return false;
      var f = anim.def.faces;
      return (f === 'right' && cat.dir < 0) || (f === 'left' && cat.dir > 0);
    }
    function getHitRect() {
      var c = currentCell(), b = sheet.frameBoxes[c.row][c.col], x0 = b[0], x1 = b[2];
      if (isFlipped()) { x0 = sheet.cell - b[2]; x1 = sheet.cell - b[0]; }
      var ax = sheet.anchor.x, ay = sheet.anchor.y;
      return { x: cat.x + (x0 - ax) * E.scale, y: cat.y + (b[1] - ay) * E.scale, width: (x1 - x0) * E.scale, height: (b[3] - b[1]) * E.scale };
    }
    function getHitRects() {
      var out = [getHitRect()];
      for (var i = 0; i < toys.length; i++) out.push(toyRect(toys[i], 6));
      return out;
    }
    function hitTest(px, py, pad) {
      var r = getHitRect(); pad = pad || 0;
      return px >= r.x - pad && px <= r.x + r.width + pad && py >= r.y - pad && py <= r.y + r.height + pad;
    }
    function getRenderState() {
      var c = currentCell(), flip = isFlipped();
      var fx = [], tz = [], i;
      for (i = 0; i < effects.length; i++) {
        var f = effects[i], age = (now - f.born) / f.life;
        fx.push({ type: f.type, x: f.x, y: f.y, alpha: age < 0.15 ? age / 0.15 : age > 0.7 ? (1 - age) / 0.3 : 1 });
      }
      for (i = 0; i < toys.length; i++) {
        var t = toys[i], frame;
        if (t.type === 'yarn') frame = sheet.toys.yarnFrames[Math.floor(t.dist / (s(36) * Math.PI / 4)) % 4];
        else frame = t.bitten ? sheet.toys.fishBitten : sheet.toys.fish;
        tz.push({ type: t.type, frame: frame, x: t.x, y: t.y, inPaws: t.inPaws, id: t.id });
      }
      return {
        row: c.row, col: c.col, flip: flip,
        x: cat.x, y: cat.y, scale: E.scale,
        cell: sheet.cell, anchorX: sheet.anchor.x, anchorY: sheet.anchor.y,
        drawX: cat.x - (flip ? sheet.cell - sheet.anchor.x : sheet.anchor.x) * E.scale,
        drawY: cat.y - sheet.anchor.y * E.scale,
        clip: c.look ? 'look' : anim.name, action: cat.action, posture: cat.posture, mode: cat.mode,
        onWindow: cat.surface ? cat.surface.wid : null,
        mood: { energy: mood.energy, annoy: mood.annoy, play: mood.play },
        effects: fx, toys: tz,
        laser: laserOn && ptr ? { x: ptr.x, y: ptr.y } : null
      };
    }

    function on(fn) { listeners.push(fn); }
    function emit(type, value) { for (var i = 0; i < listeners.length; i++) { try { listeners[i](type, value); } catch (e) { /* host bug */ } } }

    // ---------- init ----------
    setEnv(env);
    cat.x = options.x != null ? options.x : (groundMinX() + groundMaxX()) / 2;
    cat.y = options.y != null ? options.y : E.floorMaxY;
    cat.dir = chance(0.5) ? -1 : 1;
    setClip('idle');
    lastAction = 'loaf';
    start('loaf', behaviors.loaf());

    return {
      tick: tick, poke: poke, grab: grab, dragTo: dragTo, drop: drop,
      setPointer: setPointer, setChaseTarget: setChaseTarget, goTo: goTo, command: command,
      setEnv: setEnv, setSurfaces: setSurfaces, setLaser: setLaser,
      hitTest: hitTest, getHitRect: getHitRect, getHitRects: getHitRects,
      hitToy: hitToy, grabToy: grabToy, dragToy: dragToy, releaseToy: releaseToy,
      getRenderState: getRenderState,
      isHeld: function () { return cat.mode === 'drag' || !!heldToy; },
      on: on
    };
  }

  return { createCat: createCat, version: 3 };
});
