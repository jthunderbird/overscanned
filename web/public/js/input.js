// Keyboard and gamepad input -> SNES joypad bitmasks, plus menu navigation events.
//
// Gamepads (USB or Bluetooth) are picked up automatically as soon as the OS has them connected:
// browsers reveal a pad after its first button press. Controllers paired with the machine running
// the server ("host controllers") are streamed from it and show up here like local pads. Standard-layout pads (Xbox, PlayStation,
// Switch Pro, 8BitDo in X/D-input, most Bluetooth pads) work without setup; anything else gets a
// best-guess layout and can be remapped from the menu (saved per controller model).
import { Pad } from './emulator.js';
import { HidPads } from './hid-pads.js';

export const DEFAULT_KEYS = {
  ArrowUp: Pad.UP, ArrowDown: Pad.DOWN, ArrowLeft: Pad.LEFT, ArrowRight: Pad.RIGHT,
  KeyZ: Pad.B, KeyX: Pad.A, KeyA: Pad.Y, KeyS: Pad.X,
  KeyQ: Pad.L, KeyW: Pad.R, Enter: Pad.START, ShiftRight: Pad.SELECT, ShiftLeft: Pad.SELECT,
};

export const PAD_NAMES = ['B', 'Y', 'Select', 'Start', 'Up', 'Down', 'Left', 'Right', 'A', 'X', 'L', 'R'];
export const MENU_BUTTON = 12;  // extra bit used for the "open menu" button (Home / Guide)

// Standard gamepad layout (https://w3c.github.io/gamepad/#remapping). SNES layout by position:
// bottom face = B, right = A, left = Y, top = X.
const STANDARD = {
  [Pad.B]: [{ b: 0 }], [Pad.A]: [{ b: 1 }], [Pad.Y]: [{ b: 2 }], [Pad.X]: [{ b: 3 }],
  [Pad.L]: [{ b: 4 }, { b: 6 }], [Pad.R]: [{ b: 5 }, { b: 7 }],
  [Pad.SELECT]: [{ b: 8 }], [Pad.START]: [{ b: 9 }],
  [Pad.UP]: [{ b: 12 }, { a: 1, d: -1 }], [Pad.DOWN]: [{ b: 13 }, { a: 1, d: 1 }],
  [Pad.LEFT]: [{ b: 14 }, { a: 0, d: -1 }], [Pad.RIGHT]: [{ b: 15 }, { a: 0, d: 1 }],
  [MENU_BUTTON]: [{ b: 16 }],
};

// Guess for pads without the standard mapping (common for generic Bluetooth pads on Linux/Firefox):
// face buttons 0-3, shoulders 4-7, select/start 8/9, d-pad on axes 0/1 or a POV hat axis.
const FALLBACK = {
  [Pad.B]: [{ b: 1 }], [Pad.A]: [{ b: 0 }], [Pad.Y]: [{ b: 3 }], [Pad.X]: [{ b: 2 }],
  [Pad.L]: [{ b: 4 }, { b: 6 }], [Pad.R]: [{ b: 5 }, { b: 7 }],
  [Pad.SELECT]: [{ b: 8 }, { b: 10 }], [Pad.START]: [{ b: 9 }, { b: 11 }],
  [Pad.UP]: [{ a: 1, d: -1 }, { hat: 'up' }, { b: 12 }], [Pad.DOWN]: [{ a: 1, d: 1 }, { hat: 'down' }, { b: 13 }],
  [Pad.LEFT]: [{ a: 0, d: -1 }, { hat: 'left' }, { b: 14 }], [Pad.RIGHT]: [{ a: 0, d: 1 }, { hat: 'right' }, { b: 15 }],
  [MENU_BUTTON]: [{ b: 16 }, { b: 12, onlyIfMany: true }],
};

const MAP_KEY = 'pad-map:';
const KEYS_KEY = 'keyboard-map';

// The keyboard layout: { KeyboardEvent.code: SNES button }, the user's own if they changed it.
function loadKeys() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEYS_KEY));
    if (raw && typeof raw === 'object') return raw;
  } catch { /* ignore */ }
  return { ...DEFAULT_KEYS };
}

function loadMapping(id) {
  try {
    const raw = localStorage.getItem(MAP_KEY + id);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

// POV hats report one axis with values -1..1 in steps of 2/7 (up = -1, clockwise), >1 when centred.
function hatDirections(v) {
  if (v === undefined || v > 1.05 || v < -1.05) return 0;
  const step = Math.round((v + 1) / (2 / 7));  // 0..7
  const dirs = [['up'], ['up', 'right'], ['right'], ['down', 'right'], ['down'], ['down', 'left'], ['left'], ['up', 'left']];
  return new Set(dirs[step] || []);
}

// Hats reported as an x/y pair (host controllers).
function hatFromXY([x, y]) {
  const dirs = new Set();
  if (y < -0.5) dirs.add('up'); else if (y > 0.5) dirs.add('down');
  if (x < -0.5) dirs.add('left'); else if (x > 0.5) dirs.add('right');
  return dirs.size ? dirs : 0;
}

export class Input {
  constructor() {
    this.keys = loadKeys();
    this.keyCapture = null;  // set while the Controls screen waits for a key to assign
    this.touch = null;       // on-screen controls (touch.js), player 1
    this.held = new Set();
    this.uiPrev = 0;
    this.repeatAt = 0;
    this.onConnect = null;
    this.onDisconnect = null;
    this.capture = null;  // remap wizard hook
    // Turbo (fast-forward while held): a gamepad button index in the standard layout (7 = right
    // trigger), or -1 for none; Tab on the keyboard. That button stops doing its SNES job.
    this.turboButton = 7;
    this.known = new Map();
    this.hostPads = [];
    // Nintendo controllers read directly over WebHID (see hid-pads.js)
    this.hid = new HidPads({
      onConnect: (pad) => this.connected(pad),
      onDisconnect: (pad) => { this.known.delete(pad.index); this.onDisconnect?.(pad); },
    });
    this.tappedUi = new Set();    // key presses not yet seen by the menu poll
    this.tappedGame = new Set();  // ... or by the game poll (very quick taps still register)
    window.addEventListener('keydown', (e) => {
      if (e.target.closest?.('input, select, textarea')) return;
      if (this.keyCapture && !e.repeat) {
        e.preventDefault();
        const done = this.keyCapture;
        this.keyCapture = null;
        done(e.code);
        return;
      }
      if (e.code in this.keys || e.code === 'Escape') {
        this.held.add(e.code);
        if (!e.repeat) { this.tappedUi.add(e.code); this.tappedGame.add(e.code); }
        if (e.code in this.keys) e.preventDefault();
      } else if (e.code === 'Tab') {
        this.held.add('Tab');  // turbo while held
        e.preventDefault();
      }
    });
    window.addEventListener('keyup', (e) => this.held.delete(e.code));
    window.addEventListener('blur', () => this.held.clear());
    window.addEventListener('gamepadconnected', (e) => this.connected(e.gamepad));
    window.addEventListener('gamepaddisconnected', (e) => {
      this.known.delete(e.gamepad.index);
      this.onDisconnect?.(e.gamepad);
    });
  }

  // keyboard layout: which keys press `button`, and changing it (Escape and Tab stay reserved)
  keysFor(button) { return Object.keys(this.keys).filter((c) => this.keys[c] === button); }
  setKey(button, code) {
    if (code === 'Escape' || code === 'Tab') return false;
    for (const c of this.keysFor(button)) delete this.keys[c];
    this.keys[code] = button;   // a key presses one button: taking it from another button moves it
    this.saveKeys();
    return true;
  }
  resetKeys() {
    this.keys = { ...DEFAULT_KEYS };
    try { localStorage.removeItem(KEYS_KEY); } catch { /* ignore */ }
  }
  saveKeys() { try { localStorage.setItem(KEYS_KEY, JSON.stringify(this.keys)); } catch { /* ignore */ } }

  connected(gp) {
    if (this.known.has(gp.index)) return;
    this.known.set(gp.index, gp.id);
    this.onConnect?.(gp, this.layoutName(gp));
  }

  layoutName(gp) {
    if (loadMapping(gp.id)) return gp.host ? 'host controller, custom mapping' : 'custom mapping';
    if (gp.hid) return 'direct connection';
    if (gp.host) return gp.mapping === 'standard' ? 'host controller' : 'host controller, guessed layout (remap from the menu if buttons are wrong)';
    return gp.mapping === 'standard' ? 'standard layout' : 'guessed layout (remap from the menu if buttons are wrong)';
  }

  mappingFor(gp) {
    return loadMapping(gp.id) || (gp.mapping === 'standard' ? STANDARD : FALLBACK);
  }

  saveMapping(id, mapping) {
    try { localStorage.setItem(MAP_KEY + id, JSON.stringify(mapping)); } catch { /* ignore */ }
  }

  clearMapping(id) {
    try { localStorage.removeItem(MAP_KEY + id); } catch { /* ignore */ }
  }

  pads() {
    const list = navigator.getGamepads ? [...navigator.getGamepads()] : [];
    const out = list.filter((g) => g && g.connected);
    for (const g of out) if (!this.known.has(g.index)) this.connected(g);  // some browsers skip the event
    // controllers we read over WebHID replace the browser's own view of the same model
    const hid = this.hid.list();
    if (hid.length) {
      // only once our driver actually receives the controller: otherwise keep the browser's view
      const products = hid.filter((h) => h.gotReport).map((h) => h.id.match(/Product: (\w+)/)[1]);
      for (let i = out.length - 1; i >= 0; i--) {
        const id = out[i].id.toLowerCase();
        if (/057e/.test(id) && products.some((p) => id.includes(p))) out.splice(i, 1);
      }
      out.push(...hid);
    }
    // host controllers, unless this browser runs on the host and already sees the same pad itself
    for (const h of this.hostPads) {
      const name = h.name.toLowerCase();
      if (!out.some((g) => !g.host && g.id.toLowerCase().includes(name))) out.push(h);
    }
    return out;
  }

  getPad(index) {
    return this.hostPads.find((h) => h.index === index) || this.hid.list().find((h) => h.index === index)
      || navigator.getGamepads?.()[index] || null;
  }

  // Subscribes to the server's stream of host controllers (server/hostpads.mjs).
  useHostPads(url = 'api/pads') {
    if (this.hostSource || typeof EventSource === 'undefined') return;
    this.hostSource = new EventSource(url);
    this.hostSource.onmessage = (e) => {
      let list;
      try { list = JSON.parse(e.data); } catch { return; }
      const next = list.map((p) => ({
        id: p.id, name: p.name, index: 100 + p.slot, connected: true, host: true, mapping: p.mapping,
        timestamp: performance.now(), hat: p.hat,
        buttons: p.buttons.map((b) => ({ pressed: !!b, touched: !!b, value: b })),
        axes: p.axes,
      }));
      const before = new Map(this.hostPads.map((h) => [h.index, h]));
      this.hostPads = next;
      for (const h of next) if (!this.known.has(h.index)) this.connected(h);
      for (const [index, h] of before) {
        if (!next.some((n) => n.index === index)) { this.known.delete(index); this.onDisconnect?.(h); }
      }
    };
  }

  padMask(gp) {
    const map = this.mappingFor(gp);
    let mask = 0;
    const hatAxis = gp.axes.length > 9 ? 9 : -1;
    const hat = gp.hat ? hatFromXY(gp.hat) : hatAxis >= 0 ? hatDirections(gp.axes[hatAxis]) : 0;
    for (const [bit, sources] of Object.entries(map)) {
      for (const s of sources) {
        let on = false;
        if (s.b !== undefined) {
          if (s.onlyIfMany && gp.buttons.length <= 16) continue;
          if (s.b === this.turboButton) continue;
          on = !!gp.buttons[s.b]?.pressed;
        } else if (s.a !== undefined) {
          const v = gp.axes[s.a] ?? 0;
          on = s.d < 0 ? v < -0.5 : v > 0.5;
        } else if (s.hat && hat) {
          on = hat.has(s.hat);
        }
        if (on) { mask |= 1 << Number(bit); break; }
      }
    }
    return mask;
  }

  keyboardMask(tapped = null) {
    let m = 0;
    const codes = tapped ? new Set([...this.held, ...tapped]) : this.held;
    if (tapped) tapped.clear();
    for (const code of codes) {
      if (code in this.keys) m |= 1 << this.keys[code];
      if (code === 'Escape') m |= 1 << MENU_BUTTON;
    }
    return m;
  }

  // Game input: [port0, port1]. Keyboard is player 1, gamepads fill ports in connection order.
  poll() {
    const masks = [(this.keyboardMask(this.tappedGame) | (this.touch?.buttons() ?? 0)) & 0xfff, 0];
    let port = 0;
    for (const gp of this.pads()) {
      if (port > 1) break;
      masks[port] |= this.padMask(gp) & 0xfff;
      port++;
    }
    return masks;
  }

  // Turbo held on any controller or the keyboard (Tab)
  turboHeld() {
    if (this.held.has('Tab') || this.touch?.turbo()) return true;
    if (this.turboButton < 0) return false;
    for (const gp of this.pads()) if (gp.buttons[this.turboButton]?.pressed) return true;
    return false;
  }

  // Menu/navigation input from every source: returns newly pressed bits (with d-pad auto-repeat).
  uiPoll(now = performance.now()) {
    const tapped = this.keyboardMask(this.tappedUi);
    let mask = this.keyboardMask() | (this.touch?.buttons('ui') ?? 0);
    let padMask = 0;
    for (const gp of this.pads()) padMask |= this.padMask(gp);
    if (padMask) this.touch?.otherInput();   // a controller in use: automatic on-screen controls step aside
    mask |= padMask;
    const pressed = (mask & ~this.uiPrev) | (tapped & ~mask);
    const dirs = (1 << Pad.UP) | (1 << Pad.DOWN) | (1 << Pad.LEFT) | (1 << Pad.RIGHT);
    let out = pressed;
    if (pressed & dirs) this.repeatAt = now + 380;
    else if ((mask & dirs) && now >= this.repeatAt) {
      out |= mask & dirs;
      this.repeatAt = now + 110;
    }
    this.uiPrev = mask;
    return { pressed: out, held: mask };
  }

  // Snapshot of raw controls, used by the remap wizard to find "what changed".
  rawState(gp) {
    return { buttons: gp.buttons.map((b) => b.pressed), axes: [...gp.axes] };
  }
}

// Remap wizard: asks for each SNES button in turn and records the pad control that was pressed.
export async function remapController(input, gp, prompt) {
  const order = [Pad.UP, Pad.DOWN, Pad.LEFT, Pad.RIGHT, Pad.B, Pad.A, Pad.Y, Pad.X, Pad.L, Pad.R, Pad.SELECT, Pad.START];
  const mapping = { [MENU_BUTTON]: [{ b: 16 }] };
  const waitRelease = async () => {
    for (;;) {
      const g = input.getPad(gp.index);
      if (!g) throw new Error('Controller disconnected');
      const anyButton = g.buttons.some((b) => b.pressed);
      const anyAxis = g.axes.some((v, i) => Math.abs(v) > 0.5 && !(i === 9 && Math.abs(v) > 1.05));
      if (!anyButton && !anyAxis) return;
      await new Promise((r) => setTimeout(r, 30));
    }
  };
  for (const bit of order) {
    prompt(`Press ${PAD_NAMES[bit]} on your controller`);
    await waitRelease();
    const base = input.rawState(input.getPad(gp.index));
    const source = await new Promise((resolve, reject) => {
      const t0 = performance.now();
      const tick = () => {
        const g = input.getPad(gp.index);
        if (!g) return reject(new Error('Controller disconnected'));
        if (performance.now() - t0 > 15000) return reject(new Error('Timed out'));
        const b = g.buttons.findIndex((x, i) => x.pressed && !base.buttons[i]);
        if (b >= 0) return resolve({ b });
        for (let i = 0; i < g.axes.length; i++) {
          const v = g.axes[i], v0 = base.axes[i] ?? 0;
          if (Math.abs(v) <= 1.05 && Math.abs(v - v0) > 0.6) {
            if (i === 9 || (Math.abs(v0) > 1.05)) {
              const dirs = hatDirections(v);
              if (dirs && dirs.size === 1) return resolve({ hat: [...dirs][0] });
            }
            return resolve({ a: i, d: v < v0 ? -1 : 1 });
          }
        }
        requestAnimationFrame(tick);
      };
      tick();
    });
    mapping[bit] = [source];
  }
  input.saveMapping(gp.id, mapping);
  return mapping;
}
