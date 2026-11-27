# Final Effect 3D — C++20 Core Engine + Cross-Platform Mobile & Desktop Creation Suite

**Final Effect 3D** is an all-in-one 3D, Animation, Sculpting, Simulation and Rendering suite designed for **mobile editors first** (Android & iOS touch workflows, 9:16 Reels/Shorts & 16:9 Cinema) while scaling cleanly to **Desktop & Web**.

## Architecture: C++20 Core Engine + Thin HTML/JS UI

All heavy numerical, animation, rendering, sculpting, and performance systems live in a **zero-dependency, freestanding C++20 Core Engine (`cpp/`)**, compiled to standalone WebAssembly (`wasm/fe_core_engine.wasm`, 0 imports, 292 C ABI exports) for Web/PWA/Capacitor and buildable natively via **CMake (`CMakeLists.txt`)** for Android NDK, iOS, Windows, macOS, and Linux:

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
- **Modifiers**: Array, Bevel, Boolean, Build, Decimate, Edge Split, Mirror, Screw,
  Solidify, Subdivision Surface, Triangulate, Weld, Wireframe, and the deform set,
  each carrying Blender's own settings — see `docs/MODIFIER-PARITY.md` for the
  property-by-property audit. Vertex groups are a real data layer now: ten
  modifiers read one weight per vertex the way their own Blender source does.
  What is still blocked is named there too — per-face material indices,
  per-edge flags and object frames.
- **Thin HTML/JS Presentation Layer (`index.html`, `fe-cpp-engine.js`, `edit-mode.js`)**:
  - The Landscaping Studio was removed in a previous build and its home card is locked. Its C++ kernels (terrain, ocean, flora, climate, LoD, impostors, surface) and its JavaScript page are gone from the tree rather than left unreachable; the studio is being rebuilt from zero.
  - Responsive Portrait & Landscape touch UI, installable offline-capable **PWA (`manifest.webmanifest`, `sw.js`)**, and **Capacitor (`capacitor.config.json`)** configuration for native Android/iOS packaging.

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
