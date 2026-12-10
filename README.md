# Final Effect 3D — C++20 Core Engine + Cross-Platform Mobile & Desktop Creation Suite

**Final Effect 3D** is an all-in-one 3D, Animation, Sculpting, Simulation and Rendering suite designed for **mobile editors first** (Android & iOS touch workflows, 9:16 Reels/Shorts & 16:9 Cinema) while scaling cleanly to **Desktop & Web**.

## Architecture: C++20 Core Engine + Thin HTML/JS UI

All heavy numerical, animation, rendering, sculpting, and performance systems live in a **zero-dependency, freestanding C++20 Core Engine (`cpp/`)**, compiled to standalone WebAssembly (`wasm/fe_core_engine.wasm`, 510 558 bytes, 0 imports, 382 exports — 379 functions plus the memory and two globals) for Web/PWA/Capacitor and buildable natively via **CMake (`CMakeLists.txt`)** for Android NDK, iOS, Windows, macOS, and Linux:

- **C++20 Keyframe Animation & Curve Engine (`cpp/src/fe_animation.cpp`)**:
  - 9-channel TRS tracks (`Loc X/Y/Z`, `Rot X/Y/Z`, `Scale X/Y/Z`) per scene object.
  - 6 interpolation modes (`Bezier Smooth`, `Linear`, `Step`, `Ease-In`, `Ease-Out`, `Bounce`) + `Hold`, `Loop Cycle`, and `Ping-Pong` extrapolation.
  - Procedural C++ motion clip generator (`Turntable 360°`, `Float Hover`, `Squash & Bounce`, `Pendulum`, `Cinema Orbit`, `Pulse Scale`) + compact binary float serialization inside `.final3d` project files.
- **C++20 Progressive BVH Path Tracer & Post-FX Engine (`cpp/src/fe_renderer.cpp`)**:
  - **FE Cycles (C++ BVH Path Tracer)**: SAH-style bounding volume hierarchy builder, Cook-Torrance GGX microfacet PBR BSDF, multi-bounce global illumination, soft sun shadow rays, studio shadow-catcher ground plane, and 5 procedural HDRI sky domes.
  - **FE Eevee + C++ Post-FX**: Real-time WebGL capture piped through C++ ACES Filmic / AgX / Uncharted 2 / Reinhard tone-mapping, C++ HDR bloom, chromatic aberration, vignette, color temperature, and film grain.
  - **Mobile & Cinema Aspect Ratios**: `9:16 Vertical (Reels/Shorts/TikTok)`, `16:9 Widescreen`, `1:1 Square`, and `21:9 Anamorphic`, with Still PNG & Timeline Video (`WebM` / `MP4`) sequence export.
- **C++20 Sculpt, Vertex Paint & Mobile Touch Governor (`cpp/src/fe_sculpt_touch.cpp`)**:
  - 6 real-time 3D sculpt brushes (`Draw/Clay`, `Smooth`, `Inflate`, `Pinch`, `Flatten`, `Grab`) with Mirror-X symmetry, vertex painting, and C++ area-weighted smooth normal recomputation.
  - C++ multi-touch gesture filter + adaptive frame-time governor (`Auto`, `Low`, `Medium`, `High` GPU tiers) that dynamically adjusts pixel ratio and shadow map budgets on mobile GPUs.
- **C++20 Export & Packaging Kernels (`cpp/src/fe_export.cpp`, `cpp/src/fe_volatlas.cpp`, `cpp/src/fe_writer.cpp`, `cpp/src/fe_render_math.cpp`)**:
  - World-space mesh baking for the exporters (single and instanced, inverse-transpose normals, shared index buffer), the Wavefront OBJ/MTL text writers with the six-decimal OBJ number form, the PNG-sequence CRC-32, the density/temperature volume atlas (packing, library header walk, trilinear read, ping-pong playback), the TAA Halton jitter and reprojection, and the Planck + CIE 1931 blackbody ramp. The JavaScript bodies they replaced stay in place as fallbacks and as the oracle for `tests/cpp-export-parity.test.mjs`, which compares kernel and fallback byte for byte.
- **C++20 Edit Mode Kernel (`cpp/src/fe_editmesh.cpp`, `cpp/src/fe_editmesh_tools.cpp`)**: real vertex / edge / face editing — extrude, inset, subdivide, bevel, poke, duplicate, split, fill, bridge, merge, weld, collapse, bisect, symmetrize, loop select, proportional editing, snap, and a 48-step undo pool, all in C++ with a triangle-soup topology core. See `docs/EDIT-MODE.md`.
- **24 Modifiers, audited against Blender's own source**: Array, Bevel, Boolean, Build,
  Decimate, Edge Split, Mirror, Screw, Solidify, Subdivision Surface, Triangulate,
  Weld, Wireframe (Generate); Cast, Displace, Lattice, Laplacian Smooth,
  Simple Deform, Shrinkwrap, Smooth, Surface Deform, Armature, Wave (Deform);
  Weighted Normal (Normals). Each carries Blender's own settings —
  `docs/MODIFIER-PARITY.md` audits them property by property against the
  upstream file named beside each one, and names what is still blocked
  (per-face material indices, per-edge flags, object frames). Vertex groups are
  a real data layer: the modifiers read one weight per vertex the way their own
  Blender source does.
- **Animation Studio — being rebuilt**: the panel is deliberately empty. Its dope sheet,
  curve graph editor, keying sets, simulation bake, onion skin, motion trails, camera
  path, motion clips and timeline range strip were all removed in one pass rather than
  left half-alive, and `LOCAL-PATCHES.md` records what left with them. Three things did
  not live in the panel and did not go with it: **keying** (the transform panels'
  diamond buttons and the timeline's insert-key button), **the timeline** (transport,
  scrubbing, ruler, start/end frames, fps), and **animated glTF export** — that was the
  panel's own button, and since `exportGLTF()` wrote geometry only, the channels are
  sampled inside it now, into the two Export buttons that were already there. A scene
  with no keys exports exactly the bytes it did before. The C++ keyframe kernels
  (`fe_anim_*`, `fe_sim_bake_*`) are untouched, so the rebuilt studio can call them
  again without a kernel change.
- **Thin HTML/JS Presentation Layer (`index.html`, `fe-cpp-engine.js`, `edit-mode.js`)**:
  - The Landscaping Studio was removed in a previous build and its home card is locked. Its C++ kernels (terrain, ocean, flora, climate, LoD, impostors, surface) and its JavaScript page are gone from the tree rather than left unreachable; the studio is being rebuilt from zero.
  - Responsive Portrait & Landscape touch UI, installable offline-capable **PWA (`manifest.webmanifest`, `sw.js`)**, and **Capacitor (`capacitor.config.json`)** configuration for native Android/iOS packaging.

## Import: models from anywhere

The exporter could write `.glb`, `.gltf`, `.obj` and `.fbx` for a long time
while nothing could read one back — a model made in this app could not be
re-opened in it. `workspace-import.js` closes that, and the round trip is a
test: export two boxes, import the file, and the same meshes come back in the
same places, twice around the loop.

Two import paths, and they do not overlap:

1. **The fast path**, `workspace-import.js` — glTF, GLB, OBJ and FBX through
   three.js' own loaders. No download beyond what the page already has.
   The format is decided by the bytes (a GLB magic, a leading `{`), never by
   the file extension, because a GLB named `.obj` is a real thing people have.
2. **The wide path**, `workspace-assimp.js` — 40+ formats through
   [assimp](https://github.com/kovacsv/assimpjs) compiled to WebAssembly:
   STL, PLY, DAE, 3DS, X, MD2/3/5, LWO, OFF and the FBX variations three's
   loader rejects. assimp converts a file to glTF and hands the bytes back to
   path 1, so an assimp import and a native import produce identical scene
   objects. The 4 MB runtime is loaded only when a file actually needs it —
   `needsAssimp()` answers that from the name before anything is downloaded.

`workspace-gltf-resolve.js` sits between them: a `.gltf` is often several
files (a `.bin`, textures), and this folds those references into data URIs
before the loader sees the document. A missing texture is reported and the
geometry still imports — a grey material is not a broken model.

Compressed glTF works too: `vendor/meshoptimizer/` is the MIT decoder for
`EXT_meshopt_compression`, which is what glTF exporters emit when told to
compress. The test builds the same quad twice — raw and meshopt-encoded — with
the upstream encoder and requires the same geometry from both, vertex by
vertex to within 1e-6, then
imports the compressed file with the decoder removed and requires that to fail.
Without the second half, the first would pass on a fixture that had quietly
stopped being compressed.

## A second render engine: Filament

Our render engine is three.js, and it stays that engine: it draws the
workspace, the modifiers and the materials exactly as before. Alongside it, in
the **Render Engine panel's own dropdown**, is **Filament** — Google's physically
based renderer
([Filament](https://github.com/google/filament), Apache-2.0) on its own canvas.
That is the Blender arrangement: FE Cycles, FE Eevee and Filament are three
entries in one list, picked where engines are picked, rather than a studio of
its own on the home screen.

The separation is enforced, not merely intended: `render-filament.js` never
mentions `FE.engines.core`, and a test fails if it does. It is not in the
workspace bundle and has no `<script>` tag, so the 3.5 MB runtime is fetched
only when Filament is actually chosen. If the download fails — or the build is
the offline one, which cannot fetch anything — the panel says so and the other
two engines still render. The workspace never depended on it.

**What is not claimed:** Filament needs a real WebGL2 context (`Engine.create()`
calls `getContext`), so it cannot be exercised headless in CI. The tests assert
the separation, the laziness, and the camera and light signatures against the
shipped `.d.ts`. They do not assert that it draws correctly; that needs a
browser.

## Build & Test Commands

```bash
# Compile/validate C++20 WASM + run the whole test suite + build production bundle
npm run build

# Run C++20 WASM + JS/Three.js test suite
npm test

# Rebuild wasm/fe_core_engine.wasm directly (uses Clang / Zig C++20 toolchain when installed)
npm run build:cpp

# Start local preview server on 0.0.0.0:3000
npm run preview

# Watch the C++ sources, rebuild incrementally and reload the running page
node scripts/dev-watch-cpp.mjs
```

The suite is 682 tests. `node scripts/build.mjs` validates the wasm against its
ABI and prints the export count it found, so a mismatch is visible in the build
log rather than only in a test.

## Editing the C++ while the studio is open

`npm run build:cpp` is incremental: it keeps one object file per translation
unit under `.cache/cpp-obj` and recompiles only the source (or, after a header
change, the whole tree) that actually changed, so a modifier edit is a few
seconds rather than a full rebuild. `npm run build` still compiles the same
objects and then bundles the client.

To see the change without losing the scene:

```bash
node scripts/dev-watch-cpp.mjs      # rebuilds on save, serves on :3000
```

then open the studio with `?hot=1`, or call

```js
FECppEngine.watchForHotReload()   // poll the dev server; swap the wasm on rebuild
await FECppEngine.reload()        // or swap it yourself, right now
```

A new wasm instance cannot be patched into a live one, so `reload()` builds a
fresh instance, replays the engine-side state into it (keyframes and the object
slot map - everything else lives in three.js and does not move), and re-runs the
modifier stack. Edit Mode is re-uploaded instead, because the newer kernel does
not own the older one's vertex table.

## Native CMake Build (Windows / macOS / Linux)

The same engine that compiles to a freestanding wasm32 module also builds as a
native static library and runs its unit tests on the host toolchain - MSVC on
Windows, GCC or Clang everywhere else. There is one source list
(`cpp/sources.cmake`, generated from the wasm build's own list and checked for
drift) so the two builds cannot disagree about which kernels exist.

```bash
cmake -S . -B build-native -DCMAKE_BUILD_TYPE=Release -DFE_WARNINGS_AS_ERRORS=ON
cmake --build build-native --parallel
ctest --test-dir build-native --output-on-failure      # suites + header hygiene
cmake --install build-native --prefix /usr/local       # lib + headers + FE::Core target
```

Options: `-DFE_BUILD_TESTS=OFF`, `-DFE_WARNINGS_AS_ERRORS=ON`, `-DFE_BUILD_SHARED=ON`.
CI builds the matrix - `g++`, `clang++` and `cl` (MSVC) - and fails on any
warning, because a warning in one compiler is how a Windows-only break gets in.

Portability lives in one header, `cpp/include/fe_portable.hpp`: every compiler
builtin the engine needs is named there and implemented per compiler family, so
a kernel never calls `__builtin_*` itself (`tests/cpp-build-parity.test.mjs`
enforces it, and compiles the MSVC branch against a stub on any machine).

## Two builds, and what each one carries

`npm run build` writes both:

- **The served app** (`build/client/`) — one bundle for the workspace and
  separate cacheable requests for the vendored engines. assimp's 4 MB runtime
  and Filament's 3.5 MB are copied but not precached: they are fetched the
  first time something needs them, then kept by the service worker.
- **`Final-Effect-3D-Standalone.html`** — a single file with no network access
  of any kind, currently ~10 MB. assimp's runtime is base64-embedded because
  the 40+ formats were chosen to work offline; Filament is *not*, because
  3.5 MB in every download for a mode most people never open is a bad trade.
  `tests/model-import.test.mjs` and `tests/filament-engine.test.mjs` assert
  both halves of that: every script the page loads is inlined, and every script
  it loads is precached by `sw.js`.

## Licence

**GPL-3.0-or-later.** Final Effect 3D is free software: you can redistribute it
and/or modify it under the terms of the GNU General Public License as published
by the Free Software Foundation, either version 3 of the License, or (at your
option) any later version. See `LICENSE` for the full text and `NOTICE` for the
third-party components that ship with it.

The project was CC0-1.0 until 2026-10-24. It changed because the components
worth reusing from Blender — the render engines, the shader node system — are
GPL, and a permissive-licence project cannot take them. Releases published
before that date remain CC0-1.0; nothing can withdraw a licence already given.
`docs/LICENSING.md` records the component-by-component rules, including what the
change unlocks and what it still cannot.

Third-party components that ship, each with its licence beside it and an entry
in `NOTICE`: three.js (MIT), three-csg-ts (MIT), meshoptimizer (MIT), assimpjs
(MIT) with assimp underneath (BSD-3-Clause), and Filament (Apache-2.0).
