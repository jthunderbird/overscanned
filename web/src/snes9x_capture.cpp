// overscanned: per-layer capture for the snes9x core.
//
// snes9x draws whole batches of scanlines at once with its own tile renderer, which keeps no record
// of which layer each pixel came from. Instead, the capture renderer (capture_render.hpp) re-draws
// every visible scanline into the capture planes when snes9x reaches
// it (HC_RENDER_EVENT, after that line's HDMA). This file only reads snes9x's PPU state for it.
// When the capture is on, snes9x's own frame drawing is switched off (the page only reads the planes),
// so the core draws each scanline once, not twice.

#include <cstdint>
#include <cstring>

#include "snes9x.h"
#include "memmap.h"
#include "ppu.h"
#include "apu/apu.h"
#include "apu/bapu/snes/snes.hpp"

#include "capture_render.hpp"

namespace overscanned {

uint16_t vram(unsigned address) {
  address &= 0x7fff;
  return Memory.VRAM[address << 1] | Memory.VRAM[(address << 1) + 1] << 8;
}
uint16_t cgram(unsigned index) { return PPU.CGDATA[index & 0xff] & 0x7fff; }
void* vramBytes() { return Memory.VRAM; }
void* cgramWords() { return PPU.CGDATA; }
const uint8_t* wram() { return Memory.RAM; }
const uint8_t* cartRam(unsigned& size) {
  // save RAM, which is also the SA-1's BW-RAM
  size = Memory.SRAMSize ? (1u << (Memory.SRAMSize + 3)) * 128 : 0;
  if(size > 0x40000) size = 0x40000;
  return size ? Memory.SRAM : nullptr;
}

// snes9x keeps the last byte written to every write-only register in Memory.FillRAM, and the
// double-write registers (scroll, mode 7) assembled in PPU.
void readPpu(RawPpu& raw) {
  memcpy(raw.r, Memory.FillRAM + 0x2100, sizeof raw.r);
  for(unsigned n = 0; n < 4; n++) { raw.scrollX[n] = PPU.BG[n].HOffset; raw.scrollY[n] = PPU.BG[n].VOffset; }
  raw.m7a = (int16_t)PPU.MatrixA; raw.m7b = (int16_t)PPU.MatrixB;
  raw.m7c = (int16_t)PPU.MatrixC; raw.m7d = (int16_t)PPU.MatrixD;
  raw.m7x = PPU.CentreX; raw.m7y = PPU.CentreY;
  raw.m7h = PPU.M7HOFS; raw.m7v = PPU.M7VOFS;
  raw.fixed = (PPU.FixedColourRed & 31) | (PPU.FixedColourGreen & 31) << 5 | (PPU.FixedColourBlue & 31) << 10;
  raw.blank = PPU.ForcedBlanking;
  raw.bright = PPU.Brightness & 15;
  raw.firstSprite = PPU.OAMPriorityRotation ? PPU.FirstSprite & 127 : 0;
}

// OAM: 4 bytes per sprite (x, y, tile, attributes), then 2 bits per sprite (x bit 8, size)
void readOam(OamEntry* sprites) {
  const uint8_t* oam = PPU.OAMData;
  for(unsigned n = 0; n < 128; n++) {
    OamEntry& s = sprites[n];
    const uint8_t* d = oam + n * 4;
    unsigned extra = oam[512 + n / 4] >> (n % 4 * 2);
    s.x = d[0] | (extra & 1) << 8;
    s.large = extra >> 1 & 1;
    s.y = d[1] + 1;
    s.tile = d[2];
    s.table = d[3] & 1;
    s.pal = d[3] >> 1 & 7;
    s.pri = d[3] >> 4 & 3;
    s.flipX = d[3] >> 6 & 1;
    s.flipY = d[3] >> 7 & 1;
  }
}

}  // namespace overscanned

// Hooks called from snes9x's scanline loop (cpuexec.cpp).
void overscanned_capture_line(int v) { overscanned::captureLine(v, PPU.ScreenHeight); }
void overscanned_capture_frame_end() { overscanned::captureFrameEnd(PPU.ScreenHeight); }

extern "C" EMSCRIPTEN_KEEPALIVE void hd_skip_render(int skip) { overscanned::skipFrame = skip != 0; }

// The frontend asks this before every frame whether snes9x should draw its own picture.
bool overscanned_core_video_wanted() { return !overscanned::skipFrame && !overscanned::cap.enabled; }

// debugging the sound chip link (16+: DSP registers, 0x10000+: sound RAM): 0-3 the ports the main CPU last wrote (the sound chip reads them),
// 4-7 the ports the sound chip last wrote (the main CPU reads them), 8 the sound chip's program counter
extern "C" EMSCRIPTEN_KEEPALIVE int hd_dbg_apu(int k) {
  if(k < 4) return SNES::cpu.port_read(k);
  if(k < 8) return SNES::smp.apuram[0xf4 + (k - 4)];
  if(k == 8) return SNES::smp.regs.pc;
  if(k >= 16 && k < 16 + 128) return SNES::dsp.spc_dsp.read(k - 16);   // DSP registers
  if(k >= 16 + 128 && k < 16 + 256) return SNES::dsp.spc_dsp.read_internal(k - 16 - 128);   // as the DSP uses them
  if(k >= 0x10000 && k < 0x20000) return SNES::smp.apuram[k - 0x10000];  // sound RAM
  return -1;
}
extern "C" EMSCRIPTEN_KEEPALIVE void hd_dbg_apu_set(int k, int v) {
  if(k < 4) SNES::cpu.port_write(k, v);
  else if(k < 8) SNES::smp.apuram[0xf4 + (k - 4)] = v;
  else if(k >= 16 && k < 16 + 128) SNES::dsp.spc_dsp.write(k - 16, v);
  else if(k == 1000) SNES::dsp.spc_dsp.sync_external();
}
