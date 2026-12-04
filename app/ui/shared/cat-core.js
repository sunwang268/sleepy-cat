/*
 * cat-core.js v2 — the shared brain of the sleepy cat.
 *
 * Loaded by the desktop app (Tauri webview) and the browser preview.
 * No DOM or timers: the host calls tick(dt) every frame, feeds input and draws
 * whatever getRenderState() returns. Timings and weights live in cat.json.
 *
 * What makes it feel alive:
 *  - Mood: energy (tired cats nap, rested cats play), annoyance (pokes add up and
 *    lead to a turned back), playfulness (builds while idle, spent on hunts/zoomies).
 *  - Attention: a sitting cat lazily turns its head toward the cursor, loses interest,
 *    glances at "flies", and wins staring contests by looking away.
 *  - Cat logic: kneads before naps, yawns, stretches after waking, grooms after
 *    something embarrassing (a missed pounce, a fright, a fall), scratches screen
 *    edges, gets startled by fast swipes, purrs when petted, is livelier at dusk/dawn.
 *  - Small timing jitter on every frame so loops never look mechanical.
 *
 * Coordinates: host points. (x, y) is the point between the cat's feet.
 * Input: poke(), grab/dragTo/drop, setPointer(p|null) (where the cursor is, always),
 *        setChaseTarget(p|null) (chase mode), goTo(x, y), command(name).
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
    var clips = config.clips;
    var P = config.personality;
    var M = P.mood, A = P.attention;
    var sheet = config.sheet;

    // ---------- helpers ----------
    function rand(a, b) { return a + (b - a) * random(); }
    function randRange(r) { return rand(r[0], r[1]); }
    function randInt(a, b) { return Math.floor(rand(a, b + 1)); }
    function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
    function chance(p) { return random() < p; }
    function pickWeighted(weights) {
      var total = 0, k;
      for (k in weights) total += Math.max(0, weights[k]);
      if (total <= 0) return null;
      var r = random() * total;
      for (k in weights) { r -= Math.max(0, weights[k]); if (r <= 0) return k; }
      return k;
    }
    function hourIn(h, range) { return range[0] <= range[1] ? h >= range[0] && h < range[1] : h >= range[0] || h < range[1]; }

    // ---------- state ----------
    var E = {};
    var cat = { x: 0, y: 0, dir: 1, vx: 0, vy: 0, posture: 'loaf', action: 'loaf', mode: 'auto', justWoke: false };
    var mood = { energy: M.startEnergy, annoy: 0, play: 0.3 };
    var now = 0, dt = 16;
    var anim = null, gen = null, lastAction = null;
    var chaseTarget = null, chaseLastMoveAt = 0, chaseLastPoint = null, settlePoint = null;
    var dragOffset = { x: 0, y: 0 }, dragHistory = [];
    var listeners = [];
    var effects = [], nextZ = 0;

    // Pointer (always fed by the host when it knows where the cursor is).
    var ptr = null, ptrT = 0, ptrSpeed = 0, ptrMovedAt = -1e9, ptrStillSince = 0, overSince = null;
    var lastStartle = -1e9, burstArmed = true;
    // Head direction while sitting: -1 = straight at you, else a column of the head-look row.
    var LOOK = { up: 0, down: 1, right: 2, left: 3, upRight: 4, upLeft: 5 };
    var look = { col: -1, want: -1, wantSince: 0, react: 400, holdUntil: 0, nextGlance: 0, stareSince: null };

    function s(v) { return v * E.scale; }
    function margin() { return s(70); }
    function minX() { return E.left + margin(); }
    function maxX() { return E.right - margin(); }
    function clampToFloor(px, py) { return { x: clamp(px, minX(), maxX()), y: clamp(py, E.floorMinY, E.floorMaxY) }; }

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
      face(t.x);
      setClip(clipName, o && o.rate ? { rate: o.rate } : null);
      var speed = s(clips[clipName].speed) * (speedMul || 1);
      if (clipName === 'walk') speed *= 0.8 + 0.3 * mood.energy; // sleepy cats amble
      while (true) {
        var dx = t.x - cat.x, dy = t.y - cat.y, d = Math.sqrt(dx * dx + dy * dy);
        var step = speed * dt / 1000;
        if (d <= step || d < 0.5) { cat.x = t.x; cat.y = t.y; break; }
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
    function* toStand() {
      if (cat.posture === 'stand') return;
      if (cat.posture === 'sleep') yield* play('stretch');
      else if (cat.posture === 'loaf') {
        yield* play('sitDown', { reverse: true, rate: 1.4 });
        if (chance(0.2)) yield* play('stretch');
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
      if (cat.posture === 'sit') { setClip('sitUpright'); return; }
      if (cat.posture === 'loaf') yield* play('sitDown', { reverse: true, rate: 1.4 });
      else if (cat.posture === 'sleep') yield* play('stretch');
      cat.posture = 'sit';
      setClip('sitUpright');
    }

    // Loaf with crossed paws, slow-blinking, sometimes blepping or yawning.
    function* loafFor(ms) {
      yield* toLoaf();
      var end = now + ms;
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

    function pickNapSpot() {
      if (E.napSpots) {
        var spot = E.napSpots[Math.floor(random() * E.napSpots.length)];
        var jitter = spot.jitter != null ? spot.jitter : s(40);
        return clampToFloor(spot.x + rand(-jitter, jitter), spot.y != null ? spot.y : E.floorMaxY);
      }
      return { x: cat.x, y: cat.y };
    }

    function pointerRecent(ms) { return ptr && now - ptrMovedAt < (ms || 3000); }
    function headPoint() { return { x: cat.x, y: cat.y - s(125) }; }

    // ---------- behaviors ----------
    var behaviors = {
      loaf: function* () { yield* loafFor(randRange(P.loafSeconds) * 1000); },

      nap: function* () {
        var spot = pickNapSpot();
        if (Math.abs(spot.x - cat.x) > s(30) || Math.abs(spot.y - cat.y) > s(10)) {
          yield* toStand();
          yield* moveTo(spot.x, spot.y, 'walk', 0.85);
        }
        if (chance(P.yawnBeforeNapChance)) yield* yawnSeq();
        if (chance(P.kneadBeforeNapChance)) {
          // Making biscuits, then flopping down where it kneaded.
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
        yield* toStand(); // stretch
        var w = P.wake, r = random();
        if (r < w.zoomies && mood.energy > 0.5) yield* behaviors.zoomies();
        else if (r < w.zoomies + w.groom) yield* groomSeq();
        else if (r < w.zoomies + w.groom + w.yawn) { yield* yawnSeq(); yield* hold('sitUpright', rand(800, 1600)); }
      },

      wander: function* () {
        yield* toStand();
        var d = s(randRange(P.wanderDistance)), dir = chance(0.5) ? -1 : 1;
        if (cat.x + dir * d > maxX() || cat.x + dir * d < minX()) dir = -dir;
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
        yield* toStand();
        var legs = randInt(P.zoomiesLegs[0], P.zoomiesLegs[1]);
        for (var k = 0; k < legs; k++) {
          var span = maxX() - minX();
          var tx = cat.x < minX() + span / 2 ? rand(minX() + span * 0.55, maxX()) : rand(minX(), minX() + span * 0.45);
          var ty = E.floorMinY + random() * (E.floorMaxY - E.floorMinY);
          yield* moveTo(tx, ty, 'run', rand(0.85, 1.15));
          if (chance(0.35)) yield* jump(rand(0, 60));
          else if (chance(0.2)) { yield* scratchSeq(); }
        }
        mood.play *= 0.3;
        // ...and act like nothing happened.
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
        yield* toStand();
        yield* scratchSeq();
        yield* hold('standLook', rand(600, 1400));
        yield* maybeGroom(0.25);
      },

      hunt: function* () { yield* huntSeq(); },

      // Sits up because the cursor moved; head-tracking does the rest.
      notice: function* () {
        yield* sitFor(rand(3000, 7000));
        if (mood.play > 0.45 && pointerRecent(1500) && chance(0.35)) yield* huntSeq();
        else yield* loafFor(rand(3000, 8000));
      }
    };

    function* scratchSeq() {
      var right = cat.x > (E.left + E.right) / 2;
      var tx = right ? E.right - s(72) : E.left + s(72);
      if (Math.abs(tx - cat.x) > 2) yield* moveTo(tx, cat.y, mood.energy > 0.7 && chance(0.4) ? 'run' : 'walk', 1.6, { raw: true });
      cat.dir = right ? 1 : -1;
      yield* play('climbUp');
      yield* hold('scratch', loopLength('scratch') * randInt(P.scratchCycles[0], P.scratchCycles[1]));
      yield* play('climbDown');
      cat.posture = 'stand';
      cat.x = clamp(cat.x, minX(), maxX());
    }

    function* huntSeq() {
      yield* toStand();
      function targetX() {
        if (pointerRecent(4000) && Math.abs(ptr.x - cat.x) < s(A.range)) return clamp(ptr.x, minX(), maxX());
        return clamp(cat.x + (chance(0.5) ? 1 : -1) * s(rand(90, 200)), minX(), maxX()); // an imaginary bug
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
      var dist = clamp(Math.abs(tx - cat.x) - s(30), s(40), s(200)), dir = cat.dir;
      setClip('pounce');
      var dur = anim.cur;
      while (!anim.done) { cat.x = clamp(cat.x + dir * dist * dt / dur, minX(), maxX()); yield; }
      yield* play('pounceLand'); // missed. obviously on purpose.
      cat.posture = 'stand';
      mood.play *= 0.35;
      mood.energy = clamp(mood.energy - 0.04, 0, 1);
      if (chance(0.55)) yield* groomSeq(); // displacement grooming
      else yield* hold('standLook', rand(500, 1200));
    }

    // ---------- reactions ----------
    var reactions = {
      slowBlink: function* () { yield* toLoaf(); yield* play('slowBlink', { rate: 0.8 }); yield* loafFor(rand(3000, 7000)); },
      blep: function* () { yield* toLoaf(); yield* play('blep'); yield* loafFor(rand(3000, 7000)); },
      swat: function* () { yield* toSit(); yield* play('play', { rate: 1.2 }); cat.posture = 'sit'; yield* sitFor(rand(900, 1800)); },
      hop: function* () { yield* toStand(); yield* jump(0); yield* hold('standLook', 700); },
      yawn: function* () { yield* yawnSeq(); yield* loafFor(rand(2500, 5000)); },
      walkAway: function* () {
        yield* toStand();
        var d = s(rand(110, 220)), dir = chance(0.5) ? -1 : 1;
        if (cat.x + dir * d > maxX() || cat.x + dir * d < minX()) dir = -dir;
        yield* moveTo(cat.x + dir * d, cat.y, 'walk', 1.2);
        yield* loafFor(rand(3000, 6000));
      },
      ignore: function* () {
        // Turns its back. Swishes the tail. One side-eye to check you noticed.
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
        yield* hold('squint', 600);
        cat.posture = 'loaf';
        yield* play('slowBlink', { rate: 0.7 });
        if (chance(P.sleepyPokeBackToSleepChance)) {
          yield* hold('idle', rand(800, 1600));
          cat.posture = 'sleep';
          yield* hold('sleep', randRange(P.napSeconds) * 600);
          cat.justWoke = true;
        } else { yield* play('stretch'); cat.posture = 'stand'; }
      },
      landed: function* () {
        yield* play('land');
        cat.posture = 'stand';
        yield* sitFor(rand(700, 1200));
        if (chance(0.5)) yield* groomSeq(); // regaining dignity
        yield* loafFor(rand(1500, 3000));
      },
      startle: function* () {
        cat.posture = 'stand';
        yield* play('startle');
        mood.energy = clamp(mood.energy + 0.1, 0, 1);
        if (chance(0.6)) yield* groomSeq();
        else if (chance(0.5)) yield* behaviors.zoomies();
        else yield* hold('standLook', rand(800, 1500));
      },
      pet: function* () {
        // Eyes closed, purring, hearts. Stops when your hand does.
        var asleep = cat.posture === 'sleep';
        if (!asleep) { yield* toLoaf(); setClip('purr'); }
        var lastHeart = 0;
        while (isPetting()) {
          if (now - lastHeart > P.pet.heartEveryMs * (asleep ? 1.8 : 1)) { lastHeart = now; addHeart(); }
          mood.annoy = Math.max(0, mood.annoy - dt / 4000);
          yield;
        }
        if (asleep) { cat.justWoke = false; yield* hold('sleep', randRange(P.napSeconds) * 500); cat.justWoke = true; return; }
        setClip('idle');
        yield* hold('idle', rand(600, 1200));
        if (chance(0.4)) yield* groomSeq();
        else yield* loafFor(rand(4000, 9000));
      }
    };

    // ---------- choosing what to do ----------
    function chooseNext() {
      if (cat.justWoke) { cat.justWoke = false; return 'wakeUp'; }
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
      var hour = clock();
      if (hourIn(hour, P.nightHours)) for (k in P.nightBias) if (w[k] != null) w[k] *= P.nightBias[k];
      if (hour === 3) w.zoomies *= 3; // the 3 a.m. crazies
      for (var i = 0; i < P.duskDawnHours.length; i++) if (hourIn(hour, P.duskDawnHours[i])) for (k in P.duskDawnBias) if (w[k] != null) w[k] *= P.duskDawnBias[k];
      if (lastAction && w[lastAction] != null) w[lastAction] *= P.repeatPenalty;
      return pickWeighted(w) || 'loaf';
    }

    function start(name, g) { cat.action = name; gen = g; emit('action', name); }
    function startAuto() { var name = chooseNext(); lastAction = name; start(name, behaviors[name]()); }

    // ---------- mood ----------
    function updateMood() {
      var min = dt / 60000, drain;
      if (cat.posture === 'sleep') drain = -M.sleepRecoverPerMin;
      else if (anim && anim.name === 'run') drain = M.runDrainPerMin;
      else if (anim && (anim.name === 'walk' || anim.name === 'scratch' || anim.name === 'stalkWiggle')) drain = M.walkDrainPerMin;
      else drain = M.idleDrainPerMin;
      mood.energy = clamp(mood.energy - drain * min, 0, 1);
      mood.annoy = clamp(mood.annoy - M.annoyDecayPerMin * min, 0, 1);
      if (cat.posture !== 'sleep') mood.play = clamp(mood.play + M.playBuildPerMin * min * (0.4 + mood.energy), 0, 1);
    }

    // ---------- attention: where the head points while sitting ----------
    function lookColFor(p) {
      var h = headPoint(), dx = p.x - h.x, dy = p.y - h.y, ax = Math.abs(dx), ay = Math.abs(dy);
      if (ax < s(45) && ay < s(70)) return -1;              // right in its face: stare back
      if (dy < 0 && ay > ax * 2.2) return LOOK.up;
      if (dy < 0 && ay > ax * 0.45) return dx > 0 ? LOOK.upRight : LOOK.upLeft;
      if (dy > 0 && ay > ax * 1.2) return LOOK.down;
      return dx > 0 ? LOOK.right : LOOK.left;
    }
    function updateAttention() {
      var sitting = cat.posture === 'sit' && anim && anim.name === 'sitUpright' && cat.mode !== 'drag';
      if (!sitting) { look.col = -1; look.want = -1; look.stareSince = null; return; }
      if (now < look.holdUntil) return;                     // finishing a glance / look-away
      var h = headPoint(), want = -1;
      var tracking = ptr && now - ptrMovedAt < randRange(A.loseInterestMs) && Math.abs(ptr.x - h.x) < s(A.range);
      if (tracking) want = lookColFor(ptr);
      // Staring contest: cursor parked in its face. It looks away first, on its own terms.
      if (ptr && !tracking && Math.abs(ptr.x - h.x) < s(90) && Math.abs(ptr.y - h.y) < s(120)) {
        if (look.stareSince == null) look.stareSince = now;
        if (now - look.stareSince > randRange(A.stareContestMs)) {
          look.col = chance(0.5) ? LOOK.left : LOOK.right; look.holdUntil = now + rand(1800, 3000); look.stareSince = null;
          return;
        }
        want = -1;
      } else if (tracking) look.stareSince = null;
      // Idle glances at nothing (a fly, a noise).
      if (!tracking && look.stareSince == null && now > look.nextGlance) {
        look.nextGlance = now + randRange(A.glanceEverySeconds) * 1000;
        if (look.col === -1 && now > 2000) { look.col = [LOOK.up, LOOK.upLeft, LOOK.upRight, LOOK.left, LOOK.right, LOOK.down][randInt(0, 5)]; look.holdUntil = now + rand(700, 1600); return; }
      }
      // Lazy head turns: at most one turn every reactMs, toward wherever the cursor is now.
      look.want = want;
      if (look.col !== want && now - look.wantSince > look.react) { look.col = want; look.wantSince = now; look.react = randRange(A.reactMs); }
    }

    function isPetting() {
      return ptr && overSince != null && now - overSince > P.pet.holdMs && now - ptrMovedAt < 2500 && hitTest(ptr.x, ptr.y, 10) && cat.mode !== 'drag';
    }

    // ---------- effects (hearts, Zzz) ----------
    function addHeart() {
      var h = headPoint();
      effects.push({ type: 'heart', x: h.x + rand(-24, 24) * E.scale, y: h.y - s(14), vx: rand(-8, 8), vy: -rand(28, 40), born: now, life: 1600 });
    }
    function updateEffects() {
      if (cat.posture === 'sleep' && cat.mode !== 'drag' && anim && anim.name === 'sleep' && now > nextZ) {
        nextZ = now + rand(1500, 2300);
        var flip = isFlipped();
        effects.push({ type: 'z', x: cat.x + (flip ? 50 : -50) * E.scale, y: cat.y - s(70), vx: (flip ? 1 : -1) * rand(6, 12), vy: -rand(14, 20), born: now, life: 2600 });
      }
      for (var i = effects.length - 1; i >= 0; i--) {
        var f = effects[i];
        if (now - f.born > f.life) { effects.splice(i, 1); continue; }
        f.x += f.vx * E.scale * dt / 1000; f.y += f.vy * E.scale * dt / 1000;
      }
    }

    // ---------- chase (cursor / finger) ----------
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
            yield* toLoaf(); yield* play('slowBlink', { rate: 0.7 });
            cat.posture = 'sleep'; setClip('sleep');
          } else if (idleFor > C.boredAfterSeconds && cat.posture === 'sit') {
            yield* toLoaf(); setClip('idle');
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
      updateEffects();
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
      updateAttention();
    }

    function* settle(p) {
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
      mood.annoy = clamp(mood.annoy + M.annoyPerPoke, 0, 1);
      emit('poke', mood.annoy);
      if (cat.mode === 'chase') { start('swat', reactions.swat()); return; }
      var name;
      if (cat.posture === 'sleep') name = 'grumpyWake';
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
      if (cat.mode !== 'auto' || !gen) return;

      // Fast swipe right past its face: fluff explosion.
      var cx = cat.x, cy = cat.y - s(70);
      if (moved > 0 && ptrSpeed > s(P.startle.speed) && Math.abs(p.x - cx) < s(P.startle.radius) && Math.abs(p.y - cy) < s(P.startle.radius) &&
          now - lastStartle > P.startle.cooldownSeconds * 1000 && cat.posture !== 'sleep' && cat.action !== 'startle' && cat.action !== 'fall' && cat.action !== 'pet') {
        lastStartle = now;
        if (chance(P.startle.chance)) { mood.annoy = clamp(mood.annoy + 0.2, 0, 1); start('startle', reactions.startle()); return; }
      }
      // Gentle hovering over the cat: petting.
      if (cat.action !== 'pet' && cat.action !== 'fall' && cat.action !== 'startle' && isPetting()) {
        if (mood.annoy > 0.7 && cat.posture !== 'sleep') start('ignore', reactions.ignore());
        else start('pet', reactions.pet());
        return;
      }
      // Cursor starts moving after a pause: sometimes the loafing cat sits up to watch.
      if (wasStill) burstArmed = true;
      if (burstArmed && moved > 1.5 && cat.action === 'loaf' && cat.posture === 'loaf' && Math.abs(p.x - cat.x) < s(A.range)) {
        burstArmed = false;
        if (chance(A.noticeChance * (0.5 + mood.energy))) start('notice', behaviors.notice());
      }
    }

    function grab(px, py) {
      cat.mode = 'drag'; cat.posture = 'air'; gen = null;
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
    function drop() {
      if (cat.mode !== 'drag') return;
      var a = dragHistory[0], b = dragHistory[dragHistory.length - 1], span = Math.max(16, b.t - a.t);
      cat.vx = clamp((b.x - a.x) / span * 1000, -1500, 1500);
      cat.vy = clamp((b.y - a.y) / span * 1000, -900, 900) * 0.3;
      cat.mode = chaseTarget ? 'chase' : 'auto';
      start('fall', fall());
    }

    function setChaseTarget(p) {
      if (p) {
        var moved = chaseLastPoint ? Math.abs(p.x - chaseLastPoint.x) + Math.abs(p.y - chaseLastPoint.y) : Infinity;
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
      if (cat.mode !== 'auto' || cat.posture === 'sleep') return false;
      if (chance(P.tapIgnoreChance + mood.annoy * 0.4)) {
        start('ignoreYou', (function* () { yield* toLoaf(); yield* play('slowBlink'); yield* loafFor(rand(3000, 6000)); })());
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
      if (cat.mode === 'drag') return false;
      var b = behaviors[name] || reactions[name];
      if (!b) return false;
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
    function hitTest(px, py, pad) {
      var r = getHitRect(); pad = pad || 0;
      return px >= r.x - pad && px <= r.x + r.width + pad && py >= r.y - pad && py <= r.y + r.height + pad;
    }
    function getRenderState() {
      var c = currentCell(), flip = isFlipped();
      var fx = [];
      for (var i = 0; i < effects.length; i++) {
        var f = effects[i], age = (now - f.born) / f.life;
        fx.push({ type: f.type, x: f.x, y: f.y, alpha: age < 0.15 ? age / 0.15 : age > 0.7 ? (1 - age) / 0.3 : 1 });
      }
      return {
        row: c.row, col: c.col, flip: flip,
        x: cat.x, y: cat.y, scale: E.scale,
        cell: sheet.cell, anchorX: sheet.anchor.x, anchorY: sheet.anchor.y,
        drawX: cat.x - (flip ? sheet.cell - sheet.anchor.x : sheet.anchor.x) * E.scale,
        drawY: cat.y - sheet.anchor.y * E.scale,
        clip: c.look ? 'look' : anim.name, action: cat.action, posture: cat.posture, mode: cat.mode,
        mood: { energy: mood.energy, annoy: mood.annoy, play: mood.play },
        effects: fx
      };
    }

    function on(fn) { listeners.push(fn); }
    function emit(type, value) { for (var i = 0; i < listeners.length; i++) { try { listeners[i](type, value); } catch (e) { /* host bug */ } } }

    // ---------- init ----------
    setEnv(env);
    cat.x = options.x != null ? options.x : (minX() + maxX()) / 2;
    cat.y = options.y != null ? options.y : E.floorMaxY;
    cat.dir = chance(0.5) ? -1 : 1;
    setClip('idle');
    lastAction = 'loaf';
    start('loaf', behaviors.loaf());

    return {
      tick: tick, poke: poke, grab: grab, dragTo: dragTo, drop: drop,
      setPointer: setPointer, setChaseTarget: setChaseTarget, goTo: goTo, command: command,
      setEnv: setEnv, hitTest: hitTest, getHitRect: getHitRect, getRenderState: getRenderState,
      isHeld: function () { return cat.mode === 'drag'; },
      on: on
    };
  }

  return { createCat: createCat, version: 2 };
});
