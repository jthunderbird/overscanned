# Third-party code

The project's own code is MIT licensed (`LICENSE`). These parts come from elsewhere and keep their
own licences:

| Part | Where | Licence |
|---|---|---|
| snes9x (emulator core, libretro port) | `core/snes9x/` | Snes9x licence: free for non-commercial use, source must stay available (`core/snes9x/LICENSE`) |
| Pixel filter ports from libretro's slang-shaders (ScaleFX, Super xBR, xBR level 3, OmniScale, MMPX, cleanEdge: MIT; HQx: LGPL 2.1 or later) | `web/public/js/renderer/pixelfilters.js` | each author's licence, kept next to its port |

Because the WebAssembly core is built from snes9x, the built app as a whole can only be shared and
used non-commercially. The project's own code (the capture renderer, map extension, web app, server
and tools) can be reused under MIT on its own.

The capture renderer (`web/src/capture_render.hpp`) is written from the SNES hardware documentation.
It contains no code from bsnes or other emulators.
