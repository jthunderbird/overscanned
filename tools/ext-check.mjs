// Map extension check: loads a ROM and a save state, plays a scripted walk, and checks every frame's
// extended margins against the truth: what the console itself draws at the same map position when it
// is on screen (earlier or later in the walk). Reports wrong, missing and extra pixels per layer,
// flicker (a margin pixel changing colour between frames where the game's own picture doesn't), the
// frame the margins first show and dropouts (margins going black after showing). Writes images of
// the margins at "shot" steps (purple: void) and per-layer check images (red wrong, blue missing,
// yellow extra, grey never on screen).
//   node tools/ext-check.mjs <rom> <state> <script.json | inline json> <outDir> [extX extTop extBottom]
//   script steps: {"wait":N} {"hold":["RIGHT"],"frames":N} {"press":"A","times":1,"gap":20} {"shot":"name"}
//   CORE=path/to/snes9x.js picks another core build (default: web/public/core).
// Games that re-centre their scroll (Secret of Mana) mix up map positions after a jump: keep such
// walks short. The last line (SUMMARY) is JSON for comparing builds.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { resolve } from 'node:path';
const createSnes9x = (await import(process.env.CORE ? resolve(process.env.CORE) : '../web/public/core/snes9x.js')).default;

const [romPath, statePath, scriptArg, outDir, ex = '256', et = '176', eb = '128'] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const script = JSON.parse(existsSync(scriptArg) ? readFileSync(scriptArg, 'utf8') : scriptArg);
const BIT = { B: 0, Y: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7, A: 8, X: 9, L: 10, R: 11 };
const m = await createSnes9x();
m.FS.mkdirTree('/roms');
m.FS.writeFile('/roms/game.sfc', readFileSync(romPath));
m._hd_init();
if (!m.ccall('hd_load', 'number', ['string'], ['/roms/game.sfc'])) throw new Error('load');
const s = readFileSync(statePath);
m.HEAPU8.set(s, m._hd_state_buffer(s.length));
if (!m._hd_state_load(s.length)) throw new Error('state');
m._hd_capture_enable(1);
m._hd_capture_extend(+ex, +et, +eb);

const lay = m._hd_capture_ext_layout();
const EXT_X = lay & 1023, EXT_T = (lay >> 10) & 1023, EXT_B = (lay >> 20) & 1023;
const EW = 256 + 2 * EXT_X, EH = EXT_T + 240 + EXT_B;
const PL = EW * EH;

// per BG: world key -> truth color (console), and flags of animated keys
const truth = [new Map(), new Map(), new Map(), new Map()];
const anim = [new Set(), new Set(), new Set(), new Set()];
const key = (x, y) => (x + 20000) * 40000 + (y + 20000);
const preds = [new Map(), new Map(), new Map(), new Map()]; // k*65536+c -> [firstFrame, count, k, c]
let prevExt = null;
const flickKeys = [new Map(), new Map(), new Map(), new Map()]; // per BG: Map key->color from previous frame's extension
const log = [];
let frame = 0;

function png(path, w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3); }
  const crcT = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = (b) => { let c = ~0; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  writeFileSync(path, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}
const snaps = [];
function shot(name) {
  snaps.push({ name, frame, pred: prevExt ? prevExt.map((mp) => new Map(mp)) : null, pos: [0, 1, 2].map((n) => [m._hd_dbg_mapinfo(n, 7), m._hd_dbg_mapinfo(n, 8)]) });
  const P = m.HEAPU32.subarray(m._hd_capture_ext_planes() >>> 2, (m._hd_capture_ext_planes() >>> 2) + 6 * PL);
  const rgb = Buffer.alloc(EW * EH * 3);
  for (let i = 0; i < PL; i++) {
    const p = P[5 * PL + i];
    const voidf = (p >>> 24) & 4;
    const c = p & 0x7fff;
    const y = (i / EW) | 0, x = i % EW;
    const inScreen = x >= EXT_X && x < EXT_X + 256 && y >= EXT_T && y < EXT_T + 240;
    if (voidf) { rgb[i * 3] = 80; rgb[i * 3 + 1] = 0; rgb[i * 3 + 2] = 80; continue; }
    rgb[i * 3] = (c & 31) << 3; rgb[i * 3 + 1] = ((c >> 5) & 31) << 3; rgb[i * 3 + 2] = ((c >> 10) & 31) << 3;
    if (!inScreen && (x === EXT_X - 1 || x === EXT_X + 256)) { rgb[i * 3] = 255; rgb[i * 3 + 1] = 255; rgb[i * 3 + 2] = 0; }
  }
  png(`${outDir}/${name}.png`, EW, EH, rgb);
}

function analyse() {
  const P = m.HEAPU32.subarray(m._hd_capture_ext_planes() >>> 2, (m._hd_capture_ext_planes() >>> 2) + 6 * PL);
  const r = m._hd_capture_ext_rect(), rx = r & 1023, rt = (r >> 10) & 1023, rb = (r >> 20) & 1023;
  const ln = m._hd_capture_ext_lines(), first = ln & 255, last = (ln >> 8) & 255;
  const vis = m._hd_capture_height();
  const status = m._hd_capture_map_status();
  const x0 = -rx, x1 = 256 + rx, r0 = 1 - rt, r1 = Math.min(240 + EXT_B, vis + 1 + rb);
  // void share in extension region
  let extPix = 0, voidPix = 0;
  for (let row = r0; row < r1; row += 2) for (let x = x0; x < x1; x += 2) {
    const onScreen = x >= 0 && x < 256 && row >= first && row <= last;
    if (onScreen) continue;
    extPix++;
    if ((P[5 * PL + (row + EXT_T) * EW + x + EXT_X] >>> 24) & 4) voidPix++;
  }
  const cur = [new Map(), new Map(), new Map(), new Map()];
  let flick = [0, 0, 0, 0], wrong = [0, 0, 0, 0], checked = [0, 0, 0, 0], extCount = [0, 0, 0, 0];
  for (let n = 0; n < 3; n++) {
    const mx = m._hd_dbg_mapinfo(n, 7), my = m._hd_dbg_mapinfo(n, 8);
    const base = n * PL;
    const srcCache = new Map();
    for (let row = r0; row < r1; row += 2) {
      // field line? (for console truth)
      const lineInfo = row >= 1 && row < 240 ? m._hd_dbg_line(row, n) : 0;
      const field = ((lineInfo & 1023) === (mx & 1023)) && (((lineInfo >> 10) & 1023) === (my & 1023)) && !((lineInfo >> 21) & 1);
      for (let x = x0; x < x1; x += 2) {
        const p = P[base + (row + EXT_T) * EW + x + EXT_X];
        const onScreen = x >= 0 && x < 256 && row >= first && row <= last;
        const k = key(mx + x, my + row);
        const c = p & 0xffff;   // color; 0 entry = transparent
        if (onScreen) {
          if (!field) continue;
          const t = truth[n].get(k);
          if (t === undefined) truth[n].set(k, c);
          else if (t !== c) anim[n].add(k);
        } else {
          if (!(status >> (n * 4) & 1)) continue;
          extCount[n]++;
          cur[n].set(k, c);
          { const pk = k * 65536 + c; const e = preds[n].get(pk); if (e) e[1]++; else { const tk = Math.floor((mx + x) / 8) * 100000 + Math.floor((my + row) / 8); let sc = srcCache.get(tk); if (sc === undefined) { sc = m._hd_dbg_tilesrc ? m._hd_dbg_tilesrc(n, Math.floor((mx + x) / 8), Math.floor((my + row) / 8)) : -1; srcCache.set(tk, sc); } preds[n].set(pk, [frame, 1, k, c, sc]); } }
          const pv = prevExt?.[n].get(k);
          if (pv !== undefined && pv !== c) { flick[n]++; flickKeys[n].set(k, (flickKeys[n].get(k) || 0) + 1); }
        }
      }
    }
  }
  prevExt = cur;
  const st = [0, 1, 2, 3].map((n) => ((status >> (n * 4)) & 15).toString(2).padStart(4, '0')).join(' ');
  log.push({ frame, st, ext: [rx, rt, rb], voidPct: extPix ? Math.round(voidPix * 1000 / extPix) / 10 : 0, flick, extCount, x: [0, 1, 2].map((n) => [m._hd_dbg_mapinfo(n, 7), m._hd_dbg_mapinfo(n, 8)]), bounds: [0, 1, 2].map((n) => [12, 13, 14, 15].map((k) => m._hd_dbg_mapinfo(n, k))) });
}

const run = (frames, mask = 0) => {
  m._hd_set_pad(0, mask);
  for (let i = 0; i < frames; i++) { m._hd_run_frame(); m._hd_audio_clear(); frame++; analyse(); }
  m._hd_set_pad(0, 0);
};
for (const st of script) {
  if (st.wait) run(st.wait);
  else if (st.hold) run(st.frames || 60, st.hold.reduce((a, b) => a | (1 << BIT[b]), 0));
  else if (st.press) for (let i = 0; i < (st.times || 1); i++) { run(4, 1 << BIT[st.press]); run(st.gap || 20); }
  else if (st.shot) shot(st.shot);
}
// correctness: predictions vs truth (known, not animated)
const cat = [0,1,2,3].map(() => ({ missing: 0, extra: 0, wrongColor: 0 }));
const wrongBy = [0, 0, 0, 0], checkBy = [0, 0, 0, 0], wrongFrames = new Map();
const bySrc = [{}, {}, {}, {}];
for (let n = 0; n < 4; n++) for (const [f, cnt, k, c, sc] of preds[n].values()) {
  const t0 = truth[n].get(k); if (t0 !== undefined && !anim[n].has(k)) { const b = bySrc[n][sc] ||= { ok: 0, bad: 0 }; if (t0 === c) b.ok++; else b.bad++; }
  const t = truth[n].get(k);
  if (t === undefined || anim[n].has(k)) continue;
  checkBy[n] += cnt;
  if (t !== c) { wrongBy[n] += cnt; wrongFrames.set(f, (wrongFrames.get(f) || 0) + 1); cat[n][c === 0 ? 'missing' : t === 0 ? 'extra' : 'wrongColor'] += cnt; }
}
for (let n = 0; n < 2; n++) { let a = 0, st = 0, unk = 0, ev = [0,0,0]; for (const [k, cnt] of flickKeys[n]) { if (anim[n].has(k)) { a++; ev[0] += cnt; } else if (truth[n].has(k)) { st++; ev[1] += cnt; } else { unk++; ev[2] += cnt; } } console.log('flicker keys bg' + (n + 1), 'animatedTruth', a, 'staticTruth', st, 'neverOnScreen', unk, 'events', ev); }
console.log('by source (distinct pixel predictions)', JSON.stringify(bySrc));
console.log('categories', JSON.stringify(cat));
for (const sn of snaps) {
  if (!sn.pred) continue;
  for (let n = 0; n < 2; n++) {
    const [mx, my] = sn.pos[n];
    const rgb = Buffer.alloc(EW * EH * 3);
    const tally = { ok: 0, missing: 0, extra: 0, wrong: 0, unknown: 0 };
    for (let y = 0; y < EH; y++) for (let x = 0; x < EW; x++) {
      const cx = x - EXT_X, cy = y - EXT_T;
      const i = (y * EW + x) * 3;
      const k = key(mx + cx, my + cy);
      const inScreen = cx >= 0 && cx < 256 && cy >= 1 && cy < 240;
      const t = truth[n].get(k);
      if (inScreen) { if (t !== undefined) { rgb[i] = (t & 31) << 2; rgb[i + 1] = ((t >> 5) & 31) << 2; rgb[i + 2] = ((t >> 10) & 31) << 2; } continue; }
      const c = sn.pred[n].get(k);
      if (c === undefined) continue;
      let col;
      if (t === undefined || anim[n].has(k)) { col = [60, 60, 60]; tally.unknown++; }
      else if (t === c) { col = [(c & 31) << 3, ((c >> 5) & 31) << 3, ((c >> 10) & 31) << 3]; tally.ok++; }
      else if (c === 0) { col = [0, 80, 255]; tally.missing++; }
      else if (t === 0) { col = [255, 220, 0]; tally.extra++; }
      else { col = [255, 0, 0]; tally.wrong++; }
      rgb[i] = col[0]; rgb[i + 1] = col[1]; rgb[i + 2] = col[2];
    }
    png(`${outDir}/${sn.name}-bg${n + 1}-check.png`, EW, EH, rgb);
    console.log(sn.name, 'f' + sn.frame, 'bg' + (n + 1), JSON.stringify(tally));
  }
}
writeFileSync(`${outDir}/log.json`, JSON.stringify(log));
console.log('ext layout', EXT_X, EXT_T, EXT_B, 'frames', frame);
console.log('checked', checkBy, 'wrong', wrongBy, 'pct', checkBy.map((c, i) => c ? (wrongBy[i] * 100 / c).toFixed(2) : '-'));
// status transitions
let prev = null;
for (const l of log) {
  const sig = `${l.st} ext=${l.ext} bounds=${JSON.stringify(l.bounds)}`;
  if (sig !== prev) console.log(`f${l.frame} st=${l.st} void=${l.voidPct}% flick=${l.flick} ext=${l.ext} b=${JSON.stringify(l.bounds)} pos=${JSON.stringify(l.x)} wrongHere=${wrongFrames.get(l.frame) || 0}`);
  prev = sig;
}
const fl = log.filter((l) => l.flick.some((v) => v > 0));
console.log('frames with flicker', fl.length, 'of', log.length);
const wf = [...wrongFrames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
console.log('worst wrong frames', JSON.stringify(wf));
{
  const on = log.filter((l) => l.extCount[0] + l.extCount[1] + l.extCount[2] > 0);
  const firstOn = on.length ? on[0].frame : -1;
  const drops = firstOn < 0 ? 0 : log.filter((l, i) => l.frame > firstOn && l.voidPct > 50 && log[i - 1] && log[i - 1].voidPct <= 50).length;
  const avgVoid = log.reduce((a, l) => a + l.voidPct, 0) / log.length;
  let staticFl = 0; for (let n = 0; n < 3; n++) for (const [k, cnt] of flickKeys[n]) if (truth[n].has(k) && !anim[n].has(k)) staticFl += cnt;
  const tot = checkBy.reduce((a, b) => a + b, 0), wr = cat.reduce((a, c) => a + c.wrongColor, 0), mi = cat.reduce((a, c) => a + c.missing, 0), ex = cat.reduce((a, c) => a + c.extra, 0);
  console.log('SUMMARY ' + JSON.stringify({ firstOn, drops, avgVoid: +avgVoid.toFixed(1), checked: tot, wrongPct: +(wr * 100 / Math.max(1, tot)).toFixed(3), missingPct: +(mi * 100 / Math.max(1, tot)).toFixed(3), extraPct: +(ex * 100 / Math.max(1, tot)).toFixed(3), staticFlicker: staticFl }));
}
