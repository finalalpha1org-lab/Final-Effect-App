import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* =========================================================================
 * One engine, four toolchains
 *
 * The browser artifact is Clang-via-Zig, the native tests are whatever the host
 * has, Windows is MSVC and Emscripten is the optional fourth. Nothing links at
 * runtime between them, so the only thing that keeps them honest is that they
 * are handed the same files and the same compiler vocabulary. These tests check
 * the two things that silently drift: the source list, and __builtin_*.
 * ========================================================================= */

const builder = readFileSync('scripts/build-cpp-wasm.mjs', 'utf8');
const cmakeSources = readFileSync('cpp/sources.cmake', 'utf8');
const cmakeLists = readFileSync('CMakeLists.txt', 'utf8');

function wasmSources() {
  const start = builder.indexOf('const CPP_SOURCES = [');
  const end = builder.indexOf('];', start);
  return [...builder.slice(start, end).matchAll(/'([^']+\.cpp)'/g)].map((m) => m[1]);
}

function cmakeSourceList() {
  const start = cmakeSources.indexOf('set(FE_CORE_SOURCES');
  const end = cmakeSources.indexOf(')', start);
  return [...cmakeSources.slice(start, end).matchAll(/^\s+(cpp\/\S+\.cpp)$/gm)].map((m) => m[1]);
}

test('the wasm build and the CMake build compile the same translation units', () => {
  const wasm = wasmSources();
  const cmake = cmakeSourceList();
  assert.ok(wasm.length >= 18, `the wasm build lists ${wasm.length} sources`);
  assert.deepEqual(cmake, wasm,
    'cpp/sources.cmake has drifted from CPP_SOURCES; run `node scripts/build-cpp-wasm.mjs --sources`');
  assert.match(cmakeLists, /include\(cpp\/sources\.cmake\)/, 'CMakeLists.txt must read the shared list');
  /* Every listed file has to exist: a renamed source is caught here rather
     than as a link error in one of the four builds. */
  for (const file of wasm) assert.ok(existsSync(file), `${file} is listed but missing`);
});

test('every source file is in the list, and every listed file is a source', () => {
  const listed = new Set(cmakeSourceList());
  const onDisk = readdirSync('cpp/src').filter((n) => n.endsWith('.cpp')).map((n) => `cpp/src/${n}`);
  const missing = onDisk.filter((f) => !listed.has(f));
  assert.deepEqual(missing, [], `these sources would never be compiled: ${missing.join(', ')}`);
});

test('the engine calls no compiler builtin outside fe_portable.hpp and the wasm heap', () => {
  /* A stray __builtin_ is a Windows build that fails months later, which is the
     exact failure this header exists to prevent. The two exceptions are named:
     fe_portable.hpp (where the vocabulary is defined) and the wasm memory pair,
     which has no portable spelling at all. */
  const allowed = new Set(['cpp/include/fe_portable.hpp', 'cpp/src/fe_heap.cpp']);
  const files = [];
  for (const dir of ['cpp/src', 'cpp/include']) {
    for (const name of readdirSync(dir)) {
      if (/\.(cpp|h|hpp)$/.test(name)) files.push(`${dir}/${name}`);
    }
  }
  const offenders = [];
  for (const file of files) {
    if (allowed.has(file)) continue;
    const text = readFileSync(file, 'utf8');
    /* Comments are written in prose and mention the names; only code counts. */
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const match of code.matchAll(/__builtin_[a-z0-9_]+/g)) offenders.push(`${file}: ${match[0]}`);
  }
  assert.deepEqual(offenders, [], `move these into fe_portable.hpp: ${offenders.join(', ')}`);
});

test('the MSVC branch of fe_portable.hpp compiles and computes the right numbers', (t) => {
  let hasGpp = false;
  try { execFileSync('g++', ['--version'], { stdio: 'ignore' }); hasGpp = true; } catch {}
  if (!hasGpp) { t.skip('no g++'); return; }

  /* <intrin.h> only exists on Windows, so the branch is compiled against a
     stub whose functions are the semantic definition of the intrinsics. What
     this proves is that the hand-written floor/trunc/ceil/fabs are correct and
     that the branch parses; what it cannot prove is Microsoft's spelling, which
     CI checks on windows-latest. */
  const dir = mkdtempSync(join(tmpdir(), 'fe-msvc-'));
  writeFileSync(join(dir, 'intrin.h'), `
#ifndef STUB_INTRIN_H
#define STUB_INTRIN_H
#include <stdint.h>
#include <math.h>
typedef struct { double v; } __m128d;
typedef struct { float v; } __m128;
static inline __m128d _mm_setzero_pd(void) { __m128d r = { 0.0 }; return r; }
static inline __m128d _mm_set_sd(double x) { __m128d r = { x }; return r; }
static inline double _mm_cvtsd_f64(__m128d a) { return a.v; }
static inline __m128d _mm_sqrt_sd(__m128d a, __m128d b) { (void)a; __m128d r = { __builtin_sqrt(b.v) }; return r; }
static inline __m128 _mm_set_ss(float x) { __m128 r = { x }; return r; }
static inline float _mm_cvtss_f32(__m128 a) { return a.v; }
static inline __m128 _mm_sqrt_ss(__m128 a) { __m128 r = { __builtin_sqrtf(a.v) }; return r; }
#endif
`);
  /* Included twice on purpose: the MSVC implementations sit below the wasm
     section, and they used to sit *below* the include guard's #endif as well,
     so any translation unit that saw this header twice got a redefinition of
     every hardware_* function. g++ hides that here because the whole branch is
     compiled out on a non-MSVC target, which is exactly why it went unnoticed
     until windows-latest built it. */
  writeFileSync(join(dir, 'check.cpp'), `
#define _MSC_VER 1938
#include "fe_portable.hpp"
#include "fe_portable.hpp"
#include <stdio.h>
#include <math.h>
static int fails = 0;
static void expect(const char* what, double got, double want) {
  const bool nan_pair = got != got && want != want;
  if (got != want && !nan_pair) { printf("FAIL %s: %.17g != %.17g\\n", what, got, want); ++fails; }
}
int main() {
  const double vals[] = {0.0, 0.5, -0.5, 1.0, -1.0, 2.75, -2.75, 1234.125, -1234.125, 1e15, -1e15, 4503599627370496.0};
  for (double v : vals) {
    expect("trunc", fe::hardware_trunc(v), trunc(v));
    expect("floor", fe::hardware_floor(v), floor(v));
    expect("ceil", fe::hardware_ceil(v), ceil(v));
    expect("fabs", fe::hardware_fabs(v), fabs(v));
    expect("sqrt", fe::hardware_sqrt(fabs(v)), sqrt(fabs(v)));
  }
  expect("inf", fe::inf(), INFINITY);
  expect("nan", fe::nan(), NAN);
  expect("isfinite(1)", fe::isfinitef(1.0f), 1.0);
  expect("isfinite(inf)", fe::isfinitef(fe::inf_f()), 0.0);
  expect("isfinite(nan)", fe::isfinitef(fe::nan_f()), 0.0);
  expect("abs(-3.5)", fe::absf(-3.5f), 3.5);
  if (fails) { printf("%d failures\\n", fails); return 1; }
  printf("ok\\n");
  return 0;
}
`);
  const binary = join(dir, 'check');
  execFileSync('g++', ['-std=c++20', '-I', dir, '-I', 'cpp/include', join(dir, 'check.cpp'), '-o', binary], { stdio: 'pipe' });
  const out = execFileSync(binary, [], { encoding: 'utf8' });
  assert.match(out, /^ok$/m);
});

test('CMake is configured to build on Windows, macOS and Linux with warnings as errors', () => {
  /* MSVC has no -Wall/-Wextra and no -fno-exceptions; GCC and Clang have no
     /W4. A generator expression per compiler family is the only way one file
     works on all three, and it is easy to lose one branch in an edit. */
  assert.match(cmakeLists, /CXX_COMPILER_ID:MSVC/, 'the MSVC warning branch is missing');
  assert.match(cmakeLists, /\/W4/, 'MSVC needs its own warning level');
  assert.match(cmakeLists, /\/permissive-/, 'MSVC needs conformance mode');
  assert.match(cmakeLists, /-Wall -Wextra -Wpedantic/, 'GCC and Clang need their warning set');
  assert.match(cmakeLists, /-fno-exceptions -fno-rtti/, 'the artifact is built without them, so the native build must be too');
  assert.match(cmakeLists, /FE_WARNINGS_AS_ERRORS/, 'warnings have to be promotable to errors');
  assert.match(cmakeLists, /enable_testing\(\)/);
  /* The four-toolchain matrix is what makes the claim checkable. */
  const workflow = readFileSync('.github/workflows/build-cpp-core.yml', 'utf8');
  assert.match(workflow, /cxx: cl,/, 'CI must build with MSVC');
  assert.match(workflow, /cxx: clang\+\+/, 'CI must build with Clang');
  assert.match(workflow, /cxx: g\+\+/, 'CI must build with GCC');
  assert.match(workflow, /FE_WARNINGS_AS_ERRORS=ON/);
});

test('float-only helpers are never handed a double', () => {
  /* This is what MSVC's C4244 found, one site per CI run: a double passed to
     isfinitef/absf/minf/maxf narrows first. For isfinitef that inverts the
     test - a double above FLT_MAX becomes infinity and a finite value is
     reported as non-finite - so it is a correctness bug the other three
     compilers accept in silence. The check resolves each simple identifier
     to its nearest preceding float/double declaration. */
  const floatOnly = /(?:\b|::)(isfinitef|absf|minf|maxf|clampf|ceilf|floorf)\(([^;]*)\)/g;
  const offenders = [];
  for (const dir of ['cpp/src', 'cpp/include']) {
    for (const name of readdirSync(dir)) {
      if (!/\.(cpp|h|hpp)$/.test(name)) continue;
      const lines = readFileSync(`${dir}/${name}`, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const code = lines[i].replace(/\/\/.*$/, '');
        let m;
        while ((m = floatOnly.exec(code)) !== null) {
          for (const ident of new Set(m[2].match(/\b[a-z_][a-z0-9_]*\b/g) || [])) {
            for (let j = i; j >= Math.max(0, i - 400); j -= 1) {
              const decl = new RegExp(`\\b(double|float)\\s+${ident}\\b`).exec(lines[j]);
              if (!decl) continue;
              if (decl[1] === 'double' && ident !== 'x' && ident !== 'y' && ident !== 'z') {
                offenders.push(`${dir}/${name}:${i + 1}: ${ident} is double in ${m[1]}()`);
              }
              break;
            }
          }
        }
      }
    }
  }
  assert.deepEqual(offenders, [], `use the double form, or cast:\n  ${offenders.join('\n  ')}`);
});

test('the artifact is built without debug info, so it is reproducible', () => {
  /* Zig's clang emits DWARF by default. `.debug_line` records the absolute path
     of the compiler's own include directory, so a build on any other machine
     differs from the committed file even from identical sources - which is
     indistinguishable from a stale artifact to `git diff --exit-code`, and costs
     ~1.4 MB of the shipped download for sections the browser cannot use. */
  const script = readFileSync('scripts/build-cpp-wasm.mjs', 'utf8');
  assert.match(script, /'-g0'/, 'the artifact build must pass -g0');
  const wasm = readFileSync('wasm/fe_core_engine.wasm');
  for (const section of ['.debug_info', '.debug_line', '.debug_str']) {
    assert.ok(!wasm.includes(Buffer.from(section)), `the shipped artifact carries ${section}`);
  }
});

test('the wasm job pins the compiler that produced the committed artifact', () => {
  /* The job rebuilds the artifact and then requires `git diff --exit-code` on
     it. That only means "the artifact is current" if the rebuild is done by the
     same compiler that made it: a zig upgrade changes the bytes of a perfectly
     correct build, and the job then reports a stale artifact that is not stale.
     So the pin has to be explicit, and it has to name a version. */
  const workflow = readFileSync('.github/workflows/build-cpp-core.yml', 'utf8');
  const pin = workflow.match(/pip install "ziglang==([0-9.]+)"/);
  assert.ok(pin, 'the wasm job must pin the zig version, e.g. pip install "ziglang==0.17.1"');
  assert.match(pin[1], /^\d+\.\d+\.\d+$/, `the pin must be an exact version, got "${pin[1]}"`);
  /* And the documented build recipe must not contradict it. */
  const doc = readFileSync('docs/ENGINE-ARTIFACT.md', 'utf8') + readFileSync('docs/BUILD-TOOLCHAIN.md', 'utf8');
  if (doc.includes('ziglang==')) {
    assert.ok(doc.includes(`ziglang==${pin[1]}`),
      `the documentation pins a different zig than CI (${pin[1]})`);
  }
});

test('the test suites keep their assertions on in every build type', () => {
  /* Release defines NDEBUG, which deletes assert() - and the setup calls inside
     those asserts. That is not a warning, it is a segfault in a green CI run,
     so both suites undefine it themselves. */
  for (const suite of ['cpp/tests/fe_core_tests.cpp', 'cpp/tests/fe_editmesh_tests.cpp']) {
    const text = readFileSync(suite, 'utf8');
    assert.match(text, /#undef NDEBUG/, `${suite} must keep its assertions under -DNDEBUG`);
  }
});

test('the build-toolchain document names every library it says is not linked', () => {
  /* The document is the honest answer to "Blender links these, what about us".
     It is easy for it to age into a claim that we do have them. */
  const doc = readFileSync('docs/BUILD-TOOLCHAIN.md', 'utf8');
  for (const name of ['OpenSubdiv', 'OpenVDB', 'Embree', 'Cycles', 'FFmpeg', 'Python', 'Bullet']) {
    assert.ok(doc.includes(name), `${name} must be accounted for`);
  }
  assert.match(doc, /freestanding wasm32 module with zero imports/,
    'the reason a full library port does not fit has to be stated');
  assert.match(doc, /## What has \*not\* been done/, 'the shortfalls need their own section');
  /* And the numbers in it must still be the artifact's. */
  const bytes = readFileSync('wasm/fe_core_engine.wasm').length;
  const artifact = readFileSync('docs/ENGINE-ARTIFACT.md', 'utf8');
  assert.ok(artifact.includes(String(bytes)), 'the artifact doc must quote the shipped size');
});

test('the Three.js shim exports every THREE.* name the bundle uses', () => {
  /* A missing export does not fail the bundler: it becomes `undefined` and the
     code throws later, in the browser, on the path nobody exercised. The build
     only warns. This makes it an error instead. */
  const shim = readFileSync('src/three-global-shim.mjs', 'utf8');
  const geometry = readFileSync('src/modifier-geometry.mjs', 'utf8');
  const exported = new Set([...shim.matchAll(/^export const (\w+)/gm)].map((m) => m[1]));
  const used = new Set([...geometry.matchAll(/THREE\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
  const missing = [...used].filter((name) => !exported.has(name));
  assert.deepEqual(missing, [], `src/three-global-shim.mjs is missing: ${missing.join(', ')}`);
});
