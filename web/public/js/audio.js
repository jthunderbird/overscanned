// Streams emulator audio (48 kHz stereo int16) to an AudioWorklet ring buffer.
//
// The emulator runs one frame per display refresh, so it makes audio at a slightly different rate than
// the sound card plays it (a 60 Hz display vs the SNES's 60.1 fps is ~0.16%), and a slow frame adds a
// gap. A buffer that just plays what arrives keeps running dry, which sounds like stutter. Instead the
// worklet builds up a cushion before playing and keeps it level by resampling a touch faster or slower
// (at most 0.5%, inaudible), like RetroArch's dynamic rate control. If it does run dry it fades out
// and waits for the cushion again rather than clicking.
const WORKLET = `
const TARGET = 4800;        // 100 ms cushion
const MAX_ADJUST = 0.005;   // resampling ratio range
class SnesAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 32768;
    this.l = new Float32Array(this.cap);
    this.r = new Float32Array(this.cap);
    this.read = 0; this.write = 0; this.count = 0;
    this.frac = 0;           // fractional read position between read and read + 1
    this.playing = false;
    this.lastL = 0; this.lastR = 0;
    this.ratio = 1;
    this.dropouts = 0;
    this.port.onmessage = (e) => {
      const s = e.data;
      if (s === 'flush') { this.read = this.write = this.count = 0; this.frac = 0; this.playing = false; return; }
      for (let i = 0; i + 1 < s.length; i += 2) {
        if (this.count >= this.cap - 1) { this.read = (this.read + 1) % this.cap; this.count--; }  // drop oldest
        this.l[this.write] = s[i] / 32768;
        this.r[this.write] = s[i + 1] / 32768;
        this.write = (this.write + 1) % this.cap;
        this.count++;
      }
    };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0], R = out[1] || out[0];
    if (!this.playing && this.count >= TARGET) this.playing = true;
    // steer the fill level towards the target, smoothly
    const err = Math.max(-1, Math.min(1, (this.count - TARGET) / TARGET));
    this.ratio += ((1 + err * MAX_ADJUST) - this.ratio) * 0.05;
    for (let i = 0; i < L.length; i++) {
      if (!this.playing || this.count < 2) {
        if (this.playing) { this.playing = false; this.dropouts++; }  // ran dry: fade out, wait for the cushion again
        this.lastL *= 0.995; this.lastR *= 0.995;
        L[i] = this.lastL; R[i] = this.lastR;
        continue;
      }
      const n = (this.read + 1) % this.cap;
      const f = this.frac;
      L[i] = this.lastL = this.l[this.read] + (this.l[n] - this.l[this.read]) * f;
      R[i] = this.lastR = this.r[this.read] + (this.r[n] - this.r[this.read]) * f;
      this.frac += this.ratio;
      if (this.frac >= 1) { this.frac -= 1; this.read = n; this.count--; }
    }
    this.port.postMessage([this.count, this.dropouts]);
    return true;
  }
}
registerProcessor('snes-audio', SnesAudio);
`;

export class Audio {
  constructor() {
    this.ctx = null;
    this.node = null;
    this.buffered = 0;
    this.dropouts = 0;   // times the sound ran dry (shown in the status bar)
    this.volume = 0.8;
    this.muted = false;
  }

  async start() {
    if (this.ctx) {
      if (this.ctx.state !== 'running') await this.ctx.resume();
      return;
    }
    this.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    this.node = new AudioWorkletNode(this.ctx, 'snes-audio', { outputChannelCount: [2] });
    this.gain = this.ctx.createGain();
    this.gain.gain.value = this.volume;
    this.node.connect(this.gain).connect(this.ctx.destination);
    this.node.port.onmessage = (e) => { [this.buffered, this.dropouts] = e.data; };
  }

  push(samples) {
    if (!this.node || !samples) return;
    // the worklet keeps its own level; only refuse audio if something has gone badly wrong (> 300 ms queued)
    if (this.buffered > 48000 * 0.3) return;
    this.node.port.postMessage(samples, [samples.buffer]);
    this.buffered += samples.length / 2;
  }

  flush() { this.node?.port.postMessage('flush'); }

  setVolume(v) {
    this.volume = v;
    if (this.gain) this.gain.gain.value = this.muted ? 0 : v;
  }

  setMuted(m) {
    this.muted = m;
    this.setVolume(this.volume);
  }
}
