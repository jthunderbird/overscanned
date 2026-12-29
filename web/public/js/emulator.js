// Thin wrapper over the emulator core's WebAssembly module (snes9x, see build.sh): the hd_*
// functions and the layer capture.

// the emulator core (its name is also part of save state keys, see main.js)
export const CORE = 'snes9x';

export const CAPTURE_W = 256;
export const CAPTURE_H = 240;
export const CAPTURE_PLANES = 6;
export const LINE_WORDS = 16;
// extended capture layout (must match capture_render.hpp: EXT_X, EXT_T, EXT_B)
export const EXT = { X: 256, T: 176, B: 128, W: 256 + 2 * 256, H: 240 + 176 + 128 };

// libretro joypad bit numbers
export const Pad = {
  B: 0, Y: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7, A: 8, X: 9, L: 10, R: 11,
};

export class Emulator {
  static async create() {
    // the build's version: the glue code and the WebAssembly must come from the same build (see build.sh)
    const v = await fetch('core/version.txt', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
    const tag = encodeURIComponent(v.trim());
    const create = (await import(`../core/${CORE}.js?v=${tag}`)).default;
    const m = await create({
      locateFile: (path, dir) => `${dir}${path}?v=${tag}`,
      print: (s) => console.log('[core]', s),
      printErr: (s) => console.warn('[core]', s),
    });
    const emu = new Emulator(m);
    emu.core = CORE;
    m._hd_init();
    m.FS.mkdirTree('/system');
    m.FS.mkdirTree('/roms');
    return emu;
  }

  constructor(m) {
    this.m = m;
    this.loaded = false;
    this.romName = '';
    this.spriteSize = m._hd_capture_sprite_size();
  }

  load(fileName, bytes) {
    const safe = fileName.replace(/[^\w.\-]+/g, '_');
    const path = '/roms/' + safe;
    this.m.FS.writeFile(path, bytes);
    const ok = this.m.ccall('hd_load', 'number', ['string'], [path]);
    this.loaded = !!ok;
    this.romName = safe;
    return this.loaded;
  }

  reset() { this.m._hd_reset(); }
  runFrame() { this.m._hd_run_frame(); }
  setPad(port, mask) { this.m._hd_set_pad(port, mask); }
  fps() { return this.m._hd_fps(); }

  // Interleaved stereo int16 samples produced since the last call.
  takeAudio() {
    const frames = this.m._hd_audio_frames();
    if (!frames) return null;
    const ptr = this.m._hd_audio() >>> 1;
    const out = this.m.HEAP16.slice(ptr, ptr + frames * 2);
    this.m._hd_audio_clear();
    return out;
  }

  // Final composited frame (XRGB8888) as produced by the core.
  frame() {
    const w = this.m._hd_frame_width();
    const h = this.m._hd_frame_height();
    const ptr = this.m._hd_frame() >>> 2;
    return { w, h, pixels: this.m.HEAPU32.subarray(ptr, ptr + w * h) };
  }

  // ---- layer capture (views into wasm memory; valid until the next frame runs)
  capturePlanesBytes() {
    const ptr = this.m._hd_capture_planes();
    return this.m.HEAPU8.subarray(ptr, ptr + CAPTURE_PLANES * CAPTURE_W * CAPTURE_H * 4);
  }
  capturePlanes() {
    const ptr = this.m._hd_capture_planes() >>> 2;
    return this.m.HEAPU32.subarray(ptr, ptr + CAPTURE_PLANES * CAPTURE_W * CAPTURE_H);
  }
  captureLinesBytes() {
    const ptr = this.m._hd_capture_lines();
    return this.m.HEAPU8.subarray(ptr, ptr + CAPTURE_H * LINE_WORDS * 4);
  }
  captureLines() {
    const ptr = this.m._hd_capture_lines() >>> 2;
    return this.m.HEAPU32.subarray(ptr, ptr + CAPTURE_H * LINE_WORDS);
  }
  captureHeight() { return this.m._hd_capture_height(); }
  // video memory (64 KB) and palette (512 bytes) as the frame ended, for sharp mode 7 (null on an
  // older core)
  vramBytes() { return this.m._hd_vram ? this.m.HEAPU8.subarray(this.m._hd_vram(), this.m._hd_vram() + 65536) : null; }
  cgramBytes() { return this.m._hd_cgram ? this.m.HEAPU8.subarray(this.m._hd_cgram(), this.m._hd_cgram() + 512) : null; }
  // ---- map extension (see web/src/capture_render.hpp): the layers drawn past the console's picture.
  // Extended planes are EXT.W x EXT.H; capture pixel (0, 0) sits at (EXT.X, EXT.T).
  hasExtension() { return typeof this.m._hd_capture_ext_planes === 'function'; }
  extPlanesBytes() {
    const ptr = this.m._hd_capture_ext_planes();
    return this.m.HEAPU8.subarray(ptr, ptr + CAPTURE_PLANES * EXT.W * EXT.H * 4);
  }
  // margins wanted from the next frame on (capture pixels; clamped by the core)
  setExtend(x, top, bottom) { this.m._hd_capture_extend?.(x, top, bottom); }
  // margins the last captured frame was drawn with, and its first/last drawn lines
  extRect() {
    if (!this.hasExtension()) return { x: 0, top: 0, bottom: 0, first: 1, last: this.captureHeight() };
    const r = this.m._hd_capture_ext_rect(), l = this.m._hd_capture_ext_lines();
    return { x: r & 1023, top: (r >>> 10) & 1023, bottom: (r >>> 20) & 1023, first: l & 255, last: (l >>> 8) & 255 };
  }
  captureFrame() { return this.m._hd_capture_frame(); }
  setCapture(on) { this.m._hd_capture_enable(on ? 1 : 0); }
  // fast-forward: run the next frame without drawing it (no-op on an older core)
  skipRender(on) { this.m._hd_skip_render?.(on ? 1 : 0); }

  // OAM-derived sprite list
  sprites() {
    const ptr = this.m._hd_capture_sprites();
    const dv = new DataView(this.m.HEAPU8.buffer, ptr, 128 * this.spriteSize);
    const out = [];
    for (let n = 0; n < 128; n++) {
      const o = n * this.spriteSize;
      const flags = dv.getUint8(o + 8);
      if (!(flags & 1)) continue;
      out.push({
        n,
        x: dv.getInt16(o, true),
        y: dv.getInt16(o + 2, true),
        w: dv.getUint8(o + 4),
        h: dv.getUint8(o + 5),
        priority: dv.getUint8(o + 6),
      });
    }
    return out;
  }

  // ---- battery saves and states
  sram() {
    const size = this.m._hd_sram_size();
    if (!size) return null;
    const ptr = this.m._hd_sram();
    return this.m.HEAPU8.slice(ptr, ptr + size);
  }
  restoreSram(bytes) {
    const size = this.m._hd_sram_size();
    if (!size || !bytes) return;
    this.m.HEAPU8.set(bytes.subarray(0, size), this.m._hd_sram());
  }
  saveState() {
    this.m._hd_state_save();
    const size = this.m._hd_state_length();
    if (!size) return null;
    const ptr = this.m._hd_state_buffer(size);
    return this.m.HEAPU8.slice(ptr, ptr + size);
  }
  loadState(bytes) {
    const ptr = this.m._hd_state_buffer(bytes.length);
    this.m.HEAPU8.set(bytes, ptr);
    return !!this.m._hd_state_load(bytes.length);
  }
}

// Reads the internal title from a ROM's header (LoROM / HiROM / ExHiROM), skipping a copier header.
export function romTitle(bytes) {
  const skip = bytes.length % 1024 === 512 ? 512 : 0;
  let best = '';
  let bestScore = -1;
  for (const base of [0x7fc0, 0xffc0, 0x40ffc0]) {
    const o = skip + base;
    if (o + 0x30 > bytes.length) continue;
    const title = String.fromCharCode(...bytes.subarray(o, o + 21));
    const checksum = bytes[o + 0x1e] | (bytes[o + 0x1f] << 8);
    const complement = bytes[o + 0x1c] | (bytes[o + 0x1d] << 8);
    let score = 0;
    if ((checksum ^ complement) === 0xffff) score += 4;
    if (/^[\x20-\x7e]+$/.test(title)) score += 2;
    if (score > bestScore) { bestScore = score; best = title; }
  }
  return best.replace(/[^\x20-\x7e]/g, '').trim();
}
