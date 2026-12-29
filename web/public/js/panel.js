// Settings panel: game type and look, then the controls grouped by effect.
import { LOOKS, LOOK_ORDER, GAME_TYPES, GAME_TYPE_ORDER, PIXEL_FILTERS, PIXEL_FILTER_ORDER, LIGHT_GRAPHICS } from './profiles.js';

// set per scene by Auto view: shown, but only editable in a fixed view (Side / Top-down / Flat)
const AUTO_KEYS = new Set(['tilt', 'spriteZ']);

// Grouped by effect. Each section: [title, what the effect does, rows]; each row:
// [key, label, min, max, step, hint] for sliders, or [key, label, 'check'|'select'|'button', options, hint].
const SECTIONS = [
  ['Diorama camera', 'Looks down on the scene like a model under a tilted camera.', [
    ['tilt', 'Tilt (°)', -60, 40, 1, 'How far the camera leans over the scene. Negative looks down from the front.'],
    ['zoom', 'Zoom', 0.6, 1.6, 0.01],
    ['fov', 'Lens (field of view °)', 12, 60, 1, 'Low: flat, telephoto look. High: strong perspective.'],
    ['panY', 'Vertical offset', -80, 80, 1],
    ['aspect', 'Widescreen', 'check', null, 'Fills a wide screen with more of the map; the middle stays the same size.'],
    ['extend', 'Show more map', 'check', null, 'Draws the level past the edges of the console picture (from its real layers) wherever the view shows more, instead of black.'],
    ['fill', 'Fill screen', 0, 1, 0.05, 'Stretches the far rows of the tilted floor out to the screen edges (only with Show more map off).'],
    ['camLife', 'Camera drift', 0, 2, 0.05, 'A slow hand-held sway while you play.'],
    ['camPush', 'Push in during battles and conversations', 0, 1, 0.05, 'The camera eases closer while a window stays up.'],
    ['camPushHold', 'Stay pushed in for (seconds)', 0.5, 20, 0.5, 'How long the camera stays close after the window closes, so it does not pull back between lines.'],
    ['camPushUntilMove', 'Pull back only when you move', 'check', null, 'The camera stays close after a conversation until you press a direction.'],
  ]],
  ['Depth and layers', 'Splits the picture into layers at different depths and gives raised tiles thickness.', [
    ['depthScale', 'Depth strength', 0, 1.6, 0.05, 'How far apart the layers sit.'],
    ['tiltScale', 'Tilt strength', 0, 1.6, 0.05, 'Scales the tilt set by Auto view.'],
    ['parallax', 'Layer separation', 0, 1, 0.05, '0: every pixel stays where the game drew it. 1: layers slide apart as the camera tilts.'],
    ['bridge', 'Walls under raised tiles', 'check', null, 'Fills the gap under raised tiles so you never see through them.'],
    ['extrudeShade', 'Wall side shading', 0, 0.9, 0.01, 'Darkens the sides of raised tiles so they read as solid blocks.'],
    ['spriteZ', 'Character depth', -30, 30, 0.5, 'Which layer depth characters stand at.'],
  ]],
  ['Tilt-shift focus', 'Blurs what is near and far so the scene looks like a miniature.', [
    ['dof', 'Blur amount', 0, 2, 0.01],
    ['focusRange', 'Sharp zone size', 0, 120, 1],
    ['focusZ', 'Sharp zone depth', -60, 200, 1],
    ['dofMaxRadius', 'Strongest blur', 1, 20, 0.5],
  ]],
  ['Lights', 'Finds torches, fires and lamps in the picture and lights the scene and characters with them.', [
    ['lights', 'Local lights', 0, 1.5, 0.01, 'Glow on floors and walls around flames and lamps.'],
    ['lightDarken', 'Darken away from lights', 0, 0.8, 0.01, 'Scenes with lights get moodier so the lights read.'],
    ['lightFlicker', 'Flame flicker', 0, 1, 0.01],
    ['spriteLight', 'Glow on characters', 0, 1, 0.01, 'Overall light characters pick up.'],
    ['lightRim', 'Directional light on characters', 0, 2, 0.01, 'The side of a character facing a flame lights up and flickers; the far side falls into shade.'],
    ['bloom', 'Bloom', 0, 3, 0.01, 'Bright spots glow softly.'],
    ['bloomThreshold', 'Bloom starts at', 0.1, 1.5, 0.01],
    ['shafts', 'Light shafts', 0, 1.5, 0.01, 'Rays of light from the top of the screen.'],
  ]],
  ['Shadows', 'Characters and raised tiles cast shadows on the floor.', [
    ['shadow', 'Character shadows', 0, 1, 0.01],
    ['shadowStyle', 'Shadow shape', 'select', [['silhouette', "Character's silhouette"], ['blob', 'Soft patch under the feet']]],
    ['sunAngle', 'Sun direction (°)', 0, 360, 1, 'Which way shadows fall. 135: down and to the left.'],
    ['shadowLength', 'Shadow length', 0.1, 1.5, 0.01],
    ['castShadow', 'Shadows from raised tiles', 0, 1, 0.01, 'Walls, roofs and tree tops shade the floor along the sun.'],
    ['ao', 'Contact shade (ambient occlusion)', 0, 1, 0.01, 'Soft shade on the floor where walls, cliffs and furniture meet it.'],
  ]],
  ['Atmosphere', 'Air and particles that make the scene feel alive.', [
    ['particles', 'Embers and dust', 0, 1, 0.01, 'Embers rise from flames; dust drifts through the light.'],
    ['haze', 'Distance haze', 0, 2, 0.01, 'Far parts of the scene fade into the sky colour.'],
  ]],
  ['Colour grade', 'The overall look of the picture, like a film grade.', [
    ['autoMood', 'Auto scene mood', 0, 1, 0.01, 'Grades each scene for what it looks like: warm and bright outdoors, cool at night, darker in caves.'],
    ['exposure', 'Exposure', 0.5, 2, 0.01],
    ['saturation', 'Saturation', 0, 2, 0.01],
    ['contrast', 'Contrast', 0.5, 1.6, 0.01],
    ['warmth', 'Warmth', -1, 1, 0.01],
    ['vignette', 'Vignette', 0, 1, 0.01, 'Darkens the screen corners.'],
    ['grain', 'Film grain', 0, 0.1, 0.001],
  ]],
  ['Pixel art', 'Smooths the pixel art before it goes into 3D, keeping its colours.', [
    ['pixelFilter', 'Pixel filter (F6 cycles)', 'select', PIXEL_FILTER_ORDER.map((k) => [k, PIXEL_FILTERS[k]])],
    ['pixelScale', 'Filter scale', 'select', [[2, '2x'], [3, '3x'], [4, '4x'], [6, '6x'], [8, '8x (heavy)']], 'Higher is smoother and much heavier on the graphics chip.'],
    ['pixelSoft', 'Soften', 'check', null, 'Bilinear smoothing on top of the filter.'],
    ['hdMode7', 'Sharp mode 7', 'check', null, 'World maps, flying and racing scenes (mode 7) are redrawn at screen resolution instead of upscaled.'],
  ]],
  ['Windows and menus', 'Text boxes, menus and status bars stay flat and sharp on top of the 3D scene.', [
    ['hudSplit', 'Detect text boxes and battle menus', 'check'],
    ['hudAuto', 'Detect status bars (top layer that stays still)', 'check'],
    ['hudShadow', 'Drop shadow under windows', 0, 1, 0.01],
    ['mathBake', 'Keep see-through effects on their layer', 'check', null, 'Water, shadows and fog stay on the layer they belong to instead of floating on top.'],
  ]],
  ['Play', null, [
    ['turboSpeed', 'Turbo speed (hold the turbo button)', 'select', [[2, '2x'], [3, '3x'], [4, '4x'], [6, '6x'], [8, '8x']], 'The top speed depends on your processor; the status bar shows the speed reached.'],
    ['turboButton', 'Turbo button', 'select', [[7, 'Right trigger (R2/ZR)'], [6, 'Left trigger (L2/ZL)'], [11, 'Right stick click'], [10, 'Left stick click'], [-1, 'Keyboard Tab only']]],
    ['keepAwake', 'Keep the screen awake while playing', 'check'],
  ]],
  ['Performance', 'If play stutters (see hitches in the status bar), lower these first.', [
    ['lightPreset', 'Light graphics (laptops, integrated GPUs)', 'button', LIGHT_GRAPHICS],
    ['dofTaps', 'Blur samples', 8, 48, 1, 'Fewer is faster; the blur gets a little grainier.'],
    ['maxPixelRatio', 'Max pixel ratio', 0.5, 3, 0.25, 'Caps the drawing resolution on high-DPI screens.'],
    ['extrudeDensity', 'Wall slab copies', 0.25, 4, 0.05, 'Fewer copies is faster; walls may show steps up close.'],
  ]],
];

// sections the user has open stay open when the panel is rebuilt
const OPEN_SECTIONS = new Set(['Diorama camera']);

const SLICE_NAMES = ['BG1', 'BG1 high', 'BG2', 'BG2 high', 'BG3', 'BG3 high', 'BG4', 'BG4 high'];

export function buildPanel(root, getSettings, onChange) {
  const inputs = new Map();
  root.innerHTML = '';

  // game type (genre rules), saved per game
  const typeHead = document.createElement('h3');
  typeHead.textContent = 'Game type';
  const types = document.createElement('div');
  types.className = 'looks types';
  types.innerHTML = GAME_TYPE_ORDER.map((k) => `<button class="btn look" data-type="${k}" title="${GAME_TYPES[k].description}">${GAME_TYPES[k].name}</button>`).join('');
  const typeDesc = document.createElement('p');
  typeDesc.className = 'look-desc';
  for (const b of types.querySelectorAll('[data-type]')) b.addEventListener('click', () => onChange({ gameType: b.dataset.type }));
  root.append(typeHead, types, typeDesc);

  // curated looks
  const lookHead = document.createElement('h3');
  lookHead.textContent = 'Look';
  const looks = document.createElement('div');
  looks.className = 'looks';
  looks.innerHTML = LOOK_ORDER.map((k) => `<button class="btn look" data-look="${k}" title="${LOOKS[k].description}">${LOOKS[k].name}</button>`).join('');
  const lookDesc = document.createElement('p');
  lookDesc.className = 'look-desc';
  for (const b of looks.querySelectorAll('[data-look]')) b.addEventListener('click', () => onChange({ look: b.dataset.look }));
  const autoNote = document.createElement('p');
  autoNote.className = 'look-desc auto-note';
  autoNote.textContent = 'Auto view sets tilt, sprite depth and layer depths per scene. Use the strength sliders, or pick Side / Top-down / Flat to edit them directly.';
  root.append(lookHead, looks, lookDesc, autoNote);

  for (const [title, about, rows] of SECTIONS) {
    const sec = document.createElement('details');
    sec.className = 'section';
    sec.open = OPEN_SECTIONS.has(title);
    sec.addEventListener('toggle', () => { if (sec.open) OPEN_SECTIONS.add(title); else OPEN_SECTIONS.delete(title); });
    const sum = document.createElement('summary');
    sum.textContent = title;
    sec.append(sum);
    if (about) {
      const d = document.createElement('p');
      d.className = 'section-desc';
      d.textContent = about;
      sec.append(d);
    }
    root.append(sec);
    for (const r of rows) {
      const [key, label, min, max, step] = r;
      const hint = typeof min === 'string' ? r[4] : r[5];
      const row = document.createElement('div');
      const id = 'set-' + key;
      if (min === 'button') {
        // max: the settings patch the button applies
        row.className = 'row check';
        row.innerHTML = `<button class="btn" id="${id}">${label}</button>`;
        row.querySelector('button').addEventListener('click', () => onChange({ ...max }));
      } else if (min === 'select') {
        row.className = 'row check';
        row.innerHTML = `<label for="${id}">${label}</label><select id="${id}">${max.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>`;
        const el = row.querySelector('select');
        el.addEventListener('change', () => onChange(key === 'pixelFilter'
          ? { pixelFilter: el.value, smoothPixels: true }
          : { [key]: isNaN(Number(el.value)) ? el.value : Number(el.value) }));
        inputs.set(key, { el, kind: 'select' });
      } else if (min === 'check') {
        row.className = 'row check';
        row.innerHTML = `<label for="${id}">${label}</label><input id="${id}" type="checkbox">`;
        const el = row.querySelector('input');
        el.addEventListener('change', () => onChange({ [key]: key === 'aspect' ? (el.checked ? 'wide' : '4:3') : el.checked }));
        inputs.set(key, { el, kind: 'check' });
      } else {
        row.className = 'row';
        row.innerHTML = `<label for="${id}">${label}</label><input id="${id}" type="range" min="${min}" max="${max}" step="${step}"><output></output>`;
        const el = row.querySelector('input');
        const out = row.querySelector('output');
        el.addEventListener('input', () => {
          out.textContent = fmt(el.value);
          onChange({ [key]: Number(el.value) });
        });
        inputs.set(key, { el, out, kind: 'range' });
      }
      if (hint) {
        row.title = hint;
        const p = document.createElement('p');
        p.className = 'hint';
        p.textContent = hint;
        sec.append(row, p);
      } else sec.append(row);
    }
  }

  // per-layer depth table (advanced)
  const adv = document.createElement('details');
  adv.className = 'section';
  adv.open = OPEN_SECTIONS.has('layers');
  adv.addEventListener('toggle', () => { if (adv.open) OPEN_SECTIONS.add('layers'); else OPEN_SECTIONS.delete('layers'); });
  adv.innerHTML = '<summary>Advanced: layer depths</summary><p class="section-desc">Depth of each background layer (+ is farther) and the thickness of its wall slab.</p>';
  root.append(adv);
  const grid = document.createElement('div');
  grid.className = 'layer-grid';
  grid.innerHTML = '<span class="head">Layer</span><span class="head">Depth</span><span class="head">Slab</span>';
  const layerInputs = [];
  SLICE_NAMES.forEach((name, i) => {
    const label = document.createElement('span');
    label.textContent = name;
    const depth = Object.assign(document.createElement('input'), { type: 'number', step: 1 });
    const slab = Object.assign(document.createElement('input'), { type: 'number', step: 1, min: 0, max: 64 });
    depth.setAttribute('aria-label', `${name} depth`);
    slab.setAttribute('aria-label', `${name} slab thickness`);
    depth.addEventListener('input', () => {
      const d = [...getSettings().depth];
      d[i] = Number(depth.value) || 0;
      onChange({ depth: d });
    });
    slab.addEventListener('input', () => {
      const x = [...getSettings().extrude];
      x[i] = Math.max(0, Math.min(64, Number(slab.value) || 0));
      onChange({ extrude: x });
    });
    grid.append(label, depth, slab);
    layerInputs.push({ depth, slab });
  });
  adv.append(grid);

  function refresh(s) {
    // RPG type: the field is always top-down, so its geometry is the user's to edit even in Auto
    const auto = s.view === 'auto' && s.gameType !== 'rpg';
    for (const b of types.querySelectorAll('[data-type]')) b.classList.toggle('on', b.dataset.type === (s.gameType || 'general'));
    typeDesc.textContent = GAME_TYPES[s.gameType || 'general'].description;
    for (const b of looks.querySelectorAll('[data-look]')) b.classList.toggle('on', b.dataset.look === s.look);
    lookDesc.textContent = LOOKS[s.look]?.description || 'Custom: your own adjustments. Pick a look to start over from it.';
    autoNote.hidden = !auto;
    for (const key of AUTO_KEYS) {
      const it = inputs.get(key);
      if (it) { it.el.disabled = auto; it.el.closest('.row').classList.toggle('locked', auto); }
    }
    layerInputs.forEach(({ depth, slab }) => { depth.disabled = auto; slab.disabled = auto; });
    for (const [key, { el, out, kind }] of inputs) {
      if (kind === 'check') el.checked = key === 'aspect' ? s.aspect === 'wide' : key === 'extend' ? s.extend !== false : key === 'hdMode7' ? s.hdMode7 !== false : !!s[key];
      else if (kind === 'select') el.value = key === 'pixelFilter' ? (s.smoothPixels === false ? 'none' : s.pixelFilter || 'scale2x') : String(s[key]);
      else {
        el.value = s[key];
        out.textContent = fmt(s[key]);
      }
    }
    layerInputs.forEach(({ depth, slab }, i) => {
      if (document.activeElement !== depth) depth.value = s.depth[i];
      if (document.activeElement !== slab) slab.value = s.extrude[i];
    });
  }
  return { refresh };
}

function fmt(v) {
  const n = Number(v);
  return Math.abs(n) >= 10 || Number.isInteger(n) ? String(Math.round(n * 10) / 10) : n.toFixed(2);
}
