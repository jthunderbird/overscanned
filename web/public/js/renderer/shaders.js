// GLSL ES 3.00 shaders for the diorama renderer.
import { EXT } from '../emulator.js';

export const SLICE = {
  BG1_LO: 0, BG1_HI: 1, BG2_LO: 2, BG2_HI: 3, BG3_LO: 4, BG3_HI: 5, BG4_LO: 6, BG4_HI: 7,
  OBJ: 8, HUD: 9, COMPOSITE: 10, SUB_ADD: 11, SUB_SUB: 12,
};
export const SLICE_COUNT = 13;

const COMMON = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp sampler2DArray;
`;

// Fullscreen triangle
export const FULLSCREEN_VS = COMMON + /* glsl */ `
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// ---------------------------------------------------------------- decode: capture -> slices
export const DECODE_FS = COMMON + /* glsl */ `
uniform usampler2D uPlanes;   // extended planes: EXT.W x (EXT.H*6) RGBA8UI (capture (0,0) at uOff)
uniform usampler2D uLines;    // 16 x 240 RGBA8UI
uniform int uSlice;
uniform int uVisible;
uniform int uHudAuto;         // mode 1 BG3 high priority -> HUD
uniform int uBg3Scene;        // 1: BG3 scrolls (frame to frame or line to line): a scene layer, not a HUD
uniform uint uUiLines[8];     // auto-detected split-screen UI scanlines (drawn flat)
uniform float uSliceZ[9];     // scene depth of each BG slice and the sprites (smaller = nearer)
uniform ivec4 uRowMap[60];    // for the 3D layers on UI rows: -1 = remembered field, else a mirrored field row
uniform mediump sampler2DArray uFieldCache;  // BG slices as last seen on each row
uniform int uMathBake;        // 1: colour math is baked into the layer pixel that shows it
uniform ivec2 uOff;           // where capture pixel (0, 0) sits in the extended planes and slices
uniform ivec4 uValid;         // capture rect drawn this frame (x0, y0, x1, y1; exclusive end)
uniform ivec4 uLineRows;      // first and last drawn line; z / w = 1: rows above / below are map extension
uniform sampler2D uMask;      // map extension: r = shown (eases in), g = r blurred (see MASK_FS)
uniform ivec4 uScreen;        // the console's own picture (x0, y0, x1, y1; exclusive end): never faded
uniform int uSoft;            // 1: soft room edges and outer border
uniform int uHd;              // sharp mode 7: output pixels per capture pixel (0 = the normal decode)
uniform usampler2D uVram;     // video memory, 256 x 128 RG8UI (r = low byte: mode 7 map, g = high: pixels)
uniform usampler2D uCgram;    // palette, 256 x 1 RG8UI
out vec4 outColor;

// the capture pixel this fragment belongs to (several fragments per pixel in the sharp mode 7 pass)
ivec2 fragXY() { return (uHd > 0 ? ivec2(gl_FragCoord.xy) / uHd : ivec2(gl_FragCoord.xy)) - uOff; }

uint word(uvec4 t) { return t.r | (t.g << 8) | (t.b << 16) | (t.a << 24); }
uint plane(int p, ivec2 xy) { return word(texelFetch(uPlanes, ivec2(xy.x + uOff.x, p * ${EXT.H} + xy.y + uOff.y), 0)); }
uint lineWord(int i, int y) { return word(texelFetch(uLines, ivec2(i, y), 0)); }

vec3 c555(uint c) {
  return vec3(float(c & 31u), float((c >> 5) & 31u), float((c >> 10) & 31u)) / 31.0;
}

vec3 colorMath(vec3 a, vec3 b, bool sub, bool halve) {
  vec3 r = sub ? max(a - b, 0.0) : min(a + b, 1.0);
  return halve ? r * 0.5 : r;
}

// which slice a captured pixel belongs to (-1 = none)
int sliceOf(int source, uint px) {
  if(source <= 3) {
    if(((px >> 16) & 255u) == 0u) return -1;
    return source * 2 + int((px >> 27) & 1u);
  }
  if(source == 4 || source == 5) return 8;
  return -1;
}

// How much of a map extension pixel shows: new parts brighten in from black, and with soft edges
// the picture falls off toward the room's edges and toward the outer border. The console's own
// picture is always whole.
float extensionShade(ivec2 xy) {
  if(xy.x >= uScreen.x && xy.y >= uScreen.y && xy.x < uScreen.z && xy.y < uScreen.w) return 1.0;
  vec2 m = texelFetch(uMask, xy + uOff, 0).rg;
  float f = m.r;
  if(uSoft == 1) {
    f *= smoothstep(0.5, 0.97, m.g);
    // the outer border, on the sides that have extension
    float d = 1e6;
    if(uValid.x < uScreen.x) d = min(d, float(xy.x - uValid.x));
    if(uValid.z > uScreen.z) d = min(d, float(uValid.z - 1 - xy.x));
    if(uValid.y < uScreen.y) d = min(d, float(xy.y - uValid.y));
    if(uValid.w > uScreen.w) d = min(d, float(uValid.w - 1 - xy.y));
    f *= smoothstep(0.0, 40.0, d);
  }
  return f;
}

bool uiLine(int y) { return y >= 1 && y < 240 && ((uUiLines[y >> 5] >> uint(y & 31)) & 1u) == 1u; }
// A window covers the console's own 256 columns of its rows. Past them (the map extension) the core
// draws the field's continuation on those rows, so they stay part of the scene.
bool uiPixel(ivec2 xy) { return xy.x >= 0 && xy.x < 256 && uiLine(xy.y); }
// the line whose registers a row was drawn with: rows of the map extension above the first drawn line
// (below the last) use that line's
int lineRow(int y) {
  if(uLineRows.z == 1 && y < uLineRows.x) y = uLineRows.x;
  if(uLineRows.w == 1 && y > uLineRows.y) y = uLineRows.y;
  return clamp(y, 0, 239);
}

// HUD pixels that leave the 3D scene (status bars, auto-detected BG3)
bool isHudOnly(int slice, int y, uint l0) {
  if(slice < 0) return false;
  bool mode1Bg3Top = ((l0 >> 24) & 7u) == 1u && ((l0 >> 27) & 1u) == 1u;
  if(uHudAuto != 1 || uBg3Scene == 1 || slice != 5 || !mode1Bg3Top) return false;
  // A BG3 that blends (colour math) with a sub screen holding the scene's layers (BG1, BG2, sprites) is
  // an effect over the scene (clouds, fog, light), not a HUD: HUD text and windows are opaque.
  uint l1 = lineWord(1, y), l2 = lineWord(2, y);
  bool bg3Math = ((l1 >> 26) & 1u) == 1u && ((l1 >> 16) & 4u) == 4u;
  bool sceneOnSub = ((l2 >> 8) & 0x13u) != 0u;
  return !(bg3Math && sceneOnSub);
}
// Everything flat on top. Split-screen UI lines (battle windows, text boxes) go flat whole, panel and
// text together so they stay aligned (the 3D layers show mirrored field rows there, see main).
bool isHud(int slice, int x, int y, uint l0) {
  if(slice < 0) return false;
  return uiPixel(ivec2(x, y)) || isHudOnly(slice, y, l0);
}

void decodeMain();
void main() {
  decodeMain();
  if(uSlice != ${SLICE.HUD}) outColor.rgb *= extensionShade(fragXY());
}

// ---- sharp mode 7: the map sampled again at the fragment's own position (between capture pixels and
// between lines) instead of once per capture pixel. Each line's matrix comes from the line words; the
// position between two lines is interpolated when both are mode 7 and continue each other (a pseudo
// 3D floor), as in bsnes-hd's perspective correction. Video memory and palette are as the frame ended.
ivec2 s16(uint w) { return ivec2(int(w << 16) >> 16, int(w) >> 16); }
int clip10(int v) { return (v & 0x2000) != 0 ? (v | ~0x3ff) : (v & 0x3ff); }
bool lineIsM7(int row) {
  int y = lineRow(row);
  return ((lineWord(0, y) >> 24) & 7u) == 7u && ((lineWord(2, y) >> 16) & 1u) == 0u;
}
// map position (in map pixels, fractional) of capture column fx on capture row (row)
vec2 m7Pos(int row, float fx) {
  int y = lineRow(row);
  ivec2 ab = s16(lineWord(7, y)), cd = s16(lineWord(8, y)), c = s16(lineWord(9, y)), o = s16(lineWord(10, y));
  uint f = lineWord(12, y);
  float sy = (f & 2u) != 0u ? 255.0 - float(row) : float(row);
  int dx = clip10(o.x - c.x), dy = clip10(o.y - c.y);
  float bx = float(ab.x * dx + ab.y * dy) + float(ab.y) * sy + float(c.x * 256);
  float by = float(cd.x * dx + cd.y * dy) + float(cd.y) * sy + float(c.y * 256);
  float sx = (f & 1u) != 0u ? 255.0 - fx : fx;
  return vec2(bx + float(ab.x) * sx, by + float(cd.x) * sx) / 256.0;
}
uint vramLo(uint a) { return texelFetch(uVram, ivec2(int(a & 255u), int((a >> 8) & 127u)), 0).r; }
uint vramHi(uint a) { return texelFetch(uVram, ivec2(int(a & 255u), int((a >> 8) & 127u)), 0).g; }
// the palette index at this fragment for the mode 7 layer (layer 0: BG1, 1: BG2 with EXTBG), 0 for
// transparent, -1 when the sharp path doesn't apply here (use the captured pixel)
int m7Index(int layer, ivec2 xy) {
  int y = lineRow(xy.y);
  uint f = lineWord(12, y);
  if(layer == 1 && (f & 16u) == 0u) return -1;           // BG2 only as EXTBG
  if((f & (layer == 0 ? 32u : 64u)) != 0u) return -1;     // mosaic: keep the console's blocks
  if(layer == 0 && ((lineWord(1, y) >> 19) & 1u) == 1u) return -1;  // direct colour
  // Only where the console skips map pixels (more than about one map pixel per screen pixel: the far
  // rows of a perspective floor, a zoomed-out map) does resampling add detail. Where the map is
  // magnified (FF3's world map on foot, Zelda's map zoom: checked 2026-12-29) the pixel filter's
  // rounded version of the captured pixels looks better than the map's own blocks.
  ivec2 ab0 = s16(lineWord(7, y)), cd0 = s16(lineWord(8, y));
  float stepX = length(vec2(float(ab0.x), float(cd0.x))), stepY = length(vec2(float(ab0.y), float(cd0.y)));
  if(max(stepX, stepY) < 272.0) return -1;
  vec2 sub = fract(gl_FragCoord.xy / float(uHd)) - 0.5;   // offset from the console's sample point
  float fx = float(xy.x) + sub.x;
  vec2 p = m7Pos(xy.y, fx);
  int row2 = sub.y >= 0.0 ? xy.y + 1 : xy.y - 1;
  if(lineIsM7(row2) && lineRow(row2) != y) {
    vec2 q = m7Pos(row2, fx);
    // a cut between two scenes (split screen) isn't interpolated
    if(distance(m7Pos(xy.y, 128.0), m7Pos(row2, 128.0)) < 24.0) p = mix(p, q, abs(sub.y));
  }
  ivec2 pi = ivec2(floor(p));
  bool outside = ((pi.x | pi.y) & ~0x3ff) != 0;
  uint fill = (f >> 2) & 3u;
  uint px = uint(pi.x) & 1023u, py = uint(pi.y) & 1023u;
  uint character = fill == 3u && outside ? 0u : vramLo((py >> 3) * 128u + (px >> 3));
  uint c = fill == 2u && outside ? 0u : vramHi((character << 6) | ((py & 7u) << 3) | (px & 7u));
  if(layer == 1) {
    if(int(c >> 7) != (uSlice & 1)) return 0;            // EXTBG: bit 7 is the pixel's priority
    c &= 0x7fu;
  }
  return int(c);
}
vec3 cgramColor(int i) { uvec2 t = texelFetch(uCgram, ivec2(i, 0), 0).rg; return c555(t.r | (t.g << 8)); }

void decodeMain() {
  ivec2 xy = fragXY();
  // outside what the core drew this frame: nothing
  if(xy.x < uValid.x || xy.y < uValid.y || xy.x >= uValid.z || xy.y >= uValid.w) { outColor = vec4(0.0); return; }
  // UI rows (battle windows, text boxes) go flat on top whole; under them the 3D layers show the field
  // as it was last seen on those rows, so the windows float over the scene
  if(uSlice != ${SLICE.HUD} && uSlice != ${SLICE.COMPOSITE} && uiPixel(xy)) {
    if(uSlice == ${SLICE.OBJ}) { outColor = vec4(0.0); return; }
    int m = uRowMap[xy.y >> 2][xy.y & 3];
    if(m < 0) {
      outColor = uSlice < 8 ? texelFetch(uFieldCache, ivec3(xy + uOff, uSlice), 0) : vec4(0.0);
      return;
    }
    xy.y = m;
  }
  int y = lineRow(xy.y);
  uint l0 = lineWord(0, y);
  uint l1 = lineWord(1, y);
  uint l2 = lineWord(2, y);
  float brightness = float((l0 >> 16) & 15u) / 15.0;
  bool disabled = ((l2 >> 16) & 1u) == 1u;
  if(disabled) { outColor = vec4(0.0); return; }

  uint comp = plane(5, xy);
  int winner = int((comp >> 16) & 255u);
  uint winBits = comp >> 24;
  // map extension no layer reaches: nothing at all (shown black), not even the backdrop
  if((winBits & 4u) == 4u) { outColor = vec4(0.0); return; }
  bool clip = (winBits & 1u) == 1u;
  bool mathAllowed = (winBits & 2u) == 2u;
  uint colorFlags = (l1 >> 16) & 255u;
  bool mathSub = (colorFlags & 1u) == 1u;
  bool halve = (colorFlags & 2u) == 2u;
  bool blendSub = (colorFlags & 4u) == 4u;
  uint mathMask = l1 >> 24;
  vec3 fixedColor = c555(l1 & 0x7fffu);

  uint winnerPx = winner <= 3 ? plane(winner, xy) : (winner <= 5 ? plane(4, xy) : 0u);
  int winnerSlice = sliceOf(winner, winnerPx);
  bool winnerMath = mathAllowed && (
    (winner <= 3 && ((mathMask >> uint(winner)) & 1u) == 1u) ||
    (winner == 5 && ((mathMask >> 4u) & 1u) == 1u) ||
    (winner == 6 && ((mathMask >> 5u) & 1u) == 1u));

  if(uSlice == ${SLICE.COMPOSITE}) {
    vec3 c = clip ? vec3(0.0) : c555(comp & 0x7fffu);
    outColor = vec4(c * brightness, 1.0);
    return;
  }

  if(uSlice == ${SLICE.HUD}) {
    if(isHud(winnerSlice, xy.x, y, l0)) {
      vec3 c = clip ? vec3(0.0) : c555(comp & 0x7fffu);
      outColor = vec4(c * brightness, 1.0);
    } else {
      outColor = vec4(0.0);
    }
    return;
  }

  // the sub-screen pixel that colour math blends with (highest priority sub-screen layer)
  vec3 subColor = vec3(0.0);
  bool subPixel = false;
  int subLayer = -1;
  {
    uint best = 0u;
    for(int p = 0; p < 5; p++) {
      uint q = plane(p, xy);
      uint pr = (q >> 16) & 255u;
      if(pr > best && ((q >> 24) & 2u) == 2u) { best = pr; subColor = c555(q & 0x7fffu); subPixel = true; subLayer = p; }
    }
  }
  bool blendsWithSub = winnerMath && blendSub && !clip;

  // sub-screen contribution, drawn as an overlay with additive / subtractive blending
  if(uSlice == ${SLICE.SUB_ADD} || uSlice == ${SLICE.SUB_SUB}) {
    bool wantSub = uSlice == ${SLICE.SUB_SUB};
    if(uMathBake == 1 || !blendsWithSub || mathSub != wantSub || isHudOnly(winnerSlice, y, l0)) { outColor = vec4(0.0); return; }
    vec3 c = subPixel ? subColor : fixedColor;        // empty sub screen = fixed colour
    if(halve && subPixel && winner != 6) c *= 0.5;
    outColor = vec4(c * brightness, 0.0);             // a = 0: pure add / subtract
    return;
  }

  int layer = uSlice <= 7 ? uSlice >> 1 : 4;
  uint px = plane(layer, xy);
  uint prio = (px >> 16) & 255u;
  uint flags = px >> 24;
  if(prio == 0u) { outColor = vec4(0.0); return; }
  int mySlice = layer == 4 ? 8 : layer * 2 + int((flags >> 3) & 1u);
  if(mySlice != uSlice || isHudOnly(mySlice, y, l0)) { outColor = vec4(0.0); return; }

  bool onMain = (flags & 1u) == 1u;
  bool iWin = onMain && (layer == 4 ? (winner == 4 || winner == 5) : winner == layer);
  // A pixel the original frame hid behind another layer must not end up in front of it in 3D: games
  // park whole layers (clouds, fog, light beams) behind opaque tiles until a scene needs them.
  if(onMain && !iWin && winnerSlice >= 0 && winnerSlice <= 8 && uSliceZ[mySlice] < uSliceZ[winnerSlice] - 0.01) {
    outColor = vec4(0.0); return;
  }
  vec3 color = c555(px & 0x7fffu);
  float alpha = 1.0;
  // sharp mode 7: this fragment's own map pixel (where the console's pixel showed this layer)
  bool sharp = false;
  if(uHd > 0 && layer <= 1 && ((l0 >> 24) & 7u) == 7u) {
    int idx = m7Index(layer, xy);
    if(idx == 0) { outColor = vec4(0.0); return; }
    if(idx > 0) { color = cgramColor(idx); sharp = true; }
  }

  // Baked colour math: the layer pixel that shows the blend carries the final colour, so translucent
  // water, shadows, light and fog stay on their own layer in 3D instead of floating as an overlay.
  // Where the main screen is empty (backdrop) the sub-screen layer seen through it carries the colour.
  if(uMathBake == 1) {
    vec3 finalColor = clip ? vec3(0.0) : c555(comp & 0x7fffu);
    if(!onMain) {
      bool shows = winner == 6 && blendsWithSub && subLayer == layer;
      outColor = shows ? vec4(finalColor * brightness, 1.0) : vec4(0.0);
      return;
    }
    if(layer == 4 && !iWin && winner <= 3) { outColor = vec4(0.0); return; }
    if(iWin && sharp && !clip) {
      // the console's blend, redone with this fragment's colour (the sub screen and fixed colour stay)
      if(winnerMath) color = blendSub ? (subPixel ? colorMath(color, subColor, mathSub, halve) : colorMath(color, fixedColor, mathSub, false))
                                      : colorMath(color, fixedColor, mathSub, halve);
    }
    else if(iWin) color = finalColor;
    else if(clip) color = vec3(0.0);
    outColor = vec4(color * brightness, 1.0);
    return;
  }
  // sub-screen-only pixels are handled by the SUB overlays
  if(!onMain) { outColor = vec4(0.0); return; }
  // sprite pixels that lost to a higher-priority background pixel were invisible in the original
  // (games hide masks, shading and helper sprites this way): drop them so they can't poke through
  if(layer == 4 && !iWin && winner <= 3) { outColor = vec4(0.0); return; }
  if(clip) {
    color = vec3(0.0);
  } else if(iWin && winnerMath) {
    if(blendSub) {
      // main stays opaque; the overlay adds/subtracts the sub screen. Halving applies to both.
      if(halve && subPixel) color *= 0.5;
    } else {
      color = colorMath(color, fixedColor, mathSub, halve);
    }
  }
  outColor = vec4(color * brightness, alpha);
}`;

// ---------------------------------------------------------------- map extension mask
// r: where the map extension shows something, easing up from 0 when a part appears (going away is
// immediate: it is black then anyway). Kept from frame to frame in extension pixel coordinates.
export const MASK_FS = COMMON + /* glsl */ `
uniform usampler2D uPlanes;
uniform sampler2D uPrev;
uniform ivec2 uOff;
uniform ivec4 uValid;
uniform float uRate;          // share of the way to go this frame
out vec4 outColor;
uint word(uvec4 t) { return t.r | (t.g << 8) | (t.b << 16) | (t.a << 24); }
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy), xy = t - uOff;
  float target = 0.0;
  if(xy.x >= uValid.x && xy.y >= uValid.y && xy.x < uValid.z && xy.y < uValid.w) {
    uint comp = word(texelFetch(uPlanes, ivec2(t.x, 5 * ${EXT.H} + t.y), 0));
    target = ((comp >> 24) & 4u) == 4u ? 0.0 : 1.0;
  }
  float prev = texelFetch(uPrev, t, 0).r;
  float r = target < prev ? target : prev + (target - prev) * uRate;
  outColor = vec4(r, r, 0.0, 1.0);
}`;
// g = r blurred along one axis (run across, then down); r passes through
export const MASK_BLUR_FS = COMMON + /* glsl */ `
uniform sampler2D uSrc;
uniform ivec2 uDir;
uniform int uFromG;           // 1: blur g (second pass), 0: blur r
out vec4 outColor;
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(uSrc, 0);
  vec2 here = texelFetch(uSrc, t, 0).rg;
  float sum = 0.0, wsum = 0.0;
  for(int k = -8; k <= 8; k++) {
    ivec2 q = clamp(t + uDir * (k * 2), ivec2(0), size - 1);
    vec2 v = texelFetch(uSrc, q, 0).rg;
    float w = 1.0 - abs(float(k)) / 9.0;
    sum += (uFromG == 1 ? v.g : v.r) * w;
    wsum += w;
  }
  outColor = vec4(here.r, sum / wsum, 0.0, 1.0);
}`;

// ---------------------------------------------------------------- pixel filters
// BG1-BG4 (low/high) and sprites get upscaled by the chosen pixel filter (see pixelfilters.js)
export const UPSCALED_SLICES = 9;

// ---------------------------------------------------------------- scene
export const SCENE_VS = COMMON + /* glsl */ `
layout(location = 0) in vec2 aCorner;     // 0..1 quad corner
uniform mat4 uViewProj;
uniform vec3 uOrigin;      // world position of the quad's (0,0) corner
uniform vec3 uAxisX;       // world vector spanning the quad's width
uniform vec3 uAxisY;       // world vector spanning the quad's height
uniform vec3 uStep;        // per-instance offset (extrusion)
uniform float uAxisStep;   // per-instance growth of the quad (extrusion copies keep their registration)
uniform vec4 uUvRect;      // u0, v0, u1, v1 in capture pixels
out vec2 vTex;             // capture pixel coordinates
out float vInstance;
out vec3 vWorld;
void main() {
  float i = float(gl_InstanceID);
  vec3 p = uOrigin + (uAxisX * aCorner.x + uAxisY * aCorner.y) * (1.0 + uAxisStep * i) + uStep * i;
  vTex = mix(uUvRect.xy, uUvRect.zw, aCorner);
  vInstance = float(gl_InstanceID);
  vWorld = p;
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

export const SCENE_FS = COMMON + /* glsl */ `
uniform sampler2DArray uSlices;
uniform sampler2DArray uHi;  // upscaled BG and sprite slices (uUpscale x)
uniform int uUpscale;
uniform int uSoft;           // 1: plain bilinear (soft) instead of sharp texels
uniform usampler2D uLines;
uniform int uMode;          // 0 slice, 1 sky, 2 shadow, 4 character shadow mask
uniform int uSlice;
// Phase A lighting, all in capture space so it stays registered with the game's pixels
uniform sampler2D uLightMap;  // light from bright warm pixels (64 x 60 cells over 256 x 240)
uniform float uLightGain;
uniform float uAmbient;       // < 1 darkens a lit scene away from its lights
uniform float uFlicker;
uniform float uTime;
uniform int uCastMask;        // slices whose pixels shadow this one (raised tiles)
uniform vec2 uCastOff;        // shadow offset in capture pixels
uniform float uCastStrength;
uniform float uAO;            // ambient occlusion where raised tiles meet the floor
uniform float uRim;           // directional light on sprites (lit side, rim, far-side shade)
uniform vec4 uPoint[8];       // point lights for sprites: capture x, y, intensity, radius
uniform vec3 uPointColor[8];
uniform int uPointCount;
uniform sampler2D uShadowMask;  // character shadows in capture space (see buildShadowMask)
uniform vec4 uClampRect;    // valid capture pixel rect (x0, y0, x1, y1)
uniform float uInstances;
uniform float uShadeStep;   // darkening per extrusion copy
uniform vec3 uCamPos;
uniform float uFocusDist;
uniform vec3 uHazeColor;
uniform float uHaze;
uniform float uAlpha;
uniform float uLight;       // top light / ambient balance for extrusions
uniform vec2 uTexOff;       // capture pixel (0, 0) in the slice textures
uniform vec2 uTexSize;      // slice texture size (the extended capture)
uniform ivec4 uLineRows;    // see DECODE_FS
uniform vec4 uSkyMap;       // the farthest layer's plane: z, world x / y of capture (0, row 1), world units per pixel
uniform float uPar;         // pixel aspect (world x per capture pixel, before scaling)
out vec4 outColor;
in vec2 vTex;
in float vInstance;
in vec3 vWorld;

uint lineWord(int i, int y) {
  uvec4 t = texelFetch(uLines, ivec2(i, y), 0);
  return t.r | (t.g << 8) | (t.b << 16) | (t.a << 24);
}
vec3 c555(uint c) { return vec3(float(c & 31u), float((c >> 5) & 31u), float((c >> 10) & 31u)) / 31.0; }
vec3 toLinear(vec3 c) { return pow(c, vec3(2.2)); }
vec2 sliceUv(vec2 tex) { return (tex + uTexOff) / uTexSize; }

// "sharp bilinear": crisp texels with antialiased edges under perspective
vec4 sampleSharp(vec2 tex) {
  tex = clamp(tex, uClampRect.xy, uClampRect.zw);
  if(uSoft == 1) {
    if(uUpscale > 1 && uSlice < ${UPSCALED_SLICES}) return texture(uHi, vec3(sliceUv(tex), float(uSlice)));
    return texture(uSlices, vec3(sliceUv(tex), float(uSlice)));
  }
  if(uUpscale > 1 && uSlice < ${UPSCALED_SLICES}) {
    vec2 th = (tex + uTexOff) * float(uUpscale);
    vec2 sh = floor(th + 0.5);
    vec2 fh = max(fwidth(th), vec2(1e-4));
    vec2 t = sh + clamp((th - sh) / fh, -0.5, 0.5);
    return texture(uHi, vec3(t / (uTexSize * float(uUpscale)), float(uSlice)));
  }
  vec2 seam = floor(tex + 0.5);
  vec2 d = tex - seam;
  vec2 fw = max(fwidth(tex), vec2(1e-4));
  vec2 t = seam + clamp(d / fw, -0.5, 0.5);
  return texture(uSlices, vec3(sliceUv(t), float(uSlice)));
}

vec3 haze(vec3 c) {
  float dist = length(vWorld - uCamPos);
  float h = 1.0 - exp(-max(dist - uFocusDist, 0.0) * uHaze);
  return mix(c, uHazeColor, clamp(h, 0.0, 0.85));
}

void main() {
  if(uMode == 1) {
    // sky: per-line backdrop colour, seen through the layers: where the line of sight crosses the
    // farthest layer's plane, the picture (or its map extension) must show the backdrop there. Past the
    // layers' edge the screen stays black (the sky plane is bigger than the layers under parallax).
    vec3 ray = vWorld - uCamPos;
    vec3 hit = uCamPos + ray * ((uSkyMap.x - uCamPos.z) / ray.z);
    vec2 tex = vec2((hit.x - uSkyMap.y) / (uPar * uSkyMap.w), (hit.y - uSkyMap.z) / uSkyMap.w + 1.0);
    if(any(lessThan(tex, uClampRect.xy - 0.5)) || any(greaterThan(tex, uClampRect.zw + 0.5))) discard;
    if(texture(uSlices, vec3(sliceUv(tex), float(${SLICE.COMPOSITE}))).a < 0.5) discard;
    int y = int(floor(tex.y));
    if(uLineRows.z == 1 && y < uLineRows.x) y = uLineRows.x;
    if(uLineRows.w == 1 && y > uLineRows.y) y = uLineRows.y;
    y = clamp(y, 0, 239);
    uint l0 = lineWord(0, y);
    uint l1 = lineWord(1, y);
    uint l2 = lineWord(2, y);
    vec3 c = c555(l0 & 0x7fffu);
    uint colorFlags = (l1 >> 16) & 255u;
    if(((l1 >> 29) & 1u) == 1u && (colorFlags & 4u) == 0u) {
      vec3 f = c555(l1 & 0x7fffu);
      c = (colorFlags & 1u) == 1u ? max(c - f, 0.0) : min(c + f, 1.0);
      if((colorFlags & 2u) == 2u) c *= 0.5;
    }
    c *= float((l0 >> 16) & 15u) / 15.0;
    if(((l2 >> 16) & 1u) == 1u) c = vec3(0.0);
    vec3 lc = toLinear(c);
    outColor = vec4(mix(lc, haze(lc), 0.35) * (uLightGain > 0.0 ? uAmbient : 1.0), 1.0);
    return;
  }
  if(uMode == 2) {
    // soft contact shadow: radial falloff in quad space
    vec2 q = (vTex - 0.5) * 2.0;
    float a = smoothstep(1.0, 0.2, length(q)) * uAlpha;
    outColor = vec4(0.0, 0.0, 0.0, a);
    return;
  }
  if(uMode == 4) {
    // character shadows, softened with a small blur (the mask is filtered linearly)
    vec2 res = vec2(256.0, 240.0);
    float a = texture(uShadowMask, vTex / res).r * 0.4;
    a += (texture(uShadowMask, (vTex + vec2(0.9, 0.6)) / res).r + texture(uShadowMask, (vTex + vec2(-0.9, -0.6)) / res).r
        + texture(uShadowMask, (vTex + vec2(0.6, -0.9)) / res).r + texture(uShadowMask, (vTex + vec2(-0.6, 0.9)) / res).r) * 0.15;
    if(a < 0.004) discard;
    outColor = vec4(0.0, 0.0, 0.0, a * uAlpha);
    return;
  }
  vec4 s = sampleSharp(vTex);
  bool copy = vInstance > 0.5;
  if(s.a < 0.02 && dot(s.rgb, vec3(1.0)) < 0.004) discard;  // fully empty (additive pixels have a=0 but rgb>0)
  if(copy && s.a < 0.98) discard;                              // only solid pixels are extruded
  vec3 c = s.a > 0.0 ? s.rgb / s.a : s.rgb;                    // un-premultiply
  c = toLinear(c);
  // shadows from raised tiles: their pixels, offset along the sun, darken what's below
  if(uCastStrength > 0.0 && uCastMask != 0 && !copy) {  // top surface only: slab copies are hidden under it
    float occ = 0.0;
    for(int k = 0; k < 8; k++) {
      if(((uCastMask >> k) & 1) == 0) continue;
      float a = 0.0;
      for(int i = 0; i < 4; i++) {
        vec2 o = vec2((i & 1) == 0 ? -1.0 : 1.0, i < 2 ? -1.0 : 1.0) * 1.5;
        a += texture(uSlices, vec3(sliceUv(vTex - uCastOff + o), float(k))).a;
      }
      occ = max(occ, a * 0.25);
    }
    c *= 1.0 - occ * uCastStrength;
  }
  // ambient occlusion: how much of a ring around this pixel is covered by raised tiles; the floor right
  // next to a wall, cliff or table sits in its soft shade
  if(uAO > 0.0 && uCastMask != 0 && !copy && uSlice != ${SLICE.OBJ}) {
    float occ = 0.0;
    for(int k = 0; k < 8; k++) {
      if(((uCastMask >> k) & 1) == 0) continue;
      float a = 0.0;
      for(int i = 0; i < 8; i++) {
        float ang = float(i) * 0.785398;
        float r = (i & 1) == 0 ? 3.0 : 6.0;
        a += texture(uSlices, vec3(sliceUv(vTex + vec2(cos(ang), sin(ang)) * r), float(k))).a;
      }
      occ = max(occ, a / 8.0);
    }
    c *= 1.0 - uAO * 0.7 * smoothstep(0.0, 0.6, occ);
  }
  // local lights
  if(uLightGain > 0.0) {
    vec2 res = vec2(256.0, 240.0);
    vec3 L = texture(uLightMap, vTex / res).rgb;
    vec3 lit = L * uLightGain;
    if(uRim > 0.0 && uSlice == ${SLICE.OBJ}) {
      // Characters are lit by the point lights (flames, torches) one by one. Along the direction to each
      // light, measure how far this pixel is from the character's edge facing the light and from the edge
      // facing away: the near side takes the light (and its flicker) with a bright rim on the very edge,
      // the far side falls into shade. The even light-map glow stays only as a soft fill.
      lit *= 0.35;
      float shade = 0.0;
      for(int n = 0; n < 8; n++) {
        if(n >= uPointCount) break;
        vec2 d = uPoint[n].xy - vTex;
        float dist2 = dot(d, d), R = uPoint[n].w;
        float f = uPoint[n].z * R * R / (dist2 + R * R) * smoothstep(R * 3.0, R * 1.5, sqrt(dist2));
        if(f < 0.02) continue;
        vec2 dir = d * inversesqrt(max(dist2, 1.0));
        float toward = 10.0, away = 10.0;
        for(int i = 1; i <= 5; i++) {
          float fi = float(i) * 2.0;
          if(toward > 9.5 && texture(uSlices, vec3(sliceUv(vTex + dir * fi), float(${SLICE.OBJ}))).a < 0.5) toward = fi;
          if(away > 9.5 && texture(uSlices, vec3(sliceUv(vTex - dir * fi), float(${SLICE.OBJ}))).a < 0.5) away = fi;
        }
        float side = away / (toward + away);  // 1 at the edge facing the light, 0 at the far edge
        vec3 col = uPointColor[n] * f * uLightGain;
        lit += col * (0.15 + 1.8 * side * side) * uRim;
        lit += col * smoothstep(0.7, 1.0, side) * step(toward, 2.5) * 1.5 * uRim;  // rim right on the lit edge
        shade = max(shade, min(f, 1.0) * (1.0 - side));
      }
      c *= 1.0 - 0.5 * clamp(shade * uRim, 0.0, 1.0);  // the side away from the light falls into shade
    }
    c *= uAmbient + min(lit, vec3(2.5));
  }
  if(copy) {
    float k = vInstance / max(uInstances - 1.0, 1.0);
    c *= mix(1.0, 1.0 - uShadeStep, k) * uLight;
  }
  c = haze(c);
  float a = s.a * uAlpha;
  outColor = vec4(c * (s.a > 0.0 ? a : 1.0), a);
}`;

// ---------------------------------------------------------------- post
export const BRIGHT_FS = COMMON + /* glsl */ `
uniform sampler2D uScene;
uniform float uThreshold;
uniform vec2 uTexel;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec3 c = vec3(0.0);
  c += texture(uScene, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  c += texture(uScene, vUv + uTexel * vec2( 1.0, -1.0)).rgb;
  c += texture(uScene, vUv + uTexel * vec2(-1.0,  1.0)).rgb;
  c += texture(uScene, vUv + uTexel * vec2( 1.0,  1.0)).rgb;
  c *= 0.25;
  float l = max(c.r, max(c.g, c.b));
  float knee = uThreshold * 0.5;
  float soft = clamp(l - uThreshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee + 1e-4);
  float w = max(soft, l - uThreshold) / max(l, 1e-4);
  outColor = vec4(c * w, 1.0);
}`;

export const DOWN_FS = COMMON + /* glsl */ `
uniform sampler2D uSrc;
uniform vec2 uTexel;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec3 c = texture(uSrc, vUv).rgb * 4.0;
  c += texture(uSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  c += texture(uSrc, vUv + uTexel * vec2( 1.0, -1.0)).rgb;
  c += texture(uSrc, vUv + uTexel * vec2(-1.0,  1.0)).rgb;
  c += texture(uSrc, vUv + uTexel * vec2( 1.0,  1.0)).rgb;
  outColor = vec4(c / 8.0, 1.0);
}`;

export const UP_FS = COMMON + /* glsl */ `
uniform sampler2D uSrc;
uniform vec2 uTexel;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec3 c = vec3(0.0);
  c += texture(uSrc, vUv + uTexel * vec2(-1.0, 0.0)).rgb * 2.0;
  c += texture(uSrc, vUv + uTexel * vec2( 1.0, 0.0)).rgb * 2.0;
  c += texture(uSrc, vUv + uTexel * vec2(0.0, -1.0)).rgb * 2.0;
  c += texture(uSrc, vUv + uTexel * vec2(0.0,  1.0)).rgb * 2.0;
  c += texture(uSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  c += texture(uSrc, vUv + uTexel * vec2( 1.0, -1.0)).rgb;
  c += texture(uSrc, vUv + uTexel * vec2(-1.0,  1.0)).rgb;
  c += texture(uSrc, vUv + uTexel * vec2( 1.0,  1.0)).rgb;
  outColor = vec4(c / 12.0, 1.0);
}`;

// depth of field: circle of confusion from depth, golden-angle gather
export const DOF_FS = COMMON + /* glsl */ `
uniform sampler2D uScene;
uniform sampler2D uDepth;
uniform vec2 uTexel;
uniform float uNear;
uniform float uFar;
uniform float uFocusDist;
uniform float uFocusRange;
uniform float uMaxRadius;   // pixels
uniform float uAmount;
uniform int uTaps;
in vec2 vUv;
out vec4 outColor;

float linearDepth(float d) {
  float z = d * 2.0 - 1.0;
  return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear));
}
float coc(vec2 uv) {
  float z = linearDepth(texture(uDepth, uv).r);
  float r = (abs(z - uFocusDist) - uFocusRange) / max(z, 1.0) * uAmount * 200.0;
  return clamp(r, 0.0, uMaxRadius);
}
void main() {
  float center = coc(vUv);
  vec3 acc = texture(uScene, vUv).rgb;
  float total = 1.0;
  if(center > 0.5) {
    const float GOLDEN = 2.39996323;
    for(int i = 1; i < 48; i++) {
      if(i >= uTaps) break;
      float r = sqrt(float(i) / float(uTaps)) * uMaxRadius;
      if(r > center) continue;
      float a = float(i) * GOLDEN;
      vec2 uv = vUv + vec2(cos(a), sin(a)) * r * uTexel;
      float sc = coc(uv);
      // ignore sharp (in-focus) samples so they don't bleed into blurred areas
      float w = smoothstep(r - 1.5, r + 0.5, sc + 1.0);
      acc += texture(uScene, uv).rgb * w;
      total += w;
    }
  }
  outColor = vec4(acc / total, center);
}`;

// light shafts: radial blur of the bright sky from a light position
export const SHAFTS_FS = COMMON + /* glsl */ `
uniform sampler2D uScene;
uniform sampler2D uDepth;
uniform vec2 uLight;
uniform float uSkyDepth;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec2 dir = (uLight - vUv) / 40.0;
  vec2 uv = vUv;
  vec3 acc = vec3(0.0);
  float decay = 1.0;
  for(int i = 0; i < 40; i++) {
    uv += dir;
    float sky = step(uSkyDepth, texture(uDepth, uv).r);
    vec3 c = texture(uScene, uv).rgb;
    acc += c * sky * decay;
    decay *= 0.965;
  }
  outColor = vec4(acc / 40.0, 1.0);
}`;

export const FINAL_FS = COMMON + /* glsl */ `
uniform sampler2D uColor;     // DOF result
uniform sampler2D uBloom;
uniform sampler2D uShafts;
uniform float uBloomStrength;
uniform float uShaftStrength;
uniform float uExposure;
uniform float uSaturation;
uniform float uContrast;
uniform float uWarmth;
uniform float uVignette;
uniform float uGrain;
uniform float uTime;
uniform float uFill;         // 0..1: stretch each row of the tilted playfield out to the screen edges
uniform vec4 uEdgeX;         // left x at bottom, left x at top, right x at bottom, right x at top (uv)
uniform vec2 uEdgeY;         // uv y of the playfield's bottom and top rows
in vec2 vUv;
out vec4 outColor;

vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233)) + uTime) * 43758.5453); }

void main() {
  vec2 uv = vUv;
  if(uFill > 0.0) {
    // the playfield's side edges are straight lines on screen: map the screen width onto them
    float t = (uv.y - uEdgeY.x) / (uEdgeY.y - uEdgeY.x);
    // only ever pull inward: where the playfield already runs past the screen edge (narrow FOV, 4:3),
    // sampling beyond the rendered image would smear its edge pixels into streaks
    float l = max(mix(uEdgeX.x, uEdgeX.y, t), 0.0), r = min(mix(uEdgeX.z, uEdgeX.w, t), 1.0);
    uv.x = mix(uv.x, mix(l, r, uv.x), uFill);
  }
  vec3 c = texture(uColor, uv).rgb;
  c += texture(uBloom, uv).rgb * uBloomStrength;
  c += texture(uShafts, uv).rgb * uShaftStrength * vec3(1.0, 0.92, 0.75);
  c *= uExposure;
  c *= vec3(1.0 + uWarmth * 0.10, 1.0 + uWarmth * 0.02, 1.0 - uWarmth * 0.10);
  c = aces(c);
  c = pow(c, vec3(1.0 / 2.2));
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, uSaturation);
  c = (c - 0.5) * uContrast + 0.5;
  vec2 v = vUv - 0.5;
  // darkens the outer edge and corners only; starting nearer the middle turns bright skies grey
  c *= 1.0 - uVignette * smoothstep(0.45, 1.1, dot(v, v) * 2.2);
  c += (hash(vUv * 1000.0) - 0.5) * uGrain;
  outColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

// flat blit of a slice (classic mode and HUD overlay), sharp-bilinear
export const BLIT_FS = COMMON + /* glsl */ `
uniform sampler2DArray uSlices;
uniform int uSlice;
uniform vec4 uRect;          // destination rect in uv space
uniform float uVisible;
uniform float uShadow;       // > 0: draw a soft drop shadow of the slice instead (HUD depth)
uniform vec2 uTexOff;
uniform vec2 uTexSize;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec2 p = (vUv - uRect.xy) / (uRect.zw - uRect.xy);
  if(uShadow > 0.0) {
    // offset down-right by 3-4 source pixels, blurred over a 5x5 grid of taps
    vec2 tex = vec2(p.x * 256.0 - 3.0, 1.0 + (1.0 - p.y) * uVisible - 4.0);
    float a = 0.0;
    for(int j = -2; j <= 2; j++) for(int i = -2; i <= 2; i++) {
      vec2 t = tex + vec2(i, j) * 1.6;
      if(t.x < 0.0 || t.x > 256.0 || t.y < 1.0 || t.y > 1.0 + uVisible) continue;
      a += texture(uSlices, vec3((t + uTexOff) / uTexSize, float(uSlice))).a;
    }
    a = a / 25.0 * uShadow;
    if(a < 0.004) discard;
    outColor = vec4(0.0, 0.0, 0.0, a);
    return;
  }
  if(any(lessThan(p, vec2(0.0))) || any(greaterThan(p, vec2(1.0)))) discard;
  vec2 tex = vec2(p.x * 256.0, 1.0 + (1.0 - p.y) * uVisible);
  vec2 seam = floor(tex + 0.5);
  vec2 d = tex - seam;
  vec2 fw = max(fwidth(tex), vec2(1e-4));
  tex = seam + clamp(d / fw, -0.5, 0.5);
  vec4 s = texture(uSlices, vec3((tex + uTexOff) / uTexSize, float(uSlice)));
  if(s.a < 0.01) discard;
  outColor = s;
}`;

// ---------------------------------------------------------------- ambient particles (embers, dust)
export const PARTICLE_VS = COMMON + /* glsl */ `
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aPos;    // world x, y, z, size (world units)
layout(location = 2) in vec4 aColor;  // premultiplied linear rgb (may exceed 1 for bloom)
uniform mat4 uViewProj;
out vec2 vQ;
out vec3 vColor;
void main() {
  vQ = aCorner * 2.0 - 1.0;
  vColor = aColor.rgb;
  vec3 p = aPos.xyz + vec3(vQ * 0.5 * aPos.w, 0.0);
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

export const PARTICLE_FS = COMMON + /* glsl */ `
in vec2 vQ;
in vec3 vColor;
out vec4 outColor;
void main() {
  float r = length(vQ);
  if(r > 1.0) discard;
  float a = (1.0 - r) * (1.0 - r);
  outColor = vec4(vColor * a, 0.0);
}`;
