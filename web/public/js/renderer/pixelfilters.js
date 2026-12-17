// Pixel-art upscaling filters, run on each BG / sprite slice before it goes into 3D.
//
// Most of these are ports of the libretro slang shaders (https://github.com/libretro/slang-shaders,
// edge-smoothing/), adapted to GLSL ES 3.00 and to layers with transparency:
//  - every pass runs once per slice of a texture array (uLayer), with nearest sampling
//  - colours stay premultiplied RGBA, so blends with transparent pixels come out right
//  - comparisons see transparency as its own colour (keyc), so silhouettes get smoothed too
// Each source's copyright and licence is kept next to its port (see THIRD_PARTY.md).
//
// A filter is a list of passes per run. Each run multiplies the size by one of its factors; runs repeat
// to reach the chosen scale (e.g. ScaleFX is 3x, so "8x" becomes 3x then 3x = 9x). Freescale filters
// render straight at the chosen scale.

const HEAD = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
uniform int uLayer;
uniform vec4 SourceSize;    // w, h, 1/w, 1/h of Source
uniform vec4 OriginalSize;  // of the run's input
uniform vec4 OutputSize;
out vec4 FragColor;
vec2 vTexCoord;             // 0..1 over the output, like a slang shader's
#define TEX(s, uv) texture(s, vec3(uv, float(uLayer)))
#define TEXO(s, uv, o) textureOffset(s, vec3(uv, float(uLayer)), o)
// colour for comparisons: transparency reads as a key colour no game pixel is likely to use
vec3 keyc(vec4 c) { return c.rgb + (1.0 - c.a) * vec3(1.0, 0.0, 1.0); }
`;
const frag = (body) => HEAD + body + `
void main() { vTexCoord = gl_FragCoord.xy * OutputSize.zw; run(); }`;

// ------------------------------------------------------------------ Scale2x / EPX (Andrea Mazzoleni)
// Each output pixel copies a neighbour where two neighbours agree along an edge. Never invents colours.
const SCALE2X = frag(/* glsl */ `
uniform sampler2DArray Source;
vec4 at(ivec2 p) {
  p = clamp(p, ivec2(0), ivec2(SourceSize.xy) - 1);
  return texelFetch(Source, ivec3(p, uLayer), 0);
}
bool eq(vec4 a, vec4 b) { return all(lessThan(abs(a - b), vec4(0.5 / 255.0))); }
void run() {
  ivec2 o = ivec2(gl_FragCoord.xy);
  ivec2 p = o / 2;
  ivec2 q = o - p * 2;
  vec4 P = at(p);
  vec4 A = at(p + ivec2(0, -1)), B = at(p + ivec2(1, 0)), C = at(p + ivec2(-1, 0)), D = at(p + ivec2(0, 1));
  vec4 r = P;
  if(q.x == 0 && q.y == 0) { if(eq(C, A) && !eq(C, D) && !eq(A, B)) r = A; }
  else if(q.x == 1 && q.y == 0) { if(eq(A, B) && !eq(A, C) && !eq(B, D)) r = B; }
  else if(q.x == 0) { if(eq(D, C) && !eq(D, B) && !eq(C, A)) r = C; }
  else { if(eq(B, D) && !eq(B, A) && !eq(D, C)) r = D; }
  FragColor = r;
}`);

// ------------------------------------------------------------------ xBR level 1 (after Hyllian), freescale
// For each corner of a source pixel, if the pixels along one diagonal agree better than along the other,
// an edge runs there and the corner beyond it takes the neighbour's colour (thin antialiased seam).
const XBR1 = frag(/* glsl */ `
uniform sampler2DArray Source;
ivec2 P;
vec4 at(int dx, int dy) {
  ivec2 q = clamp(P + ivec2(dx, dy), ivec2(0), ivec2(SourceSize.xy) - 1);
  return texelFetch(Source, ivec3(q, uLayer), 0);
}
float d(vec4 a, vec4 b) { return dot(abs(a - b), vec4(0.299, 0.587, 0.114, 0.7)); }
vec4 E;
vec2 fp;
float aa;
vec4 corner(vec4 r, int sx, int sy) {
  vec4 F = at(sx, 0), H = at(0, sy), I = at(sx, sy);
  vec4 C = at(sx, -sy), G = at(-sx, sy), F4 = at(2 * sx, 0), H5 = at(0, 2 * sy);
  vec4 D = at(-sx, 0), B = at(0, -sy), I5 = at(sx, 2 * sy), I4 = at(2 * sx, sy);
  float alongFH = d(E, C) + d(E, G) + d(I, F4) + d(I, H5) + 4.0 * d(H, F);
  float alongEI = d(H, D) + d(H, I5) + d(F, I4) + d(F, B) + 4.0 * d(E, I);
  if(alongFH >= alongEI) return r;
  vec4 c = d(E, F) <= d(E, H) ? F : H;
  float q = (sx > 0 ? fp.x : 1.0 - fp.x) + (sy > 0 ? fp.y : 1.0 - fp.y);
  return mix(r, c, smoothstep(1.5 - aa, 1.5 + aa, q));
}
void run() {
  float scale = OutputSize.x * SourceSize.z;
  vec2 pos = gl_FragCoord.xy / scale;
  P = ivec2(floor(pos));
  fp = pos - vec2(P);
  aa = 0.5 / scale;
  E = at(0, 0);
  vec4 r = E;
  r = corner(r, 1, 1);
  r = corner(r, -1, 1);
  r = corner(r, 1, -1);
  r = corner(r, -1, -1);
  FragColor = r;
}`);

// ------------------------------------------------------------------ ScaleFX (Sp00kyFox), 3x
/* ScaleFX - Copyright (c) 2016 Sp00kyFox (MIT). Five passes: colour metric, corner strength, junction
   resolution, edge level, then each output pixel picks one of 9 source pixels. Palette-exact output. */
const SFX0 = frag(/* glsl */ `
uniform sampler2DArray Source;
float dist(vec3 A, vec3 B) {
  float r = 0.5 * (A.r + B.r);
  vec3 d = A - B;
  vec3 c = vec3(2.0 + r, 4.0, 3.0 - r);
  return sqrt(dot(c * d, d)) / 3.0;
}
#define T(x, y) keyc(TEXO(Source, vTexCoord, ivec2(x, y)))
void run() {
  vec3 A = T(-1,-1), B = T(0,-1), C = T(1,-1), E = T(0,0), F = T(1,0);
  FragColor = vec4(dist(E,A), dist(E,B), dist(E,C), dist(E,F));
}`);
const SFX1 = frag(/* glsl */ `
uniform sampler2DArray Source;
#define SFX_CLR 0.5
#define SFX_SAA 1.0
float str(float d, vec2 a, vec2 b) {
  float diff = a.x - a.y;
  float wght1 = max(SFX_CLR - d, 0.0) / SFX_CLR;
  float wght2 = clamp((1.0 - d) + (min(a.x, b.x) + a.x > min(a.y, b.y) + a.y ? diff : -diff), 0.0, 1.0);
  return (SFX_SAA == 1.0 || 2.0 * d < a.x + a.y) ? (wght1 * wght2) * (a.x * a.y) : 0.0;
}
#define T(x, y) TEXO(Source, vTexCoord, ivec2(x, y))
void run() {
  vec4 A = T(-1,-1), B = T(0,-1);
  vec4 D = T(-1, 0), E = T(0, 0), F = T(1, 0);
  vec4 G = T(-1, 1), H = T(0, 1), I = T(1, 1);
  vec4 res;
  res.x = str(D.z, vec2(D.w, E.y), vec2(A.w, D.y));
  res.y = str(F.x, vec2(E.w, E.y), vec2(B.w, F.y));
  res.z = str(H.z, vec2(E.w, H.y), vec2(H.w, I.y));
  res.w = str(H.x, vec2(D.w, H.y), vec2(G.w, G.y));
  FragColor = res;
}`);
const SFX2 = frag(/* glsl */ `
uniform sampler2DArray Source;
uniform sampler2DArray scalefx_pass0;
#define LE(x, y) (1.0 - step(y, x))
#define GE(x, y) (1.0 - step(x, y))
#define LEQ(x, y) step(x, y)
#define GEQ(x, y) step(y, x)
#define NOT(x) (1.0 - (x))
vec4 dom(vec3 x, vec3 y, vec3 z, vec3 w) {
  return 2.0 * vec4(x.y, y.y, z.y, w.y) - (vec4(x.x, y.x, z.x, w.x) + vec4(x.z, y.z, z.z, w.z));
}
float clear(vec2 crn, vec2 a, vec2 b) {
  return (crn.x >= max(min(a.x, a.y), min(b.x, b.y))) && (crn.y >= max(min(a.x, b.y), min(b.x, a.y))) ? 1.0 : 0.0;
}
#define TEXm(x, y) TEXO(scalefx_pass0, vTexCoord, ivec2(x, y))
#define TEXs(x, y) TEXO(Source, vTexCoord, ivec2(x, y))
void run() {
  vec4 A = TEXm(-1,-1), B = TEXm(0,-1);
  vec4 D = TEXm(-1, 0), E = TEXm(0, 0), F = TEXm(1, 0);
  vec4 G = TEXm(-1, 1), H = TEXm(0, 1), I = TEXm(1, 1);
  vec4 As = TEXs(-1,-1), Bs = TEXs(0,-1), Cs = TEXs(1,-1);
  vec4 Ds = TEXs(-1, 0), Es = TEXs(0, 0), Fs = TEXs(1, 0);
  vec4 Gs = TEXs(-1, 1), Hs = TEXs(0, 1), Is = TEXs(1, 1);
  vec4 jSx = vec4(As.z, Bs.w, Es.x, Ds.y), jDx = dom(As.yzw, Bs.zwx, Es.wxy, Ds.xyz);
  vec4 jSy = vec4(Bs.z, Cs.w, Fs.x, Es.y), jDy = dom(Bs.yzw, Cs.zwx, Fs.wxy, Es.xyz);
  vec4 jSz = vec4(Es.z, Fs.w, Is.x, Hs.y), jDz = dom(Es.yzw, Fs.zwx, Is.wxy, Hs.xyz);
  vec4 jSw = vec4(Ds.z, Es.w, Hs.x, Gs.y), jDw = dom(Ds.yzw, Es.zwx, Hs.wxy, Gs.xyz);
  vec4 zero4 = vec4(0.0);
  vec4 jx = min(GE(jDx, zero4) * (LEQ(jDx.yzwx, zero4) * LEQ(jDx.wxyz, zero4) + GE(jDx + jDx.zwxy, jDx.yzwx + jDx.wxyz)), 1.0);
  vec4 jy = min(GE(jDy, zero4) * (LEQ(jDy.yzwx, zero4) * LEQ(jDy.wxyz, zero4) + GE(jDy + jDy.zwxy, jDy.yzwx + jDy.wxyz)), 1.0);
  vec4 jz = min(GE(jDz, zero4) * (LEQ(jDz.yzwx, zero4) * LEQ(jDz.wxyz, zero4) + GE(jDz + jDz.zwxy, jDz.yzwx + jDz.wxyz)), 1.0);
  vec4 jw = min(GE(jDw, zero4) * (LEQ(jDw.yzwx, zero4) * LEQ(jDw.wxyz, zero4) + GE(jDw + jDw.zwxy, jDw.yzwx + jDw.wxyz)), 1.0);
  vec4 res;
  res.x = min(jx.z + NOT(jx.y) * NOT(jx.w) * GE(jSx.z, 0.0) * (jx.x + GE(jSx.x + jSx.z, jSx.y + jSx.w)), 1.0);
  res.y = min(jy.w + NOT(jy.z) * NOT(jy.x) * GE(jSy.w, 0.0) * (jy.y + GE(jSy.y + jSy.w, jSy.x + jSy.z)), 1.0);
  res.z = min(jz.x + NOT(jz.w) * NOT(jz.y) * GE(jSz.x, 0.0) * (jz.z + GE(jSz.x + jSz.z, jSz.y + jSz.w)), 1.0);
  res.w = min(jw.y + NOT(jw.x) * NOT(jw.z) * GE(jSw.y, 0.0) * (jw.w + GE(jSw.y + jSw.w, jSw.x + jSw.z)), 1.0);
  res = min(res * (vec4(jx.z, jy.w, jz.x, jw.y) + NOT(res.wxyz * res.yzwx)), 1.0);
  vec4 clr;
  clr.x = clear(vec2(D.z, E.x), vec2(D.w, E.y), vec2(A.w, D.y));
  clr.y = clear(vec2(F.x, E.z), vec2(E.w, E.y), vec2(B.w, F.y));
  clr.z = clear(vec2(H.z, I.x), vec2(E.w, H.y), vec2(H.w, I.y));
  clr.w = clear(vec2(H.x, G.z), vec2(D.w, H.y), vec2(G.w, G.y));
  vec4 h = vec4(min(D.w, A.w), min(E.w, B.w), min(E.w, H.w), min(D.w, G.w));
  vec4 v = vec4(min(E.y, D.y), min(E.y, F.y), min(H.y, I.y), min(H.y, G.y));
  vec4 orien = GE(h + vec4(D.w, E.w, E.w, D.w), v + vec4(E.y, E.y, H.y, H.y));
  vec4 hori = LE(h, v) * clr;
  vec4 vert = GE(h, v) * clr;
  FragColor = (res + 2.0 * hori + 4.0 * vert + 8.0 * orien) / 15.0;
}`);
const SFX3 = frag(/* glsl */ `
uniform sampler2DArray Source;
bvec4 loadCorn(vec4 x) { return bvec4(floor(mod(x * 15.0 + 0.5, 2.0))); }
bvec4 loadHori(vec4 x) { return bvec4(floor(mod(x * 7.5 + 0.25, 2.0))); }
bvec4 loadVert(vec4 x) { return bvec4(floor(mod(x * 3.75 + 0.125, 2.0))); }
bvec4 loadOr(vec4 x) { return bvec4(floor(mod(x * 1.875 + 0.0625, 2.0))); }
#define T(x, y) TEXO(Source, vTexCoord, ivec2(x, y))
void run() {
  vec4 E = T(0, 0);
  vec4 D = T(-1, 0), D0 = T(-2, 0), D1 = T(-3, 0);
  vec4 F = T(1, 0), F0 = T(2, 0), F1 = T(3, 0);
  vec4 B = T(0, -1), B0 = T(0, -2), B1 = T(0, -3);
  vec4 H = T(0, 1), H0 = T(0, 2), H1 = T(0, 3);
  bvec4 Ec = loadCorn(E), Eh = loadHori(E), Ev = loadVert(E), Eo = loadOr(E);
  bvec4 Dc = loadCorn(D), Dh = loadHori(D), Do = loadOr(D), D0c = loadCorn(D0), D0h = loadHori(D0), D1h = loadHori(D1);
  bvec4 Fc = loadCorn(F), Fh = loadHori(F), Fo = loadOr(F), F0c = loadCorn(F0), F0h = loadHori(F0), F1h = loadHori(F1);
  bvec4 Bc = loadCorn(B), Bv = loadVert(B), Bo = loadOr(B), B0c = loadCorn(B0), B0v = loadVert(B0), B1v = loadVert(B1);
  bvec4 Hc = loadCorn(H), Hv = loadVert(H), Ho = loadOr(H), H0c = loadCorn(H0), H0v = loadVert(H0), H1v = loadVert(H1);
  // SFX_SCN = 1 (filter corners)
  bool lvl1x = Ec.x;
  bool lvl1y = Ec.y;
  bool lvl1z = Ec.z;
  bool lvl1w = Ec.w;
  bvec2 lvl2x = bvec2((Ec.x && Eh.y) && Dc.z, (Ec.y && Eh.x) && Fc.w);
  bvec2 lvl2y = bvec2((Ec.y && Ev.z) && Bc.w, (Ec.z && Ev.y) && Hc.x);
  bvec2 lvl2z = bvec2((Ec.w && Eh.z) && Dc.y, (Ec.z && Eh.w) && Fc.x);
  bvec2 lvl2w = bvec2((Ec.x && Ev.w) && Bc.z, (Ec.w && Ev.x) && Hc.y);
  bvec2 lvl3x = bvec2(lvl2x.y && (Dh.y && Dh.x) && Fh.z, lvl2w.y && (Bv.w && Bv.x) && Hv.z);
  bvec2 lvl3y = bvec2(lvl2x.x && (Fh.x && Fh.y) && Dh.w, lvl2y.y && (Bv.z && Bv.y) && Hv.w);
  bvec2 lvl3z = bvec2(lvl2z.x && (Fh.w && Fh.z) && Dh.x, lvl2y.x && (Hv.y && Hv.z) && Bv.x);
  bvec2 lvl3w = bvec2(lvl2z.y && (Dh.z && Dh.w) && Fh.y, lvl2w.x && (Hv.x && Hv.w) && Bv.y);
  bvec2 lvl4x = bvec2((Dc.x && Dh.y && Eh.x && Eh.y && Fh.x && Fh.y) && (D0c.z && D0h.w), (Bc.x && Bv.w && Ev.x && Ev.w && Hv.x && Hv.w) && (B0c.z && B0v.y));
  bvec2 lvl4y = bvec2((Fc.y && Fh.x && Eh.y && Eh.x && Dh.y && Dh.x) && (F0c.w && F0h.z), (Bc.y && Bv.z && Ev.y && Ev.z && Hv.y && Hv.z) && (B0c.w && B0v.x));
  bvec2 lvl4z = bvec2((Fc.z && Fh.w && Eh.z && Eh.w && Dh.z && Dh.w) && (F0c.x && F0h.y), (Hc.z && Hv.y && Ev.z && Ev.y && Bv.z && Bv.y) && (H0c.x && H0v.w));
  bvec2 lvl4w = bvec2((Dc.w && Dh.z && Eh.w && Eh.z && Fh.w && Fh.z) && (D0c.y && D0h.x), (Hc.w && Hv.x && Ev.w && Ev.x && Bv.w && Bv.x) && (H0c.y && H0v.z));
  bvec2 lvl5x = bvec2(lvl4x.x && (F0h.x && F0h.y) && (D1h.z && D1h.w), lvl4y.x && (D0h.y && D0h.x) && (F1h.w && F1h.z));
  bvec2 lvl5y = bvec2(lvl4y.y && (H0v.y && H0v.z) && (B1v.w && B1v.x), lvl4z.y && (B0v.z && B0v.y) && (H1v.x && H1v.w));
  bvec2 lvl5z = bvec2(lvl4w.x && (F0h.w && F0h.z) && (D1h.y && D1h.x), lvl4z.x && (D0h.z && D0h.w) && (F1h.x && F1h.y));
  bvec2 lvl5w = bvec2(lvl4x.y && (H0v.x && H0v.w) && (B1v.z && B1v.y), lvl4w.y && (B0v.w && B0v.x) && (H1v.y && H1v.z));
  bvec2 lvl6x = bvec2(lvl5x.y && (D1h.y && D1h.x), lvl5w.y && (B1v.w && B1v.x));
  bvec2 lvl6y = bvec2(lvl5x.x && (F1h.x && F1h.y), lvl5y.y && (B1v.z && B1v.y));
  bvec2 lvl6z = bvec2(lvl5z.x && (F1h.w && F1h.z), lvl5y.x && (H1v.y && H1v.z));
  bvec2 lvl6w = bvec2(lvl5z.y && (D1h.z && D1h.w), lvl5w.x && (H1v.x && H1v.w));
  vec4 crn;
  crn.x = float((lvl1x && Eo.x || lvl3x.x && Eo.y || lvl4x.x && Do.x || lvl6x.x && Fo.y) ? 5 : (lvl1x || lvl3x.y && !Eo.w || lvl4x.y && !Bo.x || lvl6x.y && !Ho.w) ? 1 : lvl3x.x ? 3 : lvl3x.y ? 7 : lvl4x.x ? 2 : lvl4x.y ? 6 : lvl6x.x ? 4 : lvl6x.y ? 8 : 0);
  crn.y = float((lvl1y && Eo.y || lvl3y.x && Eo.x || lvl4y.x && Fo.y || lvl6y.x && Do.x) ? 5 : (lvl1y || lvl3y.y && !Eo.z || lvl4y.y && !Bo.y || lvl6y.y && !Ho.z) ? 3 : lvl3y.x ? 1 : lvl3y.y ? 7 : lvl4y.x ? 4 : lvl4y.y ? 6 : lvl6y.x ? 2 : lvl6y.y ? 8 : 0);
  crn.z = float((lvl1z && Eo.z || lvl3z.x && Eo.w || lvl4z.x && Fo.z || lvl6z.x && Do.w) ? 7 : (lvl1z || lvl3z.y && !Eo.y || lvl4z.y && !Ho.z || lvl6z.y && !Bo.y) ? 3 : lvl3z.x ? 1 : lvl3z.y ? 5 : lvl4z.x ? 4 : lvl4z.y ? 8 : lvl6z.x ? 2 : lvl6z.y ? 6 : 0);
  crn.w = float((lvl1w && Eo.w || lvl3w.x && Eo.z || lvl4w.x && Do.w || lvl6w.x && Fo.z) ? 7 : (lvl1w || lvl3w.y && !Eo.x || lvl4w.y && !Ho.w || lvl6w.y && !Bo.x) ? 1 : lvl3w.x ? 3 : lvl3w.y ? 5 : lvl4w.x ? 2 : lvl4w.y ? 8 : lvl6w.x ? 4 : lvl6w.y ? 6 : 0);
  vec4 mid;
  mid.x = float((lvl2x.x && Eo.x || lvl2x.y && Eo.y || lvl5x.x && Do.x || lvl5x.y && Fo.y) ? 5 : lvl2x.x ? 1 : lvl2x.y ? 3 : lvl5x.x ? 2 : lvl5x.y ? 4 : (Ec.x && Dc.z && Ec.y && Fc.w) ? (Eo.x ? Eo.y ? 5 : 3 : 1) : 0);
  mid.y = float((lvl2y.x && !Eo.y || lvl2y.y && !Eo.z || lvl5y.x && !Bo.y || lvl5y.y && !Ho.z) ? 3 : lvl2y.x ? 5 : lvl2y.y ? 7 : lvl5y.x ? 6 : lvl5y.y ? 8 : (Ec.y && Bc.w && Ec.z && Hc.x) ? (!Eo.y ? !Eo.z ? 3 : 7 : 5) : 0);
  mid.z = float((lvl2z.x && Eo.w || lvl2z.y && Eo.z || lvl5z.x && Do.w || lvl5z.y && Fo.z) ? 7 : lvl2z.x ? 1 : lvl2z.y ? 3 : lvl5z.x ? 2 : lvl5z.y ? 4 : (Ec.z && Fc.x && Ec.w && Dc.y) ? (Eo.z ? Eo.w ? 7 : 1 : 3) : 0);
  mid.w = float((lvl2w.x && !Eo.x || lvl2w.y && !Eo.w || lvl5w.x && !Bo.x || lvl5w.y && !Ho.w) ? 1 : lvl2w.x ? 5 : lvl2w.y ? 7 : lvl5w.x ? 6 : lvl5w.y ? 8 : (Ec.w && Hc.y && Ec.x && Bc.z) ? (!Eo.w ? !Eo.x ? 1 : 5 : 7) : 0);
  FragColor = (crn + 9.0 * mid) / 80.0;
}`);
const SFX4 = frag(/* glsl */ `
uniform sampler2DArray Source;
uniform sampler2DArray refpass;
vec4 loadCrn(vec4 x) { return floor(mod(x * 80.0 + 0.5, 9.0)); }
vec4 loadMid(vec4 x) { return floor(mod(x * 8.888888 + 0.055555, 9.0)); }
void run() {
  vec4 E = TEX(Source, vTexCoord);
  vec4 crn = loadCrn(E);
  vec4 mid = loadMid(E);
  vec2 fp = floor(3.0 * fract(vTexCoord * SourceSize.xy));
  float sp = fp.y == 0.0 ? (fp.x == 0.0 ? crn.x : fp.x == 1.0 ? mid.x : crn.y) : (fp.y == 1.0 ? (fp.x == 0.0 ? mid.w : fp.x == 1.0 ? 0.0 : mid.y) : (fp.x == 0.0 ? crn.w : fp.x == 1.0 ? mid.z : crn.z));
  vec2 res = sp == 0.0 ? vec2(0, 0) : sp == 1.0 ? vec2(-1, 0) : sp == 2.0 ? vec2(-2, 0) : sp == 3.0 ? vec2(1, 0) : sp == 4.0 ? vec2(2, 0) : sp == 5.0 ? vec2(0, -1) : sp == 6.0 ? vec2(0, -2) : sp == 7.0 ? vec2(0, 1) : vec2(0, 2);
  FragColor = TEX(refpass, vTexCoord + res * SourceSize.zw);
}`);

// ------------------------------------------------------------------ HQx (hq2x / hq3x / hq4x)
/* Copyright (C) 2003 Maxim Stepin, (C) 2010 Cameron Zemek, (C) 2014 Jules Blok. GNU LGPL 2.1 or later.
   Pass 1 classifies each pixel's 3x3 neighbourhood; pass 2 looks the blend weights up in a table. */
const HQX1 = frag(/* glsl */ `
uniform sampler2DArray Source;
const mat3 yuv = mat3(0.299, -0.169, 0.5, 0.587, -0.331, -0.419, 0.114, 0.5, -0.081);
const vec3 yuv_threshold = vec3(48.0 / 255.0, 7.0 / 255.0, 6.0 / 255.0);
bool diff(vec3 a, vec3 b) {
  bvec3 res = greaterThan(abs(a - b), yuv_threshold);
  return res.x || res.y || res.z;
}
#define W(x, y) (yuv * keyc(TEXO(Source, vTexCoord, ivec2(x, y))))
void run() {
  vec3 w1 = W(-1,-1), w2 = W(0,-1), w3 = W(1,-1);
  vec3 w4 = W(-1, 0), w5 = W(0, 0), w6 = W(1, 0);
  vec3 w7 = W(-1, 1), w8 = W(0, 1), w9 = W(1, 1);
  vec3 pattern_1 = vec3(diff(w5, w1), diff(w5, w2), diff(w5, w3));
  vec3 pattern_2 = vec3(diff(w5, w4), false, diff(w5, w6));
  vec3 pattern_3 = vec3(diff(w5, w7), diff(w5, w8), diff(w5, w9));
  vec4 crs = vec4(diff(w4, w2), diff(w2, w6), diff(w8, w4), diff(w6, w8));
  vec2 index;
  index.x = dot(pattern_1, vec3(1, 2, 4)) + dot(pattern_2, vec3(8, 0, 16)) + dot(pattern_3, vec3(32, 64, 128));
  index.y = dot(crs, vec4(1, 2, 4, 8));
  FragColor = vec4(index / vec2(255.0, 15.0), 0.0, 1.0);
}`);
const hqx2 = (scale) => frag(/* glsl */ `
uniform sampler2DArray Source;
uniform sampler2DArray Original;
uniform sampler2D LUT;
#define SCALE ${scale.toFixed(1)}
void run() {
  vec2 fp = fract(vTexCoord * SourceSize.xy);
  vec2 quad = sign(-0.5 + fp);
  float dx = SourceSize.z, dy = SourceSize.w;
  vec4 p1 = TEX(Original, vTexCoord);
  vec4 p2 = TEX(Original, vTexCoord + vec2(dx, dy) * quad);
  vec4 p3 = TEX(Original, vTexCoord + vec2(dx, 0.0) * quad);
  vec4 p4 = TEX(Original, vTexCoord + vec2(0.0, dy) * quad);
  vec2 index = TEX(Source, vTexCoord).xy * vec2(255.0, 15.0 * (SCALE * SCALE));
  index.y += dot(floor(fp * SCALE), vec2(1.0, SCALE));
  vec2 stp = 1.0 / vec2(256.0, 16.0 * (SCALE * SCALE));
  vec4 weights = texture(LUT, index * stp + stp / 2.0);
  vec4 w = weights / dot(weights, vec4(1.0));
  FragColor = w.x * p1 + w.y * p2 + w.z * p3 + w.w * p4;
}`);

// ------------------------------------------------------------------ MMPX (Morgan McGuire & Mara Gagiu), 2x
/* MMPX - MIT License. Copyright 2021 Morgan McGuire & Mara Gagiu. Rule-based 2x that keeps the palette,
   preserves corners and fills 1:1 and 2:1 slopes. Transparent counts as brightest, like the original. */
const MMPX = frag(/* glsl */ `
uniform sampler2DArray Source;
float luma(vec4 c) { return dot(c.rgb, vec3(0.2126, 0.7152, 0.0722)) + (1.0 - c.a) * 4.0; }
bool same(vec4 B, vec4 A0) { return all(equal(B, A0)); }
bool notsame(vec4 B, vec4 A0) { return any(notEqual(B, A0)); }
bool all_eq2(vec4 B, vec4 A0, vec4 A1) { return same(B,A0) && same(B,A1); }
bool all_eq3(vec4 B, vec4 A0, vec4 A1, vec4 A2) { return same(B,A0) && same(B,A1) && same(B,A2); }
bool all_eq4(vec4 B, vec4 A0, vec4 A1, vec4 A2, vec4 A3) { return same(B,A0) && same(B,A1) && same(B,A2) && same(B,A3); }
bool any_eq3(vec4 B, vec4 A0, vec4 A1, vec4 A2) { return same(B,A0) || same(B,A1) || same(B,A2); }
bool none_eq2(vec4 B, vec4 A0, vec4 A1) { return notsame(B,A0) && notsame(B,A1); }
bool none_eq4(vec4 B, vec4 A0, vec4 A1, vec4 A2, vec4 A3) { return notsame(B,A0) && notsame(B,A1) && notsame(B,A2) && notsame(B,A3); }
#define src(c,d) TEX(Source, vTexCoord + vec2(c,d) * SourceSize.zw)
void run() {
  vec4 E = src(0.,0.);
  vec4 A = src(-1.,-1.), B = src(0.,-1.), C = src(1.,-1.);
  vec4 D = src(-1.,0.), F = src(1.,0.);
  vec4 G = src(-1.,1.), H = src(0.,1.), I = src(1.,1.);
  vec4 J = E, K = E, L = E, M = E;
  FragColor = E;
  if(same(E,A) && same(E,B) && same(E,C) && same(E,D) && same(E,F) && same(E,G) && same(E,H) && same(E,I)) return;
  vec4 P = src(0.,-2.), Q = src(-2.,0.), R = src(2.,0.), S = src(0.,2.);
  float Bl = luma(B), Dl = luma(D), El = luma(E), Fl = luma(F), Hl = luma(H);
  if (((same(D,B) && notsame(D,H) && notsame(D,F))) && ((El>=Dl) || same(E,A)) && any_eq3(E,A,C,G) && ((El<Dl) || notsame(A,D) || notsame(E,P) || notsame(E,Q))) J=D;
  if (((same(B,F) && notsame(B,D) && notsame(B,H))) && ((El>=Bl) || same(E,C)) && any_eq3(E,A,C,I) && ((El<Bl) || notsame(C,B) || notsame(E,P) || notsame(E,R))) K=B;
  if (((same(H,D) && notsame(H,F) && notsame(H,B))) && ((El>=Hl) || same(E,G)) && any_eq3(E,A,G,I) && ((El<Hl) || notsame(G,H) || notsame(E,S) || notsame(E,Q))) L=H;
  if (((same(F,H) && notsame(F,B) && notsame(F,D))) && ((El>=Fl) || same(E,I)) && any_eq3(E,C,G,I) && ((El<Fl) || notsame(I,H) || notsame(E,R) || notsame(E,S))) M=F;
  if ((notsame(E,F) && all_eq4(E,C,I,D,Q) && all_eq2(F,B,H)) && notsame(F,src(3.,0.))) K=M=F;
  if ((notsame(E,D) && all_eq4(E,A,G,F,R) && all_eq2(D,B,H)) && notsame(D,src(-3.,0.))) J=L=D;
  if ((notsame(E,H) && all_eq4(E,G,I,B,P) && all_eq2(H,D,F)) && notsame(H,src(0.,3.))) L=M=H;
  if ((notsame(E,B) && all_eq4(E,A,C,H,S) && all_eq2(B,D,F)) && notsame(B,src(0.,-3.))) J=K=B;
  if ((Bl<El) && all_eq4(E,G,H,I,S) && none_eq4(E,A,D,C,F)) J=K=B;
  if ((Hl<El) && all_eq4(E,A,B,C,P) && none_eq4(E,D,G,I,F)) L=M=H;
  if ((Fl<El) && all_eq4(E,A,D,G,Q) && none_eq4(E,B,C,I,H)) K=M=F;
  if ((Dl<El) && all_eq4(E,C,F,I,R) && none_eq4(E,B,A,G,H)) J=L=D;
  if (notsame(H,B)) {
    if (notsame(H,A) && notsame(H,E) && notsame(H,C)) {
      if (all_eq3(H,G,F,R) && none_eq2(H,D,src(2.,-1.))) L=M;
      if (all_eq3(H,I,D,Q) && none_eq2(H,F,src(-2.,-1.))) M=L;
    }
    if (notsame(B,I) && notsame(B,G) && notsame(B,E)) {
      if (all_eq3(B,A,F,R) && none_eq2(B,D,src(2.,1.))) J=K;
      if (all_eq3(B,C,D,Q) && none_eq2(B,F,src(-2.,1.))) K=J;
    }
  }
  if (notsame(F,D)) {
    if (notsame(D,I) && notsame(D,E) && notsame(D,C)) {
      if (all_eq3(D,A,H,S) && none_eq2(D,B,src(1.,2.))) J=L;
      if (all_eq3(D,G,B,P) && none_eq2(D,H,src(1.,-2.))) L=J;
    }
    if (notsame(F,E) && notsame(F,A) && notsame(F,G)) {
      if (all_eq3(F,C,H,S) && none_eq2(F,B,src(-1.,2.))) K=M;
      if (all_eq3(F,I,B,P) && none_eq2(F,H,src(-1.,-2.))) M=K;
    }
  }
  vec2 a = fract(vTexCoord * SourceSize.xy);
  FragColor = (a.x < 0.5) ? (a.y < 0.5 ? J : L) : (a.y < 0.5 ? K : M);
}`);

// ------------------------------------------------------------------ Super xBR (Hyllian), 2x
/* Super-xBR - Copyright (c) 2015-2016 Hyllian (MIT). Three passes: diagonal interpolation at 1x, the
   other grid at 2x, then a refinement; smooth, rounded edges with antiringing. */
const SXBR_COMMON = /* glsl */ `
const vec3 Y = vec3(.2126, .7152, .0722);
float lum(vec4 c) { return dot(keyc(c), Y); }
float df(float A, float B) { return abs(A - B); }
float d_wd(float wp1, float wp2, float wp3, float wp4, float wp5, float wp6, float b0, float b1, float c0, float c1, float c2, float d0, float d1, float d2, float d3, float e1, float e2, float e3, float f2, float f3) {
  return (wp1*(df(c1,c2) + df(c1,c0) + df(e2,e1) + df(e2,e3)) + wp2*(df(d2,d3) + df(d0,d1)) + wp3*(df(d1,d3) + df(d0,d2)) + wp4*df(d1,d2) + wp5*(df(c0,c2) + df(e1,e3)) + wp6*(df(b0,b1) + df(f2,f3)));
}
float hv_wd(float wp1, float wp2, float wp3, float wp4, float wp5, float wp6, float i1, float i2, float i3, float i4, float e1, float e2, float e3, float e4) {
  return (wp4*(df(i1,i2)+df(i3,i4)) + wp1*(df(i1,e1)+df(i2,e2)+df(i3,e3)+df(i4,e4)) + wp3*(df(i1,e2)+df(i3,e4)+df(e1,i2)+df(e3,i4)));
}
vec4 min4(vec4 a, vec4 b, vec4 c, vec4 d) { return min(a, min(b, min(c, d))); }
vec4 max4(vec4 a, vec4 b, vec4 c, vec4 d) { return max(a, max(b, max(c, d))); }
// shared core: 16 taps in, filtered colour out
vec4 sxbr(float wp1, float wp2, float wp3, float wp4, float wp5, float wp6, float weight1, float weight2, float strength,
          vec4 P0, vec4 P1, vec4 P2, vec4 P3, vec4 B, vec4 C, vec4 H5, vec4 I5, vec4 D, vec4 F4, vec4 G, vec4 I4, vec4 E, vec4 F, vec4 H, vec4 I) {
  float p0 = lum(P0), p1 = lum(P1), p2 = lum(P2), p3 = lum(P3), b = lum(B), c = lum(C), h5 = lum(H5), i5 = lum(I5);
  float d = lum(D), f4 = lum(F4), g = lum(G), i4 = lum(I4), e = lum(E), f = lum(F), h = lum(H), i = lum(I);
  float d_edge = (d_wd(wp1, wp2, wp3, wp4, wp5, wp6, d, b, g, e, c, p2, h, f, p1, h5, i, f4, i5, i4) - d_wd(wp1, wp2, wp3, wp4, wp5, wp6, c, f4, b, f, i4, p0, e, i, p3, d, h, i5, g, h5));
  float hv_edge = (hv_wd(wp1, wp2, wp3, wp4, wp5, wp6, f, i, e, h, c, i5, b, h5) - hv_wd(wp1, wp2, wp3, wp4, wp5, wp6, e, f, h, i, d, f4, g, i4));
  float edge_strength = smoothstep(0.0, strength + 0.000001, abs(d_edge));
  vec4 w1 = vec4(-weight1, weight1 + 0.5, weight1 + 0.5, -weight1);
  vec4 w2 = vec4(-weight2, weight2 + 0.25, weight2 + 0.25, -weight2);
  vec4 c3 = mat4(D + G, E + H, F + I, F4 + I4) * w2;
  vec4 c4 = mat4(C + B, F + E, I + H, I5 + H5) * w2;
  vec4 c1 = mat4(P2, H, F, P1) * w1;
  vec4 c2 = mat4(P0, E, I, P3) * w1;
  vec4 color = mix(mix(c1, c2, step(0.0, d_edge)), mix(c3, c4, step(0.0, hv_edge)), 1.0 - edge_strength);
  return clamp(color, min4(E, F, H, I), max4(E, F, H, I));
}
`;
const SXBR0 = frag(/* glsl */ `
uniform sampler2DArray Source;
${SXBR_COMMON}
#define S(x, y) TEX(Source, vTexCoord + SourceSize.zw * vec2(x, y))
void run() {
  FragColor = sxbr(2.0, 1.0, -1.0, 4.0, -1.0, 1.0, 0.0, 0.0, 3.0,
    S(-1,-1), S(2,-1), S(-1,2), S(2,2), S(0,-1), S(1,-1), S(0,2), S(1,2),
    S(-1,0), S(2,0), S(-1,1), S(2,1), S(0,0), S(1,0), S(0,1), S(1,1));
}`);
const SXBR1 = frag(/* glsl */ `
uniform sampler2DArray Source;
uniform sampler2DArray XbrSource;
${SXBR_COMMON}
void run() {
  vec2 fp = fract(vTexCoord * SourceSize.xy);
  vec2 dir = fp - vec2(0.5);
  if((dir.x * dir.y) > 0.0) {
    FragColor = mix(TEX(XbrSource, vTexCoord), TEX(Source, vTexCoord), step(0.0, dir.x));
    return;
  }
  vec2 g1 = (fp.x > 0.5) ? vec2(0.5 * SourceSize.z, 0.0) : vec2(0.0, 0.5 * SourceSize.w);
  vec2 g2 = (fp.x > 0.5) ? vec2(0.0, 0.5 * SourceSize.w) : vec2(0.5 * SourceSize.z, 0.0);
  vec2 t = vTexCoord;
  float w = 1.29633 / 10.0, w2 = 1.75068 / 10.0 / 2.0;
  FragColor = sxbr(1.0, 0.0, 0.0, 0.0, 0.0, 0.0, w, w2, 3.0,
    TEX(XbrSource, t - 3.0 * g1), TEX(Source, t - 3.0 * g2), TEX(Source, t + 3.0 * g2), TEX(XbrSource, t + 3.0 * g1),
    TEX(Source, t - 2.0 * g1 - g2), TEX(XbrSource, t - g1 - 2.0 * g2), TEX(XbrSource, t + g1 + 2.0 * g2), TEX(Source, t + 2.0 * g1 + g2),
    TEX(Source, t - 2.0 * g1 + g2), TEX(XbrSource, t + g1 - 2.0 * g2), TEX(XbrSource, t - g1 + 2.0 * g2), TEX(Source, t + 2.0 * g1 - g2),
    TEX(XbrSource, t - g1), TEX(Source, t - g2), TEX(Source, t + g2), TEX(XbrSource, t + g1));
}`);
const SXBR2 = frag(/* glsl */ `
uniform sampler2DArray Source;
${SXBR_COMMON}
#define S(x, y) TEX(Source, vTexCoord + SourceSize.zw * vec2(x, y))
void run() {
  float w = 1.29633 / 10.0, w2 = 1.75068 / 10.0 / 2.0;
  FragColor = sxbr(0.0, 0.0, 0.0, 1.0, 0.0, 0.0, w, w2, 3.0,
    S(-2,-2), S(1,-2), S(-2,1), S(1,1), S(-1,-2), S(0,-2), S(-1,1), S(0,1),
    S(-2,-1), S(1,-1), S(-2,0), S(1,0), S(-1,-1), S(0,-1), S(-1,0), S(0,0));
}`);

// ------------------------------------------------------------------ xBR level 3 (Hyllian), freescale
/* Hyllian's xBR-lv3 Shader - Copyright (C) 2011-2015 Hyllian (MIT). Detects 15/30/45/60/75 degree edges
   and antialiases them at any scale. */
const XBR3 = frag(/* glsl */ `
uniform sampler2DArray Source;
#define XBR_EQ_THRESHOLD 0.32
#define XBR_EQ_THRESHOLD2 0.02
#define lv2_cf (0.30 + 2.0)
#define saturate(c) clamp(c, 0.0, 1.0)
const vec4 Ao = vec4( 1.0, -1.0, -1.0, 1.0 );
const vec4 Bo = vec4( 1.0,  1.0, -1.0,-1.0 );
const vec4 Co = vec4( 1.5,  0.5, -0.5, 0.5 );
const vec4 Ax = vec4( 1.0, -1.0, -1.0, 1.0 );
const vec4 Bx = vec4( 0.5,  2.0, -0.5,-2.0 );
const vec4 Cx = vec4( 1.0,  1.0, -0.5, 0.0 );
const vec4 Ay = vec4( 1.0, -1.0, -1.0, 1.0 );
const vec4 By = vec4( 2.0,  0.5, -2.0,-0.5 );
const vec4 Cy = vec4( 2.0,  0.0, -1.0, 0.5 );
const vec4 Ci = vec4(0.25, 0.25, 0.25, 0.25);
const vec4 Az = vec4( 6.0, -2.0, -6.0, 2.0 );
const vec4 Bz = vec4( 2.0, 6.0, -2.0, -6.0 );
const vec4 Cz = vec4( 5.0, 3.0, -3.0, -1.0 );
const vec4 Aw = vec4( 2.0, -6.0, -2.0, 6.0 );
const vec4 Bw = vec4( 6.0, 2.0, -6.0,-2.0 );
const vec4 Cw = vec4( 5.0, -1.0, -3.0, 3.0 );
const vec3 v2f = vec3(65536.0, 256.0, 1.0);
const vec3 Y = vec3(0.2627, 0.6780, 0.0593);
vec4 LTE(vec4 A, vec4 B) { return step(A, B); }
vec4 LT(vec4 A, vec4 B) { return vec4(lessThan(A, B)); }
vec4 NOT(vec4 A) { return vec4(1.0) - A; }
vec4 diff(vec4 A, vec4 B) { return vec4(notEqual(A, B)); }
float dist(vec3 A, vec3 B) { return dot(abs(A - B), Y); }
vec4 dist4(mat4x3 A, mat4x3 B) { return vec4(dist(A[0],B[0]), dist(A[1],B[1]), dist(A[2],B[2]), dist(A[3],B[3])); }
vec4 eq(mat4x3 A, mat4x3 B) { return step(dist4(A, B), vec4(XBR_EQ_THRESHOLD)); }
vec4 eq2(mat4x3 A, mat4x3 B) { return step(dist4(A, B), vec4(XBR_EQ_THRESHOLD2)); }
vec4 neq(mat4x3 A, mat4x3 B) { return vec4(1.0) - eq(A, B); }
vec4 weighted_distance(mat4x3 a, mat4x3 b, mat4x3 c, mat4x3 d, mat4x3 e, mat4x3 f, mat4x3 g, mat4x3 h) {
  return dist4(a,b) + dist4(a,c) + dist4(d,e) + dist4(d,f) + 4.0 * dist4(g,h);
}
#define R(x, y) TEX(Source, vTexCoord + SourceSize.zw * vec2(x, y))
void run() {
  float aa_factor = 2.0 * OutputSize.z * SourceSize.x;
  vec2 fp = fract(vTexCoord * SourceSize.xy);
  vec4 Bq = R(0,-1), Dq = R(-1,0), Eq = R(0,0), Fq = R(1,0), Hq = R(0,1);
  vec3 A1 = keyc(R(-1,-2)), B1 = keyc(R(0,-2)), C1 = keyc(R(1,-2));
  vec3 A = keyc(R(-1,-1)), B = keyc(Bq), C = keyc(R(1,-1));
  vec3 D = keyc(Dq), E = keyc(Eq), F = keyc(Fq);
  vec3 G = keyc(R(-1,1)), H = keyc(Hq), I = keyc(R(1,1));
  vec3 G5 = keyc(R(-1,2)), H5 = keyc(R(0,2)), I5 = keyc(R(1,2));
  vec3 A0 = keyc(R(-2,-1)), D0 = keyc(R(-2,0)), G0 = keyc(R(-2,1));
  vec3 C4 = keyc(R(2,-1)), F4 = keyc(R(2,0)), I4 = keyc(R(2,1));
  mat4x3 b = mat4x3(B, D, H, F);
  mat4x3 c = mat4x3(C, A, G, I);
  mat4x3 d = mat4x3(D, H, F, B);
  mat4x3 e = mat4x3(E, E, E, E);
  mat4x3 f = mat4x3(F, B, D, H);
  mat4x3 g = mat4x3(G, I, C, A);
  mat4x3 h = mat4x3(H, F, B, D);
  mat4x3 i = mat4x3(I, C, A, G);
  mat4x3 i4 = mat4x3(I4, C1, A0, G5);
  mat4x3 i5 = mat4x3(I5, C4, A1, G0);
  mat4x3 h5 = mat4x3(H5, F4, B1, D0);
  mat4x3 f4 = mat4x3(F4, B1, D0, H5);
  mat4x3 c4 = mat4x3(C4, A1, G0, I5);
  mat4x3 g5 = mat4x3(G5, I4, C1, A0);
  mat4x3 c1 = mat4x3(C1, A0, G5, I4);
  mat4x3 g0 = mat4x3(G0, I5, C4, A1);
  mat4x3 b1 = mat4x3(B1, D0, H5, F4);
  mat4x3 d0 = mat4x3(D0, H5, F4, B1);
  vec4 b_ = v2f * b;
  vec4 c_ = v2f * c;
  vec4 d_ = b_.yzwx;
  vec4 e_ = v2f * e;
  vec4 f_ = b_.wxyz;
  vec4 g_ = c_.zwxy;
  vec4 h_ = b_.zwxy;
  vec4 i_ = c_.wxyz;
  vec4 i4_ = v2f * i4;
  vec4 i5_ = v2f * i5;
  vec4 h5_ = v2f * h5;
  vec4 f4_ = h5_.yzwx;
  vec4 c4_ = i5_.yzwx;
  vec4 g5_ = i4_.wxyz;
  vec4 c1_ = i4_.yzwx;
  vec4 g0_ = i5_.wxyz;
  vec4 b1_ = h5_.zwxy;
  vec4 d0_ = h5_.wxyz;
  vec4 fx = Ao * fp.y + Bo * fp.x;
  vec4 fx_l = Ax * fp.y + Bx * fp.x;
  vec4 fx_u = Ay * fp.y + By * fp.x;
  vec4 fx3_l = Az * fp.y + Bz * fp.x;
  vec4 fx3_u = Aw * fp.y + Bw * fp.x;
  vec4 irlv0 = diff(e_, f_) * diff(e_, h_);
  // CORNER_C
  vec4 irlv1 = saturate(irlv0 * (neq(f,b) * neq(f,c) + neq(h,d) * neq(h,g) + eq(e,i) * (neq(f,f4) * neq(f,i4) + neq(h,h5) * neq(h,i5)) + eq(e,g) + eq(e,c)));
  vec4 irlv2l = diff(e_, g_) * diff(d_, g_);
  vec4 irlv2u = diff(e_, c_) * diff(b_, c_);
  vec4 irlv3l = eq2(g, g0) * diff(d0_, g0_);
  vec4 irlv3u = eq2(c, c1) * diff(b1_, c1_);
  vec4 delta = vec4(aa_factor);
  vec4 deltaL = vec4(0.5, 1.0, 0.5, 1.0) * aa_factor;
  vec4 deltaU = deltaL.yxwz;
  vec4 fx45i = saturate(0.5 + (fx - Co - Ci) / delta);
  vec4 fx45 = saturate(0.5 + (fx - Co) / delta);
  vec4 fx30 = saturate(0.5 + (fx_l - Cx) / deltaL);
  vec4 fx60 = saturate(0.5 + (fx_u - Cy) / deltaU);
  vec4 fx15 = LT(Cz, fx3_l);
  vec4 fx75 = LT(Cw, fx3_u);
  vec4 wd1 = weighted_distance(e, c, g, i, h5, f4, h, f);
  vec4 wd2 = weighted_distance(h, d, i5, f, i4, b, e, i);
  vec4 d_fg = dist4(f, g);
  vec4 d_hc = dist4(h, c);
  vec4 edri = LTE(wd1, wd2) * irlv0;
  vec4 edr = LT(wd1, wd2) * irlv1 * NOT(edri.yzwx * edri.wxyz);
  vec4 edr_l = LTE(lv2_cf * d_fg, d_hc) * irlv2l * edr * (NOT(edri.yzwx) * eq(e, c));
  vec4 edr_u = LTE(lv2_cf * d_hc, d_fg) * irlv2u * edr * (NOT(edri.wxyz) * eq(e, g));
  vec4 edr3_l = irlv3l * edr_l;
  vec4 edr3_u = irlv3u * edr_u;
  fx45i = edri * fx45i;
  fx45 = edr * fx45;
  fx30 = edr_l * fx30;
  fx60 = edr_u * fx60;
  fx15 = edr3_l * fx15 * eq(e, c4);
  fx75 = edr3_u * fx75 * eq(e, g5);
  vec4 px = LTE(dist4(e, f), dist4(e, h));
  vec4 maximos = max(max(max(fx15, fx30), max(fx60, fx75)), max(fx45, fx45i));
  vec4 res1 = mix(Eq, mix(Hq, Fq, px.x), maximos.x);
  vec4 res2 = mix(Eq, mix(Bq, Dq, px.z), maximos.z);
  vec4 res1a = mix(res1, res2, step(dist(E, keyc(res1)), dist(E, keyc(res2))));
  res1 = mix(Eq, mix(Fq, Bq, px.y), maximos.y);
  res2 = mix(Eq, mix(Dq, Hq, px.w), maximos.w);
  vec4 res1b = mix(res1, res2, step(dist(E, keyc(res1)), dist(E, keyc(res2))));
  FragColor = mix(res1a, res1b, step(dist(E, keyc(res1a)), dist(E, keyc(res1b))));
}`);

// ------------------------------------------------------------------ OmniScale (Lior Halphon), freescale
/* OmniScale - MIT License, Copyright (c) 2015-2016 Lior Halphon. HQx-like pattern rules evaluated as
   shapes, so it works at any scale. */
const OMNI = frag(/* glsl */ `
uniform sampler2DArray Source;
vec3 rgb_to_hq_colospace(vec4 c) {
  vec3 rgb = keyc(c);
  return vec3(0.250 * rgb.r + 0.250 * rgb.g + 0.250 * rgb.b,
              0.250 * rgb.r - 0.000 * rgb.g - 0.250 * rgb.b,
             -0.125 * rgb.r + 0.250 * rgb.g - 0.125 * rgb.b);
}
bool is_different(vec4 a, vec4 b) {
  vec3 diff = abs(rgb_to_hq_colospace(a) - rgb_to_hq_colospace(b));
  return diff.x > 0.125 || diff.y > 0.027 || diff.z > 0.031;
}
#define P(m, r) ((pattern & (m)) == (r))
#define S(uv) TEX(Source, uv)
vec4 omni(vec2 coord) {
  vec2 textureDimensions = SourceSize.xy;
  vec2 uResolution = OutputSize.xy;
  vec2 o = 1.0 / textureDimensions;
  vec2 texCoord = coord;
  vec2 p = fract(texCoord * textureDimensions);
  if (p.x > 0.5) { o.x = -o.x; p.x = 1.0 - p.x; }
  if (p.y > 0.5) { o.y = -o.y; p.y = 1.0 - p.y; }
  vec4 w0 = S(texCoord + vec2(-o.x, -o.y));
  vec4 w1 = S(texCoord + vec2( 0.0, -o.y));
  vec4 w2 = S(texCoord + vec2( o.x, -o.y));
  vec4 w3 = S(texCoord + vec2(-o.x,  0.0));
  vec4 w4 = S(texCoord);
  vec4 w5 = S(texCoord + vec2( o.x,  0.0));
  vec4 w6 = S(texCoord + vec2(-o.x,  o.y));
  vec4 w7 = S(texCoord + vec2( 0.0,  o.y));
  vec4 w8 = S(texCoord + vec2( o.x,  o.y));
  int pattern = 0;
  if (is_different(w0, w4)) pattern |= 1 << 0;
  if (is_different(w1, w4)) pattern |= 1 << 1;
  if (is_different(w2, w4)) pattern |= 1 << 2;
  if (is_different(w3, w4)) pattern |= 1 << 3;
  if (is_different(w5, w4)) pattern |= 1 << 4;
  if (is_different(w6, w4)) pattern |= 1 << 5;
  if (is_different(w7, w4)) pattern |= 1 << 6;
  if (is_different(w8, w4)) pattern |= 1 << 7;
  if ((P(0xbf,0x37) || P(0xdb,0x13)) && is_different(w1, w5)) return mix(w4, w3, 0.5 - p.x);
  if ((P(0xdb,0x49) || P(0xef,0x6d)) && is_different(w7, w3)) return mix(w4, w1, 0.5 - p.y);
  if ((P(0x0b,0x0b) || P(0xfe,0x4a) || P(0xfe,0x1a)) && is_different(w3, w1)) return w4;
  if ((P(0x6f,0x2a) || P(0x5b,0x0a) || P(0xbf,0x3a) || P(0xdf,0x5a) ||
       P(0x9f,0x8a) || P(0xcf,0x8a) || P(0xef,0x4e) || P(0x3f,0x0e) ||
       P(0xfb,0x5a) || P(0xbb,0x8a) || P(0x7f,0x5a) || P(0xaf,0x8a) ||
       P(0xeb,0x8a)) && is_different(w3, w1))
    return mix(w4, mix(w4, w0, 0.5 - p.x), 0.5 - p.y);
  if (P(0x0b,0x08)) return mix(mix(w0 * 0.375 + w1 * 0.25 + w4 * 0.375, w4 * 0.5 + w1 * 0.5, p.x * 2.0), w4, p.y * 2.0);
  if (P(0x0b,0x02)) return mix(mix(w0 * 0.375 + w3 * 0.25 + w4 * 0.375, w4 * 0.5 + w3 * 0.5, p.y * 2.0), w4, p.x * 2.0);
  if (P(0x2f,0x2f)) {
    float dist = length(p - vec2(0.5));
    float pixel_size = length(1.0 / (uResolution / textureDimensions));
    if (dist < 0.5 - pixel_size / 2.0) return w4;
    vec4 r;
    if (is_different(w0, w1) || is_different(w0, w3)) r = mix(w1, w3, p.y - p.x + 0.5);
    else r = mix(mix(w1 * 0.375 + w0 * 0.25 + w3 * 0.375, w3, p.y * 2.0), w1, p.x * 2.0);
    if (dist > 0.5 + pixel_size / 2.0) return r;
    return mix(w4, r, (dist - 0.5 + pixel_size / 2.0) / pixel_size);
  }
  if (P(0xbf,0x37) || P(0xdb,0x13)) {
    float dist = p.x - 2.0 * p.y;
    float pixel_size = length(1.0 / (uResolution / textureDimensions)) * sqrt(5.0);
    if (dist > pixel_size / 2.0) return w1;
    vec4 r = mix(w3, w4, p.x + 0.5);
    if (dist < -pixel_size / 2.0) return r;
    return mix(r, w1, (dist + pixel_size / 2.0) / pixel_size);
  }
  if (P(0xdb,0x49) || P(0xef,0x6d)) {
    float dist = p.y - 2.0 * p.x;
    float pixel_size = length(1.0 / (uResolution / textureDimensions)) * sqrt(5.0);
    if (p.y - 2.0 * p.x > pixel_size / 2.0) return w3;
    vec4 r = mix(w1, w4, p.x + 0.5);
    if (dist < -pixel_size / 2.0) return r;
    return mix(r, w3, (dist + pixel_size / 2.0) / pixel_size);
  }
  if (P(0xbf,0x8f) || P(0x7e,0x0e)) {
    float dist = p.x + 2.0 * p.y;
    float pixel_size = length(1.0 / (uResolution / textureDimensions)) * sqrt(5.0);
    if (dist > 1.0 + pixel_size / 2.0) return w4;
    vec4 r;
    if (is_different(w0, w1) || is_different(w0, w3)) r = mix(w1, w3, p.y - p.x + 0.5);
    else r = mix(mix(w1 * 0.375 + w0 * 0.25 + w3 * 0.375, w3, p.y * 2.0), w1, p.x * 2.0);
    if (dist < 1.0 - pixel_size / 2.0) return r;
    return mix(r, w4, (dist + pixel_size / 2.0 - 1.0) / pixel_size);
  }
  if (P(0x7e,0x2a) || P(0xef,0xab)) {
    float dist = p.y + 2.0 * p.x;
    float pixel_size = length(1.0 / (uResolution / textureDimensions)) * sqrt(5.0);
    if (p.y + 2.0 * p.x > 1.0 + pixel_size / 2.0) return w4;
    vec4 r;
    if (is_different(w0, w1) || is_different(w0, w3)) r = mix(w1, w3, p.y - p.x + 0.5);
    else r = mix(mix(w1 * 0.375 + w0 * 0.25 + w3 * 0.375, w3, p.y * 2.0), w1, p.x * 2.0);
    if (dist < 1.0 - pixel_size / 2.0) return r;
    return mix(r, w4, (dist + pixel_size / 2.0 - 1.0) / pixel_size);
  }
  if (P(0x1b,0x03) || P(0x4f,0x43) || P(0x8b,0x83) || P(0x6b,0x43)) return mix(w4, w3, 0.5 - p.x);
  if (P(0x4b,0x09) || P(0x8b,0x89) || P(0x1f,0x19) || P(0x3b,0x19)) return mix(w4, w1, 0.5 - p.y);
  if (P(0xfb,0x6a) || P(0x6f,0x6e) || P(0x3f,0x3e) || P(0xfb,0xfa) || P(0xdf,0xde) || P(0xdf,0x1e))
    return mix(w4, w0, (1.0 - p.x - p.y) / 2.0);
  if (P(0x4f,0x4b) || P(0x9f,0x1b) || P(0x2f,0x0b) || P(0xbe,0x0a) || P(0xee,0x0a) || P(0x7e,0x0a) || P(0xeb,0x4b) || P(0x3b,0x1b)) {
    float dist = p.x + p.y;
    float pixel_size = length(1.0 / (uResolution / textureDimensions));
    if (dist > 0.5 + pixel_size / 2.0) return w4;
    vec4 r;
    if (is_different(w0, w1) || is_different(w0, w3)) r = mix(w1, w3, p.y - p.x + 0.5);
    else r = mix(mix(w1 * 0.375 + w0 * 0.25 + w3 * 0.375, w3, p.y * 2.0), w1, p.x * 2.0);
    if (dist < 0.5 - pixel_size / 2.0) return r;
    return mix(r, w4, (dist + pixel_size / 2.0 - 0.5) / pixel_size);
  }
  if (P(0x0b,0x01)) return mix(mix(w4, w3, 0.5 - p.x), mix(w1, (w1 + w3) / 2.0, 0.5 - p.x), 0.5 - p.y);
  if (P(0x0b,0x00)) return mix(mix(w4, w3, 0.5 - p.x), mix(w1, w0, 0.5 - p.x), 0.5 - p.y);
  float dist = p.x + p.y;
  float pixel_size = length(1.0 / (uResolution / textureDimensions));
  if (dist > 0.5 + pixel_size / 2.0) return w4;
  vec4 x0 = S(texCoord + vec2(-o.x * 2.0, -o.y * 2.0));
  vec4 x1 = S(texCoord + vec2(-o.x, -o.y * 2.0));
  vec4 x2 = S(texCoord + vec2(0.0, -o.y * 2.0));
  vec4 x3 = S(texCoord + vec2(o.x, -o.y * 2.0));
  vec4 x4 = S(texCoord + vec2(-o.x * 2.0, -o.y));
  vec4 x5 = S(texCoord + vec2(-o.x * 2.0, 0.0));
  vec4 x6 = S(texCoord + vec2(-o.x * 2.0, o.y));
  if (is_different(x0, w4)) pattern |= 1 << 8;
  if (is_different(x1, w4)) pattern |= 1 << 9;
  if (is_different(x2, w4)) pattern |= 1 << 10;
  if (is_different(x3, w4)) pattern |= 1 << 11;
  if (is_different(x4, w4)) pattern |= 1 << 12;
  if (is_different(x5, w4)) pattern |= 1 << 13;
  if (is_different(x6, w4)) pattern |= 1 << 14;
  int diagonal_bias = -7;
  for (int k = 0; k < 15; k++) diagonal_bias += (pattern >> k) & 1;
  if (diagonal_bias <= 0) {
    vec4 r = mix(w1, w3, p.y - p.x + 0.5);
    if (dist < 0.5 - pixel_size / 2.0) return r;
    return mix(r, w4, (dist + pixel_size / 2.0 - 0.5) / pixel_size);
  }
  return w4;
}
void run() { FragColor = omni(vTexCoord); }`);

// ------------------------------------------------------------------ cleanEdge (torcado), freescale
/* cleanEdge - MIT License, Copyright (c) 2022 torcado. Cuts pixels along 45 degree and 2:1 slopes with
   crisp edges (no blending), choosing which colour is "on top" so outlines stay connected. */
const CLEANEDGE = frag(/* glsl */ `
uniform sampler2DArray Source;
#define SLOPE
#define CLEANUP
const float lineWidth = 1.0;
const float similarThreshold = 0.0;
vec3 highestColor = vec3(1.0, 1.0, 1.0);
bool similar(vec4 col1, vec4 col2) { return (col1.a == 0. && col2.a == 0.) || distance(col1, col2) <= similarThreshold; }
bool similar3(vec4 col1, vec4 col2, vec4 col3) { return similar(col1, col2) && similar(col2, col3); }
bool similar4(vec4 col1, vec4 col2, vec4 col3, vec4 col4) { return similar(col1, col2) && similar(col2, col3) && similar(col3, col4); }
bool higher(vec4 thisCol, vec4 otherCol) {
  if(similar(thisCol, otherCol)) return false;
  if(thisCol.a == otherCol.a) return distance(thisCol.rgb, highestColor) < distance(otherCol.rgb, highestColor);
  return thisCol.a > otherCol.a;
}
float cd(vec4 col1, vec4 col2) { return distance(col1.rgba, col2.rgba); }
float distToLine(vec2 testPt, vec2 pt1, vec2 pt2, vec2 dir) {
  vec2 lineDir = pt2 - pt1;
  vec2 perpDir = vec2(lineDir.y, -lineDir.x);
  vec2 dirToPt1 = pt1 - testPt;
  return (dot(perpDir, dir) > 0.0 ? 1.0 : -1.0) * (dot(normalize(perpDir), dirToPt1));
}
vec4 sliceDist(vec2 point, vec2 mainDir, vec2 pointDir, vec4 u, vec4 uf, vec4 uff, vec4 b, vec4 c, vec4 f, vec4 ff, vec4 db, vec4 d, vec4 df, vec4 dff, vec4 ddb, vec4 dd, vec4 ddf) {
  float minWidth = 0.44;
  float maxWidth = 1.142;
  float _lineWidth = max(minWidth, min(maxWidth, lineWidth));
  point = mainDir * (point - 0.5) + 0.5;
  float distAgainst = 4.0*cd(f,d) + cd(uf,c) + cd(c,db) + cd(ff,df) + cd(df,dd);
  float distTowards = 4.0*cd(c,df) + cd(u,f) + cd(f,dff) + cd(b,d) + cd(d,ddf);
  bool shouldSlice = (distAgainst < distTowards) || (distAgainst < distTowards + 0.001) && !higher(c, f);
  if(similar4(f, d, b, u) && similar3(uf, df, db) && !similar(c, f)) shouldSlice = false;
  if(!shouldSlice) return vec4(-1.0);
  float dist = 1.0;
  bool flip = false;
  vec2 center = vec2(0.5, 0.5);
  if(similar3(f, d, db) && !similar3(f, d, b) && !similar(uf, db)) {
    if(similar(c, df) && higher(c, f)) {
    } else {
      if(higher(c, f)) flip = true;
      if(similar(u, f) && !similar(c, df) && !higher(c, u)) flip = true;
    }
    if(flip) dist = _lineWidth - distToLine(point, center + vec2(1.5, -1.0) * pointDir, center + vec2(-0.5, 0.0) * pointDir, -pointDir);
    else dist = distToLine(point, center + vec2(1.5, 0.0) * pointDir, center + vec2(-0.5, 1.0) * pointDir, pointDir);
    if(!flip && similar(c, uf) && !(similar3(c, uf, uff) && !similar3(c, uf, ff) && !similar(d, uff))) {
      float dist2 = distToLine(point, center + vec2(2.0, -1.0) * pointDir, center + vec2(-0.0, 1.0) * pointDir, pointDir);
      dist = min(dist, dist2);
    }
    dist -= (_lineWidth / 2.0);
    return dist <= 0.0 ? ((cd(c,f) <= cd(c,d)) ? f : d) : vec4(-1.0);
  } else if(similar3(uf, f, d) && !similar3(u, f, d) && !similar(uf, db)) {
    if(similar(c, df) && higher(c, d)) {
    } else {
      if(higher(c, d)) flip = true;
      if(similar(b, d) && !similar(c, df) && !higher(c, d)) flip = true;
    }
    if(flip) dist = _lineWidth - distToLine(point, center + vec2(0.0, -0.5) * pointDir, center + vec2(-1.0, 1.5) * pointDir, -pointDir);
    else dist = distToLine(point, center + vec2(1.0, -0.5) * pointDir, center + vec2(0.0, 1.5) * pointDir, pointDir);
    if(!flip && similar(c, db) && !(similar3(c, db, ddb) && !similar3(c, db, dd) && !similar(f, ddb))) {
      float dist2 = distToLine(point, center + vec2(1.0, 0.0) * pointDir, center + vec2(-1.0, 2.0) * pointDir, pointDir);
      dist = min(dist, dist2);
    }
    dist -= (_lineWidth / 2.0);
    return dist <= 0.0 ? ((cd(c,f) <= cd(c,d)) ? f : d) : vec4(-1.0);
  } else if(similar(f, d)) {
    if(similar(c, df) && higher(c, f)) {
      if(!similar(c, dd) && !similar(c, ff)) flip = true;
    } else {
      if(higher(c, f)) flip = true;
      if(!similar(c, b) && similar4(b, f, d, u)) flip = true;
    }
    if((((similar(f, db) && similar3(u, f, df)) || (similar(uf, d) && similar3(b, d, df))) && !similar(c, df))) flip = true;
    if(flip) dist = _lineWidth - distToLine(point, center + vec2(1.0, -1.0) * pointDir, center + vec2(-1.0, 1.0) * pointDir, -pointDir);
    else dist = distToLine(point, center + vec2(1.0, 0.0) * pointDir, center + vec2(0.0, 1.0) * pointDir, pointDir);
    if(!flip && similar3(c, uf, uff) && !similar3(c, uf, ff) && !similar(d, uff)) {
      float dist2 = distToLine(point, center + vec2(1.5, 0.0) * pointDir, center + vec2(-0.5, 1.0) * pointDir, pointDir);
      dist = max(dist, dist2);
    }
    if(!flip && similar3(ddb, db, c) && !similar3(dd, db, c) && !similar(ddb, f)) {
      float dist2 = distToLine(point, center + vec2(1.0, -0.5) * pointDir, center + vec2(0.0, 1.5) * pointDir, pointDir);
      dist = max(dist, dist2);
    }
    dist -= (_lineWidth / 2.0);
    return dist <= 0.0 ? ((cd(c,f) <= cd(c,d)) ? f : d) : vec4(-1.0);
  } else if(similar3(ff, df, d) && !similar3(ff, df, c) && !similar(uff, d)) {
    if(similar(f, dff) && higher(f, ff)) {
    } else {
      if(higher(f, ff)) flip = true;
      if(similar(uf, ff) && !similar(f, dff) && !higher(f, uf)) flip = true;
    }
    if(flip) dist = _lineWidth - distToLine(point, center + vec2(1.5 + 1.0, -1.0) * pointDir, center + vec2(-0.5 + 1.0, 0.0) * pointDir, -pointDir);
    else dist = distToLine(point, center + vec2(1.5 + 1.0, 0.0) * pointDir, center + vec2(-0.5 + 1.0, 1.0) * pointDir, pointDir);
    dist -= (_lineWidth / 2.0);
    return dist <= 0.0 ? ((cd(f,ff) <= cd(f,df)) ? ff : df) : vec4(-1.0);
  } else if(similar3(f, df, dd) && !similar3(c, df, dd) && !similar(f, ddb)) {
    if(similar(d, ddf) && higher(d, dd)) {
    } else {
      if(higher(d, dd)) flip = true;
      if(similar(db, dd) && !similar(d, ddf) && !higher(d, dd)) flip = true;
    }
    if(flip) dist = _lineWidth - distToLine(point, center + vec2(0.0, -0.5 + 1.0) * pointDir, center + vec2(-1.0, 1.5 + 1.0) * pointDir, -pointDir);
    else dist = distToLine(point, center + vec2(1.0, -0.5 + 1.0) * pointDir, center + vec2(0.0, 1.5 + 1.0) * pointDir, pointDir);
    dist -= (_lineWidth / 2.0);
    return dist <= 0.0 ? ((cd(d,df) <= cd(d,dd)) ? df : dd) : vec4(-1.0);
  }
  return vec4(-1.0);
}
void run() {
  vec2 size = SourceSize.xy + 0.0001;
  vec2 f_px = vTexCoord * size;
  vec2 local = fract(f_px);
  vec2 px = ceil(f_px);
  vec2 pointDir = round(local) * 2.0 - 1.0;
  #define G(x, y) TEX(Source, (px + vec2(x, y) * pointDir) / size)
  vec4 uub = G(-1.0,-2.0), uu = G(0.0,-2.0), uuf = G(1.0,-2.0), ubb = G(-2.0,-2.0);
  vec4 ub = G(-1.0,-1.0), u = G(0.0,-1.0), uf = G(1.0,-1.0), uff = G(2.0,-1.0);
  vec4 bb = G(-2.0,0.0), b = G(-1.0,0.0), c = G(0.0,0.0), f = G(1.0,0.0), ff = G(2.0,0.0);
  vec4 dbb = G(-2.0,1.0), db = G(-1.0,1.0), d = G(0.0,1.0), df = G(1.0,1.0), dff = G(2.0,1.0);
  vec4 ddb = G(-1.0,2.0), dd = G(0.0,2.0), ddf = G(1.0,2.0);
  vec4 col = c;
  vec4 c_col = sliceDist(local, vec2( 1.0, 1.0), pointDir, u, uf, uff, b, c, f, ff, db, d, df, dff, ddb, dd, ddf);
  vec4 b_col = sliceDist(local, vec2(-1.0, 1.0), pointDir, u, ub, ubb, f, c, b, bb, df, d, db, dbb, ddf, dd, ddb);
  vec4 u_col = sliceDist(local, vec2( 1.0,-1.0), pointDir, d, df, dff, b, c, f, ff, ub, u, uf, uff, uub, uu, uuf);
  if(c_col.r >= 0.0) col = c_col;
  if(b_col.r >= 0.0) col = b_col;
  if(u_col.r >= 0.0) col = u_col;
  FragColor = col;
}`);

// ------------------------------------------------------------------ filter table
// pass: { id, fs, scale (relative to the previous pass), inputs { sampler: 'prev' | 'orig' | pass index },
//         float (needs a float target), lut (TEXTURE_2D bound as LUT) }
const P = (id, fs, extra = {}) => ({ id, fs, scale: 1, inputs: { Source: 'prev' }, ...extra });

export const FILTERS = {
  scale2x: { factors: [2], passes: () => [P('scale2x', SCALE2X, { scale: 2 })] },
  mmpx: { factors: [2], passes: () => [P('mmpx', MMPX, { scale: 2 })] },
  hqx: {
    factors: [2, 3, 4],
    passes: (n) => [
      P('hqx1', HQX1),
      P('hqx2-' + n, hqx2(n), { scale: n, inputs: { Source: 'prev', Original: 'orig' }, lut: 'hq' + n + 'x' }),
    ],
  },
  scalefx: {
    factors: [3],
    passes: () => [
      P('sfx0', SFX0, { float: true }),
      P('sfx1', SFX1, { float: true }),
      P('sfx2', SFX2, { inputs: { Source: 'prev', scalefx_pass0: 0 } }),
      P('sfx3', SFX3),
      P('sfx4', SFX4, { scale: 3, inputs: { Source: 'prev', refpass: 'orig' } }),
    ],
  },
  superxbr: {
    factors: [2],
    passes: () => [
      P('sxbr0', SXBR0),
      P('sxbr1', SXBR1, { scale: 2, inputs: { Source: 'prev', XbrSource: 'orig' } }),
      P('sxbr2', SXBR2),
    ],
  },
  xbr: { free: true, passes: (n) => [P('xbr1', XBR1, { scale: n })] },
  xbr3: { free: true, passes: (n) => [P('xbr3', XBR3, { scale: n })] },
  omniscale: { free: true, passes: (n) => [P('omni', OMNI, { scale: n })] },
  cleanedge: { free: true, passes: (n) => [P('cleanedge', CLEANEDGE, { scale: n })] },
};

// The runs that best reach the wanted scale: e.g. ScaleFX for 8 is [3, 3] (9x), HQx for 8 is [4, 2].
export function planRuns(filter, want) {
  if (filter.free) return [want];
  let best = null;
  const score = (p) => Math.abs(Math.log(p / want));
  const visit = (runs, product) => {
    if (runs.length) {
      const s = score(product);
      const tie = best && Math.abs(s - best.s) < 1e-9;
      // closest scale; on a tie the larger scale, then the fewest runs
      if (!best || s < best.s - 1e-9 || (tie && (product > best.product || (product === best.product && runs.length < best.runs.length)))) {
        best = { runs: [...runs].sort((a, b) => b - a), product, s };
      }
    }
    if (runs.length < 3) for (const f of filter.factors) if (product * f <= 16) visit([...runs, f], product * f);
  };
  visit([], 1);
  return best.runs;
}
