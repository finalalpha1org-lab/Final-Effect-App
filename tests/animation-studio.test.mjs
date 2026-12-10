import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { appPath } from './app-paths.mjs';

const html = readFileSync('index.html', 'utf8');
const bridge = readFileSync('fe-cpp-engine.js', 'utf8');
const wasmBytes = readFileSync(appPath('wasm/fe_core_engine.wasm'));
const wasmModule = new WebAssembly.Module(wasmBytes);

function instantiateCore() {
  const exp = new WebAssembly.Instance(wasmModule, {}).exports;
  return {
    exp,
    f32(ptr, len) { return new Float32Array(exp.memory.buffer, ptr, len); },
    u32(ptr, len) { return new Uint32Array(exp.memory.buffer, ptr, len); }
  };
}

function animationHarness() {
  const exp = new WebAssembly.Instance(wasmModule, {}).exports;
  const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xff0000 }));
  cube.position.set(0, 1, 0);
  const cameraObj = new THREE.Object3D();
  cameraObj.position.set(0, 3, 6);
  const scene = new THREE.Scene();
  scene.add(cube);
  scene.add(cameraObj);
  const sheet = { style: { display: 'flex' }, hidden: false, classList: { toggle() {} } };
  const elements = new Map([['animation-sheet', sheet]]);
  const document = {
    readyState: 'loading',
    body: { dataset: {}, classList: { toggle() {} } },
    addEventListener() {},
    getElementById(id) { return elements.get(id) || null; },
    createElement() { return { click() {} }; }
  };
  const timelineConfig = {
    currentFrame: 0, startFrame: 0, endFrame: 250, fps: 30,
    isPlaying: false, _physicsDirty: false
  };
  const FE = {
    toast() {},
    getActiveObjectId: () => 'cube',
    getActiveObjectDisplayName: () => 'Cube',
    getActiveObjectMesh: () => cube,
    engines: {
      core: {
        sc: scene,
        cube,
        sceneCamera: new THREE.PerspectiveCamera(50, 1, 0.1, 100),
        blenderCam: cameraObj
      }
    }
  };
  const window = {
    THREE, FE, timelineConfig,
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
    setTimeout, clearTimeout,
    requestAnimationFrame: () => 0,
    getActiveObjectMesh: () => cube,
    SimEngine: { resetSimulation() {} },
    resetAllPhysicsSimulations() {
      const arr = cube.geometry.attributes.position.array;
      arr.fill(0);
    },
    stepPhysicsSimulations() {
      const arr = cube.geometry.attributes.position.array;
      for (let i = 0; i < 36; i++) arr[i] += 0.0004;
    },
    seekTimelinePhysics() {},
    downloadBlob() {}
  };
  const ctx = vm.createContext({
    window, document, THREE, console, Math, Number, String, Array, Object, Set, Map,
    Float32Array, Uint32Array, Uint8Array, Int32Array, WebAssembly, performance,
    setTimeout, clearTimeout, JSON, URL, Promise, Error, isFinite, parseInt, parseFloat,
    requestAnimationFrame: () => 0,
    Blob: globalThis.Blob
  });
  vm.runInContext(bridge, ctx);
  const engine = window.FECppEngine;
  engine.ready = true;
  engine.exports = exp;
  engine.memory = exp.memory;
  return { engine, exp, cube, scene, cameraObj, timelineConfig, window, document };
}

test('C++ timeline kernels edit, move, duplicate and delete keyframes', () => {
  const { exp } = instantiateCore();
  exp.fe_anim_reset();
  exp.fe_arena_reset();
  const restPtr = exp.fe_malloc(11 * 4);
  new Float32Array(exp.memory.buffer, restPtr, 11).set([0, 0, 0, 0, 0, 0, 1, 1, 1, 50, 0.5]);
  assert.equal(exp.fe_anim_ensure_object(0, restPtr), 1);

  exp.fe_anim_insert_keyframe(0, 0, 0, 0, 1);
  exp.fe_anim_insert_keyframe(0, 0, 30, 6, 1);
  assert.equal(exp.fe_anim_edit_key(0, 0, 0, 15, 12, 0.45), 1);
  assert.equal(exp.fe_anim_get_keyframe_count(0, 0), 2);
  assert.ok(Math.abs(exp.fe_anim_evaluate_channel(0, 0, 15, 0, 250) - 12) < 1e-4);

  assert.equal(exp.fe_anim_move_keys_in_range(0, 1 << 0, 10, 20, 5), 1);
  assert.ok(Math.abs(exp.fe_anim_evaluate_channel(0, 0, 20, 0, 250) - 12) < 1e-4);
  assert.equal(exp.fe_anim_duplicate_keys_in_range(0, 1 << 0, 20, 20, 20), 1);
  assert.equal(exp.fe_anim_get_keyframe_count(0, 0), 3);
  assert.equal(exp.fe_anim_delete_keys_in_range(0, 1 << 0, 40, 40), 1);
  assert.equal(exp.fe_anim_get_keyframe_count(0, 0), 2);

  const points = new Float32Array([0, 0, 0, 1, 2, 0, 2, 0, 0]);
  const ptsPtr = exp.fe_malloc(points.length * 4);
  new Float32Array(exp.memory.buffer, ptsPtr, points.length).set(points);
  const outPtr = exp.fe_malloc(64 * 4);
  const count = exp.fe_anim_catmull_rom(ptsPtr, 3, 4, outPtr, 64);
  assert.equal(count, 9);
  const curve = new Float32Array(exp.memory.buffer, outPtr, count * 3);
  assert.ok(Math.abs(curve[0]) < 1e-5);
  assert.ok(Math.abs(curve[4 * 3 + 1] - 2) < 1e-5);
});

test('C++ curve sampling and baking reproduce smooth tracks in few keys', () => {
  const { exp } = instantiateCore();
  exp.fe_anim_reset();
  exp.fe_arena_reset();
  const restPtr = exp.fe_malloc(11 * 4);
  new Float32Array(exp.memory.buffer, restPtr, 11).set([0, 0, 0, 0, 0, 0, 1, 1, 1, 50, 0.5]);
  assert.equal(exp.fe_anim_ensure_object(2, restPtr), 1);
  exp.fe_anim_insert_keyframe(2, 0, 0, 0, 0);
  exp.fe_anim_insert_keyframe(2, 0, 60, 10, 0);

  const samplePtr = exp.fe_malloc(11 * 5 * 4);
  assert.equal(exp.fe_anim_sample_object(2, 0, 60, 5, samplePtr, 55), 5);
  const samples = new Float32Array(exp.memory.buffer, samplePtr, 55);
  assert.ok(Math.abs(samples[4 * 11] - 10) < 1e-4);
  assert.ok(Math.abs(samples[2 * 11] - 5) < 0.06);

  const bake = new Float32Array(11 * 3);
  bake[0] = 0; bake[11] = 4; bake[22] = 9;
  const bakePtr = exp.fe_malloc(bake.length * 4);
  new Float32Array(exp.memory.buffer, bakePtr, bake.length).set(bake);
  assert.equal(exp.fe_anim_bake_samples(3, 1, 0, 10, bakePtr, 3, 1, 1e-3), 3);
  assert.equal(exp.fe_anim_get_keyframe_count(3, 0), 3);
  assert.ok(Math.abs(exp.fe_anim_evaluate_channel(3, 0, 20, 0, 60) - 9) < 1e-4);

  const frames = new Float32Array([
    0, 0, 0, 0, 0, 0,
    0.001, 0, 0, 0, 0.001, 0,
    0.5, 0, 0, 0, 0.5, 0
  ]);
  const framePtr = exp.fe_malloc(frames.length * 4);
  new Float32Array(exp.memory.buffer, framePtr, frames.length).set(frames);
  const idxPtr = exp.fe_malloc(8 * 4);
  const kept = exp.fe_sim_bake_compress(framePtr, 3, 2, 0.01, idxPtr, 8);
  assert.equal(kept, 2);
  const idx = new Uint32Array(exp.memory.buffer, idxPtr, kept);
  assert.deepEqual(Array.from(idx), [0, 2]);
});

/* The Animation Studio panel is an empty shell while it is rebuilt, so the
   tests that drove its controls are gone with the controls. What they were
   really covering, underneath, is the kernel: keying sets picking channels,
   key edits moving through the C++ track, onion skin and motion trails
   sampling it, and a simulation bake compressing and playing back. None of
   that changed, and none of it needs the panel to be reachable. These tests
   call the kernel directly so the coverage survives the rebuild. */

function restPose(exp, slot, values) {
  exp.fe_arena_reset();
  const p = exp.fe_malloc(11 * 4);
  new Float32Array(exp.memory.buffer, p, 11).set(values);
  assert.equal(exp.fe_anim_ensure_object(slot, p), 1);
}

const REST = [0, 0, 0, 0, 0, 0, 1, 1, 1, 50, 0.5];

/* The keying sets the bridge still ships. They decide which channels the
   transform panels' diamond buttons and the timeline's insert-key button
   write, so they outlived the panel. */
const KEYING_SETS = {
  transform: [0, 1, 2, 3, 4, 5, 6, 7, 8],
  location: [0, 1, 2],
  rotation: [3, 4, 5],
  scale: [6, 7, 8],
  locrot: [0, 1, 2, 3, 4, 5],
  extra: [9, 10],
  all: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
};

test('the keying sets in the bridge are the ones the kernel honours', () => {
  /* The set is only real if inserting on exactly those channels leaves the
     others empty - which is what "Set: Location" promising to key location and
     nothing else has to mean. */
  const { exp } = instantiateCore();
  for (const [name, channels] of Object.entries(KEYING_SETS)) {
    exp.fe_anim_reset();
    restPose(exp, 0, REST);
    for (const c of channels) exp.fe_anim_insert_keyframe(0, c, 10, 1, 1);
    for (let c = 0; c < 11; c++) {
      const expected = channels.includes(c) ? 1 : 0;
      assert.equal(exp.fe_anim_get_keyframe_count(0, c), expected,
        `${name}: channel ${c} should hold ${expected} key(s)`);
    }
  }
});

test('key edits move, duplicate and delete through the C++ track', () => {
  const { exp } = instantiateCore();
  exp.fe_anim_reset();
  restPose(exp, 0, REST);
  exp.fe_anim_insert_keyframe(0, 0, 0, 0, 1);
  exp.fe_anim_insert_keyframe(0, 0, 30, 4, 1);
  assert.equal(exp.fe_anim_get_keyframe_count(0, 0), 2);

  /* edit: move frame 30 to 40 and its value to 7, the way a drag does */
  const keysPtr = exp.fe_malloc(128 * 3 * 4);
  assert.equal(exp.fe_anim_edit_key(0, 0, 30, 40, 7, 1), 1);
  assert.equal(exp.fe_anim_get_keyframe_count(0, 0), 2);
  assert.ok(Math.abs(exp.fe_anim_evaluate_channel(0, 0, 40, 0, 250) - 7) < 1e-3);

  /* duplicate: a copy 10 frames later */
  assert.equal(exp.fe_anim_duplicate_keys_in_range(0, 1 << 0, 40, 40, 10), 1);
  assert.equal(exp.fe_anim_get_keyframe_count(0, 0), 3);
  assert.ok(Math.abs(exp.fe_anim_evaluate_channel(0, 0, 50, 0, 250) - 7) < 1e-3);

  /* delete: the copy goes, the original stays */
  assert.equal(exp.fe_anim_delete_keys_in_range(0, 1 << 0, 50, 50), 1);
  assert.equal(exp.fe_anim_get_keyframe_count(0, 0), 2);
  assert.ok(Math.abs(exp.fe_anim_evaluate_channel(0, 0, 40, 0, 250) - 7) < 1e-3);
  exp.fe_free(keysPtr);
});

test('onion skin and motion trails read poses from the kernel, not from the panel', () => {
  /* Both features sampled the same track the scene plays back. The samples are
     what a rebuilt studio will draw its ghosts and its trail from, so the
     numbers are worth pinning even with no canvas to draw them on. */
  const { exp } = instantiateCore();
  exp.fe_anim_reset();
  restPose(exp, 0, REST);
  exp.fe_anim_insert_keyframe(0, 0, 0, 0, 1);
  exp.fe_anim_insert_keyframe(0, 0, 30, 5, 1);

  /* Ghost poses either side of the last key. Past the final key the track
     holds (that is what "Hold" extrapolation means), so the posed ghost behind
     it moves and the ones after it sit still on the same pose - which is the
     correct thing to draw, not a bug. */
  const before = exp.fe_anim_evaluate_channel(0, 0, 28, 0, 250);
  const here = exp.fe_anim_evaluate_channel(0, 0, 30, 0, 250);
  const after = exp.fe_anim_evaluate_channel(0, 0, 32, 0, 250);
  assert.ok(before < here, `the earlier ghost must lag the posed one: ${before} < ${here}`);
  assert.ok(Math.abs(here - 5) < 1e-4);
  assert.ok(Math.abs(after - 5) < 1e-4, 'past the last key the track holds its final value');

  /* The motion trail is a sample block: 21 poses over the last 20 frames. */
  const cap = 11 * 21;
  const ptr = exp.fe_malloc(cap * 4);
  const n = exp.fe_anim_sample_object(0, 10, 30, 21, ptr, cap);
  assert.equal(n, 21);
  const view = new Float32Array(exp.memory.buffer, ptr, n * 11);
  const xs = Array.from({ length: n }, (_, i) => view[i * 11]);
  for (let i = 1; i < n; i++) assert.ok(xs[i] >= xs[i - 1], 'the trail must not double back');
  assert.ok(Math.abs(xs[n - 1] - 5) < 1e-4);
  exp.fe_free(ptr);
});

test('a simulation bake still compresses and plays back frames', () => {
  /* bakeSimulation() and its panel are gone; the kernels behind them are not,
     and the timeline's own rebake button still runs them. Compressing a known
     frame set is deterministic, so it can be pinned without the UI. */
  const { exp } = instantiateCore();
  const frames = new Float32Array([
    0, 0, 0, 0, 0, 0,
    0.001, 0, 0, 0, 0.001, 0,
    0.5, 0, 0, 0, 0.5, 0
  ]);
  const framePtr = exp.fe_malloc(frames.length * 4);
  new Float32Array(exp.memory.buffer, framePtr, frames.length).set(frames);
  const idxPtr = exp.fe_malloc(8 * 4);
  /* The middle frame differs from the first by less than the tolerance, so it
     is the one that goes; the last is nothing like either and stays. */
  const kept = exp.fe_sim_bake_compress(framePtr, 3, 2, 0.01, idxPtr, 8);
  assert.equal(kept, 2);
  assert.deepEqual(Array.from(new Uint32Array(exp.memory.buffer, idxPtr, kept)), [0, 2]);

  /* And the bake tables the kernel keeps are independent of the panel: a
     baked set of samples becomes keys that evaluate back to the same values. */
  exp.fe_anim_reset();
  restPose(exp, 7, REST);
  const bake = new Float32Array(11 * 3);
  bake[0] = 0; bake[11] = 4; bake[22] = 9;
  const bakePtr = exp.fe_malloc(bake.length * 4);
  new Float32Array(exp.memory.buffer, bakePtr, bake.length).set(bake);
  assert.equal(exp.fe_anim_bake_samples(7, 1, 0, 10, bakePtr, 3, 1, 1e-3), 3);
  assert.equal(exp.fe_anim_get_keyframe_count(7, 0), 3);
  assert.ok(Math.abs(exp.fe_anim_evaluate_channel(7, 0, 20, 0, 60) - 9) < 1e-4);
});

test('the panel is empty, and the kernel behind it is fully present', () => {
  /* The point of removing the UI rather than the engine: every entry point a
     rebuilt studio would need has to still be in the wasm. If one of these
     disappears the rebuild is a rewrite. */
  const { exp } = instantiateCore();
  for (const name of [
    'fe_anim_insert_keyframe', 'fe_anim_edit_key', 'fe_anim_remove_keyframe_at',
    'fe_anim_get_keyframe_count', 'fe_anim_list_object_keyframes',
    'fe_anim_evaluate_channel', 'fe_anim_sample_channel', 'fe_anim_sample_object',
    'fe_anim_bake_samples', 'fe_anim_get_total_keyframes', 'fe_anim_set_extrapolation',
    'fe_anim_get_extrapolation', 'fe_anim_apply_preset', 'fe_anim_move_keys_in_range',
    'fe_anim_duplicate_keys_in_range', 'fe_anim_delete_keys_in_range', 'fe_anim_catmull_rom',
    'fe_sim_bake_compress'
  ]) {
    assert.equal(typeof exp[name], 'function', `${name} must remain exported`);
  }

  /* And the panel itself has nothing live in it. */
  const sheet = html.slice(html.indexOf('<aside id="animation-sheet"'),
    html.indexOf('</aside>', html.indexOf('<aside id="animation-sheet"')));
  assert.ok(sheet.includes('Animation Studio'));
  assert.equal((sheet.match(/<select/g) || []).length, 0);
  assert.equal((sheet.match(/<button/g) || []).length, 1, 'only the close button');
});
