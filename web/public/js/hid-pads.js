// Nintendo controllers over WebHID (Chrome / Edge on desktop): our own driver, like SDL's in native
// emulators. The browser's standard Gamepad API misses Switch controllers in some setups (notably
// Chrome on Linux), so the page can read them directly instead.
//
// The user grants access once with the browser's device chooser ("Connect" in the Controllers screen);
// after that the controller is opened automatically on every visit and whenever it reconnects.
// Protocol: https://github.com/dekuNukem/Nintendo_Switch_Reverse_Engineering
const NINTENDO = 0x057e;
export const NINTENDO_PRODUCTS = {
  0x2009: 'Switch Pro Controller',
  0x2006: 'Joy-Con (L)',
  0x2007: 'Joy-Con (R)',
  0x2017: 'SNES Controller (Switch Online)',
  0x2019: 'N64 Controller (Switch Online)',
  0x201e: 'Genesis Controller (Switch Online)',
};

const NEUTRAL_RUMBLE = [0x00, 0x01, 0x40, 0x40, 0x00, 0x01, 0x40, 0x40];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex4 = (n) => n.toString(16).padStart(4, '0');

// standard gamepad indices: 0 B(bottom) 1 A(right) 2 Y(left) 3 X(top) 4 L 5 R 6 ZL 7 ZR 8 - 9 + 10 LS 11 RS
// 12 up 13 down 14 left 15 right 16 Home 17 Capture. Switch and SNES share positions and labels.
const FULL_MAP = [  // [byte, mask, standard index] for input reports 0x21 / 0x30 / 0x31
  [2, 0x04, 0], [2, 0x08, 1], [2, 0x01, 2], [2, 0x02, 3], [4, 0x40, 4], [2, 0x40, 5], [4, 0x80, 6], [2, 0x80, 7],
  [3, 0x01, 8], [3, 0x02, 9], [3, 0x08, 10], [3, 0x04, 11],
  [4, 0x02, 12], [4, 0x01, 13], [4, 0x08, 14], [4, 0x04, 15], [3, 0x10, 16], [3, 0x20, 17],
];
const SIMPLE_MAP = [  // report 0x3F (simple HID mode, before the full mode is switched on)
  [0, 0x01, 0], [0, 0x02, 1], [0, 0x04, 2], [0, 0x08, 3], [0, 0x10, 4], [0, 0x20, 5], [0, 0x40, 6], [0, 0x80, 7],
  [1, 0x01, 8], [1, 0x02, 9], [1, 0x04, 10], [1, 0x08, 11], [1, 0x10, 16], [1, 0x20, 17],
];
const HAT = [[12], [12, 15], [15], [13, 15], [13], [13, 14], [14], [12, 14]];

// Parses one input report (data without the report id) into { buttons: bool[18], axes: number[4] }.
export function parseReport(reportId, d) {
  const buttons = new Array(18).fill(false);
  const axes = [0, 0, 0, 0];
  const u8 = (i) => (i < d.byteLength ? d.getUint8(i) : 0);
  if (reportId === 0x30 || reportId === 0x21 || reportId === 0x31) {
    for (const [byte, mask, i] of FULL_MAP) if (u8(byte) & mask) buttons[i] = true;
    const stick = (o) => {
      const x = u8(o) | ((u8(o + 1) & 0x0f) << 8), y = (u8(o + 1) >> 4) | (u8(o + 2) << 4);
      return [x, y];
    };
    const norm = (v) => Math.max(-1, Math.min(1, (v - 2048) / 1600));
    const [lx, ly] = stick(5), [rx, ry] = stick(8);
    // all-zero sticks = controller without them (SNES / Genesis)
    if (lx || ly) { axes[0] = norm(lx); axes[1] = -norm(ly); }
    if (rx || ry) { axes[2] = norm(rx); axes[3] = -norm(ry); }
    return { buttons, axes };
  }
  if (reportId === 0x3f) {
    for (const [byte, mask, i] of SIMPLE_MAP) if (u8(byte) & mask) buttons[i] = true;
    for (const i of HAT[u8(2)] || []) buttons[i] = true;
    if (d.byteLength >= 11) {
      const n = (o) => Math.max(-1, Math.min(1, (d.getUint16(o, true) - 0x8000) / 0x6000));
      axes[0] = n(3); axes[1] = n(5); axes[2] = n(7); axes[3] = n(9);
    }
    return { buttons, axes };
  }
  return null;
}

export class HidPads {
  constructor({ onConnect, onDisconnect } = {}) {
    this.onConnect = onConnect;
    this.onDisconnect = onDisconnect;
    this.pads = new Map();  // HIDDevice -> pad
    this.serial = 0;
    this.lastError = '';
  }

  get supported() {
    return !!(navigator.hid && window.isSecureContext);
  }

  // opens controllers granted on earlier visits and follows (re)connections
  async init() {
    if (!this.supported || this.started) return;
    this.started = true;
    navigator.hid.addEventListener('connect', (e) => this.open(e.device));
    navigator.hid.addEventListener('disconnect', (e) => this.close(e.device));
    for (const d of await navigator.hid.getDevices()) await this.open(d);
  }

  // shows the browser's device chooser (needs a click)
  async request() {
    this.lastError = '';
    if (!this.supported) throw new Error('This browser has no WebHID (use Chrome or Edge on a computer)');
    const devices = await navigator.hid.requestDevice({ filters: [{ vendorId: NINTENDO }] });
    for (const d of devices) await this.open(d);
    return devices.length;
  }

  async open(device) {
    if (device.vendorId !== NINTENDO || this.pads.has(device)) return;
    const name = NINTENDO_PRODUCTS[device.productId] || device.productName || 'Nintendo controller';
    const pad = {
      id: `${name} (WebHID Vendor: ${hex4(device.vendorId)} Product: ${hex4(device.productId)})`,
      name, index: 200 + this.serial++, connected: true, hid: true, mapping: 'standard', timestamp: 0,
      buttons: Array.from({ length: 18 }, () => ({ pressed: false, touched: false, value: 0 })),
      axes: [0, 0, 0, 0], device, counter: 0, gotReport: false,
      stats: { reports: 0, lastId: null, lastHex: '', lastAt: 0, sent: [], error: '' },
    };
    this.pads.set(device, pad);
    try {
      if (!device.opened) await device.open();
    } catch (e) {
      this.pads.delete(device);
      this.lastError = `Could not open ${name}: ${e.message}. On Linux your user needs access to /dev/hidraw* (see the tip below).`;
      console.warn(this.lastError);
      return;
    }
    device.addEventListener('inputreport', (e) => {
      const st = pad.stats;
      st.reports++;
      st.lastId = e.reportId;
      st.lastAt = performance.now();
      st.lastHex = [...new Uint8Array(e.data.buffer, e.data.byteOffset, Math.min(12, e.data.byteLength))]
        .map((b) => b.toString(16).padStart(2, '0')).join(' ');
      const s = parseReport(e.reportId, e.data);
      if (!s) return;
      pad.gotReport = true;
      pad.timestamp = performance.now();
      s.buttons.forEach((on, i) => { pad.buttons[i].pressed = on; pad.buttons[i].touched = on; pad.buttons[i].value = on ? 1 : 0; });
      pad.axes = s.axes;
    });
    this.onConnect?.(pad);
    this.handshake(pad);
  }

  async subcommand(pad, id, args = []) {
    const data = new Uint8Array(10 + args.length);
    data[0] = pad.counter++ & 0x0f;
    data.set(NEUTRAL_RUMBLE, 1);
    data[9] = id;
    data.set(args, 10);
    try {
      await pad.device.sendReport(0x01, data);
      pad.stats.sent.push(`0x${id.toString(16)}`);
    } catch (e) {
      pad.stats.sent.push(`0x${id.toString(16)} failed`);
    }
    await sleep(30);
  }

  // Listen first. Where an operating-system driver already runs the controller (Linux hid-nintendo,
  // or the browser itself) it is already streaming reports, and extra setup commands only fight that
  // driver. Only a controller that stays silent gets woken up: the USB handshake, then the
  // full-report mode. Nothing else is changed (no player lights, no rumble).
  async handshake(pad) {
    await sleep(600);
    if (pad.stats.reports || !this.pads.has(pad.device)) return;
    for (const cmd of [0x02, 0x03, 0x02, 0x04]) {  // USB only; Bluetooth has no report 0x80
      try { await pad.device.sendReport(0x80, new Uint8Array([cmd])); pad.stats.sent.push(`usb 0x${cmd}`); await sleep(30); } catch { break; }
    }
    await this.subcommand(pad, 0x03, [0x30]);
  }

  close(device) {
    const pad = this.pads.get(device);
    if (!pad) return;
    this.pads.delete(device);
    this.onDisconnect?.(pad);
  }

  list() {
    return [...this.pads.values()];
  }
}
