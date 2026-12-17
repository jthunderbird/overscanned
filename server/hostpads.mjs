// Controllers paired with (or plugged into) the machine running the server.
//
// Reads the Linux joystick interface (/dev/input/js*, world-readable on most distros, so no extra
// groups are needed, also inside a container). Pads come and go as they are paired, connected or
// switched off. Each pad's controls are translated to the W3C "standard gamepad" layout using the
// evdev key/axis codes listed in sysfs, so the browser treats them like any standard pad.
//
// Environment (mostly for tests): HOST_PADS=0 disables, HOST_PADS_DEV (default /dev/input),
// HOST_PADS_SYS (default /sys/class/input).
import { createReadStream, readdirSync, readFileSync, watch } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { arch } from 'node:os';

// evdev codes (linux/input-event-codes.h)
const BTN_MISC = 0x100, BTN_JOYSTICK = 0x120, BTN_GAMEPAD = 0x130, KEY_MAX = 0x2ff;
const BTN = {
  SOUTH: 0x130, EAST: 0x131, NORTH: 0x133, WEST: 0x134, TL: 0x136, TR: 0x137, TL2: 0x138, TR2: 0x139,
  SELECT: 0x13a, START: 0x13b, MODE: 0x13c, THUMBL: 0x13d, THUMBR: 0x13e,
  DPAD_UP: 0x220, DPAD_DOWN: 0x221, DPAD_LEFT: 0x222, DPAD_RIGHT: 0x223,
};
const ABS = { X: 0, Y: 1, Z: 2, RX: 3, RY: 4, RZ: 5, GAS: 9, BRAKE: 10, HAT0X: 0x10, HAT0Y: 0x11 };

// standard gamepad button index -> evdev key code
const STANDARD_BUTTONS = [BTN.SOUTH, BTN.EAST, BTN.WEST, BTN.NORTH, BTN.TL, BTN.TR, BTN.TL2, BTN.TR2,
  BTN.SELECT, BTN.START, BTN.THUMBL, BTN.THUMBR, BTN.DPAD_UP, BTN.DPAD_DOWN, BTN.DPAD_LEFT, BTN.DPAD_RIGHT, BTN.MODE];

const JS_EVENT_BUTTON = 0x01, JS_EVENT_AXIS = 0x02, JS_EVENT_INIT = 0x80;

// sysfs capability bitmaps: hex words of one machine word each, most significant word first
export function parseBitmap(text, wordBits = /64/.test(arch()) ? 64 : 32) {
  const words = text.trim().split(/\s+/).reverse();
  const set = [];
  words.forEach((w, i) => {
    let v = BigInt('0x' + (w || '0'));
    for (let b = 0; v; b++, v >>= 1n) if (v & 1n) set.push(i * wordBits + b);
  });
  return set;
}

// Button and axis numbering of the joystick interface (drivers/input/joydev.c: axes by code;
// buttons from BTN_JOYSTICK up to KEY_MAX, then BTN_MISC up to BTN_JOYSTICK).
export function joydevLayout(keyBits, absBits) {
  const keys = new Set(keyBits);
  const buttons = [];
  for (let c = BTN_JOYSTICK; c <= KEY_MAX; c++) if (keys.has(c)) buttons.push(c);
  for (let c = BTN_MISC; c < BTN_JOYSTICK; c++) if (keys.has(c)) buttons.push(c);
  const axes = [...absBits].filter((c) => c < 0x40).sort((a, b) => a - b);
  return { buttons, axes };
}

// Builds the function that turns raw joystick state into a gamepad snapshot.
export function makeTranslator(layout) {
  const { buttons: btnCodes, axes: axisCodes } = layout;
  const has = (c) => btnCodes.includes(c);
  const hasAxis = (c) => axisCodes.includes(c);
  const standard = has(BTN.SOUTH) && has(BTN.EAST);
  const btnIndex = new Map(btnCodes.map((c, i) => [c, i]));
  const axisIndex = new Map(axisCodes.map((c, i) => [c, i]));
  const axis = (raw, code) => (axisIndex.has(code) ? raw.axes[axisIndex.get(code)] / 32767 : 0);
  const hatX = hasAxis(ABS.HAT0X), hatY = hasAxis(ABS.HAT0Y);

  if (!standard) {
    // generic pad: pass controls through in joystick order; the browser guesses and can remap.
    // A POV hat is reported separately so the d-pad works without remapping.
    return {
      mapping: '',
      translate(raw) {
        return {
          buttons: raw.buttons.map((v) => !!v),
          axes: raw.axes.map((v) => v / 32767),
          hat: hatX || hatY ? [axis(raw, ABS.HAT0X), axis(raw, ABS.HAT0Y)] : null,
        };
      },
    };
  }

  // analog triggers: Z/RZ when the right stick is on RX/RY, or GAS/BRAKE (Xbox over Bluetooth)
  const triggerAxes = hasAxis(ABS.BRAKE) && hasAxis(ABS.GAS) ? [ABS.BRAKE, ABS.GAS]
    : hasAxis(ABS.RX) && hasAxis(ABS.Z) && hasAxis(ABS.RZ) ? [ABS.Z, ABS.RZ] : null;
  const rightStick = hasAxis(ABS.RX) ? [ABS.RX, ABS.RY] : [ABS.Z, ABS.RZ];
  return {
    mapping: 'standard',
    translate(raw) {
      const buttons = STANDARD_BUTTONS.map((c) => btnIndex.has(c) && !!raw.buttons[btnIndex.get(c)]);
      if (triggerAxes) {
        // resting triggers read -1 (or 0 on some drivers); count as pressed past the middle
        if (!has(BTN.TL2) && axis(raw, triggerAxes[0]) > 0) buttons[6] = true;
        if (!has(BTN.TR2) && axis(raw, triggerAxes[1]) > 0) buttons[7] = true;
      }
      if (hatY) { const v = axis(raw, ABS.HAT0Y); if (v < -0.5) buttons[12] = true; if (v > 0.5) buttons[13] = true; }
      if (hatX) { const v = axis(raw, ABS.HAT0X); if (v < -0.5) buttons[14] = true; if (v > 0.5) buttons[15] = true; }
      const axes = [axis(raw, ABS.X), axis(raw, ABS.Y)];
      if (!triggerAxes || rightStick[0] !== ABS.Z) axes.push(axis(raw, rightStick[0]), axis(raw, rightStick[1]));
      else axes.push(0, 0);
      return { buttons, axes, hat: null };
    },
  };
}

const readText = (p) => { try { return readFileSync(p, 'utf8').trim(); } catch { return ''; } };
const q = (v) => Math.round(v * 20) / 20;  // 0.05 steps: enough for menus/remapping, keeps noise down

export class HostPads extends EventEmitter {
  constructor({ dev = process.env.HOST_PADS_DEV || '/dev/input', sys = process.env.HOST_PADS_SYS || '/sys/class/input' } = {}) {
    super();
    this.dev = dev;
    this.sys = sys;
    this.pads = new Map();  // node name (js0) -> pad
    this.serial = 0;
    this.pending = false;
    this.warned = new Set();
  }

  start() {
    this.scan();
    try {
      this.watcher = watch(this.dev, () => setTimeout(() => this.scan(), 300));
    } catch { /* no /dev/input (macOS, Windows, container without the mount): polling still runs */ }
    this.timer = setInterval(() => this.scan(), 3000);
    this.timer.unref?.();
    return this;
  }

  stop() {
    this.watcher?.close();
    clearInterval(this.timer);
    for (const p of this.pads.values()) p.stream.destroy();
    this.pads.clear();
  }

  scan() {
    let nodes = [];
    try { nodes = readdirSync(this.dev).filter((n) => /^js\d+$/.test(n)); } catch { return; }
    for (const node of nodes) if (!this.pads.has(node)) this.open(node);
  }

  open(node) {
    const sysDev = join(this.sys, node, 'device');
    const name = readText(join(sysDev, 'name')) || `Controller ${node}`;
    const layout = joydevLayout(parseBitmap(readText(join(sysDev, 'capabilities/key')) || '0'),
      parseBitmap(readText(join(sysDev, 'capabilities/abs')) || '0'));
    const vendor = readText(join(sysDev, 'id/vendor')), product = readText(join(sysDev, 'id/product'));
    const { mapping, translate } = makeTranslator(layout);
    const pad = {
      node, name, mapping, translate, slot: ++this.serial,
      id: `${name} (host ${node}${vendor ? ` Vendor: ${vendor} Product: ${product}` : ''})`,
      raw: { buttons: new Array(layout.buttons.length).fill(0), axes: new Array(layout.axes.length).fill(0) },
      snapshot: null,
    };
    const stream = createReadStream(join(this.dev, node), { highWaterMark: 8 * 64 });
    pad.stream = stream;
    let rest = Buffer.alloc(0);
    let opened = false;
    stream.on('open', () => {
      opened = true;
      console.log(`host controller connected: ${name} (${node}, ${mapping || 'generic'} layout)`);
      this.changed(pad);
    });
    stream.on('data', (chunk) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      let off = 0;
      for (; off + 8 <= buf.length; off += 8) {
        const value = buf.readInt16LE(off + 4), type = buf[off + 6] & ~JS_EVENT_INIT, number = buf[off + 7];
        if (type === JS_EVENT_BUTTON && number < pad.raw.buttons.length) pad.raw.buttons[number] = value;
        else if (type === JS_EVENT_AXIS && number < pad.raw.axes.length) pad.raw.axes[number] = value;
      }
      rest = buf.subarray(off);
      this.changed(pad);
    });
    const gone = (err) => {
      if (this.pads.get(node) !== pad) return;
      this.pads.delete(node);
      if (opened) {
        this.emit('change');
        console.log(`host controller disconnected: ${name} (${node})`);
      } else if (err && !this.warned.has(node + err.code)) {
        this.warned.add(node + err.code);
        console.warn(`host controller ${node}: cannot read ${join(this.dev, node)} (${err.code})`);
      }
    };
    stream.on('error', gone);
    stream.on('close', gone);
    this.pads.set(node, pad);  // reserve while opening, so a scan doesn't open it twice
  }

  changed(pad) {
    const s = pad.translate(pad.raw);
    const snap = { id: pad.id, name: pad.name, slot: pad.slot, mapping: pad.mapping,
      buttons: s.buttons.map((b) => (b ? 1 : 0)), axes: s.axes.map(q), hat: s.hat && s.hat.map(q) };
    const key = JSON.stringify(snap);
    if (key === pad.key) return;
    pad.key = key;
    pad.snapshot = snap;
    // coalesce bursts (a stick move is several events) into one message
    if (!this.pending) {
      this.pending = true;
      setImmediate(() => { this.pending = false; this.emit('change'); });
    }
  }

  list() {
    return [...this.pads.values()].filter((p) => p.snapshot).map((p) => p.snapshot).sort((a, b) => a.slot - b.slot);
  }
}
