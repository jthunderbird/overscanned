// overscanned: the per-layer capture renderer.
//
// The SNES composites BG1-4 and sprites into one picture; this re-draws every visible scanline with
// each layer kept apart, so a 3D renderer can place the layers at different depths. The core calls
// captureLine() when its beam reaches a visible line (after that line's HDMA, with the PPU registers as
// the console uses them for the line) and captureFrameEnd() when the frame's visible part is done.
// snes9x_capture.cpp supplies the console's state: vram(), cgram(), readPpu(), readOam(), wram(),
// cartRam().
//
// Map extension. The console only draws 256 columns of each background, and its video memory only
// holds the part of each map around the screen (games write the next strip just before it scrolls in).
// The whole room is in work RAM, in the game's own format; map_source.hpp finds it there by matching
// the screen (a grid of block numbers and a table of each block's tiles, the most common format).
// When the renderer asks for margins (setExtend), each line is also drawn past the left and right
// edges, and extra rows above the first line and below the last, from those maps:
//   * a background extends only from its map in work RAM once that map is trusted (see Track in
//     map_source.hpp); mode 7 extends from video memory (it holds the whole 1024 x 1024 map). Hi-res
//     modes (5, 6) and offset-per-tile modes don't extend from work RAM.
//   * a band of 8 or more lines in another BG mode than the field (a sky above a mode 7 floor) extends
//     each layer that fills 40% of the band or more by wrapping its video memory map, as the console
//     would on a wider screen; in offset-per-tile modes the edge columns' offsets continue.
//   * a work RAM map is used only once it is shown to be bigger than the screen (a still picture's
//     map holds only what's on screen): the layer scrolled since it was found, video memory holds the
//     map past the screen's edges, or its block table explains the screen and the room goes on past
//     an edge (see Track::roomProof; layers of one room share the proof). Blocks never seen on screen
//     come only from a block table that explains every block seen; else only blocks seen are drawn.
//     The room ends at a featureless line (void, a flat colour) on every layer, or where the pairs of
//     neighbouring cells stop matching what the screen showed.
//   * a layer whose video memory map stays unchanged while it scrolls
//     32 pixels or more is a repeating pattern (clouds, fog) and extends by wrapping, if it covers a
//     tenth of the picture or more, or is scattered over most of it (dust, rain, stars).
//   * if a layer that covers much of the screen has no trusted map, nothing extends (a half-drawn
//     scene would be worse than black); a translucent overlay (colour math over a scene that is on
//     the main screen too) doesn't count.
//   * the sides are drawn when the frame is done (the frame's scroll is known then). Each line's sides
//     continue the field, also on lines where the game uses a layer for something else (a text box)
//     or hides it; extension rows use the registers of the nearest line showing the field.
//   * sprites: those showing on screen, and those touching one of them, extend past the edges (games
//     park unused sprites just off screen). A line whose sprites cover 15/16 of its columns (a band of
//     haze or fog) mirrors its own sprite pixels into the sides instead.
//   * windows (the hardware masks) are evaluated with the real coordinates, so columns outside 0-255
//     are outside every window, except that an inverted window hiding only a strip of up to 16
//     columns at the screen's edges (an edge mask) doesn't extend.
//   * extension pixels no layer reaches are flagged void (composite flag 4): the page shows black.
//
// Main planes (256 x 240, the console's own picture, used by the page's scene analysis) are a copy of
// the centre of the extended planes (EW x EH, see EXT_*).
#pragma once
#include <algorithm>
#include <climits>
#include <cstdint>
#include <cstring>
#include <vector>
#include "map_source.hpp"

namespace overscanned {

enum : int { W = 256, H = 240, PLANES = 6, LINE_WORDS = 16, MAX_SPRITES = 128 };
// extended planes: capture x in [-EXT_X, 256 + EXT_X), capture row in [-EXT_T, 240 + EXT_B)
enum : int { EXT_X = 256, EXT_T = 176, EXT_B = 128, EW = W + 2 * EXT_X, EH = EXT_T + H + EXT_B };
enum : unsigned { Main = 1, Sub = 2, Math = 4 };
enum : unsigned { Void = 4 };  // composite flag: no layer reaches this extension pixel
enum : int {
  LineBackdrop = 0, LineColor = 1, LineEnable = 2, LineScroll = 3,
  LineMode7A = 7, LineMode7C = 8, LineMode7XY = 9, LineMode7Ofs = 10,
  LineLayout = 11,  // per BG (8 bits each, BG1 lowest): tilemap base >> 10 (bits 0-4), tile base >> 12 (bits 5-7)
  LineMode7Flags = 12,  // flip x, flip y, fill (2 bits), EXTBG, BG1 mosaic, BG2 mosaic: for the page's sharp mode 7
};

struct Sprite {
  int16_t x, y;
  uint8_t width, height;
  uint8_t priority, palette;
  uint8_t flags;  // 1 on screen, 2 hflip, 4 vflip
  uint8_t pad[3];
};

struct Capture {
  bool enabled = true;
  uint32_t planes[PLANES][H][W];
  uint32_t lines[H][LINE_WORDS];
  Sprite sprites[MAX_SPRITES];
  uint32_t frame = 0;
  uint32_t visibleHeight = 224;
  uint32_t ext[PLANES][EH][EW];
  int reqX = 0, reqTop = 0, reqBottom = 0;  // margins asked for (from the next frame)
  int curX = 0, curTop = 0, curBottom = 0;  // margins of the frame being drawn
  int doneX = 0, doneTop = 0, doneBottom = 0;  // margins of the last finished frame
  int doneFirst = 1, doneLast = 224;           // its first and last lines that weren't blanked
};
inline Capture cap;
inline bool skipFrame = false;

// ---------------------------------------------------------------- PPU registers
// The renderer below is written from the SNES hardware documentation (the register descriptions in
// anomie's docs and fullsnes): how the PPU fetches tiles, evaluates windows, orders layers and blends.

// what a capture pixel came from (the numbers are part of the capture format read by the page)
enum Src : uint8_t { BG1, BG2, BG3, BG4, OBJ_LOW, OBJ_HIGH, BACKDROP };   // OBJ_LOW: palettes 0-3
// how a background's tiles are stored
enum Format : unsigned { TwoBpp, FourBpp, EightBpp, Affine, Unused };

// window settings for one layer (W12SEL / W34SEL / WOBJSEL, WBGLOG / WOBJLOG, TMW / TSW)
struct WinSel { bool en1, inv1, en2, inv2; unsigned logic; bool onMain, onSub; };
struct BgReg {
  WinSel win;
  bool main, sub, mosaic;          // TM, TS, MOSAIC
  unsigned charBase, mapBase;      // word addresses (BG12NBA / BG34NBA, BGnSC)
  unsigned mapSize;                // BGnSC bits 0-1: 1 = two maps across, 2 = two maps down
  bool tile16;                     // BGMODE: 16 x 16 tiles
  unsigned format;
  unsigned scrollX, scrollY;       // BGnHOFS / BGnVOFS
  uint8_t z[2];                    // depth of its low- and high-priority tiles (see setDepths)
};
struct ObjReg {
  WinSel win;
  bool main, sub, interlace;
  unsigned sizeSel, gap, charBase; // OBSEL
  unsigned firstSprite;            // OAM priority rotation
  uint8_t z[4];                    // depth of sprite priorities 0-3
};
struct OamEntry {
  unsigned x, y, tile;             // y is OAM y + 1 (sprites show one line after their y)
  bool table, flipX, flipY, large;
  unsigned pri, pal;
};
struct PpuRegs {
  bool blank;                      // INIDISP forced blank
  unsigned bright, mode;
  bool bg3Top, pseudoHires, interlace, overscan, extbg;   // BGMODE bit 3, SETINI
  unsigned mosaicSize, mosaicOffset;   // block size; lines since the block's first line
  unsigned left1, right1, left2, right2;
  struct { int a, b, c, d, cx, cy, sx, sy; bool flipX, flipY; unsigned fill; } m7;
  struct {
    WinSel win;                    // the colour window (en/inv/logic only)
    unsigned blackArea, mathArea;  // CGWSEL: where the main screen goes black / where math is allowed
    bool direct, useSub, half, subtract;
    bool on[7];                    // CGADSUB: math on pixels from each source
    uint16_t fixed;
  } math;
  BgReg bg[4];
  ObjReg obj;
};

// the registers as the core keeps them: the last byte written to $2100-$2133, plus the double-write
// registers it has already assembled
struct RawPpu {
  uint8_t r[0x34];                 // index = address - $2100
  uint16_t scrollX[4], scrollY[4];
  int m7a, m7b, m7c, m7d, m7x, m7y, m7h, m7v;   // signed (centre and offsets: 13-bit values)
  uint16_t fixed;                  // COLDATA as BGR555
  bool blank;
  unsigned bright, firstSprite;
};

uint16_t vram(unsigned address);
uint16_t cgram(unsigned index);
void* vramBytes();      // video memory as bytes (low byte of each word first)
void* cgramWords();     // the 256 palette words
void readPpu(RawPpu& raw);
void readOam(OamEntry* sprites);
const uint8_t* wram();   // the console's 128 KiB of work RAM
const uint8_t* cartRam(unsigned& size);   // the cartridge's RAM (save RAM, SA-1 BW-RAM), or null

// The memory the game keeps its maps in: work RAM, then the cartridge's RAM (copied together each
// frame so the map search sees one space)
inline std::vector<uint8_t> gameMem;
inline void gatherMemory() {
  unsigned cs = 0;
  const uint8_t* c = cartRam(cs);
  if(cs > 0x40000) cs = 0x40000;
  gameMem.resize(0x20000 + (c ? cs : 0));
  memcpy(gameMem.data(), wram(), 0x20000);
  if(c && cs) memcpy(gameMem.data() + 0x20000, c, cs);
}

inline int sext13(int v) { v &= 0x1fff; return v & 0x1000 ? v - 0x2000 : v; }

// Layer order per mode, back to front: "1".."4" a background's low-priority tiles, "1+".."4+" its
// high-priority tiles, "s0".."s3" sprites of priority 0-3. A layer's depth is its place in the list
// (from 1); where a background has no "+" entry, both its tile priorities share one depth.
inline void setDepths(PpuRegs& p) {
  static const char* const order[] = {
    "4 3 s0 4+ 3+ s1 2 1 s2 2+ 1+ s3",     // mode 0
    "3 s0 3+ s1 2 1 s2 2+ 1+ s3",          // mode 1
    "2 s0 1 s1 2+ s2 1+ s3",               // modes 2-5
    "s0 1 s1 s2 1+ s3",                    // mode 6
    "s0 1 s1 s2 s3",                       // mode 7
    "2 s0 1 s1 2+ s2 s3",                  // mode 7 with EXTBG
    "3 s0 s1 2 1 s2 2+ 1+ s3 3+",          // mode 1 with BG3 in front (BGMODE bit 3)
  };
  int which = p.mode == 0 ? 0 : p.mode == 1 ? (p.bg3Top ? 6 : 1) : p.mode <= 5 ? 2 : p.mode == 6 ? 3 : (p.extbg ? 5 : 4);
  for(auto& b : p.bg) b.z[0] = b.z[1] = 0;
  for(auto& z : p.obj.z) z = 0;
  int depth = 0;
  for(const char* s = order[which]; *s; ) {
    while(*s == ' ') s++;
    if(!*s) break;
    depth++;
    if(*s == 's') { p.obj.z[s[1] - '0'] = depth; s += 2; continue; }
    int n = *s++ - '1';
    if(*s == '+') { p.bg[n].z[1] = depth; s++; }
    else { p.bg[n].z[0] = depth; if(!p.bg[n].z[1]) p.bg[n].z[1] = depth; }
  }
}

inline void decodePpu(PpuRegs& p, const RawPpu& raw) {
  const uint8_t* r = raw.r;
  auto reg = [&](unsigned address) { return (unsigned)r[address - 0x2100]; };
  auto winSel = [](WinSel& w, unsigned bits) {
    w.inv1 = bits & 1; w.en1 = bits >> 1 & 1; w.inv2 = bits >> 2 & 1; w.en2 = bits >> 3 & 1;
  };
  p.blank = raw.blank;
  p.bright = raw.bright & 15;
  unsigned bgmode = reg(0x2105), setini = reg(0x2133);
  p.mode = bgmode & 7;
  p.bg3Top = bgmode >> 3 & 1;
  p.interlace = setini & 1;
  p.overscan = setini >> 2 & 1;
  p.pseudoHires = setini >> 3 & 1;
  p.extbg = setini >> 6 & 1;
  p.mosaicSize = (reg(0x2106) >> 4) + 1;
  p.left1 = reg(0x2126); p.right1 = reg(0x2127); p.left2 = reg(0x2128); p.right2 = reg(0x2129);
  static const uint8_t formats[8][4] = {
    {TwoBpp, TwoBpp, TwoBpp, TwoBpp}, {FourBpp, FourBpp, TwoBpp, Unused},
    {FourBpp, FourBpp, Unused, Unused}, {EightBpp, FourBpp, Unused, Unused},
    {EightBpp, TwoBpp, Unused, Unused}, {FourBpp, TwoBpp, Unused, Unused},
    {FourBpp, Unused, Unused, Unused}, {Affine, Unused, Unused, Unused},
  };
  for(unsigned n = 0; n < 4; n++) {
    BgReg& b = p.bg[n];
    b.format = formats[p.mode][n];
    if(p.mode == 7 && n == 1 && p.extbg) b.format = Affine;
    b.tile16 = bgmode >> (4 + n) & 1;
    b.mosaic = reg(0x2106) >> n & 1;
    b.mapSize = reg(0x2107 + n) & 3;
    b.mapBase = (reg(0x2107 + n) & 0x7c) << 8;
    b.charBase = (reg(0x210b + n / 2) >> (n & 1 ? 4 : 0) & 7) << 12;
    b.scrollX = raw.scrollX[n];
    b.scrollY = raw.scrollY[n];
    b.main = reg(0x212c) >> n & 1;
    b.sub = reg(0x212d) >> n & 1;
    winSel(b.win, reg(0x2123 + n / 2) >> (n & 1 ? 4 : 0));
    b.win.logic = reg(0x212a) >> (n * 2) & 3;
    b.win.onMain = reg(0x212e) >> n & 1;
    b.win.onSub = reg(0x212f) >> n & 1;
  }
  ObjReg& o = p.obj;
  unsigned obsel = reg(0x2101);
  o.charBase = (obsel & 3) << 13;
  o.gap = obsel >> 3 & 3;
  o.sizeSel = obsel >> 5 & 7;
  o.interlace = setini >> 1 & 1;
  o.firstSprite = raw.firstSprite & 127;
  o.main = reg(0x212c) >> 4 & 1;
  o.sub = reg(0x212d) >> 4 & 1;
  winSel(o.win, reg(0x2125));
  o.win.logic = reg(0x212b) & 3;
  o.win.onMain = reg(0x212e) >> 4 & 1;
  o.win.onSub = reg(0x212f) >> 4 & 1;
  auto& m = p.math;
  winSel(m.win, reg(0x2125) >> 4);
  m.win.logic = reg(0x212b) >> 2 & 3;
  m.win.onMain = m.win.onSub = false;
  unsigned cgwsel = reg(0x2130), cgadsub = reg(0x2131);
  m.direct = cgwsel & 1;
  m.useSub = cgwsel >> 1 & 1;
  m.mathArea = cgwsel >> 4 & 3;
  m.blackArea = cgwsel >> 6 & 3;
  for(unsigned n = 0; n < 4; n++) m.on[n] = cgadsub >> n & 1;
  m.on[OBJ_LOW] = false;           // sprites with palettes 0-3 never take part in colour math
  m.on[OBJ_HIGH] = cgadsub >> 4 & 1;
  m.on[BACKDROP] = cgadsub >> 5 & 1;
  m.half = cgadsub >> 6 & 1;
  m.subtract = cgadsub >> 7 & 1;
  m.fixed = raw.fixed;
  p.m7 = {raw.m7a, raw.m7b, raw.m7c, raw.m7d, sext13(raw.m7x), sext13(raw.m7y), sext13(raw.m7h), sext13(raw.m7v),
          bool(reg(0x211a) & 1), bool(reg(0x211a) >> 1 & 1), reg(0x211a) >> 6 & 3};
  setDepths(p);
}

// sprite sizes per OBSEL size select: small, large (width x height)
inline void spriteSize(const ObjReg& o, const OamEntry& s, unsigned& w, unsigned& h) {
  static const uint8_t dims[8][4] = {
    {8, 8, 16, 16}, {8, 8, 32, 32}, {8, 8, 64, 64}, {16, 16, 32, 32},
    {16, 16, 64, 64}, {32, 32, 64, 64}, {16, 32, 32, 64}, {16, 32, 32, 32},
  };
  const uint8_t* d = dims[o.sizeSel];
  w = s.large ? d[2] : d[0];
  h = s.large ? d[3] : d[1];
  if(!s.large && o.interlace && o.sizeSel >= 6) h = 16;   // the tall small sizes are 16 lines in OBJ interlace
}

struct Pixel { uint8_t source, priority; uint16_t color; };

struct LineRenderer {
  PpuRegs io;
  OamEntry objects[128];
  int y;          // capture row (1..visible: a real scanline; others: extension rows)
  bool real;
  int visible;    // the frame's visible height
  int x0, x1;     // columns drawn: [x0, x1)
  int top, bottom;  // extension rows asked for above / below
  int first = 1, last = 224;  // first and last lines the game didn't blank
  Pixel above[EW], below[EW];     // the main and sub screen's front pixel
  bool windowAbove[EW], windowBelow[EW];   // main screen shown (not forced black), colour math allowed
  bool covered[EW];
  int bgX0[4], bgX1[4];
  bool bgRow[4];
  int rx0, rx1;                   // columns of the current background pass
  bool sidesOnly = false;         // a real line's map extension (drawn at the frame's end)
  bool mapOn[4] = {};             // background drawn from its work RAM map on this row
  bool wrapOn[4] = {};            // background drawn from video memory, wrapping (a repeating pattern)
  bool spriteBand = false;        // this real line's sprites span the screen: its sides mirror them
  int bandPal = 0;                // the band's palette (other sprites on the line aren't mirrored)
  int bandL = 0, bandR = W;       // the columns the sides mirror from (edge masks excluded)
  uint8_t objIndex[H][W], objZ[H][W];   // each real line's sprite pixels from the console's pass
  long mapX[4], mapY[4];          // its scroll in map space (unwrapped)

  static int ix(int x) { return x + EXT_X; }
  bool hires() const { return io.mode == 5 || io.mode == 6; }

  // the capture planes: each source's front pixel, and which screens it reached
  // per source and depth, the flag bits besides the screen: Math, and the class (a background's
  // high-priority tiles: 1; sprites: their priority). Filled once per line by render().
  uint8_t flagsOf[7][16];
  void setFlags() {
    for(unsigned source = 0; source < 7; source++) for(unsigned z = 0; z < 16; z++) {
      unsigned klass = 0;
      if(source <= BG4) {
        const BgReg& b = io.bg[source];
        klass = z == b.z[1] && b.z[1] != b.z[0];
      } else {
        for(unsigned n = 0; n < 4; n++) if(io.obj.z[n] == z) klass = n;
      }
      flagsOf[source][z] = (io.math.on[source] ? Math : 0) | klass << 3;
    }
  }
  void capturePixel(int x, uint8_t source, uint8_t priority, uint16_t color, unsigned screen) {
    uint32_t& p = cap.ext[source <= BG4 ? source : 4][y + EXT_T][ix(x)];
    uint32_t flags = (p >> 24 | screen) & ~0x18u;
    flags |= flagsOf[source][priority & 15];
    uint8_t current = p >> 16 & 0xff;
    if(priority >= current) p = color | priority << 16 | flags << 24;
    else p |= flags << 24;
  }
  void plotAbove(int x, uint8_t source, uint8_t priority, uint16_t color) {
    capturePixel(x, source, priority, color, Main);
    Pixel& a = above[ix(x)];
    if(priority > a.priority) a = {source, priority, color};
  }
  void plotBelow(int x, uint8_t source, uint8_t priority, uint16_t color) {
    capturePixel(x, source, priority, color, Sub);
    Pixel& b = below[ix(x)];
    if(priority > b.priority) b = {source, priority, color};
  }
  void plot(const WinSel& w, bool main, bool sub, const bool* hideMain, const bool* hideSub,
            int x, uint8_t source, uint8_t z, uint16_t color) {
    if(main && !hideMain[ix(x)]) plotAbove(x, source, z, color);
    if(sub && !hideSub[ix(x)]) plotBelow(x, source, z, color);
  }

  // 8-bit colour index plus palette bits as BGR555 (CGWSEL direct colour)
  static uint16_t directColor(unsigned pal, unsigned c) {
    unsigned r = (c & 7) << 2 | (pal & 1) << 1;
    unsigned g = (c >> 3 & 7) << 2 | (pal >> 1 & 1) << 1;
    unsigned b = (c >> 6 & 3) << 3 | (pal >> 2 & 1) << 2;
    return r | g << 5 | b << 10;
  }

  // ---- windows
  // An inverted window over nearly the whole width only hides a strip of up to 16 columns at the
  // screen's edges (games hide the column where new tiles are written). It doesn't carry on into the
  // extension, which would otherwise be all masked.
  bool edgeStrip(unsigned l, unsigned r) const { return l <= 16 && r >= 239 && l <= r; }
  bool inWindow(int which, int x, bool invert) const {
    unsigned l = which == 1 ? io.left1 : io.left2, r = which == 1 ? io.right1 : io.right2;
    bool outside = !real || sidesOnly || x < 0 || x >= W;
    if(outside && invert && edgeStrip(l, r)) return false;
    return (x >= (int)l && x <= (int)r) != invert;
  }
  // the area a layer's window settings select (true inside)
  bool area(const WinSel& w, int x) const {
    bool a = w.en1 && inWindow(1, x, w.inv1), b = w.en2 && inWindow(2, x, w.inv2);
    if(!w.en2) return a;
    if(!w.en1) return b;
    switch(w.logic) {
      case 0: return a || b;
      case 1: return a && b;
      case 2: return a != b;
      default: return a == b;
    }
  }
  // where the layer is hidden on one screen (TMW / TSW)
  void layerMask(const WinSel& w, bool screenOn, bool* out) {
    bool any = screenOn && (w.en1 || w.en2);
    if(!any) { memset(out + ix(x0), 0, x1 - x0); return; }
    for(int x = x0; x < x1; x++) out[ix(x)] = any && area(w, x);
  }
  // CGWSEL areas: 0 everywhere, 1 outside the colour window, 2 inside it, 3 nowhere.
  // out = true where the main screen shows (black area) / where colour math applies (math area)
  void colorArea(unsigned sel, bool* out) {
    const WinSel& w = io.math.win;
    if(sel == 0 || sel == 3 || !(w.en1 || w.en2)) {   // no window involved
      // with no window, nothing is inside it: 1 (inside only) is off, 2 (outside only) is on
      bool on = sel == 0 || (sel == 2 && !(w.en1 || w.en2));
      for(int x = x0; x < x1; x++) out[ix(x)] = on;
      return;
    }
    for(int x = x0; x < x1; x++) {
      bool in = (w.en1 || w.en2) && area(w, x);
      bool off = sel == 0 ? false : sel == 1 ? !in : sel == 2 ? in : true;
      out[ix(x)] = !off;
    }
  }

  // which backgrounds draw on this row (see the rules at the top)
  void extentRules() {
    bool outside = !real || sidesOnly;
    for(int n = 0; n < 4; n++) {
      const BgReg& b = io.bg[n];
      bgX0[n] = x0; bgX1[n] = x1; bgRow[n] = true;
      if(b.format == Affine) continue;  // a 1024 x 1024 map, all in video memory
      if(b.format == Unused) { bgRow[n] = false; continue; }
      if(hires()) { bgRow[n] = !outside; continue; }
      if(outside) bgRow[n] = mapOn[n] || wrapOn[n];
    }
  }

  // ---- backgrounds
  // the map entry at layer pixel (px, py): maps are 32 x 32 entries; a layer is 1 or 2 maps across
  // and down (BGnSC size), the second one across following the first, the ones below after those
  unsigned mapEntry(const BgReg& b, unsigned px, unsigned py) const {
    unsigned tw = b.tile16 || hires() ? 16 : 8, th = b.tile16 ? 16 : 8;
    unsigned col = px / tw, row = py / th;
    unsigned address = b.mapBase + (row % 32) * 32 + col % 32;
    if(col & 32 && b.mapSize & 1) address += 32 * 32;
    if(row & 32 && b.mapSize & 2) address += (b.mapSize & 1 ? 2 : 1) * 32 * 32;
    return vram(address);
  }

  struct Texel { unsigned index; unsigned pal; uint8_t z; };
  // the last character row decoded (8 colour indices), per background
  struct RowCache { unsigned key = ~0u; uint8_t pixel[8]; };
  // one background's pixel at layer coordinates (px, py) with map entry e; false if transparent
  bool bgTexel(const BgReg& b, unsigned e, unsigned px, unsigned py, Texel& t, RowCache& rc) const {
    bool flipX = e & 0x4000, flipY = e & 0x8000;
    unsigned tw = b.tile16 || hires() ? 16 : 8, th = b.tile16 ? 16 : 8;
    unsigned fx = px & (tw - 1), fy = py & (th - 1);
    if(flipX) fx = tw - 1 - fx;
    if(flipY) fy = th - 1 - fy;
    // a 16-pixel tile is four characters: the next one across, and the one 16 further for the row below
    unsigned number = (e + (fx >= 8 ? 1 : 0) + (fy >= 8 ? 16 : 0)) & 0x3ff;
    unsigned key = number << 3 | (fy & 7);
    if(key != rc.key) {
      rc.key = key;
      for(unsigned x = 0; x < 8; x++) rc.pixel[x] = 0;
      unsigned words = 8 << b.format;
      unsigned address = (b.charBase + number * words + (fy & 7)) & 0x7fff;
      for(unsigned plane = 0; plane < (2u << b.format); plane += 2) {
        uint16_t w = vram((address + plane * 4) & 0x7fff);
        for(unsigned x = 0; x < 8; x++) rc.pixel[x] |= (w >> (7 - x) & 1) << plane | (w >> (15 - x) & 1) << (plane + 1);
      }
    }
    unsigned c = rc.pixel[fx & 7];
    if(!c) return false;
    t.index = c;
    t.pal = e >> 10 & 7;
    t.z = b.z[e >> 13 & 1];
    return true;
  }
  uint16_t bgColor(const BgReg& b, uint8_t source, const Texel& t) const {
    if(b.format == EightBpp && io.math.direct && source == BG1) return directColor(t.pal, t.index);
    unsigned colors = 4 << (2 * b.format);   // 4, 16 or 256 per palette
    unsigned base = io.mode == 0 ? source * 32 : 0;   // mode 0: each background has its own 8 palettes
    unsigned index = b.format == EightBpp ? t.index : base + t.pal * colors + t.index;
    return cgram(index & 0xff);
  }

  void renderBackground(const BgReg& b, uint8_t source) {
    if(!b.main && !b.sub) return;
    if(b.format == Affine) return renderAffine(b, source);
    if(b.format == Unused || !bgRow[source]) return;
    int lx0 = std::max(bgX0[source], rx0), lx1 = std::min(bgX1[source], rx1);
    if(lx0 >= lx1) return;
    bool fromMap = (!real || sidesOnly) && mapOn[source];
    bool hideMain[EW], hideSub[EW];
    layerMask(b.win, b.win.onMain, hideMain);
    layerMask(b.win, b.win.onSub, hideSub);
    for(int x = lx0; x < lx1; x++) covered[ix(x)] = true;

    bool wide = hires();
    unsigned th = b.tile16 ? 16 : 8, tw = b.tile16 || wide ? 16 : 8;
    // the layer is (32 or 64) x (32 or 64) tiles; coordinates wrap at its size
    unsigned wrapX = tw * (b.mapSize & 1 ? 64 : 32), wrapY = th * (b.mapSize & 2 ? 64 : 32);
    unsigned scrollX = b.scrollX << wide, scrollY = b.scrollY;
    int row = y;
    if(wide && io.interlace) row = row << 1;
    if(b.mosaic) row -= io.mosaicOffset << (wide && io.interlace);
    bool perTile = io.mode == 2 || io.mode == 4 || io.mode == 6;
    unsigned size = b.mosaic ? io.mosaicSize << wide : 1;

    // the layer's pixel at half-column hx (columns in hires), or false. The last map entry and
    // character row are kept, since neighbouring pixels share them.
    RowCache rc;
    long cachedTX = LONG_MIN, cachedTY = LONG_MIN;
    unsigned cachedE = 0;
    bool cachedOk = false;
    auto sample = [&](int hx, Texel& t) -> bool {
      unsigned px, py;
      long tx, ty;
      if(fromMap) {
        long mx = mapX[source] + hx, my = mapY[source] + row;
        int shift = 3 + b.tile16;   // tiles are a power of two: shifts floor negative coordinates too
        tx = mx >> shift; ty = my >> shift;
        px = (unsigned)(mx & ((1L << shift) - 1)); py = (unsigned)(my & ((1L << shift) - 1));
        if(tx != cachedTX || ty != cachedTY) {
          uint16_t word = 0;
          cachedOk = mapTrack(source).tile(gameMem.data(), (long)gameMem.size(), tx, ty, word);
          cachedE = word; cachedTX = tx; cachedTY = ty;
        }
      } else {
        px = hx + scrollX; py = row + scrollY;
        if(perTile) offsetPerTile(b, source, hx, px, py, row);
        px &= wrapX - 1; py &= wrapY - 1;   // powers of two
        tx = px >> (tw == 16 ? 4 : 3); ty = py >> (th == 16 ? 4 : 3);
        if(tx != cachedTX || ty != cachedTY) {
          cachedE = mapEntry(b, px, py); cachedOk = true; cachedTX = tx; cachedTY = ty;
        }
      }
      return cachedOk && bgTexel(b, cachedE, px, py, t, rc);
    };

    if(!wide && !b.mosaic && !perTile) {
      uint32_t* plane = cap.ext[source][y + EXT_T];
      unsigned colors = 4 << (2 * b.format);
      unsigned base = io.mode == 0 ? source * 32 : 0;
      bool direct = b.format == EightBpp && io.math.direct && source == BG1;
      uint8_t extra = flagsOf[source][b.z[0] & 15], extraHi = flagsOf[source][b.z[1] & 15];
      for(int x = lx0; x < lx1;) {
        // the run of columns that share one tile row (up to the next 8-pixel character)
        unsigned px, py;
        long tx, ty;
        if(fromMap) {
          long mx = mapX[source] + x, my = mapY[source] + row;
          int shift = 3 + b.tile16;
          tx = mx >> shift; ty = my >> shift;
          px = (unsigned)(mx & ((1L << shift) - 1)); py = (unsigned)(my & ((1L << shift) - 1));
          if(tx != cachedTX || ty != cachedTY) {
            uint16_t word = 0;
            cachedOk = mapTrack(source).tile(gameMem.data(), (long)gameMem.size(), tx, ty, word);
            cachedE = word; cachedTX = tx; cachedTY = ty;
          }
        } else {
          px = (x + scrollX) & (wrapX - 1); py = (row + scrollY) & (wrapY - 1);
          tx = px >> (tw == 16 ? 4 : 3); ty = py >> (th == 16 ? 4 : 3);
          if(tx != cachedTX || ty != cachedTY) { cachedE = mapEntry(b, px, py); cachedOk = true; cachedTX = tx; cachedTY = ty; }
        }
        int run = std::min(8 - (int)(px & 7), lx1 - x);
        if(!cachedOk) { x += run; continue; }
        unsigned e = cachedE;
        uint8_t z = b.z[e >> 13 & 1], zf = (e >> 13 & 1) ? extraHi : extra;
        unsigned pal = e >> 10 & 7;
        Texel t;
        bgTexel(b, e, px, py, t, rc);   // decodes the character row into rc
        bool flipX = e & 0x4000;
        unsigned fx0 = px & (tw - 1);
        for(int k = 0; k < run; k++, x++) {
          unsigned fx = flipX ? tw - 1 - (fx0 + k) : fx0 + k;
          unsigned c = rc.pixel[fx & 7];
          if(!c) continue;
          bool onMain = b.main && !hideMain[ix(x)], onSub = b.sub && !hideSub[ix(x)];
          if(!onMain && !onSub) continue;
          uint16_t color = direct ? directColor(pal, c) : cgram((b.format == EightBpp ? c : base + pal * colors + c) & 0xff);
          uint32_t& p = plane[ix(x)];
          uint32_t flags = ((p >> 24) & ~0x18u) | (onMain ? Main : 0) | (onSub ? Sub : 0) | zf;
          if(z >= (p >> 16 & 0xff)) p = color | z << 16 | flags << 24;
          else p |= flags << 24;
          if(onMain) { Pixel& a = above[ix(x)]; if(z > a.priority) a = {source, z, color}; }
          if(onSub) { Pixel& d = below[ix(x)]; if(z > d.priority) d = {source, z, color}; }
        }
      }
      return;
    }

    int u = wide ? 2 : 1;
    Texel t;
    bool have = false;
    long block = LONG_MIN;
    for(int hx = lx0 * u; hx < lx1 * u; hx++) {
      // mosaic: a block repeats the pixel at its left column (blocks start at the screen's column 0)
      int start = b.mosaic ? hx - (int)(((hx % (int)size) + size) % size) : hx;
      if(start != block) { block = start; have = sample(start, t); }
      if(!have) continue;
      uint16_t color = bgColor(b, source, t);
      if(!wide) plot(b.win, b.main, b.sub, hideMain, hideSub, hx, source, t.z, color);
      else if(hx & 1) { if(b.main && !hideMain[ix(hx >> 1)]) plotAbove(hx >> 1, source, t.z, color); }
      else { if(b.sub && !hideSub[ix(hx >> 1)]) plotBelow(hx >> 1, source, t.z, color); }
    }
  }

  // modes 2, 4, 6: BG3's map row holds a scroll value per tile column for BG1 and BG2. Column 0 uses
  // the layer's own scroll; column k uses BG3's entry k - 1 (bit 13: applies to BG1, bit 14: to BG2;
  // mode 4 has one entry, bit 15 choosing vertical; modes 2 and 6 have a second row for vertical).
  void offsetPerTile(const BgReg& b, uint8_t source, int hx, unsigned& px, unsigned& py, int row) const {
    unsigned tw = b.tile16 || hires() ? 16 : 8;
    // past the console's columns the edge column's offsets continue (as if BG3 held that entry for
    // every column beyond it)
    int last = (W << hires()) - 1, hc = hx < 0 ? 0 : hx > last ? last : hx, past = hx - hc;
    int column = hc + (int)(b.scrollX << hires() & 7);
    if(column < (int)tw) return;
    const BgReg& b3 = io.bg[2];
    unsigned ox = column - tw + ((b3.scrollX & ~7u) << hires());   // mapEntry wraps at the map's size
    unsigned valid = 0x2000 << source;
    unsigned h = mapEntry(b3, ox, b3.scrollY);
    if(io.mode == 4) {
      if(h & valid) { if(h & 0x8000) py = row + h; else px = column + past + (h & ~7u); }
      return;
    }
    unsigned v = mapEntry(b3, ox, b3.scrollY + 8);
    if(h & valid) px = column + past + (h & ~7u);
    if(v & valid) py = row + v;
  }

  // mode 7: the 128 x 128 map of 8 x 8 characters (map bytes in the low half of each word, character
  // pixels in the high half) seen through the matrix. Products are truncated to 1/4 pixel as on the
  // console, and the centre-relative offsets are clipped to 10 bits plus sign.
  void renderAffine(const BgReg& b, uint8_t source) {
    const auto& m = io.m7;
    int row = y;
    if(b.mosaic) row -= io.mosaicOffset;
    int sy = m.flipY ? 255 - row : row;
    auto clip = [](int v) { return v & 0x2000 ? (v | ~0x3ff) : (v & 0x3ff); };
    int dx = clip(m.sx - m.cx), dy = clip(m.sy - m.cy);
    int baseX = (m.a * dx & ~63) + (m.b * dy & ~63) + (m.b * sy & ~63) + (m.cx << 8);
    int baseY = (m.c * dx & ~63) + (m.d * dy & ~63) + (m.d * sy & ~63) + (m.cy << 8);

    bool hideMain[EW], hideSub[EW];
    layerMask(b.win, b.win.onMain, hideMain);
    layerMask(b.win, b.win.onSub, hideSub);
    for(int x = rx0; x < rx1; x++) covered[ix(x)] = true;

    unsigned size = b.mosaic ? io.mosaicSize : 1;
    int block = INT_MIN;
    unsigned index = 0;
    uint8_t z = 0;
    for(int x = rx0; x < rx1; x++) {
      int start = b.mosaic ? x - (int)(((x % (int)size) + size) % size) : x;
      if(start != block) {
        block = start;
        int sx = m.flipX ? 255 - start : start;
        int px = (baseX + m.a * sx) >> 8, py = (baseY + m.c * sx) >> 8;
        bool outside = (px | py) & ~0x3ff;
        // fill: 0/1 wrap, 2 transparent outside, 3 character 0 outside
        unsigned character = m.fill == 3 && outside ? 0 : vram((py >> 3 & 127) * 128 + (px >> 3 & 127)) & 0xff;
        unsigned c = m.fill == 2 && outside ? 0 : vram((character << 6 | (py & 7) << 3 | (px & 7)) & 0x7fff) >> 8;
        z = b.z[0];
        if(source == BG2) { z = b.z[c >> 7]; c &= 0x7f; }   // EXTBG: bit 7 is the pixel's priority
        index = c;
      }
      if(!index) continue;
      uint16_t color = io.math.direct && source == BG1 ? directColor(0, index) : cgram(index);
      plot(b.win, b.main, b.sub, hideMain, hideSub, x, source, z, color);
    }
  }

  // ---- sprites
  // a sprite's 8 x 8 character row as two words of bitplanes (planes 0/1, then 2/3)
  uint32_t spriteRow(const OamEntry& s, unsigned tileX, unsigned tiles, int row) const {
    const ObjReg& o = io.obj;
    unsigned base = o.charBase + (s.table ? (1 + o.gap) << 12 : 0);
    unsigned col = s.flipX ? tiles - 1 - tileX : tileX;
    // the 16 x 16 character grid wraps in both directions
    unsigned cx = ((s.tile & 15) + col) & 15, cy = ((s.tile >> 4) + (row >> 3)) & 15;
    unsigned address = (base + (cy * 16 + cx) * 16) & 0x7ff0;
    address += row & 7;
    return vram(address) | (uint32_t)vram(address + 8) << 16;
  }
  static unsigned spritePixel(uint32_t data, bool flipX, unsigned x) {
    unsigned bit = flipX ? x : 7 - x, c = 0;
    for(unsigned plane = 0; plane < 4; plane++) c |= (data >> (plane / 2 * 16 + (plane & 1) * 8 + bit) & 1) << plane;
    return c;
  }
  // vertical flip: a square sprite flips whole; a rectangular one (16 x 32, 32 x 64) flips each square
  // half in place
  static int spriteFlipY(const OamEntry& s, unsigned w, unsigned h, int row) {
    if(!s.flipY) return row;
    if(w == h) return h - 1 - row;
    return row / (int)w * (int)w + ((int)w - 1 - row % (int)w);
  }

  // the console's own sprite pass on real lines, columns 0-255: up to 32 sprites on the line (in OAM
  // order from the first sprite) and 34 character rows, fetched from the last sprite in range
  // back; the first sprite in range wins where sprites overlap
  void renderObject() {
    const ObjReg& o = io.obj;
    if(!o.main && !o.sub) return;
    bool hideMain[EW], hideSub[EW];
    layerMask(o.win, o.win.onMain, hideMain);
    layerMask(o.win, o.win.onSub, hideSub);

    int inRange[32], count = 0;
    for(unsigned n = 0; n < 128 && count < 32; n++) {
      unsigned k = (o.firstSprite + n) & 127;
      const OamEntry& s = objects[k];
      unsigned w, h;
      spriteSize(o, s, w, h);
      if(s.x > 256 && s.x + w - 1 < 512) continue;           // wholly off the right edge (x 256 counts)
      unsigned lines = h >> o.interlace;
      unsigned ly = y;
      bool onLine = (ly >= s.y && ly < s.y + lines) || (s.y + lines >= 256 && ly < ((s.y + lines) & 255));
      if(onLine) inRange[count++] = k;
    }
    // a sprite past the 32nd on the line is dropped (the range limit); scanning stops there
    struct Fetch { unsigned x; unsigned pal; uint8_t z; bool flipX; uint32_t data; };
    Fetch fetched[34];
    int fetches = 0;
    for(int i = count - 1; i >= 0 && fetches < 34; i--) {
      const OamEntry& s = objects[inRange[i]];
      unsigned w, h;
      spriteSize(o, s, w, h);
      int row = (y - (int)s.y) & 0xff;
      if(o.interlace) row <<= 1;
      row = spriteFlipY(s, w, h, row) & 0xff;
      unsigned tiles = w / 8;
      for(unsigned tx = 0; tx < tiles; tx++) {
        unsigned sx = (s.x + tx * 8) & 511;
        if(s.x != 256 && sx >= 256 && sx + 7 < 512) continue;   // off screen: not fetched
        if(fetches == 34) break;
        fetched[fetches++] = {sx, 128 + s.pal * 16, o.z[s.pri], s.flipX, spriteRow(s, tx, tiles, row)};
      }
    }
    // drawn in fetch order, so the earlier sprites (fetched last) end on top
    uint8_t index[256] = {}, z[256] = {};
    for(int f = 0; f < fetches; f++) {
      const Fetch& t = fetched[f];
      for(unsigned px = 0; px < 8; px++) {
        unsigned x = (t.x + px) & 511;
        if(x >= 256) continue;
        unsigned c = spritePixel(t.data, t.flipX, px);
        if(c) { index[x] = t.pal + c; z[x] = t.z; }
      }
    }
    if(y >= 0 && y < H) { memcpy(objIndex[y], index, W); memcpy(objZ[y], z, W); }
    for(int x = 0; x < 256; x++) {
      if(!z[x]) continue;
      uint8_t source = index[x] < 192 ? OBJ_LOW : OBJ_HIGH;
      plot(o.win, o.main, o.sub, hideMain, hideSub, x, source, z[x], cgram(index[x]));
    }
  }

  // sprites outside the console's picture: extension columns, and extension rows (see the rules)
  // Sprites that belong to the picture: those showing on screen, and those touching one of them
  // (the rest of a character that crosses the edge). Games hide unused sprites just off screen (x 256
  // and up, y past the bottom), and those must stay hidden in the map extension too.
  bool anchored[128];
  void findAnchors() {
    struct Box { int x0, x1, y0, y1; };
    Box box[128][2];
    int boxes[128];
    for(int n = 0; n < 128; n++) {
      const OamEntry& o = objects[n];
      unsigned w, h;
      spriteSize(io.obj, o, w, h);
      int ty = o.y;
      if(ty + (int)h > 256) ty -= 256;
      boxes[n] = 0;
      int px = o.x >= 256 ? (int)o.x - 512 : (int)o.x;
      box[n][boxes[n]++] = {px, px + (int)w, ty, ty + (int)h};
      if(o.x > 256 && o.x < 256 + EXT_X) box[n][boxes[n]++] = {(int)o.x, (int)o.x + (int)w, ty, ty + (int)h};
      anchored[n] = false;
      for(int b = 0; b < boxes[n]; b++) {
        const Box& q = box[n][b];
        if(q.x1 > 0 && q.x0 < W && q.y1 > 1 && q.y0 < visible + 1) anchored[n] = true;
      }
    }
    // spread to touching sprites (a few rounds: characters are a handful of sprites)
    for(int round = 0; round < 4; round++) {
      bool changed = false;
      for(int n = 0; n < 128; n++) {
        if(anchored[n]) continue;
        for(int m = 0; m < 128 && !anchored[n]; m++) {
          if(!anchored[m]) continue;
          for(int a = 0; a < boxes[n] && !anchored[n]; a++) for(int b = 0; b < boxes[m]; b++) {
            const Box &p = box[n][a], &q = box[m][b];
            if(p.x0 <= q.x1 && q.x0 <= p.x1 && p.y0 <= q.y1 && q.y0 <= p.y1) { anchored[n] = true; changed = true; break; }
          }
        }
      }
      if(!changed) break;
    }
  }

  void renderObjectExtension() {
    const ObjReg& o = io.obj;
    if(!o.main && !o.sub) return;
    if(real && !sidesOnly) return;
    bool hideMain[EW], hideSub[EW];
    layerMask(o.win, o.win.onMain, hideMain);
    layerMask(o.win, o.win.onSub, hideSub);
    uint8_t index[EW], z[EW];
    memset(index + ix(x0), 0, x1 - x0);
    memset(z + ix(x0), 0, x1 - x0);
    bool any = false;
    // a band of sprites over the whole width (haze, fog, a gradient strip): the sides mirror the
    // line's own sprite pixels, the column next to the edge first
    if(real && sidesOnly && spriteBand && y >= 0 && y < H) {
      int span = bandR - bandL;
      for(int X = x0; X < x1; X++) {
        if(X >= bandL && X < bandR) continue;
        int d = X < bandL ? bandL - 1 - X : X - bandR;   // distance past the edge
        d %= 2 * span; if(d >= span) d = 2 * span - 1 - d;
        int m = X < bandL ? bandL + d : bandR - 1 - d;
        if(!objZ[y][m] || (objIndex[y][m] >> 4) != bandPal) continue;
        index[ix(X)] = objIndex[y][m]; z[ix(X)] = objZ[y][m]; any = true;
      }
    }
    // last to first, so the sprite first in OAM order ends up on top (as on the console)
    for(int n = 127; n >= 0; n--) {
      int k = (o.firstSprite + n) & 127;
      const OamEntry& s = objects[k];
      if(!anchored[k] || (real && spriteBand)) continue;
      unsigned w, h;
      spriteSize(o, s, w, h);
      int ty = s.y;
      if(ty + (int)h > 256) ty -= 256;
      if(y < ty || y >= ty + (int)h) continue;
      int row = spriteFlipY(s, w, h, y - ty) & 255;
      unsigned tiles = w / 8;
      int placements[2] = {s.x >= 256 ? (int)s.x - 512 : (int)s.x, 0};
      int count = 1;
      if(s.x > 256 && s.x < 256 + EXT_X) placements[count++] = s.x;
      for(int p = 0; p < count; p++) {
        int sx = placements[p];
        if(sx + (int)w <= x0 || sx >= x1) continue;
        for(unsigned tx = 0; tx < tiles; tx++) {
          int left = sx + (int)(tx * 8);
          if(left + 8 <= x0 || left >= x1) continue;
          uint32_t data = spriteRow(s, tx, tiles, row);
          for(unsigned px = 0; px < 8; px++) {
            int X = left + px;
            if(X < x0 || X >= x1) continue;
            if(real && X >= 0 && X < W) continue;  // the console's own pass draws these
            unsigned c = spritePixel(data, s.flipX, px);
            if(!c) continue;
            index[ix(X)] = 128 + s.pal * 16 + c;
            z[ix(X)] = o.z[s.pri];
            any = true;
          }
        }
      }
    }
    if(!any) return;
    for(int x = x0; x < x1; x++) {
      if(!z[ix(x)]) continue;
      covered[ix(x)] = true;
      uint8_t source = index[ix(x)] < 192 ? OBJ_LOW : OBJ_HIGH;
      plot(o.win, o.main, o.sub, hideMain, hideSub, x, source, z[ix(x)], cgram(index[ix(x)]));
    }
  }

  // ---- colour math: per channel, clamped to 0-31; halving divides the result by 2
  uint16_t blend(uint16_t a, uint16_t b, bool half) const {
    uint16_t out = 0;
    for(int shift = 0; shift < 15; shift += 5) {
      int x = a >> shift & 31, y = b >> shift & 31;
      int v = io.math.subtract ? std::max(x - y, 0) : x + y;
      if(half) v >>= 1;
      out |= std::min(v, 31) << shift;
    }
    return out;
  }
  // the colour the console outputs: the main screen's front pixel, black outside the black area, with
  // colour math in the math area for sources that have it on (against the sub screen's front pixel
  // or the fixed colour). Halving is skipped where the main screen went black, and against the sub
  // screen's backdrop.
  uint16_t pixel(int x, Pixel a, Pixel b) const {
    bool shown = windowAbove[ix(x)];
    if(!shown) a.color = 0;
    if(!windowBelow[ix(x)] || !io.math.on[a.source]) return a.color;
    if(!io.math.useSub) return blend(a.color, io.math.fixed, io.math.half && shown);
    return blend(a.color, b.color, io.math.half && shown && b.source != BACKDROP);
  }

  void writeLineWords() {
    uint32_t* line = cap.lines[y];
    memset(line, 0, sizeof(cap.lines[y]));
    bool hiresOut = io.pseudoHires || hires();
    const auto& m = io.math;
    line[LineBackdrop] = cgram(0) | io.bright << 16 | io.mode << 24 | io.bg3Top << 27;
    unsigned colorFlags = m.subtract << 0 | m.half << 1 | m.useSub << 2 | m.direct << 3;
    unsigned mathMask = 0;
    for(unsigned n = 0; n < 4; n++) mathMask |= m.on[n] << n;
    mathMask |= m.on[OBJ_HIGH] << 4 | m.on[BACKDROP] << 5;
    line[LineColor] = m.fixed | colorFlags << 16 | mathMask << 24;
    unsigned mainMask = 0, subMask = 0;
    for(unsigned n = 0; n < 4; n++) mainMask |= io.bg[n].main << n, subMask |= io.bg[n].sub << n;
    mainMask |= io.obj.main << 4;
    subMask |= io.obj.sub << 4;
    line[LineEnable] = mainMask | subMask << 8 | io.blank << 16 | hiresOut << 17;
    for(unsigned n = 0; n < 4; n++) line[LineScroll + n] = (io.bg[n].scrollX & 0xffff) | (io.bg[n].scrollY & 0xffff) << 16;
    auto pair = [](int lo, int hi) { return uint32_t(uint16_t(lo)) | uint32_t(uint16_t(hi)) << 16; };
    line[LineMode7A] = pair(io.m7.a, io.m7.b);
    line[LineMode7C] = pair(io.m7.c, io.m7.d);
    line[LineMode7XY] = pair(io.m7.cx, io.m7.cy);
    line[LineMode7Ofs] = pair(io.m7.sx, io.m7.sy);
    line[LineMode7Flags] = io.m7.flipX | io.m7.flipY << 1 | (io.m7.fill & 3) << 2 | io.extbg << 4 | io.bg[0].mosaic << 5 | io.bg[1].mosaic << 6;
    for(unsigned n = 0; n < 4; n++)
      line[LineLayout] |= ((io.bg[n].mapBase >> 10 & 31) | (io.bg[n].charBase >> 12 & 7) << 5) << (8 * n);
  }

  // the backgrounds in columns [a, b); late = BG2 when EXTBG puts it after the sprites
  void backgrounds(int a, int b, bool late) {
    rx0 = a; rx1 = b;
    if(late) { if(io.extbg) renderBackground(io.bg[1], BG2); return; }
    renderBackground(io.bg[0], BG1);
    if(!io.extbg) renderBackground(io.bg[1], BG2);
    renderBackground(io.bg[2], BG3);
    renderBackground(io.bg[3], BG4);
  }

  // draws columns x0..x1 of row y: a real line's console columns (x0 = 0, x1 = W) while the frame runs,
  // its sides (sidesOnly) and the extension rows when the frame is done
  void render() {
    for(int n = 0; n < PLANES; n++) memset(&cap.ext[n][y + EXT_T][ix(x0)], 0, (x1 - x0) * 4);
    bool console = real && !sidesOnly;
    if(console) writeLineWords();
    setFlags();
    if(!io.blank) {
      // the backdrop: colour 0 on the main screen; the fixed colour on the sub screen (colour 0 in hires)
      uint16_t mainBack = cgram(0);
      uint16_t subBack = io.pseudoHires || hires() ? cgram(0) : io.math.fixed;
      for(int x = x0; x < x1; x++) {
        above[ix(x)] = {BACKDROP, 0, mainBack};
        below[ix(x)] = {BACKDROP, 0, subBack};
        covered[ix(x)] = real && x >= 0 && x < W;
      }
      extentRules();
      backgrounds(x0, x1, false);
      if(console) renderObject();
      else renderObjectExtension();
      backgrounds(x0, x1, true);
      colorArea(io.math.blackArea, windowAbove);
      colorArea(io.math.mathArea, windowBelow);
      uint32_t* out = cap.ext[5][y + EXT_T];
      for(int x = x0; x < x1; x++) {
        uint32_t flags = (!windowAbove[ix(x)] ? 1 : 0) | (windowBelow[ix(x)] ? 2 : 0) | (covered[ix(x)] ? 0 : Void);
        out[ix(x)] = pixel(x, above[ix(x)], below[ix(x)]) | above[ix(x)].source << 16 | flags << 24;
      }
    }
    if(console) for(int n = 0; n < PLANES; n++) memcpy(cap.planes[n][y], &cap.ext[n][y + EXT_T][EXT_X], W * 4);
  }
  static mapsrc::Track& mapTrack(int n);
};

inline LineRenderer line;
inline PpuRegs firstIO, lastIO;
inline PpuRegs lineIO[H];             // each real line's registers (the sides are drawn at the frame's end)
inline bool lineDone[H];
inline int mosaicStart = 0;
inline bool haveFirst = false;
inline int firstLine = 1, lastLine = 224;

// a background's featureless tile words: every pixel the same colour index, or transparent (see
// mapsrc::BlankTest); characters can change, so the answers are kept for one frame
struct LayerBlank : mapsrc::BlankTest {
  BgReg bg{};
  mutable std::unordered_map<uint16_t, bool> known;
  bool blank(uint16_t word) const override {
    auto it = known.find(word);
    if(it != known.end()) return it->second;
    bool flat = true;
    unsigned words = 8 << bg.format, planes = 2u << bg.format;
    int index = -1;
    for(unsigned part = 0; part < (bg.tile16 ? 4u : 1u) && flat; part++) {
      unsigned number = (word + (part & 1) + (part & 2 ? 16 : 0)) & 0x3ff;
      unsigned address = bg.charBase + number * words;
      for(unsigned row = 0; row < 8 && flat; row++) {
        uint8_t px[8] = {};
        for(unsigned plane = 0; plane < planes; plane += 2) {
          uint16_t w = vram((address + row + plane * 4) & 0x7fff);
          for(unsigned x = 0; x < 8; x++) px[x] |= (w >> (7 - x) & 1) << plane | (w >> (15 - x) & 1) << (plane + 1);
        }
        for(unsigned x = 0; x < 8 && flat; x++) { if(index < 0) index = px[x]; flat = px[x] == index; }
      }
    }
    known.emplace(word, flat);
    return flat;
  }
};

// the work RAM maps of BG1-BG4 (see map_source.hpp) and where the field's scroll is in map space
struct LayerMap {
  LayerBlank blank;
  mapsrc::Track track;
  bool haveScroll = false;
  unsigned rawH = 0, rawV = 0;   // the field's scroll registers this frame
  long x = 0, y = 0;             // the same, unwrapped (map space)
  bool on = false;               // extend from it this frame
  // a pattern: the video memory map stays the same while the layer scrolls over it, so it isn't
  // streamed from a bigger map; it repeats (clouds, fog, water), and wrapping it is right
  uint32_t vramHash = 0;
  long hashX = 0, hashY = 0;     // scroll when the map last changed
  bool pattern = false;
  // the layer has scrolled since its map was found: proof the map is bigger than the screen (a still
  // picture's map is only what's on screen; past it is other data)
  long foundX = 0, foundY = 0;
  bool hadSource = false, scrolled = false;
  int cover = 0;                 // share of the picture it covers (percent)
  int spread = 0;                // share of the picture's 16 x 16 cells holding any of it (percent)
  bool wraps = false;            // extends as a repeating pattern this frame
  bool onOwn = false;            // `on` before the all-or-nothing rule (debugging)
  bool big = false;              // covers much of the picture (see updateMaps)
};
inline LayerMap layerMaps[4];
inline int searchTurn = 0;
inline mapsrc::Track& LineRenderer::mapTrack(int n) { return layerMaps[n].track; }

// a visible scanline (1..visibleHeight), with the registers as they are now: its console columns
inline void captureLine(int v, int visibleHeight) {
  if(!cap.enabled || v < 1 || v >= H || v > visibleHeight) return;
  if(v == 1) {
    haveFirst = false;
    // margins for this frame
    cap.curX = cap.reqX; cap.curTop = cap.reqTop; cap.curBottom = cap.reqBottom;
    memset(lineDone, 0, sizeof lineDone);
  }
  LineRenderer& l = line;
  RawPpu raw;
  readPpu(raw);
  decodePpu(l.io, raw);
  // vertical mosaic: each line shows the first line of its block; blocks count from line 1, or from
  // the line where mosaic was turned on
  bool mosaic = l.io.bg[0].mosaic || l.io.bg[1].mosaic || l.io.bg[2].mosaic || l.io.bg[3].mosaic;
  if(v == 1 || !mosaic) mosaicStart = mosaic ? v : 0;
  else if(!mosaicStart) mosaicStart = v;
  l.io.mosaicOffset = mosaic ? (v - mosaicStart) % l.io.mosaicSize : 0;
  readOam(l.objects);
  l.y = v; l.real = true; l.sidesOnly = false; l.visible = visibleHeight;
  l.x0 = 0; l.x1 = W;
  l.top = cap.curTop; l.bottom = cap.curBottom;
  l.render();
  lineIO[v] = l.io; lineDone[v] = true;
  // extension rows take the registers of the nearest line that isn't blanked
  if(!l.io.blank) {
    if(!haveFirst) { firstIO = l.io; haveFirst = true; firstLine = v; }
    lastIO = l.io; lastLine = v;
  }
}

// A line shows the same part of a layer as the field when its scroll is within a few pixels (a ripple
// or wave the game makes per line); a band scrolled further away (a text box drawn on the layer) is a
// separate picture.
inline bool nearScroll(unsigned ax, unsigned ay, unsigned bx, unsigned by) {
  auto d = [](unsigned a, unsigned b) { int x = (int)((a - b) & 1023); return x > 512 ? 1024 - x : x; };
  return d(ax, bx) <= 16 && d(ay, by) <= 16;
}

// Lines showing the field of each layer. A band of 8 lines or more sharing one scroll far from the
// middle line's is a separate picture (a text box drawn on the layer); every other line shows the field,
// including lines whose scroll changes line by line (a ripple, or two drifting sheets of dust or rain
// that a game layers on one background by alternating two scrolls line by line).
inline bool lineField[4][H];
inline void findFieldLines() {
  int mid = (firstLine + lastLine) / 2;
  const PpuRegs& m = lineIO[mid];
  for(int n = 0; n < 4; n++) {
    unsigned mx = m.bg[n].scrollX & 1023, my = m.bg[n].scrollY & 1023;
    auto sx = [&](int y) { return lineIO[y].bg[n].scrollX & 1023; };
    auto sy = [&](int y) { return lineIO[y].bg[n].scrollY & 1023; };
    for(int y = 0; y < H;) {
      if(!lineDone[y]) { lineField[n][y++] = false; continue; }
      int end = y + 1;
      while(end < H && lineDone[end] && sx(end) == sx(y) && sy(end) == sy(y)) end++;
      bool band = end - y >= 8 && !nearScroll(sx(y), sy(y), mx, my);
      for(int k = y; k < end; k++) lineField[n][k] = !band;
      y = end;
    }
  }
}

// Follow each background's map in work RAM (see map_source.hpp): the field is the lines sharing the
// middle line's scroll for that layer.
inline void updateMaps(int visibleHeight) {
  gatherMemory();
  int mid = (firstLine + lastLine) / 2;
  if(!lineDone[mid]) return;
  const PpuRegs& m = lineIO[mid];
  findFieldLines();
  bool hires = m.mode == 5 || m.mode == 6;
  bool offsetPerTile = m.mode == 2 || m.mode == 4 || m.mode == 6;
  // how much of the picture each layer covers
  int cover[4] = {}, total = 0;
  // and how widely it's spread: a sparse pattern (dust, rain, stars) fills few pixels but reaches
  // every part of the picture
  int cells[4] = {}, cellTotal = 0;
  // (only lines showing the field at its scroll count for a layer: a text box the game draws on the
  // layer with a scroll of its own is a separate part of the picture, not more of the layer)
  for(int y = firstLine; y <= lastLine; y++) {
    bool field[4];
    for(int n = 0; n < 4; n++)
      field[n] = lineField[n][y];
    for(int x = 0; x < W; x += 2) {
      total++;
      for(int n = 0; n < 4; n++) cover[n] += field[n] && (cap.planes[n][y][x] & 0xff0000) != 0;
    }
  }
  for(int cy = firstLine; cy + 15 <= lastLine; cy += 16)
    for(int cx = 0; cx < W; cx += 16) {
      cellTotal++;
      for(int n = 0; n < 4; n++) {
        bool any = false;
        for(int y = cy; y < cy + 16 && !any; y++) {
          if(!lineField[n][y]) continue;
          for(int x = cx; x < cx + 16; x++) if(cap.planes[n][y][x] & 0xff0000) { any = true; break; }
        }
        cells[n] += any;
      }
    }
  bool allMapped = true;
  int searching = 0;
  for(int n = 0; n < 4; n++) {
    LayerMap& lm = layerMaps[n];
    const BgReg& bg = m.bg[n];
    lm.on = false;
    lm.big = false;
    if(bg.format == Affine || bg.format == Unused) { lm.haveScroll = false; continue; }
    lm.cover = total ? cover[n] * 100 / total : 0;
    lm.spread = cellTotal ? cells[n] * 100 / cellTotal : 0;
    lm.wraps = false;
    // (a translucent overlay, blended by colour math over layers that are on the main screen too,
    // doesn't count: without it the sides still show a whole scene, only without the clouds or fog on
    // top; a layer the scene shows through only by colour math does count)
    bool overlay = bg.main && m.math.on[n] && m.math.useSub && m.math.mathArea != 3;
    if(overlay) {
      bool under = false;
      for(int k = 0; k < 4; k++) under |= k != n && m.bg[k].main && m.bg[k].sub && cover[k] * 4 >= total;
      overlay = under;
    }
    bool big = total && cover[n] * 4 >= total && !overlay;
    lm.big = big;
    if(hires || offsetPerTile || m.blank) { if(big) allMapped = false; continue; }
    unsigned h = bg.scrollX & 1023, v = bg.scrollY & 1023;
    if(!lm.haveScroll) {
      lm.x = h + W > 1024 ? (long)h - 1024 : h;
      lm.y = v + visibleHeight > 1024 ? (long)v - 1024 : v;
      lm.haveScroll = true;
    } else {
      lm.x += (((int)h - (int)lm.rawH + 512) & 1023) - 512;
      lm.y += (((int)v - (int)lm.rawV + 512) & 1023) - 512;
    }
    lm.rawH = h; lm.rawV = v;
    {
      unsigned words = 1024u << !!(bg.mapSize & 1) << !!(bg.mapSize & 2);
      uint32_t hash = 2166136261u;
      for(unsigned k = 0; k < words; k++) hash = (hash ^ vram((bg.mapBase + k) & 0x7fff)) * 16777619u;
      if(hash != lm.vramHash) { lm.vramHash = hash; lm.hashX = lm.x; lm.hashY = lm.y; lm.pattern = false; }
      else if(labs(lm.x - lm.hashX) >= 32 || labs(lm.y - lm.hashY) >= 32) lm.pattern = true;
    }
    // the visible map, in map space
    int unit = 8 << bg.tile16;
    auto fdiv = [](long a, long b) { return a >= 0 ? a / b : -((-a + b - 1) / b); };
    mapsrc::Visible vis;
    vis.tx0 = (int)fdiv(lm.x, unit); vis.w = (int)fdiv(lm.x + W - 1, unit) - vis.tx0 + 1;
    vis.ty0 = (int)fdiv(lm.y + firstLine, unit); vis.h = (int)fdiv(lm.y + lastLine, unit) - vis.ty0 + 1;
    vis.tile.assign(vis.w * vis.h, 0); vis.have.assign(vis.w * vis.h, 0);
    unsigned hmask = (256u << bg.tile16 << !!(bg.mapSize & 1)) - 1;
    unsigned vmask = (256u << bg.tile16 << !!(bg.mapSize & 2)) - 1;
    line.io = m;
    for(int y = firstLine; y <= lastLine; y++) {
      const PpuRegs& r = lineIO[y];
      if(!lineDone[y] || r.blank || (r.bg[n].scrollX & 1023) != h || (r.bg[n].scrollY & 1023) != v) continue;
      for(int x = 0; x < W; x += unit) {
        long tx = fdiv(lm.x + x, unit), ty = fdiv(lm.y + y, unit);
        int i = (int)((ty - vis.ty0) * vis.w + (tx - vis.tx0));
        if(vis.have[i]) continue;
        vis.have[i] = 1;
        vis.tile[i] = line.mapEntry(bg, (h + x) & hmask, (v + y) & vmask);
      }
      // the last, partly visible tile column
      long tx = fdiv(lm.x + W - 1, unit), ty = fdiv(lm.y + y, unit);
      int i = (int)((ty - vis.ty0) * vis.w + (tx - vis.tx0));
      if(!vis.have[i]) { vis.have[i] = 1; vis.tile[i] = line.mapEntry(bg, (h + W - 1) & hmask, (v + y) & vmask); }
    }
    // searching is the costly part: one layer takes a step per frame
    bool mySearch = lm.track.searching && (searchTurn % 4) == n;
    if(lm.track.searching && !mySearch) { searching++; }
    else {
      // a layer already found, to look next to (the trusted one first)
      const mapsrc::Source* sib = nullptr;
      for(int k = 0; k < 4; k++) if(k != n && layerMaps[k].track.src.valid && (!sib || layerMaps[k].track.trusted)) sib = &layerMaps[k].track.src;
      lm.blank.bg = bg; lm.blank.known.clear();
      lm.track.blankTest = &lm.blank;
      lm.track.update(gameMem.data(), (long)gameMem.size(), vis, lm.x, lm.y, unit, sib);
    }
    if(lm.track.src.valid != lm.hadSource) { lm.hadSource = lm.track.src.valid; lm.foundX = lm.x; lm.foundY = lm.y; }
    if(lm.hadSource && (lm.x != lm.foundX || lm.y != lm.foundY)) lm.track.extends = true;
    // or video memory already holds the map past the screen's edges (games write a strip ahead of
    // the scroll) and the map in work RAM agrees with it there
    if(lm.track.trusted && !lm.track.extends) {
      int ringW = (int)hmask + 1, ringH = (int)vmask + 1;
      // per side: matched, missed
      int side[4][2] = {};
      std::vector<uint16_t> kinds[4];   // the words that matched (a blank strip proves nothing)
      auto probe = [&](int s, int x, int y) {
        long tx = fdiv(lm.x + x, unit), ty = fdiv(lm.y + y, unit);
        uint16_t word;
        if(!lm.track.tile(gameMem.data(), (long)gameMem.size(), tx, ty, word)) { side[s][1]++; return; }
        uint16_t seen = line.mapEntry(bg, (h + x) & hmask, (v + y) & vmask);
        side[s][seen == word ? 0 : 1]++;
        if(seen == word && std::find(kinds[s].begin(), kinds[s].end(), word) == kinds[s].end()) kinds[s].push_back(word);
      };
      for(int k = 1; k <= 2; k++) {
        int xr = W - 1 + k * unit, xl = -k * unit, yt = firstLine - k * unit, yb = lastLine + k * unit;
        // only where that part of the video memory map isn't also on screen (the map wraps)
        if(xr < ringW) for(int y = firstLine; y <= lastLine; y += unit) probe(0, xr, y);
        if(xl + ringW >= W) for(int y = firstLine; y <= lastLine; y += unit) probe(1, xl, y);
        if(yt + ringH > lastLine) for(int x = 0; x < W; x += unit) probe(2, x, yt);
        if(yb - ringH < firstLine) for(int x = 0; x < W; x += unit) probe(3, x, yb);
      }
      // any one side holding the map past the edge is enough: the map is bigger than the screen
      for(int k = 0; k < 4; k++) if(side[k][0] >= 12 && side[k][1] * 10 <= side[k][0] && kinds[k].size() >= 10) lm.track.extends = true;
    }
    lm.scrolled = lm.track.extends;
    // a repeating pattern big enough to be part of the scene (not a text box that happens not to
    // change): it fills a tenth of the picture, or is scattered over most of it
    bool pattern = lm.pattern && (lm.cover >= 10 || lm.spread >= 50);
    lm.wraps = pattern;
    lm.on = (lm.track.trusted && lm.scrolled) || pattern;
    lm.onOwn = lm.on;
  }
  {
    // layers of one room (maps laid out alike, scrolling together) share the proof that the map is
    // bigger than the screen: the floor may show nothing past the screen where the walls do
    for(int k = 0; k < 4; k++) {
      LayerMap& a = layerMaps[k];
      if(!a.track.src.valid || !a.track.trusted || a.track.extends) continue;
      for(int j = 0; j < 4; j++) {
        const LayerMap& b = layerMaps[j];
        if(j == k || !b.track.src.valid || !b.track.trusted || !b.track.extends || b.x != a.x || b.y != a.y) continue;
        const mapsrc::Source &sa = a.track.src, &sb = b.track.src;
        if(sa.stride != sb.stride || sa.cell != sb.cell || sa.B != sb.B) continue;
        a.track.extends = true;
        a.scrolled = true;
        a.on = true;
        a.onOwn = true;
        break;
      }
    }
    for(int n = 0; n < 4; n++) if(layerMaps[n].big && !layerMaps[n].on) allMapped = false;
  }
  {
    const mapsrc::Track* tracks[4];
    for(int n = 0; n < 4; n++) tracks[n] = &layerMaps[n].track;
    for(int n = 0; n < 4; n++) layerMaps[n].track.slot = mapsrc::rowSlot(layerMaps[n].track, tracks, 4);
    mapsrc::Track* all[4];
    for(int n = 0; n < 4; n++) all[n] = &layerMaps[n].track;
    bool together[16];
    for(int k = 0; k < 4; k++) for(int j = 0; j < 4; j++)
      together[k * 4 + j] = layerMaps[k].x == layerMaps[j].x && layerMaps[k].y == layerMaps[j].y;
    mapsrc::shareBounds(all, 4, together);
  }
  // the next searching layer gets the next turn
  for(int k = 1; k <= 4; k++) if(layerMaps[(searchTurn + k) % 4].track.searching) { searchTurn = (searchTurn + k) % 4; break; }
  if(!allMapped) for(auto& lm : layerMaps) lm.on = false;
}

// map settings for one row: a background uses its map when the row has the field's scroll
inline void mapRow(LineRenderer& l) {
  for(int n = 0; n < 4; n++) {
    const LayerMap& lm = layerMaps[n];
    // a real line continues its own scroll (lines with another scroll are a separate part of the
    // picture); extension rows continue the field (the lines next to them may be a strip the game
    // scrolls away to hide)
    bool field = !l.real || ((l.io.bg[n].scrollX & 1023) == lm.rawH && (l.io.bg[n].scrollY & 1023) == lm.rawV);
    l.mapOn[n] = lm.on && field && lm.track.trusted && lm.scrolled;
    l.wrapOn[n] = lm.on && !(lm.track.trusted && lm.scrolled) && lm.wraps;
    l.mapX[n] = lm.x; l.mapY[n] = lm.y;
  }
}

inline void captureSprites(int visibleHeight) {
  OamEntry objects[128];
  readOam(objects);
  for(unsigned n = 0; n < 128; n++) {
    const OamEntry& object = objects[n];
    Sprite& sprite = cap.sprites[n];
    unsigned w, h;
    spriteSize(line.io.obj, object, w, h);
    int x = object.x & 511;
    if(x >= 256) x -= 512;
    int y = object.y;
    if(y + (int)h > 256) y -= 256;
    bool visible = x + (int)w > 0 && x < 256 && y + (int)h > 0 && y < visibleHeight + 1;
    sprite.x = x; sprite.y = y; sprite.width = w; sprite.height = h;
    sprite.priority = object.pri; sprite.palette = object.pal;
    sprite.flags = visible | object.flipX << 1 | object.flipY << 2;
  }
}

// the visible part of the frame is done: map extension, sprite list, frame counter
inline void captureFrameEnd(int visibleHeight) {
  if(!cap.enabled) return;
  LineRenderer& l = line;
  bool extending = cap.curX || cap.curTop || cap.curBottom;
  if(haveFirst && extending) {
    updateMaps(visibleHeight);
    readOam(l.objects);
    l.visible = visibleHeight;
    l.top = cap.curTop; l.bottom = cap.curBottom;
    l.first = firstLine; l.last = lastLine;
    l.io = lastIO;
    l.findAnchors();
    // extension rows continue the field: the registers of the nearest line drawn with the field's
    // scroll (the lines at the edges may be a strip the game hides by scrolling it away or turning
    // layers off)
    // (layers that extend: from a map in work RAM, or a wrapped pattern such as fog)
    auto fieldLine = [&](int y) {
      const PpuRegs& io = lineIO[y];
      for(int n = 0; n < 4; n++) {
        const LayerMap& lm = layerMaps[n];
        if(!lm.on) continue;
        if(lm.track.trusted && ((io.bg[n].scrollX & 1023) != lm.rawH || (io.bg[n].scrollY & 1023) != lm.rawV)) return false;
        if(!lm.track.trusted && lm.wraps && !lineField[n][y]) return false;
      }
      return !io.blank;
    };
    for(int y = firstLine; y <= lastLine; y++) if(lineDone[y] && fieldLine(y)) { firstIO = lineIO[y]; break; }
    for(int y = lastLine; y >= firstLine; y--) if(lineDone[y] && fieldLine(y)) { lastIO = lineIO[y]; break; }
    const PpuRegs fieldIO = lineIO[(firstLine + lastLine) / 2];
    // bands of lines in another BG mode than the field (a sky or distant mountains above a mode 7
    // floor, a status strip): a layer that fills much of its band extends as the console would draw
    // it on a wider screen, wrapping its video memory map (with the edge columns' offsets in
    // offset-per-tile modes)
    bool bandWrap[H][4] = {};
    for(int y0 = 1; y0 <= visibleHeight && y0 < H;) {
      int mode = lineIO[y0].mode;
      int y1 = y0;
      while(y1 + 1 <= visibleHeight && y1 + 1 < H && lineDone[y1 + 1] && lineIO[y1 + 1].mode == mode) y1++;
      if(lineDone[y0] && mode != fieldIO.mode && mode != 7 && y1 - y0 + 1 >= 8) {
        for(int n = 0; n < 4; n++) {
          long fill = 0, total = 0;
          for(int y = y0; y <= y1; y++) {
            if(lineIO[y].blank) continue;
            for(int x = 0; x < W; x += 2) { total++; fill += (cap.planes[n][y][x] & 0xff0000) != 0; }
          }
          if(total && fill * 5 >= total * 2) for(int y = y0; y <= y1; y++) bandWrap[y][n] = true;
        }
      }
      y0 = y1 + 1;
    }
    // the sides of every real line
    if(cap.curX) {
      l.real = true; l.sidesOnly = true;
      for(int y = 1; y <= visibleHeight && y < H; y++) {
        if(!lineDone[y]) continue;
        l.io = lineIO[y]; l.y = y;
        mapRow(l);
        // a line where a mapped layer doesn't show the field (scrolled elsewhere for a text box,
        // turned off to hide a strip): its sides continue the field, drawn as the field's lines are
        // (layers, priorities and colour math), as if the screen were wider
        bool other = false;
        for(int n = 0; n < 4; n++) {
          const LayerMap& lm = layerMaps[n];
          other |= !l.mapOn[n] && lm.on && lm.track.trusted && lm.scrolled;
        }
        other |= !fieldLine(y);
        bool band = false;
        for(int n = 0; n < 4; n++) band |= bandWrap[y][n];
        if(band) for(int n = 0; n < 4; n++) { l.mapOn[n] = false; l.wrapOn[n] = bandWrap[y][n]; }
        else if(other) { l.io = fieldIO; mapRow(l); }
        // the columns an edge mask hides are drawn with the sides (the extension's planes only)
        int sl = 0, sr = W;
        auto strip = [&](bool used, unsigned lo, unsigned hi) {
          if(!used || !l.edgeStrip(lo, hi)) return;
          if((int)lo > sl) sl = lo;
          if((int)hi + 1 < sr) sr = hi + 1;
        };
        bool oneUsed = false, twoUsed = false;
        for(int n = 0; n < 4; n++) {
          const WinSel& wl = l.io.bg[n].win;
          if(l.mapOn[n] || l.wrapOn[n]) { oneUsed |= wl.en1 && wl.inv1; twoUsed |= wl.en2 && wl.inv2; }
        }
        oneUsed |= l.io.math.win.en1 && l.io.math.win.inv1;
        twoUsed |= l.io.math.win.en2 && l.io.math.win.inv2;
        strip(oneUsed, l.io.left1, l.io.right1);
        strip(twoUsed, l.io.left2, l.io.right2);
        // (counted between the edge masks; the band is the line's most common sprite palette)
        int spriteCols = 0, pals[16] = {};
        for(int x = sl; x < sr; x++) if(l.objZ[y][x]) { spriteCols++; pals[l.objIndex[y][x] >> 4]++; }
        l.spriteBand = sr > sl && spriteCols >= (sr - sl) * 15 / 16;
        l.bandPal = (int)(std::max_element(pals, pals + 16) - pals);
        l.bandL = sl; l.bandR = sr;
        l.x0 = -cap.curX; l.x1 = sl; l.render();
        l.x0 = sr; l.x1 = W + cap.curX; l.render();
      }
      l.sidesOnly = false; l.spriteBand = false;
    }
    // rows above the first drawn line and below the last (lines the game blanks count as outside)
    l.real = false;
    l.x0 = -cap.curX; l.x1 = W + cap.curX;
    int top = 1 - cap.curTop;
    // (next to a band line, the rows continue that line's band: a sky goes on up)
    auto bandRows = [&](int y) {
      bool band = false;
      for(int n = 0; n < 4; n++) band |= bandWrap[y][n];
      if(!band) return;
      l.io = lineIO[y]; mapRow(l);
      for(int n = 0; n < 4; n++) { l.mapOn[n] = false; l.wrapOn[n] = bandWrap[y][n]; }
    };
    l.io = firstIO; mapRow(l); bandRows(firstLine);
    if(cap.curTop && top < firstLine) for(int y = top; y < firstLine; y++) { l.y = y; l.render(); }
    l.io = lastIO; mapRow(l); bandRows(lastLine);
    int last = visibleHeight + cap.curBottom;
    if(last > H + EXT_B - 1) last = H + EXT_B - 1;
    if(cap.curBottom && last > lastLine) for(int y = lastLine + 1; y <= last; y++) { l.y = y; l.render(); }
  }
  captureSprites(visibleHeight);
  cap.doneX = cap.curX; cap.doneTop = cap.curTop; cap.doneBottom = cap.curBottom;
  cap.doneFirst = haveFirst ? firstLine : 1; cap.doneLast = haveFirst ? lastLine : visibleHeight;
  cap.visibleHeight = visibleHeight;
  cap.frame++;
  haveFirst = false;
}

inline void setExtend(int x, int top, int bottom) {
  auto clamp = [](int v, int hi) { return v < 0 ? 0 : v > hi ? hi : v; };
  cap.reqX = clamp(x, EXT_X);
  cap.reqTop = clamp(top, EXT_T);
  cap.reqBottom = clamp(bottom, EXT_B);
}

}  // namespace overscanned

// exports
#include <emscripten/emscripten.h>
extern "C" {
EMSCRIPTEN_KEEPALIVE void* hd_capture_planes() { return &overscanned::cap.planes[0][0][0]; }
EMSCRIPTEN_KEEPALIVE void* hd_capture_lines() { return &overscanned::cap.lines[0][0]; }
// video memory (64 KB) and palette (256 colours) as the frame ended, for the page's sharp mode 7
EMSCRIPTEN_KEEPALIVE void* hd_vram() { return overscanned::vramBytes(); }
EMSCRIPTEN_KEEPALIVE void* hd_cgram() { return overscanned::cgramWords(); }
EMSCRIPTEN_KEEPALIVE void* hd_capture_sprites() { return &overscanned::cap.sprites[0]; }
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_frame() { return overscanned::cap.frame; }
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_height() { return overscanned::cap.visibleHeight; }
EMSCRIPTEN_KEEPALIVE void hd_capture_enable(int on) { overscanned::cap.enabled = on != 0; }
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_sprite_size() { return sizeof(overscanned::Sprite); }
// map extension: planes are EW x EH per plane (6 planes), capture (0,0) at (EXT_X, EXT_T)
EMSCRIPTEN_KEEPALIVE void* hd_capture_ext_planes() { return &overscanned::cap.ext[0][0][0]; }
EMSCRIPTEN_KEEPALIVE void hd_capture_extend(int x, int top, int bottom) { overscanned::setExtend(x, top, bottom); }
// margins of the last finished frame: x | top << 10 | bottom << 20 (10 bits each)
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_ext_rect() { return overscanned::cap.doneX | overscanned::cap.doneTop << 10 | overscanned::cap.doneBottom << 20; }
// lines the extension rows continue from: first | last << 8 (rows outside them are extension rows)
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_ext_lines() { return overscanned::cap.doneFirst | overscanned::cap.doneLast << 8; }
// per background (4 bits each, BG1 lowest): 1 extends this frame, 2 trusted, 4 map found, 8 searching
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_map_status() {
  unsigned r = 0;
  for(int n = 0; n < 4; n++) {
    const auto& lm = overscanned::layerMaps[n];
    r |= (lm.on | lm.track.trusted << 1 | lm.track.src.valid << 2 | lm.track.searching << 3) << (n * 4);
  }
  return r;
}
// per background: percent of the picture it covers (8 bits each)
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_map_cover() {
  unsigned r = 0;
  for(int n = 0; n < 4; n++) r |= (unsigned)overscanned::layerMaps[n].cover << (n * 8);
  return r;
}
// debugging the map search: the memory searched, video memory, a background's registers (as of the last line)
EMSCRIPTEN_KEEPALIVE void* hd_dbg_mem() { overscanned::gatherMemory(); return overscanned::gameMem.data(); }
EMSCRIPTEN_KEEPALIVE unsigned hd_dbg_mem_size() { return (unsigned)overscanned::gameMem.size(); }
EMSCRIPTEN_KEEPALIVE unsigned hd_dbg_vram(unsigned a) { return overscanned::vram(a); }
EMSCRIPTEN_KEEPALIVE unsigned hd_dbg_bg(int n) { const auto& b = overscanned::lastIO.bg[n & 3]; return b.mapBase | b.mapSize << 16 | b.tile16 << 18 | overscanned::lastIO.mode << 20; }
EMSCRIPTEN_KEEPALIVE int hd_dbg_maptile(int n, int tx, int ty) { uint16_t w; return overscanned::layerMaps[n].track.tile(overscanned::gameMem.data(), (long)overscanned::gameMem.size(), tx, ty, w) ? w : -1; }
EMSCRIPTEN_KEEPALIVE int hd_dbg_pairs(int n, int across, int k, int step, int from, int to) { int kn, t; overscanned::layerMaps[n].track.pairFraction(overscanned::gameMem.data(), (long)overscanned::gameMem.size(), across, k, step, from, to, kn, t); return kn * 10000 + t; }
EMSCRIPTEN_KEEPALIVE unsigned hd_dbg_linebg(int y, int n) { const auto& io = overscanned::lineIO[y & 255]; const auto& b = io.bg[n & 3]; return b.mapBase | b.mapSize << 16 | b.tile16 << 18 | io.mode << 20 | b.main << 24 | b.sub << 25; }
EMSCRIPTEN_KEEPALIVE unsigned hd_dbg_line(int y, int n) { const auto& r = overscanned::lineIO[y & 255].bg[n & 3]; return (r.scrollX & 1023) | (r.scrollY & 1023) << 10 | (unsigned)overscanned::lineDone[y & 255] << 20 | (unsigned)overscanned::lineIO[y & 255].blank << 21; }
EMSCRIPTEN_KEEPALIVE int hd_dbg_mapinfo(int n, int k) { auto& t = overscanned::layerMaps[n].track; auto& lm = overscanned::layerMaps[n];
  long v[] = {t.src.base, t.src.stride, t.src.B, t.src.px, t.src.py, t.slot, t.centreBx, lm.x, lm.y, (long)t.defs.tables.size(), (long)t.src.learned.size(), t.src.cell, t.rx0, t.rx1, t.ry0, t.ry1, (long)t.pairs.size(), (long)lm.pattern, (long)lm.scrolled, (long)t.extends, (long)lm.cover, (long)lm.onOwn, (long)t.trusted, (long)t.src.valid, (long)lm.spread, (long)lm.wraps};
  return (int)v[k]; }
// where a map tile comes from: 0 no map/out of room/no cell, 1 seen on screen, 2 its own table entry
// (a seen value the table explains), 3 table guessed from neighbouring values, 4 no block known
EMSCRIPTEN_KEEPALIVE int hd_dbg_tilesrc(int n, int tx, int ty) {
  auto& t = overscanned::layerMaps[n & 3].track;
  const uint8_t* ram = overscanned::gameMem.data(); long size = (long)overscanned::gameMem.size();
  if(!t.src.valid) return 0;
  auto fdiv = [](long a, long b) { return a >= 0 ? a / b : -((-a + b - 1) / b); };
  long bx = fdiv(tx - t.src.px, t.src.B), by = fdiv(ty - t.src.py, t.src.B);
  if(bx < t.rx0 || bx > t.rx1 || by < t.ry0 || by > t.ry1) return 0;
  long addr = t.src.base + by * t.src.stride + bx * t.src.cell;
  if(t.slot) { long a0 = t.src.base + by * t.src.stride + t.centreBx * t.src.cell; if(addr / t.slot != a0 / t.slot) return 0; }
  unsigned v = overscanned::mapsrc::cellValue(ram, size, t.src, addr);
  if(v == ~0u) return 0;
  if(t.src.learned.count(v)) return 1;
  return t.defs.tableFor(v) >= 0 ? 3 : 4;
}
// block tables: k = 0 count, 1 agree, 2 total, 3 hiOff, 4 hiMask, 5 + 2i table i's T, 6 + 2i its P
EMSCRIPTEN_KEEPALIVE int hd_dbg_tables(int n, int k) {
  auto& t = overscanned::layerMaps[n & 3].track;
  if(k == 0) return (int)t.defs.tables.size();
  if(k == 1) return t.defs.agree;
  if(k == 2) return t.defs.total;
  if(k == 3) return (int)t.src.hiOff;
  if(k == 99) return t.defs.complete;
  if(k == 4) return (int)t.src.hiMask;
  int i = (k - 5) / 2;
  if(i >= (int)t.defs.tables.size()) return -1;
  return (int)((k - 5) % 2 ? t.defs.tables[i].P : t.defs.tables[i].T);
}
// featureless cells of a line: blank * 10000 + cells
EMSCRIPTEN_KEEPALIVE int hd_dbg_blank(int n, int across, int k, int from, int to) {
  auto& t = overscanned::layerMaps[n & 3].track; int b = 0, c = 0;
  for(int j = from; j <= to; j++) { c++; b += across ? t.blankCell(overscanned::gameMem.data(), (long)overscanned::gameMem.size(), k, j) : t.blankCell(overscanned::gameMem.data(), (long)overscanned::gameMem.size(), j, k); }
  return b * 10000 + c;
}
// layout: EXT_X | EXT_T << 8 | EXT_B << 16
EMSCRIPTEN_KEEPALIVE unsigned hd_capture_ext_layout() { return overscanned::EXT_X | overscanned::EXT_T << 10 | overscanned::EXT_B << 20; }  // 10 bits each
}
