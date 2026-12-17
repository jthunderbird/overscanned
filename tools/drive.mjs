// Scripted headless play for analysing a game's layer usage.
// node tools/drive.mjs <rom> <outDir> <script.json | inline-json>
// Script: array of steps, run in order:
//   { "wait": 120 }                       run frames with no input
//   { "press": "A", "times": 3, "gap": 20 } tap a button (B Y SELECT START UP DOWN LEFT RIGHT A X L R)
//   { "hold": ["RIGHT"], "frames": 60 }   hold buttons
//   { "shot": "name" }                    dump composite + layers + summary as <outDir>/<name>.*
//   { "every": 300, "until": 3000 }       (alone) dump a shot every N frames until frame M
//   { "saveState": "file" } / { "loadState": "file" }
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import createSnes9x from '../web/public/core/snes9x.js';

const [romPath, outDir, scriptArg] = process.argv.slice(2);
const script = JSON.parse(existsSync(scriptArg) ? readFileSync(scriptArg, 'utf8') : scriptArg);
mkdirSync(outDir, { recursive: true });

const BIT = { B: 0, Y: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7, A: 8, X: 9, L: 10, R: 11 };
const m = await createSnes9x();
m.FS.mkdirTree('/system');
m.FS.mkdirTree('/roms');
const romFile = '/roms/' + basename(romPath).replace(/[^\w.\-]+/g, '_');
m.FS.writeFile(romFile, readFileSync(romPath));
m._hd_init();
if (!m.ccall('hd_load', 'number', ['string'], [romFile])) throw new Error('load failed');

let frame = 0;
const run = (n, mask = 0) => {
  m._hd_set_pad(0, mask);
  for (let i = 0; i < n; i++) { m._hd_run_frame(); m._hd_audio_clear(); frame++; }
  m._hd_set_pad(0, 0);
};
const maskOf = (names) => names.reduce((a, n) => a | (1 << BIT[n]), 0);

const W = 256, H = 240, PLANE = W * H;
const c555 = (c) => [((c & 31) * 255) / 31 | 0, (((c >> 5) & 31) * 255) / 31 | 0, (((c >> 10) & 31) * 255) / 31 | 0];
function shot(name) {
  const planes = m.HEAPU32.subarray(m._hd_capture_planes() >>> 2, (m._hd_capture_planes() >>> 2) + 6 * PLANE);
  const lines = m.HEAPU32.subarray(m._hd_capture_lines() >>> 2, (m._hd_capture_lines() >>> 2) + H * 16);
  const visible = m._hd_capture_height();
  // montage: composite + BG1..4 + OBJ in a 3x2 grid, empty pixels checkered
  const MW = W * 3, MH = visible * 2;
  const rgb = Buffer.alloc(MW * MH * 3);
  const stats = {};
  for (let p = 0; p < 6; p++) {
    const src = p === 0 ? 5 : p - 1;
    const ox = (p % 3) * W, oy = Math.floor(p / 3) * visible;
    const st = { pixels: 0, main: 0, sub: 0, math: 0, hi: 0, prio: {} };
    for (let y = 1; y <= visible; y++) {
      for (let x = 0; x < W; x++) {
        const v = planes[src * PLANE + y * W + x];
        const i = ((oy + y - 1) * MW + ox + x) * 3;
        const pr = (v >> 16) & 255;
        if (src === 5 || pr) {
          const [r, g, b] = c555(v & 0x7fff);
          rgb[i] = r; rgb[i + 1] = g; rgb[i + 2] = b;
          if (src < 5) {
            const f = v >>> 24;
            st.pixels++;
            if (f & 1) st.main++;
            if (f & 2) st.sub++;
            if (f & 4) st.math++;
            if ((f >> 3) & 1) st.hi++;
            st.prio[pr] = (st.prio[pr] || 0) + 1;
          }
        } else {
          const c = ((x >> 3) + (y >> 3)) & 1 ? 36 : 52;
          rgb[i] = c; rgb[i + 1] = c; rgb[i + 2] = c + 24;
        }
      }
    }
    if (src < 5) stats[['bg1', 'bg2', 'bg3', 'bg4', 'obj'][src]] = st;
  }
  writeFileSync(join(outDir, `${name}.ppm`), Buffer.concat([Buffer.from(`P6\n${MW} ${MH}\n255\n`), rgb]));
  const lineInfo = [];
  let prev = '';
  for (let y = 1; y <= visible; y++) {
    const l = lines.subarray(y * 16, y * 16 + 16);
    const d = {
      mode: (l[0] >>> 24) & 7, bg3top: (l[0] >>> 27) & 1, bright: (l[0] >>> 16) & 15,
      colorFlags: (l[1] >>> 16) & 255, mathMask: l[1] >>> 24, main: l[2] & 31, sub: (l[2] >>> 8) & 31,
      scroll: [3, 4, 5, 6].map((i) => `${l[i] & 0x3ff},${(l[i] >>> 16) & 0x3ff}`).join(' '),
    };
    const key = JSON.stringify(d);
    if (key !== prev) lineInfo.push({ fromLine: y, ...d });
    prev = key;
  }
  const sprites = [];
  const sp = m._hd_capture_sprites(), size = m._hd_capture_sprite_size();
  const dv = new DataView(m.HEAPU8.buffer, sp, 128 * size);
  for (let n = 0; n < 128; n++) {
    const o = n * size;
    if (!(dv.getUint8(o + 8) & 1)) continue;
    sprites.push([dv.getInt16(o, true), dv.getInt16(o + 2, true), dv.getUint8(o + 4), dv.getUint8(o + 5), dv.getUint8(o + 6)]);
  }
  writeFileSync(join(outDir, `${name}.json`), JSON.stringify({ frame, stats, lineInfo, sprites }, null, 1));
  console.log(`shot ${name} @${frame}: ` + Object.entries(stats).map(([k, s]) => `${k}=${s.pixels}${s.sub ? ' sub' + s.sub : ''}${s.math ? ' math' + s.math : ''}${s.hi ? ' hi' + s.hi : ''}`).join(' ') + ` | modes ${[...new Set(lineInfo.map((l) => l.mode))]} bands ${lineInfo.length}`);
}

for (const step of script) {
  if (step.every) {
    while (frame < step.until) { run(step.every); shot(`f${String(frame).padStart(5, '0')}`); }
  } else if (step.wait) run(step.wait);
  else if (step.press) {
    for (let i = 0; i < (step.times || 1); i++) { run(step.holdFrames || 4, maskOf([step.press])); run(step.gap ?? 20); }
  } else if (step.hold) run(step.frames, maskOf(step.hold));
  else if (step.shot) shot(step.shot);
  else if (step.saveState) {
    m._hd_state_save();
    const len = m._hd_state_length(), ptr = m._hd_state_buffer(len);
    writeFileSync(step.saveState, m.HEAPU8.slice(ptr, ptr + len));
    console.log(`saved state @${frame} -> ${step.saveState}`);
  } else if (step.loadState) {
    const s = readFileSync(step.loadState);
    m.HEAPU8.set(s, m._hd_state_buffer(s.length));
    if (!m._hd_state_load(s.length)) throw new Error('loadState failed');
  }
}
