import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import * as THREE from 'three';

/* Model import, and the round trip that is the whole point of it: a scene
   exported to .glb goes back through the importer to the same meshes in the
   same places. The app could export these formats for a long time and never
   read one, so the importer is only correct if it agrees with the exporter. */

function loadModule(file, extra = {}) {
  const context = { THREE, ...extra };
  context.window = context;
  context.globalThis = context;
  context.TextDecoder = TextDecoder;
  context.console = console;
  vm.createContext(context);
  vm.runInContext(readFileSync(file, 'utf8'), context);
  return context;
}

const W = loadModule('workspace-export.js').FEWorkspaceExport;

/* workspace-import.js reaches for THREE.GLTFLoader, which three ships as a
   separate UMD example file that attaches itself to the global. Loading it the
   same way the <script> tag does keeps the test honest about the wiring. */
function importModule() {
  /* The UMD loader does `THREE.GLTFLoader = GLTFLoader`, and the ESM namespace
     object that `import * as THREE` gives you is frozen - assigning to it throws
     in strict mode and silently fails otherwise. The page has the same situation
     only in the other direction (its THREE is the global the minified build
     makes), so the fix here is a plain mutable copy, which is also what the
     browser global is. */
  const THREE_MUTABLE = { ...THREE };
  const context = { THREE: THREE_MUTABLE, TextDecoder, console, Uint8Array, Uint32Array, Uint16Array, Float32Array, ArrayBuffer, DataView, Promise, Error, Math, WebAssembly };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  /* GLTFLoader is ESM in this three version; the UMD copy under vendor/ is what
     the page loads. Use the vendored one so the test exercises the real file. */
  vm.runInContext(readFileSync('vendor/three/GLTFLoader.js', 'utf8'), context);
  vm.runInContext(readFileSync('vendor/three/OBJLoader.js', 'utf8'), context);
  /* The meshopt decoder is a plain UMD script that assigns
     self.MeshoptDecoder; loading it here is what the <script> tag does. */
  vm.runInContext(readFileSync('vendor/meshoptimizer/meshopt_decoder.js', 'utf8'), context);
  vm.runInContext(readFileSync('workspace-import.js', 'utf8'), context);
  return context.FEWorkspaceImport;
}

const I = importModule();

function boxNode(name, offset) {
  const geometry = new THREE.BoxGeometry(2, 2, 2);
  const positions = [], normals = [], uvs = [], indices = [];
  const pos = geometry.attributes.position, nrm = geometry.attributes.normal, uv = geometry.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    positions.push(pos.getX(i) + offset, pos.getY(i), pos.getZ(i));
    normals.push(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
    uvs.push(uv.getX(i), uv.getY(i));
  }
  const idx = geometry.index.array;
  for (let i = 0; i < idx.length; i++) indices.push(idx[i]);
  return {
    name,
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    indices: new Uint32Array(indices),
    vertexCount: pos.count,
    material: W.describeMaterial(new THREE.MeshStandardMaterial(), 0),
  };
}

test('a .glb this app exports is a .glb this app can import', async () => {
  const nodes = [boxNode('Box_1', 0), boxNode('Box_2', 5)];
  const glb = W.buildGLB(nodes, { sceneName: 'Round trip' });
  assert.equal(new Uint32Array(glb.buffer, glb.byteOffset, 1)[0], 0x46546c67, 'the export is a real GLB');

  const { root, stats } = await I.parseModel(glb, 'round-trip.glb');
  assert.equal(stats.format, 'glb');
  assert.equal(stats.meshes, 2, 'both meshes came back');
  const meshes = root.children.filter((c) => c.isMesh);
  assert.equal(meshes.length, 2);

  /* Same geometry, vertex for vertex, and the offset survived. */
  const positions = meshes.map((m) => m.geometry.attributes.position);
  const counts = positions.map((p) => p.count).sort((a, b) => a - b);
  assert.deepEqual(counts, [24, 24], 'a cube is 24 split vertices on both sides');

  const xs = [];
  for (const p of positions) for (let i = 0; i < p.count; i++) xs.push(p.getX(i));
  assert.ok(Math.abs(Math.min(...xs) - (-1)) < 1e-5, 'the first box still spans -1..1');
  assert.ok(Math.abs(Math.max(...xs) - 6) < 1e-5, 'the second box is still offset by 5');
});

test('the importer reports what it read instead of guessing later', async () => {
  const glb = W.buildGLB([boxNode('Solo', 0)], {});
  const { stats } = await I.parseModel(glb, 'solo.glb');
  assert.equal(stats.meshes, 1);
  assert.equal(stats.triangles, 12, 'a cube is twelve triangles');
  assert.equal(stats.vertices, 24);
});

test('the format is sniffed from the bytes, not trusted from the name', async () => {
  const glb = W.buildGLB([boxNode('Misnamed', 0)], {});
  /* A GLB saved as .obj must still be read as a GLB - browsers routinely report
     an empty type and the name is only a hint. */
  const { stats } = await I.parseModel(glb, 'actually-a-glb.obj');
  assert.equal(stats.format, 'glb');
  assert.equal(stats.meshes, 1);
});

test('an unreadable file fails with a message that names the formats it takes', async () => {
  const junk = new TextEncoder().encode('this is not a model');
  await assert.rejects(() => I.parseModel(junk.buffer, 'notes.txt'), /Supported: \.glb, \.gltf, \.obj, \.fbx/);
});

test('a model with no geometry is refused rather than added as an empty object', async () => {
  const empty = W.buildGLB([], {});
  await assert.rejects(() => I.parseModel(empty, 'empty.glb'), /no mesh geometry/);
});

test('an OBJ from anywhere else comes in as geometry', async () => {
  /* Not a round trip - we do not export OBJ with normals reliably enough to
     assert against - but the other half of "import": a file this app did not
     write has to load. */
  const text = [
    'o Pyramid',
    'v 0 0 0', 'v 1 0 0', 'v 0 1 0', 'v 1 1 0',
    'f 1 2 3', 'f 2 4 3',
  ].join('\n');
  const bytes = new TextEncoder().encode(text);
  const { stats } = await I.parseModel(bytes, 'pyramid.obj');
  assert.equal(stats.format, 'obj');
  assert.equal(stats.meshes, 1);
  assert.equal(stats.triangles, 2);
});

test('a Draco-compressed file says what is missing, in words', async () => {
  /* The build bundles no Draco decoder, and three's own failure for that is a
     stack trace. The importer stubs the decoder so the file fails with the
     thing a person can act on. This asserts the stub's own message rather than
     a real Draco file, because producing one needs the encoder we do not ship. */
  const stubbed = I.__stubDecoderForTest('Draco');
  await assert.rejects(() => stubbed.decode(), /uses Draco compression.*does not bundle/s);
});

test('every vendored loader the page loads is also inlined into the portable file', async () => {
  /* The single-file build has no network: build.mjs inlines each
     vendor/three/*.js by matching it against THREE_VENDOR. A loader with a
     <script> tag but no entry there works in the dev server and fails in the
     portable file - the one people actually hand around. */
  const html = readFileSync('index.html', 'utf8');
  const build = readFileSync('scripts/build.mjs', 'utf8');
  const listed = new Set([...build.matchAll(/\["([\w.]+)", "node_modules\/three\//g)].map(m => m[1]));
  const referenced = [...html.matchAll(/src="vendor\/three\/([\w.]+)"/g)].map(m => m[1]);
  assert.ok(referenced.length >= 6, 'the page loads the vendored three scripts');
  for (const name of referenced) {
    assert.ok(listed.has(name), `${name} is loaded but never inlined into the portable build`);
  }
  for (const needed of ['GLTFLoader.js', 'OBJLoader.js']) {
    assert.ok(referenced.includes(needed), `${needed} must be loaded, or its import format cannot work`);
  }

  /* Anything else the page loads from vendor/ is inlined by its own rule, and
     needs the same check - a meshopt decoder left as an external src would
     make compressed glTF work in dev and fail in the portable file. */
  const build2 = readFileSync('scripts/build.mjs', 'utf8');
  const inliner = build2.slice(build2.indexOf('function inlineVendoredThree'));
  const inlinerBody = inliner.slice(0, inliner.indexOf('\n}\n'));
  const vendorScripts = [...html.matchAll(/src="(vendor\/(?!three\/)[^"]+)"/g)].map(m => m[1]);
  assert.ok(vendorScripts.length >= 1, 'the page loads at least one non-three vendored script');
  for (const src of vendorScripts) {
    /* The read has to happen in the inliner, not merely be mentioned in the
       file: copying a file into build/client does not put it inside the
       single-file HTML. */
    assert.ok(inlinerBody.includes(src), `${src} is loaded but inlineVendoredThree never inlines it`);
  }
});

test('a meshopt-compressed glTF decodes to the same geometry as the plain one', async () => {
  /* EXT_meshopt_compression is what glTF exporters emit when told to compress,
     so "the app cannot open compressed files" is a real hole, not a corner.
     The fixture is built with the upstream encoder; the two files describe the
     same quad, so equal stats is the assertion that decoding actually ran. */
  const plain = await I.parseModel(new Uint8Array(readFileSync('tests/fixtures/quad-plain.gltf')), 'quad.gltf');
  const packed = await I.parseModel(new Uint8Array(readFileSync('tests/fixtures/quad-meshopt.gltf')), 'quad.gltf');
  assert.equal(packed.stats.vertices, plain.stats.vertices);
  assert.equal(packed.stats.triangles, plain.stats.triangles);
  assert.equal(packed.stats.triangles, 2);
  assert.equal(packed.stats.vertices, 4);

  /* Same positions, not just the same counts. */
  const read = root => {
    let mesh; root.traverse(o => { if (o.isMesh && !mesh) mesh = o; });
    return [...mesh.geometry.attributes.position.array];
  };
  const a = read(plain.root), b = read(packed.root);
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-6, `vertex component ${i} differs`);
});

test('the same compressed file without the decoder fails, so the previous test means something', async () => {
  /* Guards against the fixture quietly becoming uncompressed: a decoder-less
     context must refuse the file. Without this, the decode test would pass on a
     plain file and never notice. */
  const THREE_MUTABLE = { ...THREE };
  const context = { THREE: THREE_MUTABLE, TextDecoder, console, Uint8Array, Uint32Array, Uint16Array,
    Float32Array, ArrayBuffer, DataView, Promise, Error, Math, WebAssembly };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(readFileSync('vendor/three/GLTFLoader.js', 'utf8'), context);
  vm.runInContext(readFileSync('workspace-import.js', 'utf8'), context); /* no decoder */
  const bytes = new Uint8Array(readFileSync('tests/fixtures/quad-meshopt.gltf'));
  await assert.rejects(() => context.FEWorkspaceImport.parseModel(bytes, 'quad.gltf'), /meshopt/i);
});

test('the offline install caches every script the page loads', async () => {
  /* The service worker precaches CORE_ASSETS. A new <script src> that is not
     on that list still works online and 404s from the cache when the app is
     installed, which is the state most people run the studio in. The existing
     check names a few files by hand; this one derives the list from index.html
     so the next file added cannot be forgotten. */
  const html = readFileSync('index.html', 'utf8');
  const sw = readFileSync('sw.js', 'utf8');
  const referenced = [...html.matchAll(/src="((?:vendor\/|\.\/)?[\w./-]+\.js)"/g)].map(m => m[1]);
  const local = referenced.filter(src => !/^https?:/.test(src));
  assert.ok(local.length >= 4, 'the page loads local scripts');
  for (const src of local) {
    assert.ok(sw.includes(`'./${src.replace(/^\.\//, '')}'`), `${src} is loaded but not precached by sw.js`);
  }
});

test('a model can go round the loop twice without drifting', async () => {
  /* The user's case is not one hop: a file the app wrote has to come back in,
     be exportable again, and survive that too. A single round trip would pass
     even if re-export lost a normal or re-based an offset, so this walks the
     loop a second time and compares every stage. */
  const first = W.buildGLB([boxNode('Loop_A', 0), boxNode('Loop_B', 5)], { sceneName: 'Loop' });

  const read = (root) => {
    const meshes = [];
    root.traverse((o) => { if (o.isMesh) meshes.push(o); });
    return meshes.map((m) => ({
      positions: [...m.geometry.attributes.position.array],
      normals: m.geometry.attributes.normal ? [...m.geometry.attributes.normal.array] : [],
      uvs: m.geometry.attributes.uv ? [...m.geometry.attributes.uv.array] : [],
      indices: m.geometry.index ? [...m.geometry.index.array] : [],
    }));
  };

  const pass1 = await I.parseModel(first, 'loop-1.glb');
  const geom1 = read(pass1.root);
  assert.equal(geom1.length, 2, 'two meshes after the first import');

  /* Re-export exactly what the importer produced, in the shape buildGLB takes:
     one plain node per imported mesh, world matrix already baked in. */
  const nodes = geom1.map((g, i) => {
    /* Carry the attributes the importer actually produced. Exporting zeroed
       normals would still pass a position check while proving much less. */
    assert.ok(g.normals.length === g.positions.length, `mesh ${i} came back with normals`);
    assert.ok(g.uvs.length === (g.positions.length / 3) * 2, `mesh ${i} came back with uvs`);
    return {
      name: `Re_${i}`,
      positions: new Float32Array(g.positions),
      normals: new Float32Array(g.normals),
      uvs: new Float32Array(g.uvs),
      indices: new Uint32Array(g.indices),
      vertexCount: g.positions.length / 3,
      material: W.describeMaterial(new THREE.MeshStandardMaterial(), 0),
    };
  });
  const second = W.buildGLB(nodes, { sceneName: 'Loop 2' });
  const pass2 = await I.parseModel(second, 'loop-2.glb');
  const geom2 = read(pass2.root);

  assert.equal(geom2.length, geom1.length, 'the same number of meshes came back');
  for (let i = 0; i < geom1.length; i++) {
    const before = geom1[i].positions.slice().sort((a, b) => a - b);
    const after = geom2[i].positions.slice().sort((a, b) => a - b);
    assert.equal(after.length, before.length, `mesh ${i} kept its vertex count`);
    for (let j = 0; j < after.length; j++) {
      assert.ok(Math.abs(after[j] - before[j]) < 1e-5, `mesh ${i} coordinate ${j} drifted: ${before[j]} -> ${after[j]}`);
    }
    /* Normals are the attribute a careless re-export loses first, and a mesh
       without them lights flat. */
    assert.equal(geom2[i].normals.length, geom1[i].normals.length, `mesh ${i} kept its normals`);
    for (let j = 0; j < geom2[i].normals.length; j++) {
      assert.ok(Math.abs(geom2[i].normals[j] - geom1[i].normals[j]) < 1e-3, `mesh ${i} normal ${j} drifted`);
    }
  }
});
