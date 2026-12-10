/* A minimal .gltf reader: resolve a JSON glTF plus its sibling files into
 * something the GLTFLoader can parse.
 *
 * =========================================================================
 * Why this exists
 *
 * vendor/three/GLTFLoader.js has parse(data, path, ...) and load(url, ...).
 * parse() cannot resolve external buffers or images at all; load() can, but it
 * goes through FileLoader, which in a page means an XHR per file - and the
 * files here are not at any URL. They were produced in memory by assimp, or
 * picked alongside the .gltf by the person importing.
 *
 * So this takes the JSON and a name -> bytes map and folds every external
 * reference into the document: buffers become data: URIs, images become data:
 * URIs, and the result is a single self-contained .gltf the existing loader
 * parses with no network access.
 *
 * It is deliberately not a glTF implementation. It understands the two things
 * that can point outside the file - buffers[].uri and images[].uri - plus the
 * GLB case, which has nothing to resolve and is passed through untouched.
 * Extensions are left alone; GLTFLoader handles those.
 * =========================================================================
 */
(function (global) {
  'use strict';

  /* data: URIs are written by both this file and most exporters, so the
     reverse direction is needed too - a .gltf with an embedded buffer is
     already self-contained. */
  function isDataUri(uri) {
    return typeof uri === 'string' && uri.startsWith('data:');
  }

  /* Filenames in a glTF are relative and may be percent-encoded or carry a
     ./ prefix. Normalising both sides is what makes "textures/albedo.png" in
     the JSON match "albedo.png" on disk, which is how people actually hand
     these over. */
  function normalizeName(name) {
    let out = String(name || '');
    try { out = decodeURIComponent(out); } catch (_) { /* keep the raw form */ }
    out = out.replace(/\\/g, '/');
    out = out.replace(/^\.\//, '');
    return out.split('/').pop().toLowerCase();
  }

  function toBytes(content) {
    if (content instanceof Uint8Array) return content;
    if (content instanceof ArrayBuffer) return new Uint8Array(content);
    if (ArrayBuffer.isView(content)) return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
    throw new Error('File content must be an ArrayBuffer or a typed array.');
  }

  function bytesToBase64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    if (typeof btoa !== 'function') {
      throw new Error('No base64 encoder available to embed a glTF buffer.');
    }
    let binary = '';
    /* Chunked: String.fromCharCode.apply on a multi-megabyte array overflows
       the argument limit in every browser. */
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function guessMime(name) {
    const lower = String(name).toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.ktx2')) return 'image/ktx2';
    return 'application/octet-stream';
  }

  /* files: [{ name, bytes }] - the main .gltf first is not required, the name
     is used to find it. Returns { json, resolved, missing } where `resolved`
     lists what was folded in and `missing` lists what was referenced but not
     provided, so the caller can warn instead of failing obscurely. */
  function resolve(jsonText, files) {
    let json;
    try {
      json = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
    } catch (error) {
      throw new Error(`This .gltf is not valid JSON: ${error.message}`);
    }

    const byName = new Map();
    for (const file of files || []) {
      byName.set(normalizeName(file.name), toBytes(file.bytes ?? file.content));
    }

    const resolved = [], missing = [];
    const take = (uri) => {
      const key = normalizeName(uri);
      const bytes = byName.get(key);
      if (!bytes) { missing.push(uri); return null; }
      return bytes;
    };

    /* buffers: usually one .bin, occasionally several. */
    for (const buffer of json.buffers || []) {
      if (!buffer.uri || isDataUri(buffer.uri)) continue;
      const bytes = take(buffer.uri);
      if (!bytes) continue;
      const from = buffer.uri;
      buffer.uri = `data:application/octet-stream;base64,${bytesToBase64(bytes)}`;
      resolved.push({ kind: 'buffer', from });
    }

    /* images: a texture nobody supplied is a broken texture, not a broken
       import - the geometry still comes in, and `missing` says why it is grey. */
    for (const image of json.images || []) {
      if (!image.uri || isDataUri(image.uri)) continue;
      const bytes = take(image.uri);
      if (!bytes) continue;
      const from = image.uri;
      image.uri = `data:${guessMime(from)};base64,${bytesToBase64(bytes)}`;
      resolved.push({ kind: 'image', from });
    }

    return { json, missing, resolved };
  }

  global.FEGltfResolve = { resolve, normalizeName, isDataUri, bytesToBase64 };
})(typeof window !== 'undefined' ? window : globalThis);
