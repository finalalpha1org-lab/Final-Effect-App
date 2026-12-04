# How the engine is built, and what it is not

The user's point is correct and worth writing down plainly: Blender is not one
program, it is a build system that links a few dozen libraries into one binary,
and the interesting question for us is which of those the engine can actually
carry.

## What Blender is made of, and what that requires

| Library | What it does in Blender | Why a full port is out of reach here |
|---|---|---|
| **OpenSubdiv** | Catmull-Clark / OpenSubdiv evaluation on CPU and GPU | Needs a C/C++ library with its own build; would have to be compiled into the wasm artifact, which is freestanding (0 imports, no libc). A real OpenSubdiv port is a multi-month project on its own. |
| **OpenVDB** | sparse volumetric grids, pyro caching | C++ with `Boost` and `TBB`; also a runtime format dependency for cached files. |
| **Embree** | BVH construction and traversal for ray queries | x86/ARM SIMD kernels, several MB, thread pool. Our BVH is in `cpp/src/fe_modifiers.cpp` and `fe_renderer.cpp` and is deliberately small. |
| **Cycles** | the path tracer | Its own kernel language and a build that compiles to CPU, CUDA, OptiX, Metal and HIP. Our tracer is `fe_renderer.cpp`: progressive, denoised, CPU-only. |
| **FFmpeg** | decode/encode for the sequence editor and video output | A C library with hundreds of codecs. Our export path writes PNG/ZIP/OBJ/MTL and GIF in `fe_export.cpp`; it does not decode video. |
| **Python** | the API and the add-on system | Not embeddable in a 2 MB freestanding wasm module in any useful way, and it is the one part of Blender that is *not* a compiled kernel. |
| **Bullet** | rigid body simulation | We have our own XPBD/PBF/FLIP kernels in `fe_simulation.cpp` and `fe_flip.cpp`. |

Linking those into one binary is what CMake does for Blender, and it is a
different engineering problem from the one this repository has: the artifact
here is a **single freestanding wasm32 module with zero imports**, so it can be
instantiated on an iPhone Safari tab with no loader, no filesystem and no
headers. Every library above would break that property. That is a genuine
trade, not an oversight, and the reason the modelers below are ports rather
than a vendored library.

## What we do have, and how it is built

The engine is C++20 in `cpp/src` (18 translation units, ~130k lines with the
edit mesh) plus a thin HTML/JS UI that only marshals buffers. It is built four
ways:

| Target | Toolchain | Entry point |
|---|---|---|
| Browser artifact | Clang via Zig, `wasm32-freestanding -nostdlib` | `npm run build:cpp` → `wasm/fe_core_engine.wasm` |
| Native library + tests | CMake → MSVC / GCC / Clang | `cmake -S . -B build-native` |
| Native tests on Linux | the same CMake project | `ctest --test-dir build-native` |
| Emscripten (optional) | `emcmake cmake` | not shipped; the CMake project has the flags |

One consequence of the wasm32 target is worth stating because it bounds what a
native test can prove: the modifier session hands out its buffer addresses as
`uint32_t` (`fe_mod_in_pos_ptr` and the rest), which is exact on wasm32 and
truncates a 64-bit host pointer. The native suite therefore covers the math, the
renderer, the edit mesh, the animation engine and the polyfill directly, and the
modifier kernels are covered by the Node suite that instantiates the shipped
`.wasm` (`tests/weighted-normal.test.mjs` and the other per-modifier files)
against references transcribed from Blender's sources. Widening the pointer
returns to `uintptr_t` would let `ctest` drive the session too; it is an ABI
change, so it is not being smuggled in under a modifier port.

`cpp/sources.cmake` is generated from the wasm build's own source list and the
wasm build refuses to run if the two have drifted, so "it compiles here but not
there" cannot be a difference in which files are in the build.

### What being freestanding costs

- No `<math.h>`: `fe_math.hpp` and `fe_math64.hpp` carry minimax sin/cos/tan,
  atan2, exp2/log2/pow for floats and accurate exp/log/pow for doubles. The
  test suite checks them against the host library.
- No `memcpy` from libc: `fe_wasm_exports.cpp` provides one, and the portable
  header provides `float_bits`/`bits_float` so type puns never need a header.
- No heap: `fe_heap.cpp` grows wasm memory a page at a time from `__heap_base`,
  which is why the 64 MiB reservation can be measured rather than guessed.
- No compiler builtins outside `cpp/include/fe_portable.hpp`. That is not
  tidiness: `__builtin_sqrt` does not exist on MSVC, and a stray one is a
  Windows build that fails long after the commit that added it. A test walks the
  tree and fails on any builtin outside the two files that are allowed to have
  them.

### What has *not* been done

- **No OpenSubdiv.** Subdivision is `fe_modifiers.cpp`'s own Catmull-Clark /
  simple subdivision, matching Blender's *result* for the meshes and levels the
  editor offers, not its evaluation cache (no GPU tessellation, no creases).
- **No OpenVDB and no Embree.** The volume solver is a 16³–64³ MAC grid in
  `fe_volumetrics.cpp`; the raytracer walks `fe_renderer.cpp`'s own BVH.
- **No FFmpeg.** Video export writes a ZIP of PNGs (or an animated GIF); it does
  not encode MP4.
- **No Python API.** The UI is HTML/JS, and there is no scripting surface.

## The C++ layer is the engine

Nothing in a modifier, a mesh operation, a simulation step or a render pass runs
in JavaScript when the artifact is present. `src/modifier-geometry.mjs` contains
a JavaScript implementation of every modifier as a *fallback* for a browser
that refuses wasm; the C++ path is what ships and what the tests measure first.
