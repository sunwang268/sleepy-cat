// Runs inside the transparent overlay window (Tauri). Draws the cat and turns
// mouse input into cat input. The Rust side tells us where the cursor is (even
// when the window lets clicks through) and decides when the window catches clicks.
/* global CatCore, CatDraw */
(async function () {
  'use strict';
  var T = window.__TAURI__;
  var invoke = T.core.invoke;
  var listen = T.event.listen;
  var canvas = document.getElementById('stage');

  var config = await (await fetch('shared/cat.json')).json();
  var sheet = new Image();
  sheet.src = 'shared/' + config.sheet.file;
  await sheet.decode();

  var init = await invoke('get_init');
  var env = init.env && init.env.width ? init.env
    : { width: window.innerWidth, height: window.innerHeight, floorY: window.innerHeight, scale: 0.75 };
  var paused = init.settings.paused, chase = init.settings.chase, hidden = init.settings.hidden;

  var cat = CatCore.createCat(config, env);
  var painter = CatDraw.create(canvas, sheet);
  function resize() { painter.resize(window.innerWidth, window.innerHeight); }
  window.addEventListener('resize', resize);
  resize();

  var lastRect = '';
  function reportRect() {
    var h = hidden ? null : cat.getHitRect();
    var key = h ? [h.x, h.y, h.width, h.height].map(Math.round).join(',') : 'none';
    if (key === lastRect) return;
    lastRect = key;
    invoke('set_cat_rect', { rect: h ? { x: h.x, y: h.y, width: h.width, height: h.height } : null });
  }

  var last = performance.now();
  function frame(t) {
    var dt = Math.min(100, t - last);
    last = t;
    if (!paused && !hidden) cat.tick(dt);
    painter.draw(cat.getRenderState(), hidden);
    reportRect();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // Click = poke, press and drag = carry.
  var press = null;
  canvas.addEventListener('pointerdown', function (e) {
    if (paused || hidden || e.button !== 0 || !cat.hitTest(e.clientX, e.clientY, 4)) return;
    press = { x: e.clientX, y: e.clientY, held: false };
    canvas.setPointerCapture(e.pointerId);
    invoke('set_dragging', { held: true });
  });
  canvas.addEventListener('pointermove', function (e) {
    if (!press) { canvas.style.cursor = cat.hitTest(e.clientX, e.clientY, 4) ? 'grab' : 'default'; return; }
    if (!press.held && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5) {
      press.held = true; cat.grab(press.x, press.y); canvas.style.cursor = 'grabbing';
    }
    if (press.held) cat.dragTo(e.clientX, e.clientY);
  });
  function release(e) {
    if (!press) return;
    if (press.held) cat.drop(); else cat.poke();
    press = null;
    canvas.style.cursor = 'grab';
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
    invoke('set_dragging', { held: false });
  }
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  // From Rust: cursor position (window coordinates), screen changes, menu actions.
  listen('cursor', function (e) {
    if (paused || hidden) return;
    var p = { x: e.payload[0], y: e.payload[1] };
    var inside = p.x >= -50 && p.y >= -50 && p.x <= window.innerWidth + 50 && p.y <= window.innerHeight + 50;
    cat.setPointer(inside ? p : null);
    if (chase) cat.setChaseTarget(inside ? p : null);
  });
  listen('env', function (e) { env = e.payload; cat.setEnv(env); resize(); });
  listen('settings', function (e) {
    var s = e.payload;
    if (chase && !s.chase) cat.setChaseTarget(null);
    chase = s.chase; paused = s.paused; hidden = s.hidden;
  });
  listen('command', function (e) { cat.command(e.payload); });
})();
