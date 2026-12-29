# Contributing to Overscanned

Thanks for helping. A few things keep the project easy to work on.

## Getting started

```sh
git clone https://github.com/jthunderbird/overscanned.git
cd overscanned
./serve.sh                 # Docker or Podman; or: npm start (Node 18+)
```

Put your own ROMs in `roms/` (it is gitignored). Never commit game files, save states made from
commercial games, or BIOS files.

The app is plain ES modules with no build step: edit `web/public/js/` and reload. The emulator
core (`core/snes9x/`, plus the capture code in `web/src/`) is C++ built to WebAssembly:

```sh
docker run --rm -u $(id -u):$(id -g) -v $PWD:/src -w /src emscripten/emsdk:7.0.5 bash ./build.sh
```

Commit the rebuilt `web/public/core/` files together with the C++ change. CI warns when they
don't match a fresh build.

## Ground rules

- **General fixes, not per-game hacks.** The renderer works from what the SNES hardware shows
  (layers, scroll registers, colour math). When one game looks wrong, find the hardware rule
  behind it and fix that, so every game that does the same thing benefits. Discuss in an issue
  before adding anything keyed on a specific game.
- **Check other games.** A change to the capture or map extension should be tried on a few games
  of different types (side-scroller, top-down RPG, mode 7) and on the two homebrew demos.
- **No code copied from other emulators** into `web/src/`; it is written from hardware
  documentation. `core/snes9x/` is snes9x and keeps its licence.

## Tests

```sh
node tools/headless.mjs web/public/demo/side-demo.sfc 300   # core runs in Node
npm run test:hostpads                                       # host controller stream
```

Browser tests (`tools/smoke.mjs`, `tools/screenshot.mjs`, `tools/gamepad-e2e.mjs`) need Playwright.

### Library test (your own games)

A test of every game in a library folder, grouped by game type (`<library>/rpg/`, `side-scroller/`,
`fighter/`, `racer/`, `shooter/`, `beat-em-up/`, `puzzle-sports/`; anything else counts as unsorted).
Each game runs from power-on and from every save state found for it (`<game>.states/*.state` next to
the ROM, `<game>.srm` battery saves, and `--saves` for a copy of the server's save folder). No ROMs or
game data belong in this repository.

```sh
# fast tier: emulation, scene decisions, side areas, speed (Node, no GPU); report.md + pictures
node tools/library-test.mjs ~/games/library --saves ~/games/saves --out reports/today
# 3D tier: the same start points in Chrome on a machine with a graphics card, over SSH
tools/library-test-gpu.sh user@gpu-box ~/games/library reports/today both
```

The fast tier compares with the previous report in the same folder and exits with 2 when a run turned
red. The fail rules and their thresholds are at the top of `tools/library-test.mjs`.

## Releases

Maintainers tag a version on `main`; the Release workflow builds the core, the zip and the
container image and publishes them:

```sh
git tag -a v0.2.0 -m "Overscanned 0.2.0"
git push origin v0.2.0
```

## Licence

Your contributions to the project's own code are under the MIT licence (`LICENSE`). Changes to
`core/snes9x/` fall under the snes9x licence (`core/snes9x/LICENSE`, non-commercial).
