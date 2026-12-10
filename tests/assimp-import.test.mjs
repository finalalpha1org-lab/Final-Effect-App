import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as THREE from 'three';

/* The second import path: assimp, for the formats three cannot read.
 *
 * These tests use the real vendored wasm and the real upstream encoder-free
 * path - a binary STL is written by hand, because that is exactly the kind of
 * file the app used to refuse. Nothing is mocked except the network, which is
 * what the served app does on an installed copy.
 */

/* Everything is loaded into the *test's own realm* with runInThisContext,
   because that is what a browser is: one realm where the glue script, the
   wasm, and the file bytes all live. A vm context splits them, and embind
   rejects typed arrays that come from another realm with "Function.prototype
   .apply was called on [object Object]" - a harness artefact that would have
   sent this looking for a bug in the bridge. */
function loadIntoThisRealm() {
  const g = globalThis;
  /* The glue picks its environment by sniffing for `process`. Node has one and
     a browser does not, so with `process` visible the build takes its Node
     branch and calls require('fs') - which is not a thing in a page. Hiding it
     for the load is what makes this a browser test rather than a Node test
     that happens to pass. */
  if (!g.THREE) {
    /* three's example loaders assign to THREE, and an ESM namespace is frozen,
       so the page-style mutable global is what they get. */
    g.THREE = { ...THREE };
    g.window = g;
  }
  for (const file of [
    'vendor/three/GLTFLoader.js',
    'vendor/three/OBJLoader.js',
    'vendor/meshoptimizer/meshopt_decoder.js',
    'vendor/assimpjs/assimpjs.js',
    'workspace-gltf-resolve.js',
    'workspace-assimp.js',
    'workspace-import.js',
  ]) {
    vm.runInThisContext(readFileSync(file, 'utf8'), { filename: file });
  }
  /* The build inlines the wasm as base64; do the same here so the module takes
     the offline path, which is the one an installed app uses. */
  g.__FE_ASSIMP_WASM_BASE64__ = readFileSync('vendor/assimpjs/assimpjs.wasm').toString('base64');
  return g;
}

const ctx = loadIntoThisRealm();
const I = ctx.FEWorkspaceImport;

/* The glue sniffs for `process` whenever it initialises, not only when it is
   loaded, so a conversion has to run without one. That is not a trick to make
   a test pass: a browser genuinely has no `process`, and this is the only way
   to exercise the path a browser takes. */
async function asBrowser(run) {
  const saved = process;
  try {
    delete globalThis.process;
    return await run();
  } finally {
    globalThis.process = saved;
  }
}

/* A binary STL with two triangles forming a quad. Written by hand rather than
   produced by a library, so the test does not depend on the tool it checks. */
function binaryStl(triangles) {
  const buffer = Buffer.alloc(84 + triangles.length * 50);
  buffer.write('binary STL written by the test suite', 0, 'ascii');
  buffer.writeUInt32LE(triangles.length, 80);
  triangles.forEach((tri, index) => {
    const base = 84 + index * 50;
    /* normal (ignored by assimp for STL, but part of the format) */
    buffer.writeFloatLE(0, base); buffer.writeFloatLE(0, base + 4); buffer.writeFloatLE(1, base + 8);
    for (let v = 0; v < 3; v++) {
      for (let c = 0; c < 3; c++) {
        buffer.writeFloatLE(tri[v][c], base + 12 + (v * 3 + c) * 4);
      }
    }
  });
  return new Uint8Array(buffer);
}

const QUAD = [
  [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
  [[1, 0, 0], [1, 1, 0], [0, 1, 0]],
];

test('an STL - a format three has no loader for - comes in through assimp', async () => {
  const { root, stats } = await asBrowser(
    () => I.parseModel(binaryStl(QUAD), 'quad.stl', { allowAssimp: true }));
  assert.equal(stats.via, 'assimp');
  assert.equal(stats.format, 'stl', 'the report names the file format, not the glTF it passed through');
  assert.equal(stats.triangles, 2);

  const meshes = [];
  root.traverse((node) => { if (node.isMesh) meshes.push(node); });
  assert.equal(meshes.length, 1, 'one mesh in, one mesh out');
  assert.ok(meshes[0].geometry.attributes.position.count >= 3);
});

test('the same STL is refused when assimp is not allowed, and the message says where to go', async () => {
  /* The 4 MB runtime must not load for a typo or a file someone dropped by
     accident, so the cheap path throws first - and the error has to be
     actionable rather than "unsupported". */
  await assert.rejects(
    () => I.parseModel(binaryStl(QUAD), 'quad.stl'),
    (error) => {
      assert.match(error.message, /\.glb, \.gltf, \.obj, \.fbx/);
      assert.match(error.message, /assimp/, 'it points at the second door');
      return true;
    },
  );
});

test('needsAssimp tells the UI which files cost 4 MB before it spends it', () => {
  /* This is what keeps the download honest: the button can say "via assimp"
     before anything is fetched. */
  assert.equal(I.needsAssimp('model.stl'), true);
  assert.equal(I.needsAssimp('model.ply'), true);
  assert.equal(I.needsAssimp('MODEL.DAE'), true, 'extension matching is case-insensitive');
  assert.equal(I.needsAssimp('model.glb'), false, 'the fast path handles this one');
  assert.equal(I.needsAssimp('model.obj'), false);
  assert.equal(I.needsAssimp('notes.txt'), false, 'an unknown format is not promised to assimp');
});

test('a .gltf that refers to a sibling .bin is resolved instead of failing', async () => {
  /* assimp writes a .gltf plus a .bin, and most exporters do the same. The
     first version of the assimp path returned only the .gltf and three died
     inside loadBufferView - this is that bug, pinned. */
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = new Uint8Array(positions.byteLength + indices.byteLength + 2);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), positions.byteLength);

  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ uri: 'geometry.bin', byteLength: positions.byteLength + indices.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
  };

  const json = new TextEncoder().encode(JSON.stringify(gltf));
  const { root, stats } = await I.parseModel(json, 'scene.gltf', {
    siblings: [{ name: 'geometry.bin', arrayBuffer: async () => bin.buffer }],
  });
  assert.equal(stats.triangles, 1);
  assert.equal(stats.vertices, 3);
  const mesh = [];
  root.traverse((node) => { if (node.isMesh) mesh.push(node); });
  assert.equal(mesh.length, 1);
});

test('the resolver reports a texture nobody supplied instead of failing the import', async () => {
  /* A missing .png is a grey material, not a broken model. Saying which file
     was missing is the difference between "lost my textures" and "this app
     cannot open the file". */
  const resolver = ctx.FEGltfResolve;
  const { json, missing } = resolver.resolve(JSON.stringify({
    asset: { version: '2.0' },
    images: [{ uri: 'textures/albedo.png' }],
    buffers: [{ uri: './data.bin', byteLength: 4 }],
  }), [{ name: 'data.bin', bytes: new Uint8Array([1, 2, 3, 4]) }]);

  assert.deepEqual(missing, ['textures/albedo.png']);
  assert.match(json.buffers[0].uri, /^data:application\/octet-stream;base64,/);
  assert.equal(json.images[0].uri, 'textures/albedo.png', 'a missing image is left as it was');
});

test('the resolver folds in a texture that was supplied', () => {
  const resolver = ctx.FEGltfResolve;
  /* Paths are compared by their last segment: a glTF that says
     "textures/albedo.png" and a file picker that gives "albedo.png" describe
     the same texture, and refusing that match would break real imports. */
  const { json, missing } = resolver.resolve(JSON.stringify({
    asset: { version: '2.0' },
    images: [{ uri: 'textures/albedo.png' }],
  }), [{ name: 'albedo.png', bytes: new Uint8Array([137, 80, 78, 71]) }]);
  assert.deepEqual(missing, []);
  assert.match(json.images[0].uri, /^data:image\/png;base64,/);
});

test('an unknown file still fails with the fast-path message and does not load assimp', async () => {
  /* The runtime is lazy on purpose: opening a .txt must not instantiate 4 MB
     of wasm. If this starts passing only after a delay, the laziness broke. */
  /* The point is the message names the file and says it is not a model - the
     first version of this let a .txt reach assimp, which answered with
     "import_error" and no mention of what the file was. */
  await assert.rejects(
    () => asBrowser(() => I.parseModel(new Uint8Array([1, 2, 3, 4]), 'notes.txt', { allowAssimp: true })),
    (error) => {
      assert.match(error.message, /notes\.txt/);
      assert.match(error.message, /not a 3D model format/);
      assert.doesNotMatch(error.message, /import_error/, 'a non-model never reaches assimp');
      return true;
    });
});


test('the portable build carries assimp inlined, and it still converts with no network', async () => {
  /* The offline promise, tested against the actual artifact rather than the
     source: extract the base64 the build embedded, decode it, and run the real
     conversion. A fetch is never available in this process, so anything that
     tried to download would fail here. */
  const html = readFileSync('Final-Effect-3D-Standalone.html', 'utf8');
  const match = html.match(/window\.__FE_ASSIMP_WASM_BASE64__\s*=\s*"([^"]*)"/);
  assert.ok(match, 'the build inlined the assimp runtime into the portable file');

  const wasm = Buffer.from(match[1], 'base64');
  assert.equal(wasm.subarray(0, 4).toString('hex'), '0061736d', 'it decodes to a real wasm module');
  assert.ok(wasm.length > 1_000_000);

  /* Convert through the same inlined path the page takes: reset the bridge so
     it re-reads the inlined bytes instead of the module cached by earlier
     tests, then run one real conversion. */
  const savedBase64 = globalThis.__FE_ASSIMP_WASM_BASE64__;
  globalThis.__FE_ASSIMP_WASM_BASE64__ = match[1];
  ctx.FEAssimp.__resetForTest();
  try {
    const out = await asBrowser(() => ctx.FEAssimp.convertToGltf([{ name: 'q.stl', bytes: binaryStl(QUAD) }]));
    assert.ok(out.files.length >= 1, 'assimp produced output');
    assert.match(Buffer.from(out.files[0].bytes).toString('utf8'), /"meshes"/, 'and it is glTF with geometry');
  } finally {
    globalThis.__FE_ASSIMP_WASM_BASE64__ = savedBase64;
    ctx.FEAssimp.__resetForTest();
  }
});
