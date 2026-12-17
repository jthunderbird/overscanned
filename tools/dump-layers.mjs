// node tools/dump-layers.mjs <rom> <frames> <outdir> [pad-script]
// Runs a ROM headless, then writes each captured layer (BG1-4, OBJ, composite) as a PPM image,
// plus a JSON summary of line info and on-screen sprites.
// pad-script: comma list of frame:mask pairs, e.g. "120:4096,130:0" (mask = libretro joypad bits).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import createSnes9x from '../web/public/core/snes9x.js';

const [romPath, framesArg = '120', outDir = 'layers', padScript = ''] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });

const m = await createSnes9x();
m.FS.mkdirTree('/system');
m.FS.mkdirTree('/roms');
const romFile = '/roms/' + basename(romPath);
m.FS.writeFile(romFile, readFileSync(romPath));
m._hd_init();
if (!m.ccall('hd_load', 'number', ['string'], [romFile])) throw new Error('load failed');

const pads = new Map(padScript ? padScript.split(',').map((p) => p.split(':').map(Number)) : []);
const frames = Number(framesArg);
for (let i = 0; i < frames; i++) {
  if (pads.has(i)) m._hd_set_pad(0, pads.get(i));
  m._hd_run_frame();
  m._hd_audio_clear();
}

const W = 256, H = 240;
const planes = m.HEAPU32.subarray(m._hd_capture_planes() >>> 2, (m._hd_capture_planes() >>> 2) + 6 * W * H);
const lines = m.HEAPU32.subarray(m._hd_capture_lines() >>> 2, (m._hd_capture_lines() >>> 2) + H * 16);
const visible = m._hd_capture_height();

const c555 = (c) => [((c & 31) * 255) / 31, (((c >> 5) & 31) * 255) / 31, (((c >> 10) & 31) * 255) / 31];
const names = ['bg1', 'bg2', 'bg3', 'bg4', 'obj', 'composite'];
const summary = { frame: m._hd_capture_frame(), visible, planes: {}, lines: [], sprites: [] };
for (let p = 0; p < 6; p++) {
  const rgb = Buffer.alloc(W * visible * 3);
  let count = 0;
  const prios = {};
  const flagCounts = {};
  for (let y = 1; y <= visible; y++) {
    for (let x = 0; x < W; x++) {
      const v = planes[p * W * H + y * W + x];
      const i = ((y - 1) * W + x) * 3;
      const pr = (v >> 16) & 255;
      if (p === 5 || pr) {
        const [r, g, b] = c555(v & 0x7fff);
        rgb[i] = r; rgb[i + 1] = g; rgb[i + 2] = b;
        if (p < 5) {
          count++;
          prios[pr] = (prios[pr] || 0) + 1;
          const f = v >>> 24;
          flagCounts[f] = (flagCounts[f] || 0) + 1;
        }
      } else {
        // checkerboard marks empty pixels
        const c = ((x >> 3) + (y >> 3)) & 1 ? 40 : 60;
        rgb[i] = c; rgb[i + 1] = c; rgb[i + 2] = c + 20;
      }
    }
  }
  writeFileSync(join(outDir, `${names[p]}.ppm`), Buffer.concat([Buffer.from(`P6\n${W} ${visible}\n255\n`), rgb]));
  if (p < 5) summary.planes[names[p]] = { pixels: count, priorities: prios, flags: flagCounts };
}
for (const y of [1, 64, 112, 200]) {
  const l = lines.subarray(y * 16, y * 16 + 16);
  summary.lines.push({
    y,
    backdrop: l[0] & 0x7fff, brightness: (l[0] >> 16) & 15, bgMode: (l[0] >> 24) & 7,
    fixed: l[1] & 0x7fff, colorFlags: (l[1] >> 16) & 255, mathMask: l[1] >>> 24,
    main: l[2] & 31, sub: (l[2] >> 8) & 31, disabled: (l[2] >> 16) & 1,
    scroll: [3, 4, 5, 6].map((i) => [l[i] & 0xffff, l[i] >>> 16]),
  });
}
const sp = m._hd_capture_sprites();
const size = m._hd_capture_sprite_size();
const dv = new DataView(m.HEAPU8.buffer, sp, 128 * size);
for (let n = 0; n < 128; n++) {
  const o = n * size;
  const flags = dv.getUint8(o + 8);
  if (!(flags & 1)) continue;
  summary.sprites.push({ n, x: dv.getInt16(o, true), y: dv.getInt16(o + 2, true), w: dv.getUint8(o + 4), h: dv.getUint8(o + 5), pr: dv.getUint8(o + 6) });
}
writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
console.log(JSON.stringify({ ...summary, sprites: summary.sprites.length + ' on screen', lines: summary.lines.slice(0, 2) }, null, 1));
