// Library test, fast tier: runs every game in a library folder from power-on and from every save
// state found for it, plays a generic button script, and checks what the renderer would decide each
// frame without drawing it (no GPU needed). Writes report.json, report.md and pictures to an output
// folder and compares with the previous report.
//
//   node tools/library-test.mjs <library> [--saves dir] [--out dir] [--baseline report.json]
//                               [--only text] [--start text] [--no-ext]
//
// Library layout: <library>/<type>/<game>.sfc|.smc|.zip, type = rpg, side-scroller, fighter, racer,
// shooter, beat-em-up, puzzle-sports (anything else, or the top level, is "unsorted"). Extra start
// points for a game sit next to it: "<game>.srm" (battery save) and "<game>.states/*.state" (save
// states made by this core). --saves points at a copy of the server's save folder (files named by the
// hash of their key, see web/public/js/main.js), so the states made in the app are found too.
//
// A game is red when one of the fail rules hits (see RULES). The side-area check runs
// tools/ext-check.mjs on each start point (--no-ext skips it). No ROMs or game data go in git.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync, rmSync } from 'node:fs';
import { join, relative, basename, extname, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractRom } from '../web/public/js/zip.js';
import { romTitle } from '../web/public/js/emulator.js';
import { screenSetup, detectUiLines, viewEvidence } from '../web/public/js/renderer/scene.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const createSnes9x = (await import(process.env.CORE ? resolve(process.env.CORE) : '../web/public/core/snes9x.js')).default;

export const TYPES = ['rpg', 'side-scroller', 'fighter', 'racer', 'shooter', 'beat-em-up', 'puzzle-sports', 'unsorted'];
const ROM_EXT = new Set(['.sfc', '.smc', '.swc', '.fig', '.zip']);
const BIT = { B: 0, Y: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7, A: 8, X: 9, L: 10, R: 11 };

// Fail rules. Thresholds are first guesses; tune them from real runs.
const RULES = {
  frozenShare: 0.9,         // picture unchanged for this share of a run from a state, buttons pressed
                            // (shorter still spans are cutscenes and name screens, not freezes)
  blackFrames: 900,         // picture black this long after the boot wait
  menuWhileWalking: 0.15,   // share of walking frames that scroll like a field but are judged menu
  flipsPerMinute: 30,       // field/menu decision changing this often in walking
  extWrongPct: 1,           // side areas: wrong pixels
  extDrops: 0,              // side areas: going black after showing
  extFlicker: 2000,         // side areas: static pixels flickering
  seam: null,               // average colour step across the console's edge (5-bit levels, r+g+b);
                            // reported only: still maps don't average their texture out (FF3's
                            // world map reads 2-4.5 with and without a real seam, 2026-12-29)
  msPerFrame: 16.7,         // emulation + capture on this machine
  slowerThanBaseline: 1.25, // speed regression against the previous report
};

// ------------------------------------------------------------------ arguments
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const flag = (name) => args.includes(name);
const library = args[0];
if (!library || library.startsWith('--')) {
  console.error('usage: node tools/library-test.mjs <library> [--saves dir] [--out dir] [--baseline report.json] [--only text] [--no-ext]');
  process.exit(1);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = resolve(opt('--out', join(library, '..', 'reports', stamp)));
const savesDir = opt('--saves');
const only = opt('--only');
const startFilter = opt('--start');  // only start points whose name contains this
mkdirSync(outDir, { recursive: true });

// ------------------------------------------------------------------ scripts
// Power-on: wait for the intro, then alternate Start and A to get past title screens and into play
// (with a battery save loaded, A usually lands on Continue), then the walk.
const BOOT = [
  { seg: 'boot', wait: 300 },
  // B backs out of option and name screens that Start and A don't leave
  ...Array.from({ length: 12 }, (_, i) => [{ seg: 'boot', press: 'START', gap: 90 }, { seg: 'boot', press: 'A', gap: 60 },
    ...(i % 3 === 2 ? [{ seg: 'boot', press: 'B', gap: 40 }] : [])]).flat(),
  { shot: 'boot' },
];
// From a state: walk a square, open and close the menu with the usual buttons, walk again.
const WALK = [
  { seg: 'walk', wait: 30 }, { shot: 'start' },
  { seg: 'talk', press: 'A', times: 4, gap: 30 }, { seg: 'talk', press: 'B', times: 4, gap: 30 },
  { seg: 'walk', hold: ['RIGHT'], frames: 90 }, { seg: 'walk', hold: ['DOWN'], frames: 90 },
  { seg: 'walk', hold: ['LEFT'], frames: 90 }, { shot: 'walk' }, { seg: 'walk', hold: ['UP'], frames: 90 },
  { seg: 'menu', press: 'X', gap: 90 }, { shot: 'menu-x' }, { seg: 'menu', press: 'B', gap: 60 }, { seg: 'menu', press: 'B', gap: 60 },
  { seg: 'menu', press: 'START', gap: 90 }, { shot: 'menu-start' }, { seg: 'menu', press: 'START', gap: 60 }, { seg: 'menu', press: 'B', gap: 60 },
  { seg: 'walk', hold: ['LEFT'], frames: 90 }, { seg: 'walk', hold: ['UP'], frames: 90 }, { shot: 'end' },
];
// The side-area check walks without menus (menus aren't map positions).
const EXT_WALK = [{ wait: 30 }, { hold: ['RIGHT'], frames: 120 }, { shot: 'right' }, { hold: ['DOWN'], frames: 90 },
  { hold: ['LEFT'], frames: 120 }, { shot: 'left' }, { hold: ['UP'], frames: 90 }];

// ------------------------------------------------------------------ helpers
const hashRom = (b) => { let h = 0x811c9dc5; for (let i = 0; i < b.length; i += 7) h = Math.imul(h ^ b[i], 16777619); return (h >>> 0).toString(16) + '-' + b.length.toString(16); };
const saveFile = (key) => createHash('sha256').update(key).digest('hex').slice(0, 40) + '.bin';
const slug = (s) => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();

function crcTable() { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; }
const CRC = crcTable();
function png(path, w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const crc = (b) => { let c = ~0; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  writeFileSync(path, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// The header the cartridge declares: title, map mode, chip, sizes, checksum, copier header.
function romInfo(bytes) {
  const skip = bytes.length % 1024 === 512 ? 512 : 0;
  let best = null;
  for (const base of [0x7fc0, 0xffc0, 0x40ffc0]) {
    const o = skip + base;
    if (o + 0x30 > bytes.length) continue;
    const checksum = bytes[o + 0x1e] | (bytes[o + 0x1f] << 8), complement = bytes[o + 0x1c] | (bytes[o + 0x1d] << 8);
    const score = ((checksum ^ complement) === 0xffff ? 4 : 0) + (/^[\x20-\x7e]+$/.test(String.fromCharCode(...bytes.subarray(o, o + 21))) ? 2 : 0);
    if (!best || score > best.score) best = { o, score, checksum, complement };
  }
  const { o, checksum, complement } = best;
  const map = bytes[o + 0x15], chipByte = bytes[o + 0x16];
  const co = chipByte >> 4;
  const chip = (chipByte & 15) < 3 ? 'none'
    : ({ 0: 'DSP', 1: 'SuperFX', 2: 'OBC1', 3: 'SA-1', 4: 'S-DD1', 5: 'S-RTC', 14: 'other', 15: 'custom' })[co] || 'other';
  // the real sum of the image (mirrored up to a power of two, the way the header's checksum is made)
  const data = bytes.subarray(skip);
  let sum = 0;
  let size = 1; while (size < data.length) size <<= 1;
  const mainSize = size === data.length ? size : size >> 1;
  for (let i = 0; i < mainSize; i++) sum += data[i];
  if (mainSize < data.length) { const rest = data.length - mainSize; for (let i = 0; i < mainSize; i++) sum += data[mainSize + (i % rest)]; }
  sum &= 0xffff;
  return {
    title: romTitle(bytes), map: '0x' + map.toString(16), chip, copierHeader: !!skip,
    headerOk: (checksum ^ complement) === 0xffff, checksumOk: sum === checksum,
    romKB: data.length >> 10, sramKB: bytes[o + 0x18] ? 1 << bytes[o + 0x18] : 0,
  };
}

function findGames(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const full = join(d, e.name);
      if (e.isDirectory()) { if (!e.name.endsWith('.states')) walk(full); continue; }
      if (!ROM_EXT.has(extname(e.name).toLowerCase())) continue;
      const top = relative(dir, full).split(/[\\/]/);
      out.push({ file: full, path: top.join('/'), type: top.length > 1 && TYPES.includes(top[0]) ? top[0] : 'unsorted' });
    }
  };
  walk(dir);
  return out.sort((a, b) => TYPES.indexOf(a.type) - TYPES.indexOf(b.type) || a.path.localeCompare(b.path));
}

// ------------------------------------------------------------------ one run
async function newCore(romBytes) {
  const m = await createSnes9x();
  m.FS.mkdirTree('/roms');
  m.FS.writeFile('/roms/game.sfc', romBytes);
  m._hd_init();
  if (!m.ccall('hd_load', 'number', ['string'], ['/roms/game.sfc'])) return null;
  return m;
}

// Runs a script and returns what the renderer would have decided, frame by frame, plus a state saved
// at the end (so a power-on run that reaches play becomes a start point for the side-area check).
async function runScript(romBytes, start, script, dir, gameType) {
  const m = await newCore(romBytes);
  if (!m) return { error: 'the core could not load the ROM' };
  if (start.sram) {
    const ptr = m._hd_sram(), n = m._hd_sram_size();
    if (ptr && n) m.HEAPU8.set(start.sram.subarray(0, n), ptr);
  }
  if (start.state) {
    m.HEAPU8.set(start.state, m._hd_state_buffer(start.state.length));
    if (!m._hd_state_load(start.state.length)) return { error: 'the save state did not load (made by another core version?)' };
  }
  m._hd_capture_enable(1);
  m._hd_capture_extend(32, 0, 0);   // a strip past each edge, for the seam check
  const PL = 256 * 240;
  const setupState = { prev: new Uint32Array(480) };
  const fieldSigs = new Set(), movedFrames = new Map();
  const auto = { score: 0, view: 'side', memo: {}, frame: 0, unlockUntil: 240 };
  const r = {
    frames: 0, ms: [], maxStill: 0, maxBlack: 0, mode7Frames: 0, walk: 0, walkMenu: 0, walkFlips: 0,
    menuFrames: 0, uiLinesAvg: 0, views: {}, fieldLearned: -1, shots: [], segs: {},
    sideVoid: 0, sidePx: 0,
  };
  // per row and side: summed signed colour step across the edge (outside minus inside) and, for
  // comparison, across the first two inside columns; texture noise averages out, a tint doesn't
  const bias = { edge: new Float64Array(240 * 2 * 3), inner: new Float64Array(240 * 2 * 3), n: new Uint32Array(240 * 2) };
  let still = 0, black = 0, lastHash = 0, lastMenu = null, uiSum = 0, frame = 0, pressing = false;
  const capture = () => {
    const lines = m.HEAPU32.subarray(m._hd_capture_lines() >>> 2, (m._hd_capture_lines() >>> 2) + 240 * 16);
    return { lines, visible: m._hd_capture_height() };
  };
  const step = (mask, seg) => {
    m._hd_set_pad(0, mask);
    const t0 = performance.now();
    m._hd_run_frame();
    r.ms.push(performance.now() - t0);
    frame++;
    const { lines, visible } = capture();
    const planes = m.HEAPU32.subarray(m._hd_capture_planes() >>> 2, (m._hd_capture_planes() >>> 2) + 6 * PL);
    // picture change and black, from the final composite
    let h = 0x811c9dc5, lit = 0;
    for (let i = 5 * PL; i < 6 * PL; i += 3) { const c = planes[i] & 0x7fff; h = Math.imul(h ^ c, 16777619); if (c) lit++; }
    if (h === lastHash) still++; else still = 0;
    lastHash = h;
    // frozen: no change while walking and pressing menu buttons (a title or option screen that the
    // boot presses don't leave is "never reached play", not frozen)
    if (pressing && seg !== 'boot') r.maxStill = Math.max(r.maxStill, still);
    if (lit < 64) black++; else black = 0;
    if (frame > 300) r.maxBlack = Math.max(r.maxBlack, black);
    // mode 7 lines
    let m7 = 0;
    for (let y = 1; y <= visible; y += 8) if (((lines[y * 16] >>> 24) & 7) === 7) m7++;
    if (m7 * 8 > visible / 2) r.mode7Frames++;
    // full-screen menu decision (renderer/diorama.js isMenuScreen)
    const ui = detectUiLines(lines, visible);
    let uiN = 0; for (let y = 1; y <= visible; y++) uiN += (ui[y >> 5] >>> (y & 31)) & 1;
    uiSum += uiN;
    const { sig, moved, blank } = screenSetup(lines, visible, ui, setupState);
    let menu = lastMenu ?? false;
    if (!blank && sig >= 0) {
      if (moved && !fieldSigs.has(sig)) {
        const n = (movedFrames.get(sig) || 0) + 1;
        movedFrames.set(sig, n);
        if (n >= 30) { fieldSigs.add(sig); if (r.fieldLearned < 0) r.fieldLearned = frame; }
      }
      menu = fieldSigs.size > 0 && !fieldSigs.has(sig);
    }
    if (menu) r.menuFrames++;
    if (seg === 'walk' && !blank) {
      r.walk++;
      if (moved && menu) r.walkMenu++;
      if (lastMenu !== null && menu !== lastMenu) r.walkFlips++;
    }
    lastMenu = menu;
    // seam: where the sides are drawn, the average colour step across the console's edge (column -1
    // to 0, 255 to 256) on each row, against the same between the first inside columns. Sides that
    // don't continue the picture (a missing haze or tint, another part of the map) keep a step there.
    if (frame % 10 === 0 && !blank && !menu) {
      const lay = m._hd_capture_ext_layout(), EX = lay & 1023, ET = (lay >> 10) & 1023, EB = (lay >> 20) & 1023;
      const EW = 256 + 2 * EX, EPL = EW * (ET + 240 + EB);
      const E = m.HEAPU32.subarray(m._hd_capture_ext_planes() >>> 2, (m._hd_capture_ext_planes() >>> 2) + 6 * EPL);
      const at = (x, y) => E[5 * EPL + (y + ET) * EW + x + EX];
      const isVoid = (c) => ((c >>> 24) & 4) !== 0;
      for (let y = 1; y <= visible; y++) {
        if ((ui[y >> 5] >>> (y & 31)) & 1) continue;
        [[-1, 0, 1], [256, 255, 254]].forEach(([o, i0, i1], side) => {
          const out = at(o, y), a = at(i0, y), b = at(i1, y);
          r.sidePx++;
          if (isVoid(out)) { r.sideVoid++; return; }
          const k = (y * 2 + side) * 3;
          for (let ch = 0; ch < 3; ch++) {
            const sh = ch * 5;
            bias.edge[k + ch] += ((out >> sh) & 31) - ((a >> sh) & 31);
            bias.inner[k + ch] += ((a >> sh) & 31) - ((b >> sh) & 31);
          }
          bias.n[y * 2 + side]++;
        });
      }
    }
    // auto view for General games (main.js sceneTarget)
    if (gameType !== 'rpg') {
      auto.frame++;
      let isBlank = true;
      for (let y = 8; y <= visible; y += 16) { const l0 = lines[y * 16], l2 = lines[y * 16 + 2]; if (!((l2 >>> 16) & 1) && ((l0 >>> 16) & 15) > 2) { isBlank = false; break; } }
      if (isBlank) { auto.unlockUntil = auto.frame + 240; auto.score = 0; auto.memo = {}; }
      else if (auto.frame < auto.unlockUntil) {
        auto.score = auto.score * 0.94 + viewEvidence(lines, visible, ui, auto.memo) * 0.06;
        if (auto.score > 0.4) auto.view = 'side'; else if (auto.score < -0.4) auto.view = 'topdown';
      }
    }
    const view = m7 * 8 > visible / 2 ? 'flat' : gameType === 'rpg' ? 'topdown' : auto.view;
    r.views[view] = (r.views[view] || 0) + 1;
    if (seg) r.segs[seg] = (r.segs[seg] || 0) + 1;
  };
  const shot = (name) => {
    const planes = m.HEAPU32.subarray(m._hd_capture_planes() >>> 2, (m._hd_capture_planes() >>> 2) + 6 * PL);
    const rgb = Buffer.alloc(PL * 3);
    for (let i = 0; i < PL; i++) { const c = planes[5 * PL + i] & 0x7fff; rgb[i * 3] = (c & 31) << 3; rgb[i * 3 + 1] = ((c >> 5) & 31) << 3; rgb[i * 3 + 2] = ((c >> 10) & 31) << 3; }
    const file = `${dir}/${name}.png`;
    png(file, 256, 240, rgb);
    r.shots.push(relative(outDir, file));
  };
  for (const st of script) {
    if (st.shot) { shot(st.shot); continue; }
    if (st.wait) { pressing = false; for (let i = 0; i < st.wait; i++) step(0, st.seg); }
    else if (st.hold) { pressing = true; const mask = st.hold.reduce((a, b) => a | (1 << BIT[b]), 0); for (let i = 0; i < (st.frames || 60); i++) step(mask, st.seg); }
    else if (st.press) {
      for (let k = 0; k < (st.times || 1); k++) {
        pressing = true; for (let i = 0; i < 4; i++) step(1 << BIT[st.press], st.seg);
        pressing = false; for (let i = 0; i < (st.gap || 20); i++) step(0, st.seg);
      }
    }
  }
  r.frames = frame;
  r.uiLinesAvg = Math.round(uiSum / Math.max(1, frame));
  const sorted = [...r.ms].sort((a, b) => a - b);
  r.msAvg = +(r.ms.reduce((a, b) => a + b, 0) / Math.max(1, r.ms.length)).toFixed(2);
  r.msP95 = +(sorted[Math.floor(sorted.length * 0.95)] || 0).toFixed(2);
  delete r.ms;
  r.fieldSetups = fieldSigs.size;
  // average over rows seen at least 10 times of the mean step's size (in 5-bit colour levels, summed
  // over red, green and blue), across the edge and just inside
  let eSum = 0, iSum = 0, rows = 0;
  for (let j = 0; j < 480; j++) {
    const n = bias.n[j];
    if (n < 10) continue;
    rows++;
    for (let ch = 0; ch < 3; ch++) { eSum += Math.abs(bias.edge[j * 3 + ch] / n); iSum += Math.abs(bias.inner[j * 3 + ch] / n); }
  }
  r.seam = rows ? +(eSum / rows).toFixed(2) : null;
  r.seamInside = rows ? +(iSum / rows).toFixed(2) : null;
  r.sideVoidPct = r.sidePx ? Math.round(r.sideVoid * 100 / r.sidePx) : null;
  delete r.sideVoid; delete r.sidePx;
  m._hd_state_save();
  const n = m._hd_state_length();
  r.endState = n ? m.HEAPU8.slice(m._hd_state_buffer(n), m._hd_state_buffer(n) + n) : null;
  return r;
}

function extCheck(romFile, stateFile, dir) {
  const res = spawnSync(process.execPath, [join(HERE, 'ext-check.mjs'), romFile, stateFile, JSON.stringify(EXT_WALK), dir],
    { encoding: 'utf8', env: process.env, maxBuffer: 64 << 20 });
  const line = (res.stdout || '').split('\n').find((l) => l.startsWith('SUMMARY '));
  return line ? JSON.parse(line.slice(8)) : { error: (res.stderr || 'no summary').trim().split('\n').slice(-1)[0] };
}

function judge(run) {
  const fails = [];
  if (run.error) return [run.error];
  // only runs from a state are judged (from power-on a still screen is one the generic presses don't
  // get past, such as a name entry: shown as "field learned never")
  if (run.fromState && run.maxStill >= run.frames * RULES.frozenShare) fails.push(`picture frozen for ${run.maxStill} frames while pressing buttons`);
  if (run.maxBlack >= RULES.blackFrames) fails.push(`black for ${run.maxBlack} frames`);
  if (run.walk > 60 && run.walkMenu / run.walk > RULES.menuWhileWalking) fails.push(`field drawn as a menu in ${Math.round(run.walkMenu * 100 / run.walk)}% of walking`);
  const perMin = run.walk ? run.walkFlips * 3600 / run.walk : 0;
  if (perMin > RULES.flipsPerMinute) fails.push(`field/menu decision flips ${Math.round(perMin)} times a minute while walking`);
  if (RULES.seam && run.seam !== null && run.seam > RULES.seam) fails.push(`sides don't continue the picture (seam ${run.seam}, inside ${run.seamInside})`);
  if (run.msAvg > RULES.msPerFrame) fails.push(`slow: ${run.msAvg} ms a frame`);
  const e = run.ext;
  if (e && !e.error && e.checked > 0) {
    if (e.wrongPct > RULES.extWrongPct) fails.push(`side areas: ${e.wrongPct}% wrong pixels`);
    if (e.drops > RULES.extDrops) fails.push(`side areas go black ${e.drops} times`);
    if (e.staticFlicker > RULES.extFlicker) fails.push(`side areas flicker (${e.staticFlicker})`);
  }
  return fails;
}

// ------------------------------------------------------------------ main
const games = findGames(library).filter((g) => !only || g.path.toLowerCase().includes(only.toLowerCase()));
const saveFiles = savesDir && existsSync(savesDir) ? new Set(readdirSync(savesDir)) : new Set();
const baseline = (() => {
  const p = opt('--baseline');
  if (p) return JSON.parse(readFileSync(p, 'utf8'));
  // newest earlier report next to this one
  const root = dirname(outDir);
  const prev = existsSync(root) ? readdirSync(root).filter((d) => d < basename(outDir) && existsSync(join(root, d, 'report.json'))).sort().pop() : null;
  return prev ? JSON.parse(readFileSync(join(root, prev, 'report.json'), 'utf8')) : null;
})();
const tmp = join(outDir, '.tmp');
mkdirSync(tmp, { recursive: true });

const report = { started: new Date().toISOString(), library: resolve(library), rules: RULES, games: [] };
for (const g of games) {
  let bytes = new Uint8Array(readFileSync(g.file));
  if (/\.zip$/i.test(g.file)) bytes = (await extractRom(bytes)).bytes;
  const info = romInfo(bytes);
  const romKey = `${info.title}:${hashRom(bytes)}`;
  const gameDir = join(outDir, g.type, slug(basename(g.file, extname(g.file))));
  mkdirSync(gameDir, { recursive: true });
  const romFile = join(tmp, 'game.sfc');
  writeFileSync(romFile, bytes);

  // start points
  const base = g.file.slice(0, -extname(g.file).length);
  const starts = [];
  let sram = existsSync(base + '.srm') ? new Uint8Array(readFileSync(base + '.srm')) : null;
  if (!sram && saveFiles.has(saveFile(`sram:${romKey}`))) sram = new Uint8Array(readFileSync(join(savesDir, saveFile(`sram:${romKey}`))));
  starts.push({ name: 'power-on', sram: null });
  if (sram) starts.push({ name: 'power-on-with-save', sram });
  for (let slot = 0; slot < 10; slot++) {
    const f = saveFile(`state:${romKey}:snes9x:${slot}`);
    if (saveFiles.has(f)) starts.push({ name: `app-slot-${slot}`, state: new Uint8Array(readFileSync(join(savesDir, f))) });
  }
  if (existsSync(base + '.states')) for (const f of readdirSync(base + '.states').filter((f) => f.endsWith('.state')).sort()) {
    starts.push({ name: basename(f, '.state'), state: new Uint8Array(readFileSync(join(base + '.states', f))) });
  }

  // what the app would pick as the game type (profiles.js), unless the folder says otherwise
  const gameType = g.type === 'rpg' ? 'rpg' : 'general';
  const entry = { path: g.path, type: g.type, gameType, romKey, info, runs: [] };
  console.log(`\n${g.type} / ${g.path}  (${info.title}, chip ${info.chip}, ${starts.length} start points)`);
  for (const s of starts.filter((x) => !startFilter || x.name.includes(startFilter))) {
    const dir = join(gameDir, slug(s.name));
    mkdirSync(dir, { recursive: true });
    const script = s.state ? WALK : [...BOOT, ...WALK];
    const t0 = Date.now();
    const run = await runScript(bytes, s, script, dir, gameType);
    run.start = s.name;
    run.fromState = !!s.state;
    // side areas, from the start state (or where a power-on run ended up in play)
    const extState = s.state || (run.fieldLearned >= 0 ? run.endState : null);
    if (!flag('--no-ext') && extState && !run.error) {
      const sf = join(tmp, 'start.state');
      writeFileSync(sf, extState);
      run.ext = extCheck(romFile, sf, join(dir, 'sides'));
    }
    // states for the 3D tier (tools/library-test-3d.mjs)
    if (s.state) { writeFileSync(join(dir, 'start.state'), s.state); run.stateFile = relative(outDir, join(dir, 'start.state')); }
    else if (run.endState && run.fieldLearned >= 0) { writeFileSync(join(dir, 'reached.state'), run.endState); run.stateFile = relative(outDir, join(dir, 'reached.state')); }
    delete run.endState;
    run.fails = judge(run);
    run.seconds = Math.round((Date.now() - t0) / 1000);
    entry.runs.push(run);
    console.log(`  ${run.fails.length ? 'RED  ' : 'green'} ${s.name}: ${run.error || `${run.frames} frames, ${run.msAvg} ms/frame, field ${run.fieldLearned >= 0 ? 'at ' + run.fieldLearned : 'never'}, seam ${run.seam ?? '-'}/${run.seamInside ?? '-'}, empty ${run.sideVoidPct ?? '-'}%, sides ${run.ext ? (run.ext.error || run.ext.wrongPct + '% wrong') : '-'}`}${run.fails.length ? ' | ' + run.fails.join('; ') : ''}`);
  }
  // speed regression against the previous report
  const old = baseline?.games.find((o) => o.romKey === romKey);
  if (old) for (const run of entry.runs) {
    const o = old.runs.find((x) => x.start === run.start);
    if (o && run.msAvg > o.msAvg * RULES.slowerThanBaseline && run.msAvg > 2) run.fails.push(`slower than last run (${o.msAvg} → ${run.msAvg} ms a frame)`);
    if (o) run.wasRed = o.fails.length > 0;
  }
  report.games.push(entry);
}
rmSync(tmp, { recursive: true, force: true });
report.finished = new Date().toISOString();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 1));

// ------------------------------------------------------------------ markdown
const md = [`# Library test, fast tier (${report.started.slice(0, 16).replace('T', ' ')})`, '',
  `Library: \`${report.library}\`. ${games.length} games. Baseline: ${baseline ? baseline.started.slice(0, 16).replace('T', ' ') : 'none'}.`, ''];
let red = 0, newRed = 0, total = 0;
for (const t of TYPES) {
  const list = report.games.filter((g) => g.type === t);
  if (!list.length) continue;
  md.push(`## ${t}`, '');
  for (const g of list) {
    md.push(`### ${g.path}`, '', `${g.info.title}, ${g.info.romKB} KB, chip ${g.info.chip}${g.info.copierHeader ? ', copier header' : ''}${g.info.checksumOk ? '' : ', **checksum does not match (bad dump or hack)**'}`, '');
    for (const r of g.runs) {
      total++;
      const isRed = r.fails.length > 0;
      if (isRed) { red++; if (r.wasRed === false) newRed++; }
      const sides = r.ext ? (r.ext.error ? `error: ${r.ext.error}` : `${r.ext.wrongPct}% wrong, ${r.ext.missingPct}% missing, ${r.ext.drops} drops, flicker ${r.ext.staticFlicker}`) : 'not checked';
      md.push(`- **${isRed ? 'RED' : 'green'}${isRed && r.wasRed === false ? ' (new)' : ''}** ${r.start}: ${r.error || `${r.msAvg} ms/frame (p95 ${r.msP95}), field learned ${r.fieldLearned >= 0 ? `at frame ${r.fieldLearned}` : 'never'}, menu frames ${r.menuFrames}, mode 7 frames ${r.mode7Frames}, seam ${r.seam ?? '-'}, sides empty ${r.sideVoidPct ?? '-'}%, views ${JSON.stringify(r.views)}, sides: ${sides}`}`);
      for (const f of r.fails) md.push(`  - ${f}`);
    }
    md.push('');
  }
}
md.splice(3, 0, `**${red} red of ${total} runs${baseline ? `, ${newRed} new since the baseline` : ''}.**`, '');
writeFileSync(join(outDir, 'report.md'), md.join('\n'));
console.log(`\n${red} red of ${total} runs${baseline ? `, ${newRed} new` : ''}. Report: ${join(outDir, 'report.md')}`);
process.exitCode = newRed ? 2 : 0;
