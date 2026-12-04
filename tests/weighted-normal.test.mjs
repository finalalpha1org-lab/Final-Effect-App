import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { appPath } from './app-paths.mjs';
import { weightedNormalGeometry } from '../src/modifier-geometry.mjs';

/* =========================================================================
 * Weighted Normal: MOD_weighted_normal.cc, ported as fe_mod_weighted_normal()
 * in cpp/src/fe_modifiers.cpp, with weightedNormalFallback() in
 * src/modifier-geometry.mjs as the JS path.
 *
 * What is being pinned here is the *algorithm*, not just "normals come out
 * somewhere reasonable" - a plain area-weighted sum would pass that. The three
 * pieces that make Blender's answer different are:
 *
 *   1. the ModePair list is sorted descending before aggregation;
 *   2. `loops_num` only increments when the value differs by more than `thresh`,
 *      and each increment divides the contribution by `weight` again;
 *   3. `weight` is not 0..1 - it is RNA 1..100 with 100 pinned to SHRT_MAX and 1
 *      to 1/SHRT_MAX.
 *
 * The reference implementation below is written directly from
 * MOD_weighted_normal.cc in float32, so the tests compare the kernel against
 * Blender's arithmetic rather than against the kernel's own output.
 * ========================================================================= */

const wasmBytes = readFileSync(appPath('fe_core_engine.wasm'));
const exports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
const f = Math.fround;

/* src/modifier-geometry.mjs reads the engine off globalThis.FECppEngine, and
   until it is set, runCppKernel() declined every mesh: a test that compared
   "the C++ path" against the fallback would then have been comparing the
   fallback against itself and passing no matter what the kernel did. Setting
   it here is what the page's loader does at boot. */
globalThis.FECppEngine = { exports };

/* float32 helpers: the sum has to overflow where Blender's does. */
const fsqrt = (x) => f(Math.sqrt(f(x)));
const flen = (x, y, z) => fsqrt(f(f(f(x * x) + f(y * y)) + f(z * z)));
/* f32 powf: the kernel's fe::powf (exp2(log2)) overflows to Infinity for a
   large enough exponent, and Blender's libm powf does the same at float
   precision. Math.pow would stay finite in double and hide the overflow. */
const fpow = (b, e) => f(Math.pow(f(b), e));

/* A fan of six triangles around a centre vertex with alternating radii, so no
   two faces have the same area and every vertex has faces of several sizes.
   This is the mesh where "area-weighted sum" and "weighted normal" differ. */
function fan() {
  const P = [0, 0, 0];
  const n = 6;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2, r = i % 2 ? 1 : 2;
    P.push(f(Math.cos(a) * r), f(0.35 * Math.sin(i * 1.7)), f(Math.sin(a) * r));
  }
  const I = [];
  for (let i = 0; i < n; i++) I.push(0, 1 + i, 1 + ((i + 1) % n));
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setIndex(I);
  return g;
}

/* A welded cube: 8 vertices, 12 triangles, three faces at every corner. */
function cube() {
  const P = [-1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1,
             -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1];
  const Q = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4],
             [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
  const I = [];
  for (const [a, b, c, d] of Q) I.push(a, b, c, a, c, d);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setIndex(I);
  return g;
}

/* Every face smooth: the input a modifier in the middle of a stack sees. */
function smoothed(g, flags = null) {
  g.userData = { ...(g.userData || {}) };
  g.userData.feFaceShading = flags ? Uint8Array.from(flags) : new Uint8Array(g.index.count / 3).fill(1);
  return g;
}

function runKernel(geometry, { mode = 0, weight = 50, thresh = 0.01, keepSharp = false,
                               vertexWeights = null, invert = false, flags = null } = {}) {
  const pos = geometry.attributes.position.array;
  const idx = geometry.index.array;
  const v = pos.length / 3, t = idx.length / 3;
  if (exports.fe_mod_begin(v * 2, t, 0) !== 0) throw new Error('fe_mod_begin refused the mesh');
  new Float32Array(exports.memory.buffer, exports.fe_mod_in_pos_ptr(), v * 3).set(pos);
  new Uint32Array(exports.memory.buffer, exports.fe_mod_in_idx_ptr(), t * 3).set(idx);
  exports.fe_mod_set_counts(v, t);
  const smooth = new Uint8Array(exports.memory.buffer, exports.fe_mod_face_smooth_ptr(), t);
  if (flags) smooth.set(flags); else smooth.fill(1);
  exports.fe_mod_set_face_smooth(t);
  if (vertexWeights) {
    new Float32Array(exports.memory.buffer, exports.fe_mod_vgroup_ptr(), v).set(vertexWeights);
    exports.fe_mod_set_vgroup(v);
  } else {
    exports.fe_mod_set_vgroup(0);
  }
  const rc = exports.fe_mod_weighted_normal(mode, weight, thresh, keepSharp ? 1 : 0, invert ? 1 : 0);
  assert.equal(rc, 0, `kernel returned ${rc}`);
  const counts = new Uint32Array(exports.memory.buffer, exports.fe_mod_counts_ptr(), 2);
  const outV = counts[0], outT = counts[1];
  return {
    vertexCount: outV,
    triCount: outT,
    pos: new Float32Array(exports.memory.buffer, exports.fe_mod_in_pos_ptr(), outV * 3).slice(),
    nrm: new Float32Array(exports.memory.buffer, exports.fe_mod_normals_ptr(), outV * 3).slice(),
    idx: new Uint32Array(exports.memory.buffer, exports.fe_mod_in_idx_ptr(), outT * 3).slice(),
  };
}

/* ---- the reference, transcribed from MOD_weighted_normal.cc ---- */
function reference(geometry, { mode = 0, weight = 50, thresh = 0.01, vertexWeights = null, invert = false } = {}) {
  const P = geometry.attributes.position.array;
  const I = geometry.index.array;
  const t = I.length / 3, v = P.length / 3;

  /* modify_mesh(): /50, SHRT_MAX at 100, 1/SHRT_MAX at 1, then (w-1)*25. */
  let w = f(weight / 50);
  if (weight === 100) w = 32767;
  else if (weight === 1) w = f(1 / 32767);
  else if (f((w - 1) * 25) > 1) w = f((w - 1) * 25);

  const fn = [], fa = [];
  for (let i = 0; i < t; i++) {
    const a = I[i * 3] * 3, b = I[i * 3 + 1] * 3, c = I[i * 3 + 2] * 3;
    const e1 = [f(P[b] - P[a]), f(P[b + 1] - P[a + 1]), f(P[b + 2] - P[a + 2])];
    const e2 = [f(P[c] - P[a]), f(P[c + 1] - P[a + 1]), f(P[c + 2] - P[a + 2])];
    const cr = [f(f(e1[1] * e2[2]) - f(e1[2] * e2[1])),
                f(f(e1[2] * e2[0]) - f(e1[0] * e2[2])),
                f(f(e1[0] * e2[1]) - f(e1[1] * e2[0]))];
    const len = flen(cr[0], cr[1], cr[2]);
    fa.push(f(len * 0.5));
    fn.push(len > 1e-20 ? cr.map(x => f(x / len)) : [0, 1, 0]);
  }

  const pairs = [];
  if (mode === 0) {
    for (let i = 0; i < t; i++) pairs.push({ val: fa[i], index: i });
  } else {
    for (let i = 0; i < t; i++) for (let k = 0; k < 3; k++) {
      const o = I[i * 3 + k] * 3, a = I[i * 3 + (k + 1) % 3] * 3, b = I[i * 3 + (k + 2) % 3] * 3;
      const u = [f(P[a] - P[o]), f(P[a + 1] - P[o + 1]), f(P[a + 2] - P[o + 2])];
      const x = [f(P[b] - P[o]), f(P[b + 1] - P[o + 1]), f(P[b + 2] - P[o + 2])];
      const lu = flen(u[0], u[1], u[2]), lx = flen(x[0], x[1], x[2]);
      let val = 0;
      if (lu > 0 && lx > 0) {
        const cos = Math.max(-1, Math.min(1,
          f(f(f(u[0] * x[0]) + f(u[1] * x[1]) + f(u[2] * x[2])) / f(lu * lx))));
        val = f(Math.PI - Math.acos(cos));
      }
      pairs.push({ val: mode === 1 ? val : f(val * fa[i]), index: i * 3 + k });
    }
  }
  pairs.sort((a, b) => b.val - a.val);

  const items = new Map();
  for (const pr of pairs) {
    const face = mode === 0 ? pr.index : (pr.index / 3) | 0;
    const first = mode === 0 ? 0 : pr.index % 3, last = mode === 0 ? 3 : first + 1;
    for (let k = first; k < last; k++) {
      const mv = I[face * 3 + k];
      if (vertexWeights) {
        if ((vertexWeights[mv] > 0) === !!invert) continue;   /* membership, not weight */
      }
      let it = items.get(mv);
      if (!it) { it = { n: [0, 0, 0], loops: 0, curr: 0 }; items.set(mv, it); }
      if (it.curr === 0) it.curr = pr.val;
      if (!(Math.abs(it.curr - pr.val) <= thresh)) { it.loops++; it.curr = pr.val; }
      const sc = f(pr.val / fpow(w, it.loops));
      for (let q = 0; q < 3; q++) it.n[q] = f(it.n[q] + f(fn[face][q] * sc));
    }
  }
  return items;
}

/* normals_calc_corners(), the fallback the kernel keeps for a zeroed item. */
function computedNormals(geometry) {
  const P = geometry.attributes.position.array, I = geometry.index.array;
  const v = P.length / 3, t = I.length / 3;
  const out = new Float32Array(v * 3);
  for (let i = 0; i < t; i++) {
    const a = I[i * 3] * 3, b = I[i * 3 + 1] * 3, c = I[i * 3 + 2] * 3;
    const e1 = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]];
    const e2 = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
    const cr = [e1[1] * e2[2] - e1[2] * e2[1],
                e1[2] * e2[0] - e1[0] * e2[2],
                e1[0] * e2[1] - e1[1] * e2[0]];
    for (const q of [I[i * 3], I[i * 3 + 1], I[i * 3 + 2]]) {
      for (let d = 0; d < 3; d++) out[q * 3 + d] += cr[d];
    }
  }
  for (let i = 0; i < v; i++) {
    const L = flen(out[i * 3], out[i * 3 + 1], out[i * 3 + 2]);
    if (L > 0) for (let d = 0; d < 3; d++) out[i * 3 + d] /= L;
    else out[i * 3 + 1] = 1;
  }
  return out;
}

function expectAgainstReference(geometry, opts, tolerance = 2e-6) {
  const got = runKernel(geometry, opts);
  const items = reference(geometry, opts);
  const computed = computedNormals(geometry);
  const v = geometry.attributes.position.count;
  for (let i = 0; i < v; i++) {
    const it = items.get(i);
    let want = [computed[i * 3], computed[i * 3 + 1], computed[i * 3 + 2]];
    if (it) {
      /* normalize_v3(), in float: len_squared_v3() can overflow to Infinity, and
         then the scale is 1/Infinity = 0, so the vector normalizes to exactly
         zero. Both the explicit `< 1e-6` zero test and this overflow end the
         same way upstream: item_data.normal is the zero vector, `is_zero_v3`
         is true, and the corner keeps the computed normal. That is what
         happens at weight 1 with enough faces of different size. */
      const L2 = f(f(f(it.n[0] * it.n[0]) + f(it.n[1] * it.n[1])) + f(it.n[2] * it.n[2]));
      const L = fsqrt(L2);
      if (L >= 1e-6) {
        const inv = f(1 / L);
        const nn = [f(it.n[0] * inv), f(it.n[1] * inv), f(it.n[2] * inv)];
        if (nn[0] !== 0 || nn[1] !== 0 || nn[2] !== 0) want = nn;
      }
    }
    for (let d = 0; d < 3; d++) {
      const diff = Math.abs(got.nrm[i * 3 + d] - want[d]);
      assert.ok(diff <= tolerance,
        `mode=${opts.mode ?? 0} weight=${opts.weight ?? 50} thresh=${opts.thresh ?? 0.01} ` +
        `vertex ${i} component ${d}: got ${got.nrm[i * 3 + d]}, reference ${want[d]}`);
    }
  }
  return got;
}

/* ---- the algorithm ---- */

test('every mode, weight and threshold matches the arithmetic in MOD_weighted_normal.cc', () => {
  const g = fan();
  for (const mode of [0, 1, 2]) {
    for (const weight of [1, 25, 50, 75, 100]) {
      for (const thresh of [0, 0.001, 0.01, 0.1, 10]) {
        expectAgainstReference(g, { mode, weight, thresh });
      }
    }
  }
});

test('the three modes disagree on a non-uniform mesh, so `mode` is really wired', () => {
  const g = fan();
  const a = runKernel(g, { mode: 0, weight: 50 }).nrm;
  const b = runKernel(g, { mode: 1, weight: 50 }).nrm;
  const c = runKernel(g, { mode: 2, weight: 50 }).nrm;
  const differs = (x, y) => y.some((_, i) => Math.abs(x[i] - y[i]) > 1e-4);
  assert.ok(differs(a, b), 'Face Area and Corner Angle must not agree here');
  assert.ok(differs(a, c), 'Face Area and Face Area & Angle must not agree here');
  assert.ok(differs(b, c), 'Corner Angle and Face Area & Angle must not agree here');
});

test('threshold decides how many faces count as distinct', () => {
  /* Above every area gap, all six faces are "the same value", loops_num stays
     0 and the result is the plain area-weighted sum. Below it, each distinct
     area divides the contribution again. */
  const g = fan();
  const tiny = runKernel(g, { weight: 100, thresh: 0 }).nrm;
  const huge = runKernel(g, { weight: 100, thresh: 10 }).nrm;
  assert.ok(Math.abs(tiny[0] - huge[0]) > 1e-3, 'thresh has to change the result');
  /* At weight 100 the first (largest) contributor dominates when every value is
     distinct: the centre normal must lean towards its largest face. */
  const centre = [tiny[0], tiny[1], tiny[2]];
  const len = Math.hypot(...centre);
  assert.ok(Math.abs(len - 1) < 1e-5, 'the result is a unit normal');
});

test('weight 50 is neutral: the result equals a plain area-weighted sum when every value is distinct', () => {
  /* At weight 50 the power term is 50/50 = 1, so weight^loops is 1 for every
     loop count and the aggregation is a straight sum of faceNormal * value. */
  const g = fan();
  const got = runKernel(g, { mode: 0, weight: 50, thresh: 0 }).nrm;
  const P = g.attributes.position.array, I = g.index.array;
  const sum = [0, 0, 0];
  for (let i = 0; i < I.length / 3; i++) {
    const a = I[i * 3] * 3, b = I[i * 3 + 1] * 3, c = I[i * 3 + 2] * 3;
    const e1 = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]];
    const e2 = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
    const cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const len = Math.hypot(...cr);
    const area = len / 2;
    for (let d = 0; d < 3; d++) sum[d] += cr[d] / len * area;
  }
  const L = Math.hypot(...sum);
  for (let d = 0; d < 3; d++) assert.ok(Math.abs(got[d] - sum[d] / L) < 1e-5);
});

test('weight 100 lets the largest face win, weight 1 lets the smallest win', () => {
  /* This is the RNA tooltip's own description of the property: "lower values
     increase weight of weak faces, higher values increase weight of strong
     faces". A test that only checked "the normal is unit length" would pass on
     any of these; this pins the direction. */
  const g = fan();
  const P = g.attributes.position.array, I = g.index.array;
  let bigFace = -1, bigArea = -1, smallFace = -1, smallArea = Infinity;
  for (let i = 0; i < I.length / 3; i++) {
    const a = I[i * 3] * 3, b = I[i * 3 + 1] * 3, c = I[i * 3 + 2] * 3;
    const e1 = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]];
    const e2 = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
    const area = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2;
    if (area > bigArea) { bigArea = area; bigFace = i; }
    if (area < smallArea) { smallArea = area; smallFace = i; }
  }
  const faceNormal = (i) => {
    const a = I[i * 3] * 3, b = I[i * 3 + 1] * 3, c = I[i * 3 + 2] * 3;
    const e1 = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]];
    const e2 = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
    const cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const len = Math.hypot(...cr);
    return cr.map(x => x / len);
  };
  const dot = (n, m) => n[0] * m[0] + n[1] * m[1] + n[2] * m[2];
  const centre = (weight) => Array.from(runKernel(g, { mode: 0, weight, thresh: 0 }).nrm.slice(0, 3));
  const hi = centre(100), lo = centre(1);
  assert.ok(dot(hi, faceNormal(bigFace)) > dot(hi, faceNormal(smallFace)),
    'at weight 100 the normal must lean towards the largest face');
  assert.ok(dot(lo, faceNormal(smallFace)) > dot(lo, faceNormal(bigFace)),
    'at weight 1 the normal must lean towards the smallest face');
});

test('weight 1 can overflow the float32 sum, and the computed normal is then kept', () => {
  /* The centre of the fan touches six faces whose areas all differ. At weight 1
     every distinct value divides by 32767 again, the accumulated sum exceeds
     FLT_MAX, and normalize_v3's 1/Infinity turns it into the zero vector.
     Upstream then leaves the corner normal it computed; ours does the same.
     The rim vertices touch two or three faces and do not overflow, so they keep
     their real weighted normals - the fallback is per item, not per mesh. */
  const g = fan();
  const computed = computedNormals(g);
  const out = runKernel(g, { mode: 0, weight: 1, thresh: 0 });
  for (let d = 0; d < 3; d++) {
    assert.ok(Math.abs(out.nrm[d] - computed[d]) < 1e-5,
      `the overflowing centre keeps its computed normal (component ${d}: ${out.nrm[d]} vs ${computed[d]})`);
  }
  /* A rim vertex is aggregated, so it is not merely the computed normal. */
  let rimDiff = 0;
  for (let d = 0; d < 3; d++) rimDiff = Math.max(rimDiff, Math.abs(out.nrm[3 + d] - computed[3 + d]));
  assert.ok(rimDiff > 1e-3, 'a vertex that does not overflow keeps its weighted normal');
  /* And at a weight that does not overflow, the centre is weighted too. */
  const mild = runKernel(g, { mode: 0, weight: 2, thresh: 0 });
  assert.ok(Math.abs(mild.nrm[0] - computed[0]) > 1e-3, 'weight 2 must not collapse to the computed normal');
});

/* ---- keep_sharp and the vertex split ---- */

test('keep_sharp on an all-smooth mesh agrees with the per-vertex result', () => {
  /* With no sharp edge and no flat face there is exactly one fan per vertex, so
     Blender's two branches are the same answer. This is the case where the
     missing sharp_edge attribute provably cannot change anything. */
  for (const mode of [0, 1, 2]) {
    const plain = runKernel(fan(), { mode, weight: 50 });
    const sharp = runKernel(fan(), { mode, weight: 50, keepSharp: true });
    assert.equal(sharp.vertexCount, plain.vertexCount, 'nothing to split');
    for (let i = 0; i < plain.nrm.length; i++) {
      assert.ok(Math.abs(plain.nrm[i] - sharp.nrm[i]) < 1e-6);
    }
  }
});

test('keep_sharp keeps a flat face on its own face normal, by splitting it off', () => {
  const flags = [1, 1, 1, 0, 0, 0];                /* the last three are flat */
  const g = smoothed(fan(), flags);
  const sharp = runKernel(g, { weight: 50, keepSharp: true, flags });
  /* Every corner of a flat triangle must carry that triangle's face normal. */
  for (let i = 0; i < sharp.triCount; i++) {
    if (flags[i]) continue;
    const ia = sharp.idx[i * 3], ib = sharp.idx[i * 3 + 1], ic = sharp.idx[i * 3 + 2];
    const a = [sharp.pos[ia * 3], sharp.pos[ia * 3 + 1], sharp.pos[ia * 3 + 2]];
    const b = [sharp.pos[ib * 3], sharp.pos[ib * 3 + 1], sharp.pos[ib * 3 + 2]];
    const c = [sharp.pos[ic * 3], sharp.pos[ic * 3 + 1], sharp.pos[ic * 3 + 2]];
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const L = Math.hypot(...cr);
    for (const q of [ia, ib, ic]) {
      const d = (sharp.nrm[q * 3] * cr[0] + sharp.nrm[q * 3 + 1] * cr[1] + sharp.nrm[q * 3 + 2] * cr[2]) / L;
      assert.ok(Math.abs(d - 1) < 1e-4, `flat triangle ${i} corner must keep the face normal (dot ${d})`);
    }
  }
});

test('the fan split duplicates positions and never moves them', () => {
  const g = smoothed(fan(), [1, 1, 1, 0, 0, 0]);
  const sharp = runKernel(g, { weight: 50, keepSharp: true });
  const seen = new Set();
  for (let i = 0; i < sharp.vertexCount; i++) {
    seen.add([sharp.pos[i * 3], sharp.pos[i * 3 + 1], sharp.pos[i * 3 + 2]]
      .map(x => x.toFixed(6)).join(','));
  }
  const input = new Set();
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    input.add([p.getX(i), p.getY(i), p.getZ(i)].map(x => x.toFixed(6)).join(','));
  }
  assert.deepEqual([...seen].sort(), [...input].sort(), 'a split copies a vertex, it does not invent one');
});

test('the split is bounded by the vertex buffer, and the mesh is never corrupted', () => {
  /* The kernel receives vcap twice the vertex count here; with every vertex
     needing two fans that is exactly enough, and one more would be refused
     rather than written past the end. */
  const g = smoothed(cube());
  const out = runKernel(g, { weight: 50, keepSharp: true });
  assert.ok(out.vertexCount <= g.attributes.position.count * 2);
  for (let i = 0; i < out.nrm.length; i += 3) {
    const len = Math.hypot(out.nrm[i], out.nrm[i + 1], out.nrm[i + 2]);
    assert.ok(Math.abs(len - 1) < 1e-4, `normal ${i / 3} must be unit length, got ${len}`);
  }
});

/* ---- vertex group: membership, not a factor ---- */

test('a vertex outside the group is skipped, not scaled', () => {
  /* Upstream asks BKE_defvert_find_index(...) != nullptr and returns early when
     the answer is the wrong way round. A weight of 0.2 therefore behaves
     exactly like a weight of 1.0 - which is the assertion. */
  const g = fan();
  const v = g.attributes.position.count;
  const weak = new Float32Array(v).fill(1); weak[0] = 0.2;
  const full = new Float32Array(v).fill(1);
  const a = runKernel(g, { weight: 50, vertexWeights: weak }).nrm;
  const b = runKernel(g, { weight: 50, vertexWeights: full }).nrm;
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-6);

  const outside = new Float32Array(v); outside[0] = 1;        /* only the centre */
  expectAgainstReference(g, { weight: 50, vertexWeights: outside });
  expectAgainstReference(g, { weight: 50, vertexWeights: outside, invert: true });
});

test('a vertex the group excludes keeps its computed normal', () => {
  const g = fan();
  const v = g.attributes.position.count;
  const outside = new Float32Array(v); outside[0] = 1;
  const got = runKernel(g, { weight: 50, vertexWeights: outside }).nrm;
  const computed = computedNormals(g);
  for (let i = 1; i < v; i++) {
    for (let d = 0; d < 3; d++) {
      assert.ok(Math.abs(got[i * 3 + d] - computed[i * 3 + d]) < 1e-6,
        `vertex ${i} is not in the group, so it must be untouched`);
    }
  }
});

/* ---- C++ kernel and JS fallback must agree ---- */

test('the JS fallback is the same algorithm, not another approximation', () => {
  /* runCppKernel() declines a mesh that carries an attribute the session does
     not marshal, and weightedNormalFallback() then has to produce the answer the
     kernel would have. Adding an unused 'color' attribute forces exactly that
     path, so the two can be compared on identical input - including the fan
     split and the flat-face split, whose vertex order is part of the result.
     globalThis.FECppEngine is set at the top of this file, so the first call is
     the real kernel and not a second run of the fallback. */
  for (const opts of [
    { weight: 50, mode: 'Face Area', thresh: 0.01, keepSharp: false },
    { weight: 20, mode: 'Corner Angle', thresh: 0.001, keepSharp: false },
    { weight: 80, mode: 'Face Area & Angle', thresh: 0.1, keepSharp: true },
  ]) {
    const flags = [1, 1, 1, 0, 0, 0];
    const viaCpp = weightedNormalGeometry(smoothed(fan(), flags), opts);
    const forced = smoothed(fan(), flags);
    forced.setAttribute('color', new THREE.Float32BufferAttribute(
      new Array(forced.attributes.position.count * 3).fill(1), 3));
    const viaJs = weightedNormalGeometry(forced, opts);
    assert.equal(viaJs.attributes.position.count, viaCpp.attributes.position.count,
      `${opts.mode}: vertex count`);
    assert.deepEqual([...viaJs.index.array], [...viaCpp.index.array], `${opts.mode}: topology`);
    /* 1e-5, not bit-equality: the kernel's corner angle goes through
       fe::atan2f/fe::sqrtf (freestanding polynomials) and the fallback through
       Math.atan2/Math.sqrt. The two agree to their common precision; anything
       larger would mean the algorithms differ, which is what this pins. */
    const a = viaCpp.attributes.normal.array, b = viaJs.attributes.normal.array;
    for (let i = 0; i < a.length; i++) {
      assert.ok(Math.abs(a[i] - b[i]) < 1e-5, `${opts.mode}: normal ${i} ${a[i]} vs ${b[i]}`);
    }
  }
});

/* ---- through the public JS entry point ---- */

test('the app path reserves the vertices the split needs', () => {
  /* The kernel can only split when the session was told there is room. This is
     the capacity the JS entry point has to ask for, and getting it wrong is
     silent: the kernel falls back to one normal per vertex, both the keepSharp
     split and the flat-face split disappear, and nothing throws. */
  const flags = [1, 1, 1, 0, 0, 0];
  const sharp = weightedNormalGeometry(smoothed(fan(), flags), { weight: 50, keepSharp: true });
  assert.ok(sharp.attributes.position.count > 7, 'keepSharp must be able to split the flat faces off');
  const plain = weightedNormalGeometry(smoothed(fan(), flags), { weight: 50, keepSharp: false });
  assert.ok(plain.attributes.position.count > 7, 'the flat-face split happens without keepSharp too');
  /* And in both cases a flat triangle keeps its own face normal. */
  for (const out of [sharp, plain]) {
    for (let i = 0; i < out.index.count / 3; i++) {
      if (flags[i]) continue;
      const ia = out.index.array[i * 3], ib = out.index.array[i * 3 + 1], ic = out.index.array[i * 3 + 2];
      const pos = out.attributes.position, nrm = out.attributes.normal;
      const A = new THREE.Vector3().fromBufferAttribute(pos, ia);
      const B = new THREE.Vector3().fromBufferAttribute(pos, ib);
      const C = new THREE.Vector3().fromBufferAttribute(pos, ic);
      const n = new THREE.Vector3().crossVectors(B.clone().sub(A), C.clone().sub(A)).normalize();
      for (const q of [ia, ib, ic]) {
        const d = new THREE.Vector3().fromBufferAttribute(nrm, q).dot(n);
        assert.ok(d > 0.999, `flat triangle ${i} corner ${q} must face its own normal (dot ${d})`);
      }
    }
  }
});

test('weightedNormalGeometry accepts the panel values and rejects an unknown mode', () => {
  const out = weightedNormalGeometry(cube(), { weight: 50, mode: 'Face Area', thresh: 0.01, keepSharp: true });
  assert.equal(out.attributes.normal.count, out.attributes.position.count);
  assert.throws(() => weightedNormalGeometry(cube(), { mode: 'Face Area With Gravity' }),
    /unknown weighting mode/i);
});

test('the panel range is Blender\'s range: weight 1..100, thresh 0..10', () => {
  /* RNA_def_property_range(prop, 1, 100) and (0, 10). Values outside it are
     clamped rather than rejected, the way RNA UI clamps a dragged slider. */
  const g = fan();
  assert.deepEqual(
    Array.from(runKernel(g, { weight: 0 }).nrm.slice(0, 3)),
    Array.from(runKernel(g, { weight: 1 }).nrm.slice(0, 3)));
  assert.deepEqual(
    Array.from(runKernel(g, { weight: 1000 }).nrm.slice(0, 3)),
    Array.from(runKernel(g, { weight: 100 }).nrm.slice(0, 3)));
});
