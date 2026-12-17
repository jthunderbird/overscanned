// Genre survey: plays a ROM headless from a script and records how the game drives the PPU (BG mode,
// layer use, colour math, UI bands, view evidence, sprites) every `sample` frames into samples.jsonl,
// with composite thumbnails every `thumb` frames. Used to find what a game type has in common.
// node tools/survey.mjs <rom> <outDir> <script.json | inline-json> [state-to-load]
// Steps: {wait:n} {press:"A",times,gap} {hold:["RIGHT"],frames} {mash:n,seed,buttons} {save:"f"} {load:"f"} {shot:"name"}
// Global step: {sample: 30, thumb: 150}
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const REPO = new URL('..', import.meta.url).pathname;
const { default: createSnes9x } = await import(REPO + '/web/public/core/snes9x.js');
const { detectUiLines, viewEvidence } = await import(REPO + '/web/public/js/renderer/scene.js');

const [romPath, outDir, scriptArg, loadState] = process.argv.slice(2);
const script = JSON.parse(existsSync(scriptArg) ? readFileSync(scriptArg, 'utf8') : scriptArg);
mkdirSync(outDir, { recursive: true });
const cfg = Object.assign({ sample: 30, thumb: 150 }, script.find((s) => s.sample) || {});
const BIT = { B: 0, Y: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7, A: 8, X: 9, L: 10, R: 11 };
const m = await createSnes9x();
m.FS.mkdirTree('/system'); m.FS.mkdirTree('/roms');
const romFile = '/roms/' + basename(romPath).replace(/[^\w.\-]+/g, '_');
m.FS.writeFile(romFile, readFileSync(romPath));
m._hd_init();
if (!m.ccall('hd_load', 'number', ['string'], [romFile])) throw new Error('load failed');
const loadFile = (f) => {
  const s = readFileSync(f);
  m.HEAPU8.set(s, m._hd_state_buffer(s.length));
  if (!m._hd_state_load(s.length)) throw new Error('state load failed');
};
if (loadState) loadFile(loadState);

const W = 256, H = 240, PLANE = W * H;
const samplesFile = join(outDir, 'samples.jsonl');
writeFileSync(samplesFile, '');
let frame = 0;
const memo = {};
const c555 = (c) => [((c & 31) * 255) / 31 | 0, (((c >> 5) & 31) * 255) / 31 | 0, (((c >> 10) & 31) * 255) / 31 | 0];

function thumb(name) {
  const planes = m.HEAPU32.subarray(m._hd_capture_planes() >>> 2, (m._hd_capture_planes() >>> 2) + 6 * PLANE);
  const visible = m._hd_capture_height();
  const rgb = Buffer.alloc(W * visible * 3);
  for (let y = 1; y <= visible; y++) for (let x = 0; x < W; x++) {
    const [r, g, b] = c555(planes[5 * PLANE + y * W + x] & 0x7fff);
    const i = ((y - 1) * W + x) * 3; rgb[i] = r; rgb[i + 1] = g; rgb[i + 2] = b;
  }
  writeFileSync(join(outDir, `${name}.ppm`), Buffer.concat([Buffer.from(`P6\n${W} ${visible}\n255\n`), rgb]));
}

function sample() {
  const planes = m.HEAPU32.subarray(m._hd_capture_planes() >>> 2, (m._hd_capture_planes() >>> 2) + 6 * PLANE);
  const lines = m.HEAPU32.subarray(m._hd_capture_lines() >>> 2, (m._hd_capture_lines() >>> 2) + H * 16);
  const visible = m._hd_capture_height();
  const s = { f: frame, visible, modes: {}, bg3top: 0, blank: 0, dim: 0, hires: 0, mathLines: 0, mathLayers: 0, mathSub: 0, mathHalf: 0,
    subMain: {}, mainKeys: {}, layer: [], winLines: 0, scrollBands: [0, 0, 0, 0] };
  const prevScroll = [-1, -1, -1, -1];
  for (let y = 1; y <= visible; y++) {
    const l = y * 16;
    const l0 = lines[l], l1 = lines[l + 1], l2 = lines[l + 2];
    const mode = (l0 >>> 24) & 7;
    if ((l2 >>> 16) & 1 || ((l0 >>> 16) & 15) === 0) { s.blank++; continue; }
    if (((l0 >>> 16) & 15) < 15) s.dim++;
    s.modes[mode] = (s.modes[mode] || 0) + 1;
    if (mode === 1 && ((l0 >>> 27) & 1)) s.bg3top++;
    if ((l2 >>> 17) & 1) s.hires++;
    const main = l2 & 31, sub = (l2 >>> 8) & 31, mathMask = l1 >>> 24, cf = (l1 >>> 16) & 255;
    s.mainKeys[main] = (s.mainKeys[main] || 0) + 1;
    if (mathMask & 63) { s.mathLines++; s.mathLayers |= mathMask; if (cf & 1) s.mathSub++; if (cf & 2) s.mathHalf++; }
    if (sub) s.subMain[sub] = (s.subMain[sub] || 0) + 1;
    for (let b = 0; b < 4; b++) { const sc = lines[l + 3 + b]; if (sc !== prevScroll[b]) { s.scrollBands[b]++; prevScroll[b] = sc; } }
  }
  // per-layer coverage: pixels on main, hi-priority share, math-flagged share
  for (let p = 0; p < 5; p++) {
    let n = 0, hi = 0, main = 0, subOnly = 0, math = 0;
    for (let y = 1; y <= visible; y++) {
      const row = p * PLANE + y * W;
      for (let x = 0; x < W; x++) {
        const v = planes[row + x];
        if (!(v & 0xff0000)) continue;
        n++;
        const f = v >>> 24;
        if (f & 1) main++; else if (f & 2) subOnly++;
        if (f & 4) math++;
        if ((f >> 3) & 1) hi++;
      }
    }
    s.layer.push([n, main, subOnly, math, hi]);
  }
  // window: composite bit0 = masked out of main
  for (let y = 1; y <= visible; y++) {
    let w = 0;
    for (let x = 0; x < W; x += 8) if ((planes[5 * PLANE + y * W + x] >>> 24) & 1) w++;
    if (w) s.winLines++;
  }
  const ui = detectUiLines(lines, visible);
  let uiN = 0, top = 0, bottom = 0;
  for (let y = 1; y <= visible; y++) if ((ui[y >> 5] >>> (y & 31)) & 1) { uiN++; if (y < visible / 2) top++; else bottom++; }
  s.ui = [uiN, top, bottom];
  s.view = viewEvidence(lines, visible, ui, memo);
  // sprites
  const sp = m._hd_capture_sprites(), size = m._hd_capture_sprite_size();
  const dv = new DataView(m.HEAPU8.buffer, sp, 128 * size);
  let nspr = 0; const sizes = {}; const prio = [0, 0, 0, 0];
  for (let n = 0; n < 128; n++) {
    const o = n * size;
    if (!(dv.getUint8(o + 8) & 1)) continue;
    nspr++;
    const k = `${dv.getUint8(o + 4)}x${dv.getUint8(o + 5)}`;
    sizes[k] = (sizes[k] || 0) + 1;
    prio[dv.getUint8(o + 6) & 3]++;
  }
  s.spr = [nspr, sizes, prio];
  // BG scroll pairs (first playfield line) for parallax analysis
  const mid = Math.min(visible, 120) * 16;
  s.scroll = [3, 4, 5, 6].map((i) => [lines[mid + i] & 0x3ff, (lines[mid + i] >>> 16) & 0x3ff]);
  appendFileSync(samplesFile, JSON.stringify(s) + '\n');
}

let rng = 12345;
const rand = () => ((rng = (rng * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const run = (n, mask = 0) => {
  m._hd_set_pad(0, mask);
  for (let i = 0; i < n; i++) {
    m._hd_run_frame(); m._hd_audio_clear(); frame++;
    if (frame % cfg.sample === 0) sample();
    if (cfg.thumb && frame % cfg.thumb === 0) thumb(`t${String(frame).padStart(6, '0')}`);
  }
  m._hd_set_pad(0, 0);
};
const maskOf = (names) => names.reduce((a, n) => a | (1 << BIT[n]), 0);
for (const step of script) {
  if (step.sample) continue;
  if (step.wait) run(step.wait);
  else if (step.press) for (let i = 0; i < (step.times || 1); i++) { run(step.holdFrames || 4, maskOf([step.press])); run(step.gap ?? 20); }
  else if (step.hold) run(step.frames, maskOf(step.hold));
  else if (step.mash) {
    // wander: walk a random direction, tap A now and then, rarely B (cancel menus)
    if (step.seed) rng = step.seed;
    const end = frame + step.mash;
    const btns = step.buttons || ['A'];
    while (frame < end) {
      const r = rand();
      if (r < 0.55) run(20 + (rand() * 60 | 0), maskOf([['UP', 'DOWN', 'LEFT', 'RIGHT'][rand() * 4 | 0]]));
      else if (r < 0.9) { run(4, maskOf([btns[rand() * btns.length | 0]])); run(16); }
      else { run(4, maskOf(['B'])); run(16); }
    }
  } else if (step.save) {
    m._hd_state_save();
    const len = m._hd_state_length(), ptr = m._hd_state_buffer(len);
    writeFileSync(join(outDir, step.save), m.HEAPU8.slice(ptr, ptr + len));
  } else if (step.load) loadFile(join(outDir, step.load));
  else if (step.shot) thumb(step.shot);
}
console.log('done', basename(romPath), frame);
