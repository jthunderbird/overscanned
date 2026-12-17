// Headless runner: node tools/headless.mjs <rom> [frames] [out.ppm]
// Runs the wasm core in Node, reports speed, and dumps the last frame as a PPM image.
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import createSnes9x from '../web/public/core/snes9x.js';

const [romPath, framesArg = '300', outPath] = process.argv.slice(2);
if (!romPath) {
  console.error('usage: node tools/headless.mjs <rom> [frames] [out.ppm]');
  process.exit(1);
}

const m = await createSnes9x();
m.FS.mkdirTree('/system');
m.FS.mkdirTree('/roms');
const romFile = '/roms/' + basename(romPath);
m.FS.writeFile(romFile, readFileSync(romPath));

m._hd_init();
const pathPtr = m.stringToNewUTF8 ? m.stringToNewUTF8(romFile) : null;
const ok = pathPtr ? m._hd_load(pathPtr) : m.ccall('hd_load', 'number', ['string'], [romFile]);
if (!ok) {
  console.error('load failed');
  process.exit(2);
}
console.log('loaded', romFile, 'fps', m._hd_fps().toFixed(3));

const frames = Number(framesArg);
let audio = 0;
const t0 = performance.now();
for (let i = 0; i < frames; i++) {
  m._hd_run_frame();
  audio += m._hd_audio_frames();
  m._hd_audio_clear();
}
const ms = performance.now() - t0;
console.log(`${frames} frames in ${ms.toFixed(0)} ms = ${(frames / (ms / 1000)).toFixed(1)} fps; audio frames ${audio} (${(audio / frames).toFixed(0)}/frame)`);

const w = m._hd_frame_width(), h = m._hd_frame_height();
const ptr = m._hd_frame() >>> 2;
const px = m.HEAPU32.subarray(ptr, ptr + w * h);
let nonBlack = 0;
const rgb = Buffer.alloc(w * h * 3);
for (let i = 0; i < w * h; i++) {
  const c = px[i];
  rgb[i * 3] = (c >> 16) & 255;
  rgb[i * 3 + 1] = (c >> 8) & 255;
  rgb[i * 3 + 2] = c & 255;
  if (c & 0xffffff) nonBlack++;
}
console.log(`frame ${w}x${h}, frames emitted ${m._hd_frame_count()}, non-black pixels ${nonBlack}`);
if (outPath) {
  writeFileSync(outPath, Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`), rgb]));
  console.log('wrote', outPath);
}
