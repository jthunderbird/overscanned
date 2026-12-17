// End-to-end test of controller-only use against a running server (e.g. the Docker container):
// connects a simulated gamepad, picks a game from the library, plays, uses the menu, saves a state.
// node tools/gamepad-e2e.mjs https://<lan-ip>:8443/ [standard|hat]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const [url, layout = 'standard'] = process.argv.slice(2);
const target = new URL(url).hostname;
const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: target } : undefined;
const browser = await chromium.launch({ proxy, executablePath: process.env.CHROMIUM || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1100, height: 760 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.addInitScript((layout) => {
  const standard = layout === 'standard';
  const pad = {
    id: standard ? 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)' : 'Generic BT Gamepad (Vendor: 1234 Product: 5678)',
    index: 0, connected: true, mapping: standard ? 'standard' : '', timestamp: 0,
    buttons: Array.from({ length: standard ? 17 : 12 }, () => ({ pressed: false, touched: false, value: 0 })),
    axes: standard ? [0, 0, 0, 0] : [0, 0, 0, 0, 0, 0, 0, 0, 0, 1.2857],
  };
  window.__pad = pad;
  navigator.getGamepads = () => [pad, null, null, null];
  window.__connectPad = () => {
    const ev = new Event('gamepadconnected');
    ev.gamepad = pad;
    window.dispatchEvent(ev);
  };
}, layout);

const setButton = (i, on) => page.evaluate(([i, on]) => { const b = window.__pad.buttons[i]; b.pressed = on; b.value = on ? 1 : 0; }, [i, on]);
const press = async (i, ms = 120) => { await setButton(i, true); await page.waitForTimeout(ms); await setButton(i, false); await page.waitForTimeout(120); };
const setAxis = (i, v) => page.evaluate(([i, v]) => { window.__pad.axes[i] = v; }, [i, v]);
// layout-specific controls
const B = layout === 'standard'
  ? { A: 1, B: 0, START: 9, SELECT: 8, down: () => press(13), right: (ms) => holdButton(15, ms), up: () => press(12) }
  : { A: 0, B: 1, START: 9, SELECT: 8, down: () => hat(0.1428, 120), right: (ms) => hat(-0.4286, ms), up: () => hat(-1, 120) };
async function holdButton(i, ms) { await setButton(i, true); await page.waitForTimeout(ms); await setButton(i, false); await page.waitForTimeout(120); }
async function hat(v, ms) { await setAxis(9, v); await page.waitForTimeout(ms); await setAxis(9, 1.2857); await page.waitForTimeout(120); }

const step = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`);

await page.goto(url);
await page.waitForTimeout(1500);
step('secure context (controllers + audio allowed)', await page.evaluate(() => window.isSecureContext));
await page.evaluate(() => window.__connectPad());
await page.waitForTimeout(300);
const padText = await page.textContent('#pad-status');
step('controller detected on connect', padText.includes('ready'), padText.trim());
const libItems = await page.$$eval('#library li .label', (els) => els.map((e) => e.textContent));
step('library lists server ROMs', libItems.some((l) => l.includes('Village Test')), libItems.join(' | '));

// first item is the server ROM (no "continue" on first visit): press A
const idx = libItems.findIndex((l) => l.includes('Village Test'));
for (let i = 0; i < idx; i++) await B.down();
await press(B.A);
await page.waitForFunction(() => window.overscanned.emu?.loaded, null, { timeout: 20000 });
const title = await page.evaluate(() => window.overscanned.state.title);
step('game launched with A button', title === 'OVERSCANNED VILLAGE', title);

await page.waitForFunction(() => window.overscanned.emu.sprites().length > 0, null, { timeout: 20000 });
const x0 = await page.evaluate(() => window.overscanned.emu.sprites()[0]?.x);
await B.right(900);
const x1 = await page.evaluate(() => window.overscanned.emu.sprites()[0]?.x);
step('d-pad moves the player in game', x1 > x0, `x ${x0} -> ${x1}`);

// Select + Start opens the menu
await setButton(B.SELECT, true); await setButton(B.START, true);
await page.waitForTimeout(200);
await setButton(B.SELECT, false); await setButton(B.START, false);
await page.waitForTimeout(200);
step('Select+Start opens the menu', await page.evaluate(() => !document.querySelector('#menu').hidden));
const xMenu = await page.evaluate(() => window.overscanned.emu.sprites()[0]?.x);
await B.right(500);
const xMenu2 = await page.evaluate(() => window.overscanned.emu.sprites()[0]?.x);
step('game is paused while the menu is open', xMenu === xMenu2);

// Save state (item 1)
await B.down();
await press(B.A);
await page.waitForTimeout(600);
const toast = await page.textContent('#toast');
step('save state from the menu', toast.includes('saved'), toast);

// back in game: open menu, go to "View" (item 3), toggle to Classic, B to close
await setButton(B.SELECT, true); await setButton(B.START, true); await page.waitForTimeout(200);
await setButton(B.SELECT, false); await setButton(B.START, false); await page.waitForTimeout(200);
await B.down(); await B.down(); await B.down();
await press(B.A);
const classic = await page.evaluate(() => window.overscanned.state.settings.classic);
await press(B.B);
const closed = await page.evaluate(() => document.querySelector('#menu').hidden);
step('toggle HD/Classic in the menu, B closes it', classic === true && closed);

await page.screenshot({ path: process.env.SHOT || 'gamepad-e2e.png' });
step('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
