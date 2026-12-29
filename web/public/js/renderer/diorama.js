// WebGL2 diorama renderer: rebuilds each SNES frame as a 3D diorama of its layers.
import * as S from './shaders.js';
import { FILTERS, planRuns } from './pixelfilters.js';
import { SLICE, SLICE_COUNT } from './shaders.js';
import { perspective, lookAt, multiply, add, scale, sub, cross, normalize } from './math.js';
import { Particles, PARTICLE_STRIDE } from './particles.js';
import { buildGroups, placeGroups, findGround, detectUiLines, buildShadowMask, bg3IsScene, screenSetup } from './scene.js';
import { CAPTURE_W, CAPTURE_H, CAPTURE_PLANES, LINE_WORDS, EXT } from '../emulator.js';

// field setups learned per game (see isMenuScreen); v2 keys them by BG mode and VRAM layout
const FIELD_KEY = 'hd2d-field2:';
const FIELD_MOVED_FRAMES = 30;

const BLOOM_LEVELS = 5;

// For each UI row, the field row mirrored across the nearest edge of its run of UI rows.
function uiRowMap(ui, visible) {
  const map = new Int32Array(240);
  const isUi = (y) => y >= 1 && y <= visible && ((ui[y >> 5] >>> (y & 31)) & 1) === 1;
  for (let y = 0; y < 240; y++) map[y] = y;
  for (let a = 1; a <= visible; a++) {
    if (!isUi(a)) continue;
    let b = a;
    while (b + 1 <= visible && isUi(b + 1)) b++;
    const top = a === 1, bottom = b === visible;
    for (let y = a; y <= b; y++) {
      const down = b + 1 + (b - y), up = a - 1 - (y - a);
      let m = top ? down : bottom ? up : (y - a < b - y ? up : down);
      m = Math.max(1, Math.min(visible, m));
      // runs taller than the field beside them: clamp to the nearest field row
      if (isUi(m)) m = top ? Math.min(visible, b + 1) : Math.max(1, a - 1);
      map[y] = m;
    }
    a = b;
  }
  return map;
}

export class DioramaRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    // high-performance: ask for the discrete GPU on dual-GPU laptops. No preserveDrawingBuffer: it
    // forces an extra full-screen copy every frame on many GPUs.
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: false, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    this.gl = gl;
    // which GPU the browser actually draws with (shown in the status bar)
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    this.gpuName = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    this.softwareGpu = /llvmpipe|swiftshader|software|softpipe/i.test(this.gpuName);
    this.floatTargets = !!gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('OES_texture_float_linear');
    this.programs = {
      decode: this.program(S.FULLSCREEN_VS, S.DECODE_FS),
      mask: this.program(S.FULLSCREEN_VS, S.MASK_FS),
      maskBlur: this.program(S.FULLSCREEN_VS, S.MASK_BLUR_FS),
      scene: this.program(S.SCENE_VS, S.SCENE_FS),
      bright: this.program(S.FULLSCREEN_VS, S.BRIGHT_FS),
      down: this.program(S.FULLSCREEN_VS, S.DOWN_FS),
      up: this.program(S.FULLSCREEN_VS, S.UP_FS),
      dof: this.program(S.FULLSCREEN_VS, S.DOF_FS),
      shafts: this.program(S.FULLSCREEN_VS, S.SHAFTS_FS),
      final: this.program(S.FULLSCREEN_VS, S.FINAL_FS),
      blit: this.program(S.FULLSCREEN_VS, S.BLIT_FS),
      particle: this.program(S.PARTICLE_VS, S.PARTICLE_FS),
    };
    this.emptyVao = gl.createVertexArray();
    this.quadVao = gl.createVertexArray();
    gl.bindVertexArray(this.quadVao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    // particles: the same corner quad, plus per-instance position/size and colour
    this.particles = new Particles();
    this.particleWorld = new Float32Array(this.particles.out.length);
    this.particleVao = gl.createVertexArray();
    gl.bindVertexArray(this.particleVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.particleBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.particleWorld.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);

    // capture inputs
    // the capture with its map extension (see web/src/capture_render.hpp): capture pixel (0, 0) sits at
    // (EXT.X, EXT.T); a core without the extension fills only the middle
    this.planesTex = this.texture(EXT.W, EXT.H * CAPTURE_PLANES, gl.RGBA8UI, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, gl.NEAREST);
    this.linesTex = this.texture(LINE_WORDS, CAPTURE_H, gl.RGBA8UI, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, gl.NEAREST);

    // the map extension's mask (see MASK_FS): two to ease from frame to frame, one for the blur
    this.mask = [0, 1, 2].map(() => {
      const tex = this.texture(EXT.W, EXT.H, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fb };
    });
    this.maskCur = 0;
    this.clearMask();

    // decoded slices
    this.slicesTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.slicesTex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, EXT.W, EXT.H, SLICE_COUNT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.sliceFbos = [];
    for (let i = 0; i < SLICE_COUNT; i++) {
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.slicesTex, 0, i);
      this.sliceFbos.push(fb);
    }
    // the field as last seen on each row (BG slices), shown under split-screen UI (see decode)
    this.fieldCache = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.fieldCache);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, EXT.W, EXT.H, 8);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D_ARRAY, k, gl.NEAREST);
    this.rowSeen = new Uint8Array(240);  // rows the cache holds real field for
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.filterPool = new Map();  // pixel filter targets, created on first use
    this.filterPrograms = {};
    this.filterKey = null;
    this.floatTargets = !!gl.getExtension('EXT_color_buffer_float');
    this.targets = null;
    this.visible = 224;
    this.lines = null;
    this.planes = null;
    // capture rect drawn this frame (capture pixels, exclusive end) and the lines extension rows copy
    this.ext = { x0: 0, x1: 256, r0: 1, r1: 225, first: 1, last: 224, top: false, bottom: false, on: false };
    this.wantExtend = [0, 0, 0];
    this.stats = { groups: 0 };
  }

  // ------------------------------------------------------------------ GL helpers
  shader(type, src) {
    const gl = this.gl;
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(s);
      const numbered = src.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n');
      console.error(numbered);
      throw new Error('Shader compile failed: ' + log);
    }
    return s;
  }

  program(vs, fs) {
    const gl = this.gl;
    const p = gl.createProgram();
    gl.attachShader(p, this.shader(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, this.shader(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Program link failed: ' + gl.getProgramInfoLog(p));
    const uniforms = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      uniforms[info.name] = gl.getUniformLocation(p, info.name);
    }
    return { p, u: uniforms };
  }

  texture(w, h, internal, format, type, filter) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  colorTarget(w, h) {
    const gl = this.gl;
    const tex = this.floatTargets
      ? this.texture(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.LINEAR)
      : this.texture(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb, w, h };
  }

  ensureTargets(w, h) {
    if (this.targets && this.targets.w === w && this.targets.h === h) return;
    const gl = this.gl;
    if (this.targets) {
      for (const t of this.targets.all) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
      gl.deleteTexture(this.targets.depth);
    }
    const scene = this.colorTarget(w, h);
    const depth = this.texture(w, h, gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, scene.fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
    const dof = this.colorTarget(w, h);
    const bloom = [];
    let bw = w, bh = h;
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      bw = Math.max(1, bw >> 1); bh = Math.max(1, bh >> 1);
      bloom.push(this.colorTarget(bw, bh));
    }
    const shafts = this.colorTarget(Math.max(1, w >> 2), Math.max(1, h >> 2));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.targets = { w, h, scene, depth, dof, bloom, shafts, all: [scene, dof, shafts, ...bloom] };
  }

  bindTex(unit, target, tex) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, tex);
  }

  fullscreen(target) {
    const gl = this.gl;
    if (target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb);
      gl.viewport(0, 0, target.w, target.h);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    }
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // ------------------------------------------------------------------ frame input
  clearMask() {
    const gl = this.gl;
    for (const m of this.mask) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, m.fb);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // Ease the map extension mask toward what this frame shows, then blur it for the soft edges. The
  // result is in this.mask[this.maskCur] (r eased, g blurred).
  updateMask(settings) {
    const gl = this.gl;
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0, (now - (this.maskTime || now)) / 1000));
    this.maskTime = now;
    const fade = settings.extFade ?? 0.25;   // seconds for a new part to brighten in (most of the way)
    const rate = fade > 0 ? 1 - Math.exp(-dt * 3 / fade) : 1;
    const e = this.ext;
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.bindVertexArray(this.emptyVao);
    gl.viewport(0, 0, EXT.W, EXT.H);
    const prev = this.mask[this.maskCur], next = this.mask[1 - this.maskCur], tmp = this.mask[2];
    let { p, u } = this.programs.mask;
    gl.useProgram(p);
    this.bindTex(0, gl.TEXTURE_2D, this.planesTex);
    this.bindTex(1, gl.TEXTURE_2D, prev.tex);
    gl.uniform1i(u.uPlanes, 0);
    gl.uniform1i(u.uPrev, 1);
    gl.uniform2i(u.uOff, EXT.X, EXT.T);
    gl.uniform4i(u.uValid, e.x0, e.r0, e.x1, e.r1);
    gl.uniform1f(u.uRate, rate);
    gl.bindFramebuffer(gl.FRAMEBUFFER, next.fb);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (settings.extSoft !== false) {
      ({ p, u } = this.programs.maskBlur);
      gl.useProgram(p);
      gl.uniform1i(u.uSrc, 0);
      this.bindTex(0, gl.TEXTURE_2D, next.tex);
      gl.uniform2i(u.uDir, 1, 0);
      gl.uniform1i(u.uFromG, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, tmp.fb);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.bindTex(0, gl.TEXTURE_2D, tmp.tex);
      gl.uniform2i(u.uDir, 0, 1);
      gl.uniform1i(u.uFromG, 1);
      gl.bindFramebuffer(gl.FRAMEBUFFER, next.fb);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    this.maskCur = 1 - this.maskCur;
  }

  // forget the remembered field (a state was loaded, a new game started)
  resetField() {
    this.clearMask?.();
    this.rowSeen?.fill(0);
    if (this.lb) { this.lb.hasPrev = false; this.lb.anim.fill(0); }
    this.particles?.reset();
    this.moodW = null;  // a new scene: take its mood at once instead of easing from the old one
  }

  upload(emu) {
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.visible = Math.max(1, Math.min(239, emu.captureHeight()));
    const H = this.visible;
    gl.bindTexture(gl.TEXTURE_2D, this.planesTex);
    if (emu.hasExtension()) {
      // only the part the core drew this frame: rows 1 - top .. H + bottom, columns -x .. 256 + x
      const r = emu.extRect();
      const e = this.ext;
      e.x0 = -r.x; e.x1 = 256 + r.x;
      e.r0 = 1 - r.top; e.r1 = Math.min(240 + EXT.B, H + 1 + r.bottom);
      e.first = Math.max(1, Math.min(H, r.first)); e.last = Math.max(e.first, Math.min(H, r.last));
      e.top = r.top > 0; e.bottom = r.bottom > 0;
      e.on = r.x > 0 || r.top > 0 || r.bottom > 0;
      const bytes = emu.extPlanesBytes(), w = e.x1 - e.x0, h = e.r1 - e.r0;
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, EXT.W);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, e.x0 + EXT.X);
      for (let p = 0; p < CAPTURE_PLANES; p++) {
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, p * EXT.H + e.r0 + EXT.T);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, e.x0 + EXT.X, p * EXT.H + e.r0 + EXT.T, w, h, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, bytes);
      }
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    } else {
      Object.assign(this.ext, { x0: 0, x1: 256, r0: 1, r1: H + 1, first: 1, last: H, top: false, bottom: false, on: false });
      const bytes = emu.capturePlanesBytes(), PL = CAPTURE_W * CAPTURE_H * 4;
      for (let p = 0; p < CAPTURE_PLANES; p++) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, EXT.X, p * EXT.H + EXT.T, CAPTURE_W, CAPTURE_H, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, bytes.subarray(p * PL, (p + 1) * PL));
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, this.linesTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, LINE_WORDS, CAPTURE_H, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, emu.captureLinesBytes());
    this.planes = emu.capturePlanes();
    this.lines = emu.captureLines();
    this.captureFrameId = (this.captureFrameId || 0) + 1;
    this.sprites = emu.sprites();
    this.findUsedSlices();
    this.uploadMode7(emu);
  }

  mode7Textures() {
    const gl = this.gl;
    this.vramTex ||= this.texture(256, 128, gl.RG8UI, gl.RG_INTEGER, gl.UNSIGNED_BYTE, gl.NEAREST);
    this.cgramTex ||= this.texture(256, 1, gl.RG8UI, gl.RG_INTEGER, gl.UNSIGNED_BYTE, gl.NEAREST);
  }

  // Sharp mode 7 needs the frame's video memory and palette: the lines showing mode 7 (first, last),
  // or null when none does.
  uploadMode7(emu) {
    const L = this.lines;
    let first = -1, last = -1;
    for (let y = 1; y <= this.visible; y++) {
      if (((L[y * LINE_WORDS] >>> 24) & 7) === 7 && !((L[y * LINE_WORDS + 2] >>> 16) & 1)) { if (first < 0) first = y; last = y; }
    }
    this.m7 = first < 0 ? null : { first, last };
    const vram = first < 0 ? null : emu.vramBytes?.();
    if (!vram) { this.m7 = null; return; }
    const gl = this.gl;
    this.mode7Textures();
    gl.bindTexture(gl.TEXTURE_2D, this.vramTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 128, gl.RG_INTEGER, gl.UNSIGNED_BYTE, vram);
    gl.bindTexture(gl.TEXTURE_2D, this.cgramTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RG_INTEGER, gl.UNSIGNED_BYTE, emu.cgramBytes());
  }

  // Sharp mode 7: decodes the mode 7 layers again at `scale` output pixels per capture pixel, sampling
  // the map at each output pixel (DECODE_FS m7Index), into the pixel filter's level (its BG1 / BG2
  // slices, mode 7 rows only) or, with no filter, into a level of its own (every slice). Returns the
  // level the scene samples.
  sharpMode7(level, want) {
    const gl = this.gl;
    const s = level ? level.scale : want;
    let target, layers, rows = true;
    if (level) {
      target = [...this.filterPool.values()].find((t) => t.tex === level.tex);
      if (!target || target.w !== EXT.W * s || target.h !== EXT.H * s) return level;
      layers = [0, 1, 2, 3];
    } else {
      if (!this.m7Level || this.m7Level.s !== s) {
        if (this.m7Level) { gl.deleteTexture(this.m7Level.tex); for (const fb of this.m7Level.fbs) gl.deleteFramebuffer(fb); }
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
        gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, EXT.W * s, EXT.H * s, S.UPSCALED_SLICES);
        for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D_ARRAY, k, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        const fbs = [];
        for (let i = 0; i < S.UPSCALED_SLICES; i++) {
          const fb = gl.createFramebuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
          gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, i);
          fbs.push(fb);
        }
        this.m7Level = { tex, fbs, s };
      }
      target = this.m7Level;
      layers = [...Array(S.UPSCALED_SLICES).keys()];
      rows = false;
    }
    const { p, u } = this.programs.decode;
    gl.useProgram(p);  // keeps the uniforms decode() set this frame
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    this.bindTex(0, gl.TEXTURE_2D, this.planesTex);
    this.bindTex(1, gl.TEXTURE_2D, this.linesTex);
    this.bindTex(2, gl.TEXTURE_2D_ARRAY, this.fieldCache);
    this.bindTex(3, gl.TEXTURE_2D, this.mask[this.maskCur].tex);
    this.bindTex(4, gl.TEXTURE_2D, this.vramTex);
    this.bindTex(5, gl.TEXTURE_2D, this.cgramTex);
    gl.uniform1i(u.uVram, 4);
    gl.uniform1i(u.uCgram, 5);
    gl.uniform1i(u.uHd, s);
    gl.bindVertexArray(this.emptyVao);
    gl.viewport(0, 0, EXT.W * s, EXT.H * s);
    const sc = this.scissorRect(s);
    if (rows) {
      // the mode 7 lines, and the extension rows that continue them
      const e = this.ext;
      const y0 = this.m7.first <= e.first && e.top ? e.r0 : this.m7.first;
      const y1 = this.m7.last >= e.last && e.bottom ? e.r1 : this.m7.last + 1;
      sc[1] = (y0 + EXT.T) * s; sc[3] = (y1 - y0) * s;
    }
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(sc[0], sc[1], sc[2], sc[3]);
    for (const l of layers) {
      if (rows && !this.filterSlices?.[l]) continue;
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbs[l]);
      gl.uniform1i(u.uSlice, l);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.uniform1i(u.uHd, 0);
    return { tex: target.tex, scale: s };
  }

  // Which BG/sprite slices have any pixel this frame. Empty ones (BG4 in mode 1, unused high-priority
  // layers, ...) are skipped by the decoder, the pixel filter and the scene: every slice drawn is a
  // full-screen pass, and on integrated graphics those passes are most of the frame time.
  findUsedSlices() {
    const P = this.planes, W = CAPTURE_W, PL = CAPTURE_W * 240, used = new Uint8Array(9);
    for (let layer = 0; layer < 5; layer++) {
      const base = layer * PL;
      let lo = false, hi = false;
      for (let i = base + W, end = base + (this.visible + 1) * W; i < end && !(lo && hi); i++) {
        const px = P[i];
        if (!(px & 0xff0000)) continue;
        if (layer === 4) { lo = hi = true; break; }
        if ((px >>> 27) & 1) hi = true; else lo = true;
      }
      if (layer === 4) used[8] = lo ? 1 : 0;
      else { used[layer * 2] = lo ? 1 : 0; used[layer * 2 + 1] = hi ? 1 : 0; }
    }
    this.usedSlices = used;
  }

  // a slice the decoder must draw this frame: in use, or in use last frame (drawing it empty clears it)
  sliceNeeded(i, settings) {
    if (i === SLICE.HUD || i === SLICE.COMPOSITE) return true;
    if (i === SLICE.SUB_ADD || i === SLICE.SUB_SUB) return !settings.mathBake;
    const ui = this.uiLines && this.uiLines.some((w) => w !== 0);
    return ui && i < 8 ? true : !!(this.usedSlices?.[i] || this.prevUsed?.[i]);
  }

  decode(settings) {
    const gl = this.gl;
    this.updateMask(settings);
    const { p, u } = this.programs.decode;
    gl.useProgram(p);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    this.bindTex(0, gl.TEXTURE_2D, this.planesTex);
    this.bindTex(1, gl.TEXTURE_2D, this.linesTex);
    gl.uniform1i(u.uPlanes, 0);
    gl.uniform1i(u.uLines, 1);
    gl.uniform1i(u.uVisible, this.visible);
    gl.uniform1i(u.uHudAuto, settings.hudAuto ? 1 : 0);
    gl.uniform1i(u.uMathBake, settings.mathBake ? 1 : 0);
    this.uiLines = settings.hudSplit === false ? new Uint32Array(8) : detectUiLines(this.lines, this.visible);
    gl.uniform1uiv(u['uUiLines[0]'], this.uiLines);
    this.bg3State ||= { prev: new Uint32Array(240) };
    gl.uniform1i(u.uBg3Scene, this.lines && bg3IsScene(this.lines, this.visible, this.uiLines, this.bg3State) ? 1 : 0);
    // UI rows show the field as it was last seen there (before the window opened); rows never seen
    // yet (a state loaded with a window up) fall back to mirrored neighbouring rows
    const map = uiRowMap(this.uiLines, this.visible);
    for (let y = 0; y < 240; y++) {
      const ui = (this.uiLines[y >> 5] >>> (y & 31)) & 1;
      if (!ui) this.rowSeen[y] = 1;
      else if (this.rowSeen[y]) map[y] = -1;
    }
    gl.uniform4iv(u['uRowMap[0]'], map);
    this.bindTex(2, gl.TEXTURE_2D_ARRAY, this.fieldCache);
    gl.uniform1i(u.uFieldCache, 2);
    this.bindTex(3, gl.TEXTURE_2D, this.mask[this.maskCur].tex);
    gl.uniform1i(u.uMask, 3);
    // sharp mode 7's video memory and palette: always bound, since every sampler must point at a
    // texture of its type (other passes leave float textures on units 4 and 5, and a mismatch fails
    // the whole draw, which left the rows outside mode 7 stale)
    this.mode7Textures();
    this.bindTex(4, gl.TEXTURE_2D, this.vramTex);
    this.bindTex(5, gl.TEXTURE_2D, this.cgramTex);
    gl.uniform1i(u.uVram, 4);
    gl.uniform1i(u.uCgram, 5);
    gl.uniform4i(u.uScreen, 0, 1, 256, this.visible + 1);
    gl.uniform1i(u.uSoft, settings.extSoft !== false ? 1 : 0);
    const z = new Float32Array(9);
    for (let i = 0; i < 8; i++) z[i] = settings.depth?.[i] ?? 0;
    z[8] = settings.spriteZ ?? 0;
    gl.uniform1fv(u['uSliceZ[0]'], z);
    const e = this.ext;
    gl.uniform2i(u.uOff, EXT.X, EXT.T);
    gl.uniform4i(u.uValid, e.x0, e.r0, e.x1, e.r1);
    gl.uniform4i(u.uLineRows, e.first, e.last, e.top ? 1 : 0, e.bottom ? 1 : 0);
    gl.bindVertexArray(this.emptyVao);
    gl.viewport(0, 0, EXT.W, EXT.H);
    // only the drawn rect (and a border of empty pixels for the pixel filters to see)
    const sc = this.scissorRect(1);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(sc[0], sc[1], sc[2], sc[3]);
    const needed = [];
    for (let i = 0; i < SLICE_COUNT; i++) {
      needed[i] = this.sliceNeeded(i, settings);
      if (!needed[i]) continue;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sliceFbos[i]);
      gl.uniform1i(u.uSlice, i);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    // what the filter and scene use: in use now (UI rows can hold the remembered field in any BG slice)
    const ui = this.uiLines.some((w) => w !== 0);
    this.drawSlices = Array.from({ length: 9 }, (_, i) => !!(this.usedSlices?.[i] || (ui && i < 8)));
    this.filterSlices = needed.slice(0, 9);
    this.prevUsed = this.usedSlices;
    gl.disable(gl.SCISSOR_TEST);
    // remember the field: copy the BG slices into the cache (UI rows already hold cached content)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.fieldCache);
    for (let i = 0; i < 8; i++) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.sliceFbos[i]);
      gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, sc[0], sc[1], i, sc[0], sc[1], sc[2], sc[3]);
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  // the drawn capture rect in slice texture pixels at the given scale (x, y, w, h), with a 4 pixel border
  scissorRect(scale) {
    const e = this.ext, b = 4;
    const x0 = Math.max(0, e.x0 + EXT.X - b), y0 = Math.max(0, e.r0 + EXT.T - b);
    const x1 = Math.min(EXT.W, e.x1 + EXT.X + b), y1 = Math.min(EXT.H, e.r1 + EXT.T + b);
    return [x0 * scale, y0 * scale, (x1 - x0) * scale, (y1 - y0) * scale];
  }

  // Pixel filter on the BG and sprite slices: runs of passes (see pixelfilters.js), each run scaling up
  // by one of the filter's factors until the chosen scale. Returns the final level, or null if the
  // filter isn't ready (e.g. its look-up table is still loading).
  upscale(method, want) {
    const gl = this.gl;
    const filter = FILTERS[method];
    if (!filter) return null;
    const runs = planRuns(filter, want);
    const key = method + ':' + runs.join('x');
    if (key !== this.filterKey) {
      // a different filter or scale: free the old targets (8x levels are big)
      for (const t of this.filterPool.values()) {
        gl.deleteTexture(t.tex);
        for (const fb of t.fbs) gl.deleteFramebuffer(fb);
      }
      this.filterPool.clear();
      this.filterKey = key;
    }
    const target = (name, w, h, float) => {
      let t = this.filterPool.get(name);
      if (t) return t;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, float && this.floatTargets ? gl.RGBA16F : gl.RGBA8, w, h, S.UPSCALED_SLICES);
      for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D_ARRAY, k, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const fbs = [];
      for (let i = 0; i < S.UPSCALED_SLICES; i++) {
        const fb = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, i);
        fbs.push(fb);
      }
      t = { tex, fbs, w, h };
      this.filterPool.set(name, t);
      return t;
    };
    // every pass samples with nearest texels (the textures themselves stay linear for the scene)
    if (!this.nearestSampler) {
      const smp = (this.nearestSampler = gl.createSampler());
      gl.samplerParameteri(smp, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.samplerParameteri(smp, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.samplerParameteri(smp, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.samplerParameteri(smp, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    const passesPerRun = runs.map((n) => filter.passes(n));
    for (const passes of passesPerRun) for (const pass of passes) if (pass.lut && !this.lut(pass.lut)) return null;

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(this.emptyVao);
    const size = (t) => [t.w, t.h, 1 / t.w, 1 / t.h];
    let orig = { tex: this.slicesTex, w: EXT.W, h: EXT.H };
    gl.enable(gl.SCISSOR_TEST);
    passesPerRun.forEach((passes, run) => {
      const outs = [];
      passes.forEach((pass, i) => {
        const prev = i ? outs[i - 1] : orig;
        const dst = target(`${run}:${i}`, Math.round(prev.w * pass.scale), Math.round(prev.h * pass.scale), pass.float);
        const prog = (this.filterPrograms[pass.id] ??= this.program(S.FULLSCREEN_VS, pass.fs));
        const { p, u } = prog;
        gl.useProgram(p);
        let unit = 0;
        let source = prev;
        for (const [name, ref] of Object.entries(pass.inputs)) {
          const t = ref === 'prev' ? prev : ref === 'orig' ? orig : outs[ref];
          if (name === 'Source') source = t;
          this.bindTex(unit, gl.TEXTURE_2D_ARRAY, t.tex);
          gl.bindSampler(unit, this.nearestSampler);
          gl.uniform1i(u[name], unit++);
        }
        if (pass.lut) {
          this.bindTex(unit, gl.TEXTURE_2D, this.lut(pass.lut));
          gl.uniform1i(u.LUT, unit++);
        }
        if (u.SourceSize) gl.uniform4fv(u.SourceSize, size(source));
        if (u.OriginalSize) gl.uniform4fv(u.OriginalSize, size(orig));
        gl.uniform4fv(u.OutputSize, size(dst));
        gl.viewport(0, 0, dst.w, dst.h);
        const sc = this.scissorRect(dst.w / EXT.W);
        gl.scissor(sc[0], sc[1], sc[2], sc[3]);
        for (let l = 0; l < S.UPSCALED_SLICES; l++) {
          if (this.filterSlices && !this.filterSlices[l]) continue;  // empty: skip (see findUsedSlices)
          gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbs[l]);
          if (u.uLayer) gl.uniform1i(u.uLayer, l);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        for (let k = 0; k < unit; k++) gl.bindSampler(k, null);
        outs.push(dst);
      });
      orig = outs[outs.length - 1];
    });
    gl.disable(gl.SCISSOR_TEST);
    return { tex: orig.tex, scale: Math.round(orig.w / EXT.W) };
  }

  // HQx blend tables (raw RGBA8, loaded once on first use)
  lut(name) {
    this.luts ??= {};
    const entry = this.luts[name];
    if (entry) return entry.tex;
    this.luts[name] = { tex: null };
    fetch(new URL(`../../assets/hqx/${name}.bin`, import.meta.url)).then((r) => r.arrayBuffer()).then((buf) => {
      const gl = this.gl;
      const data = new Uint8Array(buf);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, data.length / 1024, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.luts[name].tex = tex;
    }).catch((e) => console.warn('HQx table failed to load', e));
    return null;
  }

  // ------------------------------------------------------------------ main entry
  render(settings, time = 0) {
    const gl = this.gl;
    this.time = time;
    const dpr = Math.min(window.devicePixelRatio || 1, settings.maxPixelRatio || 2);
    // never draw more than ~2560x1440 worth of pixels: past that the post effects (blur, bloom) cost
    // far more than anyone can see on a laptop screen
    const area = this.canvas.clientWidth * this.canvas.clientHeight * dpr * dpr;
    const cap = area > 3.7e6 ? Math.sqrt(3.7e6 / area) : 1;
    const cw = Math.max(1, Math.round(this.canvas.clientWidth * dpr * cap));
    const ch = Math.max(1, Math.round(this.canvas.clientHeight * dpr * cap));
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }
    if (!this.planes) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    this.decode(settings);
    const rect = this.screenRect(settings, cw, ch);

    // full-screen menus are drawn flat and whole, like Classic (see screenSetup)
    if (settings.classic || (settings.menuFlat !== false && settings.view !== 'flat' && this.isMenuScreen())) {
      this.wantExtend = [0, 0, 0];
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, cw, ch);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      this.blit(SLICE.COMPOSITE, rect, false);
      return;
    }

    // pixel filter (see PIXEL_FILTERS); 'soft' and the old '-soft' names mean bilinear sampling
    let method = settings.smoothPixels === false ? 'none' : settings.pixelFilter || 'scale2x';
    let soft = !!settings.pixelSoft;
    if (method === 'soft') { method = 'none'; soft = true; }
    if (method.endsWith('-soft')) { method = method.slice(0, -5); soft = true; }
    this.pixelSoft = soft;
    const want = [2, 3, 4, 6, 8].includes(settings.pixelScale) ? settings.pixelScale : 4;
    this.hiLevel = method !== 'none' ? this.upscale(method, want) : null;
    if (settings.hdMode7 !== false && this.m7) this.hiLevel = this.sharpMode7(this.hiLevel, want);
    this.ensureTargets(cw, ch);
    settings = this.cameraLife(settings, time);
    settings = this.sceneMood(settings);
    const cam = this.camera(settings, cw / ch);
    this.wantExtend = settings.extend === false ? [0, 0, 0] : this.neededExtension(settings, cam, cw / ch);
    this.drawScene(settings, cam);
    this.post(settings, cam, time);
    if (settings.hudOverlay !== false) {
      if ((settings.hudShadow ?? 0.75) > 0) this.blit(SLICE.HUD, rect, true, settings.hudShadow ?? 0.75);
      this.blit(SLICE.HUD, rect, true);
    }
  }

  // Phase A camera feel: a slow idle drift (like a hand-held or crane camera) and a gentle push-in while
  // a window is up (battle menus, dialogue), eased in and out.
  cameraLife(settings, time) {
    const life = settings.camLife || 0, pushAmt = settings.camPush || 0;
    if ((life <= 0 && pushAmt <= 0) || settings.view === 'flat') return settings;
    let rows = 0;
    const ui = this.uiLines || [];
    for (let y = 1; y <= this.visible; y++) if ((ui[y >> 5] >>> (y & 31)) & 1) rows++;
    const now = performance.now();
    const dt = Math.min(0.1, (now - (this.lifeLast || now)) / 1000);
    this.lifeLast = now;
    // Push in only once a window has stayed up for a while (a battle, a conversation) and let go only
    // after it has been gone for a while: text boxes that close and reopen between lines, or move
    // between the top and bottom for another speaker, no longer pump the camera in and out.
    const up = rows >= 24;
    this.uiFor = up ? (this.uiFor || 0) + dt : 0;
    this.noUiFor = up ? 0 : (this.noUiFor || 0) + dt;
    // Let go after camPushHold seconds without a window, or (camPushUntilMove) not before a direction is
    // pressed with no window up (this.moving, set by the page from the pads).
    if (this.uiFor > 1.2) this.pushTarget = 1;
    if (settings.camPushUntilMove) { if (!up && this.moving && this.noUiFor > 0.2) this.pushTarget = 0; }
    else if (this.noUiFor > (settings.camPushHold ?? 2.5)) this.pushTarget = 0;
    const target = this.pushTarget || 0;
    // slow ease (about two seconds), like a camera operator rather than a snap
    this.push = (this.push || 0) + (target - (this.push || 0)) * Math.min(1, dt * 1.2);
    const t = time, p = this.push * pushAmt;
    return {
      ...settings,
      tilt: settings.tilt + life * (Math.sin(t * 0.21) * 0.7 + Math.sin(t * 0.077) * 0.5) - p * 3,
      zoom: settings.zoom * (1 + p * 0.07 + life * Math.sin(t * 0.13) * 0.005),
      panY: (settings.panY || 0) + life * Math.sin(t * 0.17) * 0.8,
    };
  }

  // Auto mood: read the scene's colours (brightness, saturation, warm vs cool, greens and sky blues) and
  // blend in a grade for what it looks like: sunny outdoors, indoors, night or a cave/dungeon. Measured
  // every 12 frames over the field (window rows left out) and eased over a couple of seconds, so it
  // changes with the scene, never with a single frame. The grade adds to the user's own colour settings.
  sceneMood(settings) {
    const k = settings.autoMood || 0;
    if (k <= 0 || !this.planes) return settings;
    const now = performance.now();
    const dt = Math.min(0.2, (now - (this.moodLast || now)) / 1000);
    this.moodLast = now;
    if (!this.moodW || (this.moodFrame = (this.moodFrame || 0) + 1) % 12 === 0) {
      const P = this.planes, L = this.lines, base = 5 * CAPTURE_W * 240, ui = this.uiLines || [];
      let n = 0, lum = 0, sat = 0, warm = 0, green = 0, blue = 0;
      for (let y = 1; y <= this.visible; y += 3) {
        if ((ui[y >> 5] >>> (y & 31)) & 1) continue;
        const br = ((L[y * 16] >>> 16) & 15) / 15;
        for (let x = 1; x < CAPTURE_W; x += 3) {
          const c = P[base + y * CAPTURE_W + x];
          const r = (c & 31) / 31 * br, g = ((c >>> 5) & 31) / 31 * br, b = ((c >>> 10) & 31) / 31 * br;
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          n++; lum += r * 0.3 + g * 0.59 + b * 0.11; sat += mx - mn; warm += r - b;
          if (g > r * 1.1 && g > b * 1.1 && mx > 0.2) green++;
          if (b > r * 1.2 && b >= g && mx > 0.35) blue++;
        }
      }
      if (n > 50) {
        lum /= n; sat /= n; warm /= n; green /= n; blue /= n;
        const sm = (a, b, v) => { const q = Math.min(1, Math.max(0, (v - a) / (b - a))); return q * q * (3 - 2 * q); };
        const dark = sm(0.3, 0.12, lum);
        const night = dark * sm(0.0, -0.06, warm);          // dark and cool
        const cave = dark - night;                           // dark, not cool
        const day = (1 - dark) * sm(0.12, 0.35, green + blue * 0.8) * sm(0.12, 0.25, sat);
        const indoor = Math.max(0, 1 - dark - day);
        this.moodTarget = [day, indoor, night, cave];
      }
    }
    const t = this.moodTarget || [0, 1, 0, 0];
    const w = this.moodW ||= t.slice();
    for (let i = 0; i < 4; i++) w[i] += (t[i] - w[i]) * Math.min(1, dt * 0.8);
    const [day, indoor, night, cave] = w;
    const mix = (d, i, nt, c) => (d * day + i * indoor + nt * night + c * cave) * k;
    return {
      ...settings,
      exposure: settings.exposure + mix(0.03, 0, -0.06, -0.05),
      warmth: settings.warmth + mix(0.12, 0.08, -0.2, 0.03),
      saturation: settings.saturation + mix(0.08, 0.02, -0.15, -0.1),
      contrast: settings.contrast + mix(0.03, 0.02, 0.07, 0.08),
      vignette: Math.min(1, settings.vignette + mix(0, 0.08, 0.18, 0.22)),
      bloom: settings.bloom + mix(0.15, 0.05, 0.3, 0.15),
      lightDarken: Math.min(0.9, (settings.lightDarken ?? 0.3) * (1 + mix(-0.3, 0, 0.6, 0.5))),
    };
  }

  // Field setups (screenSetup) seen to scroll are remembered per game, so a room the player hasn't walked
  // in yet still shows in 3D when the game uses the same setup everywhere.
  setGame(key) {
    this.gameKey = key;
    let list = [];
    try { list = JSON.parse(localStorage.getItem(FIELD_KEY + key) || '[]'); } catch { /* none yet */ }
    this.fieldSigs = new Set(list);
    this.movedFrames = new Map();
    this.setupState = { prev: new Uint32Array(240 * 2) };
    this.menuScreen = false;
  }

  isMenuScreen() {
    if (!this.lines) return false;
    this.fieldSigs ||= new Set();
    this.setupState ||= { prev: new Uint32Array(240 * 2) };
    // only judge a new captured frame (a paused game redraws the same one)
    const f = this.captureFrameId;
    if (f === this.setupFrame) return this.menuScreen;
    this.setupFrame = f;
    const { sig, moved, blank } = screenSetup(this.lines, this.visible, this.uiLines, this.setupState);
    this.setupSig = sig;
    if (blank || sig < 0) return this.menuScreen;  // fades and blank frames keep the last decision
    // a setup is field after it has moved like a camera for half a second, so a menu list or a window
    // sliding in never teaches the game's menu setup as field
    this.movedFrames ||= new Map();
    if (moved && !this.fieldSigs.has(sig)) {
      const n = (this.movedFrames.get(sig) || 0) + 1;
      this.movedFrames.set(sig, n);
      if (n >= FIELD_MOVED_FRAMES) {
        this.fieldSigs.add(sig);
        if (this.gameKey) try { localStorage.setItem(FIELD_KEY + this.gameKey, JSON.stringify([...this.fieldSigs])); } catch { /* storage full */ }
      }
    }
    // nothing learned yet (a state loaded in a room that hasn't scrolled): assume field
    this.menuScreen = this.fieldSigs.size > 0 && !this.fieldSigs.has(sig);
    return this.menuScreen;
  }

  // where the original 256xH picture sits on the canvas (uv space), for classic mode and the HUD
  screenRect(settings, cw, ch) {
    const aspect = (256 * (settings.par || 8 / 7)) / this.visible;
    let w = 1, h = 1;
    if (cw / ch > aspect) w = (ch * aspect) / cw; else h = cw / aspect / ch;
    if (!settings.classic && settings.hudFit === 'canvas') { w = 1; h = 1; }
    return [0.5 - w / 2, 0.5 - h / 2, 0.5 + w / 2, 0.5 + h / 2];
  }

  blit(slice, rect, blend, shadow = 0) {
    const gl = this.gl;
    const { p, u } = this.programs.blit;
    gl.useProgram(p);
    gl.disable(gl.DEPTH_TEST);
    if (blend) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    } else {
      gl.disable(gl.BLEND);
    }
    this.bindTex(0, gl.TEXTURE_2D_ARRAY, this.slicesTex);
    gl.uniform1i(u.uSlices, 0);
    gl.uniform1i(u.uSlice, slice);
    gl.uniform4fv(u.uRect, rect);
    gl.uniform1f(u.uVisible, this.visible);
    gl.uniform1f(u.uShadow, shadow);
    gl.uniform2f(u.uTexOff, EXT.X, EXT.T);
    gl.uniform2f(u.uTexSize, EXT.W, EXT.H);
    this.fullscreen(null);
    gl.disable(gl.BLEND);
  }

  camera(settings, aspect) {
    const H = this.visible;
    const par = settings.par || 8 / 7;
    const fov = (settings.fov * Math.PI) / 180;
    const tilt = (settings.tilt * Math.PI) / 180;
    // distance at which the 256xH screen exactly fills the view vertically (before tilt)
    const fitH = Math.max(H, (256 * par) / aspect);
    const target = [128 * par, H / 2 + (settings.panY || 0), 0];
    const build = (D) => {
      const eye = add(target, [0, -D * Math.sin(tilt), -D * Math.cos(tilt)]);
      const near = Math.max(1, D * 0.05);
      const far = D + Math.abs(settings.skyZ || 1500) * 3 + 2000;
      const view = lookAt(eye, target, [0, -1, 0]);
      const proj = perspective(fov, aspect, near, far);
      return { D, eye, near, far, view, proj, viewProj: multiply(proj, view) };
    };
    // fit: grow the distance until the playfield's corners are all on screen (tilted views make
    // the near edge larger, which would otherwise crop gameplay), then apply the user's zoom
    let D = fitH / 2 / Math.tan(fov / 2);
    for (let i = 0; i < 8; i++) {
      const vp = build(D).viewProj;
      let worst = 0;
      // vertical fit only: the near edge may bleed off the sides (as in modern 2.5D remakes), but the
      // top and bottom of the playfield (where the player often is) must stay on screen
      for (const [x, y] of [[128 * par, 0], [128 * par, H]]) {
        const cy = vp[1] * x + vp[5] * y + vp[13], cw = vp[3] * x + vp[7] * y + vp[15];
        worst = Math.max(worst, Math.abs(cy / cw));
      }
      if (worst <= 0.98) break;
      D *= worst / 0.96;
    }
    D /= settings.zoom;
    const { eye, near, far, view, proj } = build(D);
    const toCam = normalize(sub(eye, target));
    // "up" for standing billboards: perpendicular to both the x axis and the view direction
    const standUp = normalize(cross(toCam, [1, 0, 0]));
    return { D, eye, target, near, far, viewProj: multiply(proj, view), proj, view, standUp, par, H };  // eslint-disable-line
  }

  // Map extension: how far past the console's picture (capture pixels: sides, top, bottom) the screen
  // shows. Rays through points along the screen's border meet each layer's plane; the farthest any
  // lands outside the picture is what the core should draw next frame (plus a little slack).
  neededExtension(settings, cam, aspect) {
    const H = this.visible, par = cam.par;
    const tan = Math.tan((settings.fov * Math.PI) / 360);
    const f = normalize(sub(cam.target, cam.eye));
    const sv = normalize(cross(f, [0, -1, 0]));
    const uv = cross(sv, f);
    const eye = cam.eye;
    const px = Math.max(0, Math.min(1, settings.parallax ?? 1));
    // the planes things are drawn on: every layer in use, the sprites
    const zs = new Set([settings.spriteZ ?? 0]);
    for (let i = 0; i < 8; i++) if (!this.drawSlices || this.drawSlices[i]) zs.add(settings.depth?.[i] ?? 0);
    let left = 0, right = 0, top = 0, bottom = 0;
    const N = 12;
    for (const z of zs) {
      // capture -> world on this plane: at(x, y, z) = o + (x * par * m, y * m) (see drawScene)
      const k = (eye[2] - z) / eye[2], sc = (cam.D + z) / cam.D, m = k + (sc - k) * px;
      const C = [128 * par, H / 2];
      const ox = (eye[0] + (0 - eye[0]) * k) * (1 - px) + (C[0] + (0 - C[0]) * sc) * px;
      const oy = (eye[1] + (0 - eye[1]) * k) * (1 - px) + (C[1] + (0 - C[1]) * sc) * px;
      for (let i = 0; i <= N; i++) {
        const t = (i / N) * 2 - 1;
        for (const [nx, ny] of [[t, -1], [t, 1], [-1, t], [1, t]]) {
          const d = add(f, add(scale(sv, nx * tan * aspect), scale(uv, ny * tan)));
          const dz = d[2];
          // a ray that never reaches the plane (looking at the horizon): as far as possible
          const hit = dz > 1e-6 ? (z - eye[2]) / dz : Infinity;
          const X = hit < 1e6 ? eye[0] + d[0] * hit : (d[0] < 0 ? -1e9 : d[0] > 0 ? 1e9 : 128 * par);
          const Y = hit < 1e6 ? eye[1] + d[1] * hit : (d[1] < 0 ? -1e9 : 1e9);
          const x = (X - ox) / (par * m), row = (Y - oy) / m + 1;
          left = Math.max(left, -x); right = Math.max(right, x - 256);
          top = Math.max(top, 1 - row); bottom = Math.max(bottom, row - (H + 1));
        }
      }
    }
    // (with soft edges the outer 40 pixels fade out: ask for them on top of what shows, so a far
    // layer, a sky band behind a mode 7 floor, isn't drawn entirely inside the fade)
    const fadeMargin = settings.extSoft !== false ? 40 : 0;
    const q = (v, max) => Math.min(max, Math.max(0, Math.ceil((v + 6 + fadeMargin) / 8) * 8));
    const want = [q(Math.max(left, right), EXT.X), q(top, EXT.T), q(bottom, EXT.B)];
    // nothing is needed when the picture already covers the screen
    if (left <= 0 && right <= 0) want[0] = 0;
    if (top <= 0) want[1] = 0;
    if (bottom <= 0) want[2] = 0;
    return want;
  }

  // ------------------------------------------------------------------ Phase A: local lights
  // Light sources from the picture itself: bright, saturated (mostly warm) pixels that stand out from
  // their surroundings, like torches, fires, lit windows and lamps. Their glow is gathered into 4x4
  // pixel cells, spread with two blur radii (a tight glow and a wide falloff) and smoothed over time,
  // giving a 64 x 60 light map in capture space that the scene shader multiplies in.
  computeLights(settings) {
    const gl = this.gl;
    const GW = 64, GH = 60, W = CAPTURE_W, H = this.visible, BW = 32, BH = 30, N = GW * GH;
    if (!this.lightTex) {
      this.lightTex = gl.createTexture();
      this.bindTex(3, gl.TEXTURE_2D, this.lightTex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, GW, GH);
      for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      // all scratch buffers live here: nothing is allocated per frame (garbage collection pauses
      // showed up as uneven movement)
      this.lb = {
        grid: new Float32Array(N * 4), block: new Float32Array(BW * BH), around: new Float32Array(BW * BH),
        flick: new Float32Array(256), fresh: new Float32Array(N * 3), a: new Float32Array(N * 3),
        b: new Float32Array(N * 3), near: new Float32Array(N * 3),
        prev: new Uint32Array(W * 240), prevScroll: new Uint32Array(240 * 4), hasPrev: false,
        anim: new Float32Array(N),  // per light cell: how much its bright pixels animate (0..1)
        // point lights for characters: emission per 16x16 area (sum, x, y, r, g, b)
        area: new Float32Array(16 * 15 * 6),
      };
      this.pointLights = new Float32Array(8 * 4);   // x, y, intensity, radius (capture pixels)
      this.pointColors = new Float32Array(8 * 3);
      this.pointCount = 0;
      this.lightAmount = 0;
      this.lightFrame = 0;
    }
    const lb = this.lb;
    // light changes slowly (it is smoothed over time anyway): refresh every other frame
    if ((this.lightFrame++ & 1) === 1) return;
    const P = this.planes, L = this.lines, base = 5 * W * 240, ui = this.uiLines;
    const { block, around, flick, fresh, grid } = lb;
    // 8x8 block mean luminance, then the mean over each block's 3x3 neighbourhood
    block.fill(0);
    for (let y = 1; y <= H; y++) {
      const br = ((L[y * 16] >>> 16) & 15) / (15 * 31 * 64), row = base + y * W, by = (y >> 3) * BW;
      for (let x = 0; x < W; x++) {
        const c = P[row + x];
        block[by + (x >> 3)] += ((c & 31) * 0.3 + ((c >>> 5) & 31) * 0.59 + ((c >>> 10) & 31) * 0.11) * br;
      }
    }
    for (let j = 0; j < BH; j++) for (let i = 0; i < BW; i++) {
      let m = 0, n = 0;
      for (let jj = Math.max(0, j - 1); jj <= Math.min(BH - 1, j + 1); jj++) for (let ii = Math.max(0, i - 1); ii <= Math.min(BW - 1, i + 1); ii++) { m += block[jj * BW + ii]; n++; }
      around[j * BW + i] = m / n;
    }
    // Flame flicker: each 16x16 area (about one torch) gets its own irregular brightness over time, a
    // mix of a few unrelated frequencies plus short random dips, so a light breathes and stutters as a
    // whole instead of waves moving across the floor.
    const flicker = settings.lightFlicker ?? 0.3, t = this.time || 0;
    for (let i = 0; i < 256; i++) {
      const h = Math.sin(i * 12.9898) * 43758.5453, r = h - Math.floor(h);
      const n = Math.sin(t * (7.1 + r * 3) + r * 40) * 0.5 + Math.sin(t * (13.3 + r * 5) + r * 17) * 0.3 + Math.sin(t * (2.3 + r) + r * 9) * 0.2;
      const dip = (t * (1.7 + r) + r * 5) % 4.0 < 0.12 ? 1 : 0;  // a brief gutter now and then
      flick[i] = Math.max(0.2, 1 + flicker * (n * 1.2 - dip * 1.5));
    }
    const smooth = (a, b, v) => { const q = Math.min(1, Math.max(0, (v - a) / (b - a))); return q * q * (3 - 2 * q); };
    // Animation: fire and torches animate, gold trim and lit walls don't. Each bright pixel is compared
    // with the same spot of the scene two frames ago (scroll undone with its layer's scroll registers);
    // light cells whose bright pixels change build up an animation score that sets how strongly they
    // light the scene and whether they flicker.
    const { prev, prevScroll, anim } = lb;
    const changed = lb.changed ??= new Float32Array(N), bright = lb.bright ??= new Float32Array(N);
    changed.fill(0); bright.fill(0);
    const wrap = (d) => ((d + 512) & 1023) - 512;
    fresh.fill(0);
    const area = lb.area;
    area.fill(0);
    let total = 0;
    for (let y = 1; y <= H; y++) {
      if ((ui[y >> 5] >>> (y & 31)) & 1) continue;
      const br = ((L[y * 16] >>> 16) & 15) / 15, row = base + y * W, by = (y >> 3) * BW;
      for (let x = 0; x < W; x++) {
        const c = P[row + x];
        if ((c >>> 24) & 1) continue;  // clipped to black
        const win = (c >>> 16) & 255;
        if (win === 4 || win === 5) continue;  // characters (sprites) aren't light sources, however bright
        const r = (c & 31) / 31 * br, g = ((c >>> 5) & 31) / 31 * br, b = ((c >>> 10) & 31) / 31 * br;
        const v = r * 0.3 + g * 0.59 + b * 0.11;
        if (v < 0.45) continue;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        let e = smooth(0.6, 0.92, mx) * smooth(0.12, 0.4, mx - mn) * smooth(0.06, 0.22, v - around[by + (x >> 3)]);
        if (e <= 0) continue;
        const cell = (y >> 2) * GW + (x >> 2);
        if (lb.hasPrev && win <= 3) {
          const sw = L[y * 16 + 3 + win], pw = prevScroll[y * 4 + win];
          const px = x + wrap((sw & 1023) - (pw & 1023)), py = y + wrap(((sw >>> 16) & 1023) - ((pw >>> 16) & 1023));
          if (px >= 0 && px < W && py >= 1 && py <= H) {
            const q = prev[py * W + px], qw = (q >>> 16) & 255;
            if (qw !== 4 && qw !== 5) {  // a sprite was there: can't tell
              bright[cell]++;
              if ((q & 0x7fff) !== (c & 0x7fff)) changed[cell]++;
            }
          }
        }
        e *= 0.15 + 0.85 * anim[cell];  // static bright paint barely lights anything
        e *= r >= b ? 1 : 0.55;  // warm light reads as light; cool glows count less
        if (flicker > 0) e *= 1 + (flick[(y >> 4) * 16 + (x >> 4)] - 1) * anim[cell];  // animated light flickers
        const gi = ((y >> 2) * GW + (x >> 2)) * 3;
        fresh[gi] += e * r; fresh[gi + 1] += e * g; fresh[gi + 2] += e * b;
        total += e;
        // point lights only from animated light (flames): static bright paint never becomes one
        const ea = e * anim[cell], ai = ((y >> 4) * 16 + (x >> 4)) * 6;
        area[ai] += ea; area[ai + 1] += ea * x; area[ai + 2] += ea * y;
        area[ai + 3] += ea * r; area[ai + 4] += ea * g; area[ai + 5] += ea * b;
      }
    }
    // update the animation scores (spread a little so a whole flame counts, slow to fade)
    for (let i = 0; i < N; i++) {
      if (bright[i] < 2) { anim[i] *= 0.97; continue; }
      const a = Math.min(1, (changed[i] / bright[i]) * 4);
      anim[i] += (a > anim[i] ? 0.25 : 0.03) * (a - anim[i]);
    }
    for (let y = 1; y <= H; y++) {
      prev.set(P.subarray(base + y * W, base + y * W + W), y * W);
      for (let k = 0; k < 4; k++) prevScroll[y * 4 + k] = L[y * 16 + 3 + k];
    }
    lb.hasPrev = true;
    // spread: separable box blur, repeated (close to a Gaussian); a tight glow and a wide falloff
    const blur = (src, dst, r, passes) => {
      let a = lb.a, b = lb.b;
      a.set(src);
      for (let p = 0; p < passes; p++) {
        for (let pass = 0; pass < 2; pass++) {
          const horiz = pass === 0, inv = 1 / (2 * r + 1);
          for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
            let s0 = 0, s1 = 0, s2 = 0;
            for (let d = -r; d <= r; d++) {
              const xx = horiz ? Math.min(GW - 1, Math.max(0, x + d)) : x, yy = horiz ? y : Math.min(GH - 1, Math.max(0, y + d));
              const k = (yy * GW + xx) * 3;
              s0 += a[k]; s1 += a[k + 1]; s2 += a[k + 2];
            }
            const o = (y * GW + x) * 3;
            b[o] = s0 * inv; b[o + 1] = s1 * inv; b[o + 2] = s2 * inv;
          }
          const tmp = a; a = b; b = tmp;
        }
      }
      dst.set(a);
    };
    blur(fresh, lb.near, 1, 2);
    blur(fresh, fresh, 4, 3);  // fresh now holds the wide falloff
    const near = lb.near;
    for (let i = 0, j = 0; i < N; i++, j += 3) {
      for (let k = 0; k < 3; k++) {
        const v = near[j + k] * 0.25 + fresh[j + k] * 1.2;
        grid[i * 4 + k] += (v - grid[i * 4 + k]) * 0.75;  // smooth over time (animated flames, scrolling)
      }
      grid[i * 4 + 3] = 1;
    }
    this.findPointLights(area);
    // a scene with real light sources gets moodier; one without stays as it was
    this.lightAmount += (smooth(3, 40, total) - this.lightAmount) * 0.2;
    this.bindTex(3, gl.TEXTURE_2D, this.lightTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, GW, GH, gl.RGBA, gl.FLOAT, grid);
  }

  // The strongest light sources as point lights, for directional light on characters: 16x16 areas whose
  // emission is a local maximum (3x3 areas around) and strong enough, at their emission centroid. The
  // emission already carries each flame's flicker, so the light on a character flickers with it.
  findPointLights(area) {
    const cand = this.lb.cand ??= [];
    cand.length = 0;
    for (let j = 0; j < 15; j++) for (let i = 0; i < 16; i++) {
      const k = (j * 16 + i) * 6, e = area[k];
      if (e < 1) continue;
      let peak = true;
      for (let jj = Math.max(0, j - 1); jj <= Math.min(14, j + 1) && peak; jj++) for (let ii = Math.max(0, i - 1); ii <= Math.min(15, i + 1); ii++) {
        const o = (jj * 16 + ii) * 6;
        if (o !== k && (area[o] > e || (area[o] === e && o < k))) { peak = false; break; }
      }
      if (!peak) continue;
      // gather the neighbours into this light so a flame split across areas counts once
      let sum = 0, sx = 0, sy = 0, r = 0, g = 0, b = 0;
      for (let jj = Math.max(0, j - 1); jj <= Math.min(14, j + 1); jj++) for (let ii = Math.max(0, i - 1); ii <= Math.min(15, i + 1); ii++) {
        const o = (jj * 16 + ii) * 6;
        sum += area[o]; sx += area[o + 1]; sy += area[o + 2]; r += area[o + 3]; g += area[o + 4]; b += area[o + 5];
      }
      if (sum >= 2.5) cand.push([sum, sx / sum, sy / sum, r / sum, g / sum, b / sum]);
    }
    cand.sort((a, b) => b[0] - a[0]);
    const n = Math.min(8, cand.length), P = this.pointLights, C = this.pointColors;
    for (let i = 0; i < n; i++) {
      const [sum, x, y, r, g, b] = cand[i], m = Math.max(r, g, b, 1e-3);
      P.set([x, y, Math.min(1.5, 0.5 + sum / 8), 28 + Math.min(40, sum * 2)], i * 4);
      C.set([r / m, g / m, b / m], i * 3);
    }
    this.pointCount = n;
  }

  // ------------------------------------------------------------------ scene
  drawScene(settings, cam) {
    const gl = this.gl;
    // create helper textures before binding units (creating one binds it on the active unit)
    if (!this.shadowTex) {
      this.shadowMask = new Uint8Array(CAPTURE_W * CAPTURE_H);
      this.shadowScratch = new Uint16Array(CAPTURE_W * CAPTURE_H);
      this.shadowTex = this.texture(CAPTURE_W, CAPTURE_H, gl.R8, gl.RED, gl.UNSIGNED_BYTE, gl.LINEAR);
    }
    // neutral float texture for when lights are off (an integer texture on the float sampler fails)
    this.noLightTex ??= this.texture(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);

    const T = this.targets;
    const { p, u } = this.programs.scene;
    gl.bindFramebuffer(gl.FRAMEBUFFER, T.scene.fb);
    gl.viewport(0, 0, T.w, T.h);
    gl.clearColor(0, 0, 0, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(p);
    gl.bindVertexArray(this.quadVao);
    this.bindTex(0, gl.TEXTURE_2D_ARRAY, this.slicesTex);
    this.bindTex(1, gl.TEXTURE_2D, this.linesTex);
    const level = this.hiLevel;
    this.bindTex(2, gl.TEXTURE_2D_ARRAY, level ? level.tex : this.slicesTex);
    gl.uniform1i(u.uSoft, this.pixelSoft ? 1 : 0);
    gl.uniform1i(u.uSlices, 0);
    gl.uniform1i(u.uLines, 1);
    gl.uniform1i(u.uHi, 2);
    gl.uniform1i(u.uUpscale, level ? level.scale : 1);
    gl.uniform2f(u.uTexOff, EXT.X, EXT.T);
    gl.uniform2f(u.uTexSize, EXT.W, EXT.H);
    const E = this.ext;
    gl.uniform4i(u.uLineRows, E.first, E.last, E.top ? 1 : 0, E.bottom ? 1 : 0);
    gl.uniformMatrix4fv(u.uViewProj, false, cam.viewProj);
    gl.uniform3fv(u.uCamPos, cam.eye);
    gl.uniform1f(u.uFocusDist, cam.D);
    gl.uniform1f(u.uHaze, settings.haze * 0.002);
    gl.uniform1f(u.uLight, 1.0);
    // character shadow mask: always bound to its own unit (a sampler left on unit 0 would clash with
    // the slice array there and every draw would fail)
    this.bindTex(4, gl.TEXTURE_2D, this.shadowTex);
    gl.uniform1i(u.uShadowMask, 4);
    // Phase A: lights and shadows from raised tiles
    const lightOn = (settings.lights || 0) > 0 && !!this.planes;
    if (lightOn) this.computeLights(settings);
    this.bindTex(3, gl.TEXTURE_2D, lightOn ? this.lightTex : this.noLightTex);
    gl.uniform1i(u.uLightMap, 3);
    gl.uniform1f(u.uLightGain, lightOn ? settings.lights : 0);
    gl.uniform1f(u.uAmbient, lightOn ? 1 - (settings.lightDarken ?? 0.3) * this.lightAmount : 1);
    gl.uniform1f(u.uFlicker, 0);
    gl.uniform1f(u.uRim, lightOn ? settings.lightRim ?? 0.8 : 0);
    gl.uniform1i(u.uPointCount, lightOn ? this.pointCount || 0 : 0);
    if (lightOn && this.pointLights) {
      gl.uniform4fv(u['uPoint[0]'], this.pointLights);
      gl.uniform3fv(u['uPointColor[0]'], this.pointColors);
    }  // flicker now happens per light in computeLights
    gl.uniform1f(u.uTime, this.time || 0);
    const sun = ((settings.sunAngle ?? 135) * Math.PI) / 180;
    const sunDir = [Math.cos(sun), Math.sin(sun)];
    const cast = settings.castShadow || 0;
    gl.uniform1f(u.uCastStrength, cast);
    gl.uniform2f(u.uCastOff, sunDir[0] * 7, sunDir[1] * 7);
    // raised tiles (BG1 / BG2 high priority) shadow the low tiles and the sprites
    const casters = (1 << 1) | (1 << 3);
    // ambient occlusion: the floor darkens softly where raised tiles (walls, cliffs, furniture) meet it
    const ao = settings.ao || 0;
    gl.uniform1f(u.uAO, ao);
    // sprites only take the sun shadow: occlusion would darken characters standing next to a wall
    const castMaskFor = (slice) => ((cast > 0 || (ao > 0 && slice !== SLICE.OBJ)) && (slice === 0 || slice === 2 || slice === SLICE.OBJ) ? casters : 0);
    gl.uniform1i(u.uCastMask, 0);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const H = this.visible;
    const par = cam.par;
    const C = [128 * par, H / 2];
    const hazeColor = this.hazeColor(settings);
    gl.uniform3fv(u.uHazeColor, hazeColor);
    // everything the core drew: the console's picture plus the map extension around it (rows r0..r1-1;
    // world y = row - 1). Past it the screen stays black.
    const clampRect = [E.x0 + 0.5, E.r0 + 0.5, E.x1 - 0.5, E.r1 - 0.5];

    const items = [];
    // sky
    items.push({ kind: 'sky', z: settings.skyZ });
    // BG slices
    for (let s = 0; s < 8; s++) {
      if (settings.hidden?.[s]) continue;
      if (this.drawSlices && !this.drawSlices[s]) continue;  // nothing on this layer this frame
      items.push({ kind: 'slice', slice: s, z: settings.depth[s], extrude: settings.extrude[s] || 0 });
    }
    // sprites
    const ui = this.uiLines;
    const inUi = (y) => ((ui[y >> 5] >>> (y & 31)) & 1) === 1;
    const groups = buildGroups(this.sprites, this.planes, H).filter((g) => !inUi(Math.min(239, (g.y0 + g.y1) >> 1)));
    placeGroups(groups, this.planes, this.lines, settings.depth, settings.spriteZ);
    this.stats.groups = groups.length;
    const groundSlices = settings.groundSlices || [0, 1];
    // Default: the sprite layer is one plane drawn exactly where the hardware drew it (pixels the
    // original frame hid are already dropped by the decoder), so nothing can jump when sprites
    // overlap. Standing billboards are an opt-in experiment: grouping overlapping sprites moves
    // their pivot, which makes characters pop when they touch other sprites.
    if (!settings.spriteStand && (!this.drawSlices || this.drawSlices[8])) items.push({ kind: 'objLayer', z: -Infinity });
    // top-down character shadows: one mask in capture space drawn on the sprite plane (see buildShadowMask)
    const maskShadows = settings.view === 'topdown' && settings.shadow > 0;
    if (maskShadows) {
      const len = settings.shadowLength ?? 0.55;
      buildShadowMask(this.planes, this.lines, H, ui, settings.depth, [sunDir[0] * len, sunDir[1] * len],
        settings.shadowStyle === 'silhouette' ? 'silhouette' : 'blob', this.shadowMask, this.shadowScratch);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      this.bindTex(4, gl.TEXTURE_2D, this.shadowTex);  // its own unit: a plain bind would replace the light map
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CAPTURE_W, CAPTURE_H, gl.RED, gl.UNSIGNED_BYTE, this.shadowMask);
      if (!this.drawSlices || this.drawSlices[8]) items.push({ kind: 'shadowMask', z: -1e9 });  // after every layer, just before the sprites
    }
    for (const g of groups) {
      if (settings.spriteStand) items.push({ kind: 'sprite', group: g, z: g.z - 0.01 });
      if (settings.shadow > 0 && !g.occluded && !maskShadows) {
        {
          const gy = findGround(g, this.planes, groundSlices, H);
          if (gy > 0) items.push({ kind: 'shadow', group: g, z: g.z + 0.5, groundY: gy - 1, flat: false, drop: gy - g.y1 });
        }
      }
    }
    items.sort((a, b) => b.z - a.z);

    const scaleFor = (z) => (cam.D + z) / cam.D;
    // Where a layer at depth z goes. parallax 1: straight back along z (layers at different depths
    // slide apart under tilt, which opens gaps between raised tiles and the ground). parallax 0:
    // along the line of sight from the camera, so every pixel stays exactly where the game drew it
    // whatever the tilt, and depth only shows in blur, haze, lighting and sorting. In between: a
    // little parallax. Positions are linear in z, so extrusion copies can step with one vector.
    const px = Math.max(0, Math.min(1, settings.parallax ?? 1));
    const eye = cam.eye;
    const kFor = (z) => (eye[2] - z) / eye[2];
    const sizeAt = (z) => kFor(z) + (scaleFor(z) - kFor(z)) * px;
    const at = (x, y, z) => {  // x, y in capture pixels on the ground (x before aspect correction)
      const gx = x * par, k = kFor(z), s = scaleFor(z);
      const reg = [eye[0] + (gx - eye[0]) * k, eye[1] + (y - eye[1]) * k, eye[2] + (0 - eye[2]) * k];
      const old = [C[0] + (gx - C[0]) * s, C[1] + (y - C[1]) * s, z];
      return [reg[0] + (old[0] - reg[0]) * px, reg[1] + (old[1] - reg[1]) * px, reg[2] + (old[2] - reg[2]) * px];
    };
    const setQuad = (origin, ax, ay, uv, step = [0, 0, 0], axisStep = 0) => {
      gl.uniform1f(u.uAxisStep, axisStep);
      gl.uniform3fv(u.uOrigin, origin);
      gl.uniform3fv(u.uAxisX, ax);
      gl.uniform3fv(u.uAxisY, ay);
      gl.uniform3fv(u.uStep, step);
      gl.uniform4fv(u.uUvRect, uv);
    };
    // a quad over the whole drawn rect at depth z
    const fullQuad = (z) => {
      const s = sizeAt(z);
      setQuad(at(E.x0, E.r0 - 1, z), [(E.x1 - E.x0) * par * s, 0, 0], [0, (E.r1 - E.r0) * s, 0], [E.x0, E.r0, E.x1, E.r1]);
    };

    for (const it of items) {
      if (it.kind === 'sky') {
        // the backdrop, where the picture shows it (see SCENE_FS): never a band of colour past the map
        let zf = -Infinity;
        for (const o of items) if (o.kind === 'slice') zf = Math.max(zf, o.z);
        if (zf === -Infinity) zf = 0;
        const o0 = at(0, 0, zf);
        gl.uniform4f(u.uSkyMap, zf, o0[0], o0[1], sizeAt(zf));
        gl.uniform1f(u.uPar, par);
        gl.uniform1i(u.uMode, 1);
        gl.uniform1f(u.uAlpha, 1);
        gl.uniform4fv(u.uClampRect, clampRect);
        gl.depthMask(true);
        fullQuad(it.z);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
      } else if (it.kind === 'slice') {
        const s = sizeAt(it.z);
        const x0 = E.x0, x1 = E.x1, y0 = E.r0 - 1, y1 = E.r1 - 1;
        const origin = at(x0, y0, it.z);
        const ax = [(x1 - x0) * par * s, 0, 0];
        const ay = [0, (y1 - y0) * s, 0];
        const copies = it.extrude > 0 ? Math.max(2, Math.min(160, Math.round(it.extrude * (settings.extrudeDensity || 1)))) : 1;
        const dz = copies > 1 ? it.extrude / (copies - 1) : 0;
        gl.uniform1i(u.uMode, 0);
        gl.uniform1i(u.uSlice, it.slice);
        gl.uniform1i(u.uCastMask, castMaskFor(it.slice));
        gl.uniform1f(u.uAlpha, 1);
        gl.uniform1f(u.uInstances, copies);
        gl.uniform1f(u.uShadeStep, settings.extrudeShade ?? 0.45);
        gl.uniform4fv(u.uClampRect, clampRect);
        gl.depthMask(true);
        // each copy is placed and sized for its own depth, so the copies stay registered with each
        // other (unsized copies drifted apart across the screen: "off-centre copies")
        setQuad(origin, ax, ay, [x0, 1 + y0, x1, 1 + y1], sub(at(x0, y0, it.z + dz), origin), sizeAt(it.z + dz) / s - 1);
        // draw back copies first so translucent front pixels blend over the slab
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, copies);
      } else if (it.kind === 'shadowMask') {
        // drawn on the sprite plane, exactly where the sprites go, so shadows stay on their feet
        const z = settings.spriteZ ?? 0;
        const s = sizeAt(z);
        gl.uniform1i(u.uMode, 4);
        gl.uniform1f(u.uAlpha, Math.min(0.85, settings.shadow * 1.2));
        gl.uniform4fv(u.uClampRect, [0.5, 1.5, 255.5, H + 0.5]);
        gl.depthMask(false);
        gl.depthFunc(gl.ALWAYS);  // what the shadow may fall on was decided against the original frame
        setQuad(at(0, 0, z), [256 * par * s, 0, 0], [0, H * s, 0], [0, 1, 256, 1 + H]);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);
      } else if (it.kind === 'objLayer') {
        const z = settings.spriteZ ?? 0;
        const s = sizeAt(z);
        gl.uniform1i(u.uMode, 0);
        gl.uniform1i(u.uSlice, SLICE.OBJ);
        gl.uniform1i(u.uCastMask, castMaskFor(SLICE.OBJ));
        gl.uniform1f(u.uAlpha, 1);
        gl.uniform1f(u.uInstances, 1);
        gl.uniform4fv(u.uClampRect, clampRect);
        // characters pick up the lights more gently than the floor and walls
        gl.uniform1f(u.uLightGain, lightOn ? settings.lights * (settings.spriteLight ?? 0.4) : 0);
        gl.depthMask(true);
        gl.depthFunc(gl.ALWAYS);  // visibility was already resolved against the original frame
        fullQuad(z);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
        gl.depthFunc(gl.LEQUAL);
        gl.uniform1f(u.uLightGain, lightOn ? settings.lights : 0);
      } else if (it.kind === 'sprite') {
        const g = it.group;
        const s = sizeAt(it.z);
        const h = (g.y1 - g.y0) * s;
        // sprites the game tucks behind background tiles (blankets, doorways, tall grass) stay flat
        const up = settings.spriteStand && !g.occluded ? cam.standUp : [0, -1, 0];
        const bottom = at(g.x0, g.y1 - 1, it.z);
        const gx0 = bottom[0], gx1 = gx0 + (g.x1 - g.x0) * par * s;
        // the quad's y axis runs downwards in texture space, so start at the top
        const top = add(bottom, scale(up, h));
        gl.uniform1i(u.uMode, 0);
        gl.uniform1i(u.uSlice, SLICE.OBJ);
        gl.uniform1f(u.uAlpha, 1);
        gl.uniform1f(u.uInstances, 1);
        gl.uniform4fv(u.uClampRect, [g.x0 + 0.5, g.y0 + 0.5, g.x1 - 0.5, g.y1 - 0.5]);
        gl.depthMask(true);
        setQuad(top, [gx1 - gx0, 0, 0], scale(up, -h), [g.x0, g.y0, g.x1, g.y1]);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
      } else if (it.kind === 'shadow') {
        const g = it.group;
        const width = (g.x1 - g.x0) * par * 0.9;
        const cx = ((g.x0 + g.x1) / 2) * par;
        const fade = it.flat ? 1 : Math.max(0, 1 - (it.drop || 0) / 64);
        if (fade <= 0) continue;
        gl.uniform1i(u.uMode, 2);
        gl.uniform1f(u.uAlpha, settings.shadow * fade);
        gl.depthMask(false);
        if (it.flat) {
          // lying on the ground plane
          const depth = Math.max(4, width * 0.35), m = sizeAt(it.z - 0.2);
          setQuad(at((cx - width / 2) / par, it.groundY - depth / 2, it.z - 0.2), [width * m, 0, 0], [0, depth * m, 0], [0, 0, 1, 1]);
        } else {
          // lying on top of the extruded ground: spans x and z at the surface height
          const depth = Math.max(6, (settings.extrude[groundSlices[0]] || 16) * 0.8);
          setQuad([cx - width / 2, it.groundY - 0.3, it.z - depth * 0.15], [width, 0, 0], [0, 0, depth], [0, 0, 1, 1]);
        }
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
      }
    }
    // colour math against the sub screen (lighting, fog, water, shadows): add / subtract overlays
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.uniform1i(u.uMode, 0);
    gl.uniform1f(u.uAlpha, 1);
    gl.uniform1f(u.uInstances, 1);
    gl.uniform1f(u.uHaze, 0);
    gl.uniform4fv(u.uClampRect, clampRect);
    fullQuad(settings.subOverlayZ ?? 0);
    // with translucent effects baked into their layers these overlays are empty: skip two full-screen passes
    for (const [slice, eq] of settings.mathBake ? [] : [[SLICE.SUB_ADD, gl.FUNC_ADD], [SLICE.SUB_SUB, gl.FUNC_REVERSE_SUBTRACT]]) {
      gl.blendEquation(eq);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.uniform1i(u.uSlice, slice);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
    }
    gl.blendEquation(gl.FUNC_ADD);
    this.drawParticles(settings, cam, at, sizeAt);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  // embers from flames and dust motes (see particles.js), in the field's pixel space, drawn additively
  // with depth testing so walls in front hide them; bright embers catch the bloom
  drawParticles(settings, cam, at, sizeAt) {
    const gl = this.gl, amount = settings.particles || 0, P = this.particles;
    const now = performance.now();
    const dt = Math.min(0.1, (now - (this.partLast || now)) / 1000);
    this.partLast = now;
    if (amount <= 0 || !this.lines) { if (P.count) { P.reset(); P.count = 0; } return; }
    const mid = Math.max(1, this.visible >> 1), w = this.lines[mid * 16 + 3];
    const grid = this.lb?.grid, lightsOn = (settings.lights || 0) > 0;
    const lightAt = (x, y) => {
      if (!grid || !lightsOn) return 0;
      const i = (Math.min(59, Math.max(0, y >> 2)) * 64 + Math.min(63, Math.max(0, x >> 2))) * 4;
      return (grid[i] + grid[i + 1] + grid[i + 2]) / 3;
    };
    P.update(dt, amount, this.pointLights || [], this.pointColors || [], lightsOn ? this.pointCount || 0 : 0,
      [w & 1023, (w >>> 16) & 1023], lightAt, this.visible);
    const n = P.build(amount);
    if (!n) return;
    const src = P.out, dst = this.particleWorld, z0 = settings.spriteZ ?? 0, par = cam.par;
    for (let i = 0; i < n; i++) {
      const q = i * PARTICLE_STRIDE, z = z0 + src[q + 2];
      const pos = at(src[q], src[q + 1] - 1, z);
      dst[q] = pos[0]; dst[q + 1] = pos[1]; dst[q + 2] = pos[2]; dst[q + 3] = src[q + 3] * par * sizeAt(z) * 2;
      dst[q + 4] = src[q + 4]; dst[q + 5] = src[q + 5]; dst[q + 6] = src[q + 6]; dst[q + 7] = 1;
    }
    const { p, u } = this.programs.particle;
    gl.useProgram(p);
    gl.uniformMatrix4fv(u.uViewProj, false, cam.viewProj);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.bindVertexArray(this.particleVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, dst, 0, n * PARTICLE_STRIDE);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    gl.bindVertexArray(this.quadVao);
    gl.disable(gl.DEPTH_TEST);
  }

  hazeColor(settings) {
    // haze picks up the sky color near the horizon (middle line backdrop)
    const y = Math.floor(this.visible * 0.6);
    const c = this.lines ? this.lines[y * 16] & 0x7fff : 0;
    const lin = (v) => Math.pow(v / 31, 2.2);
    const sky = [lin(c & 31), lin((c >> 5) & 31), lin((c >> 10) & 31)];
    const tint = settings.hazeTint || [0.75, 0.82, 0.95];
    return [0, 1, 2].map((i) => sky[i] * 0.6 + tint[i] * 0.25);
  }

  // ------------------------------------------------------------------ post processing
  post(settings, cam, time) {
    const gl = this.gl;
    const T = this.targets;
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    // bloom: bright pass, then downsample chain and additive upsample
    {
      const { p, u } = this.programs.bright;
      gl.useProgram(p);
      this.bindTex(0, gl.TEXTURE_2D, T.scene.tex);
      gl.uniform1i(u.uScene, 0);
      gl.uniform1f(u.uThreshold, settings.bloomThreshold);
      gl.uniform2f(u.uTexel, 1 / T.w, 1 / T.h);
      this.fullscreen(T.bloom[0]);
    }
    {
      const { p, u } = this.programs.down;
      gl.useProgram(p);
      gl.uniform1i(u.uSrc, 0);
      for (let i = 1; i < BLOOM_LEVELS; i++) {
        this.bindTex(0, gl.TEXTURE_2D, T.bloom[i - 1].tex);
        gl.uniform2f(u.uTexel, 1 / T.bloom[i - 1].w, 1 / T.bloom[i - 1].h);
        this.fullscreen(T.bloom[i]);
      }
    }
    {
      const { p, u } = this.programs.up;
      gl.useProgram(p);
      gl.uniform1i(u.uSrc, 0);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      for (let i = BLOOM_LEVELS - 1; i > 0; i--) {
        this.bindTex(0, gl.TEXTURE_2D, T.bloom[i].tex);
        gl.uniform2f(u.uTexel, 1 / T.bloom[i].w, 1 / T.bloom[i].h);
        this.fullscreen(T.bloom[i - 1]);
      }
      gl.disable(gl.BLEND);
    }

    // depth of field
    {
      const { p, u } = this.programs.dof;
      gl.useProgram(p);
      this.bindTex(0, gl.TEXTURE_2D, T.scene.tex);
      this.bindTex(1, gl.TEXTURE_2D, T.depth);
      gl.uniform1i(u.uScene, 0);
      gl.uniform1i(u.uDepth, 1);
      gl.uniform2f(u.uTexel, 1 / T.w, 1 / T.h);
      gl.uniform1f(u.uNear, cam.near);
      gl.uniform1f(u.uFar, cam.far);
      gl.uniform1f(u.uFocusDist, cam.D + (settings.focusZ || 0));
      gl.uniform1f(u.uFocusRange, settings.focusRange);
      gl.uniform1f(u.uMaxRadius, (settings.dofMaxRadius || 10) * (T.h / 720));
      gl.uniform1f(u.uAmount, settings.dof);
      gl.uniform1i(u.uTaps, settings.dofTaps || 32);
      this.fullscreen(T.dof);
    }

    // light shafts
    if (settings.shafts > 0) {
      const { p, u } = this.programs.shafts;
      gl.useProgram(p);
      this.bindTex(0, gl.TEXTURE_2D, T.scene.tex);
      this.bindTex(1, gl.TEXTURE_2D, T.depth);
      gl.uniform1i(u.uScene, 0);
      gl.uniform1i(u.uDepth, 1);
      gl.uniform2f(u.uLight, settings.lightX ?? 0.78, settings.lightY ?? 1.15);
      gl.uniform1f(u.uSkyDepth, this.depthAt(cam, cam.D + (settings.skyZ || 1500) * 0.8));
      this.fullscreen(T.shafts);
    }

    // final composite
    {
      const { p, u } = this.programs.final;
      gl.useProgram(p);
      this.bindTex(0, gl.TEXTURE_2D, T.dof.tex);
      this.bindTex(1, gl.TEXTURE_2D, T.bloom[0].tex);
      this.bindTex(2, gl.TEXTURE_2D, T.shafts.tex);
      gl.uniform1i(u.uColor, 0);
      gl.uniform1i(u.uBloom, 1);
      gl.uniform1i(u.uShafts, 2);
      gl.uniform1f(u.uBloomStrength, settings.bloom / BLOOM_LEVELS);
      gl.uniform1f(u.uShaftStrength, settings.shafts);
      gl.uniform1f(u.uExposure, settings.exposure);
      gl.uniform1f(u.uSaturation, settings.saturation);
      gl.uniform1f(u.uContrast, settings.contrast);
      gl.uniform1f(u.uWarmth, settings.warmth);
      gl.uniform1f(u.uVignette, settings.vignette);
      gl.uniform1f(u.uGrain, settings.grain);
      gl.uniform1f(u.uTime, time % 1000);
      // Fill screen: where the playfield's corners land on screen (it lies in the z = 0 plane)
      // (not while the map extension fills the screen with the real scene)
      const fill = this.ext.on || this.wantExtend[0] + this.wantExtend[1] + this.wantExtend[2] > 0 ? 0 : Math.max(0, Math.min(1, settings.fill || 0));
      gl.uniform1f(u.uFill, Math.abs(settings.tilt) > 0.5 ? fill : 0);
      if (fill > 0) {
        const vp = cam.viewProj, W = 256 * cam.par, Hh = cam.H;
        const uvOf = (x, y) => {
          const cx = vp[0] * x + vp[4] * y + vp[12], cy = vp[1] * x + vp[5] * y + vp[13], cw = vp[3] * x + vp[7] * y + vp[15];
          return [(cx / cw) * 0.5 + 0.5, (cy / cw) * 0.5 + 0.5];
        };
        const [tl, tr, bl, br] = [uvOf(0, 0), uvOf(W, 0), uvOf(0, Hh), uvOf(W, Hh)];
        gl.uniform4f(u.uEdgeX, bl[0], tl[0], br[0], tr[0]);
        gl.uniform2f(u.uEdgeY, bl[1], tl[1] === bl[1] ? bl[1] + 1 : tl[1]);
      }
      this.fullscreen(null);
    }
  }

  // window-space depth value of a point at the given distance straight ahead
  depthAt(cam, dist) {
    const n = cam.near, f = cam.far;
    const zNdc = ((f + n) / (f - n)) - (2 * f * n) / ((f - n) * dist);
    return zNdc * 0.5 + 0.5;
  }

  // Reads the canvas back (for screenshots).
  snapshot() {
    return this.canvas.toDataURL('image/png');
  }
}
