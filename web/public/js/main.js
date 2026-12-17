import { Emulator, romTitle, Pad, CORE } from './emulator.js';
import { Audio } from './audio.js';
import { Input, MENU_BUTTON } from './input.js';
import { ControllersScreen, keyName } from './controllers.js';
import { ListOverlay, formatSize } from './ui.js';
import { DioramaRenderer } from './renderer/diorama.js';
import { settingsFor, applyGameType, GAME_TYPES, GAME_TYPE_ORDER, PIXEL_FILTERS, PIXEL_FILTER_ORDER, applyPreset, applyLook, resolveLook, migrateSettings, PRESETS, GEOMETRY_KEYS, LOOKS, LOOK_ORDER, LOOK_KEYS } from './profiles.js';
import { FILTERS, planRuns } from './renderer/pixelfilters.js';
import { dominantMode, viewEvidence, detectUiLines, translucentLayers } from './renderer/scene.js';
import { extractRom } from './zip.js';
import * as storage from './storage.js';
import { buildPanel } from './panel.js';
import { TouchControls, TOUCH_MODES, TOUCH_SIZES, TOUCH_OPACITY } from './touch.js';

const $ = (sel) => document.querySelector(sel);
const BUILD = document.querySelector('meta[name="overscanned-build"]')?.content || 'dev';   // set by the server (page build tag)
const canvas = $('#screen');
const toastEl = $('#toast');
const stage = $('#stage');

let emu = null;
let renderer = null;
const audio = new Audio();
const input = new Input();
const touch = new TouchControls(stage);
input.touch = touch;
touch.onChange = () => fitCanvas();
// the start screen's key table shows the keyboard layout in use (it can be changed under Controllers)
function showKeys() {
  for (const td of document.querySelectorAll('td[data-keys]')) {
    const buttons = td.dataset.keys.split(',').map(Number);
    if (buttons.length === 4) { if (buttons.some((b) => input.keysFor(b)[0] !== DIR_KEYS[b])) td.textContent = buttons.map((b) => input.keysFor(b).map(keyName)[0] || '–').join(' '); else td.textContent = 'Arrow keys'; continue; }
    td.textContent = buttons.map((b) => input.keysFor(b).map(keyName).join(', ') || '–').join(' / ');
  }
}
const DIR_KEYS = { 4: 'ArrowUp', 5: 'ArrowDown', 6: 'ArrowLeft', 7: 'ArrowRight' };
showKeys();

const state = {
  title: '',
  romKey: '',
  settings: settingsFor(''),
  paused: false,
  running: false,
  lastSram: null,
  frames: 0,
  fpsShown: 0,
  emuMs: 0,
  lateFrames: 0,
  refreshMs: 16.7, // measured display refresh interval   // display refreshes that took over 1.5 frames (visible hitches)
  renderMs: 0,
  slot: 1,
  source: null,  // how the current game was loaded, for 'continue'
};

function toast(msg, ms = 1800) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => toastEl.classList.remove('show'), ms);
}

function hash(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 7) h = Math.imul(h ^ bytes[i], 16777619);
  return (h >>> 0).toString(16) + '-' + bytes.length.toString(16);
}

// ------------------------------------------------------------------ settings
const settingsKey = () => `settings:${state.romKey || 'none'}`;

function saveGameSettings() {
  // the title makes the saved file recognisable when reading settings back on the server
  storage.saveGameSettings(settingsKey(), { ...state.settings, title: state.title });
}

function setSettings(next, persist = true) {
  state.settings = next;
  if (persist) saveGameSettings();
  syncButtons();
  panel?.refresh(state.settings);
}

// keeps the canvas at the chosen aspect ratio inside the stage
// (in portrait with on-screen controls, the game sits above them)
function fitCanvas() {
  const stageRect = stage.getBoundingClientRect();
  const reserved = touch?.reservedBottom() || 0;
  const availH = Math.max(1, stageRect.height - reserved);
  const wide = state.settings.aspect === 'wide' && !state.settings.classic;
  const aspect = wide ? Math.max(4 / 3, stageRect.width / availH) : 4 / 3;   // never taller than the console picture
  let w = stageRect.width, h = w / aspect;
  if (h > availH) { h = availH; w = h * aspect; }
  canvas.style.width = `${Math.floor(w)}px`;
  canvas.style.height = `${Math.floor(h)}px`;
  canvas.style.left = `${Math.floor((stageRect.width - w) / 2)}px`;
  canvas.style.top = `${Math.floor((availH - h) / 2)}px`;
}
window.addEventListener('resize', () => fitCanvas());

function syncButtons() {
  fitCanvas();
  $('#mode-hd').setAttribute('aria-pressed', String(!state.settings.classic));
  $('#mode-classic').setAttribute('aria-pressed', String(!!state.settings.classic));
  for (const b of document.querySelectorAll('[data-preset]')) {
    b.classList.toggle('active', b.dataset.preset === state.settings.view);
  }
}

const panel = buildPanel($('#panel-body'), () => state.settings, (patch) => {
  if (patch.look) return setLook(patch.look);
  if (patch.gameType) return setGameType(patch.gameType);
  // moving a look slider by hand turns the look into a custom one
  if (Object.keys(patch).some((k) => LOOK_KEYS.includes(k))) patch = { ...patch, look: 'custom' };
  setSettings({ ...state.settings, ...patch });
});

// ------------------------------------------------------------------ loading
// Save state keys name the core (a state only loads in the core that made it); battery saves don't.
const stateKey = (slot) => `state:${state.romKey}:${CORE}:${slot}`;

async function ensureCore() {
  if (emu) return emu;
  toast('Loading the emulator…', 4000);
  emu = await Emulator.create();
  if (renderer) return emu;
  try {
    renderer = new DioramaRenderer(canvas);
    if (!renderer.softwareGpu && /intel|mesa|apu|radeon\(tm\) graphics|vega \d+ graphics/i.test(renderer.gpuName) && !/nvidia|geforce|rtx|radeon rx/i.test(renderer.gpuName)) {
      toast(`Integrated graphics (${renderer.gpuName.slice(0, 60)}): for smooth play use Settings > Quality > Light graphics.`, 9000);
    }
    if (renderer.softwareGpu) toast(`The browser is drawing without the graphics card (${renderer.gpuName}): expect stutter. Enable hardware acceleration in the browser.`, 10000);
  } catch (e) {
    console.error(e);
    toast('WebGL2 unavailable: HD view disabled, showing classic view.', 5000);
  }
  return emu;
}

async function loadRom(name, bytes, source = null) {
  try {
    if (/\.zip$/i.test(name)) ({ name, bytes } = await extractRom(bytes));
    await ensureCore();
    audio.start().catch(() => {});  // never block loading on audio
    await persistSram();
    if (!emu.load(name, bytes)) {
      toast('That file could not be loaded as a SNES game.', 4000);
      return;
    }
    state.title = romTitle(bytes) || name;
    state.romKey = `${state.title}:${hash(bytes)}`;
    renderer?.setGame?.(state.romKey);
    const profileDefaults = settingsFor(state.title);
    state.settings = migrateSettings(await storage.loadGameSettings(settingsKey(), profileDefaults));
    // settings saved by an older version may carry defaults that were since changed: start fresh
    if (state.settings.settingsVersion !== profileDefaults.settingsVersion) state.settings = { ...profileDefaults };
    auto.score = 0; auto.view = null; auto.blended = null; auto.memo = {}; auto.frame = 0; auto.unlockUntil = 240;
    state.profileDefaults = profileDefaults;
    const sram = await storage.get(`sram:${state.romKey}`);
    if (sram) {
      emu.restoreSram(sram);
      emu.reset();
    }
    state.lastSram = emu.sram();
    // pick up where you left off: the most recent save state of this game
    state.resumedSlot = 0;
    if (state.settings.resumeState !== false && state.settings.lastStateSlot) {
      state.slot = state.settings.lastStateSlot;
      const saved = await storage.get(stateKey(state.slot));
      if (saved && emu.loadState(saved)) { state.resumedSlot = state.slot; renderer?.resetField(); }
    }
    audio.flush();
    $('#drop').hidden = true;
    menu.hide();
    state.source = source;
    if (source) storage.setPref('lastGame', { ...source, title: romTitle(bytes) || name });
    $('#title').textContent = `${state.title}${state.settings.profileName ? ' · profile: ' + state.settings.profileName : ' · default profile'}`;
    syncButtons();
    panel.refresh(state.settings);
    state.paused = false;
    start();
    if (state.resumedSlot) toast(`Resumed ${state.title} from save state slot ${state.resumedSlot} (menu → Reset game to start over)`, 4000);
    else toast(`Loaded ${state.title}`);
  } catch (e) {
    console.error(e);
    toast('Error: ' + e.message, 5000);
  }
}

async function persistSram() {
  if (!emu?.loaded || !state.romKey) return;
  const now = emu.sram();
  if (!now) return;
  const prev = state.lastSram;
  let changed = !prev || prev.length !== now.length;
  if (!changed) for (let i = 0; i < now.length; i++) if (now[i] !== prev[i]) { changed = true; break; }
  if (changed) {
    state.lastSram = now;
    await storage.put(`sram:${state.romKey}`, now);
  }
}
setInterval(persistSram, 4000);
window.addEventListener('pagehide', persistSram);

// ------------------------------------------------------------------ main loop
let last = 0;
let acc = 0;
// Keep the screen (and laptop) awake while a game is open and visible: Screen Wake Lock API, which
// needs a secure page (https or localhost); the lock is released when the tab is hidden and taken
// again when it comes back.
let wakeLock = null;
async function keepAwake() {
  if (!('wakeLock' in navigator) || wakeLock || document.visibilityState !== 'visible' || !emu?.loaded) return;
  if (state.settings?.keepAwake === false) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* not allowed here (plain http) */ }
}
document.addEventListener('visibilitychange', keepAwake);
setInterval(keepAwake, 5000);

function start() {
  if (state.running) return;
  state.running = true;
  last = performance.now();
  requestAnimationFrame(loop);
}

const s0 = () => state.settings || {};
function loop(now) {
  if (!state.running) return;
  requestAnimationFrame(loop);
  const dt = Math.min(100, now - last);
  last = now;
  if (state.running && dt > 25 && emu?.loaded && !state.paused) state.lateFrames++;
  if (dt > 2 && dt < 40) state.refreshMs = state.refreshMs * 0.98 + dt * 0.02;

  touch.setPlaying(!!emu?.loaded && $('#drop').hidden && !padsScreen.open);
  // menus and the library take input first
  const ui = input.uiPoll(now);
  const combo = (1 << Pad.SELECT) | (1 << Pad.START);
  const wantsMenu = (ui.pressed & (1 << MENU_BUTTON)) || ((ui.held & combo) === combo && (ui.pressed & combo));
  if (padsScreen.open) {
    padsScreen.handle(ui.pressed);
    padsScreen.update();
  } else if (menu.open) {
    menu.handle(ui.pressed);
  } else if (!emu?.loaded || !$('#drop').hidden) {
    library.handle(ui.pressed);
  } else if (wantsMenu) {
    openMenu();
  }
  if (!emu?.loaded) return;

  let ran = 0;
  if (!state.paused && !menu.open && !padsScreen.open && $('#drop').hidden) {
    const period = 1000 / emu.fps();
    // Frame lock: on a display whose refresh is a whole multiple of the game's rate (60, 120, 240 Hz)
    // run exactly one emulated frame every k refreshes. An accumulator would drift against the
    // display and now and then give 0 or 2 frames in a refresh, which shows as a regular hitch.
    // Other rates (144, 165 Hz) can't divide evenly, so frames alternate 2 and 3 refreshes apart.
    const k = Math.max(1, Math.round(period / state.refreshMs));
    const locked = Math.abs(k * state.refreshMs - period) < period * 0.03 && Math.abs(dt - state.refreshMs) < 3;
    if (locked) {
      state.lockCount = ((state.lockCount || 0) + 1) % k;
      acc = state.lockCount === 0 ? period : 0;
    } else acc += dt;
    state.locked = locked ? k : 0;
    // Turbo works like fast-forward in other emulators: the console runs turboSpeed frames for every
    // frame of real time, but only the frame that gets shown is drawn. The others skip the PPU's
    // scanline drawing and the layer capture (the core's frame skip), and the picture refreshes at
    // 30 Hz (20 Hz from 4x) so the emulator gets the rest of the time. Only the first frame's sound per
    // refresh is kept, so audio stays in step instead of piling up.
    input.turboButton = Number(s0().turboButton ?? 7);
    const turbo = input.turboHeld() ? Math.max(1, Number(s0().turboSpeed) || 3) : 1;
    state.turbo = turbo;
    const t0 = performance.now();
    const runOne = (keepSound) => {
      const pads = input.poll();
      // don't leak the menu combo into the game
      for (const p of [0, 1]) if ((pads[p] & combo) === combo) pads[p] &= ~combo;
      emu.setPad(0, pads[0]);
      emu.setPad(1, pads[1]);
      if (renderer) renderer.moving = ((pads[0] | pads[1]) & 0xf0) !== 0;   // a direction held (the camera's push-in lets go)
      emu.runFrame();
      const sound = emu.takeAudio();
      if (keepSound) audio.push(sound);
      ran++;
    };
    if (turbo > 1) {
      state.turboOwed = Math.min((state.turboOwed || 0) + turbo * Math.min(dt, 50) / period, turbo * 2);
      // draw every 2nd refresh (every 3rd at 4x and up); the others go entirely to emulation
      state.turboTick = ((state.turboTick || 0) + 1) % (turbo >= 4 ? 3 : 2);
      state.turboDraw = state.turboTick === 0;
      const budget = state.refreshMs - 1.5 - (state.turboDraw ? state.renderMs : 0);
      emu.setCapture(false);
      emu.skipRender(true);
      while (state.turboOwed >= 1) {
        const spent = performance.now() - t0;
        // draw the frame that will be shown: the last one that fits this refresh
        const last = state.turboOwed < 2 || spent + state.emuMs * 2 > budget;
        if (last && state.turboDraw) { emu.setCapture(true); emu.skipRender(false); }
        runOne(ran === 0);
        state.turboOwed--;
        if (last || performance.now() - t0 + state.emuMs > budget) break;
      }
      emu.setCapture(true);
      emu.skipRender(false);
      state.turboFrames = (state.turboFrames || 0) + ran;
      state.turboMs = (state.turboMs || 0) + dt;
      if (state.turboMs > 500) { state.turboRate = state.turboFrames * period / state.turboMs; state.turboFrames = 0; state.turboMs = 0; }
      state.skipDraw = !state.turboDraw;
      acc = 0;
    } else {
      state.turboOwed = 0;
      state.skipDraw = false;
      while (acc >= period && ran < 3) { runOne(true); acc -= period; }
      if (ran >= 3) acc = 0;  // too slow to catch up: drop the backlog
    }
    if (ran) state.emuMs = state.emuMs * 0.9 + (performance.now() - t0) / ran * 0.1;
  } else {
    acc = 0;
  }
  if ((ran && !state.skipDraw) || state.paused || menu.open || padsScreen.open || !$('#drop').hidden) {
    const t1 = performance.now();
    if (renderer) {
      renderer.upload(emu);
      const s = effectiveSettings();
      adaptResolution(dt);
      renderer.render({ ...s, maxPixelRatio: (s.maxPixelRatio || 2) * quality.scale }, now / 1000);
      // the map extension the view needs, drawn by the core from the next frame on
      emu.setExtend(...renderer.wantExtend);
    } else {
      drawFallback();
    }
    state.renderMs = state.renderMs * 0.9 + (performance.now() - t1) * 0.1;
  }
  state.frames += ran;
}

// short GPU name for the status bar, e.g. "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 ...)" -> "NVIDIA GeForce RTX 3060"
function gpuLabel() {
  const n = renderer?.gpuName || '';
  const m = n.match(/ANGLE \([^,]*,\s*([^,(]+)/);
  return `gpu ${(m ? m[1] : n).trim().slice(0, 48)}${renderer?.softwareGpu ? ' (SOFTWARE: graphics card not in use)' : ''}`;
}

// Adaptive resolution: if frames take too long (slow GPU, 4K screen), render fewer pixels rather
// than letting the emulator fall behind; recover when there is headroom.
const quality = { scale: 1, slow: 0, fast: 0 };
function adaptResolution(dt) {
  if (!dt || dt > 100) return;
  const budget = 1000 / 60;
  if (dt > budget * 1.3) { quality.slow++; quality.fast = 0; } else if (dt < budget * 1.08) { quality.fast++; quality.slow = 0; }
  // drop resolution when frames are slow; only try a higher one again after a long calm stretch, and
  // back off for longer each time that fails, so the resolution doesn't bounce (each change
  // reallocates render targets, a hitch of its own)
  if (quality.slow > 20 && quality.scale > 0.4) {
    if (performance.now() - (quality.raisedAt || 0) < 3000) quality.backoff = Math.min(8, (quality.backoff || 1) * 2);
    quality.scale *= 0.85; quality.slow = 0; quality.fast = 0;
  }
  if (quality.fast > 600 * (quality.backoff || 1) && quality.scale < 1) {
    quality.scale = Math.min(1, quality.scale * 1.1); quality.fast = 0; quality.raisedAt = performance.now();
  }
}

// Auto view: pick side / top-down per scene from the scroll registers, flatten mode 7, and blend
// smoothly between scene geometries so cuts and transitions don't jump.
const auto = { score: 0, view: null, blended: null, memo: {}, frame: 0, unlockUntil: 240 };

function sceneTarget(s) {
  const lines = emu.captureLines();
  const visible = emu.captureHeight();
  if (s.view === 'auto' && s.gameType === 'rpg') {
    auto.view = 'topdown';  // RPG fields are always top-down: no side-view guessing
  } else if (s.view === 'auto') {
    auto.view ??= s.autoLean === 'topdown' ? 'topdown' : 'side';
    // The view may only change shortly after loading or after a scene cut (fade to black / forced
    // blank), never mid-gameplay, so the camera can't swing while you play.
    auto.frame++;
    let blank = true;
    for (let y = 8; y <= visible; y += 16) {
      const l0 = lines[y * 16], l2 = lines[y * 16 + 2];
      if (!((l2 >>> 16) & 1) && ((l0 >>> 16) & 15) > 2) { blank = false; break; }
    }
    if (blank) { auto.unlockUntil = auto.frame + 240; auto.score = 0; auto.memo = {}; }
    else if (auto.frame < auto.unlockUntil) {
      const ev = viewEvidence(lines, visible, detectUiLines(lines, visible), auto.memo);
      auto.score = auto.score * 0.94 + ev * 0.06;
      if (auto.score > 0.4) auto.view = 'side';
      else if (auto.score < -0.4) auto.view = 'topdown';
    }
  }
  const view = s.view === 'auto' ? auto.view : s.view;
  let target = s;
  if (s.view === 'auto') {
    // the scene shape comes from the detected view; the game's own profile tuning applies when the
    // detected view is the one the profile was written for
    const p = view === s.autoLean ? s : PRESETS[view];
    target = { ...s };
    for (const k of GEOMETRY_KEYS) target[k] = structuredClone(p[k] ?? PRESETS[view][k]);
    target.view = view;
  }
  if (target.bridge && target.view === 'topdown') {
    // raised (high-priority) tiles get walls reaching down to their own layer's ground, so tilt and
    // parallax never open a see-through gap under roofs and upper floors
    target = { ...target, extrude: [...target.extrude] };
    for (let b = 0; b < 4; b++) {
      const gap = target.depth[b * 2] - target.depth[b * 2 + 1];
      if (gap > 0) target.extrude[b * 2 + 1] = Math.max(target.extrude[b * 2 + 1], gap);
    }
  }
  if (target.mathBake && target.view === 'topdown') {
    // A translucent layer (water you wade through, fog) carries the baked colour of what is seen
    // through it, so it must lie on the ground: lifted like a roof, the hero's legs seen through
    // the water would float above his head.
    const t = translucentLayers(lines, visible);
    if (t) {
      const ground = target.depth[(target.groundSlices || [0])[0]] ?? 0;
      target = { ...target, depth: [...target.depth], extrude: [...target.extrude] };
      for (let b = 0; b < 4; b++) {
        if (!((t >> b) & 1)) continue;
        target.depth[b * 2] = target.depth[b * 2 + 1] = ground - 0.5;  // just above: it shows the final colour
        target.extrude[b * 2] = target.extrude[b * 2 + 1] = 0;
      }
    }
  }
  if (target.view !== 'flat' && dominantMode(lines, visible) === 7) {
    // mode 7 is already drawn in perspective
    target = { ...target, tilt: 0, extrude: target.extrude.map(() => 0), depth: target.depth.map((z, i) => (i < 2 ? z : z * 0.5)), shadow: 0 };
  }
  return target;
}

const lerp = (a, b, t) => a + (b - a) * t;
function effectiveSettings() {
  const s = state.settings;
  if (s.classic) return s;
  const target = resolveLook(sceneTarget(s));
  auto.blended ??= structuredClone(target);
  const out = { ...target };
  const t = 0.08;
  for (const k of ['tilt', 'fov', 'zoom', 'panY', 'spriteZ', 'skyZ', 'focusRange', 'shadow', 'dof', 'haze', 'extrudeShade']) {
    out[k] = auto.blended[k] = lerp(auto.blended[k] ?? target[k], target[k], t);
  }
  for (const k of ['depth', 'extrude']) {
    const prev = auto.blended[k] || target[k];
    out[k] = auto.blended[k] = target[k].map((v, i) => lerp(prev[i] ?? v, v, t));
  }
  return out;
}

let fallbackCtx = null;
function drawFallback() {
  fallbackCtx ??= canvas.getContext('2d');
  const { w, h, pixels } = emu.frame();
  const img = new ImageData(w, h);
  const out = new Uint32Array(img.data.buffer);
  for (let i = 0; i < w * h; i++) {
    const c = pixels[i];
    out[i] = 0xff000000 | ((c & 0xff) << 16) | (c & 0xff00) | ((c >> 16) & 0xff);
  }
  canvas.width = w; canvas.height = h;
  fallbackCtx.putImageData(img, 0, 0);
}

setInterval(() => {
  const fps = state.frames;
  state.frames = 0;
  if (!emu?.loaded) return;
  const groups = renderer?.stats.groups ?? 0;
  $('#stats').textContent = `${fps} fps · emu ${state.emuMs.toFixed(1)} ms · gpu submit ${state.renderMs.toFixed(1)} ms · display ${Math.round(1000 / state.refreshMs)} Hz${state.locked ? ` (locked 1:${state.locked})` : ' (not locked)'}${state.turbo > 1 ? ` · TURBO ${(state.turboRate || 0).toFixed(1)}x of ${state.turbo}x` : ''} · hitches ${state.lateFrames} · audio dropouts ${audio.dropouts} · sprite groups ${groups} · res ${Math.round(quality.scale * 100)}% ${renderer ? `${$('#screen').width}x${$('#screen').height}` : ''} · ${gpuLabel()}${state.paused ? ' · PAUSED' : ''}`;
}, 1000);

// ------------------------------------------------------------------ UI wiring
$('#file').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (f) await loadRom(f.name, new Uint8Array(await f.arrayBuffer()));
  e.target.value = '';
});

async function loadDemo(name) {
  const res = await fetch(`demo/${name}.sfc`);
  await loadRom(`${name}.sfc`, new Uint8Array(await res.arrayBuffer()), { kind: 'demo', id: name });
}

async function loadServerRom(rom) {
  toast(`Loading ${rom.name}…`, 3000);
  try {
    await loadRom(rom.path.split('/').pop(), await storage.fetchServerRom(rom.path), { kind: 'server', id: rom.path });
  } catch (e) {
    toast(e.message, 4000);
  }
}
for (const b of document.querySelectorAll('[data-demo]')) b.addEventListener('click', () => loadDemo(b.dataset.demo));
// TEMPORARY test buttons: a game from the server's ROM folder
for (const b of document.querySelectorAll('[data-test-rom]')) b.addEventListener('click', async () => {
  const want = b.dataset.testRom;
  toast(`Test: loading ${b.textContent.replace(/^Load /, '')} from the server…`, 3000);
  try {
    // straight from the server, without the library check (works through any proxy that passes /api/)
    const res = await fetch('api/roms', { cache: 'no-store' });
    if (!res.ok) throw new Error(`api/roms answered ${res.status}`);
    const roms = await res.json();
    const hit = roms.find((r) => (r.name || r.path).toLowerCase().includes(want));
    if (!hit) throw new Error(`"${want}" is not in the server's ROM folder (${roms.length} games there)`);
    const rom = await fetch(`api/rom?path=${encodeURIComponent(hit.path)}`);
    if (!rom.ok) throw new Error(`api/rom answered ${rom.status}`);
    await loadRom(hit.path.split('/').pop(), new Uint8Array(await rom.arrayBuffer()), { kind: 'server', id: hit.path });
  } catch (e) {
    console.error(e);
    toast(`Test button failed: ${e.message}`, 10000);
  }
});

const drop = $('#drop');
stage.addEventListener('dragover', (e) => { e.preventDefault(); drop.hidden = false; drop.classList.add('dragging'); });
stage.addEventListener('dragleave', (e) => {
  if (e.target === drop) { drop.classList.remove('dragging'); if (emu?.loaded) drop.hidden = true; }
});
stage.addEventListener('drop', async (e) => {
  e.preventDefault();
  drop.classList.remove('dragging');
  const f = e.dataTransfer.files?.[0];
  if (f) await loadRom(f.name, new Uint8Array(await f.arrayBuffer()));
  else if (emu?.loaded) drop.hidden = true;
});

$('#mode-hd').addEventListener('click', () => setSettings({ ...state.settings, classic: false }));
$('#mode-classic').addEventListener('click', () => setSettings({ ...state.settings, classic: true }));
for (const b of document.querySelectorAll('[data-preset]')) {
  b.addEventListener('click', () => {
    setSettings(applyPreset(state.settings, b.dataset.preset));
    toast(`${b.textContent} preset`);
  });
}

function togglePanel(force) {
  const p = $('#panel');
  const open = force ?? p.hidden;
  p.hidden = !open;
  $('#settings-btn').setAttribute('aria-expanded', String(open));
}
$('#settings-btn').addEventListener('click', () => togglePanel());
$('#panel-close').addEventListener('click', () => togglePanel(false));
$('#settings-reset').addEventListener('click', () => {
  setSettings({ ...settingsFor(state.title), classic: state.settings.classic });
  toast('Settings reset to the game profile');
});
$('#settings-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(JSON.stringify(state.settings, null, 2));
    toast('Settings copied');
  } catch {
    toast('Clipboard not available');
  }
});

$('#mute').addEventListener('click', () => {
  audio.setMuted(!audio.muted);
  $('#mute').textContent = audio.muted ? '🔇' : '🔊';
});
$('#fullscreen').addEventListener('click', toggleFullscreen);
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else stage.requestFullscreen?.();
}

async function saveState() {
  if (!emu?.loaded) return;
  const s = emu.saveState();
  if (!s) return toast('Save state failed');
  await storage.put(stateKey(state.slot), s);
  setSettings({ ...state.settings, lastStateSlot: state.slot });  // resumed from next time
  toast(`State saved to slot ${state.slot}`);
}
async function loadState() {
  if (!emu?.loaded) return;
  const s = await storage.get(stateKey(state.slot));
  if (!s) return toast(`Slot ${state.slot} is empty`);
  const ok = emu.loadState(s);
  if (ok) renderer?.resetField();
  toast(ok ? 'State loaded' : 'Load state failed');
  audio.flush();
}

window.addEventListener('keydown', (e) => {
  if (e.target.closest?.('input, select, textarea')) return;
  if (padsScreen.open) {  // a normal page while open: Tab moves focus, Esc closes
    if (e.code === 'Escape') padsScreen.hide();
    return;
  }
  switch (e.code) {
    case 'Tab':
      e.preventDefault();
      setSettings({ ...state.settings, classic: !state.settings.classic });
      toast(state.settings.classic ? 'Classic view' : 'HD view');
      break;
    case 'F1': e.preventDefault(); togglePanel(); break;
    case 'F2': e.preventDefault(); saveState(); break;
    case 'F4': e.preventDefault(); loadState(); break;
    case 'F6': e.preventDefault(); cyclePixelFilter(e.shiftKey ? -1 : 1); break;
    case 'F3': e.preventDefault(); emu?.reset(); toast('Reset'); break;
    case 'F11': e.preventDefault(); toggleFullscreen(); break;
    case 'KeyP': state.paused = !state.paused; toast(state.paused ? 'Paused' : 'Resumed'); break;
    case 'Escape': if (!$('#panel').hidden) togglePanel(false); break;
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) persistSram();
});

// expose for debugging and automated tests
window.overscanned = { get autoView() { return auto.view; }, get emu() { return emu; }, get renderer() { return renderer; }, get input() { return input; }, get menu() { return menu; }, get controllers() { return padsScreen; }, state, loadRom, setSettings };

// ------------------------------------------------------------------ menu, library, controllers
const padsScreen = new ControllersScreen($('#controllers'), {
  input,
  serverInfo: () => storage.server(),
  onClose: () => { input.uiPrev = ~0; last = performance.now(); showKeys(); },
});
function openControllers() {
  if (padsScreen.open) return;
  padsScreen.show();
}
$('#pads-btn').addEventListener('click', openControllers);
$('#pad-status').addEventListener('click', openControllers);
const menu = new ListOverlay($('#menu'), { title: 'Menu', onBack: () => closeMenu() });
const library = new ListOverlay($('#library'), { title: 'Games' });
const PRESET_NAMES = { auto: 'Auto', side: 'Side', topdown: 'Top-down', flat: 'Flat' };
const PRESET_ORDER = ['auto', 'side', 'topdown', 'flat'];

function cyclePreset(dir) {
  const i = PRESET_ORDER.indexOf(state.settings.view);
  const next = PRESET_ORDER[(i + dir + PRESET_ORDER.length) % PRESET_ORDER.length];
  setSettings(applyPreset(state.settings, next));
}

function closeMenu() {
  menu.hide();
  input.uiPrev = ~0;  // ignore buttons still held when the menu closes
  last = performance.now();
}

const slotPrev = () => { state.slot = state.slot > 1 ? state.slot - 1 : 4; };
const slotNext = () => { state.slot = (state.slot % 4) + 1; };
function setLook(name) {
  setSettings(applyLook(state.settings, name));
  toast(`Look: ${LOOKS[name].name}`);
}
function cycleLook(dir) {
  const i = LOOK_ORDER.indexOf(state.settings.look);
  const next = LOOK_ORDER[(i + dir + LOOK_ORDER.length) % LOOK_ORDER.length] || LOOK_ORDER[0];
  setLook(i < 0 && dir < 0 ? LOOK_ORDER[LOOK_ORDER.length - 1] : next);
}
function setGameType(type) {
  if (!GAME_TYPES[type]) return;
  setSettings(applyGameType(state.settings, state.title, type));
  auto.view = null; auto.blended = null; auto.score = 0; auto.unlockUntil = auto.frame + 240;
  toast(`Game type: ${GAME_TYPES[type].name}`);
}
function cycleGameType(dir) {
  const i = Math.max(0, GAME_TYPE_ORDER.indexOf(state.settings.gameType));
  setGameType(GAME_TYPE_ORDER[(i + dir + GAME_TYPE_ORDER.length) % GAME_TYPE_ORDER.length]);
}
const gameTypeName = () => GAME_TYPES[state.settings.gameType]?.name || 'General';
const lookName = () => LOOKS[state.settings.look]?.name || 'Custom';
function cyclePixelFilter(dir) {
  const cur = state.settings.smoothPixels === false ? 'none' : state.settings.pixelFilter || 'scale2x';
  const i = Math.max(0, PIXEL_FILTER_ORDER.indexOf(cur));
  const next = PIXEL_FILTER_ORDER[(i + dir + PIXEL_FILTER_ORDER.length) % PIXEL_FILTER_ORDER.length];
  setSettings({ ...state.settings, pixelFilter: next, smoothPixels: true });
  const scale = next === 'none' ? 0 : planRuns(FILTERS[next], state.settings.pixelScale || 4).reduce((a, b) => a * b, 1);
  toast(`Pixel filter ${PIXEL_FILTER_ORDER.indexOf(next) + 1}/${PIXEL_FILTER_ORDER.length}: ${PIXEL_FILTERS[next]}${scale ? ` ${scale}x` : ''}${state.settings.pixelSoft ? ', softened' : ''}`);
}
const pixelFilterName = () => PIXEL_FILTERS[state.settings.smoothPixels === false ? 'none' : state.settings.pixelFilter || 'scale2x'];
const toggleResume = () => setSettings({ ...state.settings, resumeState: state.settings.resumeState === false });
const toggleView = () => setSettings({ ...state.settings, classic: !state.settings.classic });

function openMenu(index = 0) {
  audio.start().catch(() => {});
  menu.show([
    { label: 'Resume', activate: closeMenu },
    { label: 'Save state', value: () => `slot ${state.slot}`, left: slotPrev, right: slotNext, activate: async () => { await saveState(); closeMenu(); } },
    { label: 'Load state', value: () => `slot ${state.slot}`, left: slotPrev, right: slotNext, activate: async () => { await loadState(); closeMenu(); } },
    { label: 'Start from last save state', value: () => (state.settings.resumeState !== false ? 'On' : 'Off'), left: toggleResume, right: toggleResume, activate: toggleResume },
    { label: 'View', value: () => (state.settings.classic ? 'Classic' : 'HD'), left: toggleView, right: toggleView, activate: toggleView },
    { label: 'Game type', value: gameTypeName, left: () => cycleGameType(-1), right: () => cycleGameType(1), activate: () => cycleGameType(1) },
    { label: 'Pixel filter', value: pixelFilterName, left: () => cyclePixelFilter(-1), right: () => cyclePixelFilter(1), activate: () => cyclePixelFilter(1) },
    { label: 'Look', value: lookName, left: () => cycleLook(-1), right: () => cycleLook(1), activate: () => cycleLook(1) },
    { label: 'Scene view', value: () => (state.settings.view === 'auto' ? `Auto (${PRESET_NAMES[auto.view] || '…'})` : PRESET_NAMES[state.settings.view] || state.settings.view), left: () => cyclePreset(-1), right: () => cyclePreset(1), activate: () => cyclePreset(1) },
    { label: 'Reset game', activate: () => { emu?.reset(); closeMenu(); toast('Reset'); } },
    { label: 'Switch game', activate: () => { menu.hide(); showLibrary(); } },
    { label: 'On-screen controls', value: () => optionName(TOUCH_MODES, touch.mode), left: () => touch.setMode(cycleOption(TOUCH_MODES, touch.mode, -1)), right: () => touch.setMode(cycleOption(TOUCH_MODES, touch.mode, 1)), activate: () => touch.setMode(cycleOption(TOUCH_MODES, touch.mode, 1)) },
    { label: 'On-screen controls size', value: () => optionName(TOUCH_SIZES, touch.size), left: () => touch.setSize(cycleOption(TOUCH_SIZES, touch.size, -1)), right: () => touch.setSize(cycleOption(TOUCH_SIZES, touch.size, 1)), activate: () => touch.setSize(cycleOption(TOUCH_SIZES, touch.size, 1)) },
    { label: 'On-screen controls opacity', value: () => optionName(TOUCH_OPACITY, touch.opacity), left: () => touch.setOpacity(cycleOption(TOUCH_OPACITY, touch.opacity, -1)), right: () => touch.setOpacity(cycleOption(TOUCH_OPACITY, touch.opacity, 1)), activate: () => touch.setOpacity(cycleOption(TOUCH_OPACITY, touch.opacity, 1)) },
    { label: 'Scene settings', activate: () => { closeMenu(); togglePanel(true); } },
    { label: 'Controllers & pairing', activate: () => { menu.hide(); openControllers(); } },
    { label: 'Fullscreen', activate: () => toggleFullscreen() },
  ], { title: state.title || 'Menu', hint: `D-pad: move · ◀ ▶: change · A: choose · B: back · build ${BUILD}`, index });
}

// [value, name] option lists (touch.js): the name of a value, and the next value either way
const optionName = (list, v) => (list.find(([k]) => k === v) || list[0])[1];
function cycleOption(list, v, dir) {
  const i = Math.max(0, list.findIndex(([k]) => k === v));
  return list[(i + dir + list.length) % list.length][0];
}

async function showLibrary() {
  $('#drop').hidden = false;
  const roms = await storage.listServerRoms();
  const lastGame = storage.getPref('lastGame');
  const items = [];
  if (emu?.loaded) items.push({ label: `▶ Back to ${state.title}`, activate: () => { $('#drop').hidden = true; input.uiPrev = ~0; last = performance.now(); } });
  if (lastGame && !emu?.loaded) {
    const rom = lastGame.kind === 'server' ? roms.find((r) => r.path === lastGame.id) : null;
    if (lastGame.kind === 'demo' || rom) {
      items.push({ label: `▶ Continue: ${lastGame.title}`, activate: () => (rom ? loadServerRom(rom) : loadDemo(lastGame.id)) });
    }
  }
  for (const rom of roms) items.push({ label: rom.name, value: () => formatSize(rom.size), activate: () => loadServerRom(rom) });
  items.push({ label: 'Side demo (homebrew)', activate: () => loadDemo('side-demo') });
  items.push({ label: 'Village demo (homebrew)', activate: () => loadDemo('village-demo') });
  items.push({ label: 'Open a file from this device…', activate: () => $('#file').click() });
  items.push({ label: '🎮 Controllers & pairing…', activate: openControllers });
  const info = await storage.server();
  library.show(items, {
    title: roms.length ? `Games (${roms.length})` : 'Games',
    hint: info ? 'D-pad / arrows to choose, A or Enter to play' : 'Tip: run the Docker server to get a shared game library and saves',
  });
}

function updatePadStatus() {
  const pads = input.pads();
  const el = $('#pad-status');
  if (pads.length) {
    el.textContent = `🎮 ${pads.map((p) => p.id.replace(/\s*\(.*?\)\s*/g, ' ').trim() + (p.host ? ' (host)' : '')).join(', ')} ready`;
    el.classList.add('connected');
  } else {
    el.textContent = '🎮 Connect a controller (USB or Bluetooth) and press any button, or use the keyboard. Pairing help: click here.';
    el.classList.remove('connected');
  }
}

input.onConnect = (gp, layout) => {
  toast(`🎮 ${gp.id.split('(')[0].trim() || 'Controller'} connected (${layout})`, 3500);
  updatePadStatus();
  audio.start().catch(() => {});
};
input.onDisconnect = () => {
  toast('Controller disconnected', 2500);
  updatePadStatus();
  if (emu?.loaded && !menu.open && !padsScreen.open && $('#drop').hidden) openMenu();  // pause, like a console
};

// sound needs a click/tap/key at least once (gamepad presses don't count in most browsers)
for (const ev of ['pointerdown', 'keydown']) {
  window.addEventListener(ev, () => { if (emu?.loaded) audio.start().catch(() => {}); }, { passive: true });
}

// Nintendo controllers granted to the page earlier (WebHID) reconnect by themselves
input.hid.init().catch((e) => console.warn('WebHID', e));

// controllers paired with the server machine work on any device that opens the page
storage.server().then((info) => {
  if (info?.hostPads) input.useHostPads();
});

// controllers and audio only work on secure origins (https or localhost)
if (!window.isSecureContext) {
  storage.server().then((info) => {
    const b = $('#banner');
    const https = info?.httpsPort ? `https://${location.hostname}:${info.httpsPort}${location.pathname}` : null;
    b.innerHTML = `Sound and controllers paired with this device are blocked by the browser on plain http (controllers paired with the server still work). ${https ? `Open <a href="${https}">${https}</a> instead (accept the self-signed certificate once).` : 'Use https or localhost.'}`;
    b.hidden = false;
  });
}

start();
updatePadStatus();
showLibrary();

// ?demo or ?demo=village autostarts a bundled demo (useful for sharing)
const demoParam = new URLSearchParams(location.search).get('demo');
if (demoParam !== null) loadDemo(demoParam === 'village' ? 'village-demo' : 'side-demo');
