'use strict';
// Draws the PCB (outline, pads, silkscreen, parts) on a canvas, with pan/zoom and part picking.
// World units are millimetres with Y up. The bottom side is shown mirrored (as seen from below).

const COL = {
  bg: '#0c0e11',
  board: '#0f3324',
  edge: '#5fbf8a',
  pad: '#a88a45',
  padHi: '#ffd166',
  silk: 'rgba(236,236,236,0.85)',
  fab: 'rgba(150,200,175,0.28)',
  placed: 'rgba(46,204,113,0.42)',
  problem: 'rgba(255,159,28,0.65)',
  target: 'rgba(255,72,72,0.55)',
  targetEdge: '#ff6b6b',
  problemEdge: '#ffb347',
  doneEdge: '#3ee08a',
  dnp: 'rgba(190,120,255,0.30)',
  pin1: '#22e3ff',
  pnp: 'rgba(64,140,255,0.28)',
  pnpDone: 'rgba(47,111,214,0.85)',
  pnpEdge: '#6aa8ff',
  dnpEdge: '#c792ff',
  sel: '#ffd166',
};

function roundedRect(w, h, r) {
  r = Math.max(0, Math.min(r, w, h));
  if (r <= 1e-6) return [[-w, -h], [w, -h], [w, h], [-w, h]];
  const pts = [];
  for (const [cx, cy, a0] of [[w - r, h - r, 0], [-w + r, h - r, 90], [-w + r, -h + r, 180], [w - r, -h + r, 270]])
    for (let i = 0; i <= 6; i++) { const a = (a0 + i * 15) * Math.PI / 180; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  return pts;
}

function addPad(path, p) {
  if (p.k === 1) { path.moveTo(p.x + p.w / 2, p.y); path.arc(p.x, p.y, p.w / 2, 0, Math.PI * 2); return; }
  let local;
  if (p.k === 3 && p.pts && p.pts.length > 2) local = p.pts;
  else local = roundedRect(p.w / 2, p.h / 2, p.k === 2 ? Math.min(p.w, p.h) / 2 : (p.rr || 0));
  const a = (p.a || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  local.forEach(([x, y], i) => {
    const X = p.x + x * c - y * s, Y = p.y + x * s + y * c;
    i ? path.lineTo(X, Y) : path.moveTo(X, Y);
  });
  path.closePath();
}

function ringPath(path, ring, close = true) {
  ring.forEach(([x, y], i) => (i ? path.lineTo(x, y) : path.moveTo(x, y)));
  if (close) path.closePath();
}

class BoardView {
  constructor(opts) {
    this.opts = opts; // { state(ref) -> {st, color}, label(ref) -> text, onPick(ref|null, ev), onToggle(ref), onHover(ref|null, ev) }
    this.mode = 'top';
    this.panes = [];
    this.hl = new Set();
    this.selRef = null;
    this.colorByUser = false;
    this.showFab = true;
    this.showLabels = true;
    this.pin1 = 'off'; // 'all' | 'row' | 'off': mark pin 1 of polarised parts
    this.labelScale = 1;
    this.g = null;
    this._raf = 0;
  }

  setGeometry(g) {
    this.g = g;
    const side = () => ({ silk: new Map(), silkFill: [], fab: new Map(), pads: new Path2D(), padsBy: new Map(), pins: new Map() });
    this.side = [side(), side()];
    this.outline = new Path2D();
    for (const ring of g.outline || []) ringPath(this.outline, ring);
    const strokes = (map, segs) => {
      for (const [x1, y1, x2, y2, w] of segs) {
        const k = Math.max(w, 0.05).toFixed(3);
        let p = map.get(k); if (!p) map.set(k, (p = new Path2D()));
        p.moveTo(x1, y1); p.lineTo(x2, y2);
      }
    };
    for (const s of [0, 1]) {
      strokes(this.side[s].silk, (g.silk && g.silk[s]) || []);
      strokes(this.side[s].fab, (g.fab && g.fab[s]) || []);
      for (const rings of (g.silk_fill && g.silk_fill[s]) || []) {
        const p = new Path2D(); rings.forEach(r => ringPath(p, r)); this.side[s].silkFill.push(p);
      }
    }
    for (const p of g.pads || []) {
      const sd = this.side[p.s] || this.side[0];
      addPad(sd.pads, p);
      let rp = sd.padsBy.get(p.r); if (!rp) sd.padsBy.set(p.r, (rp = new Path2D()));
      addPad(rp, p);
      // pins per part: how many, and where pin 1 is (1, or A1 on BGAs)
      let pi = sd.pins.get(p.r); if (!pi) sd.pins.set(p.r, (pi = { names: new Set(), p1: null }));
      pi.names.add(p.p);
      const n = String(p.p).toUpperCase();
      if ((n === '1' || (n === 'A1' && !(pi.p1 && pi.p1.n === '1'))) && !(pi.p1 && pi.p1.n === '1')) pi.p1 = { n, x: p.x, y: p.y, w: p.w, h: p.h };
    }
    this.parts = new Map();
    for (const p of g.parts || []) {
      const path = new Path2D(); ringPath(path, p.o);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of p.o) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      this.parts.set(p.r, { ...p, path, bb: [x0, y0, x1, y1], area: (x1 - x0) * (y1 - y0) });
    }
    this.hasBottom = [...this.parts.values()].some(p => p.s === 1);
  }

  attach(canvas) {
    if (this.ro) this.ro.disconnect();
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas.parentElement);
    this._bindMouse();
    this.resize();
  }

  resize() {
    const r = this.cv.parentElement.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    const dpr = window.devicePixelRatio || 1;
    this.W = r.width; this.H = r.height; this.dpr = dpr;
    this.cv.width = Math.round(r.width * dpr); this.cv.height = Math.round(r.height * dpr);
    const fresh = !this.panes.length || this.panes.length !== this._layout().length || this._lastW !== this.W || this._lastH !== this.H;
    if (fresh) this.fit();
    this._lastW = this.W; this._lastH = this.H;
    this.render();
  }

  _layout() {
    if (this.mode === 'both') return [{ side: 0, x: 0, w: this.W / 2 }, { side: 1, x: this.W / 2, w: this.W / 2 }];
    return [{ side: this.mode === 'bottom' ? 1 : 0, x: 0, w: this.W }];
  }

  setMode(m) { this.mode = m; this.fit(); this.render(); }

  fit() {
    if (!this.g || !this.W) return;
    const [x0, y0, x1, y1] = this.g.bbox;
    this.panes = this._layout().map(p => {
      const m = 28, top = this.mode === 'both' ? 26 : 0;
      const s = Math.min((p.w - 2 * m) / Math.max(x1 - x0, 1), (this.H - 2 * m - top) / Math.max(y1 - y0, 1));
      const sx = p.side === 1 ? -s : s;
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      return { ...p, s, tx: p.x + p.w / 2 - cx * sx, ty: top / 2 + this.H / 2 + cy * s };
    });
    this.render();
  }

  _sx(p) { return p.side === 1 ? -p.s : p.s; }
  toWorld(p, mx, my) { return [(mx - p.tx) / this._sx(p), -(my - p.ty) / p.s]; }
  toScreen(p, x, y) { return [x * this._sx(p) + p.tx, -y * p.s + p.ty]; }
  paneAt(mx) { return this.panes.find(p => mx >= p.x && mx < p.x + p.w) || this.panes[0]; }

  /** If none of these parts is visible, move the view (same zoom) to them. */
  ensureVisible(refs) {
    for (const p of this.panes) {
      const list = refs.map(r => this.parts.get(r)).filter(q => q && q.s === p.side);
      if (!list.length) continue;
      const visible = list.some(q => {
        const [X, Y] = this.toScreen(p, (q.bb[0] + q.bb[2]) / 2, (q.bb[1] + q.bb[3]) / 2);
        return X > p.x + 10 && X < p.x + p.w - 10 && Y > 10 && Y < this.H - 10;
      });
      if (visible) continue;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of list) { x0 = Math.min(x0, q.bb[0]); y0 = Math.min(y0, q.bb[1]); x1 = Math.max(x1, q.bb[2]); y1 = Math.max(y1, q.bb[3]); }
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      p.tx = p.x + p.w / 2 - cx * this._sx(p); p.ty = this.H / 2 + cy * p.s;
    }
    this.render();
  }

  hit(mx, my) {
    const p = this.paneAt(mx); if (!p) return null;
    const ctx = this.ctx, d = this.dpr;
    ctx.setTransform(d * this._sx(p), 0, 0, -d * p.s, d * p.tx, d * p.ty);
    const [wx, wy] = this.toWorld(p, mx, my);
    let best = null;
    for (const q of this.parts.values()) {
      if (q.s !== p.side) continue;
      const pad = 0.3;
      if (wx < q.bb[0] - pad || wx > q.bb[2] + pad || wy < q.bb[1] - pad || wy > q.bb[3] + pad) continue;
      if (!ctx.isPointInPath(q.path, mx * d, my * d) && q.area > 0.5) continue;
      if (!best || q.area < best.area) best = q;
    }
    return best ? best.r : null;
  }

  _bindMouse() {
    const cv = this.cv;
    let drag = null;
    cv.onmousedown = ev => {
      if (ev.button !== 0 && ev.button !== 1) return;
      const r = cv.getBoundingClientRect();
      const mx = ev.clientX - r.left, my = ev.clientY - r.top;
      drag = { x: ev.clientX, y: ev.clientY, pane: this.paneAt(mx), moved: false, tx: 0, ty: 0 };
      drag.tx = drag.pane.tx; drag.ty = drag.pane.ty;
    };
    window.onmousemove = ev => {
      if (!this.cv || !this.cv.isConnected) return;
      const r = cv.getBoundingClientRect();
      if (drag) {
        const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 4) { drag.moved = true; cv.classList.add('dragging'); }
        if (drag.moved) { drag.pane.tx = drag.tx + dx; drag.pane.ty = drag.ty + dy; this.render(); }
        return;
      }
      const mx = ev.clientX - r.left, my = ev.clientY - r.top;
      if (mx < 0 || my < 0 || mx > r.width || my > r.height) { this.opts.onHover(null, ev); return; }
      this.opts.onHover(this.hit(mx, my), ev);
    };
    window.onmouseup = ev => {
      if (!drag) return;
      const d = drag; drag = null; cv.classList.remove('dragging');
      if (d.moved || ev.button !== 0) return;
      const r = cv.getBoundingClientRect();
      this.opts.onPick(this.hit(ev.clientX - r.left, ev.clientY - r.top), ev);
    };
    cv.ondblclick = ev => {
      const r = cv.getBoundingClientRect();
      const ref = this.hit(ev.clientX - r.left, ev.clientY - r.top);
      if (ref) this.opts.onToggle(ref);
    };
    cv.onwheel = ev => {
      ev.preventDefault();
      const r = cv.getBoundingClientRect();
      const mx = ev.clientX - r.left, my = ev.clientY - r.top;
      const p = this.paneAt(mx);
      const [wx, wy] = this.toWorld(p, mx, my);
      const f = Math.pow(1.0018, -ev.deltaY);
      p.s = Math.min(Math.max(p.s * f, 0.5), 2000);
      p.tx = mx - wx * this._sx(p); p.ty = my + wy * p.s;
      this.render();
    };
    cv.onmouseleave = ev => this.opts.onHover(null, ev);
  }

  render() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this._draw(); });
  }

  _draw() {
    if (!this.ctx || !this.g) return;
    const ctx = this.ctx, d = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = COL.bg; ctx.fillRect(0, 0, this.cv.width, this.cv.height);
    for (const p of this.panes) {
      ctx.save();
      ctx.beginPath(); ctx.rect(p.x * d, 0, p.w * d, this.H * d); ctx.clip();
      this._drawPane(p);
      ctx.restore();
    }
    if (this.mode === 'both') {
      ctx.setTransform(d, 0, 0, d, 0, 0);
      ctx.strokeStyle = '#2a2f39'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(this.W / 2 + 0.5, 0); ctx.lineTo(this.W / 2 + 0.5, this.H); ctx.stroke();
      ctx.font = '600 12px "Segoe UI"'; ctx.fillStyle = '#9aa1ad';
      ctx.fillText('TOP', 12, 18); ctx.fillText('BOTTOM (seen from below)', this.W / 2 + 12, 18);
    } else if (this.panes.length) {
      // which side this is, big enough to see from the bench
      const bottom = this.panes[0].side === 1;
      ctx.setTransform(d, 0, 0, d, 0, 0);
      ctx.font = '700 22px "Segoe UI"'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillStyle = bottom ? '#ffb86b' : '#7fb8ff';
      ctx.fillText(bottom ? 'BOTTOM' : 'TOP', 16, 12);
      if (bottom) { ctx.font = '12px "Segoe UI"'; ctx.fillStyle = '#9aa1ad'; ctx.fillText('seen from below (mirrored)', 16, 38); }
    }
  }

  _drawPane(p) {
    const ctx = this.ctx, d = this.dpr, S = this.side[p.side];
    const world = () => ctx.setTransform(d * this._sx(p), 0, 0, -d * p.s, d * p.tx, d * p.ty);
    const px = n => n / p.s; // n screen pixels in mm
    world();
    ctx.fillStyle = COL.board; ctx.fill(this.outline, 'evenodd');
    ctx.fillStyle = COL.pad; ctx.fill(S.pads);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (this.showFab) {
      ctx.strokeStyle = COL.fab;
      for (const [w, path] of S.fab) { ctx.lineWidth = Math.max(+w, px(1)); ctx.stroke(path); }
    }
    ctx.strokeStyle = COL.silk; ctx.fillStyle = COL.silk;
    for (const [w, path] of S.silk) { ctx.lineWidth = Math.max(+w, px(0.8)); ctx.stroke(path); }
    for (const f of S.silkFill) ctx.fill(f, 'evenodd');
    ctx.strokeStyle = COL.edge; ctx.lineWidth = px(1.5); ctx.stroke(this.outline);

    // placed / problem overlay
    const st = new Map();
    for (const q of this.parts.values()) {
      if (q.s !== p.side) continue;
      const s = this.opts.state(q.r); st.set(q.r, s);
      if (!s.st) continue;
      if (s.st === 'dnp') { // not fitted: purple, dashed edge
        ctx.fillStyle = COL.dnp; ctx.fill(q.path);
        ctx.strokeStyle = COL.dnpEdge; ctx.lineWidth = px(1.6); ctx.setLineDash([px(4), px(3)]); ctx.stroke(q.path); ctx.setLineDash([]);
        continue;
      }
      if (s.st === 'pnp') { // the machine's, not placed yet: light blue, dashed edge
        ctx.fillStyle = COL.pnp; ctx.fill(q.path);
        ctx.strokeStyle = COL.pnpEdge; ctx.lineWidth = px(1.4); ctx.setLineDash([px(3), px(2)]); ctx.stroke(q.path); ctx.setLineDash([]);
        continue;
      }
      ctx.fillStyle = s.st === 'pnpdone' ? COL.pnpDone : s.st === 'problem' ? COL.problem : (this.colorByUser && s.color ? hexA(s.color, 0.55) : COL.placed);
      ctx.fill(q.path);
    }

    const hl = this.hl;
    if (hl.size) {
      ctx.setTransform(d, 0, 0, d, 0, 0);
      ctx.fillStyle = 'rgba(6,8,11,0.5)'; ctx.fillRect(p.x, 0, p.w, this.H);
      world();
      for (const r of hl) {
        const q = this.parts.get(r); if (!q || q.s !== p.side) continue;
        const s = st.get(r) || {};
        ctx.fillStyle = s.st === 'pnpdone' ? 'rgba(47,111,214,0.9)' : s.st === 'pnp' ? 'rgba(64,140,255,0.6)' : s.st === 'dnp' ? 'rgba(190,120,255,0.55)' : s.st === 'placed' ? 'rgba(46,204,113,0.5)' : s.st === 'problem' ? COL.problem : COL.target;
        ctx.fill(q.path);
        const pads = S.padsBy.get(r); if (pads) { ctx.fillStyle = COL.padHi; ctx.fill(pads); }
        ctx.strokeStyle = s.st === 'pnp' || s.st === 'pnpdone' ? COL.pnpEdge : s.st === 'dnp' ? COL.dnpEdge : s.st === 'placed' ? COL.doneEdge : s.st === 'problem' ? COL.problemEdge : COL.targetEdge;
        ctx.lineWidth = px(2); ctx.stroke(q.path);
      }
    }
    if (this.selRef) {
      const q = this.parts.get(this.selRef);
      if (q && q.s === p.side) {
        ctx.strokeStyle = COL.sel; ctx.lineWidth = px(3); ctx.stroke(q.path);
        const pads = S.padsBy.get(q.r); if (pads) { ctx.fillStyle = COL.padHi; ctx.fill(pads); }
      }
    }

    // labels (screen space)
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const q of this.parts.values()) {
      if (q.s !== p.side) continue;
      const big = hl.has(q.r) || q.r === this.selRef;
      const [ax, ay] = this.toScreen(p, q.bb[0], q.bb[1]);
      const [bx, by] = this.toScreen(p, q.bb[2], q.bb[3]);
      const w = Math.abs(bx - ax), h = Math.abs(by - ay);
      const X = (ax + bx) / 2, Y = (ay + by) / 2;
      if (X < p.x - 50 || X > p.x + p.w + 50 || Y < -50 || Y > this.H + 50) continue;
      const dnp = (st.get(q.r) || {}).st === 'dnp';
      if (dnp && w > 6 && h > 6) { // not fitted: a cross over the part
        ctx.strokeStyle = COL.dnpEdge; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(Math.min(ax, bx), Math.min(ay, by)); ctx.lineTo(Math.max(ax, bx), Math.max(ay, by));
        ctx.moveTo(Math.max(ax, bx), Math.min(ay, by)); ctx.lineTo(Math.min(ax, bx), Math.max(ay, by)); ctx.stroke();
      }
      if (big) continue; // drawn last, on top
      if (!this.showLabels) continue;
      const fs = Math.min(h * 0.45, w * 0.3, 15) * this.labelScale;
      if (fs < 7) continue;
      ctx.font = `${fs.toFixed(1)}px Consolas, monospace`;
      if (ctx.measureText(q.r).width > w * 0.95) continue;
      ctx.fillStyle = dnp ? COL.dnpEdge : hl.size ? 'rgba(200,205,214,0.35)' : 'rgba(225,229,235,0.75)';
      ctx.fillText(q.r, X, Y);
    }
    // pin 1: a cyan dot on the pin-1 pad of ICs, diodes, LEDs and other polarised parts
    if (this.pin1 !== 'off' && this.opts.polar) {
      for (const q of this.parts.values()) {
        if (q.s !== p.side) continue;
        const on = hl.has(q.r) || q.r === this.selRef;
        if (this.pin1 === 'row' && !on) continue;
        const pi = S.pins.get(q.r); if (!pi || !pi.p1) continue;
        if ((st.get(q.r) || {}).st === 'dnp') continue;
        const np = [...pi.names].filter(n => n !== '0').length;
        if (np < 2 || (np === 2 && !this.opts.polar(q.r))) continue;
        const [ax, ay] = this.toScreen(p, q.bb[0], q.bb[1]), [bx, by] = this.toScreen(p, q.bb[2], q.bb[3]);
        if (Math.max(Math.abs(bx - ax), Math.abs(by - ay)) < 10) continue; // too small to see
        const [X, Y] = this.toScreen(p, pi.p1.x, pi.p1.y);
        const padPx = Math.min(pi.p1.w, pi.p1.h) * p.s;
        const r = Math.max(on ? 4.5 : 3.5, Math.min(on ? 8 : 6, padPx * 0.45 + (on ? 2 : 0)));
        ctx.beginPath(); ctx.arc(X, Y, r, 0, Math.PI * 2);
        ctx.fillStyle = COL.pin1; ctx.fill();
        ctx.lineWidth = on ? 2 : 1.2; ctx.strokeStyle = on ? '#fff' : 'rgba(0,0,0,0.85)'; ctx.stroke();
      }
    }
    const pill = (q, color) => {
      const [ax, ay] = this.toScreen(p, q.bb[0], q.bb[1]);
      const [bx, by] = this.toScreen(p, q.bb[2], q.bb[3]);
      const X = (ax + bx) / 2, Y = Math.min(ay, by) - 11;
      ctx.font = '600 12px Consolas, monospace';
      const tw = ctx.measureText(q.r).width + 10;
      ctx.fillStyle = 'rgba(10,12,15,0.88)';
      ctx.beginPath(); ctx.roundRect(X - tw / 2, Y - 9, tw, 18, 4); ctx.fill();
      ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.fillText(q.r, X, Y + 0.5);
    };
    for (const r of hl) {
      const q = this.parts.get(r); if (!q || q.s !== p.side) continue;
      const s = st.get(r) || {};
      pill(q, s.st === 'pnp' || s.st === 'pnpdone' ? COL.pnpEdge : s.st === 'dnp' ? COL.dnpEdge : s.st === 'placed' ? COL.doneEdge : s.st === 'problem' ? COL.problemEdge : COL.targetEdge);
    }
    if (this.selRef) { const q = this.parts.get(this.selRef); if (q && q.s === p.side) pill(q, COL.sel); }
  }
}

function hexA(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return `rgba(46,204,113,${a})`;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}
