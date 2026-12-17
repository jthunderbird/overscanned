// Tests the WebHID Switch controller driver without hardware: report parsing in Node, then (when
// Playwright is available) the page with a fake navigator.hid Pro Controller.
// node tools/hidpads-test.mjs [baseUrl]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { parseReport } from '../web/public/js/hid-pads.js';

// --- full report 0x30 (data without report id)
const full = (right, shared, left, lx = 2048, ly = 2048) => {
  const d = new Uint8Array(48);
  d[2] = right; d[3] = shared; d[4] = left;
  d[5] = lx & 0xff; d[6] = ((lx >> 8) & 0x0f) | ((ly & 0x0f) << 4); d[7] = ly >> 4;
  d[8] = 0x00; d[9] = 0x08; d[10] = 0x80;  // right stick centred
  return new DataView(d.buffer);
};
let s = parseReport(0x30, full(0x08, 0, 0x02));
assert.equal(s.buttons[1], true, 'Switch A (right face) -> standard 1');
assert.equal(s.buttons[12], true, 'd-pad up');
assert.equal(s.buttons.filter(Boolean).length, 2);
assert.ok(Math.abs(s.axes[0]) < 0.01 && Math.abs(s.axes[1]) < 0.01, 'centred stick');
s = parseReport(0x30, full(0x04 | 0x01, 0x10 | 0x02, 0x40, 2048 - 1500, 2048 + 1500));
assert.deepEqual([0, 2, 4, 9, 16].map((i) => s.buttons[i]), [true, true, true, true, true], 'B Y L + Home');
assert.ok(s.axes[0] < -0.9 && s.axes[1] < -0.9, 'stick left/up');
// sticks absent (SNES controller) read as centred
s = parseReport(0x30, new DataView(new Uint8Array(48).buffer));
assert.deepEqual(s.axes, [0, 0, 0, 0]);

// --- simple report 0x3F
const simple = new Uint8Array(11);
simple[0] = 0x02; simple[1] = 0x02; simple[2] = 6;  // A, Plus, hat left
for (let o = 3; o < 11; o += 2) { simple[o] = 0x00; simple[o + 1] = 0x80; }
s = parseReport(0x3f, new DataView(simple.buffer));
assert.deepEqual([1, 9, 14].map((i) => s.buttons[i]), [true, true, true]);
simple[2] = 8;  // neutral hat
s = parseReport(0x3f, new DataView(simple.buffer));
assert.equal(s.buttons.slice(12, 16).some(Boolean), false);
assert.equal(parseReport(0x21 + 0x50, new DataView(new ArrayBuffer(4))), null);
console.log('parse ok');

// --- page with a fake Pro Controller over WebHID
const [base] = process.argv.slice(2);
let chromium = null;
try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch { /* optional */ }
if (!base || !chromium) {
  console.log('browser check skipped (needs a base URL and playwright)');
  process.exit(0);
}
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const sent = [];
    class FakeDevice extends EventTarget {
      constructor() { super(); this.vendorId = 0x057e; this.productId = 0x2009; this.productName = 'Pro Controller'; this.opened = false; }
      async open() { this.opened = true; }
      async sendReport(id, data) {
        sent.push([id, [...data]]);
        if (id === 0x80) throw new DOMException('no such report on Bluetooth', 'NotAllowedError');
      }
    }
    const dev = new FakeDevice();
    const hid = new EventTarget();
    hid.getDevices = async () => [dev];  // granted on an earlier visit
    hid.requestDevice = async () => [dev];
    Object.defineProperty(navigator, 'hid', { value: hid });
    // the browser's own Gamepad API also sees the same controller (as on Windows): must be dropped
    const native = { id: 'Pro Controller (STANDARD GAMEPAD Vendor: 057e Product: 2009)', index: 0, connected: true, mapping: 'standard',
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })), axes: [0, 0, 0, 0] };
    navigator.getGamepads = () => [native, null, null, null];
    window.__hid = { dev, sent, press(right, shared, left) {
      const d = new Uint8Array(48); d[2] = right; d[3] = shared; d[4] = left;
      d[5] = 0; d[6] = 0x08; d[7] = 0x80; d[8] = 0; d[9] = 0x08; d[10] = 0x80;
      const ev = new Event('inputreport'); ev.reportId = 0x30; ev.data = new DataView(d.buffer); ev.device = dev;
      dev.dispatchEvent(ev);
    } };
  });
  await page.goto(base);
  await page.waitForFunction(() => window.overscanned?.input.pads().some((p) => p.hid), null, { timeout: 5000 });
  // before our driver gets data, the browser's own view of the controller stays in use
  let pads = await page.evaluate(() => window.overscanned.input.pads().map((p) => p.id));
  assert.equal(pads.length, 2, `browser pad kept until direct data arrives: ${pads.join(' | ')}`);
  // a silent controller gets woken up with the full-report mode (once), and nothing else
  await page.waitForFunction(() => window.__hid.sent.some(([id]) => id === 0x01), null, { timeout: 3000 });
  const sent = await page.evaluate(() => window.__hid.sent);
  assert.ok(sent.some(([id, d]) => id === 0x01 && d[9] === 0x03 && d[10] === 0x30), 'full report mode requested');
  assert.ok(!sent.some(([id, d]) => id === 0x01 && d[9] === 0x30), 'no player-light command');
  await page.evaluate(() => window.__hid.press(0x08, 0, 0x02));  // A + up
  pads = await page.evaluate(() => window.overscanned.input.pads().map((p) => p.id));
  assert.equal(pads.length, 1, `duplicate browser pad dropped once direct data flows: ${pads.join(' | ')}`);
  const mask = await page.evaluate(() => window.overscanned.input.poll()[0]);
  assert.equal(mask, (1 << 8) | (1 << 4), 'SNES A + Up');
  await page.evaluate(() => window.__hid.press(0, 0x10, 0));      // Home opens the menu path
  assert.equal(await page.evaluate(() => (window.overscanned.input.uiPoll().held >> 12) & 1), 1, 'Home -> menu button');
  await page.evaluate(() => window.__hid.press(0, 0, 0));
  // the Controllers screen offers the direct connection
  await page.click('#pads-btn');
  await page.waitForSelector('.ctl-hid');
  await page.click('.ctl-hid');
  await page.waitForFunction(() => document.querySelector('.ctl-hid-msg').textContent.length > 0);
  assert.match(await page.textContent('.ctl-live'), /Switch Pro Controller/);
  assert.match(await page.textContent('.ctl-live'), /direct connection/);
  await page.click('.ctl-diag summary');
  await page.waitForTimeout(400);
  const diag = await page.textContent('.ctl-diag-out');
  assert.match(diag, /reports=\d+ lastId=0x30/);
  assert.match(diag, /P1: "Switch Pro Controller/);
  // unplug
  await page.evaluate(() => { const e = new Event('disconnect'); e.device = window.__hid.dev; navigator.hid.dispatchEvent(e); });
  assert.equal(await page.evaluate(() => window.overscanned.input.pads().filter((p) => p.hid).length), 0);
  assert.deepEqual(errors, []);
  console.log('browser ok');
} finally {
  await browser.close();
}
