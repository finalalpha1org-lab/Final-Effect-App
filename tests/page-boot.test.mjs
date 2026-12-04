import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* =========================================================================
 * The page, without a browser
 *
 * Three real accidents in this project looked like "the app is blank": a script
 * that referenced a variable that no longer existed, a helper that loaded
 * before the bridge it attaches to, and a Three.js export the bundler silently
 * turned into `undefined`. None of them failed a unit test, because the unit
 * tests test kernels. This runs the actual script list from index.html, in
 * order, against the real Three.js and the real engine, and fails on the throw.
 * ========================================================================= */


const three = readFileSync('vendor/three/three.min.js', 'utf8');
const noop = () => {};
const element = () => ({
  style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
  appendChild: noop, removeChild: noop, setAttribute: noop, removeAttribute: noop,
  addEventListener: noop, removeEventListener: noop, getContext: () => null,
  getBoundingClientRect: () => ({ width: 0, height: 0, left: 0, top: 0 }),
  querySelectorAll: () => [], querySelector: () => null, children: [],
  width: 0, height: 0, dataset: {}, textContent: '', innerHTML: '',
});
const makeCtx = () => {
  const ctx = {
    console: { log: noop, warn: noop, error: noop, info: noop },
    Math, JSON, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop, navigator: { userAgent: 'node' },
    performance: { now: () => 0 }, addEventListener: noop, removeEventListener: noop,
    dispatchEvent: () => true, matchMedia: () => ({ matches: false, addEventListener: noop }),
    document: { createElementNS: () => element(), createElement: () => element() },
    self: null, window: null, globalThis: null,
  };
  ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
  return ctx;
};
function makeThree() {
  const threeCtx = makeCtx();
  vm.createContext(threeCtx);
  vm.runInContext(three, threeCtx);
  return threeCtx.THREE;
}

function makePageContext(THREE) {
const ctx = makeCtx();
ctx.THREE = THREE;
Object.assign(ctx, {
  document: {
    readyState: 'loading', addEventListener: noop, removeEventListener: noop,
    getElementById: () => null, querySelectorAll: () => [], querySelector: () => null,
    createElement: () => element(), createElementNS: () => element(),
    body: { ...element(), dataset: {} }, documentElement: { style: {} }, head: element(),
  },
  location: { href: 'http://localhost/', search: '', protocol: 'http:', hostname: 'localhost' },
  fetch: async () => { throw new Error('offline'); },
  WebAssembly, Float32Array, Uint32Array, Uint8Array, Uint8ClampedArray, ArrayBuffer, DataView,
  Promise, Map, Set, WeakMap, Date, Number, String, Array, Object, Error, TypeError, RegExp,
  isNaN, isFinite, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
  Blob: class {}, URL, Image: class {}, requestIdleCallback: () => 0,
  localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
});
ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
vm.createContext(ctx);
return ctx;
}

const ctx = makePageContext(makeThree());

test('every studio script loads in the page order, with the real engine behind it', async () => {
  const scripts = ['fe-icons.js', 'edit-mode.js', 'render-capture.js', 'render-preview.js',
    'render-export.js', 'workspace-export.js', 'fe-taa.js', 'volume-atlas.js', 'volume-library.js',
    'simulationCore.js', 'modifier-engine.js', 'fe-poly.js', 'fe-project.js',
    'fe-hot-reload.js', 'fe-cpp-engine.js'];
  const loaded = [];
  for (const file of scripts) {
    /* A script that throws on load takes the rest of the page with it, and a
       ReferenceError from a half-finished edit is exactly the shape of it. */
    assert.doesNotThrow(() => { vm.runInContext(readFileSync(file, 'utf8'), ctx); }, `${file} must load cleanly`);
    loaded.push(file);
  }
  assert.deepEqual(loaded, scripts);
  for (const name of ['FECppEngine', 'FEEditMode', 'FEGeometryModifiers', 'FEPoly', 'FEProject']) {
    assert.ok(name in ctx, `${name} must be registered by the time the scripts run`);
  }
  /* The hot reload helper attaches itself to the bridge whichever loads first;
     before the bridge it does so on a microtask, so let one run. */
  assert.equal(typeof ctx.FEHotReload?.start, 'function', 'FEHotReload must be wired to the engine');
  await Promise.resolve(); await Promise.resolve();
  assert.equal(typeof ctx.FECppEngine.watchForHotReload, 'function', 'the bridge must expose the watch');
});

test('the bundle order also wires the hot reload: helper before bridge', async () => {
  /* The bundle is built in one file, so fe-hot-reload.js runs before
     fe-cpp-engine.js inside it. The microtask attach is what makes that work,
     and this is the only test that runs the bundled order rather than the
     <script> order (which the page controls). */
  const three = makeThree();
  const ctx = makePageContext(three);
  const bundle = readFileSync('build/client/workspace-app.js', 'utf8');
  assert.doesNotThrow(() => vm.runInContext(bundle, ctx), 'the bundle must load');
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(typeof ctx.FECppEngine, 'object', 'the bridge is registered');
  assert.equal(typeof ctx.FEHotReload?.start, 'function', 'the helper is registered');
  assert.equal(typeof ctx.FECppEngine.watchForHotReload, 'function',
    'the helper must attach to the bridge even though it runs first in the bundle');
});
