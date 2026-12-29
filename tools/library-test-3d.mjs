// Library test, 3D tier: replays the fast tier's start points in the real app in Chrome on a real
// graphics card, plays the same walk with the keyboard in real time, takes screenshots of the 3D view
// and samples the app's own stats line (fps, emulation and GPU time, hitches, render resolution).
// Adds its results to the fast tier's report folder as report-3d-<gpu>.json and .md.
//
//   node tools/library-test-3d.mjs <fast report dir> --url http://127.0.0.1:PORT/ [--gpu label]
//                                  [--no-shots] [--only text] [--settings json] [--tag name]
// --settings applies setting changes after loading (e.g. '{"hdMode7":false}' for a comparison);
// --tag names this pass in file names (default: the GPU label).
//
// The server at --url must serve the same library the fast tier ran on (ROM_DIR) and an empty
// SAVE_DIR, so no saved state or setting of the user's gets in the way. tools/library-test-gpu.sh
// sets that up on a machine with a graphics card and picks the GPU. Needs Playwright and Chrome.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const reportDir = args[0];
const url = opt('--url');
const gpu = opt('--gpu', 'gpu');
const only = opt('--only');
const startFilter = opt('--start');  // only start points whose name contains this
const shots = !args.includes('--no-shots');
const debug = args.includes('--debug');   // print the renderer's scene decisions once a second
// widescreen on (the app's default since 0.5.0; kept for older builds)
const settingsPatch = { aspect: 'wide', ...(opt('--settings') ? JSON.parse(opt('--settings')) : {}) };
const tag = opt('--tag', gpu);
if (!reportDir || !url) {
  console.error('usage: node tools/library-test-3d.mjs <fast report dir> --url http://127.0.0.1:PORT/ [--gpu label] [--no-shots] [--only text]');
  process.exit(1);
}
const report = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8'));

// the fast tier's walk (library-test.mjs WALK), in key presses; 60 frames = 1 second
const KEY = { B: 'KeyZ', A: 'KeyX', Y: 'KeyA', X: 'KeyS', START: 'Enter', UP: 'ArrowUp', DOWN: 'ArrowDown', LEFT: 'ArrowLeft', RIGHT: 'ArrowRight' };
const WALK = [
  { wait: 150 }, { shot: 'start' },   // (new side areas fade in over about a second)
  { press: 'A', times: 4, gap: 30 }, { press: 'B', times: 4, gap: 30 },
  { hold: 'RIGHT', frames: 90 }, { hold: 'DOWN', frames: 90 }, { hold: 'LEFT', frames: 90 }, { shot: 'walk' }, { hold: 'UP', frames: 90 },
  { press: 'X', gap: 90 }, { shot: 'menu-x' }, { press: 'B', gap: 60 }, { press: 'B', gap: 60 },
  { press: 'START', gap: 90 }, { shot: 'menu-start' }, { press: 'START', gap: 60 }, { press: 'B', gap: 60 },
  { hold: 'LEFT', frames: 90 }, { hold: 'UP', frames: 90 }, { shot: 'end' },
];
const ms = (frames) => Math.round(frames * 1000 / 60);

// Fail rules for the 3D tier (first guesses, tune from real runs)
// Headless Chrome's display isn't locked to a refresh rate, so the app counts 70-190 hitches a minute
// there even at a steady 60 fps (measured 2026-12-29 with sharp mode 7 on and off alike).
const RULES = { minFps: { nvidia: 57, intel: 30 }, maxHitchesPerMinute: 300 };

const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL || 'chrome', headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-gpu', '--autoplay-policy=no-user-gesture-required', ...(process.env.CHROME_FLAGS || '').split(' ').filter(Boolean)],
});
const out = { started: new Date().toISOString(), gpu, url, runs: [] };
for (const g of report.games) {
  if (only && !g.path.toLowerCase().includes(only.toLowerCase())) continue;
  for (const run of g.runs) {
    if (!run.stateFile || (startFilter && !run.start.includes(startFilter))) continue;
    const dir = join(reportDir, dirname(run.stateFile), `3d-${tag}`);
    mkdirSync(dir, { recursive: true });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // a 404 is the app asking the empty save folder for a save: expected
    page.on('console', (m) => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errors.push(m.text()); });
    const result = { path: g.path, type: g.type, start: run.start, shots: [], samples: [] };
    try {
      await page.goto(url);
      await page.waitForFunction(() => window.overscanned, null, { timeout: 30000 });
      result.renderer = await page.evaluate(async ([path, state, patch]) => {
        const o = window.overscanned;
        const res = await fetch(`api/rom?path=${encodeURIComponent(path)}`);
        await o.loadRom(path.split('/').pop(), new Uint8Array(await res.arrayBuffer()), { kind: 'server', id: path });
        const bytes = Uint8Array.from(atob(state), (c) => c.charCodeAt(0));
        if (!o.emu.loadState(bytes)) throw new Error('state did not load');
        document.querySelector('#drop').hidden = true;
        if (patch) o.setSettings({ ...o.state.settings, ...patch });
        return o.renderer?.gpuName || 'none';
      }, [g.path, readFileSync(join(reportDir, run.stateFile)).toString('base64'), settingsPatch]);
      // sample the stats line once a second while the script runs
      const timer = setInterval(async () => {
        try {
          result.samples.push(await page.evaluate(() => document.querySelector('#stats').textContent));
          if (debug) console.log(await page.evaluate(() => { const o = window.overscanned, r = o.renderer, s = o.state.settings; const L = r.lines, modes = {}; for (let y = 1; y <= r.visible; y++) { const k = (L[y * 16] >>> 24) & 7; modes[k] = (modes[k] || 0) + 1; } const uiRows = []; for (let y = 1; y <= r.visible; y++) if ((r.uiLines[y >> 5] >>> (y & 31)) & 1) uiRows.push(y); return JSON.stringify({ ui: uiRows.length ? uiRows[0] + '-' + uiRows[uiRows.length - 1] + ' (' + uiRows.length + ')' : '', e: r.ext, sig: r.setupSig, modes, menu: r.menuScreen, sigs: [...(r.fieldSigs || [])], classic: s.classic, aspect: s.aspect, view: o.autoView, ext: r.wantExtend }); }));
        } catch { /* closing */ }
      }, 1000);
      for (const st of WALK) {
        if (st.shot) {
          if (shots) { const f = join(dir, `${st.shot}.png`); await page.screenshot({ path: f }); result.shots.push(f.slice(reportDir.length + 1)); }
        } else if (st.wait) await page.waitForTimeout(ms(st.wait));
        else if (st.hold) { await page.keyboard.down(KEY[st.hold]); await page.waitForTimeout(ms(st.frames)); await page.keyboard.up(KEY[st.hold]); }
        else if (st.press) for (let i = 0; i < (st.times || 1); i++) { await page.keyboard.down(KEY[st.press]); await page.waitForTimeout(70); await page.keyboard.up(KEY[st.press]); await page.waitForTimeout(ms(st.gap)); }
      }
      clearInterval(timer);
    } catch (e) {
      result.error = e.message;
    }
    await page.close();
    // fps, hitches and render scale from the samples (skip the first 3 s while the scene warms up)
    const parsed = result.samples.slice(3).map((s) => ({
      fps: +(s.match(/^(\d+) fps/) || [])[1], emu: +(s.match(/emu ([\d.]+) ms/) || [])[1], gpuMs: +(s.match(/gpu submit ([\d.]+) ms/) || [])[1],
      hitches: +(s.match(/hitches (\d+)/) || [])[1], res: +(s.match(/res (\d+)%/) || [])[1],
    })).filter((p) => p.fps >= 0);
    const avg = (k) => parsed.length ? +(parsed.reduce((a, p) => a + (p[k] || 0), 0) / parsed.length).toFixed(1) : null;
    const fpsSorted = parsed.map((p) => p.fps).sort((a, b) => a - b);
    result.fpsAvg = avg('fps'); result.fpsLow = fpsSorted[Math.floor(fpsSorted.length * 0.05)] ?? null;
    result.emuMs = avg('emu'); result.gpuMs = avg('gpuMs'); result.resAvg = avg('res');
    const h = parsed.length > 1 ? parsed[parsed.length - 1].hitches - parsed[0].hitches : 0;
    result.hitchesPerMinute = parsed.length > 1 ? Math.round(h * 60 / (parsed.length - 1)) : 0;
    result.errors = errors.slice(0, 10);
    const floor = RULES.minFps[gpu] ?? 58;
    result.fails = [];
    if (result.error) result.fails.push(result.error);
    if (result.fpsAvg !== null && result.fpsAvg < floor) result.fails.push(`${result.fpsAvg} fps on average (floor ${floor})`);
    if (result.hitchesPerMinute > RULES.maxHitchesPerMinute) result.fails.push(`${result.hitchesPerMinute} hitches a minute`);
    if (errors.length) result.fails.push(`page errors: ${errors[0].slice(0, 160)}`);
    delete result.samples;
    out.runs.push(result);
    console.log(`${result.fails.length ? 'RED  ' : 'green'} ${g.path} / ${run.start}: ${result.fpsAvg} fps (low ${result.fpsLow}), emu ${result.emuMs} ms, gpu ${result.gpuMs} ms, res ${result.resAvg}%, hitches ${result.hitchesPerMinute}/min${result.fails.length ? ' | ' + result.fails.join('; ') : ''}`);
  }
}
await browser.close();
out.finished = new Date().toISOString();
writeFileSync(join(reportDir, `report-3d-${tag}.json`), JSON.stringify(out, null, 1));
const red = out.runs.filter((r) => r.fails.length).length;
const md = [`# Library test, 3D tier on ${gpu}${tag !== gpu ? ` (${tag})` : ''} (${out.started.slice(0, 16).replace('T', ' ')})`, '', `**${red} red of ${out.runs.length} runs.** Renderer: ${out.runs[0]?.renderer || '?'}.`, ''];
for (const r of out.runs) {
  md.push(`- **${r.fails.length ? 'RED' : 'green'}** ${r.type} / ${r.path} / ${r.start}: ${r.fpsAvg} fps (5% low ${r.fpsLow}), emu ${r.emuMs} ms, gpu submit ${r.gpuMs} ms, render resolution ${r.resAvg}%, hitches ${r.hitchesPerMinute}/min`);
  for (const f of r.fails) md.push(`  - ${f}`);
  if (r.shots.length) md.push(`  - pictures: ${r.shots.map((s) => `[${s.split('/').pop()}](${s})`).join(' ')}`);
}
writeFileSync(join(reportDir, `report-3d-${tag}.md`), md.join('\n'));
console.log(`\n${red} red of ${out.runs.length} runs. Report: ${join(reportDir, `report-3d-${tag}.md`)}`);
process.exitCode = red ? 2 : 0;
