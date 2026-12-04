/*
 * cat-draw.js — draws a cat render state (from cat-core.js) on a 2D canvas.
 * Nearest-neighbour scaling for crisp pixels, toys, the laser dot, pixel-art
 * hearts and Zzz, and only clears the area that changed (the overlay canvas is
 * screen-sized).
 */
(function (root) {
  'use strict';
  var HEART = ['.##.##.', '#######', '#######', '.#####.', '..###..', '...#...'];
  var ZED = ['#####', '...#.', '..#..', '.#...', '#####'];

  function create(canvas, sheet, toySheet, toyCell) {
    var ctx = canvas.getContext('2d');
    var dpr = 1, dirty = [];
    toyCell = toyCell || 64;

    function resize(width, height) {
      dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, width, height);
      dirty = [];
    }
    function snap(v) { return Math.round(v * dpr) / dpr; }

    function bitmap(rows, x, y, px, color, outline, alpha) {
      var w = rows[0].length, h = rows.length, ox = snap(x - w * px / 2), oy = snap(y - h * px / 2);
      ctx.globalAlpha = alpha;
      for (var pass = 0; pass < 2; pass++) {
        ctx.fillStyle = pass === 0 ? outline : color;
        for (var r = 0; r < h; r++) for (var c = 0; c < w; c++) {
          if (rows[r][c] !== '#') continue;
          if (pass === 0) ctx.fillRect(ox + (c - 0.5) * px, oy + (r - 0.5) * px, px * 2, px * 2);
          else ctx.fillRect(ox + c * px, oy + r * px, px, px);
        }
      }
      ctx.globalAlpha = 1;
      return { x: ox - px, y: oy - px, w: (w + 2) * px, h: (h + 2) * px };
    }

    function drawToy(t, scale) {
      if (!toySheet) return null;
      var size = toyCell * scale, x = snap(t.x - size / 2), y = snap(t.y - size);
      ctx.drawImage(toySheet, t.frame * toyCell, 0, toyCell, toyCell, x, y, size, size);
      return { x: x, y: y, w: size, h: size };
    }

    function drawLaser(l, scale) {
      var jx = l.x + (Math.random() - 0.5) * 2, jy = l.y + (Math.random() - 0.5) * 2;
      var core = Math.max(2, 3 * scale), glow = Math.max(5, 7 * scale);
      ctx.globalAlpha = 0.35;
      ctx.fillStyle = '#ff2a2a';
      ctx.beginPath(); ctx.arc(jx, jy, glow, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.arc(jx, jy, core, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#ffd9d9';
      ctx.beginPath(); ctx.arc(jx - core * 0.3, jy - core * 0.3, core * 0.35, 0, Math.PI * 2); ctx.fill();
      return { x: jx - glow - 2, y: jy - glow - 2, w: glow * 2 + 4, h: glow * 2 + 4 };
    }

    function draw(r, hidden) {
      for (var d = 0; d < dirty.length; d++) { var b0 = dirty[d]; ctx.clearRect(b0.x - 3, b0.y - 3, b0.w + 6, b0.h + 6); }
      dirty = [];
      if (hidden || !r) return;
      var i, t, b, toys = r.toys || [];
      for (i = 0; i < toys.length; i++) { t = toys[i]; if (!t.inPaws && (b = drawToy(t, r.scale))) dirty.push(b); }

      var size = r.cell * r.scale, x = snap(r.drawX), y = snap(r.drawY);
      ctx.save();
      if (r.flip) { ctx.translate(x + size, y); ctx.scale(-1, 1); } else ctx.translate(x, y);
      ctx.drawImage(sheet, r.col * r.cell, r.row * r.cell, r.cell, r.cell, 0, 0, size, size);
      ctx.restore();
      dirty.push({ x: x, y: y, w: size, h: size });

      for (i = 0; i < toys.length; i++) { t = toys[i]; if (t.inPaws && (b = drawToy(t, r.scale))) dirty.push(b); }
      if (r.laser) dirty.push(drawLaser(r.laser, r.scale));

      var px = Math.max(2, Math.round(3 * r.scale));
      for (i = 0; i < r.effects.length; i++) {
        var f = r.effects[i];
        dirty.push(f.type === 'heart'
          ? bitmap(HEART, f.x, f.y, px, '#ff7a93', '#7a2a3a', f.alpha)
          : bitmap(ZED, f.x, f.y, px, '#f4f1ff', '#3d3a55', f.alpha * 0.9));
      }
    }

    return { resize: resize, draw: draw };
  }

  root.CatDraw = { create: create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
