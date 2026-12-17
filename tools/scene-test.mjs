// Unit tests for scene placement rules (no browser needed).
// node tools/scene-test.mjs
import assert from 'node:assert/strict';
import { placeGroups } from '../web/public/js/renderer/scene.js';

const W = 256, H = 240, PLANE = W * H;
const SIDE_DEPTH = [0, -12, 150, 140, 320, 310, 480, 470];
function scene() {
  const planes = new Uint32Array(PLANE * 6);
  const lines = new Uint32Array(H * 16);
  for (let y = 0; y < H; y++) lines[y * 16] = 1 << 24;  // mode 1, no BG3 priority
  return { planes, lines };
}
// a BG pixel: priority value, on main screen, tile-priority class
const px = (layer, x, y, prio, hi) => (prio << 16) | ((1 | (hi ? 8 : 0)) << 24);
function fill(planes, layer, x0, y0, x1, y1, prio, hi) {
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) planes[layer * PLANE + y * W + x] = px(layer, x, y, prio, hi);
}

// player (OAM priority 2) in front of a background whose high-priority tiles (BG2 hi) beat it:
// it used to be pushed behind that far plane (z 141.5), which floats it and hides it behind the
// playfield slab in Side view. It must stay at the sprite depth.
{
  const { planes, lines } = scene();
  fill(planes, 1, 100, 100, 140, 140, 8, true);     // BG2 hi, mode-1 priority 8 > sprite priority 2 (7)
  const [g] = placeGroups([{ x0: 110, y0: 110, x1: 126, y1: 126, priority: 2 }], planes, lines, SIDE_DEPTH, -3);
  assert.equal(g.z, -3, 'sprite stays at its own depth');
  assert.equal(g.occluded, true, 'still flagged: parts are hidden, so it stays flat');
}
// sprite that beats the playfield (BG1 lo) comes in front of it
{
  const { planes, lines } = scene();
  fill(planes, 0, 100, 100, 140, 140, 6, false);    // BG1 lo priority 6 < 7
  const [g] = placeGroups([{ x0: 110, y0: 110, x1: 126, y1: 126, priority: 2 }], planes, lines, [5, -12, 150, 140, 320, 310, 480, 470], 8);
  assert.equal(g.z, 3.5, 'moved just in front of the layer it beats');
  assert.equal(g.occluded, false);
}
// sprite that beats BG1 hi (OAM priority 3 = 10 > 9) comes in front of the raised high tiles
{
  const { planes, lines } = scene();
  fill(planes, 0, 100, 100, 140, 140, 9, true);
  const [g] = placeGroups([{ x0: 110, y0: 110, x1: 126, y1: 126, priority: 3 }], planes, lines, SIDE_DEPTH, -3);
  assert.equal(g.z, -13.5);
}
console.log('scene ok');
