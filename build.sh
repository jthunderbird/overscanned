#!/usr/bin/env bash
# Builds the snes9x libretro core + web frontend to WebAssembly (web/public/core/snes9x.{js,wasm}).
# Usage: ./build.sh            (release)
#        DEBUG=1 ./build.sh    (debug build with assertions)
#        FORCE=1 ./build.sh    (rebuild every object)
# Requires the Emscripten SDK on PATH, or run inside the emscripten/emsdk Docker image:
#   docker run --rm -u $(id -u):$(id -g) -v $PWD:/src -w /src emscripten/emsdk:latest bash ./build.sh
# Note: snes9x is under its own non-commercial licence (core/snes9x/LICENSE).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
CORE="$ROOT/core/snes9x"
OBJ="${OBJ:-$ROOT/build/obj}"
OUT="${OUT:-$ROOT/web/public/core}"
mkdir -p "$OBJ" "$OUT"

if [[ "${DEBUG:-0}" == "1" ]]; then
  OPT="-O1 -g"; LINKOPT="-O1 -g -sASSERTIONS=2"
else
  OPT="-O3"; LINKOPT="-O3"
fi

# The source list comes from the core's own makefile.
LISTS="$(cd "$ROOT" && printf 'CORE_DIR=core/snes9x\ninclude core/snes9x/libretro/Makefile.common\nall:\n\t@echo $(SOURCES_C)\n\t@echo $(SOURCES_CXX)\n' | make -s -f - all)"
SOURCES_C="$(sed -n 1p <<< "$LISTS")"
SOURCES_CXX="$(sed -n 2p <<< "$LISTS")"

COMMON=(
  $OPT
  -I"$CORE/libretro" -I"$CORE/libretro/libretro-common/include" -I"$CORE" -I"$CORE/apu" -I"$CORE/apu/bapu"
  -D__LIBRETRO__ -DALLOW_CPU_OVERCLOCK -DSKIP_STDIO_REDEFINES -DHAVE_STRINGS_H -DNDEBUG
  -fno-strict-aliasing -fomit-frame-pointer -Wno-everything ${CFLAGS_EXTRA:-}
)
CXX_FLAGS=("${COMMON[@]}" -std=c++17 -fno-rtti -fno-exceptions)
C_FLAGS=("${COMMON[@]}" -std=gnu11)

compile() {  # kind src
  local kind="$1" src="$2"
  local name; name="$(echo "${src#$ROOT/}" | tr '/' '_')"
  local out="$OBJ/${name%.*}.o"
  if [[ -f "$out" && "$out" -nt "$src" && -z "${FORCE:-}" ]] && \
     [[ -z "$(find "$CORE" -maxdepth 1 -name '*.h' -newer "$out" -print -quit)$(find "$ROOT/web/src" -newer "$out" -print -quit)" ]]; then return 0; fi
  case "$kind" in
    cxx) em++ "${CXX_FLAGS[@]}" -c "$src" -o "$out" || return 1 ;;
    c)   emcc "${C_FLAGS[@]}" -c "$src" -o "$out" || return 1 ;;
  esac
  echo "  built ${src#$ROOT/}"
}
export -f compile

JOBS=()
for s in $SOURCES_C; do JOBS+=("c $ROOT/$s"); done
for s in $SOURCES_CXX; do JOBS+=("cxx $ROOT/$s"); done
JOBS+=("cxx $ROOT/web/src/frontend.cpp")
JOBS+=("cxx $ROOT/web/src/snes9x_capture.cpp")

export ROOT CORE OBJ CXX_FLAGS_S="${CXX_FLAGS[*]}" C_FLAGS_S="${C_FLAGS[*]}"
printf '%s\n' "${JOBS[@]}" | xargs -P "$(nproc)" -L 1 bash -c '
  read -ra CXX_FLAGS <<< "$CXX_FLAGS_S"; read -ra C_FLAGS <<< "$C_FLAGS_S"
  compile "$0" "$1"'

echo "linking..."
EXPORTS='["_malloc","_free","_hd_init","_hd_load","_hd_run_frame","_hd_reset","_hd_set_pad","_hd_frame","_hd_frame_width","_hd_frame_height","_hd_frame_count","_hd_audio","_hd_audio_frames","_hd_audio_clear","_hd_fps","_hd_sram","_hd_sram_size","_hd_state_save","_hd_state_length","_hd_state_buffer","_hd_state_load","_hd_capture_planes","_hd_capture_lines","_hd_vram","_hd_cgram","_hd_capture_sprites","_hd_capture_frame","_hd_capture_height","_hd_capture_enable","_hd_capture_sprite_size","_hd_skip_render","_hd_capture_ext_planes","_hd_capture_extend","_hd_capture_ext_rect","_hd_capture_ext_layout","_hd_capture_ext_lines","_hd_capture_map_status","_hd_capture_map_cover","_hd_dbg_maptile","_hd_dbg_mapinfo","_hd_dbg_mem","_hd_dbg_mem_size","_hd_dbg_vram","_hd_dbg_bg","_hd_dbg_pairs","_hd_dbg_apu","_hd_dbg_apu_set","_hd_dbg_line","_hd_dbg_linebg","_hd_dbg_tilesrc","_hd_dbg_tables","_hd_dbg_blank"]'
# snes9x runs as one plain loop (no coroutines), so it needs no Asyncify.
em++ $LINKOPT "$OBJ"/*.o -o "$OUT/snes9x.js" \
  -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=134217728 -sSTACK_SIZE=1048576 \
  -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createSnes9x -sENVIRONMENT=web,worker,node \
  -sEXPORTED_FUNCTIONS="$EXPORTS" \
  -sEXPORTED_RUNTIME_METHODS='["FS","HEAPU8","HEAP16","HEAPU32","ccall","cwrap"]' \
  -sFORCE_FILESYSTEM
# the app loads the core as core/snes9x.js?v=<this>, so a browser or proxy can never pair a cached
# snes9x.js with a newer snes9x.wasm (their exports must match)
(cd "$OUT" && sha256sum snes9x.js snes9x.wasm) | sha256sum | cut -c1-16 > "$OUT/version.txt"   # same for any OUT
ls -la "$OUT"/snes9x.* "$OUT/version.txt"
