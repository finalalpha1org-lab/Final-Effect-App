/* Workspace import, second path: assimp (via assimpjs) for the formats three
 * cannot read.
 *
 * =========================================================================
 * Why this file is separate from workspace-import.js
 *
 * workspace-import.js is the fast path: glTF/GLB/OBJ/FBX, parsed directly by
 * three's own loaders, no wasm, no download beyond what the page already has.
 * That path stays exactly as it was.
 *
 * This file is the other door. assimp understands 40+ formats - STL, PLY, DAE,
 * 3DS, X, MD5, LWO, OFF, and a dozen variations of FBX that three's loader
 * rejects. It is a 4 MB wasm module, so it must never load unless a file
 * actually needs it: nothing here runs until someone opens an unsupported file.
 *
 * The user's rule for third-party components: plug them in beside, never into.
 * So this converts a file to glTF and hands the bytes back to the same importer
 * that already exists. The render engine, the scene graph and the modifier
 * system do not know assimp exists.
 * =========================================================================
 *
 * What "inlined" means here
 *
 * scripts/build.mjs base64-embeds assimpjs.wasm into the single-file build, so
 * an installed, offline copy can still open these formats. That is the
 * tradeoff that was chosen deliberately: a bigger portable file in exchange
 * for the formats working with no network. The served app loads the .wasm as a
 * normal cacheable request instead.
 */
(function (global) {
  'use strict';

  const ASSIMP_JS = 'vendor/assimpjs/assimpjs.js';
  const ASSIMP_WASM = 'vendor/assimpjs/assimpjs.wasm';

  /* assimp names its output formats itself; glTF 2.0 is the one the rest of
     this app can read, and it is the only one we ask for. */
  const OUTPUT_FORMAT = 'gltf2';

  let modulePromise = null;

  /* ---- loading --------------------------------------------------------- */

  /* The runtime is fetched once and kept. A second import reuses it, which is
     the difference between "one 4 MB download" and "one per file". */
  function loadModule(onProgress) {
    if (modulePromise) return modulePromise;

    modulePromise = (async () => {
      const wasmBinary = await loadWasmBinary(onProgress);
      const factory = await loadFactory();
      /* Emscripten's factory takes the module object, attaches the API to it,
         and resolves once the wasm is instantiated. wasmBinary is honoured by
         the build, so handing it the bytes means the module never fetches -
         which is what makes the offline case work at all. */
      /* No locateFile here on purpose. With wasmBinary supplied the build
         never resolves a path, and an identity locateFile actually breaks it:
         emscripten's own loader ends up calling apply on a string it built
         from that path, which throws "Function.prototype.apply was called on
         [object Object]" from inside the glue. Supplying the bytes is the
         whole job. */
      const mod = {
        wasmBinary,
        print: () => {},
        printErr: () => {},
      };
      const ready = factory(mod);
      if (ready && typeof ready.then === 'function') await ready;
      if (typeof mod.ConvertFileList !== 'function') {
        throw new Error(
          'assimp loaded but its API is missing (ConvertFileList). ' +
          'vendor/assimpjs/assimpjs.js is probably a different build than expected.'
        );
      }
      return mod;
    })();

    /* A failed load must not be cached as a permanent failure: the next attempt
       after a network recovery should be allowed to try again. */
    modulePromise.catch(() => { modulePromise = null; });
    return modulePromise;
  }

  /* Three sources, in order of preference:
     1. bytes the build inlined into the single-file HTML (offline installs),
     2. a normal request for the served app (cacheable, and the service worker
        keeps it for the next visit),
     3. nothing - and then the error says so. */
  async function loadWasmBinary(onProgress) {
    const inlined = global.__FE_ASSIMP_WASM_BASE64__;
    if (typeof inlined === 'string' && inlined.length > 0) {
      return base64ToBytes(inlined);
    }
    if (typeof fetch !== 'function') {
      throw new Error(
        'assimp is not available: this build has no inlined copy and no fetch() ' +
        'to download it. Rebuild with npm run build.'
      );
    }
    const response = await fetch(ASSIMP_WASM);
    if (!response.ok) {
      throw new Error(`Could not download the assimp runtime (${response.status} ${response.statusText}).`);
    }
    const buffer = await response.arrayBuffer();
    onProgress?.();
    return new Uint8Array(buffer);
  }

  /* The glue script itself. In the served app it is a <script> tag already on
     the page; in the single-file build the tag is present too (the file is
     inlined), so both cases find it on the global. The dynamic import path
     exists for a checkout that trimmed the tag. */
  async function loadFactory() {
    const existing = global.assimpjs;
    if (typeof existing === 'function') return existing;
    throw new Error(
      'assimpjs did not load. vendor/assimpjs/assimpjs.js has to be included by ' +
      'a script tag before this module runs - check that scripts/build.mjs copied it.'
    );
  }

  /* Copy any array-like of bytes into an array of this realm. Accepts
     ArrayBuffer, typed arrays from another realm, and plain arrays. */
  function copyInto(Ctor, source) {
    if (source instanceof Ctor && source.constructor === Ctor) return source;
    if (source instanceof ArrayBuffer || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(source))) {
      const view = source instanceof ArrayBuffer ? new Ctor(source) : new Ctor(source.buffer, source.byteOffset, source.byteLength);
      const copy = new Ctor(view.length);
      copy.set(view);
      return copy;
    }
    /* Foreign typed array: read it through its own constructor, write ours. */
    const length = source.length ?? source.byteLength ?? 0;
    const copy = new Ctor(length);
    for (let i = 0; i < length; i++) copy[i] = source[i];
    return copy;
  }

  function base64ToBytes(b64) {
    if (typeof atob === 'function') {
      const binary = atob(b64);
      const out = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
      return out;
    }
    /* Node's Buffer, for the tests. */
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
    throw new Error('No way to decode the inlined assimp runtime in this environment.');
  }

  /* ---- conversion ------------------------------------------------------ */

  /* One file in, glTF bytes out.
   *
   * assimp takes a *list* because some formats are multi-file: a .obj needs its
   * .mtl, a .dae may reference textures, an .md5mesh needs its .md5anim. The
   * caller passes whatever sibling files the person selected alongside. */
  async function convertToGltf(files, onProgress) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error('Nothing to convert: no files were given to assimp.');
    }
    const mod = await loadModule(onProgress);

    /* embind checks that the array it is handed belongs to the same realm as
       the wasm module. Bytes that arrive from an iframe or a worker are typed
       arrays from a different realm, and the failure is an emscripten internal
       ("Function.prototype.apply was called on [object Object]") that names
       nothing useful. Copying into an array of this realm makes the type right
       by construction, for one copy of a file about to be parsed anyway. */
    const list = new mod.FileList();
    for (const file of files) {
      if (!file || !file.name || !file.bytes) {
        throw new Error('Each file needs a name and an array of bytes.');
      }
      list.AddFile(file.name, copyInto(Uint8Array, file.bytes));
    }

    const result = mod.ConvertFileList(list, OUTPUT_FORMAT);
    const ok = result.IsSuccess();
    if (!ok || result.FileCount() === 0) {
      /* assimp's error code is terse ("assimp: ...") but it is the real reason,
         so it is passed through rather than replaced with something friendlier
         and less true. */
      const code = result.GetErrorCode?.() || 'unknown error';
      throw new Error(`assimp could not read ${files[0].name}: ${code}`);
    }

    /* gltf2 output is not one file. assimp writes a .gltf whose buffer points
       at a sibling .bin by *name*, and textures as further siblings - so
       returning only the .gltf produces a document that references a file no
       one has, and three fails inside loadBufferView. Every file is returned
       and the caller resolves them. */
    const outFiles = [];
    for (let i = 0; i < result.FileCount(); i++) {
      const file = result.GetFile(i);
      outFiles.push({ name: file.GetPath?.() || `output-${i}.gltf`, bytes: file.GetContent() });
    }
    return {
      files: outFiles,
      main: outFiles[0]?.name || 'converted.gltf',
      fileCount: outFiles.length,
    };
  }

  /* What the file picker offers. The list comes from assimp's own importer
     table, not from a guess: these are the formats this exact build was
     compiled with. */
  const ASSIMP_FORMATS = [
    '.3ds', '.3mf', '.ac', '.ac3d', '.acc', '.amf', '.ase', '.ask', '.assbin',
    '.b3d', '.blend', '.brep', '.bsp', '.cob', '.csm', '.dae', '.dxf', '.hmp',
    '.ifc', '.ifczip', '.irr', '.irrmesh', '.lwo', '.lws', '.lxo', '.md2',
    '.md3', '.md5anim', '.md5mesh', '.mdc', '.mdl', '.mesh', '.mesh.xml',
    '.mot', '.ms3d', '.ndo', '.nff', '.obj', '.off', '.ogex', '.pk3', '.ply',
    '.pmx', '.prg', '.q3a', '.q3bsp', '.q3s', '.raw', '.sib', '.smd', '.stl',
    '.stp', '.ter', '.uc', '.vta', '.x', '.x3d', '.x3db', '.xgl', '.xml', '.zgl',
  ];
  global.FEAssimp = {
    convertToGltf,
    /* Status for the UI, without loading anything. */
    available: () => typeof global.assimpjs === 'function',
    /* Exposed so the test can reset between cases. */
    __resetForTest: () => { modulePromise = null; },
    formats: ASSIMP_FORMATS,
  };

})(typeof window !== 'undefined' ? window : globalThis);
