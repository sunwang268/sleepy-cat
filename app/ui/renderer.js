// Runs inside the transparent overlay window (Tauri). Draws the cat and turns
// mouse input into cat input. The Rust side tells us where the cursor is (even
// when the window lets clicks through), where other apps' windows are, and
// decides when the window catches clicks (only over the cat and its toys).
/* global CatCore, CatDraw */
(async function () {
  'use strict';
  var T = window.__TAURI__;
  var invoke = T.core.invoke;
  var listen = T.event.listen;
  var canvas = document.getElementById('stage');

  var config = await (await fetch('shared/cat.json')).json();
  function loadImage(src) { var img = new Image(); img.src = src; return img.decode().then(function () { return img; }); }
  var sheet = await loadImage('shared/' + config.sheet.file);
  var toySheet = await loadImage('shared/' + config.sheet.toys.file);

  var init = await invoke('get_init');
  var env = init.env && init.env.width ? init.env
    : { width: window.innerWidth, height: window.innerHeight, floorY: window.innerHeight, scale: 0.75 };
  var paused = init.settings.paused, chase = init.settings.chase, hidden = init.settings.hidden;

  var storage = {
    get: function (k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* no storage */ } }
  };
  var cat = CatCore.createCat(config, env, { storage: storage });
  cat.setLaser(!!init.settings.laser);
  if (window.__SLEEPY_DEBUG) window.__cat = cat;   // test harness only
  var painter = CatDraw.create(canvas, sheet, toySheet, config.sheet.toys.cell);
  function resize() { painter.resize(window.innerWidth, window.innerHeight); }
  window.addEventListener('resize', resize);
  resize();

  // Tell Rust which areas should catch clicks: the cat and each toy.
  var lastRects = '';
  function reportRects() {
    var rects = hidden ? [] : cat.getHitRects();
    var key = rects.map(function (r) { return [r.x, r.y, r.width, r.height].map(Math.round).join(','); }).join(';');
    if (key === lastRects) return;
    lastRects = key;
    invoke('set_hit_rects', { rects: rects.map(function (r) { return { x: r.x, y: r.y, width: r.width, height: r.height }; }) });
  }

  var last = performance.now();
  function frame(t) {
    var dt = Math.min(100, t - last);
    last = t;
    if (!paused && !hidden) cat.tick(dt);
    painter.draw(cat.getRenderState(), hidden);
    reportRects();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // Left click = poke, press and drag = carry (the cat or a toy). Right click on the cat = toy menu.
  var press = null;
  canvas.addEventListener('contextmenu', function (e) {
    e.preventDefault();
    if (!hidden && (cat.hitTest(e.clientX, e.clientY, 4) || cat.hitToy(e.clientX, e.clientY) != null)) invoke('toy_menu');
  });
  canvas.addEventListener('pointerdown', function (e) {
    if (paused || hidden || e.button !== 0) return;
    var onCat = cat.hitTest(e.clientX, e.clientY, 4), toy = onCat ? null : cat.hitToy(e.clientX, e.clientY);
    if (!onCat && toy == null) return;
    press = { x: e.clientX, y: e.clientY, held: false, toy: toy };
    canvas.setPointerCapture(e.pointerId);
    invoke('set_dragging', { held: true });
  });
  canvas.addEventListener('pointermove', function (e) {
    if (!press) {
      canvas.style.cursor = cat.hitTest(e.clientX, e.clientY, 4) || cat.hitToy(e.clientX, e.clientY) != null ? 'grab' : 'default';
      return;
    }
    if (!press.held && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5) {
      press.held = true;
      if (press.toy != null) cat.grabToy(press.toy, press.x, press.y); else cat.grab(press.x, press.y);
      canvas.style.cursor = 'grabbing';
    }
    if (press.held) { if (press.toy != null) cat.dragToy(e.clientX, e.clientY); else cat.dragTo(e.clientX, e.clientY); }
  });
  function release(e) {
    if (!press) return;
    if (press.held) { if (press.toy != null) cat.releaseToy(); else cat.drop(); }
    else if (press.toy == null) cat.poke();
    press = null;
    canvas.style.cursor = 'grab';
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
    invoke('set_dragging', { held: false });
  }
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  // From Rust.
  listen('cursor', function (e) {
    if (paused || hidden) return;
    var p = { x: e.payload[0], y: e.payload[1] };
    var inside = p.x >= -50 && p.y >= -50 && p.x <= window.innerWidth + 50 && p.y <= window.innerHeight + 50;
    cat.setPointer(inside ? p : null);
    if (chase) cat.setChaseTarget(inside ? p : null);
  });
  listen('surfaces', function (e) { cat.setSurfaces(e.payload || []); });
  listen('env', function (e) { env = e.payload; cat.setEnv(env); resize(); });
  listen('settings', function (e) {
    var s = e.payload;
    if (chase && !s.chase) cat.setChaseTarget(null);
    chase = s.chase; paused = s.paused; hidden = s.hidden;
    cat.setLaser(!!s.laser);
  });
  listen('command', function (e) { cat.command(e.payload); });
})();
