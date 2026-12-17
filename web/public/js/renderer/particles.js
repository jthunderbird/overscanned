// Ambient particles, simulated on the CPU in the game's pixel space (256 x 240):
//   embers  rise from the point lights (flames, torches) found by the lighting pass, in their colour,
//           bright enough to catch the bloom;
//   motes   dust drifting slowly over the whole field, brighter where local light falls.
// Positions follow the field when the game scrolls (BG1's scroll registers), so particles stay where
// they were born instead of sliding with the screen. Nothing is allocated per frame.

const MAX = 192;
export const PARTICLE_STRIDE = 8;  // x, y, z, size, r, g, b, a  (x, y in capture pixels)

export class Particles {
  constructor() {
    this.p = new Float32Array(MAX * 10);  // x, y, vx, vy, age, life, size, r, g, b
    this.kind = new Uint8Array(MAX);      // 0 free, 1 ember, 2 mote
    this.out = new Float32Array(MAX * PARTICLE_STRIDE);
    this.count = 0;
    this.lastScroll = null;
    this.emberAcc = new Float32Array(8);
    this.seed = 1;
  }

  rand() {  // small LCG: deterministic and allocation-free
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  reset() { this.kind.fill(0); this.lastScroll = null; }

  spawn(kind, x, y, vx, vy, life, size, r, g, b) {
    for (let i = 0; i < MAX; i++) {
      if (this.kind[i]) continue;
      this.kind[i] = kind;
      this.p.set([x, y, vx, vy, 0, life, size, r, g, b], i * 10);
      return;
    }
  }

  // dt seconds; amount 0..1; lights: Float32Array x,y,intensity,radius per light; colors rgb per light;
  // scroll: [x, y] of BG1 (or null); lightAt(x, y) -> 0..1 local light level; visible lines
  update(dt, amount, lights, colors, nLights, scroll, lightAt, visible) {
    dt = Math.min(dt, 0.1);
    let sx = 0, sy = 0;
    if (scroll && this.lastScroll) {
      const wrap = (d) => ((d + 512) & 1023) - 512;
      sx = wrap(scroll[0] - this.lastScroll[0]);
      sy = wrap(scroll[1] - this.lastScroll[1]);
      if (Math.abs(sx) > 48 || Math.abs(sy) > 48) { this.reset(); sx = sy = 0; }  // a cut to another scene
    }
    this.lastScroll = scroll ? [scroll[0], scroll[1]] : null;
    const P = this.p;
    let motes = 0;
    for (let i = 0; i < MAX; i++) {
      if (!this.kind[i]) continue;
      const o = i * 10;
      P[o + 4] += dt;
      if (P[o + 4] >= P[o + 5] || amount <= 0) { this.kind[i] = 0; continue; }
      if (this.kind[i] === 2) motes++;
      const t = P[o + 4];
      // embers sway as they rise; motes wander
      const sway = this.kind[i] === 1 ? Math.sin(t * 5 + i) * 6 : Math.sin(t * 0.7 + i * 1.7) * 2;
      P[o] += (P[o + 2] + sway) * dt - sx;
      P[o + 1] += P[o + 3] * dt - sy;
      if (this.kind[i] === 1) P[o + 3] *= 1 - dt * 0.4;  // embers slow as they cool
    }
    if (amount <= 0) return;
    // embers: each light throws a few per second, more for a stronger flame
    for (let n = 0; n < nLights; n++) {
      const I = lights[n * 4 + 2];
      this.emberAcc[n] += dt * amount * I * 5;
      while (this.emberAcc[n] >= 1) {
        this.emberAcc[n] -= 1;
        const r = colors[n * 3], g = colors[n * 3 + 1], b = colors[n * 3 + 2];
        this.spawn(1, lights[n * 4] + (this.rand() - 0.5) * 10, lights[n * 4 + 1] + (this.rand() - 0.5) * 6,
          (this.rand() - 0.5) * 8, -(10 + this.rand() * 16), 1.0 + this.rand() * 1.6, 0.8 + this.rand() * 0.8,
          Math.min(1, r * 1.1 + 0.1), g * 0.75 + 0.1, b * 0.4);
      }
    }
    // dust motes over the field
    const want = Math.round(40 * amount);
    for (let k = motes; k < want; k++) {
      if (this.rand() > dt * 2) continue;  // trickle in
      this.spawn(2, this.rand() * 256, 1 + this.rand() * visible, (this.rand() - 0.5) * 5, (this.rand() - 0.5) * 3,
        5 + this.rand() * 5, 1.0 + this.rand() * 1.2, 1, 0.95, 0.85);
    }
    this.lightAt = lightAt;
  }

  // fills this.out (x, y, z offset, size, r, g, b, a) and returns the count
  build(amount) {
    const P = this.p, out = this.out;
    let n = 0;
    for (let i = 0; i < MAX; i++) {
      const k = this.kind[i];
      if (!k) continue;
      const o = i * 10, t = P[o + 4], life = P[o + 5];
      const fade = Math.min(1, t / 0.3) * Math.min(1, (life - t) / 0.6);
      let a;
      if (k === 1) a = fade * (0.75 + 0.25 * Math.sin(t * 23 + i)) * 2.2;  // flickering, HDR bright
      else {
        const L = this.lightAt ? this.lightAt(P[o], P[o + 1]) : 0;
        a = fade * (0.05 + Math.min(0.5, L * 0.6));
      }
      const q = n * PARTICLE_STRIDE;
      out[q] = P[o]; out[q + 1] = P[o + 1]; out[q + 2] = k === 1 ? -3 : ((i * 7) % 11) - 8; out[q + 3] = P[o + 6];
      out[q + 4] = P[o + 7] * a * amount; out[q + 5] = P[o + 8] * a * amount; out[q + 6] = P[o + 9] * a * amount; out[q + 7] = 1;
      n++;
    }
    this.count = n;
    return n;
  }
}
