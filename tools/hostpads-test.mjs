// Tests host controller support without hardware: fakes /dev/input/js* with FIFOs and a sysfs tree,
// writes joystick events, and checks the server's /api/pads stream.
// node tools/hostpads-test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, openSync, writeSync, closeSync, rmSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { parseBitmap, joydevLayout, makeTranslator } from '../server/hostpads.mjs';

const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'hostpads-'));
const dev = join(root, 'dev'), sys = join(root, 'sys');
mkdirSync(dev);

const bitmap = (codes) => {
  const words = [];
  for (const c of codes) words[c >> 6] = (words[c >> 6] || 0n) | (1n << BigInt(c & 63));
  const out = [];
  for (let i = words.length - 1; i >= 0; i--) out.push((words[i] || 0n).toString(16));
  return out.join(' ');
};

function fakePad(node, name, keys, abs) {
  const d = join(sys, node, 'device');
  mkdirSync(join(d, 'capabilities'), { recursive: true });
  mkdirSync(join(d, 'id'), { recursive: true });
  writeFileSync(join(d, 'name'), name + '\n');
  writeFileSync(join(d, 'capabilities/key'), bitmap(keys) + '\n');
  writeFileSync(join(d, 'capabilities/abs'), bitmap(abs) + '\n');
  writeFileSync(join(d, 'id/vendor'), '045e\n');
  writeFileSync(join(d, 'id/product'), '0b13\n');
  execFileSync('mkfifo', [join(dev, node)]);
}

const ev = (type, number, value) => {
  const b = Buffer.alloc(8);
  b.writeUInt32LE(0, 0); b.writeInt16LE(value, 4); b[6] = type; b[7] = number;
  return b;
};
const BUTTON = 1, AXIS = 2;

// --- unit: bitmap parsing and joydev numbering
assert.deepEqual(parseBitmap('3 1', 64), [0, 64, 65]);
assert.deepEqual(parseBitmap('3 1', 32), [0, 32, 33]);
const xbox = { keys: [0x130, 0x131, 0x133, 0x134, 0x136, 0x137, 0x13a, 0x13b, 0x13c, 0x13d, 0x13e], abs: [0, 1, 2, 3, 4, 5, 0x10, 0x11] };
const lay = joydevLayout(parseBitmap(bitmap(xbox.keys)), parseBitmap(bitmap(xbox.abs)));
assert.deepEqual(lay.buttons, xbox.keys);
assert.deepEqual(lay.axes, xbox.abs);
// BTN_MISC range goes after BTN_JOYSTICK and up
assert.deepEqual(joydevLayout([0x100, 0x120, 0x130], []).buttons, [0x120, 0x130, 0x100]);

const t = makeTranslator(lay);
assert.equal(t.mapping, 'standard');
const raw = { buttons: new Array(11).fill(0), axes: new Array(8).fill(0) };
raw.axes[2] = -32767; raw.axes[5] = -32767;   // triggers at rest
raw.buttons[3] = 1;                            // BTN_WEST -> standard 2 (left face = SNES Y)
raw.axes[7] = -32767;                          // hat up
raw.axes[5] = 32767;                           // right trigger pressed
let s = t.translate(raw);
assert.equal(s.buttons[2], true);
assert.equal(s.buttons[12], true, 'hat up -> d-pad up');
assert.equal(s.buttons[7], true, 'RZ trigger -> R2');
assert.equal(s.buttons[6], false);

const generic = makeTranslator(joydevLayout([0x120, 0x121, 0x122, 0x123], [0, 1, 0x10, 0x11]));
assert.equal(generic.mapping, '');
s = generic.translate({ buttons: [1, 0, 0, 0], axes: [0, 0, 32767, 0] });
assert.deepEqual(s.hat, [1, 0]);
assert.equal(s.buttons[0], true);
console.log('unit ok');

// --- end to end: server + fake device + SSE stream
fakePad('js0', 'Xbox Wireless Controller', xbox.keys, xbox.abs);
const port = 20000 + Math.floor(Math.random() * 20000);
const here = fileURLToPath(new URL('.', import.meta.url));
const server = spawn(process.execPath, [join(here, '../server/server.mjs')], {
  env: { ...process.env, PORT: String(port), TLS: '0', HOST_PADS_DEV: dev, HOST_PADS_SYS: sys, SAVE_DIR: join(root, 'saves') },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let log = '';
server.stdout.on('data', (d) => { log += d; });
const cleanup = () => { server.kill(); rmSync(root, { recursive: true, force: true }); };

try {
  await new Promise((r) => setTimeout(r, 500));
  const info = await (await fetch(`http://127.0.0.1:${port}/api/info`)).json();
  assert.equal(info.hostPads, true);

  const res = await fetch(`http://127.0.0.1:${port}/api/pads`);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const next = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    for (;;) {
      let m;
      while ((m = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, m); buf = buf.slice(m + 2);
        const line = block.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const data = JSON.parse(line.slice(6));
        if (pred(data)) return data;
      }
      if (Date.now() > end) throw new Error('timed out waiting for pad state');
      const { value, done } = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ value: undefined }), 200))]);
      if (done) throw new Error('stream ended');
      if (value) buf += dec.decode(value, { stream: true });
    }
  };

  // opening the FIFO for writing lets the server's open() complete, like a pad appearing
  const fd = openSync(join(dev, 'js0'), 'w');
  // init burst, as the kernel sends on open
  writeSync(fd, Buffer.concat([...xbox.keys.map((_, i) => ev(BUTTON | 0x80, i, 0)), ...xbox.abs.map((_, i) => ev(AXIS | 0x80, i, i === 2 || i === 5 ? -32767 : 0))]));
  let list = await next((l) => l.length === 1);
  assert.equal(list[0].mapping, 'standard');
  assert.match(list[0].id, /^Xbox Wireless Controller \(host js0/);
  assert.equal(list[0].buttons.length, 17);
  assert.ok(list[0].buttons.every((b) => b === 0), 'nothing pressed at rest');

  writeSync(fd, ev(BUTTON, 0, 1));            // BTN_SOUTH
  list = await next((l) => l[0]?.buttons[0] === 1);
  writeSync(fd, Buffer.concat([ev(BUTTON, 0, 0), ev(AXIS, 0, -32767)]));  // release, stick left
  list = await next((l) => l[0]?.buttons[0] === 0 && l[0].axes[0] === -1);

  const t0 = performance.now();
  writeSync(fd, ev(BUTTON, 7, 1));            // START (joydev index 7)
  list = await next((l) => l[0]?.buttons[9] === 1);
  console.log(`event -> stream latency ${(performance.now() - t0).toFixed(1)} ms`);

  // browser: the page picks the host pad up without any local gamepad (needs playwright; optional)
  let chromium = null;
  try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch { console.log('playwright not found: browser check skipped'); }
  if (chromium) {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForFunction(() => window.overscanned?.input.pads().some((p) => p.host), null, { timeout: 5000 });
      assert.match(await page.textContent('#pad-status'), /Xbox Wireless Controller \(host\)/);
      writeSync(fd, Buffer.concat([ev(BUTTON, 7, 0), ev(AXIS, 0, 0), ev(BUTTON, 1, 1)]));  // release START + stick, press BTN_EAST (SNES A)
      await page.waitForFunction(() => window.overscanned.input.poll()[0] === (1 << 8), null, { timeout: 3000 });
      assert.deepEqual(errors, []);
      writeSync(fd, ev(BUTTON, 1, 0));
      console.log('browser ok');
    } finally {
      await browser.close();
    }
  }

  closeSync(fd);                              // writer gone = pad switched off
  rmSync(join(dev, 'js0'));
  list = await next((l) => l.length === 0);
  reader.cancel();
  assert.match(log, /host controller connected: Xbox Wireless Controller/);
  assert.match(log, /host controller disconnected/);
  console.log('end-to-end ok');
} finally {
  cleanup();
}
