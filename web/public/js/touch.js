// On-screen controls for phones and tablets.
//
// The layout follows the usual mobile-emulator design: a d-pad on the left, the four face buttons in
// the SNES diamond on the right, L and R in the top corners, Select and Start between them, and small
// Menu and fast-forward buttons. Behaviour:
//   - Every finger is tracked on its own (multi-touch), so you can walk and press buttons at once.
//   - A finger that lands on the d-pad keeps steering it wherever it slides (8 directions, small dead
//     zone in the middle), so the thumb never "falls off" the pad.
//   - A finger that lands on the face buttons can slide between them; between two neighbours it presses
//     both (B+Y to run while confirming, B+A, ...).
//   - Other buttons are pressed while a finger is on them.
// Shown automatically on touch screens (hidden again when a keyboard or controller is used, back on the
// next touch), or always / never (Controllers screen and in-game menu). Size, opacity and vibration are
// per-device preferences.
import { Pad } from './emulator.js';
import { MENU_BUTTON } from './input.js';
import { getPref, setPref } from './storage.js';

export const TOUCH_MODES = [['auto', 'Auto'], ['on', 'Always'], ['off', 'Never']];   // auto: on touch screens, out of the way while a keyboard or controller is used
export const TOUCH_SIZES = [[0.8, 'Small'], [1, 'Medium'], [1.2, 'Large'], [1.4, 'Extra large']];
export const TOUCH_OPACITY = [[0.25, 'Faint'], [0.45, 'Light'], [0.7, 'Normal'], [0.95, 'Solid']];

const FACE = [  // SNES layout: X top, A right, B bottom, Y left
  { bit: Pad.X, label: 'X', dx: 0, dy: -1 },
  { bit: Pad.A, label: 'A', dx: 1, dy: 0 },
  { bit: Pad.B, label: 'B', dx: 0, dy: 1 },
  { bit: Pad.Y, label: 'Y', dx: -1, dy: 0 },
];
const TURBO = 1 << 16;  // not a SNES button: fast-forward while held

export class TouchControls {
  constructor(stage) {
    this.stage = stage;
    this.mode = getPref('touchMode', 'auto');
    this.size = Number(getPref('touchSize', 1));
    this.opacity = Number(getPref('touchOpacity', 0.45));
    this.vibrate = getPref('touchVibrate', true);
    this.coarse = matchMedia('(pointer: coarse)');
    this.lastTouch = 0;          // last time a finger was used (auto mode shows the controls)
    this.lastOther = 0;          // last time a keyboard or controller was used (auto mode hides them)
    this.playing = false;
    this.visible = false;
    this.mask = 0;
    this.tapGame = 0;
    this.tapUi = 0;
    this.pointers = new Map();   // pointerId -> { kind, mask }
    this.geom = null;
    this.onChange = null;        // called when visibility or layout changes (the page refits the game)
    this.build();
    window.addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch') this.touched(); }, { capture: true, passive: true });
    window.addEventListener('keydown', () => this.otherInput(), { passive: true });
    window.addEventListener('resize', () => this.layout());
    this.coarse.addEventListener?.('change', () => this.update());
  }

  build() {
    const root = this.root = document.createElement('div');
    root.id = 'touch';
    root.hidden = true;
    const el = (cls, text = '') => { const d = document.createElement('div'); d.className = cls; d.textContent = text; root.appendChild(d); return d; };
    this.dpad = el('t-zone t-dpad');
    this.dpadArms = ['up', 'down', 'left', 'right'].map((d) => { const a = document.createElement('div'); a.className = `t-arm t-${d}`; this.dpad.appendChild(a); return a; });
    this.faceZone = el('t-zone t-face-zone');
    this.face = FACE.map((f) => ({ ...f, el: el('t-btn t-face', f.label) }));
    this.rects = [
      { bit: 1 << Pad.L, el: el('t-zone t-btn t-shoulder', 'L') },
      { bit: 1 << Pad.R, el: el('t-zone t-btn t-shoulder', 'R') },
      { bit: 1 << Pad.SELECT, el: el('t-zone t-btn t-pill', 'SELECT') },
      { bit: 1 << Pad.START, el: el('t-zone t-btn t-pill', 'START') },
      { bit: 1 << MENU_BUTTON, el: el('t-zone t-btn t-small', '☰') },
      { bit: TURBO, el: el('t-zone t-btn t-small t-ff', '▶▶') },
    ];
    root.addEventListener('pointerdown', (e) => this.down(e));
    root.addEventListener('pointermove', (e) => this.move(e));
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) root.addEventListener(ev, (e) => this.up(e));
    root.addEventListener('contextmenu', (e) => e.preventDefault());
    this.stage.appendChild(root);
  }

  // --- preferences ---
  setMode(m) { this.mode = m; setPref('touchMode', m); if (m === 'on') this.lastTouch = performance.now(); this.update(); }
  setSize(s) { this.size = s; setPref('touchSize', s); this.layout(); }
  setOpacity(o) { this.opacity = o; setPref('touchOpacity', o); this.root.style.setProperty('--t-opacity', o); }
  setVibrate(v) { this.vibrate = v; setPref('touchVibrate', v); }

  // --- visibility ---
  touched() { this.lastTouch = performance.now(); if (!this.visible) this.update(); }
  otherInput() { this.lastOther = performance.now(); if (this.visible && this.mode === 'auto') this.update(); }
  setPlaying(p) { if (p !== this.playing) { this.playing = p; this.update(); } }
  wanted() {
    if (this.mode === 'off') return false;
    if (this.mode === 'on') return true;
    if (this.lastOther > this.lastTouch) return false;   // keyboard or controller in use
    return this.lastTouch > 0 || this.coarse.matches;
  }
  update() {
    const show = this.playing && this.wanted();
    if (show === this.visible) return;
    this.visible = show;
    this.root.hidden = !show;
    document.body.classList.toggle('touch-play', show);
    if (!show) { this.pointers.clear(); this.mask = 0; this.paint(); }
    this.layout();
  }

  // room the controls need under the game in portrait (the page keeps the game above it)
  reservedBottom() {
    if (!this.visible || !this.geom?.portrait) return 0;
    return this.geom.band + (this.stage.clientHeight - this.root.offsetTop - this.root.clientHeight);
  }

  // --- layout (all in CSS pixels of the stage) ---
  layout() {
    if (!this.visible) { this.onChange?.(); return; }
    // the overlay stays clear of notches and rounded corners (safe-area insets, see app.css)
    const W = this.root.clientWidth, H = this.root.clientHeight;
    const portrait = H > W * 1.1;
    const s = this.size;
    const g = { W, H, portrait };
    if (portrait) {
      g.r = Math.min(W * 0.17, H * 0.12) * s;              // d-pad radius
      g.band = Math.min(H * 0.5, g.r * 4.4);                // height of the controls band
      const cy = H - g.band * 0.46;
      g.dpad = { x: g.r * 1.35 + 8, y: cy };
      g.faceC = { x: W - g.r * 1.35 - 8, y: cy };
      const top = H - g.band + 4;
      const sw = g.r * 1.5, sh = g.r * 0.55;
      g.rects = [
        { x: 8, y: top, w: sw, h: sh }, { x: W - 8 - sw, y: top, w: sw, h: sh },
      ];
    } else {
      g.r = Math.min(H * 0.16, W * 0.1) * s;
      g.band = 0;
      const pad = g.r * 0.3 + 10;
      g.dpad = { x: pad + g.r * 1.1, y: H - pad - g.r * 1.1 };
      g.faceC = { x: W - pad - g.r * 1.1, y: H - pad - g.r * 1.1 };
      const sw = g.r * 1.6, sh = g.r * 0.6;
      g.rects = [
        { x: 10, y: 10, w: sw, h: sh }, { x: W - 10 - sw, y: 10, w: sw, h: sh },
      ];
    }
    const r = g.r;
    g.fb = r * 0.42;            // face button radius
    g.fd = r * 0.66;            // face button distance from the cluster centre
    const pw = r * 0.95, ph = r * 0.36, gap = r * 0.18;
    const py = H - ph - (portrait ? 10 : 12);
    g.rects.push({ x: W / 2 - gap / 2 - pw, y: py, w: pw, h: ph }, { x: W / 2 + gap / 2, y: py, w: pw, h: ph });
    const sm = r * 0.5, sy = portrait ? H - g.band + 4 : 10;
    g.rects.push({ x: W / 2 - sm - 6, y: sy, w: sm, h: sm }, { x: W / 2 + 6, y: sy, w: sm, h: sm });
    this.geom = g;

    const place = (e, x, y, w, h) => Object.assign(e.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
    place(this.dpad, g.dpad.x - r, g.dpad.y - r, 2 * r, 2 * r);
    place(this.faceZone, g.faceC.x - r * 1.25, g.faceC.y - r * 1.25, r * 2.5, r * 2.5);
    for (const f of this.face) place(f.el, g.faceC.x + f.dx * g.fd - g.fb, g.faceC.y + f.dy * g.fd - g.fb, 2 * g.fb, 2 * g.fb);
    this.rects.forEach((b, i) => place(b.el, g.rects[i].x, g.rects[i].y, g.rects[i].w, g.rects[i].h));
    this.root.style.setProperty('--t-r', `${r}px`);
    this.root.style.setProperty('--t-opacity', this.opacity);
    this.onChange?.();
  }

  // --- input ---
  point(e) {
    const b = this.root.getBoundingClientRect();
    return { x: e.clientX - b.left, y: e.clientY - b.top };
  }
  classify(p) {
    const g = this.geom;
    if (Math.hypot(p.x - g.dpad.x, p.y - g.dpad.y) < g.r * 1.3) return 'dpad';
    if (Math.hypot(p.x - g.faceC.x, p.y - g.faceC.y) < g.r * 1.35) return 'face';
    for (let i = 0; i < g.rects.length; i++) if (this.inRect(p, g.rects[i], 10)) return 'rect' + i;
    return null;
  }
  inRect(p, r, slop) { return p.x >= r.x - slop && p.x <= r.x + r.w + slop && p.y >= r.y - slop && p.y <= r.y + r.h + slop; }
  maskFor(kind, p) {
    const g = this.geom;
    if (kind === 'dpad') {
      const dx = p.x - g.dpad.x, dy = p.y - g.dpad.y;
      if (Math.hypot(dx, dy) < g.r * 0.2) return 0;
      const sector = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));  // 0 right, 2 down, +-4 left, -2 up
      const dirs = { 0: [Pad.RIGHT], 1: [Pad.RIGHT, Pad.DOWN], 2: [Pad.DOWN], 3: [Pad.DOWN, Pad.LEFT], 4: [Pad.LEFT], '-4': [Pad.LEFT],
        '-3': [Pad.LEFT, Pad.UP], '-2': [Pad.UP], '-1': [Pad.UP, Pad.RIGHT] }[sector];
      return dirs.reduce((m, b) => m | 1 << b, 0);
    }
    if (kind === 'face') {
      const d = this.face.map((f) => Math.hypot(p.x - (g.faceC.x + f.dx * g.fd), p.y - (g.faceC.y + f.dy * g.fd)));
      let m = 0;
      d.forEach((v, i) => { if (v < g.fb * 1.2) m |= 1 << this.face[i].bit; });
      if (!m) {  // off the buttons but still near the cluster: the nearest one
        const i = d.indexOf(Math.min(...d));
        if (d[i] < g.fb * 2) m = 1 << this.face[i].bit;
      }
      return m;
    }
    if (kind?.startsWith('rect')) {
      const i = Number(kind.slice(4));
      return this.inRect(p, g.rects[i], 24) ? this.rects[i].bit : 0;
    }
    return 0;
  }
  down(e) {
    if (!this.visible || !this.geom) return;
    const p = this.point(e);
    const kind = this.classify(p);
    if (!kind) return;
    e.preventDefault();
    try { e.target.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    this.pointers.set(e.pointerId, { kind, mask: this.maskFor(kind, p) });
    this.recompute();
  }
  move(e) {
    const t = this.pointers.get(e.pointerId);
    if (!t) return;
    e.preventDefault();
    t.mask = this.maskFor(t.kind, this.point(e));
    this.recompute();
  }
  up(e) {
    if (!this.pointers.delete(e.pointerId)) return;
    this.recompute();
  }
  recompute() {
    let m = 0;
    for (const t of this.pointers.values()) m |= t.mask;
    const fresh = m & ~this.mask;
    this.mask = m;
    // a tap shorter than a frame still counts: kept until the game and the menus have each seen it
    this.tapGame |= fresh;
    this.tapUi |= fresh;
    if (fresh && this.vibrate && navigator.vibrate) navigator.vibrate(12);
    this.paint();
  }
  paint() {
    const m = this.mask;
    const dirs = [Pad.UP, Pad.DOWN, Pad.LEFT, Pad.RIGHT];
    this.dpadArms.forEach((a, i) => a.classList.toggle('on', !!(m & 1 << dirs[i])));
    for (const f of this.face) f.el.classList.toggle('on', !!(m & 1 << f.bit));
    for (const b of this.rects) b.el.classList.toggle('on', !!(m & b.bit));
  }

  // SNES buttons (and the menu bit) held on screen; turbo separately
  // (reader: 'game' or 'ui', each with its own latch of taps not yet seen)
  buttons(reader = 'game') {
    if (!this.visible) return 0;
    const key = reader === 'ui' ? 'tapUi' : 'tapGame';
    const m = (this.mask | this[key]) & ~TURBO;
    this[key] = 0;
    return m;
  }
  turbo() { return this.visible && !!(this.mask & TURBO); }
}
