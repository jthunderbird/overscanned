// Scene presets and per-game profiles.
//
// Slice order for depth/extrude arrays: BG1 lo, BG1 hi, BG2 lo, BG2 hi, BG3 lo, BG3 hi, BG4 lo, BG4 hi.
// Units are SNES pixels; +z goes away from the camera. A profile only lists what differs from its preset.

const COMMON = {
  settingsVersion: 5,  // 4: game types, 5: parallax / smooth pixels
  classic: false,
  zoom: 1.0,
  panY: 0,
  par: 8 / 7,
  fov: 30,
  skyZ: 1400,
  shadow: 0.38,
  hudAuto: true,
  hudSplit: true,
  extrudeDensity: 1,
  extrudeShade: 0.45,
  aspect: 'wide',  // widescreen (fills a wide screen from the map); '4:3' is the console's picture only
  dof: 1.2,
  focusRange: 24,
  focusZ: 0,
  dofMaxRadius: 9,
  dofTaps: 32,
  bloom: 0.9,
  bloomThreshold: 0.55,
  shafts: 0.35,
  haze: 0.25,
  exposure: 1.0,
  saturation: 1.15,
  contrast: 1.05,
  warmth: 0.4,
  vignette: 0.45,
  grain: 0.02,
  maxPixelRatio: 2,
  gameType: 'general',
  mathBake: false,  // bake colour math into the layer it blends on (see shaders.js)
  parallax: 1,      // 1: layers slide apart under tilt; 0: every pixel stays where the game drew it
  bridge: false,    // raised tiles get walls down to the layer below (no see-through gaps)
  smoothPixels: true,  // Scale2x passes on every layer: rounder edges, same palette
  pixelScale: 4,       // 2, 3, 4, 6 or 8 (filters with fixed steps get as close as they can)
  pixelSoft: false,    // bilinear sampling of the (filtered) layers
  pixelFilter: 'scale2x',  // see PIXEL_FILTERS
  hdMode7: true,       // mode 7 (world maps, flying, racing) drawn sharp at screen resolution (see shaders.js)
  fill: 0,             // 0..1: stretch the tilted playfield's rows out to the screen edges
  extend: true,       // show more of the map past the console's picture (see capture_render.hpp)
  resumeState: true,   // opening the game loads its most recent save state
  // Phase A (docs/ROADMAP.md): light, shadow, camera
  lights: 0,           // strength of light from bright warm pixels (torches, windows, fire)
  lightDarken: 0.3,    // how much darker a scene with lights gets around them
  lightFlicker: 0.3,
  spriteLight: 0.4,
  lightRim: 0.8,       // light on the side of a character facing a flame, shade on the far side
  ao: 0.5,             // ambient occlusion: soft shade on the floor where raised tiles meet it
  particles: 0.5,      // embers from flames, dust motes drifting in the light
  autoMood: 0.6,       // grade each scene for what it looks like (sunny, indoors, night, cave)
  castShadow: 0,       // raised tiles (BG1/BG2 high priority) shadow the floor and sprites below
  shadowStyle: 'blob', // sprite shadows: 'blob' or 'silhouette' (the sprite's shape, along the sun)
  sunAngle: 135,       // direction shadows fall, degrees on screen (0 = right, 90 = down)
  shadowLength: 0.55,  // silhouette length relative to the sprite's height
  hudShadow: 0.75,     // soft drop shadow under flat HUD windows and text
  camLife: 0,          // 0..2: slow idle camera drift
  camPush: 0,          // 0..1: the camera eases in while a window (battle, dialogue) stays up
  camPushHold: 2.5,    // seconds the push-in stays after the window closes
  camPushUntilMove: false,  // stay pushed in until the player presses a direction
  turboSpeed: 3,       // game speed while the turbo button is held
  turboButton: 7,      // gamepad button for turbo (standard layout index; -1 = keyboard Tab only)
  keepAwake: true,     // stop the screen and laptop sleeping while a game is open
  look: 'hd2d',
  lookVersion: 2,
  tiltScale: 1,
  depthScale: 1,
};

export const PRESETS = {
  // Side-scrollers: BG1 is the playfield, extruded into a slab whose top you see from above.
  side: {
    ...COMMON,
    view: 'side',
    tilt: 14,
    zoom: 1.0,
    depth: [0, -12, 150, 140, 320, 310, 480, 470],
    extrude: [22, 8, 0, 0, 0, 0, 0, 0],
    spriteZ: -3,
    groundSlices: [0, 1],
  },
  // Top-down RPGs and adventure games: the screen becomes a tilted floor, sprites stand up,
  // high-priority tiles (roofs, tree tops, bridges) are lifted above the ground.
  topdown: {
    ...COMMON,
    view: 'topdown',
    tilt: -30,  // sprites are drawn flat (exact), so a gentler tilt keeps them from looking squashed
    fov: 28,
    zoom: 1.0,
    panY: 0,
    // high-priority tiles (things you walk behind) are raised as thin slabs; BG3 low (clouds, fog,
    // light) floats high above; BG3 high is usually text/HUD and gets flattened anyway
    depth: [-2, -16, 0, -16, -40, -24, 2, -16],
    extrude: [0, 6, 0, 6, 0, 0, 0, 0],
    spriteZ: -1,
    skyZ: 40,
    groundSlices: [0, 2],
  },
  // Gentle depth only: for mode 7 games, menus, or anything that looks wrong tilted.
  flat: {
    ...COMMON,
    view: 'flat',
    tilt: 0,
    depth: [0, -6, 60, 54, 140, 134, 220, 214],
    extrude: [0, 0, 0, 0, 0, 0, 0, 0],
    spriteZ: -2,
    groundSlices: [0, 1],
  },
};

// How each view tempers the chosen look, so one look suits every scene: a top-down floor fills the
// screen and is brighter, so it gets less blur, haze and light shafts; flat scenes get no shadows.
// Multipliers, except bloomThresholdAdd.
export const VIEW_ADJUST = {
  side: { shafts: 0.6, bloomThresholdAdd: 0.08 },  // big bright skies would otherwise wash the scene out
  topdown: { dof: 0.5, focusRange: 1.25, haze: 0.6, shafts: 0.45, extrudeShade: 0.55, bloomThresholdAdd: 0.2 },
  flat: { dof: 0.67, shafts: 0.57, shadow: 0 },
};

// Curated looks: post-processing and depth strength that work well together. A look never changes
// the view (Auto / Side / Top-down / Flat), so it combines with any of them. Picking a look replaces
// these keys; moving one of their sliders afterwards makes the look "Custom".
export const LOOK_KEYS = ['dof', 'focusRange', 'dofMaxRadius', 'bloom', 'bloomThreshold', 'shafts', 'haze',
  'exposure', 'saturation', 'contrast', 'warmth', 'vignette', 'grain', 'shadow', 'extrudeShade', 'tiltScale', 'depthScale'];

const look = (name, description, v) => ({ name, description, values: v });
export const LOOKS = {
  hd2d: look('Diorama', 'The default: tilt-shift blur, warm light, gentle bloom.', {
    dof: 1.2, focusRange: 24, dofMaxRadius: 9, bloom: 0.75, bloomThreshold: 0.68, shafts: 0.2, haze: 0.2,
    exposure: 1.0, saturation: 1.15, contrast: 1.08, warmth: 0.35, vignette: 0.4, grain: 0.02,
    shadow: 0.38, extrudeShade: 0.45, tiltScale: 1, depthScale: 1 }),
  clean: look('Clean', 'Sharp and readable: light blur, little glow, no grain. Good for long play.', {
    dof: 0.35, focusRange: 40, dofMaxRadius: 5, bloom: 0.35, bloomThreshold: 0.8, shafts: 0.1, haze: 0.1,
    exposure: 1.0, saturation: 1.05, contrast: 1.02, warmth: 0.1, vignette: 0.2, grain: 0,
    shadow: 0.3, extrudeShade: 0.35, tiltScale: 0.85, depthScale: 0.85 }),
  subtle: look('Subtle', 'Close to the original picture with a little depth. For purists and busy scenes.', {
    dof: 0.3, focusRange: 48, dofMaxRadius: 4, bloom: 0.3, bloomThreshold: 0.85, shafts: 0.05, haze: 0.05,
    exposure: 1.0, saturation: 1.02, contrast: 1.0, warmth: 0.05, vignette: 0.15, grain: 0,
    shadow: 0.25, extrudeShade: 0.3, tiltScale: 0.5, depthScale: 0.5 }),
  miniature: look('Miniature', 'Strong tilt-shift and saturated colour: the scene looks like a toy model.', {
    dof: 2.0, focusRange: 12, dofMaxRadius: 14, bloom: 0.7, bloomThreshold: 0.68, shafts: 0.12, haze: 0.1,
    exposure: 1.05, saturation: 1.4, contrast: 1.12, warmth: 0.25, vignette: 0.35, grain: 0.01,
    shadow: 0.5, extrudeShade: 0.5, tiltScale: 1.25, depthScale: 1.1 }),
  golden: look('Golden hour', 'Warm late-afternoon light: strong glow, light shafts and haze.', {
    dof: 1.1, focusRange: 26, dofMaxRadius: 9, bloom: 1.2, bloomThreshold: 0.58, shafts: 0.45, haze: 0.25,
    exposure: 1.0, saturation: 1.2, contrast: 1.08, warmth: 0.8, vignette: 0.5, grain: 0.02,
    shadow: 0.45, extrudeShade: 0.5, tiltScale: 1, depthScale: 1 }),
  moonlit: look('Moonlit', 'Cool and moody for caves, castles and night scenes.', {
    dof: 1.0, focusRange: 24, dofMaxRadius: 9, bloom: 0.8, bloomThreshold: 0.62, shafts: 0.12, haze: 0.3,
    exposure: 0.85, saturation: 0.85, contrast: 1.15, warmth: -0.6, vignette: 0.65, grain: 0.03,
    shadow: 0.5, extrudeShade: 0.55, tiltScale: 1, depthScale: 1.1 }),
  storybook: look('Storybook', 'Soft pastel picture-book colours with a soft glow.', {
    dof: 0.8, focusRange: 30, dofMaxRadius: 8, bloom: 0.8, bloomThreshold: 0.65, shafts: 0.15, haze: 0.2,
    exposure: 1.05, saturation: 0.95, contrast: 0.95, warmth: 0.3, vignette: 0.25, grain: 0.015,
    shadow: 0.3, extrudeShade: 0.3, tiltScale: 0.9, depthScale: 0.9 }),
  diorama: look('Pixel diorama', 'Depth and shadows only: no blur, glow or colour grading. Crisp pixels.', {
    dof: 0, focusRange: 24, dofMaxRadius: 9, bloom: 0, bloomThreshold: 1.0, shafts: 0, haze: 0,
    exposure: 1.0, saturation: 1.0, contrast: 1.0, warmth: 0, vignette: 0, grain: 0,
    shadow: 0.35, extrudeShade: 0.4, tiltScale: 1, depthScale: 1 }),
};
export const LOOK_ORDER = Object.keys(LOOKS);

export function applyLook(settings, name) {
  const l = LOOKS[name];
  if (!l) return settings;
  return { ...settings, ...structuredClone(l.values), look: name, lookVersion: 2 };
}

// Final values for the renderer: the look tempered by the view, with tilt and depth strength applied.
export function resolveLook(s) {
  const out = { ...s };
  const adj = VIEW_ADJUST[s.view] || {};
  for (const k of ['dof', 'focusRange', 'haze', 'shafts', 'extrudeShade', 'shadow']) {
    if (adj[k] !== undefined) out[k] = s[k] * adj[k];
  }
  if (adj.bloomThresholdAdd) out.bloomThreshold = s.bloomThreshold + adj.bloomThresholdAdd;
  const t = s.tiltScale ?? 1, d = s.depthScale ?? 1;
  out.tilt = s.tilt * t;
  out.depth = s.depth.map((z) => z * d);
  out.extrude = s.extrude.map((x) => x * d);
  return out;
}

// Keyed by the ROM's internal header title (case/spacing-insensitive prefix match).
// These are starting points; every value can be tuned in the settings panel and is saved per game.
// Game types: a genre's shared conventions let the renderer decide instead of guess. Saved per game,
// like everything else in the settings, and chosen automatically for the titles listed below.
// general: any game. Auto view guesses side-on vs top-down from the scroll registers.
// rpg: top-down RPGs and action RPGs. A survey of Chrono Trigger, Final Fantasy III, Secret of Mana,
//   Breath of Fire 1 and 2 and Super Mario RPG (2026-12) found that field maps are always mode 1 with
//   BG1/BG2 as the two map layers (high-priority tiles are the roofs and tree tops you walk behind),
//   BG3 with the priority bit holds text boxes, menus and HUD, BG4 is unused, and characters are 16x16
//   sprites. But BG1 and BG2 often scroll separately (Breath of Fire II never in step), which fooled
//   the side-view guess, and colour math (translucent water, shadows, light, fog) is everywhere.
//   So an RPG's field is always a top-down floor (mode 7 world maps flat), and colour math is baked
//   into the layer it belongs to instead of floating as a separate overlay.
export const GAME_TYPES = {
  general: { name: 'General', description: 'Any game: Auto view guesses side-on or top-down for each scene.' },
  rpg: { name: 'RPG', description: 'Top-down RPGs and action RPGs: the field is always a tilted floor, text and menus stay flat, and translucent water, shadows and fog stay on their layer.' },
};
export const GAME_TYPE_ORDER = Object.keys(GAME_TYPES);
// what choosing a type sets: its scene preset and its own switches
// RPG: no parallax by default (playtesting in Chrono Trigger: any separation stretched the scene). Raised tiles (roofs, upper floors, most of Chrono Trigger's BG1) sliding apart
// from the ground under tilt split buildings and moved characters off their tiles; registered along
// the line of sight they stay in place, and walls fill the small parallax that's left.
const TYPE_KEYS = ['mathBake', 'parallax', 'bridge', 'fill', 'lights', 'castShadow', 'shadowStyle', 'camLife', 'camPush', 'ao', 'particles', 'autoMood'];
const TYPE_SETUP = {
  general: { mathBake: false, parallax: 1, bridge: false, fill: 0, lights: 0, castShadow: 0, shadowStyle: 'blob', camLife: 0, camPush: 0, ao: 0.3, particles: 0, autoMood: 0.4 },
  rpg: { preset: 'topdown', mathBake: true, parallax: 0, bridge: false, fill: 1, lights: 0.3, castShadow: 0.45, shadowStyle: 'silhouette', camLife: 0.5, camPush: 0.6, ao: 0.5, particles: 0.5, autoMood: 0.6 },
};

// Settings for integrated graphics (Intel, AMD APUs): the cheap pixel filter at 2x, fewer blur samples,
// lighter wall slabs and no oversized canvas. Measured at about 40% less GPU time per frame.
export const LIGHT_GRAPHICS = { pixelFilter: 'scale2x', pixelScale: 2, pixelSoft: false, dofTaps: 10, extrudeDensity: 0.5, maxPixelRatio: 1 };

// Pixel filters, all here to compare in play (F6 cycles); the losers get removed later.
// Each upscales the BG and sprite layers before they go into 3D (see renderer/pixelfilters.js).
export const PIXEL_FILTERS = {
  none: 'Original pixels',
  scale2x: 'Scale2x / EPX',
  mmpx: 'MMPX',
  hqx: 'HQx',
  xbr: 'xBR (simple)',
  xbr3: 'xBR level 3',
  superxbr: 'Super xBR',
  scalefx: 'ScaleFX',
  omniscale: 'OmniScale',
  cleanedge: 'cleanEdge',
};
// what each one actually renders at for a chosen scale (fixed-factor filters repeat)
export const PIXEL_FILTER_FACTORS = {
  scale2x: [2], mmpx: [2], superxbr: [2], hqx: [2, 3, 4], scalefx: [3],
};
export const PIXEL_FILTER_ORDER = Object.keys(PIXEL_FILTERS);

export const PROFILES = [
  { match: 'OVERSCANNED DEMO', preset: 'side' },
  { match: 'OVERSCANNED VILLAGE', preset: 'topdown' },
  { match: 'SUPER MARIOWORLD', preset: 'side' },
  { match: 'SUPER MARIO ALL_STARS', preset: 'side' },
  { match: 'SUPER MARIO ALLSTARS', preset: 'side' },
  { match: 'YOSHI\'S ISLAND', preset: 'side' },
  { match: 'SUPER METROID', preset: 'side', overrides: { haze: 0.9, shafts: 0.1, warmth: -0.2 } },
  { match: 'DONKEY KONG COUNTRY', preset: 'side' },
  { match: 'MEGAMAN X', preset: 'side' },
  { match: 'MEGA MAN X', preset: 'side' },
  { match: 'SUPER CASTLEVANIA', preset: 'side', overrides: { warmth: 0.1, haze: 0.8 } },
  { match: 'CONTRA', preset: 'side' },
  { match: 'KIRBY', preset: 'side' },
  { match: 'THE LEGEND OF ZELDA', type: 'rpg', preset: 'topdown' },
  { match: 'ZELDANODENSETSU', type: 'rpg', preset: 'topdown' },
  { match: 'CHRONO TRIGGER', type: 'rpg', preset: 'topdown' },
  { match: 'FINAL FANTASY', type: 'rpg', preset: 'topdown' },
  { match: 'SECRET OF MANA', type: 'rpg', preset: 'topdown' },
  { match: 'SEIKEN DENSETSU', type: 'rpg', preset: 'topdown' },
  { match: 'EARTH BOUND', type: 'rpg', preset: 'topdown' },
  { match: 'EARTHBOUND', type: 'rpg', preset: 'topdown' },
  { match: 'MOTHER', type: 'rpg', preset: 'topdown' },
  { match: 'ILLUSION OF GAIA', type: 'rpg', preset: 'topdown' },
  { match: 'SOULBLAZER', type: 'rpg', preset: 'topdown' },
  { match: 'SOUL BLAZER', type: 'rpg', preset: 'topdown' },
  { match: 'BREATH OF FIRE', type: 'rpg', preset: 'topdown' },
  { match: 'LUFIA', type: 'rpg', preset: 'topdown' },
  { match: 'TERRANIGMA', type: 'rpg', preset: 'topdown' },
  { match: 'SUPER MARIO RPG', type: 'rpg', preset: 'topdown', overrides: { tilt: -20, extrude: [0, 0, 0, 0, 0, 0, 0, 0] } },
  { match: 'F-ZERO', preset: 'flat' },
  { match: 'SUPER MARIOKART', preset: 'flat' },
  { match: 'PILOTWINGS', preset: 'flat' },
];

const norm = (s) => s.toUpperCase().replace(/[^A-Z0-9_'\-]/g, '');

export function findProfile(title) {
  const t = norm(title || '');
  if (!t) return null;
  return PROFILES.find((p) => t.startsWith(norm(p.match))) || null;
}

// Scene shape that Auto view takes from the detected view. Everything else (camera zoom/offset/field
// of view, the look, HUD) stays the user's, so those sliders work in Auto too.
export const GEOMETRY_KEYS = ['tilt', 'depth', 'extrude', 'spriteZ', 'groundSlices', 'skyZ'];

// Every game starts in Auto view (side vs top-down detected per scene from the scroll registers).
// A profile only biases the starting guess or overrides values; explicit presets stay available.
export function settingsFor(title, type) {
  const profile = findProfile(title);
  const gameType = GAME_TYPES[type] ? type : profile?.type || 'general';
  const setup = TYPE_SETUP[gameType];
  // the profile's own tuning applies when the game runs as the type it was written for
  const own = gameType === (profile?.type || 'general');
  const lean = setup.preset || profile?.preset || 'side';
  const fixed = lean === 'flat';  // mode 7 racers etc.
  const base = PRESETS[lean];
  return {
    ...structuredClone(base), ...(own ? profile?.overrides || {} : {}),
    ...Object.fromEntries(TYPE_KEYS.map((k) => [k, setup[k]])), gameType,
    view: fixed ? 'flat' : 'auto', autoLean: lean, profileName: profile?.match || null,
  };
}

// Switches the game type: the type's scene setup and switches; keeps the look, camera framing and HUD.
export function applyGameType(current, title, type) {
  const d = settingsFor(title, type);
  const next = { ...current, gameType: d.gameType, view: d.view, autoLean: d.autoLean };
  for (const k of TYPE_KEYS) next[k] = d[k];
  for (const k of GEOMETRY_KEYS) next[k] = structuredClone(d[k]);
  return next;
}

// Switches the view; keeps the look, camera framing and HUD settings.
export function applyPreset(current, presetName) {
  const p = PRESETS[presetName === 'auto' ? current.autoLean || 'side' : presetName];
  const next = { ...current, view: presetName === 'auto' ? 'auto' : p.view };
  for (const k of GEOMETRY_KEYS) next[k] = structuredClone(p[k]);
  return next;
}

// Settings saved before looks existed carried per-view values that are now view adjustments.
export function migrateSettings(s) {
  s = s.lookVersion === 2 ? s : applyLook(s, 'hd2d');
  // the "softened" filter variants became a separate Soften switch
  const f = s.pixelFilter;
  if (f === 'soft') s = { ...s, pixelFilter: 'none', pixelSoft: true };
  else if (typeof f === 'string' && f.endsWith('-soft')) s = { ...s, pixelFilter: f.slice(0, -5), pixelSoft: true };
  else if (f && !PIXEL_FILTERS[f]) s = { ...s, pixelFilter: 'scale2x' };
  return s;
}
