// Drives the web app in headless Chromium and saves screenshots.
// node tools/screenshot.mjs <url> <outPrefix> [--hold=ArrowRight:1500] [--settings=json] [--classic]
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const [url, out = 'shot', ...flags] = process.argv.slice(2);
const opt = Object.fromEntries(flags.map((f) => {
  const [k, ...v] = f.replace(/^--/, '').split('=');
  return [k, v.join('=') || true];
}));

const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: Number(opt.w || 1280), height: Number(opt.h || 860) } });
const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
await page.goto(url);
await page.waitForFunction(() => window.overscanned?.emu?.loaded, null, { timeout: 30000 });
if (opt.settings) await page.evaluate((s) => window.overscanned.setSettings({ ...window.overscanned.state.settings, ...JSON.parse(s) }), opt.settings);
if (opt.preset) await page.click(`[data-preset="${opt.preset}"]`);
if (opt.classic) await page.keyboard.press('Tab');
await page.waitForTimeout(Number(opt.wait || 1500));
if (opt.hold) {
  for (const h of String(opt.hold).split(',')) {
    const [key, ms] = h.split(':');
    await page.keyboard.down(key);
    await page.waitForTimeout(Number(ms || 500));
    await page.keyboard.up(key);
  }
}
if (opt.jump) {
  await page.keyboard.press('KeyZ');
  await page.waitForTimeout(Number(opt.jump));
}
if (opt.pause) await page.keyboard.press('KeyP');
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}.png` });
const stats = await page.evaluate(() => document.querySelector('#stats').textContent + ' | ' + document.querySelector('#title').textContent);
console.log(stats);
console.log(logs.filter((l) => !l.includes('[core]')).slice(0, 30).join('\n'));
await browser.close();
