// Renders a ROM + save state in the browser app (HD and classic) for visual checks.
// node tools/state-shot.mjs <baseUrl> <rom> <stateFile> <outPrefix> [frames=30] [settingsJson]
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');

const [base, rom, stateFile, out, frames = '30', settings = '{}'] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1024, height: 860 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(base);
await page.evaluate(async ([name, romBytes, stateBytes, frames, settings]) => {
  const h = window.overscanned;
  await h.loadRom(name, new Uint8Array(romBytes));
  h.state.paused = true;
  h.emu.loadState(new Uint8Array(stateBytes));
  for (let i = 0; i < frames; i++) h.emu.runFrame();
  h.setSettings({ ...h.state.settings, ...JSON.parse(settings) });
}, [basename(rom), [...readFileSync(rom)], [...readFileSync(stateFile)], Number(frames), settings]);
await page.waitForTimeout(Number(process.env.WAIT || 5000));  // let auto view settle
const canvas = await page.$('#screen');
await canvas.screenshot({ path: `${out}-hd.png` });
await page.evaluate(() => window.overscanned.setSettings({ ...window.overscanned.state.settings, classic: true }));
await page.waitForTimeout(800);
await canvas.screenshot({ path: `${out}-classic.png` });
console.log(await page.evaluate(() => `${window.overscanned.state.title} · view ${window.overscanned.state.settings.view}${window.overscanned.autoView ? ' → ' + window.overscanned.autoView : ''} · groups ${window.overscanned.renderer.stats.groups}`));
if (errors.length) console.log('errors:', errors.join(' | '));
await browser.close();
