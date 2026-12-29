// CPU-side scene analysis: groups sprites into standing billboards, places them between layers
// according to SNES priority, and finds where their contact shadows land.
import { CAPTURE_W, CAPTURE_H } from '../emulator.js';

const W = CAPTURE_W;
const PLANE = CAPTURE_W * CAPTURE_H;

// Priority values per mode, as the capture renderer assigns them (capture_render.hpp setDepths). Index: [bg1, bg2, bg3, bg4] lo/hi, obj 0-3
const PRIORITIES = {
  0: { bg: [[8, 11], [7, 10], [2, 5], [1, 4]], obj: [3, 6, 9, 12] },
  1: { bg: [[6, 9], [5, 8], [1, 3], [0, 0]], obj: [2, 4, 7, 10] },
  '1p': { bg: [[5, 8], [4, 7], [1, 10], [0, 0]], obj: [2, 3, 6, 9] },
  2: { bg: [[3, 7], [1, 5], [0, 0], [0, 0]], obj: [2, 4, 6, 8] },
  3: { bg: [[3, 7], [1, 5], [0, 0], [0, 0]], obj: [2, 4, 6, 8] },
  4: { bg: [[3, 7], [1, 5], [0, 0], [0, 0]], obj: [2, 4, 6, 8] },
  5: { bg: [[3, 7], [1, 5], [0, 0], [0, 0]], obj: [2, 4, 6, 8] },
  6: { bg: [[2, 5], [0, 0], [0, 0], [0, 0]], obj: [1, 3, 4, 6] },
  7: { bg: [[2, 2], [1, 5], [0, 0], [0, 0]], obj: [1, 3, 4, 5] },
};

export function priorityTable(lines, y) {
  const l0 = lines[y * 16];
  const mode = (l0 >>> 24) & 7;
  const bg3top = (l0 >>> 27) & 1;
  return PRIORITIES[mode === 1 && bg3top ? '1p' : mode];
}

// Returns the dominant BG mode over the visible lines.
export function dominantMode(lines, visible) {
  const count = new Array(8).fill(0);
  for (let y = 1; y <= visible; y += 4) count[(lines[y * 16] >>> 24) & 7]++;
  let best = 0;
  for (let m = 1; m < 8; m++) if (count[m] > count[best]) best = m;
  return best;
}

function objPixelCount(planes, x0, y0, x1, y1) {
  let n = 0;
  const base = 4 * PLANE;
  for (let y = y0; y < y1; y++) {
    const row = base + y * W;
    for (let x = x0; x < x1; x++) if (planes[row + x] & 0xff0000) n++;
  }
  return n;
}

// Character shadows as a mask in the game's own pixel space (256 x 240, one byte per pixel), drawn on the
// sprite plane so a shadow can never come loose from the feet that cast it.
//
// No sprite grouping: every opaque sprite pixel casts its own shadow from the foot below it. A pixel's
// foot is the lowest row of the column runs of sprite pixels around it (columns within FOOT_R pixels,
// gaps of up to 3 rows bridged), so an arm or a held sword shades from the character's feet, not from
// its own lower edge. Because nothing depends on how the game splits a character into hardware sprites,
// shadows don't flicker as animation frames change or jump when characters walk past each other.
//
// A shadow pixel is dropped where the original frame shows a background layer nearer than the ground
// under the feet (a wall top, railing, roof or tree in front), and on window rows.
//   style 'silhouette': the shape, sheared along the sun (sun = capture pixels of offset per pixel of
//   height), fading with height. 'blob': a soft contact patch along the feet only.
const FOOT_R = 5;
export function buildShadowMask(planes, lines, visible, uiLines, depth, sun, style, out, scratch) {
  out.fill(0);
  const base = 4 * PLANE, comp = 5 * PLANE;
  const bottom = scratch;  // bottom row of the column run covering (x, y), 0 = none
  bottom.fill(0);
  const ui = (y) => uiLines && ((uiLines[y >> 5] >>> (y & 31)) & 1) === 1;
  for (let x = 0; x < W; x++) {
    let b = 0, gap = 0;
    for (let y = visible; y >= 1; y--) {
      const opaque = !ui(y) && (planes[base + y * W + x] & 0xff0000) !== 0;
      if (opaque) { if (!b) b = y; gap = 0; bottom[y * W + x] = b; }
      else if (b) { if (++gap > 3) b = 0; else bottom[y * W + x] = b; }
    }
  }
  // depth of the visible background at a pixel (Infinity: backdrop or sprite, nothing to hide behind)
  const bgZ = (x, y) => {
    let best = 0, z = Infinity;
    for (let l = 0; l < 4; l++) {
      const px = planes[l * PLANE + y * W + x], pr = (px >>> 16) & 255;
      if (pr > best && (px >>> 24) & 1) { best = pr; z = depth[l * 2 + ((px >>> 27) & 1)] ?? 0; }
    }
    return z;
  };
  const visZ = (x, y) => {
    const w = (planes[comp + y * W + x] >>> 16) & 255;
    if (w > 3) return Infinity;
    const px = planes[w * PLANE + y * W + x];
    return depth[w * 2 + ((px >>> 27) & 1)] ?? 0;
  };
  const put = (x, y, v) => {
    if (x < 0 || x >= W || y < 1 || y > visible) return;
    const i = y * W + x;
    if (v > out[i]) out[i] = v;
  };
  for (let y = 1; y <= visible; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!(planes[base + i] & 0xff0000) || !bottom[i]) continue;
      let foot = bottom[i];
      for (let xx = Math.max(0, x - FOOT_R); xx <= Math.min(W - 1, x + FOOT_R); xx++) {
        const b = bottom[y * W + xx];
        if (b > foot) foot = b;
      }
      if (style === 'blob') {
        if (foot !== bottom[i] || y !== foot) continue;  // feet pixels only
        const gz = bgZ(x, foot);
        for (let dy = -1; dy <= 2; dy++) for (let dx = -3; dx <= 3; dx++) {
          const tx = x + dx, ty = foot + dy;
          if (tx < 0 || tx >= W || ty < 1 || ty > visible || ui(ty)) continue;
          if (visZ(tx, ty) < gz - 1) continue;
          const r = (dx * dx) / 12 + (dy * dy) / 5;
          if (r < 1) put(tx, ty, Math.round(255 * (1 - r) * 0.9));
        }
        continue;
      }
      const h = foot - y;
      const tx = Math.round(x + sun[0] * h), ty = Math.round(foot + sun[1] * h);
      if (tx < 0 || tx >= W || ty < 1 || ty > visible || ui(ty)) continue;
      if (visZ(tx, ty) < bgZ(x, foot) - 1) continue;
      put(tx, ty, Math.round(255 * (1 - 0.55 * Math.min(1, h / 40))));
    }
  }
  return out;
}

// Builds sprite groups: overlapping/adjacent OAM entries merge into one billboard.
export function buildGroups(sprites, planes, visible, maxSize = 96) {
  const rects = [];
  for (const s of sprites) {
    // capture rows equal PPU scanlines, and a sprite covers scanlines y .. y+h-1
    const x0 = Math.max(0, s.x), y0 = Math.max(1, s.y);
    const x1 = Math.min(256, s.x + s.w), y1 = Math.min(visible + 1, s.y + s.h);
    if (x1 <= x0 || y1 <= y0) continue;
    if (!objPixelCount(planes, x0, y0, x1, y1)) continue;
    rects.push({ x0, y0, x1, y1, priority: s.priority });
  }
  // union-find
  const parent = rects.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const box = rects.map((r) => ({ ...r }));
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      if (a.x0 > b.x1 || b.x0 > a.x1 || a.y0 > b.y1 || b.y0 > a.y1) continue;
      const ri = find(i), rj = find(j);
      if (ri === rj) continue;
      const A = box[ri], B = box[rj];
      const merged = {
        x0: Math.min(A.x0, B.x0), y0: Math.min(A.y0, B.y0),
        x1: Math.max(A.x1, B.x1), y1: Math.max(A.y1, B.y1),
        priority: Math.max(A.priority, B.priority),
      };
      if (merged.x1 - merged.x0 > maxSize || merged.y1 - merged.y0 > maxSize) continue;
      parent[rj] = ri;
      box[ri] = merged;
    }
  }
  const groups = [];
  for (let i = 0; i < rects.length; i++) if (find(i) === i) groups.push(box[i]);
  return groups;
}

// Places each group in depth: behind any overlapping slice that has higher SNES priority,
// in front of overlapping slices with lower priority. sliceZ: z per BG slice (0-7).
export function placeGroups(groups, planes, lines, sliceZ, preferredZ) {
  for (const g of groups) {
    const table = priorityTable(lines, Math.min(g.y1 - 1, 239));
    const objValue = table.obj[g.priority];
    let behindOf = -Infinity;  // must be deeper than these (higher priority, drawn over sprite)
    let frontOf = Infinity;    // must be shallower than these
    for (let layer = 0; layer < 4; layer++) {
      const [lo, hi] = table.bg[layer];
      if (!lo && !hi) continue;
      let hasLo = false, hasHi = false;
      const base = layer * PLANE;
      for (let y = g.y0; y < g.y1 && !(hasLo && hasHi); y++) {
        const row = base + y * W;
        for (let x = g.x0; x < g.x1; x++) {
          const px = planes[row + x];
          if (!(px & 0xff0000) || !(px >>> 24 & 1)) continue;
          if ((px >>> 27) & 1) hasHi = true; else hasLo = true;
        }
      }
      for (const [present, value, slice] of [[hasLo, lo, layer * 2], [hasHi, hi, layer * 2 + 1]]) {
        if (!present) continue;
        const z = sliceZ[slice];
        if (value > objValue) behindOf = Math.max(behindOf, z);
        else frontOf = Math.min(frontOf, z);
      }
    }
    // Only ever move a sprite forward, in front of the layers it beats. Sprite pixels that a
    // higher-priority layer covered in the original are already dropped by the decode shader, so
    // pushing the whole group behind that layer is never needed, and in 3D it hides the parts the
    // game showed: behind a deep slab or a far background plane (Side view), the player vanished.
    let z = preferredZ;
    if (z >= frontOf) z = frontOf - 1.5;
    g.z = z;
    g.occluded = behindOf > -Infinity;
  }
  return groups;
}

// Finds the ground surface under a group (first solid pixel below its feet in the given slices).
export function findGround(g, planes, slices, visible, maxDrop = 64) {
  const cx0 = g.x0 + Math.floor((g.x1 - g.x0) * 0.25);
  const cx1 = g.x1 - Math.floor((g.x1 - g.x0) * 0.25);
  for (let y = g.y1 - 2; y < Math.min(visible, g.y1 + maxDrop); y++) {
    if (y < 1) continue;
    let solid = 0;
    for (const s of slices) {
      const layer = s >> 1, klass = s & 1;
      const row = layer * PLANE + y * W;
      for (let x = cx0; x < cx1; x++) {
        const px = planes[row + x];
        if ((px & 0xff0000) && ((px >>> 27) & 1) === klass && (px >>> 24 & 1)) solid++;
      }
    }
    if (solid >= Math.max(1, (cx1 - cx0) * 0.4)) return y;
  }
  return -1;
}

// Full-screen menus (status, shops, name entry) must stay whole and readable, while the field is what
// the 3D view is for. The field is the screen the game scrolls: a setup counts as field once BG1 or
// BG2 moves like a camera in it (most lines by the same small step). The setup is the BG mode plus
// where BG1 and BG2 keep their tilemaps in VRAM (line word 11): a game keeps its field maps at one
// place and draws its menus elsewhere, even in the same mode (Chrono Trigger's equipment screens are
// mode 1 like its field, with tilemaps at 5800/6000 instead of 6000/6800). Tile graphics bases are
// left out: they change between areas of one field (Chrono Trigger's outdoor tiles). A setup the game
// has never scrolled in is drawn flat and whole. On a core without word 11 the setup is the mode alone.
// A screen with a quarter or more of its lines in mode 7 is that mode 7 setup, and always field (a
// flight, a race, a world map): mode 7 moves its camera with the matrix, and an airship hovering in
// place doesn't move at all.
// state: { prev: Uint32Array(240 * 2) } kept by the caller. Returns { sig, moved, blank }.
export function screenSetup(lines, visible, uiLines, state) {
  const count = new Map();
  let lit = 0, n = 0;
  const deltas = [new Map(), new Map()];
  for (let y = 1; y <= visible; y++) {
    if (uiLines && (uiLines[y >> 5] >>> (y & 31)) & 1) continue;
    const l0 = lines[y * 16], l2 = lines[y * 16 + 2];
    if ((l2 >>> 16) & 1) continue;  // forced blank
    if ((l0 >>> 16) & 15) lit++;
    n++;
    // BG mode and the BG1/BG2 tilemap bases (layer enables and colour math change room to room)
    const sig = ((l0 >>> 24) & 7) | (lines[y * 16 + 11] & 0x1f1f) << 3;
    count.set(sig, (count.get(sig) || 0) + 1);
    for (let l = 0; l < 2; l++) {
      if (!((l2 >>> l) & 1)) continue;
      const w = lines[y * 16 + 3 + l], p = state.prev[y * 2 + l];
      const dx = ((w & 1023) - (p & 1023) + 1536) % 1024 - 512, dy = (((w >>> 16) & 1023) - ((p >>> 16) & 1023) + 1536) % 1024 - 512;
      const key = (dx + 64) * 256 + (dy + 64);
      if ((dx || dy) && Math.abs(dx) <= 16 && Math.abs(dy) <= 16) deltas[l].set(key, (deltas[l].get(key) || 0) + 1);
    }
  }
  for (let y = 1; y <= visible; y++) for (let l = 0; l < 2; l++) state.prev[y * 2 + l] = lines[y * 16 + 3 + l];
  let sig = -1, best = 0, m7Sig = -1, m7Best = 0, m7Lines = 0;
  for (const [k, c] of count) {
    if (c > best) { best = c; sig = k; }
    if ((k & 7) === 7) { m7Lines += c; if (c > m7Best) { m7Best = c; m7Sig = k; } }
  }
  // a mode 7 floor under a sky band in another mode: the floor's setup is the screen's
  if (m7Lines * 4 >= n) sig = m7Sig;
  let moved = false;
  for (const d of deltas) for (const c of d.values()) if (c >= n * 0.6) moved = true;
  if (sig >= 0 && (sig & 7) === 7) moved = true;
  return { sig, moved, blank: n < 16 || lit < n * 0.5 };
}

// A HUD is fixed to the screen. A top-priority BG3 (mode 1) whose scroll moves between frames or
// changes from line to line (HDMA waves, drifting rain, ash, clouds, fog) is part of the scene, not a
// HUD, even when it is opaque and drawn above everything. Window rows (uiLines) are left out: text that
// scrolls inside a dialogue box doesn't make the rest of BG3 a scene layer.
// state: { prev: Uint32Array(240), movedAt: number, frame: number } kept by the caller.
export function bg3IsScene(lines, visible, uiLines, state) {
  state.frame = (state.frame || 0) + 1;
  let n = 0, steps = 0, moved = 0, last = -1;
  for (let y = 1; y <= visible; y++) {
    const ui = uiLines && (uiLines[y >> 5] >>> (y & 31)) & 1;
    const l0 = lines[y * 16], l2 = lines[y * 16 + 2];
    const on = ((l0 >>> 24) & 7) === 1 && (l2 & 4) !== 0;
    const sc = lines[y * 16 + 5];
    if (on && !ui) {
      n++;
      if (last >= 0 && sc !== last) steps++;
      if (state.prev[y] !== sc) moved++;
      last = sc;
    } else last = -1;
    state.prev[y] = sc;
  }
  if (n > 16 && (steps > n / 8 || moved > n / 2)) state.movedAt = state.frame;
  // stay a scene layer for two seconds after the last movement, so slow drifts (one step every few
  // frames) don't flip it back and forth
  return state.movedAt !== undefined && state.frame - state.movedAt < 120;
}

// Generic UI detection: SNES games draw text boxes, menus and status bars as a split screen,
// switching layers off for a band of scanlines (e.g. Chrono Trigger's dialogue window turns off
// BG2 and sprites). Parallax/perspective tricks only change scroll, so they are not affected.
// Returns 8 x 32-bit masks of scanlines (1..239) to draw flat as HUD.
export function detectUiLines(lines, visible) {
  const mask = new Uint32Array(8);
  const keyOf = (y) => {
    const l0 = lines[y * 16], l2 = lines[y * 16 + 2];
    if (((l2 >>> 16) & 1) || ((l0 >>> 16) & 15) === 0) return -1;  // blanked
    // every layer that makes up the picture: main and sub screen (games that light a scene with colour
    // math put the whole scene on the sub screen and only the light layer on the main screen)
    return (l2 | (l2 >>> 8)) & 31;
  };
  // the playfield is the most common layer set
  const counts = new Map();
  for (let y = 1; y <= visible; y++) {
    const k = keyOf(y);
    if (k >= 0) counts.set(k, (counts.get(k) || 0) + 1);
  }
  let play = -1, best = 0;
  for (const [k, n] of counts) if (n > best) { best = n; play = k; }
  if (play < 0 || best < visible * 0.35) return mask;
  const playHasObj = (play & 16) !== 0;
  // a UI band hides the sprites the playfield shows, or turns off 2+ playfield layers
  const isUi = (k) => k >= 0 && k !== play && ((playHasObj && !(k & 16)) || popcount(play & ~k) >= 2);
  let total = 0;
  for (let y = 1; y <= visible;) {
    if (!isUi(keyOf(y))) { y++; continue; }
    let end = y;
    while (end + 1 <= visible && isUi(keyOf(end + 1))) end++;
    if (end - y + 1 >= 8) {  // ignore single-line raster tricks
      for (let r = y; r <= end; r++) mask[r >> 5] |= 1 << (r & 31);
      total += end - y + 1;
    }
    y = end + 1;
  }
  if (total > visible * 0.65) mask.fill(0);  // that's a menu/full-screen UI, keep it as is
  return mask;
}

// Background layers drawn translucent over the scene on at least a quarter of the visible lines: the
// layer blends (colour math) with a sub screen that holds other scene layers (BG1, BG2 or sprites),
// like water you wade through or fog. Chrono Trigger-style lighting, where BG1/BG2 blend with an
// effect layer (BG3) alone on the sub screen, doesn't count: there BG1/BG2 are the scene itself.
// Bitmask of BG1-BG4.
export function translucentLayers(lines, visible) {
  const count = [0, 0, 0, 0];
  let n = 0;
  for (let y = 1; y <= visible; y += 2) {
    const l1 = lines[y * 16 + 1], l2 = lines[y * 16 + 2];
    if ((l2 >>> 16) & 1) continue;
    n++;
    if (!((l1 >>> 16) & 4)) continue;  // blends with fixed colour only (fades, tints)
    const sub = (l2 >>> 8) & 0x13;  // BG1, BG2, OBJ on the sub screen
    for (let b = 0; b < 4; b++) if ((l1 >>> (24 + b)) & 1 && (l2 >>> b) & 1 && (sub & ~(1 << b))) count[b]++;
  }
  let mask = 0;
  for (let b = 0; b < 4; b++) if (n && count[b] >= n * 0.25) mask |= 1 << b;
  return mask;
}

function popcount(v) { let n = 0; while (v) { n += v & 1; v >>>= 1; } return n; }

// Generic view detection from scroll registers. In top-down maps BG1 and BG2 are two layers of one
// map and scroll together; in side-on scenes the background scrolls at a different rate (parallax).
// Returns +1 (side evidence), -1 (top-down evidence) or 0 (no evidence: one layer, or UI lines).
// memo keeps the previous frame's scroll: equal scroll only counts as top-down evidence while the
// camera moves (a static scene with both layers at 0 says nothing).
export function viewEvidence(lines, visible, uiLines, memo = {}) {
  let locked = 0, parallax = 0, moved = 0;
  const prev = memo.scroll || [];
  const now = [];
  for (let y = 1; y <= visible; y += 2) {
    if (uiLines && ((uiLines[y >> 5] >>> (y & 31)) & 1)) continue;
    const l = y * 16;
    const main = lines[l + 2] & 31;
    if ((lines[l + 2] >>> 16) & 1) continue;      // blanked
    if (((lines[l] >>> 24) & 7) === 7) continue;  // mode 7 is handled separately
    if ((main & 3) !== 3) continue;               // need BG1 and BG2 both visible
    const a = lines[l + 3], b = lines[l + 4];
    now[y] = a;
    if (prev[y] !== undefined && prev[y] !== a) moved++;
    if ((a & 0x3ff) === (b & 0x3ff) && ((a >>> 16) & 0x3ff) === ((b >>> 16) & 0x3ff)) locked++;
    else parallax++;
  }
  memo.scroll = now;
  const n = locked + parallax;
  if (n < visible * 0.15) return 0;
  if (parallax > locked * 2) return 1;
  if (locked > parallax * 2 && moved > n * 0.5) return -1;
  return 0;
}
