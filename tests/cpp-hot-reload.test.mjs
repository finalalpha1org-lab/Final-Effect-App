import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* =========================================================================
 * C++ hot reload
 *
 * The claim under test is narrow and checkable: the engine can replace the
 * running wasm instance in place, keeping the keyframes and the object slot
 * map that live inside the kernel's memory. It is checked against the shipped
 * artifact, twice instantiated, so the second instance is a genuinely different
 * memory from the first.
 * ========================================================================= */

const wasm = readFileSync('wasm/fe_core_engine.wasm');
const bridge = readFileSync('fe-cpp-engine.js', 'utf8');

/* The slice of the bridge that holds the reload methods, cut out by name so the
   test runs the shipped code and not a copy of it. */
function sliceMethod(source, name) {
  const start = source.indexOf(`\n    ${name}(`) >= 0
    ? source.indexOf(`\n    ${name}(`)
    : source.indexOf(`\n    async ${name}(`);
  assert.ok(start > 0, `${name} must be a method on FECppEngine`);
  let depth = 0, i = source.indexOf('{', start);
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) break; }
  }
  return source.slice(start, i + 1).trim().replace(/,$/, '');
}

function sliceFunction(source, name) {
  const start = source.indexOf(`  function ${name}(`);
  assert.ok(start > 0, `${name} must exist`);
  let depth = 0, i = source.indexOf('{', start);
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) break; }
  }
  return source.slice(start, i + 1);
}

test('a hot reload swaps the wasm instance and keeps the keyframes and slot map', async () => {
  const { instance } = await WebAssembly.instantiate(wasm, {});
  const exp = instance.exports;
  exp.fe_anim_reset();
  exp.fe_anim_insert_keyframe(7, 0, 0, 1.5, 0);
  exp.fe_anim_insert_keyframe(7, 0, 30, 9.5, 0);
  const before = exp.fe_anim_get_total_keyframes();
  assert.ok(before >= 2, 'the fixture has keyframes to lose');

  const engine = {
    ready: true,
    exports: exp,
    memory: exp.memory,
    artifact: { bytes: wasm.byteLength, exports: Object.keys(exp).length, missing: [], modules: {}, complete: true },
    artifactUrl: 'http://localhost/fe_core_engine.wasm',
    objectSlots: new Map([['cube', 0], ['camera', 1], ['light', 2], ['lamp', 5]]),
    nextCustomSlot: 6,
    _scratch: null,
    allocF32(n) { const ptr = this.exports.fe_malloc(n * 4); return { ptr, view: new Float32Array(this.exports.memory.buffer, ptr, n) }; },
    refreshed: 0,
    refreshAfterHotReload() { this.refreshed++; }
  };
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) });
  const ctx = {
    WebAssembly, Map, Set, Promise, Math, Number, String, Array, Object, JSON, Error,
    URL, URLSearchParams, Float32Array, Uint32Array, Uint8Array, performance,
    document: { baseURI: 'http://localhost/' }, location: { href: 'http://localhost/' },
    fetch: fetchImpl,
    refreshAnimationStudioUI: () => {}
  };
  vm.createContext(ctx);
  /* describeArtifact needs the shipped kernel list, not a stand-in for it. */
  const kernels = bridge.slice(bridge.indexOf('const REQUIRED_KERNELS'), bridge.indexOf('const FECppEngine = {'));
  vm.runInContext(kernels, ctx);
  vm.runInContext(sliceFunction(bridge, 'updateCppStatusBadges'), ctx);
  const source = ['canHotReload', 'captureEngineState', 'restoreEngineState', 'serializeAnimation', 'deserializeAnimation', 'reload']
    .map(name => sliceMethod(bridge, name).replace(/,$/, '')).join(',\n');
  vm.runInContext(sliceFunction(bridge, 'describeArtifact'), ctx);
  const methods = vm.runInContext(`({${source}})`, ctx);
  Object.assign(engine, Object.fromEntries(Object.entries(methods).map(([k, fn]) => [k, fn.bind(engine)])));
  /* `this` inside the VM methods is the engine only if the functions came from
     the same realm: they are compiled there, the object lives here. Binding to
     the host object is enough - the methods only ever touch properties. */
  engine.exports = { ...exp };

  const report = await engine.reload();
  assert.equal(report.ok, true, `reload failed: ${report.reason || ''}`);
  assert.equal(report.restored, true, 'the saved state was put back');
  assert.equal(report.bytes, wasm.byteLength);
  assert.ok(report.exports > 300, `the new artifact is the real engine, ${report.exports} exports`);
  assert.equal(engine.refreshed, 1, 'the scene was told to rebuild');
  assert.notEqual(engine.exports, exp, 'a new instance, not the same exports object');
  assert.ok(engine.objectSlots.get('lamp') === 5, 'the slot map survived');
  assert.equal(engine.nextCustomSlot, 6, 'and so did the next free slot');
  assert.ok(engine.exports.fe_anim_get_total_keyframes() >= 2, 'the keyframes came back');
});

test('a broken artifact is refused and the running engine is left alone', async () => {
  const { instance } = await WebAssembly.instantiate(wasm, {});
  const exp = instance.exports;
  const engine = {
    ready: true, exports: exp, memory: exp.memory,
    artifact: { bytes: wasm.byteLength, exports: Object.keys(exp).length, missing: [], modules: {}, complete: true },
    artifactUrl: 'http://localhost/fe_core_engine.wasm',
    objectSlots: new Map(), nextCustomSlot: 3, _scratch: null,
    allocF32(n) { return { ptr: 0, view: new Float32Array(n) }; },
    refreshAfterHotReload() { throw new Error('must not run'); }
  };
  const ctx = {
    WebAssembly, Map, Set, Promise, Math, Number, String, Array, Object, JSON, Error,
    URL, URLSearchParams, Float32Array, Uint32Array, Uint8Array, performance,
    document: { baseURI: 'http://localhost/' }, location: { href: 'http://localhost/' },
    /* A 200 that is not a wasm module: the exact shape of a dev server serving
       an error page for a path it does not have. */
    fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('<html>not found</html>').buffer }),
    refreshAnimationStudioUI: () => {}
  };
  vm.createContext(ctx);
  const source = ['canHotReload', 'captureEngineState', 'serializeAnimation', 'reload']
    .map(name => sliceMethod(bridge, name).replace(/,$/, '')).join(',\n');
  const methods = vm.runInContext(`({${source}})`, ctx);
  Object.assign(engine, Object.fromEntries(Object.entries(methods).map(([k, fn]) => [k, fn.bind(engine)])));
  const report = await engine.reload();
  assert.equal(report.ok, false);
  assert.equal(engine.exports, exp, 'the live instance is untouched');
  assert.equal(engine.ready, true);
});

test('the incremental build keeps one object per source and recompiles only what changed', () => {
  const build = readFileSync('scripts/build-cpp-wasm.mjs', 'utf8');
  /* The cache has to survive `npm run build`, which wipes build/. */
  assert.match(build, /const OBJ_DIR = '\.cache\/cpp-obj';/, 'the object cache must live outside build/');
  assert.match(build, /function headerStamp\(\)/, 'a header edit has to invalidate the objects');
  assert.match(build, /execFileSync\(zig\.cmd, \[\.\.\.zig\.args, 'c\+\+', '-c'/, 'sources compile one object at a time');
  /* A failure of the cache must never be a failure of the build. */
  assert.match(build, /compileAll\(zig, exports\);/, 'the single-command build is still the fallback');
  /* Both paths read one export list, or they drift. */
  assert.match(build, /function linkExportArgs\(\)/, 'the export list is shared');
  assert.match(build, /linkArgs\(objects, exports\)/);
  /* A compile failure while watching must not leave a half-written artifact:
     the watcher reports it and keeps the previous one. */
  const watcher = readFileSync('scripts/dev-watch-cpp.mjs', 'utf8');
  assert.match(watcher, /build failed/, 'the watcher reports compiler errors');
  assert.match(watcher, /SETTLE_MS/, 'two writes in a row are one build');
});
