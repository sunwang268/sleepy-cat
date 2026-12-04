/*
 * cat-draw.js — draws a cat render state (from cat-core.js) on a 2D canvas.
 * Nearest-neighbour scaling for crisp pixels, pixel-art hearts and Zzz,
 * and only clears the area that changed (the overlay canvas is screen-sized).
 */
(function (root) {
  'use strict';
  var HEART = ['.##.##.', '#######', '#######', '.#####.', '..###..', '...#...'];
  var ZED = ['#####', '...#.', '..#..', '.#...', '#####'];

  function create(canvas, sheet) {
    var ctx = canvas.getContext('2d');
    var dpr = 1, dirty = null;

    function resize(width, height) {
      dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, width, height);
      dirty = null;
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

    function grow(box, b) {
      if (!box) return { x: b.x, y: b.y, w: b.w, h: b.h };
      var x0 = Math.min(box.x, b.x), y0 = Math.min(box.y, b.y);
      var x1 = Math.max(box.x + box.w, b.x + b.w), y1 = Math.max(box.y + box.h, b.y + b.h);
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }

    function draw(r, hidden) {
      if (dirty) ctx.clearRect(dirty.x - 3, dirty.y - 3, dirty.w + 6, dirty.h + 6);
      dirty = null;
      if (hidden || !r) return;
      var size = r.cell * r.scale, x = snap(r.drawX), y = snap(r.drawY);
      ctx.save();
      if (r.flip) { ctx.translate(x + size, y); ctx.scale(-1, 1); } else ctx.translate(x, y);
      ctx.drawImage(sheet, r.col * r.cell, r.row * r.cell, r.cell, r.cell, 0, 0, size, size);
      ctx.restore();
      dirty = { x: x, y: y, w: size, h: size };
      var px = Math.max(2, Math.round(3 * r.scale));
      for (var i = 0; i < r.effects.length; i++) {
        var f = r.effects[i];
        var b = f.type === 'heart'
          ? bitmap(HEART, f.x, f.y, px, '#ff7a93', '#7a2a3a', f.alpha)
          : bitmap(ZED, f.x, f.y, px, '#f4f1ff', '#3d3a55', f.alpha * 0.9);
        dirty = grow(dirty, b);
      }
    }

    return { resize: resize, draw: draw };
  }

  root.CatDraw = { create: create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
