// overscanned: finding a background's whole map in work RAM.
//
// The console's video memory only holds the part of a map around the screen: games write the next
// strip of tiles just before it scrolls into view, and keep the whole room in work RAM in a format of
// their own. The most common one is a grid of cells (one byte or word each) naming a block of tiles
// (1x1 or 2x2 tiles of 8x8), with a table giving each block's tile words.
//
// This finds such a grid by matching what is on screen: the visible map, cut into blocks, must equal
// cells of one work RAM grid (same cell value <=> same block everywhere on screen). The tile words of
// a block come from a table in work RAM when one can be found, else from blocks seen on screen.
#pragma once
#include <stdint.h>
#include <string.h>
#include <vector>
#include <unordered_map>
#include <unordered_set>
#include <climits>
#include <chrono>
#include <algorithm>
#include <stdlib.h>
#include <stdio.h>

namespace overscanned {
namespace mapsrc {

// The visible part of one background, in scroll space: map tile (tx, ty) is pixel (hoffset + x, voffset
// + y) >> 3 of the lines drawn with the field's scroll (not wrapped to the video memory map).
struct Visible {
  int tx0 = 0, ty0 = 0, w = 0, h = 0;      // tile rect
  std::vector<uint16_t> tile;               // w * h tile words
  std::vector<uint8_t> have;                // tile known (on a field row)
  uint16_t at(int tx, int ty) const { return tile[(ty - ty0) * w + (tx - tx0)]; }
  bool has(int tx, int ty) const {
    return tx >= tx0 && ty >= ty0 && tx < tx0 + w && ty < ty0 + h && have[(ty - ty0) * w + (tx - tx0)];
  }
};

struct Block { uint16_t t[4]; bool operator==(const Block& o) const { return !memcmp(t, o.t, sizeof t); } };

// Where a background's map lives in work RAM: cell of map block (bx, by) at base + by * stride + bx * cell.
// Block (bx, by) covers map tiles bx * B + px .. and by * B + py .. (scroll space).
struct Source {
  bool valid = false;
  int B = 2, px = 0, py = 0, cell = 1, stride = 0;
  long base = 0;
  // a cell's high bit, when the game keeps it apart: bit (hiMask) of the byte at the cell + hiOff
  long hiOff = 0;
  unsigned hiMask = 0;
  // block tile words: from a table in work RAM (table >= 0: block v at table + v * B * B * 2, words in
  // row order), else learned from the screen
  long table = -1;
  std::unordered_map<unsigned, Block> learned;
  int matched = 0;   // blocks on screen that agreed at the last check
  int misses = 0;    // checks failed in a row
};

inline unsigned readCell(const uint8_t* ram, long size, long p, int cell) {
  if(p < 0 || p + cell > size) return ~0u;
  return cell == 1 ? ram[p] : (unsigned)(ram[p] | ram[p + 1] << 8);
}

// a cell's value with its high bit (see Source::hiOff)
inline unsigned cellValue(const uint8_t* ram, long size, long p, int cell, long hiOff, unsigned hiMask) {
  unsigned v = readCell(ram, size, p, cell);
  if(v == ~0u || !hiMask) return v;
  long q = p + hiOff;
  if(q < 0 || q >= size) return ~0u;
  return ram[q] & hiMask ? v | (cell == 1 ? 0x100u : 0x10000u) : v;
}
inline unsigned cellValue(const uint8_t* ram, long size, const Source& s, long p) {
  return cellValue(ram, size, p, s.cell, s.hiOff, s.hiMask);
}

// one block's tile words from the screen (false if not all on screen)
inline bool screenBlock(const Visible& v, int B, int px, int py, int bx, int by, Block& out) {
  memset(&out, 0, sizeof out);
  for(int j = 0; j < B; j++) for(int i = 0; i < B; i++) {
    int tx = bx * B + px + i, ty = by * B + py + j;
    if(!v.has(tx, ty)) return false;
    out.t[j * B + i] = v.at(tx, ty);
  }
  return true;
}

struct Grid {
  int bx0, by0, bw, bh;
  std::vector<Block> b;
  std::vector<uint8_t> ok;
  std::vector<int> id;     // same id <=> same block
};

inline Grid makeGrid(const Visible& v, int B, int px, int py) {
  Grid g;
  auto fdiv = [](int a, int b) { return a >= 0 ? a / b : -((-a + b - 1) / b); };
  g.bx0 = fdiv(v.tx0 - px + B - 1, B); g.by0 = fdiv(v.ty0 - py + B - 1, B);
  int bx1 = fdiv(v.tx0 + v.w - px, B), by1 = fdiv(v.ty0 + v.h - py, B);
  g.bw = bx1 - g.bx0; g.bh = by1 - g.by0;
  if(g.bw <= 0 || g.bh <= 0) { g.bw = g.bh = 0; return g; }
  g.b.resize(g.bw * g.bh); g.ok.resize(g.bw * g.bh);
  for(int y = 0; y < g.bh; y++) for(int x = 0; x < g.bw; x++)
    g.ok[y * g.bw + x] = screenBlock(v, B, px, py, g.bx0 + x, g.by0 + y, g.b[y * g.bw + x]);
  g.id.assign(g.b.size(), 0);
  for(size_t i = 0; i < g.b.size(); i++) {
    g.id[i] = (int)i;
    for(size_t k = 0; k < i; k++) if(g.b[k] == g.b[i]) { g.id[i] = g.id[k]; break; }
  }
  return g;
}

struct BlockHash { size_t operator()(const Block& k) const { size_t h = 0; for(auto t : k.t) h = h * 1000003u ^ t; return h; } };

// Score a placement: blocks on screen that agree with the first block seen under the same cell value
// (ok) and those that don't (conflicts: animated tiles, a tile the game changed in video memory only).
// Stops early once conflicts pass the limit.
inline int scorePlacement(const uint8_t* ram, long size, const Grid& g, int cell, int stride, long base,
                          int limit, int& conflicts, int* distinct = nullptr,
                          std::unordered_map<unsigned, Block>* out = nullptr, long hiOff = 0, unsigned hiMask = 0) {
  // value -> first grid index with it; stamped so nothing needs clearing between calls
  static std::vector<uint32_t> stamp(1 << 17);
  static std::vector<int> first(1 << 17);
  static uint32_t gen = 0;
  static std::vector<unsigned> used;
  if(++gen == 0) { std::fill(stamp.begin(), stamp.end(), 0); gen = 1; }
  used.clear();
  int ok = 0;
  conflicts = 0;
  for(int y = 0; y < g.bh; y++) {
    long row = base + (long)(g.by0 + y) * stride + (long)g.bx0 * cell;
    for(int x = 0; x < g.bw; x++) {
      int i = y * g.bw + x;
      if(!g.ok[i]) continue;
      unsigned v = cellValue(ram, size, row + (long)x * cell, cell, hiOff, hiMask);
      if(v == ~0u || v >= (1u << 17)) conflicts++;
      else if(stamp[v] != gen) { stamp[v] = gen; first[v] = i; used.push_back(v); ok++; }
      else if(g.id[first[v]] == g.id[i]) ok++;
      else conflicts++;
      if(conflicts > limit) return ok;
    }
  }
  if(distinct) {
    std::vector<int> ids;
    for(unsigned v : used) ids.push_back(g.id[first[v]]);
    std::sort(ids.begin(), ids.end());
    *distinct = (int)(std::unique(ids.begin(), ids.end()) - ids.begin());
  }
  if(out) { out->clear(); for(unsigned v : used) out->emplace(v, g.b[first[v]]); }
  return ok;
}

// Some games keep a cell's high bit apart (a byte of flags per cell, at a fixed distance in the same
// layout): when a placement's conflicts are explained by one bit of the bytes at one distance, that
// bit is the cell's high bit. Returns the conflicts left with the best bit (or `conflicts` if none helps).
inline int refineHigh(const uint8_t* ram, long size, const Grid& g, int cell, int stride, long base,
                      int conflicts, long& hiOff, unsigned& hiMask) {
  hiOff = 0; hiMask = 0;
  if(cell != 1) return conflicts;
  // a high bit only splits a value in two, so it can only fix conflicts, not make new ones: look at
  // the cells whose value shows more than one block
  struct C { long addr; unsigned v; int id; };
  std::vector<C> cells;
  {
    std::unordered_map<unsigned, int> firstId;
    std::unordered_map<unsigned, bool> mixed;
    for(int y = 0; y < g.bh; y++) for(int x = 0; x < g.bw; x++) {
      int i = y * g.bw + x;
      if(!g.ok[i]) continue;
      long a = base + (long)(g.by0 + y) * stride + (long)(g.bx0 + x) * cell;
      unsigned v = readCell(ram, size, a, cell);
      if(v == ~0u) continue;
      cells.push_back({a, v, g.id[i]});
      auto it = firstId.find(v);
      if(it == firstId.end()) firstId[v] = g.id[i];
      else if(it->second != g.id[i]) mixed[v] = true;
    }
    std::vector<C> keep;
    for(auto& c : cells) if(mixed.count(c.v)) keep.push_back(c);
    cells.swap(keep);
  }
  int best = conflicts;
  long span = stride < 512 ? stride : 512;
  std::vector<int> firstOf(512);
  std::vector<uint8_t> seen(512);
  for(long o = -span + 1; o < span; o++) {
    if(o == 0) continue;
    for(int bit = 0; bit < 8; bit++) {
      std::fill(seen.begin(), seen.end(), 0);
      int c = 0;
      for(auto& e : cells) {
        long q = e.addr + o;
        if(q < 0 || q >= size) { c = best; break; }
        unsigned v = e.v | (ram[q] >> bit & 1) << 8;
        if(!seen[v]) { seen[v] = 1; firstOf[v] = e.id; }
        else if(firstOf[v] != e.id && ++c >= best) break;
      }
      if(c < best) { best = c; hiOff = o; hiMask = 1u << bit; }
    }
  }
  // one bit explaining a couple of conflicts may be chance: it must remove most of them
  if(hiMask && !(conflicts - best >= 3 && best * 4 <= conflicts)) { hiMask = 0; hiOff = 0; return conflicts; }
  return best;
}

// Search work RAM for the grid holding what's on screen. Candidates come from pairs of runs of 8
// blocks, one above the other, that both match exactly (same block <=> same value); their distance is
// the row stride. Each candidate is then scored over the whole screen, allowing a few conflicts.
// A grid no wider than the screen is a copy of video memory (a buffer the game streams from), not the
// room: it can't show anything past the screen, so it is skipped.
// The search is split into steps (one pair of runs each) so a running game can spread it over frames.
struct FindJob {
  static constexpr int RUN = 8;
  struct Config { int B, px, py; Grid g; int total; };
  struct Task { int config, cell, x, y; };
  std::vector<Config> configs;
  std::vector<Task> tasks;
  size_t next = 0;
  Source best;
  int bestScore = 0;

  static int runAt(const Grid& g, int x, int y, std::vector<int>& cls) {
    cls.assign(RUN, 0);
    int kinds = 0;
    for(int k = 0; k < RUN; k++) {
      if(!g.ok[y * g.bw + x + k]) return -1;
      cls[k] = k;
      for(int q = 0; q < k; q++) if(g.b[y * g.bw + x + q] == g.b[y * g.bw + x + k]) { cls[k] = q; break; }
      kinds += cls[k] == k;
    }
    return kinds;
  }

  void start(const Visible& v, int picksPerConfig = 12) {
    configs.clear(); tasks.clear(); next = 0; best = Source(); bestScore = 0;
    for(int B = 2; B >= 1; B--) for(int py = 0; py < B; py++) for(int px = 0; px < B; px++) {
      Config c{B, px, py, makeGrid(v, B, px, py), 0};
      if(c.g.bw < RUN + 2 || c.g.bh < 4) continue;
      for(auto o : c.g.ok) c.total += o;
      // the most varied pairs of runs on screen (plain ones match too much of memory)
      struct Pick { int x, y, kinds; };
      std::vector<Pick> picks;
      std::vector<int> c0, c1;
      for(int y = 0; y + 1 < c.g.bh; y++) for(int x = 0; x + RUN <= c.g.bw; x++) {
        int k0 = runAt(c.g, x, y, c0), k1 = runAt(c.g, x, y + 1, c1);
        if(k0 >= 4 && k1 >= 3) picks.push_back({x, y, k0 + k1});
      }
      std::stable_sort(picks.begin(), picks.end(), [](const Pick& a, const Pick& b) { return a.kinds > b.kinds; });
      std::vector<Pick> chosen;
      for(auto& p : picks) {
        bool near = false;
        for(auto& q : chosen) near |= abs(q.x - p.x) < RUN && abs(q.y - p.y) < 2;
        if(!near) chosen.push_back(p);
        if((int)chosen.size() >= picksPerConfig) break;
      }
      int ci = (int)configs.size();
      configs.push_back(std::move(c));
      for(int cell = 1; cell <= 2; cell++) for(auto& p : chosen) tasks.push_back({ci, cell, p.x, p.y});
    }
    // interleave so the likeliest candidates (2x2 blocks, byte cells, the best runs) come first
    std::stable_sort(tasks.begin(), tasks.end(), [](const Task& a, const Task& b) { return a.cell < b.cell; });
  }

  // finished: all tried, or a placement explaining nearly the whole screen (nothing will beat it)
  bool done() const {
    if(next >= tasks.size()) return true;
    if(best.valid) for(auto& c : configs) if(c.B == best.B && c.px == best.px && c.py == best.py) return best.matched * 100 >= c.total * 97;
    return false;
  }

  // one step; true when the search is finished
  bool step(const uint8_t* ram, long size) {
    if(done()) return true;
    const Task& t = tasks[next++];
    int refinements = 0;
    int placements = 0;
    const Config& c = configs[t.config];
    const Grid& g = c.g;
    int cell = t.cell;
    std::vector<int> c0, c1;
    runAt(g, t.x, t.y, c0); runAt(g, t.x, t.y + 1, c1);
    auto scan = [&](const std::vector<int>& cls, std::vector<long>& hits) {
      hits.clear();
      for(long off = 0; off + (long)RUN * cell <= size; off++) {
        unsigned a[RUN];
        a[0] = cell == 1 ? ram[off] : (unsigned)(ram[off] | ram[off + 1] << 8);
        bool m = true;
        for(int k = 1; k < RUN && m; k++) {
          a[k] = cell == 1 ? ram[off + k] : (unsigned)(ram[off + 2 * k] | ram[off + 2 * k + 1] << 8);
          if(cls[k] != k) m = a[k] == a[cls[k]];
          else for(int q = 0; q < k && m; q++) if(cls[q] == q && a[k] == a[q]) m = false;
        }
        if(m) { hits.push_back(off); if(hits.size() > 3000) return false; }
      }
      return true;
    };
    std::vector<long> h0, h1;
    if(!scan(c0, h0) || !scan(c1, h1)) return done();
    size_t lo = 0;
    for(long a : h0) {
      while(lo < h1.size() && h1[lo] <= a) lo++;
      for(size_t k = lo; k < h1.size() && h1[k] - a <= 2048; k++) {
        long stride = h1[k] - a;
        if(stride % cell || stride < (long)(g.bw + 2) * cell) continue;
        if(++placements > 5000) return done();   // too common a pattern to place
        long base = a - (long)(g.by0 + t.y) * stride - (long)(g.bx0 + t.x) * cell;
        int limit = c.total / 25, conflicts = 0, distinct = 0;
        long hiOff = 0;
        unsigned hiMask = 0;
        int ok = scorePlacement(ram, size, g, cell, (int)stride, base, c.total / 5, conflicts, &distinct);
        if(conflicts > c.total / 5) continue;
        // many conflicts, or a few that a high bit may explain
        if(conflicts >= 3 && refinements < 3) {
          refinements++;
          int left = refineHigh(ram, size, g, cell, (int)stride, base, conflicts, hiOff, hiMask);
          if(hiMask) ok = scorePlacement(ram, size, g, cell, (int)stride, base, 1 << 30, conflicts, &distinct, nullptr, hiOff, hiMask);
          (void)left;
        }
        if(conflicts > limit) continue;
        int score = ok - 4 * conflicts;
        if(score > bestScore && distinct >= 6) {
          bestScore = score;
          best.valid = true; best.B = c.B; best.px = c.px; best.py = c.py; best.cell = cell;
          best.stride = (int)stride; best.base = base; best.matched = ok;
          best.hiOff = hiOff; best.hiMask = hiMask;
        }
      }
    }
    return done();
  }
};

inline Source find(const uint8_t* ram, long size, const Visible& v) {
  FindJob job;
  job.start(v);
  while(!job.step(ram, size)) {}
  return job.best;
}

// A game keeps a room's layers together, in the same layout: once one background's map is found, the
// others are looked for near it (same cell size and stride, within two rows either way). This finds
// layers the search above can't anchor: plain ones (few kinds of blocks) and pictures (every block
// different, which matches anywhere).
inline Source findNear(const uint8_t* ram, long size, const Visible& v, const Source& sib) {
  Source best;
  int bestScore = 0;
  long bestDist = 0;
  auto offer = [&](int px, int py, long base, long d, int ok, int conflicts, long hiOff, unsigned hiMask) {
    int score = ok - 4 * conflicts;
    long dist = labs(d);
    // a plain layer matches in several places: the nearest wins
    if(score > bestScore || (score == bestScore && dist < bestDist)) {
      bestScore = score; bestDist = dist;
      best = Source();
      best.valid = true; best.B = sib.B; best.px = px; best.py = py; best.cell = sib.cell;
      best.stride = sib.stride; best.base = base; best.matched = ok;
      best.hiOff = hiOff; best.hiMask = hiMask;
    }
  };
  struct Cand { int px, py; long d; int ok, conflicts; };
  std::vector<Cand> retry;   // close, but with conflicts a high bit may explain
  std::vector<Grid> grids(sib.B * sib.B);
  for(int py = 0; py < sib.B; py++) for(int px = 0; px < sib.B; px++) {
    Grid& g = grids[py * sib.B + px];
    g = makeGrid(v, sib.B, px, py);
    int total = 0;
    for(auto o : g.ok) total += o;
    if(total < 16) continue;
    int limit = total / 25;
    for(long d = -2L * sib.stride; d < 2L * sib.stride; d++) {
      if(d == 0) continue;
      long base = sib.base + d;
      int conflicts = 0, distinct = 0;
      int ok = scorePlacement(ram, size, g, sib.cell, sib.stride, base, total / 5, conflicts, &distinct);
      if(conflicts > total / 5 || ok * 10 < total * 8 || distinct < 2) continue;
      if(conflicts > limit) { retry.push_back({px, py, d, ok, conflicts}); continue; }
      offer(px, py, base, d, ok, conflicts, 0, 0);
    }
  }
  std::stable_sort(retry.begin(), retry.end(), [](const Cand& a, const Cand& b) { return a.ok - a.conflicts > b.ok - b.conflicts; });
  for(size_t k = 0; k < retry.size() && k < 2; k++) {
    const Cand& c = retry[k];
    const Grid& g = grids[c.py * sib.B + c.px];
    int total = 0;
    for(auto o : g.ok) total += o;
    long base = sib.base + c.d, hiOff = 0;
    unsigned hiMask = 0;
    refineHigh(ram, size, g, sib.cell, sib.stride, base, c.conflicts, hiOff, hiMask);
    if(!hiMask) continue;
    int conflicts = 0;
    int ok = scorePlacement(ram, size, g, sib.cell, sib.stride, base, 1 << 30, conflicts, nullptr, nullptr, hiOff, hiMask);
    if(conflicts <= total / 25) offer(c.px, c.py, base, c.d, ok, conflicts, hiOff, hiMask);
  }
  return best;
}

// Block definitions: a table with each block's tile words in a row (block v at T + v * B*B*2), or one
// array per word of the block (word k of block v at T + k * P + v * 2, "planar").
//
// The table is solved from the cells seen on screen (their address in the map and the block drawn
// there): it must explain essentially every one of them, and only then are blocks never seen on screen
// taken from it (the whole room shows at once). Otherwise only blocks seen on screen are drawn (the
// room fills in as it is explored): a block is never guessed.
//
// Byte cells name up to 256 blocks; games with more keep a ninth bit apart (a byte of flags per cell at
// a fixed distance, see Source::hiOff). The table shows which cells need it (their block is at v + 256),
// and the flag bit is the one that is set on exactly those cells.
struct Table { long T, P; };   // P = 0: words in a row
struct Obs { long addr; Block b; };   // a cell seen on screen: where it is in the map, the block drawn there
struct Defs {
  std::vector<Table> tables;   // one, or two splitting the block values at `split`
  unsigned split = 0;
  bool complete = false;       // the tables explain the screen: blocks not seen come from them
  bool solved = false;         // hiOff / hiMask below come from the table (else keep the placement's)
  long hiOff = 0;
  unsigned hiMask = 0;
  int agree = 0, total = 0;
  int tableFor(unsigned v) const {
    if(!complete || tables.empty()) return -1;
    return tables.size() > 1 && v >= split ? 1 : 0;
  }
};

inline bool defAt(const uint8_t* ram, long size, Table tb, unsigned v, int words, Block& out) {
  memset(&out, 0, sizeof out);
  for(int k = 0; k < words; k++) {
    long q = tb.P ? tb.T + k * tb.P + (long)v * 2 : tb.T + ((long)v * words + k) * 2;
    if(q < 0 || q + 2 > size) return false;
    out.t[k] = (uint16_t)(ram[q] | ram[q + 1] << 8);
  }
  return true;
}
inline bool defIs(const uint8_t* ram, long size, Table tb, unsigned v, int words, const Block& want) {
  Block b;
  return defAt(ram, size, tb, v, words, b) && b == want;
}

// Tables that hold block `ref` as value v (or v + hiStep): words in a row, or planar
inline void tableCandidates(const uint8_t* ram, long size, int words, const Block& ref, unsigned v, unsigned hiStep,
                            unsigned maxValue, std::vector<Table>& out) {
  auto word = [&](long q) { return (unsigned)(ram[q] | ram[q + 1] << 8); };
  long firstHits = 0;
  for(long q = 0; q + 2 <= size; q++) firstHits += word(q) == ref.t[0];
  if(firstHits > 1500) return;   // too common a word to place a table by
  std::vector<long> second;
  if(words > 1) {
    for(long q = 0; q + 2 <= size; q++) if(word(q) == ref.t[1]) second.push_back(q);
    if(second.size() > 1500) second.clear();
  }
  long minP = 2L * (maxValue + 1);
  for(long p = 0; p + 2 <= size; p++) {
    if(word(p) != ref.t[0]) continue;
    bool m = p + words * 2 <= size;
    for(int k = 1; k < words && m; k++) m = word(p + k * 2) == ref.t[k];
    if(m) {
      out.push_back({p - (long)v * words * 2, 0});
      if(hiStep) out.push_back({p - (long)(v + hiStep) * words * 2, 0});
    }
    // one array per word: arrays don't overlap, so each holds every block value
    auto from = std::lower_bound(second.begin(), second.end(), p + minP);
    for(auto it = from; it != second.end() && *it - p <= 0x2000; ++it) {
      long P = *it - p;
      if(P & 1 || p + (words - 1) * P + 2 > size) continue;
      bool pm = true;
      for(int k = 1; k < words && pm; k++) pm = word(p + k * P) == ref.t[k];
      if(pm) {
        out.push_back({p - (long)v * 2, P});
        if(hiStep && P >= 2L * (maxValue + hiStep + 1)) out.push_back({p - (long)(v + hiStep) * 2, P});
      }
    }
  }
}

// Solve the block table (and the ninth bit of byte cells) from the cells seen on screen.
inline Defs solveDefs(const uint8_t* ram, long size, int B, int cell, const std::vector<Obs>& obs, long curHiOff, unsigned curHiMask) {
  Defs d;
  int words = B * B;
  unsigned hiStep = cell == 1 ? 256 : 0;
  d.total = (int)obs.size();
  if(obs.empty()) return d;
  std::vector<unsigned> raw(obs.size());
  unsigned maxValue = 0;
  for(size_t i = 0; i < obs.size(); i++) { raw[i] = readCell(ram, size, obs[i].addr, cell); if(raw[i] != ~0u) maxValue = std::max(maxValue, raw[i]); }
  // reference blocks: varied ones (a plain block can't place a table), distinct values
  std::vector<size_t> refs;
  {
    std::unordered_set<unsigned> used;
    for(size_t i = 0; i < obs.size() && refs.size() < 24; i++) {
      if(raw[i] == ~0u || used.count(raw[i])) continue;
      bool plain = true;
      for(int k = 1; k < words; k++) plain &= obs[i].b.t[k] == obs[i].b.t[0];
      if(plain && words > 1) continue;
      used.insert(raw[i]);
      refs.push_back(i);
    }
  }
  // candidates are scored on a sample of the cells (the best is then checked on all)
  std::vector<size_t> sample;
  for(size_t i = 0, step = std::max<size_t>(1, obs.size() / 384); i < obs.size(); i += step) sample.push_back(i);
  // score a table: cells it explains at v (lo) or v + hiStep (hi), times 2, plus 1 for each at v (of
  // two tables explaining the same cells, the one needing no ninth bit wins)
  auto score = [&](Table tb, std::vector<uint8_t>* how) {
    int n = 0;
    for(size_t j = 0, end = how ? obs.size() : sample.size(); j < end; j++) {
      size_t i = how ? j : sample[j];
      uint8_t h = 0;
      if(raw[i] != ~0u) {
        if(defIs(ram, size, tb, raw[i], words, obs[i].b)) h |= 1;
        if(hiStep && defIs(ram, size, tb, raw[i] + hiStep, words, obs[i].b)) h |= 2;
      }
      n += (h != 0) * 2 + (h & 1);
      if(how) (*how)[i] = h;
    }
    return n;
  };
  Table best{-1, 0};
  int bestN = 0, tried = 0;
  std::vector<Table> cands;
  for(size_t r : refs) {
    if(tried >= 8 || bestN * 100 >= (int)sample.size() * 3 * 99) break;
    cands.clear();
    tableCandidates(ram, size, words, obs[r].b, raw[r], hiStep, maxValue, cands);
    if(cands.empty()) continue;
    tried++;
    std::sort(cands.begin(), cands.end(), [](const Table& a, const Table& b) { return a.T != b.T ? a.T < b.T : a.P < b.P; });
    cands.erase(std::unique(cands.begin(), cands.end(), [](const Table& a, const Table& b) { return a.T == b.T && a.P == b.P; }), cands.end());
    if(cands.size() > 400) continue;
    for(auto& tb : cands) { int n = score(tb, nullptr); if(n > bestN) { bestN = n; best = tb; } }
  }
  if(bestN < (int)sample.size() || bestN < 16) return d;   // explains under half the cells
  std::vector<uint8_t> how(obs.size());
  score(best, &how);
  // the ninth bit: cells explained only at v + hiStep need it, those only at v must not have it
  int needHi = 0, needLo = 0;
  for(auto h : how) { needHi += h == 2; needLo += h == 1; }
  std::vector<unsigned> value(raw);   // the cells' block values
  if(needHi) {
    int bestAgree = -1;
    long span = 512;
    for(long o = -span; o <= span; o++) {
      if(o == 0) continue;
      for(int bit = 0; bit < 8; bit++) {
        int agree = 0, n = 0;
        for(size_t i : sample) {
          if(how[i] != 1 && how[i] != 2) continue;
          long q = obs[i].addr + o;
          if(q < 0 || q >= size) { agree = -1; break; }
          bool set = ram[q] >> bit & 1;
          n++;
          agree += set == (how[i] == 2);
        }
        if(agree > bestAgree) { bestAgree = agree; d.hiOff = o; d.hiMask = 1u << bit; }
      }
    }
    int sampled = 0;
    for(size_t i : sample) sampled += how[i] == 1 || how[i] == 2;
    // the bit must split the cells exactly (an animated cell or two aside); else there is no ninth
    // bit, and the cells only at v + 256 may belong to a second table (below)
    if(bestAgree < 0 || (sampled - bestAgree) * 50 > sampled) { d.hiOff = curHiOff; d.hiMask = curHiMask; }
    else d.solved = true;
  } else d.solved = true;   // no cell needs a ninth bit
  if(d.hiMask) for(size_t i = 0; i < obs.size(); i++) {
    if(raw[i] == ~0u) continue;
    long q = obs[i].addr + d.hiOff;
    if(q >= 0 && q < size && ram[q] & d.hiMask) value[i] = raw[i] + hiStep;
  }
  d.tables.push_back(best);
  std::vector<uint8_t> ok(obs.size());
  for(size_t i = 0; i < obs.size(); i++) ok[i] = value[i] != ~0u && defIs(ram, size, best, value[i], words, obs[i].b);
  d.agree = 0;
  for(auto o : ok) d.agree += o;
  // a second table for the rest, when the two split the block values at one point
  if(d.agree * 100 < d.total * 97) {
    size_t rest = 0;
    for(; rest < obs.size() && (ok[rest] || value[rest] == ~0u); rest++) {}
    Table second{-1, 0};
    int secondN = 0;
    for(size_t r = rest, tries = 0; r < obs.size() && tries < 6; r++) {
      if(ok[r] || value[r] == ~0u) continue;
      tries++;
      cands.clear();
      tableCandidates(ram, size, words, obs[r].b, value[r], 0, maxValue + hiStep, cands);
      if(cands.size() > 400) continue;
      for(auto& tb : cands) {
        int n = 0;
        for(size_t i = 0; i < obs.size(); i++) if(!ok[i] && value[i] != ~0u && defIs(ram, size, tb, value[i], words, obs[i].b)) n++;
        if(n > secondN) { secondN = n; second = tb; }
      }
    }
    if(secondN >= 4) {
      // values only the first table explains, and only the second: one must lie wholly below the other
      unsigned maxA = 0, minA = ~0u, maxB = 0, minB = ~0u;
      int both = 0;
      for(size_t i = 0; i < obs.size(); i++) {
        if(value[i] == ~0u) continue;
        bool a = ok[i], b = defIs(ram, size, second, value[i], words, obs[i].b);
        if(a && b) { both++; continue; }
        if(a) { maxA = std::max(maxA, value[i]); minA = std::min(minA, value[i]); }
        else if(b) { maxB = std::max(maxB, value[i]); minB = std::min(minB, value[i]); }
      }
      bool below = maxA < minB, above = maxB < minA;
      if(below || above) {
        if(above) { d.tables.insert(d.tables.begin(), second); d.split = maxB + 1; }
        else { d.tables.push_back(second); d.split = maxA + 1; }
        for(size_t i = 0; i < obs.size(); i++)
          if(!ok[i] && value[i] != ~0u && defIs(ram, size, second, value[i], words, obs[i].b)) { ok[i] = 1; d.agree++; }
      }
    }
  }
  std::unordered_set<unsigned> distinct;
  for(size_t i = 0; i < obs.size(); i++) if(ok[i]) distinct.insert(value[i]);
  d.complete = d.total >= 24 && distinct.size() >= 10 && d.agree * 100 >= d.total * 97;
  return d;
}

// the tile words of block v: as seen on screen, else from its table (only when the table is complete)
inline bool blockOf(const uint8_t* ram, long size, const Source& s, const Defs& d, unsigned v, Block& out) {
  auto it = s.learned.find(v);
  if(it != s.learned.end()) { out = it->second; return true; }
  int t = d.tableFor(v);
  if(t < 0) return false;
  return defAt(ram, size, d.tables[t], v, s.B * s.B, out);
}

// Whether a tile word is featureless (every pixel one colour, or none): supplied by the renderer, which
// knows the layer's characters. Rooms are kept apart by featureless space.
struct BlankTest { virtual bool blank(uint16_t word) const = 0; };

// Following one background from frame to frame: search (a step per frame) until its map is found,
// check it against the screen every frame, refresh the blocks seen and the tables, and drop it when the
// screen stops agreeing (a new room in another format, a menu). Trusted once its tables explain the
// blocks on screen, or once it has kept agreeing while the view moved two blocks or more (it then
// predicted tiles it hadn't seen).
struct Track {
  Source src;
  Defs defs;
  std::unordered_map<long, Block> obs;   // cells seen on screen: map address -> block drawn there
  std::unordered_set<unsigned> mixed;    // values seen showing different blocks: never drawn by value
  size_t obsSolved = 0;                  // obs.size() at the last solve
  bool trusted = false;
  long findX = 0, findY = 0;   // scroll (pixels) when found
  int fails = 0, cooldown = 0, sinceDefs = 0;
  bool searching = false;
  FindJob job;
  int unit = 8;                // tile size in pixels (8 or 16)
  long slot = 0;               // row width in bytes when known (a power of two; rows are aligned to it)
  long centreBx = 0;           // block column at the screen's centre (its row is the room's)
  // proof the map is bigger than the screen (set by the caller: the layer scrolled, or video memory
  // holds the map past the screen's edges). A still picture's map holds only what's on screen.
  bool extends = false;
  const BlankTest* blankTest = nullptr;   // set by the caller each frame
  // maps given up recently (a battle or a menu took the screen): when the screen matches one of them
  // again, it is taken back at once, with its proof
  struct Kept { Source src; Defs defs; std::unordered_set<uint64_t> pairs; std::unordered_map<long, Block> obs; };
  std::vector<Kept> kept;

  // Room bounds. The map in memory often goes on past the room: other rooms of the same map, or what
  // an earlier room left there. Neighbouring cells of a room sit next to each other in the same
  // combinations again and again (a wall above a floor, a floor beside a floor), and the screen shows
  // which. Going out from the screen a row (column) at a time, a row belongs to the room while most of
  // its cells pair with the row before as cells have been seen to pair on screen; the room ends at the
  // first row that doesn't. The pairs seen grow as the screen shows more of the room, and the bounds
  // with them.
  std::unordered_set<uint64_t> pairs;   // cell value pairs seen on screen: a << 32 | b << 1 | across
  long bx0 = LONG_MIN, bx1 = LONG_MAX, by0 = LONG_MIN, by1 = LONG_MAX;   // this layer's finding, in blocks
  long rx0 = LONG_MIN, rx1 = LONG_MAX, ry0 = LONG_MIN, ry1 = LONG_MAX;   // the room's (see shareBounds)
  int boundsAge = 0;
  bool bounded = false;                 // bounds found (nothing is drawn before)
  static uint64_t pairKey(unsigned a, unsigned b, bool across) { return (uint64_t)a << 32 | (uint64_t)b << 1 | across; }
  // a cell's value, ~0u outside the map's row (see tile)
  unsigned cellAt(const uint8_t* ram, long size, long bx, long by) const {
    long addr = src.base + by * src.stride + bx * src.cell;
    if(slot) {
      long a0 = src.base + by * src.stride + centreBx * src.cell;
      if(addr / slot != a0 / slot) return ~0u;
    }
    return cellValue(ram, size, src, addr);
  }
  // a cell whose block is featureless on this layer (false when its block isn't known)
  bool blankCell(const uint8_t* ram, long size, long bx, long by) const {
    if(!blankTest) return false;
    unsigned v = cellAt(ram, size, bx, by);
    if(v == ~0u) return true;   // past the map's row: nothing there
    Block b;
    if(!blockOf(ram, size, src, defs, v, b)) return false;
    for(int k = 0; k < src.B * src.B; k++) if(!blankTest->blank(b.t[k])) return false;
    return true;
  }
  void learnPairs(const uint8_t* ram, long size, const Grid& g) {
    if(pairs.size() > 50000) return;
    for(int y = 0; y < g.bh; y++) for(int x = 0; x < g.bw; x++) {
      if(!g.ok[y * g.bw + x]) continue;
      unsigned a = cellAt(ram, size, g.bx0 + x, g.by0 + y);
      if(a == ~0u) continue;
      if(x + 1 < g.bw && g.ok[y * g.bw + x + 1]) {
        unsigned b = cellAt(ram, size, g.bx0 + x + 1, g.by0 + y);
        if(b != ~0u) pairs.insert(pairKey(a, b, true));
      }
      if(y + 1 < g.bh && g.ok[(y + 1) * g.bw + x]) {
        unsigned b = cellAt(ram, size, g.bx0 + x, g.by0 + y + 1);
        if(b != ~0u) pairs.insert(pairKey(a, b, false));
      }
    }
  }
  // How well line k (a row, or a column if across) fits the room: of its cells' pairs with line
  // k - step and with each other along the line, the share seen before (on screen, or in `grown`).
  // With `learn`, its pairs are added to `grown`.
  void pairFraction(const uint8_t* ram, long size, bool across, long k, long step, long from, long to, int& known, int& total,
                    std::unordered_set<uint64_t>* grown = nullptr, bool learn = false) const {
    known = total = 0;
    auto cell = [&](long i, long j) { return across ? cellAt(ram, size, i, j) : cellAt(ram, size, j, i); };   // line i, place j
    auto check = [&](unsigned a, unsigned b, uint64_t key) {
      if(a == fill && b == fill) return;   // the room's plain fill says nothing (it borders anything)
      total++;
      if(pairs.count(key) || (grown && grown->count(key))) known++;
      else if(learn && grown) grown->insert(key);
    };
    for(long j = from; j <= to; j++) {
      unsigned b = cell(k, j);
      if(b == ~0u) continue;
      unsigned a = cell(k - step, j);   // pairs are kept in screen order (top to bottom, left to right)
      if(a != ~0u) check(a, b, step > 0 ? pairKey(a, b, across) : pairKey(b, a, across));
      unsigned c = j < to ? cell(k, j + 1) : ~0u;
      if(c != ~0u) check(b, c, pairKey(b, c, !across));
    }
  }
  unsigned fill = ~0u;   // the most common cell on screen (floor, sky, void): see pairFraction
  // how far the room goes from the screen's blocks, up to `reach` blocks out on each side
  void findBounds(const uint8_t* ram, long size, const Grid& g, int reach) {
    if(g.bw <= 0 || g.bh <= 0) return;
    long sx0 = g.bx0, sx1 = g.bx0 + g.bw - 1, sy0 = g.by0, sy1 = g.by0 + g.bh - 1;
    {
      std::unordered_map<unsigned, int> count;
      for(long y = sy0; y <= sy1; y++) for(long x = sx0; x <= sx1; x++) count[cellAt(ram, size, x, y)]++;
      int best = 0;
      fill = ~0u;
      for(auto& kv : count) if(kv.first != ~0u && kv.second > best) { best = kv.second; fill = kv.first; }
    }
    // Out from the screen a line at a time. A line fits when an eighth of its pairs were seen before;
    // a line that fits is learned from (the room's unseen parts repeat what is next to them), so a room
    // grows out line by line while other data, whose pairs are new, stays out. The room ends before
    // two lines in a row that don't fit (one could be a part of the room seen nowhere else).
    auto scan = [&](bool across, long start, long step, long from, long to, long& bound, long open) {
      std::unordered_set<uint64_t> grown;
      long k = start;
      int known, total;
      for(int n = 0; n < reach; n++, k += step) {
        // a featureless line (void, or a flat colour) ends the room on this layer: what lies past such
        // a gap is another room of the same map (the room's layers share their bounds, see shareBounds,
        // so the room ends where every layer is featureless)
        bool empty = blankTest != nullptr;
        for(long j = from; j <= to && empty; j++) empty = across ? blankCell(ram, size, k, j) : blankCell(ram, size, j, k);
        if(empty) { bound = k; return; }   // (the gap's first line still shows: the room's own edge)
        pairFraction(ram, size, across, k, step, from, to, known, total, &grown);
        bool fits = known * 8 >= total;   // a line of nothing but fill fits
        if(!fits) {
          int k2, t2;
          pairFraction(ram, size, across, k + step, step, from, to, k2, t2, &grown);
          if(k2 * 8 < t2) { bound = k - step; return; }
        }
        pairFraction(ram, size, across, k, step, from, to, known, total, &grown, true);
      }
      bound = open;
    };
    // rows judged over the screen's columns first, then columns over those rows, then rows again
    // over the room's columns (cells past the room's sides would count against a row)
    long top, bottom, left = sx0, right = sx1;
    for(int pass = 0; pass < 2; pass++) {
      long cx0 = left == LONG_MIN ? sx0 - reach : left, cx1 = right == LONG_MAX ? sx1 + reach : right;
      scan(false, sy0 - 1, -1, cx0, cx1, top, LONG_MIN);
      scan(false, sy1 + 1, +1, cx0, cx1, bottom, LONG_MAX);
      long ry0 = top == LONG_MIN ? sy0 - reach : top, ry1 = bottom == LONG_MAX ? sy1 + reach : bottom;
      scan(true, sx0 - 1, -1, ry0, ry1, left, LONG_MIN);
      scan(true, sx1 + 1, +1, ry0, ry1, right, LONG_MAX);
    }
    by0 = top; by1 = bottom; bx0 = left; bx1 = right;
    bounded = true;
  }

  // Proof the map is bigger than the screen without waiting for a scroll: the tables explain the
  // screen (so every block is known), and the room goes on past an edge, with blocks that show
  // something (8 or more cells in the two lines past that edge, inside the room's bounds).
  void roomProof(const uint8_t* ram, long size, const Grid& g) {
    if(extends || !defs.complete || !blankTest || g.bw <= 0) return;
    long sx0 = g.bx0, sx1 = g.bx0 + g.bw - 1, sy0 = g.by0, sy1 = g.by0 + g.bh - 1;
    auto solid = [&](long bx, long by) {
      unsigned v = cellAt(ram, size, bx, by);
      Block b;
      if(v == ~0u || !blockOf(ram, size, src, defs, v, b)) return false;
      for(int k = 0; k < src.B * src.B; k++) if(!blankTest->blank(b.t[k])) return true;
      return false;
    };
    auto side = [&](bool across, long k0, long step, long bound, long from, long to) {
      if(step < 0 ? bound > k0 + step : bound < k0 + step) return false;   // the room stops within two lines
      int n = 0;
      for(long k = k0; k != k0 + 2 * step; k += step)
        for(long j = from; j <= to; j++) n += across ? solid(k, j) : solid(j, k);
      return n >= 8;
    };
    extends = side(false, sy0 - 1, -1, by0, sx0, sx1) || side(false, sy1 + 1, 1, by1, sx0, sx1) ||
              side(true, sx0 - 1, -1, bx0, sy0, sy1) || side(true, sx1 + 1, 1, bx1, sy0, sy1);
  }

  void reset() {
    if(src.valid && trusted && extends) {
      for(size_t k = 0; k < kept.size(); k++) {
        const Source& o = kept[k].src;
        if(o.base == src.base && o.stride == src.stride && o.cell == src.cell && o.B == src.B) { kept.erase(kept.begin() + k); break; }
      }
      kept.insert(kept.begin(), {src, defs, pairs, obs});
      if(kept.size() > 6) kept.pop_back();
    }
    src = Source(); defs = Defs(); obs.clear(); mixed.clear(); obsSolved = 0; trusted = false; extends = false; fails = 0; searching = false; nearTried = -1;
    pairs.clear(); bx0 = by0 = rx0 = ry0 = LONG_MIN; bx1 = by1 = rx1 = ry1 = LONG_MAX; boundsAge = 0; bounded = false;
  }

  // a kept map that matches the screen again
  bool takeBack(const uint8_t* ram, long size, const Visible& v) {
    for(size_t k = 0; k < kept.size(); k++) {
      const Kept& c = kept[k];
      Grid g = makeGrid(v, c.src.B, c.src.px, c.src.py);
      int total = 0;
      for(auto o : g.ok) total += o;
      if(total < 16) continue;
      int conflicts = 0;
      std::unordered_map<unsigned, Block> now;
      int ok = scorePlacement(ram, size, g, c.src.cell, c.src.stride, c.src.base, total / 20, conflicts, nullptr, &now, c.src.hiOff, c.src.hiMask);
      if(conflicts > total / 20 || ok * 10 < total * 9) continue;
      // the same room: the blocks it knew are the ones on screen now
      int same = 0, differ = 0;
      for(auto& kv : now) {
        auto it = c.src.learned.find(kv.first);
        if(it == c.src.learned.end()) continue;
        if(it->second == kv.second) same++; else differ++;
      }
      Source back = c.src;
      Defs d = c.defs;
      std::unordered_set<uint64_t> keptPairs = c.pairs;
      std::unordered_map<long, Block> keptObs = c.obs;
      bool sameRoom = same >= 8 && differ * 10 <= same;
      kept.erase(kept.begin() + k);
      searching = false;
      if(sameRoom) {
        src = back; defs = d; trusted = true; extends = true; fails = 0; searching = false;
        pairs = std::move(keptPairs); obs = std::move(keptObs); obsSolved = obs.size(); boundsAge = 0;
        for(auto& kv : now) src.learned[kv.first] = kv.second;
      } else {
        // the same place in memory with another room in it: start over there
        back.learned.clear();
        adopt(ram, size, v, back);
      }
      return true;
    }
    return false;
  }

  static int distinctBlocks(const Visible& v) {
    std::unordered_map<uint16_t, int> d;
    for(size_t i = 0; i < v.tile.size(); i++) if(v.have[i]) d[v.tile[i]]++;
    return (int)d.size();
  }

  static constexpr int searchBudgetUs = 4000;   // per layer and frame while searching
  long nearTried = -1;         // sibling base last searched around (see findNear)

  void update(const uint8_t* ram, long size, const Visible& v, long scrollX, long scrollY, int tileUnit,
              const Source* sibling = nullptr) {
    if(tileUnit != unit) { reset(); unit = tileUnit; }
    if(src.valid) {
      long tx = v.tx0 + v.w / 2;
      centreBx = tx - src.px >= 0 ? (tx - src.px) / src.B : -((src.px - tx + src.B - 1) / src.B);
    }
    if(src.valid) {
      Grid g = makeGrid(v, src.B, src.px, src.py);
      int total = 0;
      for(auto o : g.ok) total += o;
      int conflicts = 0;
      std::unordered_map<unsigned, Block> now;
      scorePlacement(ram, size, g, src.cell, src.stride, src.base, total / 20, conflicts, nullptr, &now, src.hiOff, src.hiMask);
      if(total < 16 || conflicts > total / 20) {
        if(++fails >= 3) { reset(); cooldown = 30; }
        return;
      }
      fails = 0;
      // a value showing another block than before names no one block (a ninth bit not found, a cell
      // the game changed): it is not drawn by value
      for(auto& kv : now) {
        if(mixed.count(kv.first)) continue;
        auto it = src.learned.find(kv.first);
        if(it == src.learned.end()) src.learned[kv.first] = kv.second;
        else if(!(it->second == kv.second)) { src.learned.erase(it); mixed.insert(kv.first); }
      }
      observe(g);
      // solve the tables again once the screen has shown more of the room (an eighth more cells), and
      // now and then (blocks the game changes)
      if(obs.size() >= obsSolved + std::max<size_t>(16, obsSolved / 8) || ++sinceDefs > 300) solve(ram, size);
      learnPairs(ram, size, g);
      if(boundsAge-- <= 0) { findBounds(ram, size, g, 320 / (src.B * unit) + 2); boundsAge = 8; roomProof(ram, size, g); }
      if(!trusted) {
        bool tables = defs.complete;
        long step = 2L * src.B * unit;
        bool moved = labs(scrollX - findX) >= step || labs(scrollY - findY) >= step;
        trusted = tables || moved;
      }
      return;
    }
    if(!kept.empty() && takeBack(ram, size, v)) { findX = scrollX; findY = scrollY; return; }
    if(sibling && sibling->valid && sibling->base != nearTried) {
      // next to a layer already found (cheap, one frame)
      nearTried = sibling->base;
      Source s = findNear(ram, size, v, *sibling);
      if(s.valid) { searching = false; adopt(ram, size, v, s); findX = scrollX; findY = scrollY; return; }
    }
    if(cooldown > 0) { cooldown--; return; }
    if(!searching) {
      if(distinctBlocks(v) < 8) return;   // too little on screen to recognise
      job.start(v);
      findX = scrollX; findY = scrollY;
      searching = true;
      return;
    }
    // as many steps as fit in a few milliseconds (one step is one or two passes over work RAM), so a
    // room is usually found within a frame or two of appearing instead of a step per frame
    {
      auto t0 = std::chrono::steady_clock::now();
      bool finished = false;
      while(!(finished = job.step(ram, size)))
        if(std::chrono::steady_clock::now() - t0 > std::chrono::microseconds(searchBudgetUs)) break;
      if(!finished) return;
    }
    searching = false;
    if(!job.best.valid) { cooldown = 90; return; }
    adopt(ram, size, v, job.best);
  }

  void adopt(const uint8_t* ram, long size, const Visible& v, const Source& found) {
    src = found;
    Grid g = makeGrid(v, src.B, src.px, src.py);
    int conflicts = 0;
    scorePlacement(ram, size, g, src.cell, src.stride, src.base, 1 << 30, conflicts, nullptr, &src.learned, src.hiOff, src.hiMask);
    obs.clear();
    observe(g);
    solve(ram, size);
    fails = 0;
    trusted = defs.complete;
    learnPairs(ram, size, g);
    findBounds(ram, size, g, 320 / (src.B * unit) + 2);
    boundsAge = 8;
    roomProof(ram, size, g);
  }

  // remember the cells on screen: where each is in the map and the block drawn there
  void observe(const Grid& g) {
    if(obs.size() > 20000) return;
    for(int y = 0; y < g.bh; y++) for(int x = 0; x < g.bw; x++) {
      int i = y * g.bw + x;
      if(!g.ok[i]) continue;
      obs[src.base + (long)(g.by0 + y) * src.stride + (long)(g.bx0 + x) * src.cell] = g.b[i];
    }
  }

  // solve the block tables from the cells seen (see solveDefs); the blocks known by value follow the
  // cells' values with the solved ninth bit
  void solve(const uint8_t* ram, long size) {
    std::vector<Obs> list;
    list.reserve(obs.size());
    for(auto& kv : obs) list.push_back({kv.first, kv.second});
    std::sort(list.begin(), list.end(), [](const Obs& a, const Obs& b) { return a.addr < b.addr; });
    defs = solveDefs(ram, size, src.B, src.cell, list, src.hiOff, src.hiMask);
    obsSolved = obs.size();
    sinceDefs = 0;
    if(defs.solved && (defs.hiOff != src.hiOff || defs.hiMask != src.hiMask)) {
      src.hiOff = defs.hiOff; src.hiMask = defs.hiMask;
    }
    // blocks by value, from every cell seen (a value whose cells show different blocks is not known)
    src.learned.clear();
    mixed.clear();
    for(auto& o : list) {
      unsigned v = cellValue(ram, size, src, o.addr);
      if(v == ~0u || mixed.count(v)) continue;
      auto it = src.learned.find(v);
      if(it == src.learned.end()) src.learned[v] = o.b;
      else if(!(it->second == o.b)) { src.learned.erase(it); mixed.insert(v); }
    }
  }

  // tile word at scroll-space tile (tx, ty)
  bool tile(const uint8_t* ram, long size, long tx, long ty, uint16_t& word) const {
    if(!src.valid || !bounded) return false;
    auto fdiv = [](long a, long b) { return a >= 0 ? a / b : -((-a + b - 1) / b); };
    long bx = fdiv(tx - src.px, src.B), by = fdiv(ty - src.py, src.B);
    if(bx < rx0 || bx > rx1 || by < ry0 || by > ry1) return false;   // past the room
    long addr = src.base + by * src.stride + bx * src.cell;
    if(slot) {
      // stay in the row the screen is in (past it is the neighbouring layer's or other data)
      long a0 = src.base + by * src.stride + centreBx * src.cell;
      if(addr / slot != a0 / slot) return false;
    }
    unsigned v = cellValue(ram, size, src, addr);
    if(v == ~0u) return false;
    Block b;
    if(!blockOf(ram, size, src, defs, v, b)) return false;
    word = b.t[(ty - src.py - by * src.B) * src.B + (tx - src.px - bx * src.B)];
    return true;
  }
};

// Layers of one room share its bounds, reaching as far as any of them finds: layers whose maps are
// laid out alike and that scroll together (together[k * count + j], from the caller).
inline void shareBounds(Track* const* tracks, int count, const bool* together) {
  for(int k = 0; k < count; k++) {
    Track& t = *tracks[k];
    t.rx0 = t.bx0; t.rx1 = t.bx1; t.ry0 = t.by0; t.ry1 = t.by1;
    if(!t.src.valid || !t.trusted) continue;
    for(int j = 0; j < count; j++) {
      const Track& o = *tracks[j];
      if(j == k || !together[k * count + j] || !o.src.valid || !o.trusted || !o.bounded) continue;
      if(o.src.stride != t.src.stride || o.src.cell != t.src.cell || o.src.B != t.src.B || o.src.px != t.src.px || o.src.py != t.src.py) continue;
      t.rx0 = std::min(t.rx0, o.bx0); t.rx1 = std::max(t.rx1, o.bx1);
      t.ry0 = std::min(t.ry0, o.by0); t.ry1 = std::max(t.ry1, o.by1);
    }
  }
}

// Row width of a room map. Maps are arrays whose rows are usually a power of two wide, aligned to that
// size; when two layers' maps share rows (a gap smaller than the stride between their bases), each
// layer's part of the row is that gap wide.
inline long rowSlot(const Track& t, const Track* const* others, int count) {
  auto pow2 = [](long v) { return v > 0 && !(v & (v - 1)); };
  if(!t.src.valid) return 0;
  long slot = t.src.stride;
  for(int k = 0; k < count; k++) {
    const Track& o = *others[k];
    // only maps known to be right count (a wrong match elsewhere in the rows would cut them short)
    if(&o == &t || !o.trusted || !o.src.valid || o.src.stride != t.src.stride || o.src.cell != t.src.cell) continue;
    long d = labs(o.src.base - t.src.base) % t.src.stride;
    if(d > t.src.stride / 2) d = t.src.stride - d;
    if(d >= 16L * t.src.cell && d < slot) slot = d;   // a row holds at least a screen's width
  }
  return pow2(slot) ? slot : 0;
}

}  // namespace mapsrc
}  // namespace overscanned
