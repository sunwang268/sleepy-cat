/*
 * cat-core.js — the shared brain of the sleepy cat.
 *
 * One file, three platforms:
 *   - Windows / macOS: loaded by the Electron renderer with a <script> tag.
 *   - iOS: evaluated inside JavaScriptCore by CatBrain.swift.
 *
 * It has no DOM, timers or platform APIs. The host calls tick(dt) every frame,
 * feeds input (poke / grab / drag / drop / chase target) and draws whatever
 * getRenderState() returns. Animation timings and personality weights come
 * from cat.json, so tuning the cat there changes it everywhere.
 *
 * Coordinates: host points (CSS px on desktop, pt on iOS). (x, y) is the point
 * between the cat's feet. Sprite-space distances and speeds in cat.json are
 * multiplied by env.scale.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CatCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createCat(config, env, options) {
    options = options || {};
    var random = options.random || Math.random;
    var clips = config.clips;
    var P = config.personality;
    var sheet = config.sheet;

    // ---------- helpers ----------
    function rand(a, b) { return a + (b - a) * random(); }
    function randRange(r) { return rand(r[0], r[1]); }
    function randInt(a, b) { return Math.floor(rand(a, b + 1)); }
    function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
    function pickWeighted(weights) {
      var total = 0, k;
      for (k in weights) total += Math.max(0, weights[k]);
      if (total <= 0) return null;
      var r = random() * total;
      for (k in weights) { r -= Math.max(0, weights[k]); if (r <= 0) return k; }
      return k;
    }

    // ---------- state ----------
    var E = {};
    var cat = {
      x: 0, y: 0, dir: 1, vx: 0, vy: 0,
      posture: 'loaf',          // stand | loaf | sit | sleep | air
      action: 'loaf',
      mode: 'auto',             // auto | chase | drag
      justWoke: false
    };
    var now = 0, dt = 16;
    var anim = null;
    var gen = null;
    var lastAction = null;
    var pokeTimes = [];
    var chaseTarget = null, chaseLastMoveAt = 0, chaseLastPoint = null, settlePoint = null;
    var dragOffset = { x: 0, y: 0 }, dragHistory = [];
    var listeners = [];

    function s(v) { return v * E.scale; }
    function margin() { return s(70); }
    function minX() { return E.left + margin(); }
    function maxX() { return E.right - margin(); }
    function clampToFloor(px, py) {
      return { x: clamp(px, minX(), maxX()), y: clamp(py, E.floorMinY, E.floorMaxY) };
    }

    function setEnv(next) {
      E.width = next.width; E.height = next.height;
      E.scale = next.scale || 1;
      E.left = next.left != null ? next.left : 0;
      E.right = next.right != null ? next.right : next.width;
      E.floorMinY = next.floorMinY != null ? next.floorMinY : next.floorY;
      E.floorMaxY = next.floorMaxY != null ? next.floorMaxY : next.floorY;
      E.napSpots = next.napSpots && next.napSpots.length ? next.napSpots : null;
      if (cat.mode !== 'drag') {
        var c = clampToFloor(cat.x, cat.y);
        cat.x = c.x;
        if (cat.posture !== 'air') cat.y = c.y;
      }
    }

    // ---------- animation player ----------
    function frameDuration(def, i) {
      return def.durations ? def.durations[i] : def.ms;
    }
    function setClip(name, o) {
      o = o || {};
      var def = clips[name];
      if (!def) throw new Error('Unknown clip ' + name);
      anim = {
        name: name, def: def, t: 0, done: false,
        reverse: !!o.reverse,
        loop: o.loop != null ? o.loop : def.loop,
        rate: o.rate || 1,
        i: o.reverse ? def.frames.length - 1 : 0
      };
    }
    function stepAnim(ms) {
      if (!anim || anim.done) return;
      var def = anim.def, n = def.frames.length;
      anim.t += ms * anim.rate;
      var guard = 0;
      while (anim.t >= frameDuration(def, anim.i) && guard++ < 64) {
        anim.t -= frameDuration(def, anim.i);
        var next = anim.i + (anim.reverse ? -1 : 1);
        if (next >= n || next < 0) {
          if (anim.loop) next = anim.reverse ? n - 1 : 0;
          else { anim.done = true; anim.t = 0; break; }
        }
        anim.i = next;
      }
    }

    // ---------- primitive steps (generators) ----------
    function* play(name, o) { setClip(name, o); while (!anim.done) yield; }
    function* hold(name, ms, o) {
      setClip(name, o); var end = now + ms;
      while (now < end) yield;
    }
    function face(tx) { if (Math.abs(tx - cat.x) > 0.5) cat.dir = tx > cat.x ? 1 : -1; }
    function* moveTo(tx, ty, clipName, speedMul) {
      var t = clampToFloor(tx, ty);
      face(t.x);
      setClip(clipName);
      var speed = s(clips[clipName].speed) * (speedMul || 1);
      while (true) {
        var dx = t.x - cat.x, dy = t.y - cat.y;
        var d = Math.sqrt(dx * dx + dy * dy);
        var step = speed * dt / 1000;
        if (d <= step || d < 0.5) { cat.x = t.x; cat.y = t.y; break; }
        cat.x += dx / d * step; cat.y += dy / d * step;
        yield;
      }
    }
    function* jump(distance) {
      setClip('jump');
      var air = clips.jump.airFrames, airMs = 0, i;
      for (i = air[0]; i <= air[1]; i++) airMs += frameDuration(clips.jump, i);
      while (!anim.done) {
        if (anim.i >= air[0] && anim.i <= air[1] && distance) {
          cat.x = clamp(cat.x + cat.dir * s(distance) * dt / airMs, minX(), maxX());
        }
        yield;
      }
      cat.posture = 'stand';
    }

    // ---------- posture transitions ----------
    function* toStand() {
      if (cat.posture === 'sleep') { yield* play('stretch'); }
      else if (cat.posture === 'loaf') {
        yield* play('sitDown', { reverse: true, rate: 1.4 });
        if (random() < 0.25) yield* play('stretch');
      }
      cat.posture = 'stand';
    }
    function* toLoaf() {
      if (cat.posture === 'loaf') return;
      if (cat.posture === 'sleep') { yield* hold('squint', 500); cat.posture = 'loaf'; return; }
      yield* play('sitDown');
      cat.posture = 'loaf';
    }
    function* toSit() {
      if (cat.posture === 'sit') return;
      if (cat.posture === 'loaf') yield* play('sitDown', { reverse: true, rate: 1.4 });
      else if (cat.posture === 'sleep') { yield* play('stretch'); }
      cat.posture = 'sit';
      setClip('sitUpright');
    }

    // Lie in a loaf with crossed paws, slow-blinking and occasionally blepping.
    function* loafFor(ms) {
      yield* toLoaf();
      var end = now + ms;
      setClip('idle');
      var nextBlink = now + randRange(P.blinkEverySeconds) * 1000;
      while (now < end) {
        yield;
        if (now >= nextBlink) {
          if (random() < P.blepChance) yield* play('blep');
          else yield* play('slowBlink');
          setClip('idle');
          nextBlink = now + randRange(P.blinkEverySeconds) * 1000;
        }
      }
    }

    // ---------- behaviors ----------
    var behaviors = {
      loaf: function* () { yield* loafFor(randRange(P.loafSeconds) * 1000); },

      nap: function* () {
        var spot = pickNapSpot();
        if (Math.abs(spot.x - cat.x) > s(30) || Math.abs(spot.y - cat.y) > s(10)) {
          yield* toStand();
          yield* moveTo(spot.x, spot.y, 'walk', 0.85);
        }
        yield* toLoaf();
        var blinks = randInt(P.drowsyBlinksBeforeNap[0], P.drowsyBlinksBeforeNap[1]);
        for (var b = 0; b < blinks; b++) { yield* hold('idle', rand(600, 1400)); yield* play('slowBlink', { rate: 0.75 }); }
        cat.posture = 'sleep';
        yield* hold('sleep', randRange(P.napSeconds) * 1000);
        cat.justWoke = true;
      },

      wander: function* () {
        yield* toStand();
        var d = s(randRange(P.wanderDistance));
        var dir = random() < 0.5 ? -1 : 1;
        if (cat.x + dir * d > maxX() || cat.x + dir * d < minX()) dir = -dir;
        var ty = E.floorMinY + random() * (E.floorMaxY - E.floorMinY);
        yield* moveTo(cat.x + dir * d, ty, 'walk');
        yield* hold('standLook', rand(500, 1600));
      },

      sitStare: function* () {
        yield* toSit();
        yield* hold('sitUpright', randRange(P.sitStareSeconds) * 1000);
      },

      stretch: function* () {
        if (cat.posture !== 'stand') yield* toStand();
        if (anim && anim.name !== 'stretch') yield* play('stretch');
        cat.posture = 'stand';
        yield* hold('standLook', rand(300, 900));
      },

      play: function* () {
        yield* toSit();
        var n = random() < 0.35 ? 2 : 1;
        for (var k = 0; k < n; k++) yield* play('play');
        cat.posture = 'sit';
        yield* hold('sitUpright', rand(800, 1800));
      },

      zoomies: function* () {
        // From zero to full speed, for no reason at all.
        yield* toStand();
        var legs = randInt(P.zoomiesLegs[0], P.zoomiesLegs[1]);
        for (var k = 0; k < legs; k++) {
          var span = maxX() - minX();
          var tx = cat.x < minX() + span / 2 ? rand(minX() + span * 0.55, maxX()) : rand(minX(), minX() + span * 0.45);
          var ty = E.floorMinY + random() * (E.floorMaxY - E.floorMinY);
          yield* moveTo(tx, ty, 'run', rand(0.85, 1.15));
          if (random() < 0.45) { yield* jump(rand(0, 60)); }
        }
        // ...and act like nothing happened.
        yield* toSit();
        yield* hold('sitUpright', rand(1200, 2400));
        yield* loafFor(rand(4000, 9000));
      },

      hop: function* () {
        yield* toStand();
        if (random() < 0.5) cat.dir = -cat.dir;
        yield* jump(randRange(P.hopDistance));
        yield* hold('standLook', rand(400, 1000));
      }
    };

    // Reactions to a poke / tap.
    var reactions = {
      slowBlink: function* () { yield* toLoaf(); yield* play('slowBlink', { rate: 0.8 }); yield* loafFor(rand(3000, 7000)); },
      blep: function* () { yield* toLoaf(); yield* play('blep'); yield* loafFor(rand(3000, 7000)); },
      swat: function* () { yield* toSit(); yield* play('play', { rate: 1.2 }); cat.posture = 'sit'; yield* hold('sitUpright', rand(900, 1800)); },
      hop: function* () { yield* toStand(); yield* jump(0); yield* hold('standLook', 700); },
      walkAway: function* () {
        yield* toStand();
        var d = s(rand(110, 220)), dir = random() < 0.5 ? -1 : 1;
        if (cat.x + dir * d > maxX() || cat.x + dir * d < minX()) dir = -dir;
        yield* moveTo(cat.x + dir * d, cat.y, 'walk', 1.2);
        yield* loafFor(rand(3000, 6000));
      },
      zoomies: function* () { yield* behaviors.zoomies(); },
      grumpyWake: function* () {
        yield* hold('squint', 600); // half-lidded, unimpressed
        cat.posture = 'loaf';
        yield* play('slowBlink', { rate: 0.7 });
        if (random() < P.sleepyPokeBackToSleepChance) {
          yield* hold('idle', rand(800, 1600));
          cat.posture = 'sleep';
          yield* hold('sleep', randRange(P.napSeconds) * 600);
          cat.justWoke = true;
        } else {
          yield* play('stretch'); cat.posture = 'stand';
        }
      },
      landed: function* () {
        yield* play('land');
        cat.posture = 'stand';
        yield* toSit();
        yield* hold('sitUpright', rand(700, 1200));
        yield* loafFor(rand(1500, 3000)); // slow blink of disapproval comes with the loaf
      }
    };

    function pickNapSpot() {
      if (E.napSpots) {
        var spot = E.napSpots[Math.floor(random() * E.napSpots.length)];
        var jitter = spot.jitter != null ? spot.jitter : s(40);
        return clampToFloor(spot.x + rand(-jitter, jitter), spot.y != null ? spot.y : E.floorMaxY);
      }
      return { x: cat.x, y: cat.y };
    }

    function chooseNext() {
      if (cat.justWoke) {
        cat.justWoke = false;
        if (random() < P.postNapZoomiesChance) return 'zoomies';
        return 'stretch';
      }
      var w = {}, k;
      for (k in P.autoActions) w[k] = P.autoActions[k];
      var pb = P.postureBias[cat.posture];
      if (pb) for (k in pb) if (w[k] != null) w[k] *= pb[k];
      var hour = new Date().getHours(), nh = P.nightHours;
      var night = nh[0] > nh[1] ? (hour >= nh[0] || hour < nh[1]) : (hour >= nh[0] && hour < nh[1]);
      if (night) for (k in P.nightBias) if (w[k] != null) w[k] *= P.nightBias[k];
      if (lastAction && w[lastAction] != null) w[lastAction] *= P.repeatPenalty;
      return pickWeighted(w) || 'loaf';
    }

    function start(name, g) {
      cat.action = name;
      gen = g;
      emit('action', name);
    }
    function startAuto() {
      var name = chooseNext();
      lastAction = name;
      start(name, behaviors[name]());
    }

    // ---------- chase (cursor / finger) ----------
    function* chaseLoop() {
      var C = P.chase;
      while (cat.mode === 'chase' && chaseTarget) {
        var t = clampToFloor(chaseTarget.x, chaseTarget.y);
        var dx = t.x - cat.x, dy = t.y - cat.y;
        var d = Math.sqrt(dx * dx + dy * dy);
        var idleFor = (now - chaseLastMoveAt) / 1000;
        if (d > s(C.nearDistance)) {
          if (cat.posture !== 'stand') {
            if (cat.posture === 'sleep' && idleFor < 1) { yield* play('stretch'); }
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
          // Arrived next to the cursor / finger.
          if (cat.posture === 'stand') {
            if (random() < C.swatChance) { yield* play('play'); cat.posture = 'sit'; }
            else yield* toSit();
          }
          if (idleFor > C.napAfterSeconds && cat.posture !== 'sleep') {
            yield* toLoaf(); yield* play('slowBlink', { rate: 0.7 });
            cat.posture = 'sleep'; setClip('sleep');
          } else if (idleFor > C.boredAfterSeconds && cat.posture === 'sit') {
            yield* toLoaf(); setClip('idle');
          } else if (cat.posture === 'loaf' && anim.name === 'idle' && random() < dt / 6000) {
            yield* play(random() < P.blepChance ? 'blep' : 'slowBlink'); setClip('idle');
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
      if (cat.mode === 'drag') return;
      var guard = 0;
      while (guard++ < 4) {
        if (!gen) {
          if (cat.mode === 'chase' && chaseTarget) start('chase', chaseLoop());
          else if (settlePoint) { var p = settlePoint; settlePoint = null; start('settle', settle(p)); }
          else startAuto();
        }
        var r = gen.next();
        if (!r.done) break;
        gen = null;
      }
    }

    function* settle(p) {
      // After a finger drag ends: finish walking to the last point, then loaf.
      if (cat.posture === 'stand') yield* moveTo(p.x, p.y, 'walk');
      yield* loafFor(rand(5000, 10000));
    }

    function* fall() {
      cat.posture = 'air';
      var floorY = clamp(cat.y, E.floorMinY, E.floorMaxY);
      if (cat.y < E.floorMinY) floorY = E.floorMinY + random() * (E.floorMaxY - E.floorMinY) * 0.3;
      setClip('fall');
      while (cat.y < floorY) {
        cat.vy += s(P.gravity) * dt / 1000;
        cat.y = Math.min(floorY, cat.y + cat.vy * dt / 1000);
        cat.x += cat.vx * dt / 1000;
        cat.vx *= 0.985;
        if (cat.x < minX() || cat.x > maxX()) { cat.x = clamp(cat.x, minX(), maxX()); cat.vx = -cat.vx * 0.4; }
        if (Math.abs(cat.vx) > 5) cat.dir = cat.vx > 0 ? 1 : -1;
        yield;
      }
      cat.y = floorY; cat.vx = 0; cat.vy = 0;
      cat.x = clamp(cat.x, minX(), maxX());
      yield* reactions.landed();
    }

    function poke() {
      if (cat.mode === 'drag') return;
      pokeTimes.push(now);
      var win = P.annoyedWindowSeconds * 1000;
      while (pokeTimes.length && now - pokeTimes[0] > win) pokeTimes.shift();
      emit('poke', pokeTimes.length);
      if (cat.mode === 'chase') { start('swat', reactions.swat()); return; }
      var name;
      if (cat.posture === 'sleep') name = 'grumpyWake';
      else if (pokeTimes.length >= P.annoyedAfterPokes) { name = random() < 0.5 ? 'zoomies' : 'walkAway'; pokeTimes = []; }
      else name = pickWeighted(P.pokeReactions);
      start(name, reactions[name]());
    }

    function grab(px, py) {
      cat.mode = 'drag';
      cat.posture = 'air';
      gen = null;
      dragOffset.x = cat.x - px; dragOffset.y = cat.y - py;
      dragHistory = [{ x: px, y: py, t: now }];
      setClip('dangle');
      cat.action = 'held';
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
    function drop() {
      if (cat.mode !== 'drag') return;
      var a = dragHistory[0], b = dragHistory[dragHistory.length - 1];
      var span = Math.max(16, b.t - a.t);
      cat.vx = clamp((b.x - a.x) / span * 1000, -1500, 1500);
      cat.vy = clamp((b.y - a.y) / span * 1000, -900, 900) * 0.3;
      cat.mode = chaseTarget ? 'chase' : 'auto';
      start('fall', fall());
    }

    function setChaseTarget(p) {
      if (p) {
        var moved = chaseLastPoint ? Math.abs(p.x - chaseLastPoint.x) + Math.abs(p.y - chaseLastPoint.y) : Infinity;
        // A napping cat only wakes up for a decent movement; otherwise any wiggle counts.
        var threshold = cat.posture === 'sleep' ? s(P.chase.wakeMoveDistance) : s(4);
        if (moved > threshold) { chaseLastMoveAt = now; chaseLastPoint = { x: p.x, y: p.y }; }
        chaseTarget = { x: p.x, y: p.y };
        if (cat.mode === 'auto') { cat.mode = 'chase'; if (cat.action !== 'fall') gen = null; }
      } else {
        var last = chaseTarget;
        chaseTarget = null; chaseLastPoint = null;
        if (cat.mode === 'chase') {
          cat.mode = 'auto';
          if (cat.action === 'chase') { gen = null; if (last) settlePoint = clampToFloor(last.x, last.y); }
        }
      }
    }

    function goTo(px, py) {
      // "Come here." A sleepy cat considers it.
      if (cat.mode !== 'auto' || cat.posture === 'sleep') return false;
      if (random() < P.tapIgnoreChance) {
        start('ignore', (function* () { yield* toLoaf(); yield* play('slowBlink'); yield* loafFor(rand(3000, 6000)); })());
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
      // Host shortcuts, e.g. from a tray menu: 'nap', 'zoomies', 'stretch', 'play'...
      if (cat.mode === 'drag' || !behaviors[name]) return false;
      lastAction = name;
      start(name, behaviors[name]());
      return true;
    }

    function hitTest(px, py, pad) {
      var r = getHitRect(); pad = pad || 0;
      return px >= r.x - pad && px <= r.x + r.width + pad && py >= r.y - pad && py <= r.y + r.height + pad;
    }

    function currentCell() {
      var def = anim.def;
      return { row: def.row, col: def.frames[anim.i] };
    }
    function isFlipped() {
      var f = anim.def.faces;
      return (f === 'right' && cat.dir < 0) || (f === 'left' && cat.dir > 0);
    }
    function getHitRect() {
      var c = currentCell(), b = sheet.frameBoxes[c.row][c.col];
      var x0 = b[0], x1 = b[2];
      if (isFlipped()) { x0 = sheet.cell - b[2]; x1 = sheet.cell - b[0]; }
      var ax = sheet.anchor.x, ay = sheet.anchor.y;
      return { x: cat.x + (x0 - ax) * E.scale, y: cat.y + (b[1] - ay) * E.scale, width: (x1 - x0) * E.scale, height: (b[3] - b[1]) * E.scale };
    }
    function getRenderState() {
      var c = currentCell();
      return {
        row: c.row, col: c.col, flip: isFlipped(),
        x: cat.x, y: cat.y, scale: E.scale,
        cell: sheet.cell, anchorX: sheet.anchor.x, anchorY: sheet.anchor.y,
        drawX: cat.x - (isFlipped() ? sheet.cell - sheet.anchor.x : sheet.anchor.x) * E.scale,
        drawY: cat.y - sheet.anchor.y * E.scale,
        clip: anim.name, action: cat.action, posture: cat.posture, mode: cat.mode
      };
    }

    function on(fn) { listeners.push(fn); }
    function emit(type, value) { for (var i = 0; i < listeners.length; i++) { try { listeners[i](type, value); } catch (e) { /* host bug, ignore */ } } }

    // ---------- init ----------
    setEnv(env);
    cat.x = options.x != null ? options.x : (minX() + maxX()) / 2;
    cat.y = options.y != null ? options.y : E.floorMaxY;
    cat.dir = random() < 0.5 ? -1 : 1;
    setClip('idle');
    lastAction = 'loaf';
    start('loaf', behaviors.loaf());

    return {
      tick: tick,
      poke: poke,
      grab: grab, dragTo: dragTo, drop: drop,
      setChaseTarget: setChaseTarget,
      command: command,
      goTo: goTo,
      setEnv: setEnv,
      hitTest: hitTest,
      getHitRect: getHitRect,
      getRenderState: getRenderState,
      isHeld: function () { return cat.mode === 'drag'; },
      on: on
    };
  }

  return { createCat: createCat, version: 1 };
});
