// Console-style overlays: a vertical list navigable with d-pad / arrows, A or Enter to choose,
// B or Escape to go back, left/right to change a value. Also clickable with a mouse.
import { Pad } from './emulator.js';
import { MENU_BUTTON } from './input.js';

const bit = (b) => 1 << b;

export class ListOverlay {
  // items: [{ label, value?: () => string, activate?, left?, right?, disabled? }]
  constructor(root, { title = '', hint = '', onBack = null } = {}) {
    this.root = root;
    this.title = title;
    this.hint = hint;
    this.onBack = onBack;
    this.items = [];
    this.index = 0;
    this.open = false;
  }

  show(items, { title, hint, index = 0 } = {}) {
    this.items = items;
    if (title !== undefined) this.title = title;
    if (hint !== undefined) this.hint = hint;
    this.index = Math.min(index, Math.max(0, items.length - 1));
    this.open = true;
    this.root.hidden = false;
    this.render();
  }

  hide() {
    this.open = false;
    this.root.hidden = true;
  }

  render() {
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    this.root.innerHTML = `
      <div class="menu-card" role="dialog" aria-label="${esc(this.title)}">
        <h2>${esc(this.title)}</h2>
        <ul class="menu-list" role="listbox">
          ${this.items.map((it, i) => `
            <li role="option" data-i="${i}" aria-selected="${i === this.index}" class="${it.disabled ? 'disabled' : ''} ${it.sub ? 'sub' : ''}">
              <span class="label">${esc(it.label)}</span>
              ${it.value ? `<span class="value">${it.left ? '◀ ' : ''}${esc(it.value())}${it.right ? ' ▶' : ''}</span>` : ''}
            </li>`).join('')}
        </ul>
        <p class="menu-hint">${esc(this.hint)}</p>
      </div>`;
    for (const li of this.root.querySelectorAll('li')) {
      li.addEventListener('click', () => {
        this.index = Number(li.dataset.i);
        this.activate();
      });
    }
    this.root.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  move(delta) {
    if (!this.items.length) return;
    let i = this.index;
    for (let n = 0; n < this.items.length; n++) {
      i = (i + delta + this.items.length) % this.items.length;
      if (!this.items[i].disabled) break;
    }
    this.index = i;
    this.render();
  }

  async activate() {
    const it = this.items[this.index];
    if (!it || it.disabled) return;
    await it.activate?.();
    if (this.open) this.render();
  }

  // returns true if the input was consumed
  handle(pressed) {
    if (!this.open || !pressed) return false;
    if (pressed & bit(Pad.UP)) this.move(-1);
    else if (pressed & bit(Pad.DOWN)) this.move(1);
    else if (pressed & bit(Pad.LEFT)) { this.items[this.index]?.left?.(); this.render(); }
    else if (pressed & bit(Pad.RIGHT)) { this.items[this.index]?.right?.(); this.render(); }
    else if (pressed & (bit(Pad.A) | bit(Pad.START))) this.activate();
    else if (pressed & (bit(Pad.B) | bit(MENU_BUTTON))) this.onBack?.();
    return true;
  }
}

export function formatSize(bytes) {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}
