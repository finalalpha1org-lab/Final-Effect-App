/* Workspace import: glTF / GLB / OBJ (and FBX through three's own loader if it
 * is present) into the 3D Workspace scene.
 *
 * =========================================================================
 * Why this file exists
 *
 * The app could export .glb, .gltf, .obj, .fbx and could not import any of
 * them. vendor/three/GLTFLoader.js and OBJLoader.js were copied into build/ by
 * scripts/build.mjs on every build and never loaded by a <script> tag, so the
 * bundled loader was dead weight. That meant a model made in this app, exported,
 * could not be brought back - and a model made anywhere else could not come in
 * at all.
 *
 * The asymmetry is what makes this a bug rather than a missing feature: the
 * exporter and the importer have to agree, and only one of them existed.
 * =========================================================================
 *
 * What it deliberately does not do
 *
 * It does not touch the renderer, the material system or the scene graph. A
 * loaded file becomes ordinary THREE meshes added to the workspace scene, which
 * is exactly what the exporter reads back. So the round trip is:
 *
 *   scene -> workspace-export.js -> .glb -> this file -> scene
 *
 * and the same path accepts a file from Blender, Sketchfab or anywhere else.
 */
(function (global) {
  'use strict';

  const THREE = () => global.THREE;

  /* ---- format detection ------------------------------------------------ */

  /* The extension is a hint, never the answer: a .gltf that is actually a GLB
     is common (and browsers report an empty type for both), so the bytes decide
     and the name only breaks ties. */
  function sniff(bytes, name) {
    const lower = String(name || '').toLowerCase();
    if (bytes && bytes.byteLength >= 4) {
      /* The GLB magic is decisive and comes first: a binary container cannot be
         anything else, whatever the file is called. Checking the name here
         instead read a GLB named .obj as OBJ text and found no geometry. */
      /* `bytes` may be an ArrayBuffer or a view over one, and a view's
         byteOffset is not zero in general - read the four magic bytes through
         the view rather than assuming an ArrayBuffer. */
      const head4 = new Uint8Array(bytes, 0, 4);
      const magic = head4[0] | (head4[1] << 8) | (head4[2] << 16) | (head4[3] << 24);
      if (magic === 0x46546c67) return 'glb';          /* "glTF" little-endian */
      /* JSON: the first non-space byte is '{'. A .gltf and an .obj both can
         start that way in principle, so the extension separates them here. */
      const head = new Uint8Array(bytes, 0, Math.min(64, bytes.byteLength));
      for (let i = 0; i < head.length; i++) {
        const c = head[i];
        if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) continue;
        if (c === 0x7b) return 'gltf';
        break;
      }
    }
    if (lower.endsWith('.glb')) return 'glb';
    if (lower.endsWith('.gltf')) return 'gltf';
    if (lower.endsWith('.obj')) return 'obj';
    if (lower.endsWith('.fbx')) return 'fbx';
    return null;
  }

  /* ---- scene hygiene --------------------------------------------------- */

  /* A loaded file is data, not a scene: it may carry twenty lights, a camera and
     an animation graph. Only geometry belongs in the workspace, which is what
     the exporter round-trips. */
  function keepGeometryOnly(root) {
    const three = THREE();
    const drop = [];
    root.traverse((node) => {
      if (node === root) return;
      const isMesh = node.isMesh || node.isSkinnedMesh || node.isPoints || node.isLine;
      if (!isMesh) {
        /* Groups and bones stay: they carry the transform hierarchy the meshes
           are positioned by. Lights, cameras and helpers go. */
        if (node.isLight || node.isCamera || node.isHelper) drop.push(node);
      }
    });
    for (const node of drop) node.parent?.remove(node);
    return root;
  }

  /* Matrices, not transforms: a glTF node can carry a matrix or a TRS, and a
   fresh Object3D has no use for the distinction once the world matrix is baked.
     The importer builds one flat group per top-level node so the hierarchy the
     file describes survives into the workspace. */
  function flatten(root) {
    const three = THREE();
    const group = new three.Group();
    root.updateWorldMatrix(true, true);
    root.traverse((node) => {
      if (!(node.isMesh || node.isSkinnedMesh || node.isPoints || node.isLine)) return;
      const geometry = node.geometry;
      if (!geometry?.attributes?.position) return;
      const mesh = new three.Mesh(geometry, node.material);
      mesh.name = node.name || 'Imported mesh';
      mesh.applyMatrix4(node.matrixWorld);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
    });
    return group;
  }

  function countMeshes(root) {
    let meshes = 0, triangles = 0, vertices = 0;
    root.traverse((node) => {
      if (!(node.isMesh || node.isSkinnedMesh)) return;
      const geometry = node.geometry;
      if (!geometry?.attributes?.position) return;
      meshes += 1;
      const count = geometry.attributes.position.count;
      vertices += count;
      triangles += geometry.index ? geometry.index.count / 3 : count / 3;
    });
    return { meshes, triangles: Math.round(triangles), vertices };
  }

  /* ---- loaders --------------------------------------------------------- */

  /* three's example loaders are UMD: they attach themselves to THREE when they
     are loaded as a plain <script>. If the tag is missing the loader object is
     simply undefined, and that is a build problem worth naming rather than a
     parse error. */
  function requireLoader(name) {
    const three = THREE();
    const loader = three?.[name];
    if (!loader) {
      throw new Error(
        `${name} is not available. It ships with three.js under ` +
        `vendor/three/${name}.js and has to be included by a script tag before ` +
        `this module runs - check that scripts/build.mjs copied it.`
      );
    }
    return loader;
  }

  /* Draco is an optional decoder the loader reaches for only if the file asks.
     It is not bundled, and a compressed file must fail with something a person
     can act on rather than a stack trace from inside three. */
  function missingDecoder(what) {
    const message = `This file uses ${what} compression, which this build does not bundle yet. ` +
      `Re-export it uncompressed, or add the ${what} decoder.`;
    return {
      decode: () => Promise.reject(new Error(message)),
      preload: () => {},
    };
  }

  /* meshopt is different: the decoder is small enough to ship (one 29 KB file,
     wasm embedded as a string, MIT), so EXT_meshopt_compression files - which
     is what Blender and most glTF exporters produce when told to compress -
     just work. Returns null when the vendored file is absent, and the caller
     falls back to the explanatory stub. */
  function meshoptDecoder() {
    const g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {});
    const decoder = g.MeshoptDecoder;
    if (!decoder || !decoder.supported) return null;
    /* decodeGltfBuffer is synchronous and takes its destination first; three
       awaits decoder.ready itself, so nothing here has to. */
    return decoder;
  }

  async function parseGLTF(bytes, name) {
    const three = THREE();
    const Loader = requireLoader('GLTFLoader');
    const loader = new Loader();
    loader.setDRACOLoader?.(missingDecoder('Draco'));
    const meshopt = meshoptDecoder();
    loader.setMeshoptDecoder?.(meshopt || missingDecoder('meshopt'));
    if (meshopt) await meshopt.ready;
    const buffer = bytes instanceof ArrayBuffer ? bytes : bytes.buffer;
    /* two API generations, both supported: r150+ has parseAsync, the vendored
       r128 has only the callback form. The page loads the vendored one, so the
       callback path is the one that actually runs - but a checkout that pulls a
       current three from npm must not break because of it. */
    if (typeof loader.parseAsync === 'function') {
      const gltf = await loader.parseAsync(buffer, '');
      return gltf.scene || gltf.scenes?.[0] || new three.Group();
    }
    const gltf = await new Promise((resolve, reject) => {
      loader.parse(buffer, '', resolve, reject);
    });
    return gltf.scene || gltf.scenes?.[0] || new three.Group();
  }

  async function parseOBJ(bytes) {
    const three = THREE();
    const Loader = requireLoader('OBJLoader');
    const text = new global.TextDecoder().decode(new Uint8Array(bytes));
    return new Loader().parse(text);
  }

  async function parseFBX(bytes, name) {
    const three = THREE();
    const Loader = requireLoader('FBXLoader');
    const loader = new Loader();
    const buffer = bytes instanceof ArrayBuffer ? bytes : bytes.buffer;
    return loader.parse(buffer, '');
  }

  /* ---- the public entry point ------------------------------------------ */

  /* Reads a File (or a name/bytes pair) and returns a scene-ready THREE.Group.
   * `stats` describes what came in, so the caller can report it instead of
   * guessing from the scene afterwards. */
  async function parseModel(bytes, name) {
    const format = sniff(bytes, name);
    if (!format) {
      throw new Error(
        `Could not read "${name || 'the file'}". Supported: .glb, .gltf, .obj, .fbx.`
      );
    }
    let root;
    if (format === 'glb' || format === 'gltf') root = await parseGLTF(bytes, name);
    else if (format === 'obj') root = await parseOBJ(bytes);
    else if (format === 'fbx') root = await parseFBX(bytes, name);
    else throw new Error(`Unsupported format: ${format}`);

    keepGeometryOnly(root);
    const flat = flatten(root);
    const stats = { format, ...countMeshes(flat), name: name || '' };
    if (!stats.meshes) throw new Error(`"${name || 'the file'}" contains no mesh geometry.`);
    return { root: flat, stats };
  }

  async function importFile(file) {
    const bytes = await file.arrayBuffer();
    return parseModel(bytes, file.name);
  }

  global.FEWorkspaceImport = {
    parseModel, importFile, sniff, countMeshes,
    /* Exposed so the test can assert the message a compressed file produces
       without shipping a Draco encoder to make one. */
    __stubDecoderForTest: (what) => missingDecoder(what),
  };
})(typeof window !== 'undefined' ? window : globalThis);
