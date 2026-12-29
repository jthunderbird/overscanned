# Overscanned

<p align="center"><img src="docs/img/logo.jpg" alt="Overscanned" width="420"></p>

[![Release](https://img.shields.io/github/v/release/jthunderbird/overscanned?include_prereleases&sort=semver)](https://github.com/jthunderbird/overscanned/releases)
[![Build](https://github.com/jthunderbird/overscanned/actions/workflows/ci.yml/badge.svg)](https://github.com/jthunderbird/overscanned/actions/workflows/ci.yml)
[![License: MIT (own code)](https://img.shields.io/badge/license-MIT%20%2B%20snes9x%20non--commercial-blue)](THIRD_PARTY.md)

**Overscanned** is a Super Nintendo emulator for the browser that plays your games past the edges of the old 4:3 screen. It rebuilds every game as a **2.5D diorama** while you play: layers pulled apart in 3D, a tilted camera, standing sprites, depth of field, bloom and light shafts. It also fills widescreen displays by reading more of each level's map than the console ever showed. Load any game and it is rendered this way from the first frame to the last.

![origingal](docs/img/snes-orig.png)
![overscanned](docs/img/snes-after.png)


## Download

**Just want to play?** Get the program for your computer from the [latest release](https://github.com/jthunderbird/overscanned/releases/latest) and double-click it. Nothing else to install:

- **Windows**: `Overscanned-<version>-windows.exe`
- **Mac**: `Overscanned-<version>-mac-apple-silicon.zip` (M1 and later) or `-mac-intel.zip`; unzip and open **Overscanned**
- **Linux**: `overscanned-<version>-linux-x64` or `-linux-arm64` (`chmod +x`, then run)

It opens the game in your browser, keeps your games and saves in an `Overscanned` folder next to itself (or in your home folder when that isn't writable), turns on **Add to library**, and lists the `https://` addresses for your phone, tablet or TV. The programs aren't signed with paid certificates yet: Windows asks once (**More info > Run anyway**), the Mac once (**System Settings > Privacy & Security > Open Anyway**). The release notes walk through it. They are built from `desktop/main.mjs` with [Bun](https://bun.sh) (`bun tools/build-desktop.mjs <target>`).

For a home server, every release also has:

- `overscanned-<version>.zip`: the server, web app and the prebuilt WebAssembly core. Unzip, then `./serve.sh` (Docker or Podman) or `npm start` (Node 18+).
- A container image: `docker run -p 35080:8080 -p 35443:8443 -v ./roms:/roms:ro -v overscanned-data:/data ghcr.io/jthunderbird/overscanned:latest`

Or clone this repository and run it from source as below.

## Run it on your network (Docker or Podman)

```sh
./serve.sh          # builds and starts the container, then prints the addresses to open
./serve.sh stop     # stop (saves are kept)
./serve.sh logs
```

- Put your own game files (`.sfc`, `.smc`, `.zip`) in `roms/`. They appear in the in-app library.
- **Add to library** (optional): start the server with `ROM_UPLOAD=1` (`ROM_UPLOAD=1 ./serve.sh`) to add games from the app itself, from any device (toolbar button or the Games list). Files go into the server's `roms/` folder, which must then be writable (`serve.sh` does this; with Compose or `docker run`, drop the `:ro` from its mount). It is off by default because anyone who can reach the server could then store files on it: turn it on only behind a login (for example a reverse proxy with sign-in) or on a network you trust. **Open ROM** and drag and drop always work and store nothing on the server.
- Works with Docker or Podman, including rootless Podman and SELinux hosts.
- Default ports are **35080** (http) and **35443** (https), away from the usual container ports (2375–2377, 5000, 8000, 8080, 8443, 9000, 9090, 9443). If one is busy, the next free port is used. You can also set your own with `HTTP_PORT=... HTTPS_PORT=... ./serve.sh`.
- On other devices, open **https://<your LAN IP>:35443** and accept the self-signed certificate once. HTTPS is required: browsers only allow **gamepads and audio** on secure origins, so plain http from another device redirects to https.
- On the machine itself, http://localhost:35080 works as well.
- If other devices can't connect, open the port in the host firewall (the script prints the `ufw` / `firewalld` commands).
- Battery saves, save states and the certificate live in the `overscanned-data` volume, so a game saved on one device continues on another.

Prefer Compose? `cp .env.example .env`, set `HOST_IP`, then `docker compose up -d --build` (same ports). Without containers: `npm start` (Node 18+).

### Phones and tablets

On a touch screen the game gets **on-screen controls**: a d-pad, the four face buttons in the SNES layout, L and R, Select and Start, a menu button (☰) and fast-forward (▶▶, held). Every finger is tracked on its own. A thumb that lands on the d-pad keeps steering wherever it slides, and sliding between two face buttons presses both. In landscape the controls sit over the sides of the picture; in portrait the game sits above them. They step aside while a keyboard or controller is used and come back on the next touch. **Controllers → On-screen controls** (or the in-game menu) sets them to Auto, Always or Never, and changes their size, opacity and vibration.

**Install it as an app:** open the page in Chrome on Android and choose **Install app** (or **Add to Home screen**); on iPhone or iPad use Safari's **Share → Add to Home Screen**. It then starts full screen from its own icon. Installing needs https, like controllers do.

The keyboard layout can be changed under **Controllers → Keyboard**.

### Controllers

The **🎮 Controllers** screen (toolbar, library, or the in-game menu) walks you through pairing for your system and controller, opens the system's Bluetooth settings where possible, warns when the address blocks controllers (plain http), and shows every connected controller with a live button test and **Remap**. Browsers can't pair Bluetooth controllers themselves, so pairing is done once in the operating system's Bluetooth settings.

**Switch controllers** (Pro Controller, Joy-Con, Switch Online SNES/N64/Genesis pads) can also be connected directly in Chrome or Edge: **Controllers → Connect a Switch / Nintendo controller**, pick it once in the browser's list, and from then on it connects by itself. The page then reads the controller with its own driver over WebHID (`web/public/js/hid-pads.js`), the way desktop emulators use SDL, which fixes setups where the browser's standard controller support misses it (for example Chrome on Linux). On Linux, your user needs access to the controller's `/dev/hidraw*` node:

```sh
echo 'KERNEL=="hidraw*", KERNELS=="*057E:20*", MODE="0660", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/50-nintendo-hidraw.rules
sudo udevadm control --reload && sudo udevadm trigger   # then switch the controller off and on
```

**Pair with the server machine** (recommended for a TV or a shared setup): run `./serve.sh pair` on the machine running the server, put the controller in pairing mode and pick it from the list. You can also pair it from the desktop's Bluetooth settings or plug it in by USB. The server reads it (Linux `/dev/input/js*`) and streams it to every open page, so the device showing the game needs no pairing of its own, and it works over plain http too. Host controllers are listed as "(host)". If the browser also runs on the server machine and sees the same pad itself, it is only counted once. Set `HOST_PADS=0` to turn this off. This needs a Bluetooth adapter on the server machine and Linux; Xbox pads on older kernels may need `echo 1 | sudo tee /sys/module/bluetooth/parameters/disable_ertm`.

**Pair with the device you play on:** USB and **Bluetooth** controllers also work like on a console: pair the controller with that device's operating system, open the page, and press any button. Browsers only reveal a controller after its first button press. The controller is then announced and used straight away:

- **Library:** d-pad to choose, **A** to play. The last game is offered as **Continue**.
- **In game:** **Select + Start** (or the Home/Guide button) opens the menu, with save/load state (10 slots), HD ↔ Classic, scene preset, reset, switch game, remap controller and fullscreen. **B** closes it. Disconnecting a controller pauses the game.
- **Layouts:** standard-layout pads (Xbox, PlayStation, Switch Pro, 8BitDo and most Bluetooth pads) work without setup, and buttons are mapped by position (bottom = B, right = A, left = Y, top = X). Pads that report a non-standard layout get a best guess, including POV-hat d-pads; if a button is wrong, use **Remap controller** (saved per controller model).
- **Players:** two controllers map to players 1 and 2.
- **Sound** starts after the first click, tap or key press on that device. Browsers don't count controller presses as permission for audio.

| SNES | Keyboard | | SNES | Keyboard |
|---|---|---|---|---|
| D-pad | Arrow keys | | B / A | Z / X |
| Y / X | A / S | | L / R | Q / W |
| Start | Enter | | Select | Shift |
| Menu | Esc | | HD ↔ Classic | Tab |
| Save / load state | F2 / F4 | | Settings panel | F1 |

## How it works

A normal emulator only sees the finished frame, where the SNES has already merged its four background layers and sprites into one flat picture, so a post-processing filter can't tell foreground from background. This project goes one level deeper.

1. **Emulation:** [snes9x](https://github.com/snes9xgit/snes9x) (its libretro core, in `core/snes9x/`), compiled to WebAssembly with Emscripten.
2. **Layer capture:** when the console's beam reaches each visible line, a capture renderer (`web/src/capture_render.hpp`, written from the SNES hardware documentation; `web/src/snes9x_capture.cpp` reads snes9x's PPU state for it) re-draws the line with each layer kept apart:
   - BG1–BG4 and sprites, with per-pixel colour, SNES priority, tile priority bit, and main/sub-screen and colour-math flags;
   - the final composite and colour-window masks;
   - per-line state: brightness, mode, colour math, scroll and mode 7 matrix;
   - the OAM sprite list.
3. **Decode (GPU):** the capture becomes 11 premultiplied-alpha slices: each BG split into low and high priority, sprites, the HUD and the composite. This step resolves transparency (colour math against the sub-screen or fixed colour), fades, and window clipping (iris wipes).
4. **3D scene (WebGL2):**
   - Each slice is a plane at its own depth, framed so the picture lines up with the original.
   - Playfield layers are extruded into slabs, so platform and ground tops show from above.
   - Sprites are merged into groups (metasprites) and stood up as billboards facing the camera, then placed between layers according to SNES priority, so sprites still go behind foreground tiles.
   - Contact shadows are cast onto the ground below each sprite group.
   - The per-line backdrop (HDMA sky gradients) becomes the sky, or the floor in top-down games.
5. **Post:**
   - depth-of-field (tilt-shift blur from the depth buffer);
   - bloom, light shafts and distance haze;
   - ACES tone mapping, colour grade, vignette and grain.
   - The **HUD stays flat and sharp** on top: a mode 1 BG3 layer with the priority bit (the standard SNES status-bar setup) is detected automatically, and you can mark extra HUD bands or layers.

## One standard pipeline for every game

There is no per-game code. Every game goes through the same rules, which read the SNES hardware state each frame:

| What | General rule (hardware signal) |
|---|---|
| Side-on vs top-down | **Auto view**: when the camera moves, BG1 and BG2 scrolling together means a top-down map; different rates (parallax) mean a side-on scene. The decision is only made just after loading or at a scene cut (fade or blank), never mid-gameplay, so the camera can't swing while you play. |
| Mode 7 scenes | Already drawn in perspective, so they're flattened automatically. Where the console skips map pixels (the far rows of a perspective floor, a zoomed-out map) the map is sampled again at screen resolution: **Sharp mode 7**, on by default (Pixel art section). |
| Text boxes, menus, status bars | **Split-screen detection**: scanline bands that switch off the playfield's sprites (or 2+ layers) are UI and drawn flat. So is a mode 1 BG3 layer with the priority bit. |
| Full-screen menus and shops | **Field setup**: the screen setup (BG mode plus where BG1 and BG2 keep their tilemaps in VRAM) the game has scrolled like a camera for half a second is field, and is remembered per game. Any other setup is a menu, drawn flat and whole like Classic, so menus that share the field's BG mode (Chrono Trigger's equipment screens) don't tilt either. |
| Transparency, lighting, fog, water, shadows | Sub-screen colour math is replayed as additive/subtractive overlays, exactly as the hardware blends (the RPG game type bakes it into the layer instead, see below). |
| Things you walk behind | High-priority tiles are raised a little (top-down) or come forward (side-on). |
| Sprites | The sprite layer is drawn **exactly** where the hardware drew it, as one plane on top. Pixels the original frame hid behind background tiles are dropped, so layering tricks and overlapping sprites (fighters, NPCs, items) behave as in the original. Standing billboards are an opt-in experiment, because grouping overlapping sprites can make them jitter. |
| Framing | The camera fits the playfield's height automatically, so a tilt never crops the player. |
| Smoothness | On a 60 Hz display, exactly one emulated frame runs per refresh, and render resolution adapts if the GPU can't keep up, so game speed and input timing never depend on rendering cost. |

### Pixel filters and filling the screen

**Pixel filter** (Quality section, in-game menu, or F6 / Shift+F6 to cycle while playing) chooses how the low-res layers are upscaled before they go into 3D. They are all here to compare; the best ones will stay:

| Filter | Steps | Notes |
|---|---|---|
| Original pixels | - | crisp blocks |
| Scale2x / EPX | 2x | copies neighbours, exact palette |
| MMPX | 2x | exact palette, keeps corners, fills 1:1 and 2:1 slopes |
| HQx | 2x / 3x / 4x | pattern table blending (hq2x/hq3x/hq4x) |
| xBR (simple) | any | level 1 edge rule |
| xBR level 3 | any | 15-75 degree edges, antialiased |
| Super xBR | 2x | smooth, rounded, antiringing |
| ScaleFX | 3x | exact palette, long-slope aware |
| OmniScale | any | HQx-style rules as shapes |
| cleanEdge | any | crisp slope cuts, keeps outlines connected |

**Filter scale** is 2x-8x; fixed-step filters repeat to get as close as they can (ScaleFX at "8x" is 3x twice = 9x). **Soften** samples the result bilinearly. The ports (`web/public/js/renderer/pixelfilters.js`) come from libretro's slang-shaders, with each author's licence kept next to the code; they treat transparency as its own colour so sprite and tile silhouettes get smoothed too.

**Widescreen** (on by default since 0.5.0; Settings) shows more of the map past the console's 4:3 picture: the map from work RAM for scrolling rooms, the whole map for mode 7, the video memory map for bands in another mode (a sky above a mode 7 floor), and a band of sprites across the screen (distance haze) mirrored outward. Games already played keep their saved choice.

A tilted floor is a trapezoid, which leaves empty wedges on screen. **Fill screen** (Camera section; 1 for RPGs) stretches each row of the playfield out to the screen edges, so the tilt stays as vertical foreshortening and depth of field. **Empty space** chooses the game's backdrop colour or black for whatever is left.

### Save states

F2 saves and F4 loads the current slot (1-10, chosen in the in-game menu), and saves are kept on the server for every device. Opening a game resumes its most recent save state (menu: **Start from last save state**, on by default; **Reset game** starts over).

### Game types

On top of the general rules, a **game type** (saved per game, shared by every device through the server like save states) lets a genre's own conventions decide what the general rules can only guess. Pick it in the settings panel (F1) or under **Game type** in the in-game menu. Known titles get their type automatically.

| Type | What it does |
|---|---|
| General | Any game. Auto view guesses side-on or top-down per scene. |
| RPG | Top-down RPGs and action RPGs. The field is always a tilted floor (mode 7 world maps flat), so the tilt and layer depths are yours to edit. Layers are placed along the camera's line of sight (**Layer separation** 0 instead of 1), so tilting never splits buildings or moves characters off their tiles; raised tiles get walls down to the ground for the little parallax left. Colour math is **baked into the layer that shows it**, so translucent water, shadows, light and fog stay on their layer instead of floating as a separate overlay, and translucent layers lie on the ground. |

The RPG rules come from a survey (`tools/survey.mjs`) of Chrono Trigger, Final Fantasy III, Secret of Mana, Breath of Fire 1 and 2 and Super Mario RPG: field maps are always mode 1, BG1/BG2 are the two map layers, BG3 with the priority bit holds text and menus, and BG4 is unused. But BG1 and BG2 often scroll separately (Breath of Fire II always), which made Auto view pick side-on, and colour math is everywhere (Secret of Mana's whole field), which the overlay approach turned grey. Side-scrollers and fighters are the next candidate types.

### Smooth pixel art

**Smooth pixel art** (4x by default; Off / 2x / 4x / 8x in the Quality section) upscales every background layer and the sprite layer with Scale2x applied repeatedly before they go into the 3D scene: stair-stepped edges and diagonals get rounded, and no new colours are invented, so the game keeps its palette. Text and HUD stay original. It costs two small GPU passes per frame.

### Looks

The view (Auto / Side / Top-down / Flat) decides the scene's shape; a **look** decides its style. Looks are curated combinations of blur, glow, light, colour and depth strength that work together, and they combine with any view. Pick one in the settings panel (F1) or with ◀ ▶ on **Look** in the in-game menu:

| Look | What it's for |
|---|---|
| Diorama | The default: tilt-shift blur, warm light, gentle bloom |
| Clean | Sharp and readable; light blur, little glow, no grain. Good for long play |
| Subtle | Close to the original picture with a little depth |
| Miniature | Strong tilt-shift and saturated colour: a toy model |
| Golden hour | Warm late-afternoon light, glow, light shafts and haze |
| Moonlit | Cool and moody for caves, castles and night scenes |
| Storybook | Soft pastel picture-book colours |
| Pixel diorama | Depth and shadows only: no blur, glow or grading |

Each view tempers the look (top-down floors get less blur, haze and light shafts; Side gets fewer light shafts, so big skies don't wash out). **Depth strength** and **Tilt strength** work in every view. Moving any look slider makes the look "Custom". In Auto view, tilt, sprite depth and layer depths are set per scene and locked in the panel; pick a fixed view to edit them.

Chrono Trigger is the main test bed, but everything above is generic. Profiles in `web/public/js/profiles.js` only set a starting lean (side or top-down before any camera motion is seen), or force **Flat** for mode 7 racers. The **Auto / Side / Top-down / Flat** buttons and the settings panel (F1) override anything per game.

Tested so far: Chrono Trigger (own dump), with Crono's house, the dialogue windows, the overworld flyover and the castle-bridge attract scene; the homebrew demos; and the PPU test ROMs. Other commercial games haven't been tested yet.

## Build the core yourself

The prebuilt core is in `web/public/core/`. To rebuild it you need the [Emscripten SDK](https://emscripten.org/docs/getting_started/downloads.html), or Docker with the `emscripten/emsdk` image (see the top of `build.sh`):

```sh
source /path/to/emsdk/emsdk_env.sh
./build.sh                # release build -> web/public/core/snes9x.{js,wasm}
DEBUG=1 ./build.sh        # assertions on
npm run build:demos       # regenerate the homebrew demo ROMs (Python 3)
```

Tools in `tools/`:
- `hidpads-test.mjs`: WebHID Switch driver test (report parsing, plus the page with a fake Pro Controller when given a URL and Playwright). `npm run test:hidpads -- http://localhost:35080/`.
- `hostpads-test.mjs`: host controller test without hardware (fake `/dev/input/js*` + sysfs, server stream, and the page when Playwright is available). Run with `npm run test:hostpads`.
- `gamepad-e2e.mjs`: controller-only end-to-end test against a running server, with a simulated standard pad or a generic Bluetooth pad.
- `headless.mjs`: run a ROM in Node and report speed.
- `dump-layers.mjs`: write every captured layer as an image.
- `ext-check.mjs`: play a ROM from a save state headless and check the widescreen margins against what the console draws when the same spot is on screen (wrong, missing and flickering pixels, when the margins first show, dropouts). `CORE=` compares another core build.
- `survey.mjs`: play a ROM headless from a script (or a random wander) and log how it drives the PPU every few frames, with thumbnails; used to find what a game type has in common.
- `screenshot.mjs` and `smoke.mjs`: drive the app in headless Chromium.

## Limitations and roadmap

- Results depend on how each game uses its layers. Profiles fix most cases, but some scenes will look odd until tuned: for example, games that draw the playfield on BG2, or status bars that aren't on BG3.
- Hi-res modes (5/6) are captured at 256 pixels wide, and mid-scanline raster effects are not captured (the capture renders whole lines).
- Enhancement chips come from snes9x. SA-1 (Super Mario RPG) is tested; other coprocessor games haven't been tested in the browser build yet.
- Ideas: per-tile depth maps for hand-made profiles, dynamic point lights from bright pixels, a mode 7 floor with depth-based blur, a WebGPU path, and an Android/desktop wrapper.

## Contributing

Help is welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Releases are built by GitHub Actions from version tags (`v0.2.0`).

## Legal

The project's own code is **MIT** licensed (`LICENSE`). The emulator core, snes9x, has its own licence that allows only non-commercial use (`core/snes9x/LICENSE`), so the built app as a whole is non-commercial; see `THIRD_PARTY.md`. The project includes no commercial game data. Load only games you own. The demo ROMs are original works generated by the scripts in `tools/`.
