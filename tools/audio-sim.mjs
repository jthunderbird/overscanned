// node tools/audio-sim.mjs web/public/js/audio.js — counts audio dropouts over 2 simulated minutes.
// Simulates the worklet: emulator at 60.0988 fps paced by a 60 Hz display with occasional slow frames.
const src = (await import('node:fs')).readFileSync(process.argv[2], 'utf8');
const code = src.slice(src.indexOf('const WORKLET = `') + 17, src.indexOf('`;', src.indexOf('const WORKLET')));
let Proc; const posted = [];
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { postMessage: (m) => posted.push(m) }; } };
globalThis.registerProcessor = (n, c) => { Proc = c; };
new Function(code)();
for (const mode of ['old-like none', 'run']) {}
const p = new Proc();
let t = 0, underruns = 0, wasPlaying = false, minC = 1e9, maxC = 0, phase = 0;
const perFrame = 48000 / 60.0988;
let acc = 0, owe = false;
for (let ms = 0; ms < 120000; ms += 128 / 48) {
  // display refresh every 16.67 ms; 1% of frames skipped (slow render)
  while (t <= ms) {
    const frames = Math.random() > 0.01 ? (owe ? 2 : 1) : 0; owe = frames === 0; if (frames) { acc += perFrame * frames; const n = Math.floor(acc); acc -= n; p.port.onmessage({ data: new Int16Array(n * 2).map((_, i) => Math.sin((phase + (i >> 1)) / 20) * 8000) }); phase += n; }
    t += 1000 / 60;
  }
  const L = new Float32Array(128), R = new Float32Array(128);
  p.process([], [[L, R]]);
  if (p.playing === undefined) { if (p.count === 0) underruns++; } else if (wasPlaying && !p.playing) underruns++;
  wasPlaying = p.playing;
  if (ms > 2000) { minC = Math.min(minC, p.count); maxC = Math.max(maxC, p.count); }
}
console.log({ underruns, minC, maxC, ratio: p.ratio?.toFixed(5) });
