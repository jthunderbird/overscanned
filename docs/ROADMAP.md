# Roadmap

Ideas for getting closer to modern 2.5D diorama remakes, in the order we plan to try them. Each phase is
tuned on Chrono Trigger first and should work for every RPG (game type "RPG"). Nothing here is a
promise: a phase that doesn't look better gets dropped.

## Phase A (now): light, shadow, camera

1. **Local lights.** Find light sources from the picture itself (bright, warm, saturated pixel
   clusters: torches, fires, lit windows, lamps, glowing effects), place flickering point lights at
   them, light the floor and characters with them, and let the overall scene sit a little darker so
   they read. The single most recognisable trait of the style.
2. **Real shadows.** Sprites cast their actual silhouette onto the ground along a sun direction
   instead of a round blob; raised layers (walls, roofs, tree canopies) shadow what's below them;
   contact darkening (ambient occlusion) where walls meet floors.
3. **Camera feel.** Smoothed follow instead of locking to every scroll step, a small look-ahead in the
   direction of travel, and a gentle push-in / tilt change when a battle starts.

Done in Phase A, with later additions: point lights on characters (lit side, rim, far-side shade),
per-pixel character shadows pinned to the feet, ambient occlusion where raised tiles meet the floor,
auto scene mood (sunny / indoors / night / cave grade), embers from flames and dust motes.

## Phase B: surface lighting

4. **Lighting from the pixel art.** Derive a relief (normal map) from each tile's shading and light it
   with a movable sun and the Phase A lights, so tiles and characters get rim highlights and real
   light/dark sides.
5. ~~**Per-scene grading.**~~ Done as "Auto scene mood" (Colour grade section).

## Phase C: atmosphere

6. **Particles.** Embers and dust motes are in. Still to do: drifting leaves outdoors, fog layers with
   their own parallax.
7. **Water.** Detect water (translucent, animated blue layers), reflect characters in it, ripple
   distortion.

## Phase D: art

8. **HD replacement art.** Replace individual tiles and sprites by hash with redrawn high-resolution
   versions (like HD texture packs in other emulators). Needs tile-level capture from the PPU and a
   pack format. The biggest jump in quality and the biggest job.

## After the diorama phases: running well everywhere

- **Desktop app that picks the graphics card.** Today a laptop with a discrete GPU needs Chrome started
  with `__NV_PRIME_RENDER_OFFLOAD=1 __GLX_VENDOR_LIBRARY_NAME=nvidia`. A small desktop wrapper
  (Electron or Tauri) can ask for the high-performance GPU itself (`force_high_performance_gpu`, PRIME
  env on Linux), with a GPU picker in its settings, and also give fullscreen, wake lock and gamepads
  without HTTPS.
- **Emulation in a Web Worker.** Run the core off the main thread so drawing and emulation overlap:
  fewer hitches on slow machines, and turbo limited by one core instead of core + drawing (about 25%
  more turbo speed).
- **One core: snes9x (Dec 2026).** bsnes was dropped for snes9x: node bench on the same frames, CT
  5.0 vs 17.1 ms/frame, SMRPG (SA-1) 6.3 vs 46 ms, FF3/SoM/BoF2 5-6 vs 17-19 ms; turbo frames 1.1 vs
  13 ms. Its scanline hook re-draws each line into the capture planes (`web/src/capture_render.hpp`,
  rewritten from the hardware documentation so the project can be MIT; its output matched the earlier
  bsnes-derived renderer byte for byte on every test state), and its own frame drawing is switched off
  while the capture is on.
- **Lower-resolution 3D pass.** Draw the scene at a fraction of the screen and upscale (the HUD stays
  sharp): about half the GPU cost for integrated graphics.

## Also open

- Full-screen menus: done generically (field setup = BG mode + BG1/BG2 tilemap bases). Open: a
  game's first menu tilts until it has scrolled its field once (nothing learned yet means field).
- Pick the default pixel filter and drop the losers (Scale2x leads so far).
