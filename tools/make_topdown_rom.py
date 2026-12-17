#!/usr/bin/env python3
"""Builds "OVERSCANNED VILLAGE", an original top-down SNES homebrew scene for testing the renderer.

Mode 1 with the BG3 priority bit (the usual SNES way to draw a status bar on top):
  BG2  ground: grass, flowers, a sand path and a pond
  BG1  low priority: tree trunks, house walls, fence; high priority: tree canopies and the roof
  BG3  status bar along the top (hearts and a gem), high priority
  OBJ  the player (walk with the d-pad) and two slimes

Usage: python3 tools/make_topdown_rom.py web/public/demo/village-demo.sfc
"""
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(__file__))
from make_demo_rom import Asm, bgr, tile4, tile2, split16, tile_entry, PLAYER, SLIME, EMPTY  # noqa: E402

TILES = {
    'empty': EMPTY,
    # ground (palette 2)
    'grass': ['11111111', '11121111', '11111111', '11111121', '12111111', '11111111', '11112111', '11111111'],
    'flowers': ['11111111', '11131111', '11343111', '11131111', '11111111', '11111311', '11113431', '11111311'],
    'path': ['55555555', '55565555', '55555555', '55555565', '56555555', '55555555', '55565555', '55555555'],
    'water': ['77777777', '77887777', '78777777', '77777777', '77777887', '77777777', '77887777', '77777777'],
    'shore': ['11111111', '11111111', '22222222', '77777777', '77777777', '77777777', '77777777', '77777777'],
    # objects (palette 3)
    'trunk_l': ['....1222', '...12232', '...12222', '...12322', '..112222', '.1122222', '.1111111', '........'],
    'trunk_r': ['2221....', '22221...', '23221...', '22221...', '222211..', '2222211.', '1111111.', '........'],
    'can_tl': ['.....444', '...44555', '..455545', '.4555555', '.4554555', '45555555', '45555545', '45455555'],
    'can_tr': ['444.....', '55544...', '545554..', '5555554.', '5545554.', '55555554', '54555554', '55555454'],
    'can_bl': ['45555555', '45555455', '45545555', '.4555555', '.4455545', '..445555', '...44455', '.....444'],
    'can_br': ['55555554', '55455554', '55555454', '5555554.', '5455544.', '555544..', '55444...', '444.....'],
    'wall': ['bbbbbbbb', 'abbbbbba', 'bbbbbbbb', 'bbbbbbbb', 'bbbbabbb', 'bbbbbbbb', 'bbbbbbbb', 'aaaaaaaa'],
    'window': ['bbbbbbbb', 'baaaaaab', 'ba6ee6ab', 'baeeeeab', 'ba6ee6ab', 'baaaaaab', 'bbbbbbbb', 'aaaaaaaa'],
    'door': ['baaaaaab', 'a999999a', 'a999999a', 'a999999a', 'a9999c9a', 'a999999a', 'a999999a', 'aaaaaaaa'],
    'roof': ['88888888', '87777777', '78888888', '88888888', '88888888', '87777777', '78888888', '88888888'],
    'roof_edge': ['88888888', '87777777', '78888888', '88888888', '66666666', '66666666', '........', '........'],
    'fence': ['........', '.c....c.', 'cccccccc', '.c....c.', '.c....c.', 'cccccccc', '.c....c.', '.c....c.'],
}
ORDER = list(TILES)
T = {n: i for i, n in enumerate(ORDER)}

HUD_TILES = {
    'empty': EMPTY,
    'bar': ['11111111'] * 8,
    'bar_bottom': ['11111111'] * 6 + ['33333333', '........'],
    'heart': ['11111111', '12211221', '22222222', '22222222', '12222221', '11222211', '11122111', '11111111'],
    'gem': ['11111111', '11133111', '11322311', '13222231', '11322311', '11133111', '11111111', '11111111'],
}
HUD_ORDER = list(HUD_TILES)
H = {n: i for i, n in enumerate(HUD_ORDER)}

TREES = [(2, 4), (6, 3), (11, 5), (26, 15), (28, 4), (13, 18), (24, 21), (2, 24)]
HOUSE = (18, 6, 8)  # x, y (roof top row), width
SLIMES = [(56, 150), (200, 176)]


def build_palette():
    pal = [0] * 256
    pal[0] = bgr(20, 50, 30)
    # BG3 HUD palette 0 (colors 1-3)
    pal[1] = bgr(20, 18, 30)
    pal[2] = bgr(230, 60, 70)  # heart
    pal[3] = bgr(250, 240, 210)
    # ground palette 2
    g = {1: (96, 168, 72), 2: (70, 140, 60), 3: (250, 240, 120), 4: (240, 90, 120),
         5: (214, 190, 130), 6: (190, 165, 110), 7: (60, 120, 200), 8: (140, 190, 240)}
    for i, c in g.items():
        pal[32 + i] = bgr(*c)
    # objects palette 3
    o = {1: (60, 40, 30), 2: (120, 80, 50), 3: (150, 105, 70), 4: (30, 90, 50), 5: (60, 150, 70),
         6: (90, 50, 40), 7: (150, 60, 50), 8: (190, 80, 60), 9: (110, 70, 40), 10: (150, 130, 110),
         11: (225, 210, 180), 12: (200, 170, 90), 14: (250, 230, 140)}
    for i, c in o.items():
        pal[48 + i] = bgr(*c)
    spr = {1: (30, 20, 30), 2: (40, 150, 150), 3: (250, 200, 160), 4: (220, 120, 40), 5: (200, 80, 80),
           6: (70, 50, 40), 8: (240, 120, 160), 9: (190, 70, 120), 15: (255, 255, 255)}
    for i, c in spr.items():
        pal[128 + i] = bgr(*c)
    return b''.join(struct.pack('<H', c) for c in pal)


def grid():
    return [[0] * 32 for _ in range(32)]


def build_bg2():
    m = grid()
    for y in range(32):
        for x in range(32):
            seed = (x * 7 + y * 13 + x * y) % 11
            m[y][x] = tile_entry(T['flowers'] if seed == 0 else T['grass'], 2)
    # path from the bottom to the house door
    for y in range(13, 28):
        for x in (21, 22):
            m[y][x] = tile_entry(T['path'], 2)
    for x in range(8, 23):
        m[19][x] = tile_entry(T['path'], 2)
    # pond
    for y in range(20, 26):
        for x in range(3, 10):
            m[y][x] = tile_entry(T['shore'] if y == 20 else T['water'], 2)
    return b''.join(struct.pack('<H', v) for row in m for v in row)


def build_bg1():
    m = grid()
    for tx, ty in TREES:
        m[ty][tx] = tile_entry(T['can_tl'], 3, 1)
        m[ty][tx + 1] = tile_entry(T['can_tr'], 3, 1)
        m[ty + 1][tx] = tile_entry(T['can_bl'], 3, 1)
        m[ty + 1][tx + 1] = tile_entry(T['can_br'], 3, 1)
        m[ty + 2][tx] = tile_entry(T['trunk_l'], 3)
        m[ty + 2][tx + 1] = tile_entry(T['trunk_r'], 3)
    hx, hy, hw = HOUSE
    for x in range(hx, hx + hw):
        for y in range(hy, hy + 3):
            m[y][x] = tile_entry(T['roof'], 3, 1)
        m[hy + 3][x] = tile_entry(T['roof_edge'], 3, 1)
        for y in (hy + 4, hy + 5):
            m[y][x] = tile_entry(T['wall'], 3)
    m[hy + 4][hx + 1] = tile_entry(T['window'], 3)
    m[hy + 4][hx + hw - 2] = tile_entry(T['window'], 3)
    m[hy + 4][21] = tile_entry(T['door'], 3)
    m[hy + 5][21] = tile_entry(T['door'], 3)
    for x in range(15, 29):
        if x in (21, 22):
            continue
        m[14][x] = tile_entry(T['fence'], 3)
    return b''.join(struct.pack('<H', v) for row in m for v in row)


def build_bg3():
    m = grid()
    for y in range(0, 3):
        for x in range(32):
            m[y][x] = tile_entry(H['bar_bottom' if y == 2 else 'bar'], 0, 1)
    for x in (2, 3, 4):
        m[1][x] = tile_entry(H['heart'], 0, 1)
    m[1][28] = tile_entry(H['gem'], 0, 1)
    return b''.join(struct.pack('<H', v) for row in m for v in row)


PX, PY, PAD = 0x0010, 0x0012, 0x0016
OAM = 0x0200


def build_program(a, data):
    a.label('reset')
    a.sei(); a.clc(); a.xce()
    a.rep(0x38)
    a.ldx_imm16(0x1FFF); a.txs()
    a.lda_imm16(0x0000); a.b(0x5B)
    a.sep(0x20)
    a.lda_imm8(0x80); a.sta(0x2100)
    a.stz(0x4200)
    a.ldx_imm16(0x2101)
    a.label('clr_ppu')
    a.stz_x(0x0000)
    a.inx(); a.cpx_imm16(0x2134); a.bne('clr_ppu')
    a.ldx_imm16(0x0000)
    a.label('clr_ram')
    a.stz_x(0x0000)
    a.inx(); a.cpx_imm16(0x1F00); a.bne('clr_ram')

    def dma_vram(word_addr, label, size):
        a.lda_imm8(0x80); a.sta(0x2115)
        a.rep(0x20); a.lda_imm16(word_addr); a.sta(0x2116)
        a.lda_imm16(size); a.sta(0x4305)
        a.op(0xA9, label, 2); a.sta(0x4302)
        a.sep(0x20)
        a.stz(0x4304)
        a.lda_imm8(0x01); a.sta(0x4300)
        a.lda_imm8(0x18); a.sta(0x4301)
        a.lda_imm8(0x01); a.sta(0x420B)

    dma_vram(0x0000, 'bg_tiles', len(data['bg_tiles']))
    dma_vram(0x2000, 'hud_tiles', len(data['hud_tiles']))
    dma_vram(0x4000, 'obj_tiles', len(data['obj_tiles']))
    dma_vram(0x6000, 'bg1_map', len(data['bg1_map']))
    dma_vram(0x6400, 'bg2_map', len(data['bg2_map']))
    dma_vram(0x6800, 'bg3_map', len(data['bg3_map']))

    a.stz(0x2121)
    a.rep(0x20)
    a.op(0xA9, 'palette', 2); a.sta(0x4302)
    a.lda_imm16(512); a.sta(0x4305)
    a.sep(0x20)
    a.stz(0x4304)
    a.stz(0x4300)
    a.lda_imm8(0x22); a.sta(0x4301)
    a.lda_imm8(0x01); a.sta(0x420B)

    a.lda_imm8(0x09); a.sta(0x2105)  # mode 1, BG3 priority
    a.lda_imm8(0x60); a.sta(0x2107)
    a.lda_imm8(0x64); a.sta(0x2108)
    a.lda_imm8(0x68); a.sta(0x2109)
    a.lda_imm8(0x00); a.sta(0x210B)
    a.lda_imm8(0x02); a.sta(0x210C)
    a.lda_imm8(0x02); a.sta(0x2101)
    a.lda_imm8(0x17); a.sta(0x212C)
    for reg in (0x210E, 0x2110, 0x2112):
        a.lda_imm8(0xFF); a.sta(reg); a.stz(reg)

    a.rep(0x20)
    a.lda_imm16(168); a.sta(PX)
    a.lda_imm16(150); a.sta(PY)
    a.sep(0x20)
    a.jsr('build_oam')
    a.lda_imm8(0x0F); a.sta(0x2100)
    a.lda_imm8(0x81); a.sta(0x4200)

    a.label('main')
    a.wai()
    a.label('wait_pad')
    a.lda(0x4212); a.and_imm8(0x01); a.bne('wait_pad')
    a.rep(0x20)
    a.lda(0x4218); a.sta(PAD)
    for bit, var, delta, limit, cmp_low in (
        (0x0100, PX, 1, 240, False), (0x0200, PX, -1, 0, True),
        (0x0400, PY, 1, 206, False), (0x0800, PY, -1, 22, True),
    ):
        skip = f'skip_{bit:x}'
        a.lda(PAD); a.and_imm16(bit); a.beq(skip)
        a.lda(var); a.cmp_imm16(limit); a.beq(skip)
        a.lda(var); a.clc(); a.adc_imm16(delta & 0xFFFF); a.sta(var)
        a.label(skip)
    a.sep(0x20)
    a.jsr('build_oam')
    a.jmp('main')

    a.label('build_oam')
    a.rep(0x10)
    a.ldx_imm16(0)
    a.label('hide_loop')
    a.lda_imm8(0xF0); a.sta_x(OAM + 1)
    a.stz_x(OAM + 0)
    a.inx(); a.inx(); a.inx(); a.inx()
    a.cpx_imm16(512); a.bne('hide_loop')
    a.ldx_imm16(0)
    a.label('hi_loop')
    a.stz_x(OAM + 512)
    a.inx(); a.cpx_imm16(32); a.bne('hi_loop')
    a.lda(PX); a.sta(OAM + 0)
    a.lda(PY); a.sta(OAM + 1)
    a.lda_imm8(0x00); a.sta(OAM + 2)
    a.lda_imm8(0x20); a.sta(OAM + 3)
    for i, (sx, sy) in enumerate(SLIMES):
        n = i + 1
        a.lda_imm8(sx); a.sta(OAM + n * 4 + 0)
        a.lda_imm8(sy); a.sta(OAM + n * 4 + 1)
        a.lda_imm8(0x02); a.sta(OAM + n * 4 + 2)
        a.lda_imm8(0x20); a.sta(OAM + n * 4 + 3)
    a.lda_imm8(0x2A); a.sta(OAM + 512)  # sprites 0-2 large
    a.rts()

    a.label('nmi')
    a.rep(0x30); a.pha(); a.phx(); a.phy()
    a.sep(0x20)
    a.lda(0x4210)
    a.stz(0x2102); a.stz(0x2103)
    a.rep(0x20)
    a.lda_imm16(OAM); a.sta(0x4302)
    a.lda_imm16(544); a.sta(0x4305)
    a.sep(0x20)
    a.stz(0x4304)
    a.stz(0x4300)
    a.lda_imm8(0x04); a.sta(0x4301)
    a.lda_imm8(0x01); a.sta(0x420B)
    a.rep(0x30); a.ply(); a.plx(); a.pla()
    a.rti()
    a.label('irq')
    a.rti()


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else 'village-demo.sfc'
    obj = bytearray(32 * 64)
    for base, art in ((0, PLAYER), (2, SLIME)):
        tl, tr, bl, br = split16(art)
        for off, t in ((0, tl), (1, tr), (16, bl), (17, br)):
            obj[(base + off) * 32:(base + off + 1) * 32] = tile4(t)
    data = {
        'bg_tiles': b''.join(tile4(TILES[n]) for n in ORDER),
        'hud_tiles': b''.join(tile2(HUD_TILES[n]) for n in HUD_ORDER),
        'obj_tiles': bytes(obj),
        'bg1_map': build_bg1(), 'bg2_map': build_bg2(), 'bg3_map': build_bg3(),
        'palette': build_palette(),
    }
    a = Asm(0x8000)
    build_program(a, data)
    for name, blob in data.items():
        a.label(name)
        a.code += blob
    a.resolve()
    rom = bytearray(b'\xff' * 0x8000)
    assert len(a.code) < 0x7FB0
    rom[:len(a.code)] = a.code
    rom[0x7FC0:0x7FD5] = b'OVERSCANNED VILLAGE'.ljust(21, b' ')
    rom[0x7FD5:0x7FDC] = bytes([0x20, 0x00, 0x05, 0x00, 0x01, 0x00, 0x00])
    vec = lambda off, label: struct.pack_into('<H', rom, off, a.labels[label])
    for off in (0x7FE4, 0x7FE6, 0x7FE8, 0x7FEC, 0x7FEE, 0x7FF4, 0x7FF8, 0x7FFA, 0x7FFE):
        vec(off, 'irq')
    vec(0x7FEA, 'nmi')
    vec(0x7FFC, 'reset')
    rom[0x7FDC:0x7FE0] = b'\xff\xff\x00\x00'
    s = sum(rom) & 0xFFFF
    struct.pack_into('<HH', rom, 0x7FDC, s ^ 0xFFFF, s)
    with open(out, 'wb') as f:
        f.write(rom)
    print(f'wrote {out}: code+data {len(a.code)} bytes')


if __name__ == '__main__':
    main()
