#!/usr/bin/env python3
"""Builds "Overscanned Demo", a small original SNES homebrew ROM used to test the diorama renderer.

Scene (mode 1):
  BG1  ground, floating brick platforms, coins, and high-priority foreground bushes (scrolls 1x)
  BG2  rolling hills and trees (scrolls 1/2x)
  BG3  clouds, translucent via color math against BG2 (scrolls 1/4x)
  OBJ  the player (d-pad left/right, B to jump) and two slimes
  HDMA a vertical sky gradient written into color 0 every 8 lines

Usage: python3 tools/make_demo_rom.py web/public/demo/side-demo.sfc
All graphics are generated here; the ROM is original and free to redistribute (MIT with the project).
"""
import struct
import sys

# --------------------------------------------------------------------------- tiny 65816 assembler

class Asm:
    def __init__(self, origin):
        self.origin = origin
        self.code = bytearray()
        self.labels = {}
        self.fixups = []  # (offset, label, kind)

    @property
    def pc(self):
        return self.origin + len(self.code)

    def label(self, name):
        self.labels[name] = self.pc

    def b(self, *bs):
        self.code += bytes(bs)

    def w(self, v):
        self.code += struct.pack('<H', v & 0xFFFF)

    def op(self, opcode, operand=None, size=0):
        self.code.append(opcode)
        if isinstance(operand, str):
            if size == 2:
                self.fixups.append((len(self.code), operand, 'abs'))
                self.w(0)
            elif size == 1:
                self.fixups.append((len(self.code), operand, 'rel'))
                self.code.append(0)
            elif size == 3:
                self.fixups.append((len(self.code), operand, 'long'))
                self.code += b'\0\0\0'
        elif size == 1:
            self.code.append(operand & 0xFF)
        elif size == 2:
            self.w(operand)
        elif size == 3:
            self.code += struct.pack('<I', operand)[:3]

    def resolve(self):
        for off, name, kind in self.fixups:
            target = self.labels[name]
            if kind == 'abs':
                struct.pack_into('<H', self.code, off, target & 0xFFFF)
            elif kind == 'long':
                self.code[off:off + 3] = struct.pack('<I', target)[:3]
            else:
                rel = target - (self.origin + off + 1)
                assert -128 <= rel <= 127, f'branch to {name} out of range'
                self.code[off] = rel & 0xFF

    # mnemonics used by the demo ------------------------------------------------
    def sei(self): self.b(0x78)
    def clc(self): self.b(0x18)
    def sec(self): self.b(0x38)
    def xce(self): self.b(0xFB)
    def rep(self, v): self.b(0xC2, v)
    def sep(self, v): self.b(0xE2, v)
    def rti(self): self.b(0x40)
    def rts(self): self.b(0x60)
    def wai(self): self.b(0xCB)
    def pha(self): self.b(0x48)
    def pla(self): self.b(0x68)
    def phx(self): self.b(0xDA)
    def plx(self): self.b(0xFA)
    def phy(self): self.b(0x5A)
    def ply(self): self.b(0x7A)
    def phb(self): self.b(0x8B)
    def plb(self): self.b(0xAB)
    def phd(self): self.b(0x0B)
    def pld(self): self.b(0x2B)
    def phk(self): self.b(0x4B)
    def php(self): self.b(0x08)
    def plp(self): self.b(0x28)
    def inx(self): self.b(0xE8)
    def iny(self): self.b(0xC8)
    def dex(self): self.b(0xCA)
    def dey(self): self.b(0x88)
    def txs(self): self.b(0x9A)
    def tax(self): self.b(0xAA)
    def tay(self): self.b(0xA8)
    def txa(self): self.b(0x8A)
    def tya(self): self.b(0x98)
    def xba(self): self.b(0xEB)
    def lsr(self): self.b(0x4A)
    def asl(self): self.b(0x0A)
    def inc_a(self): self.b(0x1A)
    def dec_a(self): self.b(0x3A)
    def lda_imm8(self, v): self.op(0xA9, v, 1)
    def lda_imm16(self, v): self.op(0xA9, v, 2)
    def ldx_imm16(self, v): self.op(0xA2, v, 2)
    def ldy_imm16(self, v): self.op(0xA0, v, 2)
    def ldx_imm8(self, v): self.op(0xA2, v, 1)
    def and_imm8(self, v): self.op(0x29, v, 1)
    def and_imm16(self, v): self.op(0x29, v, 2)
    def ora_imm8(self, v): self.op(0x09, v, 1)
    def ora_imm16(self, v): self.op(0x09, v, 2)
    def cmp_imm16(self, v): self.op(0xC9, v, 2)
    def cmp_imm8(self, v): self.op(0xC9, v, 1)
    def adc_imm16(self, v): self.op(0x69, v, 2)
    def sbc_imm16(self, v): self.op(0xE9, v, 2)
    def cpx_imm16(self, v): self.op(0xE0, v, 2)
    def lda(self, a): self.op(0xAD, a, 2)
    def ldx(self, a): self.op(0xAE, a, 2)
    def sta(self, a): self.op(0x8D, a, 2)
    def stx(self, a): self.op(0x8E, a, 2)
    def sty(self, a): self.op(0x8C, a, 2)
    def stz(self, a): self.op(0x9C, a, 2)
    def adc(self, a): self.op(0x6D, a, 2)
    def sbc(self, a): self.op(0xED, a, 2)
    def bit(self, a): self.op(0x2C, a, 2)
    def inc(self, a): self.op(0xEE, a, 2)
    def lda_x(self, a): self.op(0xBD, a, 2)
    def sta_x(self, a): self.op(0x9D, a, 2)
    def stz_x(self, a): self.op(0x9E, a, 2)
    def bne(self, l): self.op(0xD0, l, 1)
    def beq(self, l): self.op(0xF0, l, 1)
    def bpl(self, l): self.op(0x10, l, 1)
    def bmi(self, l): self.op(0x30, l, 1)
    def bcc(self, l): self.op(0x90, l, 1)
    def bcs(self, l): self.op(0xB0, l, 1)
    def bra(self, l): self.op(0x80, l, 1)
    def jmp(self, l): self.op(0x4C, l, 2)
    def jsr(self, l): self.op(0x20, l, 2)
    def jml(self, l): self.op(0x5C, l, 3)


# --------------------------------------------------------------------------- graphics

def bgr(r, g, b):
    """8-bit RGB to BGR555."""
    return (r >> 3) | (g >> 3) << 5 | (b >> 3) << 10


def tile4(rows):
    """8 strings of 8 hex digits (palette indices 0-15) -> 32 bytes of 4bpp planar tile."""
    out = bytearray(32)
    for y, row in enumerate(rows):
        for x, ch in enumerate(row):
            c = 0 if ch == '.' else int(ch, 16)
            bit = 7 - x
            for p in range(4):
                if c >> p & 1:
                    base = 0 if p < 2 else 16
                    out[base + y * 2 + (p & 1)] |= 1 << bit
    return bytes(out)


def tile2(rows):
    out = bytearray(16)
    for y, row in enumerate(rows):
        for x, ch in enumerate(row):
            c = 0 if ch == '.' else int(ch)
            bit = 7 - x
            for p in range(2):
                if c >> p & 1:
                    out[y * 2 + p] |= 1 << bit
    return bytes(out)


def split16(rows16):
    """16x16 sprite -> four 8x8 tiles in order TL, TR, BL, BR."""
    tl = [r[:8] for r in rows16[:8]]
    tr = [r[8:] for r in rows16[:8]]
    bl = [r[:8] for r in rows16[8:]]
    br = [r[8:] for r in rows16[8:]]
    return tl, tr, bl, br


EMPTY = ['........'] * 8

# BG1/BG2 tiles (4bpp, shared tile area). Palette indices are per-palette.
BG_TILES = {
    'empty': EMPTY,
    # BG1, palette 2
    'grass': ['33333333', '32333233', '22322222', '24224222', '44444444', '54454445', '44444444', '45444544'],
    'dirt': ['44444444', '45444454', '44444444', '44454444', '54444445', '44444444', '44544444', '44444454'],
    'brick': ['77777776', '7888888a', '7888888a', '6aaaaaaa', '77767777', '888a7888', '888a7888', 'aaaa6aaa'],
    'coin': ['...bb...', '..bccb..', '.bcbbcb.', '.bcbbcb.', '.bcbbcb.', '.bcbbcb.', '..bccb..', '...bb...'],
    'bush_l': ['........', '.....222', '...22333', '..233333', '.2333233', '.2332333', '23333333', '23333333'],
    'bush_r': ['........', '222.....', '33322...', '333332..', '3233332.', '3333332.', '33323332', '33333332'],
    'bush_bl': ['23333333', '22333323', '22233333', '22223333', '22222333', '.2222222', '..222222', '........'],
    'bush_br': ['33333332', '32333322', '33332222', '33322222', '33222222', '2222222.', '222222..', '........'],
    # BG2, palette 3
    'hill_top': ['....1111', '..112222', '.1222222', '12222332', '12223322', '22233222', '22222222', '22222222'],
    'hill_top_r': ['1111....', '222211..', '2222221.', '23222221', '22322221', '22222222', '22222222', '22222222'],
    'hill': ['22222222', '22232222', '22222222', '22222232', '23222222', '22222222', '22222322', '22222222'],
    'trunk': ['...55...', '...56...', '...55...', '...65...', '...55...', '...56...', '..5555..', '.555555.'],
    'leaves': ['..4444..', '.444444.', '44434444', '44444344', '44344444', '44444444', '.444444.', '..4444..'],
}
BG_ORDER = list(BG_TILES)
BG_INDEX = {name: i for i, name in enumerate(BG_ORDER)}

# BG3 cloud tiles (2bpp)
CLOUD_TILES = {
    'empty': EMPTY,
    'c_l': ['........', '.....111', '...11222', '..122222', '.1222222', '12222222', '12222222', '.1111111'],
    'c_m': ['..1111..', '11222211', '22222222', '22222222', '22222222', '22222222', '22222222', '11111111'],
    'c_r': ['........', '111.....', '22211...', '222221..', '2222221.', '22222221', '22222221', '1111111.'],
}
CLOUD_ORDER = list(CLOUD_TILES)

PLAYER = [
    '.....111111.....',
    '....12222221....',
    '...1222222221...',
    '...1333333331...',
    '..133f3333f331..',
    '..133f3333f331..',
    '..133333333331..',
    '...1333553331...',
    '....11111111....',
    '...1444444441...',
    '..144414414441..',
    '..1331444413311.',
    '...1144444411...',
    '....16611661....',
    '...1666116661...',
    '...1111..1111...',
]
SLIME = [
    '................',
    '................',
    '................',
    '................',
    '......1111......',
    '....11888811....',
    '...1888888881...',
    '..188f8888f881..',
    '..188f8888f881..',
    '.18888888888881.',
    '.18899888899881.',
    '1888888888888881',
    '1888888888888881',
    '.18888888888881.',
    '..111111111111..',
    '................',
]


def build_graphics():
    bg = b''.join(tile4(BG_TILES[n]) for n in BG_ORDER)
    clouds = b''.join(tile2(CLOUD_TILES[n]) for n in CLOUD_ORDER)
    # sprites: 16x16 objects use tiles N, N+1, N+16, N+17
    obj = bytearray(32 * 64)
    for base, art in ((0, PLAYER), (2, SLIME)):
        tl, tr, bl, br = split16(art)
        for off, t in ((0, tl), (1, tr), (16, bl), (17, br)):
            obj[(base + off) * 32:(base + off + 1) * 32] = tile4(t)
    return bg, clouds, bytes(obj)


def build_palette():
    pal = [0] * 256
    pal[0] = bgr(120, 180, 255)
    # BG3 cloud palette 1 (colors 4-7)
    pal[5] = bgr(200, 210, 235)
    pal[6] = bgr(255, 255, 255)
    # BG1 palette 2 (colors 32-47)
    bg1 = {2: (40, 140, 40), 3: (90, 200, 70), 4: (150, 95, 50), 5: (110, 70, 35),
           6: (90, 40, 30), 7: (200, 90, 60), 8: (170, 70, 45), 10: (120, 50, 35),
           11: (180, 120, 0), 12: (255, 220, 60)}
    for i, c in bg1.items():
        pal[32 + i] = bgr(*c)
    # BG2 palette 3 (colors 48-63)
    bg2 = {1: (60, 120, 110), 2: (100, 170, 140), 3: (130, 195, 160), 4: (70, 150, 90), 5: (90, 70, 50), 6: (60, 45, 35)}
    for i, c in bg2.items():
        pal[48 + i] = bgr(*c)
    # sprite palette 0 (colors 128-143)
    spr = {1: (30, 20, 30), 2: (40, 150, 150), 3: (250, 200, 160), 4: (220, 120, 40), 5: (200, 80, 80),
           6: (70, 50, 40), 8: (90, 200, 120), 9: (40, 140, 80), 15: (255, 255, 255)}
    for i, c in spr.items():
        pal[128 + i] = bgr(*c)
    return b''.join(struct.pack('<H', c) for c in pal)


def tile_entry(tile, pal=0, prio=0, hflip=0, vflip=0):
    return tile | pal << 10 | prio << 13 | hflip << 14 | vflip << 15


def build_bg1():
    """64x32 map, stored as two 32x32 screens."""
    W, H = 64, 32
    m = [[0] * W for _ in range(H)]
    T = BG_INDEX
    ground = 23
    for x in range(W):
        if 40 <= x <= 42:  # a pit
            continue
        m[ground][x] = tile_entry(T['grass'], 2)
        for y in range(ground + 1, H):
            m[y][x] = tile_entry(T['dirt'], 2)
    for x0, y0, n in ((8, 17, 5), (20, 13, 4), (30, 18, 6), (48, 15, 5), (56, 19, 3)):
        for x in range(x0, x0 + n):
            m[y0][x] = tile_entry(T['brick'], 2)
            m[y0 - 2][x] = tile_entry(T['coin'], 2)
    # foreground bushes: high priority so they draw in front of sprites
    for x0 in (4, 15, 27, 36, 52, 61):
        m[ground - 2][x0] = tile_entry(T['bush_l'], 2, 1)
        m[ground - 2][x0 + 1] = tile_entry(T['bush_r'], 2, 1)
        m[ground - 1][x0] = tile_entry(T['bush_bl'], 2, 1)
        m[ground - 1][x0 + 1] = tile_entry(T['bush_br'], 2, 1)
    out = bytearray()
    for screen in range(2):
        for y in range(32):
            for x in range(32):
                out += struct.pack('<H', m[y][screen * 32 + x])
    return bytes(out)


def build_bg2():
    T = BG_INDEX
    m = [[0] * 32 for _ in range(32)]
    heights = [20, 19, 18, 18, 17, 17, 17, 18, 19, 20, 20, 21, 21, 20, 19, 18,
               17, 16, 16, 16, 17, 18, 19, 19, 18, 18, 19, 20, 21, 21, 21, 20]
    for x, top in enumerate(heights):
        left_higher = heights[x - 1] < top
        right_higher = heights[(x + 1) % 32] < top
        tile = T['hill_top']
        if right_higher and not left_higher:
            tile = T['hill_top_r']
        m[top][x] = tile_entry(tile, 3)
        for y in range(top + 1, 32):
            m[y][x] = tile_entry(T['hill'], 3)
    for tx in (5, 18, 26):
        top = heights[tx]
        m[top - 1][tx] = tile_entry(T['trunk'], 3)
        m[top - 2][tx] = tile_entry(T['leaves'], 3)
        m[top - 3][tx] = tile_entry(T['leaves'], 3)
    return b''.join(struct.pack('<H', v) for row in m for v in row)


def build_bg3():
    C = {n: i for i, n in enumerate(CLOUD_ORDER)}
    m = [[0] * 32 for _ in range(32)]
    for x0, y0, n in ((2, 3, 4), (12, 6, 6), (22, 2, 3), (27, 8, 3)):
        m[y0][x0] = tile_entry(C['c_l'], 1)
        for x in range(1, n - 1):
            m[y0][(x0 + x) % 32] = tile_entry(C['c_m'], 1)
        m[y0][(x0 + n - 1) % 32] = tile_entry(C['c_r'], 1)
    return b''.join(struct.pack('<H', v) for row in m for v in row)


def build_hdma_sky():
    table = bytearray()
    top, bottom = (40, 90, 200), (200, 225, 255)
    for i in range(28):
        t = i / 27
        c = bgr(*(int(top[k] + (bottom[k] - top[k]) * t) for k in range(3)))
        table += bytes([8, 0, 0]) + struct.pack('<H', c)
    table.append(0)
    return bytes(table)


# --------------------------------------------------------------------------- program

# WRAM variables (direct page / bank 0 mirror)
CAMX, PY, VY, PAD, FRAME, SCRX, TMP = 0x0010, 0x0012, 0x0014, 0x0016, 0x0018, 0x001A, 0x001C
SLIME_X = (300, 430)
OAM = 0x0200  # 544-byte shadow OAM
GROUND_Y = 23 * 8 - 16 - 1  # sprite y is drawn one line lower than its value


def build_program(a, data):
    a.label('reset')
    a.sei(); a.clc(); a.xce()
    a.rep(0x38)             # 16-bit A/X/Y, binary mode
    a.ldx_imm16(0x1FFF); a.txs()
    a.lda_imm16(0x0000); a.b(0x5B)  # tcd: direct page = 0
    a.sep(0x20)             # 8-bit A
    a.lda_imm8(0x80); a.sta(0x2100)  # force blank
    a.stz(0x4200)
    # clear PPU registers $2101-$2133
    a.ldx_imm16(0x2101)
    a.label('clr_ppu')
    a.stz_x(0x0000)
    a.inx(); a.cpx_imm16(0x2134); a.bne('clr_ppu')
    # clear WRAM $0000-$1EFF
    a.ldx_imm16(0x0000)
    a.label('clr_ram')
    a.stz_x(0x0000)
    a.inx(); a.cpx_imm16(0x1F00); a.bne('clr_ram')

    def dma_vram(word_addr, src_label, size):
        a.lda_imm8(0x80); a.sta(0x2115)
        a.rep(0x20); a.lda_imm16(word_addr); a.sta(0x2116)
        a.lda_imm16(size); a.sta(0x4305)
        a.op(0xA9, src_label, 2); a.sta(0x4302)
        a.sep(0x20)
        a.lda_imm8(0x00); a.sta(0x4304)
        a.lda_imm8(0x01); a.sta(0x4300)
        a.lda_imm8(0x18); a.sta(0x4301)
        a.lda_imm8(0x01); a.sta(0x420B)

    dma_vram(0x0000, 'bg_tiles', len(data['bg_tiles']))
    dma_vram(0x2000, 'cloud_tiles', len(data['cloud_tiles']))
    dma_vram(0x4000, 'obj_tiles', len(data['obj_tiles']))
    dma_vram(0x6000, 'bg1_map', len(data['bg1_map']))
    dma_vram(0x6800, 'bg2_map', len(data['bg2_map']))
    dma_vram(0x6C00, 'bg3_map', len(data['bg3_map']))

    # palette
    a.stz(0x2121)
    a.rep(0x20)
    a.op(0xA9, 'palette', 2); a.sta(0x4302)
    a.lda_imm16(512); a.sta(0x4305)
    a.sep(0x20)
    a.stz(0x4304)
    a.stz(0x4300)
    a.lda_imm8(0x22); a.sta(0x4301)
    a.lda_imm8(0x01); a.sta(0x420B)

    # PPU setup
    a.lda_imm8(0x01); a.sta(0x2105)  # mode 1
    a.lda_imm8(0x61); a.sta(0x2107)  # BG1 map $6000, 64x32
    a.lda_imm8(0x68); a.sta(0x2108)  # BG2 map $6800
    a.lda_imm8(0x6C); a.sta(0x2109)  # BG3 map $6C00
    a.lda_imm8(0x00); a.sta(0x210B)  # BG1/BG2 tiles at $0000
    a.lda_imm8(0x02); a.sta(0x210C)  # BG3 tiles at $2000
    a.lda_imm8(0x02); a.sta(0x2101)  # OBJ tiles $4000, sizes 8/16
    a.lda_imm8(0x17); a.sta(0x212C)  # main: BG1 BG2 BG3 OBJ
    a.lda_imm8(0x02); a.sta(0x212D)  # sub: BG2
    a.lda_imm8(0x02); a.sta(0x2130)  # color math with sub screen
    a.lda_imm8(0x44); a.sta(0x2131)  # add, half, BG3
    # vertical scroll: -1 so map row 0 lands on the first visible line
    for reg in (0x210E, 0x2110, 0x2112):
        a.lda_imm8(0xFF); a.sta(reg); a.stz(reg)

    # HDMA channel 1: sky gradient into CGRAM color 0 (mode 3: $2121 x2, $2122 x2)
    a.lda_imm8(0x03); a.sta(0x4310)
    a.lda_imm8(0x21); a.sta(0x4311)
    a.rep(0x20); a.op(0xA9, 'sky_hdma', 2); a.sta(0x4312); a.sep(0x20)
    a.stz(0x4314)

    # game state
    a.rep(0x20)
    a.lda_imm16(GROUND_Y); a.sta(PY)
    a.stz(VY); a.stz(CAMX)
    a.sep(0x20)
    a.jsr('build_oam')

    a.lda_imm8(0x0F); a.sta(0x2100)  # screen on, full brightness
    a.lda_imm8(0x81); a.sta(0x4200)  # NMI + auto joypad

    a.label('main')
    a.wai()
    a.label('wait_pad')
    a.lda(0x4212); a.and_imm8(0x01); a.bne('wait_pad')
    a.rep(0x20)
    a.lda(0x4218); a.sta(PAD)
    # left/right scroll the camera
    a.lda(PAD); a.and_imm16(0x0100); a.beq('no_right')
    a.lda(CAMX); a.clc(); a.adc_imm16(2); a.sta(CAMX)
    a.label('no_right')
    a.lda(PAD); a.and_imm16(0x0200); a.beq('no_left')
    a.lda(CAMX); a.sec(); a.sbc_imm16(2); a.sta(CAMX)
    a.label('no_left')
    # jump: B starts a jump when on the ground
    a.lda(PY); a.cmp_imm16(GROUND_Y); a.bne('in_air')
    a.lda(PAD); a.and_imm16(0x8000); a.beq('physics_done')
    a.lda_imm16(0xFFF6); a.sta(VY)  # -10
    a.label('in_air')
    a.lda(PY); a.clc(); a.adc(VY); a.sta(PY)
    a.inc(VY)
    a.lda(PY); a.cmp_imm16(GROUND_Y); a.bcc('physics_done')
    a.lda_imm16(GROUND_Y); a.sta(PY); a.stz(VY)
    a.label('physics_done')
    a.inc(FRAME)
    a.sep(0x20)
    a.jsr('build_oam')
    a.jmp('main')

    # shadow OAM: sprite 0 = player, 1-2 = slimes, others hidden
    a.label('build_oam')
    a.rep(0x10)
    a.ldx_imm16(0)
    a.label('hide_loop')
    a.lda_imm8(0xF0)
    a.sta_x(OAM + 1)          # y offscreen
    a.stz_x(OAM + 0)
    a.inx(); a.inx(); a.inx(); a.inx()
    a.cpx_imm16(512); a.bne('hide_loop')
    # high table: all small/x8=0 except sprites 0-2 large
    a.ldx_imm16(0)
    a.label('hi_loop')
    a.stz_x(OAM + 512)
    a.inx(); a.cpx_imm16(32); a.bne('hi_loop')
    # player at screen x=120
    a.lda_imm8(120); a.sta(OAM + 0)
    a.lda(PY); a.sta(OAM + 1)
    a.lda_imm8(0x00); a.sta(OAM + 2)
    a.lda_imm8(0x20); a.sta(OAM + 3)   # priority 2: in front of BG1 low, behind bushes
    high = 0x2A                        # sprites 0,1,2 large (bits 1,3,5)
    for i, sx in enumerate(SLIME_X):
        n = i + 1
        a.rep(0x20)
        a.lda_imm16(sx); a.sec(); a.sbc(CAMX); a.and_imm16(0x01FF); a.sta(SCRX)
        a.sep(0x20)
        a.lda(SCRX); a.sta(OAM + n * 4 + 0)
        a.lda_imm8(GROUND_Y); a.sta(OAM + n * 4 + 1)
        a.lda_imm8(0x02); a.sta(OAM + n * 4 + 2)
        a.lda_imm8(0x20); a.sta(OAM + n * 4 + 3)
        # x bit 8 -> high table bit (n*2)
        a.lda(SCRX + 1); a.and_imm8(0x01); a.beq(f'slime{n}_lo')
        a.lda_imm8(1 << (n * 2)); a.ora_imm8(0); a.sta(TMP)
        a.bra(f'slime{n}_done')
        a.label(f'slime{n}_lo')
        a.stz(TMP)
        a.label(f'slime{n}_done')
        if n == 1:
            a.lda(TMP); a.sta(TMP + 1)
        else:
            a.lda(TMP); a.op(0x0D, TMP + 1, 2); a.sta(TMP + 1)  # ora abs
    a.lda(TMP + 1); a.ora_imm8(high); a.sta(OAM + 512)
    a.rts()

    a.label('nmi')
    a.rep(0x30); a.pha(); a.phx(); a.phy()
    a.sep(0x20)
    a.lda(0x4210)  # acknowledge NMI
    # OAM DMA
    a.stz(0x2102); a.stz(0x2103)
    a.rep(0x20)
    a.lda_imm16(OAM); a.sta(0x4302)
    a.lda_imm16(544); a.sta(0x4305)
    a.sep(0x20)
    a.stz(0x4304)
    a.stz(0x4300)
    a.lda_imm8(0x04); a.sta(0x4301)
    a.lda_imm8(0x01); a.sta(0x420B)
    # scroll: BG1 = cam, BG2 = cam/2, BG3 = cam/4 + slow drift
    a.rep(0x20)
    a.lda(CAMX); a.sta(SCRX)
    a.sep(0x20)
    a.lda(SCRX); a.sta(0x210D); a.lda(SCRX + 1); a.sta(0x210D)
    a.rep(0x20); a.lda(CAMX); a.lsr(); a.sta(SCRX); a.sep(0x20)
    a.lda(SCRX); a.sta(0x210F); a.lda(SCRX + 1); a.sta(0x210F)
    a.rep(0x20); a.lda(CAMX); a.lsr(); a.lsr(); a.sta(SCRX)
    a.lda(FRAME); a.lsr(); a.lsr(); a.lsr(); a.clc(); a.adc(SCRX); a.sta(SCRX)
    a.sep(0x20)
    a.lda(SCRX); a.sta(0x2111); a.lda(SCRX + 1); a.sta(0x2111)
    a.lda_imm8(0x02); a.sta(0x420C)  # (re)enable HDMA channel 1
    a.rep(0x30); a.ply(); a.plx(); a.pla()
    a.rti()

    a.label('irq')
    a.rti()


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else 'side-demo.sfc'
    bg, clouds, obj = build_graphics()
    data = {
        'bg_tiles': bg, 'cloud_tiles': clouds, 'obj_tiles': obj,
        'bg1_map': build_bg1(), 'bg2_map': build_bg2(), 'bg3_map': build_bg3(),
        'palette': build_palette(), 'sky_hdma': build_hdma_sky(),
    }
    a = Asm(0x8000)
    build_program(a, data)
    for name, blob in data.items():
        a.label(name)
        a.code += blob
    a.resolve()

    rom = bytearray(b'\xff' * 0x8000)
    assert len(a.code) < 0x7FB0, f'program too large: {len(a.code)}'
    rom[:len(a.code)] = a.code
    # header at $7FC0
    title = b'OVERSCANNED DEMO'.ljust(21, b' ')
    rom[0x7FC0:0x7FD5] = title
    rom[0x7FD5] = 0x20  # LoROM, slow
    rom[0x7FD6] = 0x00  # ROM only
    rom[0x7FD7] = 0x05  # 32 KB
    rom[0x7FD8] = 0x00  # no SRAM
    rom[0x7FD9] = 0x01  # North America
    rom[0x7FDA] = 0x00
    rom[0x7FDB] = 0x00
    # native vectors
    vec = lambda off, label: struct.pack_into('<H', rom, off, a.labels[label])
    for off in (0x7FE4, 0x7FE6, 0x7FE8, 0x7FEC, 0x7FEE):
        vec(off, 'irq')
    vec(0x7FEA, 'nmi')
    # emulation vectors
    for off in (0x7FF4, 0x7FF8, 0x7FFA, 0x7FFE):
        vec(off, 'irq')
    vec(0x7FFC, 'reset')
    # checksum
    rom[0x7FDC:0x7FE0] = b'\xff\xff\x00\x00'
    s = sum(rom) & 0xFFFF
    struct.pack_into('<HH', rom, 0x7FDC, s ^ 0xFFFF, s)
    with open(out, 'wb') as f:
        f.write(rom)
    print(f'wrote {out}: code+data {len(a.code)} bytes')


if __name__ == '__main__':
    main()
