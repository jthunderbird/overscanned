// Loads several ROMs in headless Chromium, runs them in HD and classic modes, and reports page errors.
// node tools/smoke.mjs <baseUrl> <rom>...
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
const [base, ...roms] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(m.text()); });
await page.goto(base);
let failed = 0;
for (const rom of roms) {
  errors.length = 0;
  const bytes = [...readFileSync(rom)];
  await page.evaluate(async ([name, data]) => window.overscanned.loadRom(name, new Uint8Array(data)), [basename(rom), bytes]);
  await page.waitForTimeout(1200);
  await page.keyboard.press('Tab');
  await page.waitForTimeout(400);
  await page.keyboard.press('Tab');
  await page.waitForTimeout(400);
  const info = await page.evaluate(() => ({ title: window.overscanned.state.title, loaded: window.overscanned.emu.loaded, frame: window.overscanned.emu.captureFrame() }));
  const ok = info.loaded && info.frame > 0 && errors.length === 0;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${basename(rom).padEnd(36)} frames=${info.frame} title="${info.title}" ${errors.slice(0, 2).join(' | ')}`);
}
await browser.close();
process.exit(failed ? 1 : 0);
