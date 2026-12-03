// Draws the cat on the transparent overlay and turns mouse input into cat input.
/* global CatCore */
(async function () {
  'use strict';
  const api = window.catAPI;
  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d');

  const init = await api.getInit();
  const config = init.config;
  const sheet = new Image();
  sheet.src = '../shared/' + config.sheet.file;
  await sheet.decode();

  let env = init.env;
  let paused = init.settings.paused;
  let chase = init.settings.chase;
  let dpr = window.devicePixelRatio || 1;
  let dirty = null; // last drawn rect, in CSS px

  const cat = CatCore.createCat(config, env);

  function resize() {
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false; // nearest-neighbour: crisp pixels at any size
    dirty = null;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  window.addEventListener('resize', resize);
  resize();

  const snap = (v) => Math.round(v * dpr) / dpr;

  function draw() {
    const r = cat.getRenderState();
    const size = r.cell * r.scale;
    const x = snap(r.drawX), y = snap(r.drawY);
    if (dirty) ctx.clearRect(dirty.x - 2, dirty.y - 2, dirty.w + 4, dirty.h + 4);
    ctx.save();
    if (r.flip) { ctx.translate(x + size, y); ctx.scale(-1, 1); }
    else ctx.translate(x, y);
    ctx.drawImage(sheet, r.col * r.cell, r.row * r.cell, r.cell, r.cell, 0, 0, size, size);
    ctx.restore();
    dirty = { x, y, w: size, h: size };
  }

  // Tell the main process where the cat is, so only the cat catches clicks.
  let lastRect = '';
  function reportRect() {
    const h = cat.getHitRect();
    const key = [h.x, h.y, h.width, h.height].map(Math.round).join(',');
    if (key !== lastRect) { lastRect = key; api.sendRect({ x: h.x, y: h.y, width: h.width, height: h.height }); }
  }

  // ---------- frame loop ----------
  let last = performance.now();
  function frame(t) {
    const dt = Math.min(100, t - last);
    last = t;
    if (!paused) cat.tick(dt);
    draw();
    reportRect();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---------- mouse: click = poke, press-and-drag = pick up ----------
  let press = null;
  canvas.addEventListener('pointermove', (e) => {
    if (press) {
      if (!press.held && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5) {
        press.held = true;
        cat.grab(press.x, press.y);
        canvas.style.cursor = 'grabbing';
      }
      if (press.held) cat.dragTo(e.clientX, e.clientY);
      return;
    }
    canvas.style.cursor = !paused && cat.hitTest(e.clientX, e.clientY, 4) ? 'grab' : 'default';
  });
  canvas.addEventListener('pointerdown', (e) => {
    if (paused || e.button !== 0 || !cat.hitTest(e.clientX, e.clientY, 4)) return;
    press = { x: e.clientX, y: e.clientY, held: false };
    canvas.setPointerCapture(e.pointerId);
    api.setDragging(true);
  });
  function release(e) {
    if (!press) return;
    if (press.held) cat.drop(); else cat.poke();
    press = null;
    canvas.style.cursor = 'grab';
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
    api.setDragging(false);
  }
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  // ---------- messages from the tray / menu bar ----------
  api.onEnv((next) => { env = next; cat.setEnv(next); resize(); });
  api.onSettings((s) => {
    paused = s.paused;
    if (chase && !s.chase) cat.setChaseTarget(null);
    chase = s.chase;
  });
  api.onCursor((p) => { if (chase && !paused) cat.setChaseTarget(p); });
  api.onCommand((name) => cat.command(name));
})();
