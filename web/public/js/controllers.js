// Controllers screen: pairing help for the device you play on, live detection, button test, remap.
//
// Browsers cannot pair Bluetooth game controllers themselves (Web Bluetooth blocks HID devices), so
// pairing happens once in the operating system's Bluetooth settings. This screen detects the OS and
// browser, walks through putting each kind of controller in pairing mode, opens the OS Bluetooth
// settings where the OS allows a link to them, checks the things that silently block controllers
// (insecure address, no button pressed yet), and shows every controller the page can see, live.
import { Pad } from './emulator.js';
import { PAD_NAMES, MENU_BUTTON, remapController } from './input.js';
import { TOUCH_MODES, TOUCH_SIZES, TOUCH_OPACITY } from './touch.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function detectPlatform(nav = navigator) {
  const ua = nav.userAgent || '';
  const plat = nav.userAgentData?.platform || nav.platform || '';
  let os = 'linux';
  if (/Android/i.test(ua)) os = 'android';
  else if (/iPhone|iPad|iPod/.test(ua) || (/Mac/.test(plat) && nav.maxTouchPoints > 1)) os = 'ios';
  else if (/CrOS/.test(ua)) os = 'chromeos';
  else if (/Win/i.test(plat) || /Windows/.test(ua)) os = 'windows';
  else if (/Mac/i.test(plat) || /Mac OS X/.test(ua)) os = 'macos';
  let browser = 'chrome';
  if (/Firefox\//.test(ua)) browser = 'firefox';
  else if (/Edg\//.test(ua)) browser = 'edge';
  else if (/Safari\//.test(ua) && !/Chrome|Chromium|CriOS|Edg/.test(ua)) browser = 'safari';
  return { os, browser };
}

export const OS = {
  windows: {
    name: 'Windows',
    link: { href: 'ms-settings:bluetooth', label: 'Open Bluetooth settings' },
    steps: [
      'Open <b>Settings → Bluetooth &amp; devices</b> and turn Bluetooth on.',
      'Choose <b>Add device → Bluetooth</b>.',
      'Put the controller in pairing mode (see below) and pick it from the list.',
      'Come back to this page and <b>press any button</b> on the controller.',
    ],
  },
  macos: {
    name: 'macOS',
    link: { href: 'x-apple.systempreferences:com.apple.preferences.Bluetooth', label: 'Open Bluetooth settings' },
    steps: [
      'Open <b>System Settings → Bluetooth</b> and turn Bluetooth on.',
      'Put the controller in pairing mode (see below).',
      'When it appears under <b>Nearby Devices</b>, click <b>Connect</b>.',
      'Come back to this page and <b>press any button</b> on the controller.',
    ],
  },
  linux: {
    name: 'Linux',
    link: null,
    steps: [
      'Open your desktop\'s <b>Settings → Bluetooth</b> (or run <code>bluetoothctl</code>).',
      'Put the controller in pairing mode (see below) and select it to pair.',
      'In <code>bluetoothctl</code>: <code>scan on</code>, then <code>pair</code>, <code>trust</code> and <code>connect</code> with the controller\'s address.',
      'Come back to this page and <b>press any button</b> on the controller.',
    ],
  },
  chromeos: {
    name: 'ChromeOS',
    link: null,
    steps: [
      'Click the clock (bottom right), then the <b>Bluetooth</b> tile, and turn Bluetooth on.',
      'Put the controller in pairing mode (see below) and pick it from the list.',
      'Come back to this page and <b>press any button</b> on the controller.',
    ],
  },
  android: {
    name: 'Android',
    link: null,
    steps: [
      'Open <b>Settings → Connected devices → Pair new device</b>.',
      'Put the controller in pairing mode (see below) and tap it in the list.',
      'Come back to this page and <b>press any button</b> on the controller.',
    ],
  },
  ios: {
    name: 'iPhone / iPad',
    link: null,
    steps: [
      'Open <b>Settings → Bluetooth</b> and turn it on.',
      'Put the controller in pairing mode (see below) and tap it under <b>Other Devices</b>.',
      'Come back to this page and <b>press any button</b> on the controller. iOS supports Xbox, PlayStation, Switch Pro and MFi controllers.',
    ],
  },
};

export const PADS = {
  xbox: {
    name: 'Xbox',
    pair: 'Turn it on with the <b>Xbox button</b>, then hold the small <b>pair button</b> on the top edge until the Xbox logo flashes quickly.',
    notes: [
      'Only Xbox One S / Series controllers (and the Elite Series 2) have Bluetooth. The original Xbox One controller needs a USB cable or the Xbox Wireless Adapter.',
      'Keeps disconnecting? Update its firmware with the <b>Xbox Accessories</b> app (Windows / Xbox) or by USB.',
    ],
  },
  ps4: {
    name: 'PlayStation 4',
    pair: 'Hold <b>Share</b> and the <b>PS button</b> together until the light bar flashes in quick double pulses.',
    notes: ['Shows up as "Wireless Controller".'],
  },
  ps5: {
    name: 'PlayStation 5',
    pair: 'Hold <b>Create</b> (left of the touch pad) and the <b>PS button</b> until the lights around the touch pad flash quickly.',
    notes: ['Shows up as "DualSense Wireless Controller".'],
  },
  switch: {
    name: 'Switch Pro',
    pair: 'Hold the small <b>sync button</b> on the top edge next to the USB port until the four player lights run back and forth.',
    notes: ['A Joy-Con pairs on its own (hold the sync button on its rail); a single Joy-Con is sideways and has few buttons, so a Pro Controller works better.'],
  },
  '8bitdo': {
    name: '8BitDo',
    pair: 'Pick the mode first: hold <b>Start + X</b> to turn it on in X-input mode (best on Windows) or <b>Start + B</b> for D-input, or set the mode switch on the back. Then hold <b>Pair</b> for 3 seconds until the LED flashes fast.',
    notes: ['On macOS / iOS use <b>Start + A</b> (Mac mode) if it won\'t connect in X-input. Update the firmware with 8BitDo Ultimate Software if pairing fails.'],
  },
  other: {
    name: 'Other',
    pair: 'Most pads: switch it on, then hold the <b>pair / sync</b> button (or <b>Home + a face button</b>) until the light flashes fast. Check its manual for the exact combination.',
    notes: ['A controller can only remember a few devices. If it reconnects to a console or phone instead, put it in pairing mode again.'],
  },
};

function troubleshooting(os, browser) {
  const tips = [
    ['Paired but not listed above?', 'Browsers only reveal a controller after you <b>press a button with this page open and in front</b>. Click the page once, then press A. Still nothing: reload the page.'],
    ['Paired before but won\'t connect now?', 'Remove (forget) the controller in the Bluetooth settings, then pair it again. Charge it if the light fades or blinks slowly.'],
    ['Wrong buttons?', 'Use <b>Remap</b> next to the controller below; the mapping is saved for that controller model.'],
  ];
  if (os === 'windows') tips.push(['Another app takes the controller', 'Tools like DS4Windows can hide a PlayStation controller from other apps. Turn off "Hide DS4 controller" or close the tool.']);
  if (os === 'linux') {
    tips.push(['Linux', 'Xbox pads on older kernels may need <code>echo 1 | sudo tee /sys/module/bluetooth/parameters/disable_ertm</code> or the xpadneo driver. Switch Pro needs kernel 5.16+ (hid-nintendo).']);
    if (browser !== 'firefox') {
      tips.push(['Switch Pro / Joy-Con in Chrome on Linux', 'Chrome reads Nintendo controllers through <code>/dev/hidraw*</code>, which is root-only by default, and skips the controller if it can\'t open it. Allow your user with a udev rule, then switch the controller off and on:<br>'
        + '<code>echo \'KERNEL=="hidraw*", KERNELS=="*057E:20*", MODE="0660", TAG+="uaccess"\' | sudo tee /etc/udev/rules.d/50-nintendo-hidraw.rules &amp;&amp; sudo udevadm control --reload &amp;&amp; sudo udevadm trigger</code><br>'
        + 'Chrome\'s own log at <code>chrome://device-log</code> shows why a controller was skipped. Firefox reads it without this rule.']);
    }
  }
  tips.push(['Steam is running?', 'Steam takes over Switch and PlayStation controllers (Steam Input) and may turn them into mouse/keyboard. Quit Steam completely (Steam → Exit), switch the controller off and on, reload this page and press a button.']);
  if (browser === 'safari') tips.push(['Safari', 'Safari doesn\'t expose the Home / PS / Xbox button: use <b>Select + Start</b> for the menu.']);
  if (browser === 'firefox') tips.push(['Firefox', 'Some controllers get a "guessed" layout in Firefox. If buttons are wrong, use Remap, or try Chrome or Edge.']);
  return tips;
}

const selectHtml = (key, list, value) => `<select data-touch="${key}">${list.map(([v, n]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`;

// a KeyboardEvent.code as printed on the key
export function keyName(code) {
  const named = { ArrowUp: 'Up arrow', ArrowDown: 'Down arrow', ArrowLeft: 'Left arrow', ArrowRight: 'Right arrow', ShiftLeft: 'Left Shift', ShiftRight: 'Right Shift',
    ControlLeft: 'Left Ctrl', ControlRight: 'Right Ctrl', AltLeft: 'Left Alt', AltRight: 'Right Alt', Space: 'Space', Enter: 'Enter', Backspace: 'Backspace' };
  if (named[code]) return named[code];
  return code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num ');
}

const SNES_ORDER = [Pad.UP, Pad.DOWN, Pad.LEFT, Pad.RIGHT, Pad.B, Pad.A, Pad.Y, Pad.X, Pad.L, Pad.R, Pad.SELECT, Pad.START];
const ARROWS = { [Pad.UP]: '↑', [Pad.DOWN]: '↓', [Pad.LEFT]: '←', [Pad.RIGHT]: '→' };

export class ControllersScreen {
  constructor(root, { input, serverInfo, onClose }) {
    this.root = root;
    this.input = input;
    this.serverInfo = serverInfo;  // () => Promise<info | false>
    this.onClose = onClose;
    this.open = false;
    this.remapping = false;
    this.platform = detectPlatform();
    this.os = this.platform.os;
    this.pad = 'xbox';
    this.liveKey = '';
    this.httpsUrl = null;
  }

  async show() {
    this.open = true;
    this.root.hidden = false;
    this.liveKey = '';
    const info = await this.serverInfo().catch(() => false);
    this.httpsUrl = info?.httpsPort ? `https://${location.hostname}:${info.httpsPort}${location.pathname}` : null;
    this.render();
    this.root.querySelector('.ctl-close')?.focus();
  }

  hide() {
    this.input.keyCapture = null;
    this.open = false;
    this.root.hidden = true;
    this.onClose?.();
  }

  render() {
    const os = OS[this.os], pad = PADS[this.pad];
    const secure = window.isSecureContext;
    const supported = typeof navigator.getGamepads === 'function';
    const checks = [];
    if (!secure) {
      checks.push(`<li class="bad"><b>Controllers are blocked on this address.</b> Browsers only allow controllers on https (or localhost). ${this.httpsUrl ? `Open <a href="${esc(this.httpsUrl)}">${esc(this.httpsUrl)}</a> and accept the certificate warning once.` : 'Open this page over https.'}</li>`);
    }
    if (!supported) checks.push('<li class="bad"><b>This browser has no controller support.</b> Use a current Chrome, Edge, Firefox or Safari.</li>');
    this.root.innerHTML = `
      <div class="menu-card ctl-card" role="dialog" aria-label="Controllers">
        <div class="ctl-head">
          <h2>Controllers <span class="muted small">build ${esc(document.querySelector('meta[name="overscanned-build"]')?.content || 'dev')}</span></h2>
          <button class="btn ctl-close" title="Close (B / Esc)">Done</button>
        </div>
        ${checks.length ? `<ul class="ctl-checks">${checks.join('')}</ul>` : ''}
        <section>
          <h3>Connected</h3>
          <div class="ctl-live" aria-live="polite"></div>
          <p class="muted small">Keyboard always works as player 1. Two controllers play as players 1 and 2.</p>
        </section>
        ${this.input.touch ? `<section>
          <h3>On-screen controls</h3>
          <p class="muted small">Buttons drawn over the game for phones and tablets. Slide your thumb across the d-pad, or between face buttons to press two at once. ☰ opens the menu, ▶▶ fast-forwards while held.</p>
          <div class="ctl-touch">
            <label>Show ${selectHtml('mode', TOUCH_MODES, this.input.touch.mode)}</label>
            <label>Size ${selectHtml('size', TOUCH_SIZES, this.input.touch.size)}</label>
            <label>Opacity ${selectHtml('opacity', TOUCH_OPACITY, this.input.touch.opacity)}</label>
            <label><input type="checkbox" data-touch="vibrate" ${this.input.touch.vibrate ? 'checked' : ''}> Vibrate on press (Android)</label>
          </div>
        </section>` : ''}
        <section>
          <h3>Keyboard</h3>
          <p class="muted small">Click a button, then press the key you want for it. Esc opens the menu and Tab is fast-forward; those two can't be changed.</p>
          <div class="ctl-keys"></div>
          <p><button class="btn ctl-keys-reset">Reset keyboard to defaults</button></p>
        </section>
        <section>
          <h3>Switch controller not showing?</h3>
          ${this.input.hid.supported ? `
            <p>Connect it directly: this page then reads the controller itself, the way desktop emulators do. Pair it with this ${this.os === 'macos' || this.os === 'windows' || this.os === 'linux' || this.os === 'chromeos' ? 'computer' : 'device'} first, then click the button and pick it in the list. You only do this once; after that it connects by itself.</p>
            <p><button class="btn primary ctl-hid">Connect a Switch / Nintendo controller</button></p>
            <p class="muted small">Works for the Pro Controller, Joy-Con and the Switch Online SNES / N64 / Genesis controllers.</p>
            <p class="ctl-hid-msg small"></p>`
          : `<p class="muted small">A direct connection for Switch controllers needs Chrome or Edge on a computer. ${this.platform.browser === 'firefox' ? 'Firefox usually sees Switch controllers through its normal controller support: press a button.' : ''}</p>`}
        </section>
        <section>
          <h3>Pair a Bluetooth controller with this ${this.os === 'ios' || this.os === 'android' ? 'device' : 'computer'}</h3>
          <div class="ctl-tabs" role="tablist" aria-label="System">
            ${Object.entries(OS).map(([k, o]) => `<button class="btn ${k === this.os ? 'on' : ''}" data-os="${k}" role="tab" aria-selected="${k === this.os}">${esc(o.name)}</button>`).join('')}
          </div>
          <ol class="ctl-steps">${os.steps.map((s) => `<li>${s}</li>`).join('')}</ol>
          ${os.link ? `<p><a class="btn primary" href="${os.link.href}">${os.link.label}</a></p>` : ''}
          <h4>Pairing mode</h4>
          <div class="ctl-tabs" role="tablist" aria-label="Controller">
            ${Object.entries(PADS).map(([k, p]) => `<button class="btn ${k === this.pad ? 'on' : ''}" data-pad="${k}" role="tab" aria-selected="${k === this.pad}">${esc(p.name)}</button>`).join('')}
          </div>
          <p>${pad.pair}</p>
          ${pad.notes.map((n) => `<p class="muted small">${n}</p>`).join('')}
          <p class="muted small">Pairing is done by the ${esc(os.name)} Bluetooth settings: browsers can't pair controllers themselves. You only do it once; after that the controller connects when you switch it on.</p>
        </section>
        <section>
          <details class="ctl-diag">
            <summary>Diagnostics</summary>
            <p class="muted small">What this browser reports, live. Press buttons while watching it. <button class="btn ctl-diag-copy">Copy</button></p>
            <pre class="ctl-diag-out"></pre>
          </details>
        </section>
        <section>
          <h3>Not working?</h3>
          <dl class="ctl-tips">${troubleshooting(this.os, this.platform.browser).map(([t, d]) => `<dt>${esc(t)}</dt><dd>${d}</dd>`).join('')}</dl>
        </section>
      </div>`;
    this.root.querySelector('.ctl-close').addEventListener('click', () => this.hide());
    for (const b of this.root.querySelectorAll('[data-os]')) b.addEventListener('click', () => { this.os = b.dataset.os; this.render(); });
    for (const b of this.root.querySelectorAll('[data-pad]')) b.addEventListener('click', () => { this.pad = b.dataset.pad; this.render(); });
    this.root.querySelector('.ctl-hid')?.addEventListener('click', async () => {
      const msg = this.root.querySelector('.ctl-hid-msg');
      try {
        const n = await this.input.hid.request();
        msg.textContent = this.input.hid.lastError || (n ? 'Connected. Press a button to test it above.' : 'No controller chosen.');
      } catch (e) {
        msg.textContent = e.name === 'NotFoundError' ? 'No controller chosen.' : e.message;
      }
      this.liveKey = '';
      this.update();
    });
    this.root.querySelector('.ctl-diag-copy').addEventListener('click', async () => {
      const text = this.diagnostics();
      try { await navigator.clipboard.writeText(text); this.root.querySelector('.ctl-diag-copy').textContent = 'Copied'; } catch {
        const r = document.createRange(); r.selectNodeContents(this.root.querySelector('.ctl-diag-out'));
        getSelection().removeAllRanges(); getSelection().addRange(r);
      }
    });
    this.renderKeys();
    for (const sel of this.root.querySelectorAll('[data-touch]')) sel.addEventListener('change', () => {
      const t = this.input.touch, k = sel.dataset.touch;
      if (k === 'mode') t.setMode(sel.value);
      else if (k === 'size') t.setSize(Number(sel.value));
      else if (k === 'opacity') t.setOpacity(Number(sel.value));
      else if (k === 'vibrate') t.setVibrate(sel.checked);
    });
    this.root.querySelector('.ctl-keys').addEventListener('click', (e) => {
      const b = e.target.closest('[data-key]');
      if (!b) return;
      const button = Number(b.dataset.key);
      b.textContent = 'Press a key…';
      b.classList.add('on');
      this.input.keyCapture = (code) => { this.input.setKey(button, code); this.renderKeys(); };
    });
    this.root.querySelector('.ctl-keys-reset').addEventListener('click', () => { this.input.keyCapture = null; this.input.resetKeys(); this.renderKeys(); });
    this.root.querySelector('.ctl-live').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remap]');
      if (btn) this.remap(Number(btn.dataset.remap));
    });
    this.liveKey = '';
    this.update();
  }

  renderKeys() {
    const el = this.root.querySelector('.ctl-keys');
    if (!el) return;
    el.innerHTML = SNES_ORDER.map((b) => {
      const keys = this.input.keysFor(b).map(keyName).join(' / ') || 'none';
      return `<div class="ctl-key"><span class="chip">${ARROWS[b] || PAD_NAMES[b]}</span><button class="btn" data-key="${b}">${esc(keys)}</button></div>`;
    }).join('');
  }

  diagnostics() {
    const now = performance.now();
    const lines = [
      `page: ${location.origin} secure=${window.isSecureContext} visible=${document.visibilityState} focus=${document.hasFocus()}`,
      `browser: ${navigator.userAgent}`,
      `detected: ${this.platform.os} / ${this.platform.browser} · webhid=${!!navigator.hid}`,
      '-- Gamepad API (navigator.getGamepads)',
    ];
    const raw = navigator.getGamepads ? [...navigator.getGamepads()] : [];
    raw.forEach((g, i) => {
      if (!g) { lines.push(`[${i}] empty`); return; }
      const pressed = g.buttons.map((b, j) => (b.pressed ? j : -1)).filter((j) => j >= 0);
      lines.push(`[${i}] "${g.id}" mapping=${g.mapping || '(none)'} connected=${g.connected} buttons=${g.buttons.length} axes=${g.axes.length}`
        + ` pressed=[${pressed}] axes=[${g.axes.map((v) => v.toFixed(2))}] age=${g.timestamp ? Math.round(now - g.timestamp) + 'ms' : '?'}`);
    });
    if (!raw.length) lines.push('(no slots)');
    lines.push('-- WebHID (direct connection)');
    const hid = this.input.hid.list();
    for (const p of hid) {
      const st = p.stats;
      lines.push(`"${p.id}" opened=${p.device.opened} reports=${st.reports} lastId=${st.lastId === null ? '-' : '0x' + st.lastId.toString(16)}`
        + ` last=${st.lastAt ? Math.round(now - st.lastAt) + 'ms ago' : 'never'} data=[${st.lastHex}] sent=[${st.sent.join(', ')}]`);
    }
    if (!hid.length) lines.push('(none connected)');
    if (this.input.hid.lastError) lines.push(`error: ${this.input.hid.lastError}`);
    lines.push('-- used by the game', ...this.input.pads().map((g, i) => `P${i + 1}: "${g.id}" ${g.hid ? '(direct)' : g.host ? '(host)' : '(browser)'} mask=${this.input.padMask(g).toString(2)}`));
    return lines.join('\n');
  }

  // live part: called every frame while open
  update() {
    if (!this.open) return;
    const diag = this.root.querySelector('.ctl-diag');
    if (diag?.open && performance.now() - (this.diagAt || 0) > 250) {
      this.diagAt = performance.now();
      diag.querySelector('.ctl-diag-out').textContent = this.diagnostics();
    }
    const el = this.root.querySelector('.ctl-live');
    if (!el) return;
    if (this.remapping) return;
    const pads = this.input.pads();
    const rows = pads.map((gp, i) => {
      const mask = this.input.padMask(gp);
      const raw = gp.buttons.map((b, j) => (b.pressed ? j : -1)).filter((j) => j >= 0);
      const axes = gp.axes.map((v, j) => (Math.abs(v) > 0.5 && Math.abs(v) <= 1.05 ? `${j}:${v.toFixed(2)}` : null)).filter(Boolean);
      return { gp, i, mask, raw: raw.join(','), axes: axes.join(' ') };
    });
    const key = JSON.stringify(rows.map((r) => [r.gp.index, r.gp.id, r.mask, r.raw, r.axes, !!r.gp.gotReport]));
    if (key === this.liveKey) return;
    this.liveKey = key;
    if (!rows.length) {
      el.innerHTML = `<div class="ctl-empty"><span class="ctl-pulse">🎮</span> No controller seen yet. If it's paired and switched on, <b>press any button</b> on it now.</div>`;
      return;
    }
    el.innerHTML = rows.map(({ gp, i, mask, raw, axes }) => {
      const player = i < 2 ? `Player ${i + 1}` : 'not used (2 players max)';
      const name = gp.id.replace(/\s*\(.*?\)\s*/g, ' ').trim() || 'Controller';
      const chips = SNES_ORDER.map((b) => `<span class="chip ${mask & (1 << b) ? 'on' : ''}">${ARROWS[b] || PAD_NAMES[b]}</span>`).join('')
        + `<span class="chip ${mask & (1 << MENU_BUTTON) ? 'on' : ''}">Menu</span>`;
      return `
        <div class="ctl-pad">
          <div class="ctl-pad-head">
            <span><b>${esc(name)}</b>${gp.host ? ' <span class="tag">host</span>' : ''}${gp.hid ? ` <span class="tag">${gp.gotReport ? 'direct' : 'direct · no data yet, press a button'}</span>` : ''} <span class="muted small">· ${esc(player)} · ${esc(this.input.layoutName(gp).split(' (')[0])}</span></span>
            <button class="btn" data-remap="${gp.index}">Remap</button>
          </div>
          <div class="chips">${chips}</div>
          <div class="muted small mono">raw buttons: ${raw || '–'}${axes ? ` · axes ${esc(axes)}` : ''}</div>
        </div>`;
    }).join('');
  }

  async remap(index) {
    const gp = this.input.getPad(index);
    if (!gp || this.remapping) return;
    this.remapping = true;
    const el = this.root.querySelector('.ctl-live');
    const say = (msg) => { el.innerHTML = `<div class="ctl-remap"><b>${esc(msg)}</b><div class="muted small">${esc(gp.id)}</div></div>`; };
    try {
      await remapController(this.input, gp, say);
      say('Mapping saved');
      await new Promise((r) => setTimeout(r, 700));
    } catch (e) {
      say(`Remap cancelled: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1200));
    } finally {
      this.remapping = false;
      this.input.uiPrev = ~0;
      this.liveKey = '';
      this.update();
    }
  }

  // controller input while open: B or Menu closes
  handle(pressed) {
    if (!this.open || this.remapping || !pressed) return;
    if (pressed & ((1 << Pad.B) | (1 << MENU_BUTTON))) this.hide();
  }
}
