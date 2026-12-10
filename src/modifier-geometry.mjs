import * as THREE from 'three';
import { CSG } from 'three-csg-ts';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sourceIndices = (geometry) => geometry.index?.array ?? Uint32Array.from({ length: geometry.attributes.position.count }, (_, i) => i);
const assertPositions = (geometry) => {
  const p = geometry?.attributes?.position;
  if (!p || p.itemSize < 3 || p.count < 3 || p.count % 3 !== 0 && !geometry.index) throw new Error('Modifier needs a non-empty triangle mesh');
  for (let i = 0; i < p.count; i++) if (!Number.isFinite(p.getX(i) + p.getY(i) + p.getZ(i))) throw new Error(`Mesh has a non-finite vertex at index ${i}`);
  return p;
};
const updateBounds = (g) => { g.computeBoundingBox(); g.computeBoundingSphere(); return g; };
const attrCtor = (attr, length) => new attr.array.constructor(length);
const writeAttribute = (geometry, name, values, itemSize, sourceAttr) => {
  const ArrayType = sourceAttr?.array?.constructor || Float32Array;
  geometry.setAttribute(name, new THREE.BufferAttribute(new ArrayType(values), itemSize, sourceAttr?.normalized || false));
};
function ensureNormalsAndUv(geometry) {
  const g = geometry.clone();
  if (!g.attributes.normal) g.computeVertexNormals();
  if (!g.attributes.uv) g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
  return g;
}
function vertexKey(x, y, z, eps) { return `${Math.round(x / eps)},${Math.round(y / eps)},${Math.round(z / eps)}`; }

/* =========================================================================
 * C++ kernel bridge
 *
 * The editor ships the compiled core, so every geometry modifier below first
 * hands its mesh to the C++ session and only falls back to the JS reference
 * implementation when the core is unavailable (headless tests, blocked wasm)
 * or when the mesh carries attributes the session does not carry.
 * ========================================================================= */
const cppExports = () => {
  const exp = globalThis.FECppEngine?.exports;
  return exp && typeof exp.fe_mod_begin === 'function' ? exp : null;
};
function kernelCapacities(geometry) {
  const p = geometry?.attributes?.position;
  if (!p) return null;
  const v = p.count;
  const src = geometry.index?.array;
  const t = src ? Math.floor(src.length / 3) : Math.floor(v / 3);
  if (!v || !t || (src && src.length % 3)) return null;
  return { v, t };
}
const MATRIX_IDENTITY = Object.freeze([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);

function writeSessionMatrix(exp, elements) {
  const ptr = exp.fe_mod_matrix_ptr();
  if (!ptr) return false;
  const view = new Float32Array(exp.memory.buffer, ptr, 16);
  if (elements && elements.length >= 16) view.set(elements);
  else view.set(MATRIX_IDENTITY);
  return true;
}

function uploadTargetMesh(exp, targetGeometry, matrixElements) {
  const tp = targetGeometry?.attributes?.position;
  if (!tp || tp.itemSize < 3 || typeof exp.fe_mod_target_begin !== 'function') return false;
  const src = targetGeometry.index?.array;
  const verts = tp.count;
  const tris = src ? Math.floor(src.length / 3) : Math.floor(verts / 3);
  if (!verts || !tris) return false;
  if (exp.fe_mod_target_begin(verts, tris) !== 0) return false;
  const buf = exp.memory.buffer;
  new Float32Array(buf, exp.fe_mod_target_pos_ptr(), verts * 3).set(tp.array.subarray(0, verts * 3));
  const idx = new Uint32Array(buf, exp.fe_mod_target_idx_ptr(), tris * 3);
  if (targetGeometry.index) idx.set(src.subarray(0, tris * 3));
  else for (let i = 0; i < tris * 3; i++) idx[i] = i;
  return writeSessionMatrix(exp, matrixElements);
}

/* The face shading the geometry arrived with, if it says: the Edit Mode kernel
   stores one byte per triangle under `feFaceShading`, and it is only meaningful
   while the triangle count still matches. */
function storedFaceShading(geometry, triCount) {
  const flags = geometry?.userData?.feFaceShading;
  if (!flags || typeof flags.length !== 'number' || flags.length !== triCount) return null;
  return flags;
}

/* Fill the session's per-face shading: the mesh's own flags when it has them,
   otherwise read off the normals it arrived with (a cube straight out of three
   is flat, a UV sphere is smooth). Without either, everything is smooth, which
   is what every modifier did before the flag existed. */
function uploadFaceShading(exp, geometry, vertexCount, triCount) {
  const ptr = typeof exp.fe_mod_face_smooth_ptr === 'function' ? exp.fe_mod_face_smooth_ptr() : 0;
  const nrm = geometry?.attributes?.normal;
  if (nrm && nrm.itemSize === 3 && typeof exp.fe_mod_in_nrm_ptr === 'function') {
    new Float32Array(exp.memory.buffer, exp.fe_mod_in_nrm_ptr(), vertexCount * 3).set(nrm.array.subarray(0, vertexCount * 3));
  }
  const stored = storedFaceShading(geometry, triCount);
  if (!ptr) return;
  if (stored) {
    new Uint8Array(exp.memory.buffer, ptr, triCount).set(stored);
    exp.fe_mod_set_face_smooth(triCount);
    return;
  }
  if (nrm && nrm.itemSize === 3 && typeof exp.fe_mod_derive_face_smooth === 'function') {
    if (exp.fe_mod_derive_face_smooth() === 1) return;
  }
  new Uint8Array(exp.memory.buffer, ptr, triCount).fill(1);
  exp.fe_mod_set_face_smooth(triCount);
}

/* Edge sharpness, the way Blender's Edge Split reads it: a per-edge tag, not a
   property inferred from the two faces beside it. `feSharpEdges` is a flat
   Uint32Array of endpoint pairs (a0,b0,a1,b1,...) - exactly the shape the edit
   session's fe_edit_sharp_* exports already have, so committing an edit can hand
   them over with no re-indexing. Returns the count the kernel accepted. */
function uploadSharpEdges(exp, geometry) {
  if (typeof exp.fe_mod_set_sharp_edges !== 'function' ||
      typeof exp.fe_mod_sharp_edges_ptr !== 'function') return 0;
  const pairs = geometry?.userData?.feSharpEdges;
  if (!pairs || typeof pairs.length !== 'number' || (pairs.length & 1) !== 0) {
    exp.fe_mod_set_sharp_edges(0);
    return 0;
  }
  const cap = typeof exp.fe_mod_sharp_capacity === 'function' ? exp.fe_mod_sharp_capacity() : 0;
  const ptr = exp.fe_mod_sharp_edges_ptr();
  if (!cap || !ptr) { exp.fe_mod_set_sharp_edges(0); return 0; }
  const use = Math.min(pairs.length >> 1, cap);
  new Uint32Array(exp.memory.buffer, ptr, use * 2).set(pairs.subarray(0, use * 2));
  if (exp.fe_mod_set_sharp_edges(use) !== 1) return 0;
  return typeof exp.fe_mod_sharp_edge_count === 'function' ? exp.fe_mod_sharp_edge_count() : use;
}

/* Read the shading back out, so the next modifier in the stack starts from the
   same answer instead of guessing again from split normals. */
function readFaceShading(exp, geometry, triCount) {
  if (!geometry || typeof exp.fe_mod_face_smooth_ptr !== 'function') return;
  const ptr = exp.fe_mod_face_smooth_ptr();
  if (!ptr || !triCount) return;
  const flags = new Uint8Array(exp.memory.buffer, ptr, triCount).slice();
  geometry.userData = { ...(geometry.userData || {}), feFaceShading: flags };
}

/* Vertex groups survive a modifier the way Blender's custom-data interpolation
   lets them: the weight of an output vertex is the weight of the input vertex
   it came from. This pipeline re-derives topology instead of carrying per-vertex
   indices, so the match is by position - an output vertex takes the weight of
   the nearest input vertex, looked up in a hash grid keyed at 1/2048 of the
   mesh's size. When the counts already agree the arrays line up and the copy is
   exact, which is the common case for the first modifier in a stack. */
export function carryVertexWeights(weights, fromGeometry, toGeometry) {
  if (!weights) return null;
  const from = fromGeometry?.attributes?.position;
  const to = toGeometry?.attributes?.position;
  if (!from || !to) return null;
  if (weights.length === to.count) return weights;
  if (weights.length !== from.count) return null;
  toGeometry.computeBoundingBox?.();
  const box = toGeometry.boundingBox;
  const extent = box ? Math.max(box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z) : 1;
  const cell = Math.max((extent || 1) / 2048, 1e-9);
  const inv = 1 / cell;
  const buckets = new Map();
  const keyOf = (x, y, z) => `${Math.floor(x * inv)},${Math.floor(y * inv)},${Math.floor(z * inv)}`;
  for (let i = 0; i < from.count; i++) {
    const key = keyOf(from.getX(i), from.getY(i), from.getZ(i));
    const list = buckets.get(key);
    if (list) list.push(i); else buckets.set(key, [i]);
  }
  const out = new Float32Array(to.count);
  for (let i = 0; i < to.count; i++) {
    const x = to.getX(i), y = to.getY(i), z = to.getZ(i);
    const bx = Math.floor(x * inv), by = Math.floor(y * inv), bz = Math.floor(z * inv);
    let best = -1, bestD = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = buckets.get(`${bx + dx},${by + dy},${bz + dz}`);
          if (!list) continue;
          for (const j of list) {
            const ddx = from.getX(j) - x, ddy = from.getY(j) - y, ddz = from.getZ(j) - z;
            const d = ddx * ddx + ddy * ddy + ddz * ddz;
            if (d < bestD) { bestD = d; best = j; }
          }
        }
      }
    }
    out[i] = best >= 0 ? weights[best] : 0;
  }
  return out;
}

function runCppKernel(geometry, capsFn, call, prepare, vertexWeights) {
  const exp = cppExports();
  if (!exp) return null;
  const base = kernelCapacities(geometry);
  if (!base) return null;
  const attrs = geometry.attributes;
  for (const name of Object.keys(attrs)) if (name !== 'position' && name !== 'normal' && name !== 'uv') return null;
  if (attrs.position.itemSize !== 3) return null;
  const hasUv = !!(attrs.uv && attrs.uv.itemSize === 2);
  if (attrs.uv && !hasUv) return null;
  const caps = capsFn ? capsFn(base.v, base.t) : [base.v, base.t];
  if (!caps) return null;
  const vcap = Math.ceil(caps[0]), tcap = Math.ceil(caps[1]);
  if (vcap < base.v || tcap < base.t || vcap > 131072 || tcap > 262144) return null;
  try {
    if (exp.fe_mod_begin(vcap, tcap, hasUv ? 1 : 0) !== 0) return null;
    const buf = exp.memory.buffer;
    new Float32Array(buf, exp.fe_mod_in_pos_ptr(), base.v * 3).set(attrs.position.array.subarray(0, base.v * 3));
    const idxView = new Uint32Array(buf, exp.fe_mod_in_idx_ptr(), base.t * 3);
    if (geometry.index) idxView.set(geometry.index.array.subarray(0, base.t * 3));
    else for (let i = 0; i < base.t * 3; i++) idxView[i] = i;
    if (hasUv) new Float32Array(buf, exp.fe_mod_in_uv_ptr(), base.v * 2).set(attrs.uv.array.subarray(0, base.v * 2));
    exp.fe_mod_set_counts(base.v, base.t);
    uploadFaceShading(exp, geometry, base.v, base.t);
    /* The active vertex group, if the caller has one. fe_mod_set_vgroup(0)
       clears it: a kernel must never pick up the group the previous stage
       uploaded, because every modifier carries its own group name. */
    if (typeof exp.fe_mod_set_vgroup === 'function' && typeof exp.fe_mod_vgroup_ptr === 'function') {
      const ptr = exp.fe_mod_vgroup_ptr();
      if (vertexWeights && ptr && vertexWeights.length === base.v) {
        new Float32Array(exp.memory.buffer, ptr, base.v).set(vertexWeights);
        exp.fe_mod_set_vgroup(base.v);
      } else {
        exp.fe_mod_set_vgroup(0);
      }
    }
    /* Sharp edges ride with the mesh the way the face shading does. Kernels that
       do not read them are unaffected; Edge Split refuses to invent them. */
    uploadSharpEdges(exp, geometry);
    if (prepare && prepare(exp) === false) return null;
    if (call(exp) !== 0) return null;
    const counts = new Uint32Array(exp.memory.buffer, exp.fe_mod_counts_ptr(), 2);
    const outV = counts[0], outT = counts[1];
    if (!outV || !outT) return null;
    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(exp.memory.buffer, exp.fe_mod_in_pos_ptr(), outV * 3).slice(), 3));
    out.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(exp.memory.buffer, exp.fe_mod_normals_ptr(), outV * 3).slice(), 3));
    if (hasUv) out.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(exp.memory.buffer, exp.fe_mod_in_uv_ptr(), outV * 2).slice(), 2));
    out.setIndex(new THREE.BufferAttribute(new Uint32Array(exp.memory.buffer, exp.fe_mod_in_idx_ptr(), outT * 3).slice(), 1));
    readFaceShading(exp, out, outT);
    return updateBounds(out);
  } catch { return null; }
}

export function validateClosedManifold(geometry, label = 'Mesh', epsilon) {
  const p = assertPositions(geometry), idx = sourceIndices(geometry);
  if (idx.length < 12 || idx.length % 3) throw new Error(`${label} must be a closed manifold with at least four triangles`);
  const box = geometry.boundingBox || (geometry.computeBoundingBox(), geometry.boundingBox);
  const diag = box ? box.getSize(new THREE.Vector3()).length() : 1;
  const eps = epsilon ?? Math.max(diag * 1e-7, 1e-9);
  const canonical = new Uint32Array(p.count), ids = new Map();
  let next = 0;
  for (let i = 0; i < p.count; i++) {
    const key = vertexKey(p.getX(i), p.getY(i), p.getZ(i), eps);
    if (!ids.has(key)) ids.set(key, next++);
    canonical[i] = ids.get(key);
  }
  const edges = new Map(); let validTriangles = 0;
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const a = idx[i], b = idx[i + 1], c = idx[i + 2];
    if (a >= p.count || b >= p.count || c >= p.count) throw new Error(`${label} has an out-of-range triangle index`);
    const ax=p.getX(a),ay=p.getY(a),az=p.getZ(a),bx=p.getX(b),by=p.getY(b),bz=p.getZ(b),cx=p.getX(c),cy=p.getY(c),cz=p.getZ(c);
    const area2=Math.hypot((by-ay)*(cz-az)-(bz-az)*(cy-ay),(bz-az)*(cx-ax)-(bx-ax)*(cz-az),(bx-ax)*(cy-ay)-(by-ay)*(cx-ax));
    if (area2 <= eps * eps) continue;
    validTriangles++;
    for (const [u,v] of [[canonical[a],canonical[b]],[canonical[b],canonical[c]],[canonical[c],canonical[a]]]) {
      if (u === v) continue;
      const lo=Math.min(u,v),hi=Math.max(u,v),key=`${lo}:${hi}`,edge=edges.get(key)||{count:0,direction:0};
      edge.count++; edge.direction += u < v ? 1 : -1; edges.set(key,edge);
    }
  }
  if (validTriangles < 4) throw new Error(`${label} has too few non-degenerate triangles`);
  let open=0, nonManifold=0, inconsistent=0;
  for (const edge of edges.values()) { if (edge.count === 1) open++; else if (edge.count !== 2) nonManifold++; else if (edge.direction !== 0) inconsistent++; }
  if (open || nonManifold || inconsistent) throw new Error(`${label} must be a consistently oriented closed manifold (boundary edges: ${open}, non-manifold edges: ${nonManifold}, winding conflicts: ${inconsistent})`);
  return { triangles: validTriangles, edges: edges.size, vertices: next };
}

/* Boolean, from mesh_boolean.cc: the operand is baked into the target's space,
   uploaded as the session's target mesh, and the kernel does the three passes -
   BVH pair finding, cutting, and the inside test - in C++. The CSG.js path
   below stays as the fallback for when the core is missing. */
export function booleanGeometry(targetGeometry, operandGeometry, operandMatrixElements, operation = 'Difference') {
  const op = String(operation).toLowerCase();
  if (!['difference','union','intersect','intersection'].includes(op)) throw new Error(`Unsupported Boolean operation: ${operation}`);
  const opCode = op === 'difference' ? 0 : op === 'union' ? 1 : 2;
  const viaCpp = runCppKernel(targetGeometry,
    (v, t) => [Math.min(131072, v + 3 * t * 4 + 256), Math.min(262144, t * 6 + 256)],
    exp => exp.fe_mod_boolean(opCode, 0, 0),
    exp => {
      /* Baked into the target's own space, which is what the kernel's
         inside-test compares against. */
      const b = operandGeometry;
      const bp = b.attributes.position;
      if (!bp) return false;
      const src = b.index ? b.index.array : null;
      const tris = src ? Math.floor(src.length / 3) : Math.floor(bp.count / 3);
      if (!tris) return false;
      if (exp.fe_mod_target_begin(bp.count, tris) !== 0) return false;
      const mat = new THREE.Matrix4().fromArray(Array.from(operandMatrixElements || new THREE.Matrix4().elements));
      const v = new THREE.Vector3();
      const out = new Float32Array(bp.count * 3);
      for (let i = 0; i < bp.count; i++) {
        v.fromBufferAttribute(bp, i).applyMatrix4(mat);
        out[i * 3] = v.x; out[i * 3 + 1] = v.y; out[i * 3 + 2] = v.z;
      }
      new Float32Array(exp.memory.buffer, exp.fe_mod_target_pos_ptr(), out.length).set(out);
      const idx = new Uint32Array(exp.memory.buffer, exp.fe_mod_target_idx_ptr(), tris * 3);
      if (src) idx.set(src.subarray(0, tris * 3));
      else for (let i = 0; i < tris * 3; i++) idx[i] = i;
      const uv = b.attributes.uv;
      if (uv && typeof exp.fe_mod_target_uv_ptr === 'function') {
        const dst = new Float32Array(exp.memory.buffer, exp.fe_mod_target_uv_ptr(), bp.count * 2);
        for (let i = 0; i < bp.count; i++) { dst[i * 2] = uv.getX(i); dst[i * 2 + 1] = uv.getY(i); }
      }
      return true;
    });
  if (viaCpp) return viaCpp;
  validateClosedManifold(targetGeometry, 'Boolean target');
  validateClosedManifold(operandGeometry, 'Boolean operand');
  const aGeo = ensureNormalsAndUv(targetGeometry), bGeo = ensureNormalsAndUv(operandGeometry);
  const material = new THREE.MeshBasicMaterial();
  const aMesh = new THREE.Mesh(aGeo, material), bMesh = new THREE.Mesh(bGeo, material);
  try {
    aMesh.updateMatrix();
    bMesh.matrix.fromArray(Array.from(operandMatrixElements || new THREE.Matrix4().elements));
    bMesh.matrixAutoUpdate = false;
    bMesh.updateMatrixWorld(true);
    const a = CSG.fromMesh(aMesh), b = CSG.fromMesh(bMesh);
    const result = op === 'difference' ? a.subtract(b) : op === 'union' ? a.union(b) : a.intersect(b);
    const geometry = CSG.toGeometry(result, new THREE.Matrix4());
    if (!geometry.attributes.position || geometry.attributes.position.count % 3 !== 0) throw new Error('Boolean solver returned invalid triangle geometry');
    for (let i = 0; i < geometry.attributes.position.count; i++) {
      const p = geometry.attributes.position;
      if (!Number.isFinite(p.getX(i) + p.getY(i) + p.getZ(i))) { geometry.dispose(); throw new Error('Boolean solver returned non-finite vertices'); }
    }
    geometry.computeVertexNormals();
    return updateBounds(geometry);
  } catch (error) {
    throw new Error(`Boolean ${operation} failed: ${error?.message || error}`);
  } finally {
    aGeo.dispose(); bGeo.dispose(); material.dispose();
  }
}

export function arrayGeometry(geometry, {
  count = 2, offset = [1.8,0,0], relative = [0,0,0], rotationPerStep = 0,
  fitType = 'Fixed Count', fitLength = 10,
  merge = false, mergeDistance = 0.001, uvOffset = [0,0],
  rotation = [0,0,0], objectOffset = null
} = {}) {
  /* Blender's Array (MOD_array.cc): one offset matrix multiplied into a running
     matrix per copy, so a rotated or scaled offset compounds. Fit Length and
     Fit Curve replace Count with (length + 1e-6) / |offset| + 1 - the same
     arithmetic as arrayModifier_doArray - and Merge welds the seam between each
     copy and the one before it. */
  const fit = fitType === 'Fit Length' || fitType === 'Fit Curve';
  const asNumber = (v) => Number(v) || 0;
  /* The same estimate the kernel makes, only to size the buffers. */
  let copies;
  if (fit) {
    const box = geometry.boundingBox || (geometry.computeBoundingBox(), geometry.boundingBox);
    const size = box ? box.getSize(new THREE.Vector3()) : new THREE.Vector3();
    const step = [0,1,2].map(i => asNumber(offset[i]) + asNumber(relative[i]) * size.getComponent(i));
    const dist = Math.hypot(step[0], step[1], step[2]);
    copies = dist > 1e-6 ? Math.floor((asNumber(fitLength) + 1e-6) / dist) + 1 : 1;
  } else {
    copies = Math.round(count);
  }
  copies = clamp(copies, 1, 4096);
  const viaCpp = copies > 1 ? runCppKernel(geometry, (v,t)=>[v*copies, t*copies],
    exp => {
      const rot = [asNumber(rotation[0]), asNumber(rotation[1]), asNumber(rotation[2])];
      if (rotationPerStep && !rot[1]) rot[1] = asNumber(rotationPerStep);
      if (typeof exp.fe_mod_array_ex === 'function') {
        const hasObjectOffset = !!(objectOffset && objectOffset.length >= 16);
        if (hasObjectOffset) writeSessionMatrix(exp, objectOffset);
        return exp.fe_mod_array_ex(copies, fit ? (fitType === 'Fit Curve' ? 2 : 1) : 0, asNumber(fitLength), 3,
          ...offset.map(asNumber), ...relative.map(asNumber),
          rot[0], rot[1], rot[2],
          merge ? 1 : 0, Math.max(asNumber(mergeDistance), 0),
          asNumber(uvOffset[0]), asNumber(uvOffset[1]), hasObjectOffset ? 1 : 0);
      }
      return exp.fe_mod_array(copies, asNumber(offset[0]), asNumber(offset[1]), asNumber(offset[2]),
        asNumber(relative[0]), asNumber(relative[1]), asNumber(relative[2]), asNumber(rotationPerStep));
    }) : null;
  if (viaCpp) return viaCpp;
  const src = geometry.clone(), p = assertPositions(src);
  if (copies === 1) return src;
  src.computeBoundingBox(); const size=src.boundingBox.getSize(new THREE.Vector3());
  const step=[0,1,2].map(i=>(Number(offset[i])||0)+(Number(relative[i])||0)*size.getComponent(i));
  const attrs=Object.entries(src.attributes), result=new THREE.BufferGeometry();
  for (const [name,attr] of attrs) {
    const values=attrCtor(attr,attr.array.length*copies);
    for(let copy=0;copy<copies;copy++) for(let i=0;i<attr.count;i++) for(let c=0;c<attr.itemSize;c++) {
      let value=attr.array[i*attr.itemSize+c];
      if(name==='position'&&c<3) value+=step[c]*copy;
      values[copy*attr.array.length+i*attr.itemSize+c]=value;
    }
    result.setAttribute(name,new THREE.BufferAttribute(values,attr.itemSize,attr.normalized));
  }
  if(src.index) {
    const base=src.index.array, idx=new Uint32Array(base.length*copies);
    for(let copy=0;copy<copies;copy++) for(let i=0;i<base.length;i++) idx[copy*base.length+i]=base[i]+copy*p.count;
    result.setIndex(new THREE.BufferAttribute(idx,1));
  }
  for(let copy=0;copy<copies;copy++) for(const group of src.groups) result.addGroup(group.start+copy*(src.index?.count||p.count),group.count,group.materialIndex);
  return updateBounds(result);
}

export function weldGeometry(geometry, distance = 1e-5, { mode = 'All', vertexWeights = null, invertVertexGroup = false } = {}) {
  const viaCpp = runCppKernel(geometry, null,
    exp => exp.fe_mod_weld(Math.max(Number(distance)||0, 1e-9), mode === 'Connected' ? 1 : 0,
      invertVertexGroup ? 1 : 0), undefined, vertexWeights);
  if (viaCpp) return viaCpp;
  const p=assertPositions(geometry), eps=Math.max(Number(distance)||0,1e-9), idx=sourceIndices(geometry), attrs=Object.entries(geometry.attributes);
  /* Mode 'Connected' walks edges rather than looking for coincident points;
     the fallback keeps the by-distance shape and only honours the selection,
     which is what the kernel argument means. */
  const sel = vertexWeights && vertexWeights.length === p.count
    ? (i) => (vertexWeights[i] > 0) !== invertVertexGroup : null;
  const unique=[], map=new Map(), oldToNew=new Uint32Array(p.count), values=Object.fromEntries(attrs.map(([n])=>[n,[]]));
  const pushVertex = (i) => {
    const id = unique.length;
    unique.push([p.getX(i), p.getY(i), p.getZ(i)]);
    for (const [name, a] of attrs) for (let c = 0; c < a.itemSize; c++) values[name].push(a.array[i * a.itemSize + c]);
    return id;
  };
  for(let i=0;i<p.count;i++) {
    if (sel && !sel(i)) { oldToNew[i] = pushVertex(i); continue; }
    const key=vertexKey(p.getX(i),p.getY(i),p.getZ(i),eps); let id=map.get(key);
    if(id===undefined){id=pushVertex(i);map.set(key,id);}
    oldToNew[i]=id;
  }
  const outIdx=[];
  for(let i=0;i+2<idx.length;i+=3){const a=oldToNew[idx[i]],b=oldToNew[idx[i+1]],c=oldToNew[idx[i+2]];if(a!==b&&b!==c&&c!==a)outIdx.push(a,b,c)}
  if(!outIdx.length) throw new Error('Weld removed all non-degenerate faces');
  const out=new THREE.BufferGeometry();
  for(const [name,attr] of attrs)writeAttribute(out,name,values[name],attr.itemSize,attr);
  out.setIndex(new THREE.BufferAttribute(outIdx.length>65535?new Uint32Array(outIdx):new Uint16Array(outIdx),1));
  if(out.attributes.normal) out.deleteAttribute('normal');
  out.computeVertexNormals(); return updateBounds(out);
}

/* Triangulate, from Blender's tessellator.

   The n-gons are cut by `BLI_polyfill_calc` (ported to cpp/src/fe_polyfill.cpp,
   see NOTICE). A quad is cut on its shorter diagonal by default - Blender's
   SHORTEST_DIAGONAL - because it is the one choice that looks the same from
   both sides of the face; "Ear Clip" hands quads to the tessellator as well,
   and "Fixed" fans from the first corner, which is Blender's FIXED.

   The kernel keeps the vertex buffer exactly as it was and only rewrites the
   index, which is what the modifier is: the corners stay where they are and
   only the way the face is stitched changes. */
const TRIANGULATE_QUAD = { 'Beauty': 0, 'Ear Clip': 0, 'Shortest Diagonal': 1, 'Fixed': 2 };
const TRIANGULATE_NGON = { 'Beauty': 0, 'Ear Clip': 0, 'Fan': 1 };
/* Blender's Modifier default is BEAUTY for both, and the beauty pass is what
   turns an ear clipper's fan into the even triangulation a modeller expects. */
const triangulateBeauty = (quadMethod, ngonMethod) => quadMethod === 'Beauty' || ngonMethod === 'Beauty';

/* Which polygon each input triangle came from. Every triangle of a well-formed
   mesh lies wholly inside exactly one face ring, and the face with the smallest
   ring that contains all three corners is that face. Triangulate's
   Min Vertices setting needs this: a face below the threshold keeps the
   triangles it arrived with, so its diagonal does not move. */
function faceOwnersOfTriangles(faces, idx) {
  const atVertex = new Map();
  faces.forEach((ring, fi) => {
    for (const v of ring) {
      let list = atVertex.get(v);
      if (!list) atVertex.set(v, (list = []));
      list.push(fi);
    }
  });
  const owner = new Int32Array(Math.floor(idx.length / 3)).fill(-1);
  for (let t = 0; t < owner.length; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    let best = -1, bestLen = Infinity;
    for (const fi of atVertex.get(a) || []) {
      const ring = faces[fi];
      if (ring.length >= bestLen) continue;
      if (!ring.includes(b) || !ring.includes(c)) continue;
      best = fi; bestLen = ring.length;
    }
    owner[t] = best;
  }
  return owner;
}

function triangulateWithKernel(geometry, quadMethod, ngonMethod, beauty, onlyFaces, expectedTris) {
  const exp = cppExports();
  if (!exp || typeof exp.fe_polyfill_build !== 'function') return null;
  const faces = onlyFaces ?? globalThis.FEPoly?.facesInSlots?.(geometry);
  if (!Array.isArray(faces) || !faces.length) return null;
  const position = geometry.attributes.position;
  const verts = position.count;
  let corners = 0;
  for (const face of faces) corners += face.length;
  if (!corners) return null;
  if (verts > exp.fe_polyfill_max_vertices() || corners > exp.fe_polyfill_max_corners() || faces.length > exp.fe_polyfill_max_faces()) return null;
  /* Allocate before taking a view: the first call grows the memory and every
     view made before it would be detached. */
  if (exp.fe_polyfill_begin() !== 0) return null;
  if (typeof exp.fe_polyfill_set_beauty === 'function') exp.fe_polyfill_set_beauty(beauty ? 1 : 0);
  const buf = exp.memory.buffer;
  new Float32Array(buf, exp.fe_polyfill_positions_ptr(), verts * 3).set(position.array.subarray(0, verts * 3));
  const ring = new Uint32Array(buf, exp.fe_polyfill_ring_ptr(), corners);
  const start = new Uint32Array(buf, exp.fe_polyfill_start_ptr(), faces.length + 1);
  let at = 0;
  for (let f = 0; f < faces.length; f++) {
    start[f] = at;
    const face = faces[f];
    for (let i = 0; i < face.length; i++) ring[at++] = face[i];
  }
  start[faces.length] = at;
  const count = exp.fe_polyfill_build(verts, faces.length, corners, quadMethod, ngonMethod);
  if (count <= 0) return null;
  const tris = new Uint32Array(exp.memory.buffer, exp.fe_polyfill_tris_ptr(), count * 3).slice();

  /* Coverage check: the triangles have to account for the same surface the
     mesh did. A face ring the tessellator refused would show up here as lost
     area, and a silent hole is worse than the fallback. */
  const src = expectedTris ?? sourceIndices(geometry);
  const triArea = (a, b, c) => {
    const ax = position.getX(a), ay = position.getY(a), az = position.getZ(a);
    const bx = position.getX(b) - ax, by = position.getY(b) - ay, bz = position.getZ(b) - az;
    const cx = position.getX(c) - ax, cy = position.getY(c) - ay, cz = position.getZ(c) - az;
    return Math.hypot(by * cz - bz * cy, bz * cx - bx * cz, bx * cy - by * cx) * 0.5;
  };
  let before = 0, after = 0;
  for (let i = 0; i + 2 < src.length; i += 3) before += triArea(src[i], src[i + 1], src[i + 2]);
  for (let i = 0; i < count; i++) after += triArea(tris[i * 3], tris[i * 3 + 1], tris[i * 3 + 2]);
  if (before > 0 && Math.abs(after - before) > before * 1e-4) return null;
  return tris;
}

export function triangulateGeometry(geometry, { keepNormals = true, quadMethod = 'Beauty', ngonMethod = 'Beauty', minVertices = 4 } = {}) {
  const idx=sourceIndices(geometry);if(idx.length%3)throw new Error('Triangulate needs complete triangles');
  const indexed=geometry.clone();
  const quadPipe = TRIANGULATE_QUAD[quadMethod] ?? TRIANGULATE_QUAD['Beauty'];
  const ngonPipe = TRIANGULATE_NGON[ngonMethod] ?? TRIANGULATE_NGON['Beauty'];
  const beauty = triangulateBeauty(quadMethod, ngonMethod);
  /* Min Vertices: "Triangulate only polygons with vertex count greater than or
     equal to this number" (rna_modifier.cc). A face under the threshold is left
     with the triangles it already had, which is what keeps a quad's diagonal
     where the artist put it. */
  const minV = Math.max(3, Math.round(Number(minVertices) || 4));
  let tris = null;
  const faces = globalThis.FEPoly?.facesInSlots?.(geometry);
  if (faces && minV > 3 && faces.length) {
    const big = faces.filter(face => face.length >= minV);
    if (!big.length) {
      /* Nothing reaches the threshold: the modifier is a no-op and every
         triangle keeps the diagonal it came with. */
      tris = Uint32Array.from(idx);
    } else if (big.length < faces.length) {
      const small = new Uint8Array(faces.length);
      faces.forEach((face, fi) => { if (face.length < minV) small[fi] = 1; });
      const owner = faceOwnersOfTriangles(faces, idx);
      const kept = [], expected = [];
      for (let t = 0; t < owner.length; t++) {
        if (owner[t] >= 0 && small[owner[t]]) kept.push(idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]);
        else expected.push(idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]);
      }
      const restitched = triangulateWithKernel(geometry, quadPipe, ngonPipe, beauty, big, expected);
      if (restitched) {
        tris = new Uint32Array(kept.length + restitched.length);
        tris.set(kept, 0);
        tris.set(restitched, kept.length);
      }
    }
  }
  if (!tris) tris = triangulateWithKernel(geometry, quadPipe, ngonPipe, beauty);
  if (tris) indexed.setIndex(new THREE.BufferAttribute(tris, 1));
  else if (!geometry.index) indexed.setIndex(new THREE.BufferAttribute(Uint32Array.from({ length: idx.length }, (_, i) => idx[i]), 1));

  /* The modifier's output is a triangle soup: every corner gets its own vertex,
     so a face can carry its own normal and the face list the model had no
     longer describes it. This is the same shape the modifier has always
     returned - what changed is which triangles are in it. */
  const out=indexed.index?indexed.toNonIndexed():indexed;
  if(indexed!==out)indexed.dispose();
  if(out.userData){delete out.userData.feFaces;delete out.userData.feFaceVerts;delete out.userData.fePoly;}
  if(!keepNormals&&out.attributes.normal)out.deleteAttribute('normal');
  if(!out.attributes.normal)out.computeVertexNormals();
  return updateBounds(out);
}

/* The three decimate_type values, in RNA order (rna_modifier.cc). */
const DECIMATE_TYPES = { Collapse: 0, 'Un-Subdivide': 1, Planar: 2 };
const SYMMETRY_AXES = { X: 0, Y: 1, Z: 2 };

export function decimateGeometry(geometry, ratio = .5, maxFaces = 65000,
                                 { preserveBoundary = true, decimateType = 'Collapse', iterations = 1,
                                   angleLimit = 5, useSymmetry = false, symmetryAxis = 'X',
                                   dissolveBoundaries = false, vertexWeights = null,
                                   vertexGroupFactor = 0, invertVertexGroup = false } = {}) {
  /* The C++ kernels (ported from bmesh_decimate_collapse.cc,
     bmesh_decimate_unsubdivide.cc and bmesh_decimate_dissolve.cc) are the real
     implementation now, at every size - there is nothing the JS path does
     better. The JS below is a fallback for the collapse mode when the wasm
     engine is unavailable (a stripped build), and the clustering kernel
     fe_mod_decimate is kept for callers that ask for it by name. */
  const type = DECIMATE_TYPES[decimateType] ?? 0;
  const current = kernelCapacities(geometry);
  const viaCpp = current && runCppKernel(geometry, null, exp => {
    if (type === 1 && typeof exp.fe_mod_decimate_unsubdivide === 'function') {
      return exp.fe_mod_decimate_unsubdivide(Math.max(1, Math.round(Number(iterations) || 1)));
    }
    if (type === 2 && typeof exp.fe_mod_decimate_planar === 'function') {
      return exp.fe_mod_decimate_planar(Number(angleLimit) || 0, dissolveBoundaries ? 1 : 0);
    }
    const ratioNow = clamp(Number(ratio) || .5, .01, 1);
    const flag = preserveBoundary ? 1 : 0;
    if (typeof exp.fe_mod_decimate_collapse === 'function') {
      return exp.fe_mod_decimate_collapse(ratioNow, flag, useSymmetry ? 1 : 0,
        SYMMETRY_AXES[symmetryAxis] ?? 0, Math.max(0, Number(vertexGroupFactor) || 0),
        invertVertexGroup ? 1 : 0);
    }
    return exp.fe_mod_decimate(ratioNow, flag);
  }, undefined, type === 0 ? vertexWeights : null);
  if (viaCpp) return viaCpp;
  /* Un-Subdivide and Planar have no fallback: without the engine they would be
     the collapse at ratio 1, which is a different modifier. */
  if (type !== 0) return geometry.clone();
  const g=weldGeometry(geometry,1e-7),p=g.attributes.position,idx=g.index.array;
  const initialFaces=idx.length/3;
  if(initialFaces>maxFaces){g.dispose();throw new Error(`Decimate currently caps edge-collapse input at ${maxFaces} triangles; reduce source density first`)}
  const target=Math.max(1,Math.floor(initialFaces*clamp(ratio,.01,1)));
  if(initialFaces<=target)return g;

  const vCount=p.count,attrs=Object.entries(g.attributes);
  const arrays=Object.fromEntries(attrs.map(([name,a])=>[name,new Float64Array(a.array)]));
  const pos=arrays.position;

  /* Per-vertex symmetric 4x4 Garland-Heckbert plane error quadric (10 floats) */
  const quadrics=new Float64Array(vCount*10);
  const faceVerts=new Int32Array(idx.length);
  const faceAlive=new Uint8Array(initialFaces).fill(1);
  const vertFaces=Array.from({length:vCount},()=>[]);

  for(let f=0;f<initialFaces;f++){
    const a=idx[f*3],b=idx[f*3+1],c=idx[f*3+2];
    faceVerts[f*3]=a;faceVerts[f*3+1]=b;faceVerts[f*3+2]=c;
    vertFaces[a].push(f);vertFaces[b].push(f);vertFaces[c].push(f);
    const ax=pos[a*3],ay=pos[a*3+1],az=pos[a*3+2];
    const ux=pos[b*3]-ax,uy=pos[b*3+1]-ay,uz=pos[b*3+2]-az;
    const vx=pos[c*3]-ax,vy=pos[c*3+1]-ay,vz=pos[c*3+2]-az;
    let nx=uy*vz-uz*vy,ny=uz*vx-ux*vz,nz=ux*vy-uy*vx;
    const len=Math.hypot(nx,ny,nz);
    if(len>1e-12){
      nx/=len;ny/=len;nz/=len;
      const d=-(nx*ax+ny*ay+nz*az);
      const q=[nx*nx,nx*ny,nx*nz,nx*d,ny*ny,ny*nz,ny*d,nz*nz,nz*d,d*d];
      for(const v of [a,b,c]){const o=v*10;for(let k=0;k<10;k++)quadrics[o+k]+=q[k]}
    }
  }

  const evalQuadric=(o,x,y,z)=>{
    const q0=quadrics[o],q1=quadrics[o+1],q2=quadrics[o+2],q3=quadrics[o+3],q4=quadrics[o+4],q5=quadrics[o+5],q6=quadrics[o+6],q7=quadrics[o+7],q8=quadrics[o+8],q9=quadrics[o+9];
    return Math.max(0,q0*x*x+2*q1*x*y+2*q2*x*z+2*q3*x+q4*y*y+2*q5*y*z+2*q6*y+q7*z*z+2*q8*z+q9);
  };

  /* Binary min-heap of candidate collapses with lazy version invalidation */
  const vertStamp=new Uint32Array(vCount);
  const heapCost=[],heapA=[],heapB=[],heapSA=[],heapSB=[];
  const heapPush=(cost,a,b,sa,sb)=>{
    let i=heapCost.length;
    heapCost.push(cost);heapA.push(a);heapB.push(b);heapSA.push(sa);heapSB.push(sb);
    while(i>0){
      const p=(i-1)>>1;
      if(heapCost[p]<=heapCost[i])break;
      [heapCost[p],heapCost[i]]=[heapCost[i],heapCost[p]];
      [heapA[p],heapA[i]]=[heapA[i],heapA[p]];
      [heapB[p],heapB[i]]=[heapB[i],heapB[p]];
      [heapSA[p],heapSA[i]]=[heapSA[i],heapSA[p]];
      [heapSB[p],heapSB[i]]=[heapSB[i],heapSB[p]];
      i=p;
    }
  };
  const heapPop=()=>{
    const top={cost:heapCost[0],a:heapA[0],b:heapB[0],sa:heapSA[0],sb:heapSB[0]};
    const last=heapCost.length-1;
    if(last===0){heapCost.pop();heapA.pop();heapB.pop();heapSA.pop();heapSB.pop();return top}
    heapCost[0]=heapCost.pop();heapA[0]=heapA.pop();heapB[0]=heapB.pop();heapSA[0]=heapSA.pop();heapSB[0]=heapSB.pop();
    let i=0;
    for(;;){
      const l=i*2+1,r=l+1;let s=i;
      if(l<heapCost.length&&heapCost[l]<heapCost[s])s=l;
      if(r<heapCost.length&&heapCost[r]<heapCost[s])s=r;
      if(s===i)break;
      [heapCost[s],heapCost[i]]=[heapCost[i],heapCost[s]];
      [heapA[s],heapA[i]]=[heapA[i],heapA[s]];
      [heapB[s],heapB[i]]=[heapB[i],heapB[s]];
      [heapSA[s],heapSA[i]]=[heapSA[i],heapSA[s]];
      [heapSB[s],heapSB[i]]=[heapSB[i],heapSB[s]];
      i=s;
    }
    return top;
  };

  const edgeCostAndPush=(u,v)=>{
    if(u===v)return;
    const lo=Math.min(u,v),hi=Math.max(u,v);
    const mx=(pos[lo*3]+pos[hi*3])*.5,my=(pos[lo*3+1]+pos[hi*3+1])*.5,mz=(pos[lo*3+2]+pos[hi*3+2])*.5;
    const dx=pos[lo*3]-pos[hi*3],dy=pos[lo*3+1]-pos[hi*3+1],dz=pos[lo*3+2]-pos[hi*3+2];
    const d2=dx*dx+dy*dy+dz*dz;
    const qErr=evalQuadric(lo*10,mx,my,mz)+evalQuadric(hi*10,mx,my,mz);
    heapPush(qErr+d2*0.02,lo,hi,vertStamp[lo],vertStamp[hi]);
  };

  const seenInit=new Set();
  for(let f=0;f<initialFaces;f++){
    const a=faceVerts[f*3],b=faceVerts[f*3+1],c=faceVerts[f*3+2];
    for(const [u,v]of [[a,b],[b,c],[c,a]]){
      const lo=Math.min(u,v),hi=Math.max(u,v),key=lo*vCount+hi;
      if(!seenInit.has(key)){seenInit.add(key);edgeCostAndPush(lo,hi)}
    }
  }

  const collapsed=new Uint8Array(vCount);
  let liveFaces=initialFaces;

  while(liveFaces>target&&heapCost.length>0){
    const item=heapPop();
    const a=item.a,b=item.b;
    if(collapsed[a]||collapsed[b]||vertStamp[a]!==item.sa||vertStamp[b]!==item.sb)continue;

    /* Check that collapsing b -> a removes at least one face */
    let removedCount=0;
    for(const f of vertFaces[b]){
      if(!faceAlive[f])continue;
      const v0=faceVerts[f*3],v1=faceVerts[f*3+1],v2=faceVerts[f*3+2];
      if(v0===a||v1===a||v2===a)removedCount++;
    }
    if(!removedCount)continue;
    if(liveFaces-removedCount<1)continue;

    for(const [name,attr]of attrs){
      const arr=arrays[name],is=attr.itemSize,ka=a*is,kb=b*is;
      for(let c=0;c<is;c++)arr[ka+c]=(arr[ka+c]+arr[kb+c])*.5;
    }
    for(let k=0;k<10;k++)quadrics[a*10+k]+=quadrics[b*10+k];
    collapsed[b]=1;
    vertStamp[a]++;vertStamp[b]++;

    const neighborSet=new Set();
    for(const f of vertFaces[b]){
      if(!faceAlive[f])continue;
      for(let k=0;k<3;k++)if(faceVerts[f*3+k]===b)faceVerts[f*3+k]=a;
      const v0=faceVerts[f*3],v1=faceVerts[f*3+1],v2=faceVerts[f*3+2];
      if(v0===v1||v1===v2||v2===v0){
        faceAlive[f]=0;liveFaces--;
      }else{
        vertFaces[a].push(f);
      }
    }
    vertFaces[b].length=0;

    const keptA=[];
    for(const f of vertFaces[a]){
      if(!faceAlive[f])continue;
      keptA.push(f);
      for(let k=0;k<3;k++){const v=faceVerts[f*3+k];if(v!==a&&!collapsed[v])neighborSet.add(v)}
    }
    vertFaces[a]=keptA;
    for(const nb of neighborSet)edgeCostAndPush(a,nb);
  }

  const remap=new Map(),out=new THREE.BufferGeometry(),values=Object.fromEntries(attrs.map(([name])=>[name,[]])),outIdx=[];
  for(let f=0;f<initialFaces;f++){
    if(!faceAlive[f])continue;
    const v0=faceVerts[f*3],v1=faceVerts[f*3+1],v2=faceVerts[f*3+2];
    if(v0===v1||v1===v2||v2===v0)continue;
    for(const old of [v0,v1,v2]){
      let id=remap.get(old);
      if(id===undefined){
        id=remap.size;remap.set(old,id);
        for(const [name,a]of attrs)for(let c=0;c<a.itemSize;c++)values[name].push(arrays[name][old*a.itemSize+c]);
      }
      outIdx.push(id);
    }
  }
  if(!outIdx.length){g.dispose();throw new Error('Decimate collapsed the mesh to no triangles')}
  for(const [name,a]of attrs)if(name!=='normal')writeAttribute(out,name,values[name],a.itemSize,a);
  out.setIndex(new THREE.BufferAttribute(outIdx.length>65535?new Uint32Array(outIdx):new Uint16Array(outIdx),1));
  out.computeVertexNormals();g.dispose();return updateBounds(out);
}

/* Mirror, from MOD_mirror.cc: the mesh is reflected across each enabled axis,
   the reflection's winding flipped, and optionally bisected first - upstream's
   BM_mesh_bisect_plane() - so a half-modelled mesh can be completed by its own
   other half. */
export function mirrorGeometry(geometry, { axes = [true,false,false], clipping = false, mergeDistance = 1e-6,
                                            bisectAxes = [false,false,false], bisectFlip = [false,false,false],
                                            bisectThreshold = 1e-4, useMirrorU = false, useMirrorV = false,
                                            mirrorOffsetU = 0, mirrorOffsetV = 0, useMirrorUdim = false } = {}) {
  const mirrorAxes = axes.map(Boolean);
  const mirrorCopies = 1 << mirrorAxes.filter(Boolean).length;
  const bm = (bisectAxes[0]?1:0)|(bisectAxes[1]?2:0)|(bisectAxes[2]?4:0);
  const bf = (bisectFlip[0]?1:0)|(bisectFlip[1]?2:0)|(bisectFlip[2]?4:0);
  /* A bisect cuts every straddling triangle in two and adds a vertex per
     crossing, and the commit then splits the corners of the flat faces it
     produced, so the finished mesh needs up to three vertices per triangle. */
  const viaCpp = runCppKernel(geometry,
    (v,t)=>[Math.min(131072,(v+t*2)*mirrorCopies*3), Math.min(262144,t*2*mirrorCopies+8)],
    exp => exp.fe_mod_mirror((mirrorAxes[0]?1:0)|(mirrorAxes[1]?2:0)|(mirrorAxes[2]?4:0), clipping ? 1 : 0,
      mergeDistance, bm, bf, Number(bisectThreshold)||0,
      useMirrorU ? 1 : 0, useMirrorV ? 1 : 0, Number(mirrorOffsetU)||0, Number(mirrorOffsetV)||0,
      useMirrorUdim ? 1 : 0));
  if (viaCpp) return viaCpp;
  const src=geometry.clone(), p=assertPositions(src), idx=sourceIndices(src), enabled=axes.map(Boolean), flags=[];
  for(let bits=0;bits<(1<<enabled.filter(Boolean).length);bits++){const signs=[1,1,1];let j=0;for(let axis=0;axis<3;axis++)if(enabled[axis]){if(bits&(1<<j))signs[axis]=-1;j++}flags.push(signs)}
  const result=new THREE.BufferGeometry(), attrs=Object.entries(src.attributes);
  for(const [name,attr] of attrs){const values=attrCtor(attr,attr.array.length*flags.length);for(let k=0;k<flags.length;k++)for(let i=0;i<attr.count;i++)for(let c=0;c<attr.itemSize;c++){let v=attr.array[i*attr.itemSize+c];if(name==='position'&&c<3)v*=flags[k][c];else if(name==='normal'&&c<3)v*=flags[k][c];else if(name==='tangent'&&c<3)v*=flags[k][c];else if(name==='tangent'&&c===3)v*=flags[k][0]*flags[k][1]*flags[k][2];values[k*attr.array.length+i*attr.itemSize+c]=v}result.setAttribute(name,new THREE.BufferAttribute(values,attr.itemSize,attr.normalized))}
  const out=[];for(let k=0;k<flags.length;k++){const reflected=flags[k][0]*flags[k][1]*flags[k][2]<0;for(let i=0;i+2<idx.length;i+=3){const a=idx[i]+k*p.count,b=idx[i+1]+k*p.count,c=idx[i+2]+k*p.count;if(reflected)out.push(c,b,a);else out.push(a,b,c)}}
  result.setIndex(new THREE.BufferAttribute(out.length>65535?new Uint32Array(out):new Uint16Array(out),1));
  if(clipping&&flags.length>1){const welded=weldGeometry(result,mergeDistance);src.dispose();result.dispose();return welded}
  src.dispose();return updateBounds(result);
}

/* The modifier session's ceilings, from cpp/src/fe_modifiers.cpp. No
   subdivision can be built past them, whatever the slider says. */
const SUBDIV_MAX_VERTS = 131072;
const SUBDIV_MAX_TRIS = 262144;

/* Subdivide the way the Subdivision Surface modifier does, in the two modes
   Blender offers:

     - Catmull-Clark (the default): every triangle becomes four and the surface
       is relaxed once per level, so a cube rounds off into a ball;
     - Simple: the same split, and nothing moves. The midpoints lie exactly on
       the edges they split and the old vertices keep their positions, so the
       silhouette of the mesh does not change - only its topology, for whatever
       sits above this modifier in the stack.

   A level quadruples the triangles, so the levels a mesh can take are decided
   by the session that builds them, not by the slider: the kernel builds as many
   as fit and says how many, and the reference path below counts before each
   level the same way. The level actually built is written to
   geometry.userData.feSubdivision, so the panel can say "level 6 of 10" rather
   than quietly doing something else. */
export function subdivideLoop(geometry, levels = 1, options = {}) {
  /* The third argument used to be a bare triangle ceiling. */
  const opts = typeof options === 'number' ? { maxFaces: options } : (options || {});
  const requested = clamp(Math.round(Number(levels) || 0), 0, 10);
  const simple = opts.simple === true || opts.mode === 'Simple' || opts.type === 'Simple';
  const triCeiling = Math.min(SUBDIV_MAX_TRIS, Math.max(4, Math.round(Number(opts.maxFaces) || 200000)));
  const built = requested > 0
    ? (subdivideViaCpp(geometry, requested, simple) || subdivideReference(geometry, requested, simple, triCeiling))
    : subdivideReference(geometry, 0, simple, triCeiling);
  const out = built.geometry;
  out.userData = { ...(out.userData || {}), feSubdivision: { requested, levels: built.levels, simple, limited: built.levels < requested } };
  return out;
}

/* The C++ session, asked for the levels the user wants and told how many it
   managed. Reserving the whole session up front is what lets the kernel answer
   that itself: it stops at the last level that fits, and the number it returns
   is the number of levels in the buffers. */
function subdivideViaCpp(geometry, levels, simple) {
  const exp = cppExports();
  if (!exp) return null;
  const base = kernelCapacities(geometry);
  if (!base) return null;
  const attrs = geometry.attributes;
  for (const name of Object.keys(attrs)) if (name !== 'position' && name !== 'normal' && name !== 'uv') return null;
  if (attrs.position.itemSize !== 3) return null;
  const hasUv = !!(attrs.uv && attrs.uv.itemSize === 2);
  if (attrs.uv && !hasUv) return null;
  try {
    if (exp.fe_mod_begin(SUBDIV_MAX_VERTS, SUBDIV_MAX_TRIS, hasUv ? 1 : 0) !== 0) return null;
    const buf = exp.memory.buffer;
    new Float32Array(buf, exp.fe_mod_in_pos_ptr(), base.v * 3).set(attrs.position.array.subarray(0, base.v * 3));
    const idxView = new Uint32Array(buf, exp.fe_mod_in_idx_ptr(), base.t * 3);
    if (geometry.index) idxView.set(geometry.index.array.subarray(0, base.t * 3));
    else for (let i = 0; i < base.t * 3; i++) idxView[i] = i;
    if (hasUv) new Float32Array(buf, exp.fe_mod_in_uv_ptr(), base.v * 2).set(attrs.uv.array.subarray(0, base.v * 2));
    /* The source normals have to go up with the rest: uploadFaceShading() reads
       flat-vs-smooth off them when the geometry carries no stored flags, and
       without them it sees a zeroed buffer, calls every face smooth, and
       subdivides a flat cube into a rounded one. */
    if (attrs.normal && attrs.normal.itemSize === 3 && typeof exp.fe_mod_in_nrm_ptr === 'function') {
      new Float32Array(buf, exp.fe_mod_in_nrm_ptr(), base.v * 3).set(attrs.normal.array.subarray(0, base.v * 3));
    }
    exp.fe_mod_set_counts(base.v, base.t);
    uploadFaceShading(exp, geometry, base.v, base.t);
    const built = exp.fe_mod_subdivide(levels, simple ? 1 : 0);
    if (built < 1) return null;
    const counts = new Uint32Array(exp.memory.buffer, exp.fe_mod_counts_ptr(), 2);
    const outV = counts[0], outT = counts[1];
    if (!outV || !outT) return null;
    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(exp.memory.buffer, exp.fe_mod_in_pos_ptr(), outV * 3).slice(), 3));
    out.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(exp.memory.buffer, exp.fe_mod_normals_ptr(), outV * 3).slice(), 3));
    if (hasUv) out.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(exp.memory.buffer, exp.fe_mod_in_uv_ptr(), outV * 2).slice(), 2));
    out.setIndex(new THREE.BufferAttribute(new Uint32Array(exp.memory.buffer, exp.fe_mod_in_idx_ptr(), outT * 3).slice(), 1));
    readFaceShading(exp, out, outT);
    return { geometry: updateBounds(out), levels: built };
  } catch { return null; }
}

/* The reference path, used when there is no compiled core. Same ceilings, same
   "stop at the last level that fits" rule, counted before each level because
   here the counts are known exactly. */
function subdivideReference(geometry, levels, simple, triCeiling = 200000) {
  let g = weldGeometry(geometry, 1e-7);
  let built = 0;
  for (let level = 0; level < levels; level++) {
    const p = g.attributes.position, idx = g.index.array, faceCount = idx.length / 3;
    /* The split adds three vertices per triangle before the weld takes the
       duplicates back, and four triangles out of every one. */
    if (p.count + faceCount * 3 > SUBDIV_MAX_VERTS || faceCount * 4 > triCeiling) break;
    const edgeMap = new Map(), neighbors = Array.from({ length: p.count }, () => new Set());
    const edge = (a, b, opp) => { const lo = Math.min(a, b), hi = Math.max(a, b), key = `${lo}:${hi}`; let e = edgeMap.get(key); if (!e) { e = { a: lo, b: hi, opposites: [] }; edgeMap.set(key, e); } if (opp !== undefined) e.opposites.push(opp); neighbors[a].add(b); neighbors[b].add(a); };
    for (let i = 0; i < idx.length; i += 3) { const a = idx[i], b = idx[i + 1], c = idx[i + 2]; edge(a, b, c); edge(b, c, a); edge(c, a, b); }
    const boundary = Array.from({ length: p.count }, () => []); for (const e of edgeMap.values()) if (e.opposites.length === 1) { boundary[e.a].push(e.b); boundary[e.b].push(e.a); }
    const attrs = Object.entries(g.attributes), values = Object.fromEntries(attrs.map(([n]) => [n, []]));
    const oldPos = Array.from({ length: p.count }, (_, i) => new THREE.Vector3(p.getX(i), p.getY(i), p.getZ(i)));
    for (let i = 0; i < p.count; i++) {
      let q = oldPos[i].clone(), bn = boundary[i];
      if (!simple) {
        if (bn.length >= 2) q.multiplyScalar(.75).addScaledVector(oldPos[bn[0]], .125).addScaledVector(oldPos[bn[1]], .125);
        else { const ns = [...neighbors[i]], n = ns.length; if (n) { const beta = n === 3 ? 3 / 16 : 3 / (8 * n); q.multiplyScalar(1 - n * beta); for (const j of ns) q.addScaledVector(oldPos[j], beta); } }
      }
      for (const [name, a] of attrs) for (let c = 0; c < a.itemSize; c++) values[name].push(name === 'position' ? q.getComponent(c) : a.array[i * a.itemSize + c]);
    }
    const edgeIndex = new Map();
    for (const [key, e] of edgeMap) {
      const va = oldPos[e.a], vb = oldPos[e.b];
      let q;
      if (simple) q = va.clone().add(vb).multiplyScalar(.5);
      else {
        q = va.clone().add(vb).multiplyScalar(.375);
        if (e.opposites.length === 1) q.copy(va).add(vb).multiplyScalar(.5);
        else if (e.opposites.length >= 2) q.addScaledVector(oldPos[e.opposites[0]], .125).addScaledVector(oldPos[e.opposites[1]], .125);
      }
      const id = values.position.length / 3; edgeIndex.set(key, id);
      for (const [name, a] of attrs) for (let c = 0; c < a.itemSize; c++) values[name].push(name === 'position' ? q.getComponent(c) : (a.array[e.a * a.itemSize + c] + a.array[e.b * a.itemSize + c]) * .5);
    }
    const ei = (a, b) => edgeIndex.get(`${Math.min(a, b)}:${Math.max(a, b)}`), out = []; for (let i = 0; i < idx.length; i += 3) { const a = idx[i], b = idx[i + 1], c = idx[i + 2], ab = ei(a, b), bc = ei(b, c), ca = ei(c, a); out.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca); }
    const next = new THREE.BufferGeometry(); for (const [name, a] of attrs) if (name !== 'normal') writeAttribute(next, name, values[name], a.itemSize, a);
    next.setIndex(new THREE.BufferAttribute(out.length > 65535 ? new Uint32Array(out) : new Uint16Array(out), 1));
    next.computeVertexNormals(); updateBounds(next); g.dispose(); g = next;
    built++;
  }
  return { geometry: g, levels: built };
}

/* The normal-split pass on its own: rebuild a mesh's normals from its per-face
   shading, without touching a vertex. A flat face's corners cannot be shared
   with the faces around it, so those corners are broken apart; everything else
   is left exactly where it was. Used wherever the app needs Object Mode to show
   the shading Edit Mode ended on, and exported so the tests can hold it. */
export function shadeGeometry(geometry) {
  const viaCpp = runCppKernel(geometry, (v,t)=>[v + t * 3, t], exp => exp.fe_mod_shade());
  /* No kernel, no split: handing back the mesh unchanged is honest, and the
     caller still owns (and can dispose) what it passed in. */
  return viaCpp || geometry;
}

export function solidifyGeometry(geometry, thickness = .1, offset = -1, { rim = true, evenThickness = true, flipNormals = false, rimOnly = false, thicknessClamp = 0, useAngleClamp = false, vertexWeights = null, thicknessVertexGroup = 1, invertVertexGroup = false } = {}) {
  /* Two shells (2t triangles) plus a quad per boundary edge. A vertex-split
     mesh - a box fresh out of three, where every face has its own corners - can
     have up to 3t boundary edges, so the rim alone is 6t triangles. */
  const viaCpp = Math.abs(thickness) < 1e-9 ? null : runCppKernel(geometry, (v,t)=>[v*2, t*8],
    exp => exp.fe_mod_solidify(Number(thickness)||0, Number(offset)||0, rim ? 1 : 0, evenThickness ? 1 : 0,
      flipNormals ? 1 : 0, rimOnly ? 1 : 0, Math.max(0, Number(thicknessClamp)||0), useAngleClamp ? 1 : 0,
      Math.max(0, Math.min(1, Number(thicknessVertexGroup) || 0)), invertVertexGroup ? 1 : 0),
    undefined, vertexWeights);
  if (viaCpp) return viaCpp;
  if(Math.abs(thickness)<1e-9)return geometry.clone();
  const src=geometry.clone(), p=assertPositions(src);if(!src.attributes.normal)src.computeVertexNormals();
  const n=src.attributes.normal, idx=sourceIndices(src), count=p.count, out=new THREE.BufferGeometry(), attrs=Object.entries(src.attributes), values=Object.fromEntries(attrs.map(([name])=>[name,[]]));
  const outer=thickness*(1-offset)*.5, inner=-thickness*(1+offset)*.5;
  for(let layer=0;layer<2;layer++)for(let i=0;i<count;i++)for(const [name,a]of attrs)for(let c=0;c<a.itemSize;c++){
    let v=a.array[i*a.itemSize+c];if(name==='position'&&c<3)v+=n.array[i*3+c]*(layer?inner:outer);values[name].push(v);
  }
  for(const [name,a]of attrs)writeAttribute(out,name,values[name],a.itemSize,a);
  const faces=[];for(let i=0;i+2<idx.length;i+=3){faces.push(idx[i],idx[i+1],idx[i+2],idx[i+2]+count,idx[i+1]+count,idx[i]+count)}
  const box=src.boundingBox|| (src.computeBoundingBox(),src.boundingBox), eps=Math.max(box.getSize(new THREE.Vector3()).length()*1e-7,1e-9), canonical=new Uint32Array(count), keys=new Map();let next=0;
  for(let i=0;i<count;i++){const key=vertexKey(p.getX(i),p.getY(i),p.getZ(i),eps);if(!keys.has(key))keys.set(key,next++);canonical[i]=keys.get(key)}
  const edges=new Map();for(let i=0;i+2<idx.length;i+=3){const tri=[idx[i],idx[i+1],idx[i+2]],a=old=>canonical[old];for(const [u,v]of [[tri[0],tri[1]],[tri[1],tri[2]],[tri[2],tri[0]]]){const cu=a(u),cv=a(v),lo=Math.min(cu,cv),hi=Math.max(cu,cv),key=`${lo}:${hi}`;let e=edges.get(key);if(!e){e={count:0,a:u,b:v,normal:new THREE.Vector3().crossVectors(new THREE.Vector3().fromBufferAttribute(p,tri[1]).sub(new THREE.Vector3().fromBufferAttribute(p,tri[0])),new THREE.Vector3().fromBufferAttribute(p,tri[2]).sub(new THREE.Vector3().fromBufferAttribute(p,tri[0]))).normalize()};edges.set(key,e)}e.count++}}
  for(const e of edges.values())if(e.count===1){const a=e.a,b=e.b,oa=new THREE.Vector3(p.getX(a)+n.getX(a)*outer,p.getY(a)+n.getY(a)*outer,p.getZ(a)+n.getZ(a)*outer),ob=new THREE.Vector3(p.getX(b)+n.getX(b)*outer,p.getY(b)+n.getY(b)*outer,p.getZ(b)+n.getZ(b)*outer),ib=new THREE.Vector3(p.getX(b)+n.getX(b)*inner,p.getY(b)+n.getY(b)*inner,p.getZ(b)+n.getZ(b)*inner),ia=new THREE.Vector3(p.getX(a)+n.getX(a)*inner,p.getY(a)+n.getY(a)*inner,p.getZ(a)+n.getZ(a)*inner);const want=new THREE.Vector3().subVectors(new THREE.Vector3().fromBufferAttribute(p,b),new THREE.Vector3().fromBufferAttribute(p,a)).cross(e.normal),got=new THREE.Vector3().crossVectors(ob.clone().sub(oa),ib.clone().sub(oa));if(got.dot(want)>=0)faces.push(a,b,b+count,a,b+count,a+count);else faces.push(b,a,a+count,b,a+count,b+count)}
  out.setIndex(new THREE.BufferAttribute(faces.length>65535?new Uint32Array(faces):new Uint16Array(faces),1));out.deleteAttribute('normal');out.computeVertexNormals();updateBounds(out);src.dispose();return out;
}

/* Bevel, ported from bmesh_bevel.cc: coplanar triangles are welded into n-gon
   faces first, so the cube in a triangle buffer bevels as six quads rather than
   eighteen strips along its diagonals. Every edge then becomes a strip, every
   vertex a patch, and more than one segment follows a circular arc whose shape
   Profile bends. clampOverlap keeps the offsets from crossing. */
/* Blender's own enumerations, in RNA order: bmesh_bevel.cc reads
   BEVEL_AMT_OFFSET/WIDTH/DEPTH/PERCENT, and MOD_bevel.c reads
   BEVEL_LIMIT_NONE/ANGLE with the angle limit in radians. */
const OFFSET_TYPES={Offset:0,Width:1,Depth:2,Percent:3};
const LIMIT_METHODS={None:0,Angle:1};

export function bevelGeometry(geometry,{width=.15,segments=4,clampOverlap=true,profile=.5,offsetType='Offset',limitMethod='None',angleLimit=30}={}){
  if(!Number.isFinite(width)||width<0)throw new Error('Bevel width must be a finite non-negative value');
  if(width<=1e-7)return geometry.clone();
  const seg=Math.max(1,Math.min(16,Math.round(Number(segments)||1)));
  /* A bevel grows both counts several times over: one corner per face corner,
     one strip end per edge and segment, one patch per corner. The estimates
     below are deliberately loose - running short only costs the fallback. */
  const viaCpp = runCppKernel(geometry,
    (v,t)=>[Math.min(131072,v*(seg+2)+256),Math.min(262144,t*(3*seg+10)+256)],
    exp=>exp.fe_mod_bevel(width,seg,clampOverlap?1:0,Number(profile)||.5,
      OFFSET_TYPES[offsetType]??0,LIMIT_METHODS[limitMethod]??0,Number(angleLimit)||0));
  if(viaCpp) return viaCpp;
  const src=weldGeometry(geometry,1e-7);
  try{
    validateClosedManifold(src,'Bevel input');
    const p=src.attributes.position,idx=src.index.array,triCount=idx.length/3,faces=[],edgeMap=new Map(),normals=[];
    for(let f=0;f<triCount;f++){
      const a=idx[f*3],b=idx[f*3+1],c=idx[f*3+2],pa=new THREE.Vector3(p.getX(a),p.getY(a),p.getZ(a)),pb=new THREE.Vector3(p.getX(b),p.getY(b),p.getZ(b)),pc=new THREE.Vector3(p.getX(c),p.getY(c),p.getZ(c));
      const normal=new THREE.Vector3().crossVectors(pb.clone().sub(pa),pc.clone().sub(pa)).normalize();normals.push(normal);faces.push({id:f,verts:[a,b,c],edges:[[a,b],[b,c],[c,a]],normal,point:pa.clone().add(pb).add(pc).multiplyScalar(1/3)});
      for(const [u,v]of [[a,b],[b,c],[c,a]]){const lo=Math.min(u,v),hi=Math.max(u,v),key=`${lo}:${hi}`;let e=edgeMap.get(key);if(!e){e={a:lo,b:hi,faces:[]};edgeMap.set(key,e)}e.faces.push(f)}
    }
    let minEdge=Infinity;for(const e of edgeMap.values()){const dx=p.getX(e.a)-p.getX(e.b),dy=p.getY(e.a)-p.getY(e.b),dz=p.getZ(e.a)-p.getZ(e.b);minEdge=Math.min(minEdge,Math.hypot(dx,dy,dz))}
    const bevelWidth=clampOverlap?Math.min(width,minEdge*.45):width;if(!clampOverlap&&bevelWidth>=minEdge*.5)throw new Error('Bevel width overlaps adjacent edges; enable Clamp Overlap or reduce width');
    const adjacency=Array.from({length:triCount},()=>[]),coplanar=(a,b)=>a.normal.dot(b.normal)>.9995&&Math.abs(a.normal.dot(b.point.clone().sub(a.point)))<Math.max(minEdge*1e-5,1e-8);
    for(const e of edgeMap.values()){if(e.faces.length!==2)throw new Error('Bevel requires a closed two-manifold mesh');const a=faces[e.faces[0]],b=faces[e.faces[1]];if(coplanar(a,b)){adjacency[a.id].push(b.id);adjacency[b.id].push(a.id)}}
    const groups=[],faceGroup=new Int32Array(triCount).fill(-1);
    for(let seed=0;seed<triCount;seed++)if(faceGroup[seed]<0){const id=groups.length,stack=[seed],list=[];faceGroup[seed]=id;while(stack.length){const f=stack.pop();list.push(f);for(const n of adjacency[f])if(faceGroup[n]<0){faceGroup[n]=id;stack.push(n)}}groups.push(list)}
    const polyFaces=[];
    for(let id=0;id<groups.length;id++){
      const members=groups[id],memberSet=new Set(members),boundary=[];let normal=new THREE.Vector3(),point=new THREE.Vector3();
      for(const f of members){const face=faces[f];normal.add(face.normal);point.add(face.point);for(const [a,b]of face.edges){const e=edgeMap.get(`${Math.min(a,b)}:${Math.max(a,b)}`);if(e.faces.some(other=>!memberSet.has(other)))boundary.push([a,b])}}
      normal.normalize();point.multiplyScalar(1/members.length);
      if(boundary.length<3)throw new Error('Bevel could not build a polygon boundary for an input face');
      const next=new Map();for(const [a,b]of boundary){if(next.has(a))throw new Error('Bevel currently supports simple convex face loops without holes');next.set(a,b)}
      const loop=[],start=boundary[0][0];let v=start;for(let i=0;i<=boundary.length;i++){if(i===boundary.length)break;if(loop.includes(v))break;loop.push(v);v=next.get(v);if(v===undefined)throw new Error('Bevel face boundary is open')}
      if(v!==start||loop.length!==boundary.length)throw new Error('Bevel face boundary has multiple loops or an unsupported hole');
      polyFaces.push({id,loop,normal,point,inset:new Map()});
    }
    const convexTolerance=Math.max(minEdge*1e-5,1e-7);
    let isConcave=false;
    for(const face of polyFaces){for(let i=0;i<p.count;i++){const q=new THREE.Vector3(p.getX(i),p.getY(i),p.getZ(i));if(face.normal.dot(q.clone().sub(face.point))>convexTolerance){isConcave=true;break}}if(isConcave)break}
    if(isConcave){
      /* Concave closed two-manifold (e.g., Torus or Boolean CSG solid):
       * Perform crease-preserving Loop subdivision + smooth edge fillet relaxation */
      const segLevels=clamp(Math.round(Math.log2(Math.max(1,segments))+1),1,2);
      const sub=subdivideLoop(src,segLevels);
      const filleted=smoothGeometry(sub,{factor:clamp(bevelWidth/(minEdge+1e-6)*.85,.08,.65),iterations:Math.max(1,Math.min(4,Math.round(segments)))});
      sub.dispose();src.dispose();
      return filleted;
    }
    for(const face of polyFaces)for(let i=0;i<face.loop.length;i++){
      const id=face.loop[i],prev=face.loop[(i+face.loop.length-1)%face.loop.length],next=face.loop[(i+1)%face.loop.length],v=new THREE.Vector3(p.getX(id),p.getY(id),p.getZ(id));
      const ep=v.clone().sub(new THREE.Vector3(p.getX(prev),p.getY(prev),p.getZ(prev))).normalize(),en=new THREE.Vector3(p.getX(next),p.getY(next),p.getZ(next)).sub(v).normalize();
      const ip=new THREE.Vector3().crossVectors(face.normal,ep).normalize(),inn=new THREE.Vector3().crossVectors(face.normal,en).normalize(),bis=ip.clone().add(inn).normalize(),den=Math.max(bis.dot(ip),.05),distance=Math.min(bevelWidth/den,bevelWidth*4);
      face.inset.set(id,v.addScaledVector(bis,distance));
    }
    const positions=[],outNormals=[],uvs=[],uvAttr=src.attributes.uv;
    const uvAt=(id)=>uvAttr?new THREE.Vector2(uvAttr.getX(id),uvAttr.getY(id)):new THREE.Vector2(p.getX(id),p.getZ(id));
    const pushTri=(a,b,c,na,nb,nc,ua,ub,uc,want)=>{
      let cross=new THREE.Vector3().crossVectors(b.clone().sub(a),c.clone().sub(a));if(cross.lengthSq()<1e-18)return;
      if(want&&cross.dot(want)<0){[b,c]=[c,b];[nb,nc]=[nc,nb];[ub,uc]=[uc,ub]}
      for(const q of [a,b,c])positions.push(q.x,q.y,q.z);
      for(const q of [na,nb,nc]){const n=q.clone().normalize();outNormals.push(n.x,n.y,n.z)}
      for(const q of [ua,ub,uc])uvs.push(q.x,q.y);
    };
    for(const face of polyFaces){const ids=face.loop,points=ids.map(id=>face.inset.get(id)),uv=ids.map(uvAt);for(let i=1;i<points.length-1;i++)pushTri(points[0],points[i],points[i+1],face.normal,face.normal,face.normal,uv[0],uv[i],uv[i+1],face.normal)}
    const cornerPoints=new Map(),cornerNormals=new Map(),cornerAdd=(id,q,n)=>{let a=cornerPoints.get(id);if(!a)cornerPoints.set(id,a=[]);a.push(q.clone());let sum=cornerNormals.get(id);if(!sum)cornerNormals.set(id,sum=new THREE.Vector3());sum.add(n)};
    const seg=clamp(Math.round(segments),1,12);
    for(const e of edgeMap.values()){
      const f0=faceGroup[e.faces[0]],f1=faceGroup[e.faces[1]];if(f0===f1)continue;
      const a=e.a,b=e.b,A=polyFaces[f0],B=polyFaces[f1],a0=A.inset.get(a),a1=B.inset.get(a),b0=A.inset.get(b),b1=B.inset.get(b);
      const bis=A.normal.clone().add(B.normal).normalize(),angle=Math.acos(clamp(A.normal.dot(B.normal),-1,1)),bulge=bevelWidth*(1-Math.cos(angle*.5));
      const profile=(x,y,t)=>x.clone().lerp(y,t).addScaledVector(bis,bulge*Math.sin(Math.PI*t)),edgeA=[],edgeB=[],uvA=uvAt(a),uvB=uvAt(b),uvMix=(t)=>uvA.clone().lerp(uvB,t);
      for(let k=0;k<=seg;k++){const t=k/seg;edgeA.push(profile(a0,a1,t));edgeB.push(profile(b0,b1,t));cornerAdd(a,edgeA[k],A.normal.clone().lerp(B.normal,t).normalize());cornerAdd(b,edgeB[k],A.normal.clone().lerp(B.normal,t).normalize())}
      for(let k=0;k<seg;k++){const t0=k/seg,t1=(k+1)/seg,n0=A.normal.clone().lerp(B.normal,t0).normalize(),n1=A.normal.clone().lerp(B.normal,t1).normalize(),um0=uvMix(t0),um1=uvMix(t1),u0=uvAt(a),u1=uvAt(b);pushTri(edgeA[k],edgeB[k],edgeB[k+1],n0,n0,n1,um0,u0,um1,n0.clone().lerp(n1,.5));pushTri(edgeA[k],edgeB[k+1],edgeA[k+1],n0,n1,n1,um0,um1,um0,n0.clone().lerp(n1,.5))}
    }
    for(const [id,raw]of cornerPoints){const unique=new Map();for(const q of raw)unique.set(vertexKey(q.x,q.y,q.z,1e-6),q);const ring=[...unique.values()];if(ring.length<3)continue;const center=ring.reduce((sum,q)=>sum.add(q),new THREE.Vector3()).multiplyScalar(1/ring.length),normal=cornerNormals.get(id).normalize(),basis=new THREE.Vector3(Math.abs(normal.y)<.9?0:1,Math.abs(normal.y)<.9?1:0,0).cross(normal).normalize(),other=new THREE.Vector3().crossVectors(normal,basis);ring.sort((a,b)=>Math.atan2(a.clone().sub(center).dot(other),a.clone().sub(center).dot(basis))-Math.atan2(b.clone().sub(center).dot(other),b.clone().sub(center).dot(basis)));const uvCenter=new THREE.Vector2(center.x,center.z);for(let i=0;i<ring.length;i++)pushTri(center,ring[i],ring[(i+1)%ring.length],normal,normal,normal,uvCenter,new THREE.Vector2(ring[i].x,ring[i].z),new THREE.Vector2(ring[(i+1)%ring.length].x,ring[(i+1)%ring.length].z),normal)}
    if(positions.length<9)throw new Error('Bevel produced no usable faces');
    const out=new THREE.BufferGeometry();out.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));out.setAttribute('normal',new THREE.Float32BufferAttribute(outNormals,3));out.setAttribute('uv',new THREE.Float32BufferAttribute(uvs,2));updateBounds(out);src.dispose();return out;
  }catch(error){src.dispose();throw error}
}

function hash3(x,y,z){const q=Math.sin(x*127.1+y*311.7+z*74.7)*43758.5453123;return q-Math.floor(q)}
function valueNoise3(x,y,z){const ix=Math.floor(x),iy=Math.floor(y),iz=Math.floor(z),fx=x-ix,fy=y-iy,fz=z-iz,s=t=>t*t*(3-2*t);let v=0;for(let dz=0;dz<=1;dz++)for(let dy=0;dy<=1;dy++)for(let dx=0;dx<=1;dx++){const w=(dx? s(fx):1-s(fx))*(dy?s(fy):1-s(fy))*(dz?s(fz):1-s(fz));v+=hash3(ix+dx,iy+dy,iz+dz)*w}return v}
export function displaceGeometry(geometry,{strength=.35,midlevel=.5,frequency=1,direction='Normal',octaves=1,seed=0,vertexWeights=null,invertVertexGroup=false}={}){
  const dirIndex = { Normal: 0, X: 1, Y: 2, Z: 3 }[direction] ?? 0;
  const viaCpp = runCppKernel(geometry, null,
    exp => exp.fe_mod_displace(Number(strength)||0, Number(midlevel)||0, Number(frequency)||1, Number(seed)||0, Number(octaves)||1, dirIndex, invertVertexGroup ? 1 : 0),
    undefined, vertexWeights);
  if (viaCpp) return viaCpp;
  const g=geometry.clone();if(!g.attributes.normal)g.computeVertexNormals();const p=g.attributes.position,n=g.attributes.normal;
  const fixed = dirIndex === 1 ? new THREE.Vector3(1,0,0) : dirIndex === 2 ? new THREE.Vector3(0,1,0) : dirIndex === 3 ? new THREE.Vector3(0,0,1) : null;
  for(let i=0;i<p.count;i++){const x=p.getX(i),y=p.getY(i),z=p.getZ(i);
    let noise=0, amp=.5, norm=0, fx=x*frequency+11, fy=y*frequency+17, fz=z*frequency+23;
    for(let o=0;o<Math.max(1,Math.min(6,Math.round(octaves)));o++){noise+=valueNoise3(fx,fy,fz)*amp;norm+=amp;fx*=2.03;fy*=2.01;fz*=1.99;amp*=.5}
    noise=norm?noise/norm:0;
    const d=(noise-clamp(midlevel,0,1))*strength;
    const dx=fixed?fixed.x:n.getX(i), dy=fixed?fixed.y:n.getY(i), dz=fixed?fixed.z:n.getZ(i);
    p.setXYZ(i,x+dx*d,y+dy*d,z+dz*d)}
  p.needsUpdate=true;g.computeVertexNormals();return updateBounds(g)}
/* Wave, from MOD_wave.cc's waveModifier_do: a travelling gaussian.
 *
 *   amplit = distance from the start point (per plane) - elapsed * speed
 *   amplit = 1 / exp((amplit * narrowness)^2) - minfac   inside |amplit| < width
 *   vertex += height * amplit * weight * falloff, along Z or along the normal
 *
 * `plane` is Blender's flag: X (0), Y (1) or X|Y (2, the circles), NOT the axis
 * the vertex moves on - upstream always moves it along local Z unless Use
 * Normal is on. `time` is the clock the modifier used to read from the frame;
 * `phase` is this app's addition for callers that have no clock.
 */
export function waveGeometry(geometry,{speed=1.5,height=.6,width=1,time=0,axis='X',phase=0,
  narrowness=1,timeOffset=0,lifetime=0,damping=0,startX=0,startY=0,falloff=0,cyclic=false,
  useNormal=false,vertexWeights=null,invertVertexGroup=false}={}){
  const plane = { X: 0, Y: 1, Radial: 2, XY: 2, Z: 2 }[axis] ?? 0;
  const w = Math.max(Number(width) || 0, 1e-6);
  const narrow = Number(narrowness) || 0;
  const args = [Number(height)||0, w, Number(speed)||0, Number(time)||0, plane, Number(phase)||0,
    invertVertexGroup ? 1 : 0, narrow, Number(timeOffset)||0, Number(lifetime)||0, Number(damping)||0,
    Number(startX)||0, Number(startY)||0, Math.max(0, Number(falloff)||0), cyclic ? 1 : 0, useNormal ? 1 : 0];
  const viaCpp = runCppKernel(geometry, null, exp => exp.fe_mod_wave(...args), undefined, vertexWeights);
  if (viaCpp) return viaCpp;

  /* JS fallback: the same arithmetic. */
  const g=geometry.clone();
  const p=g.attributes.position; if(!p) throw new Error('Wave needs vertex positions');
  if(!g.attributes.normal) g.computeVertexNormals();
  const nrm=g.attributes.normal;
  const minfac = 1 / Math.exp(w * narrow * w * narrow);
  const ctime = (Number(time)||0) + (Number(phase)||0);
  const damp = (Number(damping)||0) === 0 ? 10 : Number(damping);
  let lifefac = Number(height)||0;
  if ((Number(lifetime)||0) !== 0 && ctime - (Number(timeOffset)||0) > (Number(lifetime)||0)) {
    const x = ctime - (Number(timeOffset)||0) - (Number(lifetime)||0);
    lifefac = x > damp ? 0 : (Number(height)||0) * (1 - Math.sqrt(x / damp));
  }
  if (lifefac !== 0) {
    const falloffAmt = Math.max(0, Number(falloff)||0);
    const falloffInv = falloffAmt ? 1 / falloffAmt : 1;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i) - (Number(startX)||0), y = p.getY(i) - (Number(startY)||0);
      let weight = 1;
      if (vertexWeights) weight = invertVertexGroup ? 1 - vertexWeights[i] : vertexWeights[i];
      if (weight === 0) continue;
      let amplit, dist;
      if (plane === 2) { amplit = Math.hypot(x, y); dist = amplit; }
      else if (plane === 1) { amplit = y; dist = Math.abs(y); }
      else { amplit = x; dist = Math.abs(x); }
      amplit -= (ctime - (Number(timeOffset)||0)) * (Number(speed)||0);
      if (cyclic) {
        /* fmodf(amplit - width, 2 * width) + width; JS % is C's fmod. */
        amplit = (amplit - w) % (2 * w) + w;
      }
      let falloffFac = 1;
      if (falloffAmt) falloffFac = Math.min(1, Math.max(0, 1 - dist * falloffInv));
      if (falloffFac !== 0 && amplit > -w && amplit < w) {
        const a = amplit * narrow;
        const move = lifefac * (1 / Math.exp(a * a) - minfac) * weight * falloffFac;
        if (useNormal) {
          p.setXYZ(i, p.getX(i) + nrm.getX(i) * move, p.getY(i) + nrm.getY(i) * move, p.getZ(i) + nrm.getZ(i) * move);
        } else {
          p.setZ(i, p.getZ(i) + move);
        }
      }
    }
  }
  p.needsUpdate=true;g.computeVertexNormals();return updateBounds(g)}

/* Build, ported from MOD_build.cc. Upstream derives a fraction from the frame
   and keeps that many faces, in order or from a seeded shuffle; this stack is
   evaluated on demand, so progress is the fraction itself. */
export function buildGeometry(geometry, { progress = 0.5, reverse = false, randomize = true, seed = 0 } = {}) {
  const src = geometry;
  const tris = Math.floor(sourceIndices(src).length / 3);
  const frac = Math.max(1 / Math.max(1, tris), Math.min(1, Number(progress)));
  const viaCpp = runCppKernel(src, (v, t) => [v, t],
    exp => exp.fe_mod_build(frac, reverse ? 1 : 0, randomize ? 1 : 0, Math.round(Number(seed) || 0)));
  if (viaCpp) return viaCpp;

  /* JS fallback: the same selection and compaction. */
  const p = assertPositions(src), idx = sourceIndices(src);
  const keep = Math.max(1, Math.floor(tris * (reverse ? 1 - frac : frac)));
  const order = Array.from({ length: tris }, (_, i) => i);
  if (randomize) {
    let state = (0x9e3779b9 ^ Math.round(Number(seed) || 0)) >>> 0;
    const next = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let z = state;
      z = Math.imul(z ^ (z >>> 15), z | 1) >>> 0;
      z ^= (z + Math.imul(z ^ (z >>> 7), z | 61)) >>> 0;
      return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = tris - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  }
  const remap = new Map(), outPos = [], outUv = [], outIdx = [];
  const uv = src.attributes.uv;
  for (let i = 0; i < keep && i < tris; i++) {
    for (let k = 0; k < 3; k++) {
      const src_i = idx[order[i] * 3 + k];
      if (!remap.has(src_i)) {
        remap.set(src_i, outPos.length / 3);
        outPos.push(p.getX(src_i), p.getY(src_i), p.getZ(src_i));
        outUv.push(uv ? uv.getX(src_i) : 0, uv ? uv.getY(src_i) : 0);
      }
      outIdx.push(remap.get(src_i));
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
  g.setIndex(outIdx);
  g.computeVertexNormals();
  return updateBounds(g);
}

/* Screw, ported from MOD_screw.cc. The mesh's edges are the profile: each step
   adds a rotated copy of it, and consecutive copies are joined by quads. A full
   turn with no screw offset closes the loop instead of duplicating a ring. */
export function screwGeometry(geometry, { angle = 360, screwOffset = 0, iterations = 1, steps = 16,
                                           axis = 1, useMerge = false, mergeDistance = 1e-4,
                                           normalFlip = false, smoothShade = false } = {}) {
  const iter = Math.max(1, Math.min(100, Math.round(Number(iterations) || 1)));
  const stepIn = Math.max(1, Math.min(512, Math.round(Number(steps) || 1)));
  const ax = Math.max(0, Math.min(2, Math.round(Number(axis) || 0)));
  const totalSteps = Math.max(2, ((stepIn + 1) * iter) - (iter - 1));
  const viaCpp = runCppKernel(geometry,
    (v, t) => [Math.min(131072, v * totalSteps), Math.min(262144, t * 3 * totalSteps * 2)],
    exp => exp.fe_mod_screw((Number(angle) || 0) * Math.PI / 180, Number(screwOffset) || 0, iter, stepIn,
      ax, useMerge ? 1 : 0, Number(mergeDistance) || 0, normalFlip ? 1 : 0, smoothShade ? 1 : 0));
  if (viaCpp) return viaCpp;

  /* JS fallback: the same rings and quads, built in place. */
  const src = geometry, p = assertPositions(src), idx = sourceIndices(src);
  const v = p.count;
  const edges = new Map();
  for (let f = 0; f < idx.length / 3; f++) {
    for (let k = 0; k < 3; k++) {
      const a = idx[f * 3 + k], b = idx[f * 3 + (k + 1) % 3];
      if (a === b) continue;
      const key = Math.min(a, b) + ':' + Math.max(a, b);
      if (!edges.has(key)) edges.set(key, [Math.min(a, b), Math.max(a, b)]);
    }
  }
  const edgeList = [...edges.values()];
  let total = (Number(angle) || 0) * iter;
  let ofs = (Number(screwOffset) || 0) * iter;
  let rings = totalSteps;
  let close = false;
  const eps = 1.1920929e-5;
  if (Math.abs(ofs) <= eps && Math.abs(Math.abs(total) - Math.PI * 2) <= eps && rings > 3) {
    close = true; rings--; ofs = 0;
  }
  const rot = (x, y, z, ang) => {
    const c = Math.cos(ang), sn = Math.sin(ang);
    if (ax === 0) return [x, y * c - z * sn, y * sn + z * c];
    if (ax === 1) return [x * c + z * sn, y, -x * sn + z * c];
    return [x * c - y * sn, x * sn + y * c, z];
  };
  const denom = rings - (close ? 0 : 1);
  const outPos = [], outUv = [], outIdx = [];
  const uv = src.attributes.uv;
  for (let st = 0; st < rings; st++) {
    const ang = (total / denom) * st;
    const shift = ofs ? ofs * (st / (rings - 1)) : 0;
    for (let j = 0; j < v; j++) {
      let q = st === 0 ? [p.getX(j), p.getY(j), p.getZ(j)] : rot(p.getX(j), p.getY(j), p.getZ(j), ang);
      if (shift) q = [q[0] + (ax === 0 ? shift : 0), q[1] + (ax === 1 ? shift : 0), q[2] + (ax === 2 ? shift : 0)];
      outPos.push(q[0], q[1], q[2]);
      outUv.push(st / rings, uv ? uv.getY(j) : 0);
    }
  }
  const quad = (a, b, c, d) => {
    if (!normalFlip) outIdx.push(a, b, c, a, c, d);
    else outIdx.push(a, c, b, a, d, c);
  };
  for (let st = 1; st < rings; st++) {
    const prev = (st - 1) * v, cur = st * v;
    for (const [a, b] of edgeList) quad(prev + a, prev + b, cur + b, cur + a);
  }
  if (close) {
    const last = (rings - 1) * v;
    for (const [a, b] of edgeList) quad(last + a, last + b, b, a);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
  g.setIndex(outIdx);
  g.computeVertexNormals();
  return updateBounds(g);
}

/* Laplacian Smooth, ported from MOD_laplaciansmooth.cc. repeat passes of the
   cotangent Laplacian, solved as a least-squares problem the way upstream's
   Eigen solver solves it. lambda weights interior (ring) vertices, lambdaBorder
   the ones on an open boundary; axes is [x, y, z]. */
export function laplacianSmoothGeometry(geometry, { repeat = 1, lambda = 0.3, lambdaBorder = 0.3,
                                                    axes = [true, true, true], preserveVolume = false,
                                                    normalized = false, vertexWeights = null,
                                                    invertVertexGroup = false } = {}) {
  const mask = (axes[0] ? 1 : 0) | (axes[1] ? 2 : 0) | (axes[2] ? 4 : 0);
  const passes = Math.max(0, Math.min(64, Math.round(Number(repeat) || 0)));
  const viaCpp = runCppKernel(geometry, (v, t) => [v, t],
    exp => exp.fe_mod_laplacian_smooth(passes, Number(lambda), Number(lambdaBorder), mask,
      preserveVolume ? 1 : 0, normalized ? 1 : 0, invertVertexGroup ? 1 : 0), undefined, vertexWeights);
  if (viaCpp) return viaCpp;
  if (!mask || !passes) return updateBounds(geometry.clone());

  /* JS fallback: the same weights, relaxed with Jacobi sweeps instead of a
     conjugate-gradient solve. It is the reference, not the fast path. */
  const src = geometry, p = assertPositions(src), idx = sourceIndices(src);
  const v = p.count, t = idx.length / 3;
  const cotOf = (a, b, c) => {
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const cr = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
    const l = Math.hypot(cr[0], cr[1], cr[2]);
    return l > 1e-20 ? (ab[0] * ac[0] + ab[1] * ac[1] + ab[2] * ac[2]) / l : 0;
  };
  const pos = i => [p.getX(i), p.getY(i), p.getZ(i)];
  const edges = new Map();
  for (let f = 0; f < t; f++) {
    for (let k = 0; k < 3; k++) {
      const a = idx[f * 3 + k], b = idx[f * 3 + (k + 1) % 3];
      const key = Math.min(a, b) + ':' + Math.max(a, b);
      if (!edges.has(key)) edges.set(key, { u: Math.min(a, b), w: Math.max(a, b), n: 0 });
      edges.get(key).n++;
    }
  }
  const edgeList = [...edges.values()];
  const neEd = new Float64Array(v), neFa = new Float64Array(v);
  for (const e of edgeList) { neEd[e.u]++; neEd[e.w]++; }
  for (let j = 0; j < idx.length; j++) neFa[idx[j]]++;
  const vwt = new Float64Array(v), vlen = new Float64Array(v);
  const eweight = edgeList.map(e => {
    const a = pos(e.u), b = pos(e.w);
    return 1 / Math.max(1e-6, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
  });
  for (let f = 0; f < t; f++) {
    const [a, b, c] = [idx[f * 3], idx[f * 3 + 1], idx[f * 3 + 2]];
    const [pa, pb, pc] = [pos(a), pos(b), pos(c)];
    const total = cotOf(pa, pb, pc) + cotOf(pb, pc, pa) + cotOf(pc, pa, pb);
    vwt[a] += total; vwt[b] += total; vwt[c] += total;
  }
  const isRing = i => neEd[i] === neFa[i];
  edgeList.forEach((e, i) => {
    if (!isRing(e.u) && !isRing(e.w)) { vlen[e.u] += eweight[i]; vlen[e.w] += eweight[i]; }
  });
  /* The same wpaint the kernel builds its rows with. */
  const wpaint = new Float64Array(v);
  for (let i = 0; i < v; i++) {
    wpaint[i] = vertexWeights && vertexWeights.length === v
      ? (invertVertexGroup ? 1 - vertexWeights[i] : vertexWeights[i]) : 1;
  }
  for (let i = 0; i < v; i++) {
    if (isRing(i)) vwt[i] = vwt[i] === 0 ? 0 : -Math.abs(lambda) * wpaint[i] / vwt[i];
    else vlen[i] = vlen[i] === 0 ? 0 : -Math.abs(lambdaBorder) * 2 * wpaint[i] / vlen[i];
  }
  /* Diagonal and the neighbour terms, as one relaxation pass. */
  const work = new Float64Array(v * 3);
  for (let i = 0; i < v * 3; i++) work[i] = p.array[i];
  const next = new Float64Array(v * 3);
  for (let pass = 0; pass < passes; pass++) {
    next.set(work);
    for (let f = 0; f < t; f++) {
      const corners = [idx[f * 3], idx[f * 3 + 1], idx[f * 3 + 2]];
      for (let k = 0; k < 3; k++) {
        const curr = corners[k], nxt = corners[(k + 1) % 3], prv = corners[(k + 2) % 3];
        if (!isRing(curr)) continue;
        for (const other of [nxt, prv]) for (let ax = 0; ax < 3; ax++) {
          if (!(mask & (1 << ax))) continue;
          next[curr * 3 + ax] -= vwt[curr] * 0.5 * work[other * 3 + ax] / 3;
        }
      }
    }
    for (let i = 0; i < v; i++) {
      const diag = 1 + (isRing(i) ? Math.abs(lambda) : Math.abs(lambdaBorder) * 2) * wpaint[i];
      for (let ax = 0; ax < 3; ax++) {
        if (!(mask & (1 << ax))) continue;
        const target = (next[i * 3 + ax] + (diag - 1) * work[i * 3 + ax]) / diag;
        next[i * 3 + ax] = work[i * 3 + ax] + (target - work[i * 3 + ax]) * 0.5;
      }
    }
    work.set(next);
  }
  const out = src.clone();
  out.attributes.position.array.set(work);
  updateBounds(out);
  out.computeVertexNormals();
  return out;
}

/* Edge Split, ported from MOD_edgesplit.cc + bmesh_edgesplit.cc. Blender's
   auto-smooth: no vertex moves, the corners are cut apart along the seams so
   the faces stop sharing normals. splitAngle is in degrees, 0 splits every
   edge (a fully faceted mesh), 180 splits nothing. */
export function edgeSplitGeometry(geometry, { splitAngle = 30, useAngle = true, useSharp = false } = {}) {
  const angle = Math.max(0, Math.min(180, Number(splitAngle) || 0));
  const viaCpp = runCppKernel(geometry, (v,t)=>[t*3+16, t],
    exp => exp.fe_mod_edge_split(angle * Math.PI / 180, useAngle ? 1 : 0, useSharp ? 1 : 0));
  if (viaCpp) return viaCpp;
  /* JS fallback: the same union-find over the faces around every vertex. */
  const src = geometry, p = assertPositions(src), idx = sourceIndices(src);
  /* Sharpness is a per-edge tag, as the kernel reads it. The fallback used to
     infer it from two neighbouring faces disagreeing about smooth/flat shading,
     which is not Blender's rule - it asks `!BM_elem_flag_test(e,
     BM_ELEM_SMOOTH)`, on the edge. */
  const sharpPairs = src?.userData?.feSharpEdges;
  const sharpSet = new Set();
  if (useSharp && sharpPairs && typeof sharpPairs.length === 'number') {
    for (let i = 0; i + 1 < sharpPairs.length; i += 2) {
      const a = sharpPairs[i], b = sharpPairs[i + 1];
      sharpSet.add(a < b ? `${a}:${b}` : `${b}:${a}`);
    }
  }
  const useSharpReal = useSharp && sharpSet.size > 0;
  if (!useAngle && !useSharpReal) return updateBounds(src.clone());
  const faces = idx.length / 3;
  const fn = new Float32Array(faces * 3);
  for (let f = 0; f < faces; f++) {
    const a = new THREE.Vector3().fromBufferAttribute(p, idx[f*3]);
    const b = new THREE.Vector3().fromBufferAttribute(p, idx[f*3+1]);
    const c = new THREE.Vector3().fromBufferAttribute(p, idx[f*3+2]);
    const n = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
    fn[f*3]=n.x; fn[f*3+1]=n.y; fn[f*3+2]=n.z;
  }
  const threshold = Math.cos(angle * Math.PI / 180 + 0.000000175);
  const splitAll = useAngle && angle < 1e-6;
  const edges = new Map();
  for (let f = 0; f < faces; f++) {
    for (let k = 0; k < 3; k++) {
      const a = idx[f*3+k], b = idx[f*3+(k+1)%3];
      const key = a < b ? a+':'+b : b+':'+a;
      if (!edges.has(key)) edges.set(key, { key, count: 0, faces: [] });
      const e = edges.get(key);
      e.count++;
      if (e.faces.length < 2) e.faces.push(f);
    }
  }
  for (const e of edges.values()) {
    let split = false;
    const pair = e.count === 2 && e.faces[0] !== e.faces[1];
    if (useAngle) {
      split = splitAll || e.count >= 3;
      if (!split && pair) {
        const [fa, fb] = e.faces;
        if (fn[fa*3]*fn[fb*3] + fn[fa*3+1]*fn[fb*3+1] + fn[fa*3+2]*fn[fb*3+2] < threshold) split = true;
      }
    }
    /* Upstream splits a tagged edge wherever two or more faces meet there, not
       only on a clean two-face edge. */
    if (!split && useSharpReal && e.count >= 2 && sharpSet.has(e.key)) split = true;
    e.split = split;
  }
  const byVert = Array.from({ length: p.count }, () => []);
  for (let j = 0; j < idx.length; j++) byVert[idx[j]].push(j);
  const cornerOut = new Int32Array(idx.length).fill(-1);
  const outPos = [], outUv = [];
  const uv = src.attributes.uv;
  /* Vertices in ascending order, so an unsplit vertex keeps its own index. */
  for (let vi = 0; vi < byVert.length; vi++) {
    const corners = byVert[vi];
    if (!corners.length) continue;
    const parent = new Map();
    const find = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
    for (const c of corners) parent.set(Math.floor(c/3), Math.floor(c/3));
    for (const c of corners) {
      const f = Math.floor(c/3), k = c % 3;
      for (const side of [0, 1]) {
        const other = idx[f*3 + (side === 0 ? (k+1)%3 : (k+2)%3)];
        if (other === vi) continue;
        const key = vi < other ? vi+':'+other : other+':'+vi;
        const e = edges.get(key);
        if (!e || e.split || e.count !== 2) continue;
        const [fa, fb] = e.faces;
        if (!parent.has(fa) || !parent.has(fb)) continue;
        const ra = find(fa), rb = find(fb);
        if (ra !== rb) parent.set(ra, rb);
      }
    }
    const idFor = new Map();
    for (const c of corners) {
      const root = find(Math.floor(c/3));
      if (!idFor.has(root)) {
        idFor.set(root, outPos.length / 3);
        outPos.push(p.getX(vi), p.getY(vi), p.getZ(vi));
        outUv.push(uv ? uv.getX(vi) : 0, uv ? uv.getY(vi) : 0);
      }
      cornerOut[c] = idFor.get(root);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
  g.setIndex(Array.from(cornerOut));
  g.computeVertexNormals();
  const faceFlags = storedFaceShading(src, faces);
  if (faceFlags) g.userData.feFaceShading = Array.from(faceFlags);
  /* A split edge loses its tag on both halves - each is now a boundary edge
     with one face - so only the ones still unsplit are worth carrying. */
  if (useSharpReal) {
    const kept = [];
    for (const e of edges.values()) if (!e.split && sharpSet.has(e.key)) kept.push(...e.key.split(':').map(Number));
    if (kept.length) g.userData.feSharpEdges = new Uint32Array(kept);
  }
  return updateBounds(g);
}

/* Simple Deform, ported from MOD_simpledeform.cc (cpp/src/fe_modifiers.cpp).
   Blender's panel shows angles for Twist and Bend, so degrees come in here and
   are converted to the radians the modifier actually stores. */
export function simpleDeformGeometry(geometry, {
  mode = 'Twist', axis = 'Z', angle = 45, factor = 0.5,
  limitLower = 0, limitUpper = 1, lockX = false, lockY = false, lockZ = false,
  vertexWeights = null, invertVertexGroup = false
} = {}) {
  const modeIndex = { Twist: 0, Bend: 1, Taper: 2, Stretch: 3 }[mode] ?? 0;
  const axisIndex = { X: 0, Y: 1, Z: 2 }[axis] ?? 2;
  /* Twist and Bend take an angle (Blender stores it in radians); Taper and
     Stretch take a plain factor. */
  const value = (modeIndex === 0 || modeIndex === 1) ? (Number(angle) || 0) * Math.PI / 180 : (Number(factor) || 0);
  const lock = (lockX ? 1 : 0) | (lockY ? 2 : 0) | (lockZ ? 4 : 0);
  const viaCpp = runCppKernel(geometry, null,
    exp => exp.fe_mod_simple_deform(modeIndex, axisIndex, value,
      Math.min(Number(limitLower) || 0, 1), Math.max(Math.min(Number(limitUpper) ?? 1, 1), 0), lock,
      invertVertexGroup ? 1 : 0), undefined, vertexWeights);
  if (viaCpp) return viaCpp;
  /* JS fallback: the same four formulas. */
  const g = geometry.clone(), p = assertPositions(g);
  g.computeBoundingBox();
  const box = g.boundingBox;
  const lo = [box.min.x, box.min.y, box.min.z], hi = [box.max.x, box.max.y, box.max.z];
  const limitAxis = modeIndex === 1 ? ((axisIndex === 0 || axisIndex === 1) ? 2 : 0) : axisIndex;
  const span = hi[limitAxis] - lo[limitAxis];
  const lower = Math.min(Number(limitLower) || 0, 1), upper = Math.max(Math.min(Number(limitUpper) ?? 1, 1), 0);
  const f = value / Math.max(1.1920929e-7, (lo[limitAxis] + span * upper) - (lo[limitAxis] + span * lower));
  const map = modeIndex === 1 ? [0, 1, 2] : [[1, 2, 0], [2, 0, 1], [0, 1, 2]][axisIndex];
  for (let i = 0; i < p.count; i++) {
    const co = [p.getX(i), p.getY(i), p.getZ(i)];
    const cut = [0, 0, 0];
    const limit = (a, l0, l1) => { const v = Math.min(Math.max(co[a], l0), l1); cut[a] = co[a] - v; co[a] = v; };
    if (modeIndex !== 1) {
      if ((lock & 1) && axisIndex !== 0) limit(0, 0, 0);
      if ((lock & 2) && axisIndex !== 1) limit(1, 0, 0);
      if ((lock & 4) && axisIndex !== 2) limit(2, 0, 0);
    }
    limit(limitAxis, lo[limitAxis] + span * Math.min(lower, upper), lo[limitAxis] + span * upper);
    const c = [co[map[0]], co[map[1]], co[map[2]]];
    const d = [cut[map[0]], cut[map[1]], cut[map[2]]];
    const x = c[0], y = c[1], z = c[2];
    if (modeIndex === 0) { const t = z * f, st = Math.sin(t), ct = Math.cos(t); c[0] = x * ct - y * st; c[1] = x * st + y * ct; c[2] = z; }
    else if (modeIndex === 1) { const t = (axisIndex === 2 ? x : z) * f, st = Math.sin(t), ct = Math.cos(t), inv = 1 / f;
      if (axisIndex === 0) { c[0] = x + d[0]; c[1] = y * ct + (1 - ct) * inv + st * d[2]; c[2] = -(y - inv) * st + ct * d[2]; }
      else if (axisIndex === 1) { c[0] = x * ct + (1 - ct) * inv + st * d[2]; c[1] = y + d[1]; c[2] = -(x - inv) * st + ct * d[2]; }
      else { c[0] = -(y - inv) * st + ct * d[0]; c[1] = y * ct + (1 - ct) * inv + st * d[0]; c[2] = z + d[2]; } }
    else if (modeIndex === 2) { const s = z * f; c[0] = x + x * s; c[1] = y + y * s; c[2] = z; }
    else { const s = z * z * f - f + 1; c[0] = x * s; c[1] = y * s; c[2] = z * (1 + f); }
    c[0] += d[0]; c[1] += d[1]; c[2] += d[2];
    const out = [0, 0, 0];
    out[map[0]] = c[0]; out[map[1]] = c[1]; out[map[2]] = c[2];
    p.setXYZ(i, out[0], out[1], out[2]);
  }
  p.needsUpdate = true; g.computeVertexNormals(); return updateBounds(g);
}
/* Cast, ported from MOD_cast.cc (sphere_do / cuboid_do) in
   cpp/src/fe_modifiers.cpp. The centre is the object origin, `radius` limits
   which vertices move (it is not a scale), `size` is the distance the cast
   pulls to, and `useX/useY/useZ` choose the components. Cylinder clears Z. */
export function castGeometry(geometry, {
  shape = 'Sphere', factor = 1, radius = 1, size = 1, vertexWeights = null,
  invertVertexGroup = false, useX = true, useY = true, useZ = true,
  useRadiusAsSize = false, objectCenter = null, useTransform = false, objectMatrix = null
} = {}) {
  const shapeIndex = { Sphere: 0, Cylinder: 1, Cuboid: 2 }[shape] ?? 0;
  const flags = (useX ? 1 : 0) | (useY ? 2 : 0) | (useZ ? 4 : 0);
  const center = objectCenter && objectCenter.length >= 3 ? objectCenter : null;
  /* use_transform casts in the control object's frame: the kernel is handed the
     object-to-control matrix (modifierRelativeMatrix) and uses it both ways,
     which is invert_m4_m4 + mul_m4_m4m4 twice in MOD_cast.cc. */
  const useTf = !!(useTransform && objectMatrix && objectMatrix.length >= 16);
  const rel = useTf ? new THREE.Matrix4().fromArray(Array.from(objectMatrix)) : null;
  const sessionMatrixElements = useTf
    ? Array.from(objectMatrix)
    : [1,0,0,0, 0,1,0,0, 0,0,1,0, center ? center[0] : 0, center ? center[1] : 0, center ? center[2] : 0, 1];
  const viaCpp = runCppKernel(geometry, null,
    exp => exp.fe_mod_cast(shapeIndex, Number(factor) || 0, Number(radius) || 0, Number(size) || 0,
      invertVertexGroup ? 1 : 0, flags, useRadiusAsSize ? 1 : 0,
      useTf ? 1 : 0, (useTf || center) ? 1 : 0),
    (useTf || center) ? (exp) => writeSessionMatrix(exp, sessionMatrixElements) : undefined,
    vertexWeights);
  if (viaCpp) return viaCpp;

  /* JS fallback: the same two functions. */
  const g = geometry.clone(), p = assertPositions(g);
  /* The same two frames in the fallback: with use_transform the whole cast
     happens in the control object's space, so the copy is moved there, cast,
     and moved back. Without it, the control object only supplies a centre. */
  const useTfFallback = !!(useTransform && rel);
  const toCtrl = useTfFallback ? rel.clone().invert() : null;
  if (useTfFallback) g.applyMatrix4(toCtrl);
  const c = useTfFallback ? new THREE.Vector3() : (center ? new THREE.Vector3(center[0], center[1], center[2]) : new THREE.Vector3());
  const cylinder = shape === 'Cylinder';
  let mask = flags;
  if (cylinder) mask &= ~4;
  const hasRadius = radius > 1e-7;
  const facOrig = clamp(factor, 0, 1);
  const weightAt = (i) => {
    if (!vertexWeights || vertexWeights.length !== p.count) return 1;
    return invertVertexGroup ? 1 - vertexWeights[i] : vertexWeights[i];
  };
  const half = (i) => [p.getX(i) - c.x, p.getY(i) - c.y, p.getZ(i) - c.z];

  if (shape !== 'Cuboid') {
    let len = useRadiusAsSize ? radius : size;
    if (!(len > 0)) {
      len = 0;
      for (let i = 0; i < p.count; i++) { const h = half(i); len += Math.hypot(h[0], h[1], h[2]); }
      len /= p.count;
      if (len === 0) len = 10;
    }
    for (let i = 0; i < p.count; i++) {
      const t = half(i);
      let vec = [t[0], t[1], cylinder ? 0 : t[2]];
      if (hasRadius && Math.hypot(vec[0], vec[1], vec[2]) > radius) continue;
      const w = weightAt(i);
      if (w === 0) continue;
      const fac = facOrig * w, facm = 1 - fac;
      const l = Math.max(1e-20, Math.hypot(vec[0], vec[1], vec[2]));
      vec = vec.map(v => v / l);
      if (mask & 1) t[0] = fac * vec[0] * len + facm * t[0];
      if (mask & 2) t[1] = fac * vec[1] * len + facm * t[1];
      if (mask & 4) t[2] = fac * vec[2] * len + facm * t[2];
      p.setXYZ(i, t[0] + c.x, t[1] + c.y, t[2] + c.z);
    }
  } else {
    let mn, mx;
    if (useRadiusAsSize && hasRadius) { mn = [-radius, -radius, -radius]; mx = [radius, radius, radius]; }
    else if (!useRadiusAsSize && size > 0) { mn = [-size, -size, -size]; mx = [size, size, size]; }
    else {
      mn = [Infinity, Infinity, Infinity]; mx = [-Infinity, -Infinity, -Infinity];
      const expand = (q) => {
        for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], q[a]); mx[a] = Math.max(mx[a], q[a]); }
      };
      if (center) expand([c.x, c.y, c.z]);
      for (let i = 0; i < p.count; i++) expand(center ? half(i) : [p.getX(i), p.getY(i), p.getZ(i)]);
      for (let a = 0; a < 3; a++) { mx[a] = Math.max(Math.abs(mn[a]), Math.abs(mx[a])); mn[a] = -mx[a]; }
    }
    for (let i = 0; i < p.count; i++) {
      const t = center ? half(i) : [p.getX(i), p.getY(i), p.getZ(i)];
      if (hasRadius && (Math.abs(t[0]) > radius || Math.abs(t[1]) > radius || Math.abs(t[2]) > radius)) continue;
      const w = weightAt(i);
      if (w === 0) continue;
      const fac = facOrig * w, facm = 1 - fac;
      const octant = (t[0] > 0 ? 1 : 0) | (t[1] > 0 ? 2 : 0) | (t[2] > 0 ? 4 : 0);
      const apex = [(octant & 1) ? mx[0] : mn[0], (octant & 2) ? mx[1] : mn[1], (octant & 4) ? mx[2] : mn[2]];
      let dmax = t[0] / apex[0], coord = 0;
      if (t[1] / apex[1] > dmax) { dmax = t[1] / apex[1]; coord = 1; }
      if (t[2] / apex[2] > dmax) { coord = 2; }
      if (Math.abs(t[coord]) < 1e-7) continue;
      const fbb = apex[coord] / t[coord];
      if (mask & 1) t[0] = facm * t[0] + fac * t[0] * fbb;
      if (mask & 2) t[1] = facm * t[1] + fac * t[1] * fbb;
      if (mask & 4) t[2] = facm * t[2] + fac * t[2] * fbb;
      p.setXYZ(i, t[0] + c.x, t[1] + c.y, t[2] + c.z);
    }
  }
  p.needsUpdate = true;
  if (useTfFallback) g.applyMatrix4(rel);
  g.computeVertexNormals();
  return updateBounds(g);
}

export function smoothGeometry(geometry,{factor=.6,iterations=3,preserveVolume=false,boundary='Smooth',vertexWeights=null,invertVertexGroup=false}={}){
  const viaCpp = runCppKernel(geometry, null,
    exp => exp.fe_mod_smooth(Math.round(iterations), Number(factor)||0, preserveVolume ? 1 : 0,
      boundary === 'Fixed' ? 0 : 1, invertVertexGroup ? 1 : 0), undefined, vertexWeights);
  if (viaCpp) return viaCpp;
  let g=weldGeometry(geometry,1e-7);const f=clamp(factor,0,1);
  /* The weld above renumbers the vertices, so the weights follow them. */
  const weights=carryVertexWeights(vertexWeights,geometry,g);
  const wAt=i=>weights?(invertVertexGroup?1-weights[i]:weights[i]):1;
  for(let iter=0;iter<clamp(Math.round(iterations),1,20);iter++){const p=g.attributes.position,idx=g.index.array,neighbors=Array.from({length:p.count},()=>new Set());
    for(let i=0;i<idx.length;i+=3){const a=idx[i],b=idx[i+1],c=idx[i+2];neighbors[a].add(b);neighbors[a].add(c);neighbors[b].add(a);neighbors[b].add(c);neighbors[c].add(a);neighbors[c].add(b)}
    const next=new Float32Array(p.array);for(let i=0;i<p.count;i++){const w=wAt(i);if(w<=0)continue;const ns=[...neighbors[i]];if(!ns.length)continue;const avg=new THREE.Vector3();
      for(const j of ns)avg.add(new THREE.Vector3(p.getX(j),p.getY(j),p.getZ(j)));avg.multiplyScalar(1/ns.length);const fi=f*w;
      next[i*3]=THREE.MathUtils.lerp(p.getX(i),avg.x,fi);next[i*3+1]=THREE.MathUtils.lerp(p.getY(i),avg.y,fi);next[i*3+2]=THREE.MathUtils.lerp(p.getZ(i),avg.z,fi)}
    p.array.set(next);p.needsUpdate=true}
  g.computeVertexNormals();return updateBounds(g)}
/* Weighted Normal, ported from MOD_weighted_normal.cc (cpp/src/fe_modifiers.cpp,
   fe_mod_weighted_normal).  The same three passes as upstream:

     1. one value per face (FACE_AREA) or per corner (CORNER_ANGLE = pi - the
        interior angle, FACE_AREA_WITH_ANGLE = that times the face area),
        sorted DESCENDING;
     2. per item - a vertex, or one smooth fan when keepSharp - walk that list
        adding `faceNormal * value / weight^loops`, where loops counts how many
        times the value has differed from the last by more than thresh;
     3. normalize; an item shorter than 1e-6 keeps the computed normal.

   weight is Blender's 1..100 integer: /50, pinned at SHRT_MAX for 100 and
   1/SHRT_MAX for 1, then (w-1)*25 while that is above 1. A vertex group is a
   *membership* test - (in group) != invert - not a multiplier. */
export function weightedNormalGeometry(geometry,{weight=50,mode='Face Area',thresh=0.01,keepSharp=true,
                                               vertexWeights=null,invertVertexGroup=false}={}){
  assertPositions(geometry);
  const modeIndex = { 'Face Area':0, 'Corner Angle':1, 'Face Area & Angle':2 }[mode];
  if(modeIndex===undefined) throw new Error(`Weighted Normal: unknown weighting mode "${mode}"`);
  const wUi = clamp(Math.round(Number(weight)),1,100);
  const thr = Math.max(0,Number(thresh)||0);
  /* Both branches can add vertices: keepSharp gives every (vertex, smooth fan)
     pair its own, and the flat-face pass that ends the !keepSharp branch splits
     a corner off whenever a flat face meets a smooth one. Without the room the
     kernel does the safe thing and leaves the mesh unsplit - which reads as
     "Keep Sharp does nothing" and, worse, leaves a flat face's normal on a
     vertex it shares with smooth ones. `v + t * 3` is the reservation
     fe_mod_shade() already asks for (every corner of every flat face); above
     the caps runCppKernel declines and the JS fallback below runs instead. */
  const viaCpp = runCppKernel(geometry, (v,t)=>[v + t * 3, t],
    exp=>exp.fe_mod_weighted_normal(modeIndex,wUi,thr,keepSharp?1:0,invertVertexGroup?1:0),
    null,vertexWeights);
  if(viaCpp)return viaCpp;
  return weightedNormalFallback(geometry,{modeIndex,wUi,thresh:thr,keepSharp,vertexWeights,invertVertexGroup});
}

/* The JS fallback: same arithmetic, same order, same item bookkeeping as
   fe_mod_weighted_normal().  It exists for the case the wasm core cannot take
   the mesh (an attribute the session does not carry, or the arena refusing the
   size) - not as a different approximation, which is what it used to be. */
function weightedNormalFallback(geometry,{modeIndex,wUi,thresh,keepSharp,vertexWeights,invertVertexGroup}){
  const g = geometry.clone();
  const p = g.attributes.position;
  const idx = sourceIndices(g);
  const cornerCount = idx.length;
  const triCount = cornerCount / 3;
  const vCount = p.count;

  /* --- weight, modify_mesh() --- */
  let wf = wUi / 50;
  if(wUi === 100) wf = 32767;
  else if(wUi === 1) wf = 1 / 32767;
  else if((wf - 1) * 25 > 1) wf = (wf - 1) * 25;
  if(!(wf > 0)) wf = 1;

  /* --- face normals, areas, and the ModePair list --- */
  const faceN = new Float64Array(triCount * 3), faceA = new Float64Array(triCount);
  for(let f = 0; f < triCount; f++){
    const ia = idx[f * 3], ib = idx[f * 3 + 1], ic = idx[f * 3 + 2];
    const ax = p.getX(ia), ay = p.getY(ia), az = p.getZ(ia);
    const e1x = p.getX(ib) - ax, e1y = p.getY(ib) - ay, e1z = p.getZ(ib) - az;
    const e2x = p.getX(ic) - ax, e2y = p.getY(ic) - ay, e2z = p.getZ(ic) - az;
    const cx = e1y * e2z - e1z * e2y, cy = e1z * e2x - e1x * e2z, cz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(cx, cy, cz);
    faceA[f] = len * 0.5;
    if(len > 1e-20){ faceN[f * 3] = cx / len; faceN[f * 3 + 1] = cy / len; faceN[f * 3 + 2] = cz / len; }
    else { faceN[f * 3] = 0; faceN[f * 3 + 1] = 1; faceN[f * 3 + 2] = 0; }
  }
  const pairs = new Array(modeIndex === 0 ? triCount : cornerCount);
  if(modeIndex === 0){
    for(let f = 0; f < triCount; f++) pairs[f] = { val: faceA[f], index: f };
  } else {
    for(let f = 0; f < triCount; f++){
      const v = [idx[f * 3], idx[f * 3 + 1], idx[f * 3 + 2]];
      for(let k = 0; k < 3; k++){
        const o = v[k], a = v[(k + 1) % 3], b = v[(k + 2) % 3];
        const e1x = p.getX(a) - p.getX(o), e1y = p.getY(a) - p.getY(o), e1z = p.getZ(a) - p.getZ(o);
        const e2x = p.getX(b) - p.getX(o), e2y = p.getY(b) - p.getY(o), e2z = p.getZ(b) - p.getZ(o);
        const l1 = Math.hypot(e1x, e1y, e1z), l2 = Math.hypot(e2x, e2y, e2z);
        let val = 0;
        if(l1 > 0 && l2 > 0){
          const cos = clamp((e1x * e2x + e1y * e2y + e1z * e2z) / (l1 * l2), -1, 1);
          /* cornerAngle() in the kernel is atan2(sqrt(1-cosa^2), cosa); using
             the same form keeps this bit-comparable with the C++ path where
             Math.acos and the kernel's polynomial disagree in the last digit. */
          val = Math.PI - Math.atan2(Math.sqrt(Math.max(0, 1 - cos * cos)), cos);
        }
        const corner = f * 3 + k;
        pairs[corner] = { val: modeIndex === 1 ? val : val * faceA[f], index: corner };
      }
    }
  }
  pairs.sort((x, y) => y.val - x.val);

  /* --- find() over corners, and the smooth-fan numbering keepSharp needs --- */
  let parent = null, spaceOfRoot = null;
  const find = (i) => { while(parent[i] !== i){ parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  if(keepSharp){
    parent = new Int32Array(cornerCount);
    for(let c = 0; c < cornerCount; c++) parent[c] = c;
    const edges = new Map();
    for(let f = 0; f < triCount; f++){
      const tri = [idx[f * 3], idx[f * 3 + 1], idx[f * 3 + 2]];
      for(let k = 0; k < 3; k++){
        const va = tri[k], vb = tri[(k + 1) % 3];
        const key = va < vb ? `${va}:${vb}` : `${vb}:${va}`;
        const rec = edges.get(key);
        if(rec) rec.faces.push(f); else edges.set(key, { a: va, b: vb, faces: [f] });
      }
    }
    const faceFlags = g.userData?.feFaceShading;
    const isSmooth = (faceIndex) => !faceFlags || !faceFlags.length ? true : !!faceFlags[faceIndex];
    for(const e of edges.values()){
      if(e.faces.length !== 2) continue;            /* boundary or non-manifold */
      const [f0, f1] = e.faces;
      /* Only two *smooth* faces share a fan. A flat face's corner is its own
         fan, which is what keeps a flat face on its own normal - the same rule
         the kernel applies (and, with no sharp_edge attribute in the session,
         the only boundary there is). */
      if(!isSmooth(f0) || !isSmooth(f1)) continue;
      for(const end of [e.a, e.b]){
        let c0 = -1, c1 = -1;
        for(let k = 0; k < 3; k++){
          if(idx[f0 * 3 + k] === end) c0 = f0 * 3 + k;
          if(idx[f1 * 3 + k] === end) c1 = f1 * 3 + k;
        }
        if(c0 < 0 || c1 < 0) continue;
        const ra = find(c0), rb = find(c1);
        if(ra !== rb) parent[rb] = ra;
      }
    }
    spaceOfRoot = new Map();
    for(let c = 0; c < cornerCount; c++){
      const r = find(c);
      if(!spaceOfRoot.has(r)) spaceOfRoot.set(r, spaceOfRoot.size);
    }
  }
  const items = Array.from({length: keepSharp ? spaceOfRoot.size : vCount},
                           () => ({ n: [0, 0, 0], loops: 0, curr: 0 }));
  const itemFor = keepSharp ? (corner) => items[spaceOfRoot.get(find(corner))] : (corner) => items[idx[corner]];

  /* --- aggregate_item_normal(), in the sorted order --- */
  const hasGroup = !!vertexWeights && vertexWeights.length === vCount;
  const cached = new Float64Array(128).fill(-1);
  for(const pair of pairs){
    const face = modeIndex === 0 ? pair.index : (pair.index / 3) | 0;
    const first = modeIndex === 0 ? 0 : pair.index % 3;
    const last = modeIndex === 0 ? 3 : first + 1;
    for(let k = first; k < last; k++){
      const mv = idx[face * 3 + k];
      if(hasGroup){
        const inGroup = vertexWeights[mv] > 0;
        if(inGroup === !!invertVertexGroup) continue;
      }
      const item = itemFor(face * 3 + k);
      if(item.curr === 0) item.curr = pair.val;
      if(!(Math.abs(item.curr - pair.val) <= thresh)){ item.loops++; item.curr = pair.val; }
      const loops = item.loops;
      if(loops < 128 && cached[loops] < 0) cached[loops] = 1 / Math.pow(wf, loops);
      const inv = loops < 128 ? cached[loops] : 1 / Math.pow(wf, loops);
      const scale = pair.val * inv;
      item.n[0] += faceN[face * 3] * scale;
      item.n[1] += faceN[face * 3 + 1] * scale;
      item.n[2] += faceN[face * 3 + 2] * scale;
    }
  }
  for(const item of items){
    const len = Math.hypot(item.n[0], item.n[1], item.n[2]);
    if(len < 1e-6){ item.n[0] = item.n[1] = item.n[2] = 0; }
    else { item.n[0] /= len; item.n[1] /= len; item.n[2] /= len; }
  }

  /* --- emit a: one normal per vertex, then break the flat faces away ---
     This is applyFaceShading() in the kernel: a face flagged flat is faced out
     on its own normal, and a vertex it shares with a smooth face is duplicated
     so the two can disagree. The dot threshold, the order of the split and the
     face normal itself all match the kernel so the two stay comparable. */
  g.computeVertexNormals();
  const nrm = g.attributes.normal;
  if(!keepSharp){
    const weighted = new Float32Array(vCount * 3);
    for(let i = 0; i < vCount * 3; i++) weighted[i] = nrm.array[i];
    for(let i = 0; i < vCount; i++){
      const item = items[i];
      if(item.n[0] === 0 && item.n[1] === 0 && item.n[2] === 0) continue;
      weighted[i * 3] = item.n[0]; weighted[i * 3 + 1] = item.n[1]; weighted[i * 3 + 2] = item.n[2];
    }
    const faceFlags = g.userData?.feFaceShading;
    const isFlat = (faceIndex) => !!faceFlags && faceFlags.length === triCount && !faceFlags[faceIndex];
    const faceNormal = (f) => {
      const a = idx[f * 3], b = idx[f * 3 + 1], c = idx[f * 3 + 2];
      const e1 = new THREE.Vector3(p.getX(b) - p.getX(a), p.getY(b) - p.getY(a), p.getZ(b) - p.getZ(a));
      const e2 = new THREE.Vector3(p.getX(c) - p.getX(a), p.getY(c) - p.getY(a), p.getZ(c) - p.getZ(a));
      return new THREE.Vector3().crossVectors(e1, e2).normalize();
    };
    const split = new Uint8Array(triCount);
    let extra = 0;
    for(let f = 0; f < triCount; f++){
      if(!isFlat(f)) continue;
      const n = faceNormal(f);
      for(let k = 0; k < 3; k++){
        const v = idx[f * 3 + k];
        const d = n.x * weighted[v * 3] + n.y * weighted[v * 3 + 1] + n.z * weighted[v * 3 + 2];
        if(d < 0.9995){ split[f] = 1; ++extra; break; }
      }
    }
    const total = vCount + extra * 3;
    const outPos = new Float32Array(total * 3), outNrm = new Float32Array(total * 3);
    const outUv = g.attributes.uv ? new Float32Array(total * 2) : null;
    outPos.set(p.array.subarray(0, vCount * 3));
    outNrm.set(weighted);
    if(outUv) outUv.set(g.attributes.uv.array.subarray(0, vCount * 2));
    const outIdx = new Uint32Array(idx);
    let next = vCount;
    for(let f = 0; f < triCount; f++){
      if(!isFlat(f)) continue;
      const n = faceNormal(f);
      if(!split[f]){
        for(let k = 0; k < 3; k++){
          const v = idx[f * 3 + k];
          outNrm[v * 3] = n.x; outNrm[v * 3 + 1] = n.y; outNrm[v * 3 + 2] = n.z;
        }
        continue;
      }
      for(let k = 0; k < 3; k++){
        const v = idx[f * 3 + k], nv = next++;
        outPos[nv * 3] = p.getX(v); outPos[nv * 3 + 1] = p.getY(v); outPos[nv * 3 + 2] = p.getZ(v);
        if(outUv){ outUv[nv * 2] = g.attributes.uv.getX(v); outUv[nv * 2 + 1] = g.attributes.uv.getY(v); }
        outNrm[nv * 3] = n.x; outNrm[nv * 3 + 1] = n.y; outNrm[nv * 3 + 2] = n.z;
        outIdx[f * 3 + k] = nv;
      }
    }
    const flatOut = new THREE.BufferGeometry();
    flatOut.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
    flatOut.setAttribute('normal', new THREE.Float32BufferAttribute(outNrm, 3));
    if(outUv) flatOut.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
    flatOut.setIndex(new THREE.BufferAttribute(outIdx, 1));
    if(faceFlags && faceFlags.length === triCount) flatOut.userData = { ...(g.userData || {}), feFaceShading: faceFlags };
    return updateBounds(flatOut);
  }

  /* --- emit b: one normal per smooth fan.  Corners in different fans have to
     stop sharing a vertex, so the mesh is rebuilt with the fans split.
     The slot rule is the kernel's, bit for bit: a vertex's first fan keeps the
     vertex index itself and later fans are appended after the input vertices.
     Numbering them in corner order instead would be the same mesh with a
     different vertex order, and then the C++ result and the fallback could not
     be compared - which is the whole point of having the fallback. --- */
  const slotOfCorner = new Int32Array(cornerCount).fill(-1);
  let next = vCount;
  for(let c = 0; c < cornerCount; c++){
    const mv = idx[c];
    let slot = -1, vertexSeen = false;
    for(let p2 = 0; p2 < c; p2++){
      if(idx[p2] !== mv) continue;
      vertexSeen = true;
      if(find(p2) === find(c)){ slot = slotOfCorner[p2]; break; }
    }
    if(slot < 0) slot = vertexSeen ? next++ : mv;
    slotOfCorner[c] = slot;
  }
  const outPos = new Float32Array(next * 3);
  const outNrm = new Float32Array(next * 3);
  const outUv = g.attributes.uv ? new Float32Array(next * 2) : null;
  for(let i = 0; i < vCount; i++){
    outPos[i * 3] = p.getX(i); outPos[i * 3 + 1] = p.getY(i); outPos[i * 3 + 2] = p.getZ(i);
    outNrm[i * 3] = nrm.getX(i); outNrm[i * 3 + 1] = nrm.getY(i); outNrm[i * 3 + 2] = nrm.getZ(i);
    if(outUv){ outUv[i * 2] = g.attributes.uv.getX(i); outUv[i * 2 + 1] = g.attributes.uv.getY(i); }
  }
  const outIdx = new Uint32Array(cornerCount);
  for(let c = 0; c < cornerCount; c++){
    const mv = idx[c];
    const slot = slotOfCorner[c];
    if(slot >= vCount){                       /* a copy of the vertex it split from */
      outPos[slot * 3] = p.getX(mv); outPos[slot * 3 + 1] = p.getY(mv); outPos[slot * 3 + 2] = p.getZ(mv);
      if(outUv){ outUv[slot * 2] = g.attributes.uv.getX(mv); outUv[slot * 2 + 1] = g.attributes.uv.getY(mv); }
    }
    const item = items[spaceOfRoot.get(find(c))];
    /* A zero item leaves the computed normal on that corner, as upstream's
       "copy only non-zero items" branch does. */
    const zero = item.n[0] === 0 && item.n[1] === 0 && item.n[2] === 0;
    outNrm[slot * 3] = zero ? nrm.getX(mv) : item.n[0];
    outNrm[slot * 3 + 1] = zero ? nrm.getY(mv) : item.n[1];
    outNrm[slot * 3 + 2] = zero ? nrm.getZ(mv) : item.n[2];
    outIdx[c] = slot;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(outNrm, 3));
  if(outUv) out.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
  out.setIndex(new THREE.BufferAttribute(outIdx, 1));
  const faceSmooth = g.userData?.feFaceShading;
  if(faceSmooth && faceSmooth.length === triCount) out.userData = { ...(g.userData || {}), feFaceShading: faceSmooth };
  return updateBounds(out);
}

export function twistGeometry(geometry,strength=1.2,axis='Y'){
  const axisIndex = { X: 1, Y: 0, Z: 2 }[axis] ?? 0;
  const viaCpp = runCppKernel(geometry, null, exp => exp.fe_mod_twist(Number(strength)||0, axisIndex));
  if (viaCpp) return viaCpp;
  const g=geometry.clone(),p=g.attributes.position;
  for(let i=0;i<p.count;i++){const x=p.getX(i),y=p.getY(i),z=p.getZ(i);
    if(axisIndex===0){const a=y*strength*.5,c=Math.cos(a),s=Math.sin(a);p.setXYZ(i,x*c-z*s,y,x*s+z*c)}
    else if(axisIndex===1){const a=x*strength*.5,c=Math.cos(a),s=Math.sin(a);p.setXYZ(i,x,y*c-z*s,y*s+z*c)}
    else {const a=z*strength*.5,c=Math.cos(a),s=Math.sin(a);p.setXYZ(i,x*c-y*s,x*s+y*c,z)}}
  p.needsUpdate=true;g.computeVertexNormals();return updateBounds(g)}

/* Shrinkwrap, ported from MOD_shrinkwrap.cc + blenkernel/intern/shrinkwrap.cc
   (cpp/src/fe_modifiers.cpp). wrapMethod 'Project' is
   shrinkwrap_calc_normal_projection(): a ray cast along an axis or the vertex
   normal, positive and/or negative, with a limit and back-face culling.
   'Nearest Surface Point' is BKE_shrinkwrap_find_nearest_surface(). Both end in
   the same snap, and both blend by the vertex group weight. */
export function shrinkwrapGeometry(geometry,targetGeometry,relativeMatrixElements,offset=0,mode='On Surface',
                                   { wrapMethod='Nearest Surface Point', projectX=false, projectY=false,
                                     projectZ=false, positive=true, negative=true, projectLimit=0,
                                     cullFace='Off', invertCull=false, vertexWeights=null,
                                     invertVertexGroup=false }={}, maxPairs=50000000){
  assertPositions(geometry);assertPositions(targetGeometry);
  const count=geometry.attributes.position.count,triangles=sourceIndices(targetGeometry).length/3;
  const projecting = wrapMethod === 'Project';
  if(!projecting && count*triangles>maxPairs)throw new Error(`Shrinkwrap would require ${count*triangles} point/triangle tests; reduce mesh density or use a BVH target`);
  const modeIndex=mode==='Above Surface'?1:(mode==='Outside Surface'?2:0);
  const axisMask=(projectX?1:0)|(projectY?2:0)|(projectZ?4:0);
  const cullIndex={Off:0,Front:1,Back:2}[cullFace] ?? 0;
  const viaCpp=runCppKernel(geometry,null,
    exp=>exp.fe_mod_shrinkwrap(modeIndex,Number(offset)||0,projecting?1:0,axisMask,
      Math.max(0,Number(projectLimit)||0),cullIndex,invertCull?1:0,
      positive?1:0,negative?1:0,invertVertexGroup?1:0),
    exp=>uploadTargetMesh(exp,targetGeometry,relativeMatrixElements), vertexWeights);
  if(viaCpp)return viaCpp;
  const target=ensureNormalsAndUv(targetGeometry),tp=target.attributes.position,ti=sourceIndices(target);
  const matrix=new THREE.Matrix4().fromArray(Array.from(relativeMatrixElements||new THREE.Matrix4().elements)),tris=[];
  for(let i=0;i+2<ti.length;i+=3){
    const a=new THREE.Vector3(tp.getX(ti[i]),tp.getY(ti[i]),tp.getZ(ti[i])).applyMatrix4(matrix);
    const b=new THREE.Vector3(tp.getX(ti[i+1]),tp.getY(ti[i+1]),tp.getZ(ti[i+1])).applyMatrix4(matrix);
    const c=new THREE.Vector3(tp.getX(ti[i+2]),tp.getY(ti[i+2]),tp.getZ(ti[i+2])).applyMatrix4(matrix);
    const cross=new THREE.Vector3().crossVectors(b.clone().sub(a),c.clone().sub(a));
    if(cross.lengthSq()>1e-24){
      tris.push({triangle:new THREE.Triangle(a,b,c),normal:cross.normalize()});
    }
  }
  if(!tris.length){target.dispose();throw new Error('Shrinkwrap target has no non-degenerate triangles')}

  const g=geometry.clone(),p=g.attributes.position,q=new THREE.Vector3(),best=new THREE.Vector3(),candidate=new THREE.Vector3(),normal=new THREE.Vector3();
  if(projecting && axisMask===0 && !g.attributes.normal) g.computeVertexNormals();
  const srcNrm=g.attributes.normal;
  const wAt=i=>vertexWeights&&vertexWeights.length===p.count?(invertVertexGroup?1-vertexWeights[i]:vertexWeights[i]):1;
  const axis=new THREE.Vector3(projectX?1:0,projectY?1:0,projectZ?1:0);
  if(axis.lengthSq()>0) axis.normalize();
  const ray=new THREE.Ray(), hitPoint=new THREE.Vector3(), limitSq=(Number(projectLimit)||0)>0?Number(projectLimit)**2:0;
  for(let i=0;i<p.count;i++){
    q.set(p.getX(i),p.getY(i),p.getZ(i));
    const weight=wAt(i); if(weight===0) continue;
    const snapTo=(hit,hitNormal)=>{
      const target=hit.clone();
      if(mode==='Outside Surface'&&q.clone().sub(hit).dot(hitNormal)<0) hitNormal.negate();
      if(mode==='Above Surface'){
        if(q.clone().sub(hit).dot(hitNormal)<(Number(offset)||0)) target.addScaledVector(hitNormal,Number(offset)||0);
        else return null;
      } else target.addScaledVector(hitNormal,Number(offset)||0);
      return q.clone().lerp(target,weight);
    };
    if(projecting){
      const dir=axisMask!==0?axis.clone():new THREE.Vector3(srcNrm.getX(i),srcNrm.getY(i),srcNrm.getZ(i)).normalize();
      if(dir.lengthSq()<1e-12) continue;
      let bestT=Infinity,bestN=null;
      for(const sign of [positive?1:0, negative?-1:0]){
        if(!sign) continue;
        ray.set(q,dir.clone().multiplyScalar(sign));
        for(const item of tris){
          const hit=ray.intersectTriangle(item.triangle.a,item.triangle.b,item.triangle.c,false,hitPoint);
          if(!hit) continue;
          const dist=hit.distanceTo(q);
          if(dist<=1e-6) continue;
          if(cullFace!=='Off'){
            /* BKE_shrinkwrap_project_normal(): FRONT drops dot <= 0 and BACK
               drops dot >= 0, measured against the direction this cast
               travels; use_invert_cull swaps them for the negative cast. */
            const d=dir.clone().multiplyScalar(sign).dot(item.normal);
            const swap=sign<0&&invertCull;
            const cullFront=(cullFace==='Front')!==swap, cullBack=(cullFace==='Back')!==swap;
            if((cullFront&&d<=0)||(cullBack&&d>=0)) continue;
          }
          if(dist<bestT){bestT=dist;bestN=item.normal.clone();best.copy(hit)}
        }
      }
      if(bestN===null) continue;
      if(limitSq&&best.distanceToSquared(q)>limitSq) continue;
      const moved=snapTo(best,bestN); if(moved) p.setXYZ(i,moved.x,moved.y,moved.z);
      continue;
    }
    /* Exact nearest-triangle scan. The old spatial hash could miss the closest
       face when the query sat more than three cells away from the surface, so
       the reference path is exhaustive and deterministic. */
    let bestD=Infinity;
    for(const item of tris){
      item.triangle.closestPointToPoint(q,candidate);
      const d=candidate.distanceToSquared(q);if(d<bestD){bestD=d;best.copy(candidate);normal.copy(item.normal)}
    }
    const moved=snapTo(best,normal.clone()); if(moved) p.setXYZ(i,moved.x,moved.y,moved.z);
  }
  target.dispose();p.needsUpdate=true;g.computeVertexNormals();return updateBounds(g)
}

/* ---- True 3D Volumetric Strut Wireframe Modifier ---- */
export function wireframeGeometry3D(geometry,{thickness=.03,offset=0,replaceOriginal=true,boundary=true,evenOffset=true,relativeOffset=false,vertexWeights=null,thicknessVertexGroup=1,invertVertexGroup=false}={}){
  /* The C++ kernel is BM_mesh_wireframe ported (cpp/src/fe_modifiers.cpp):
     per-corner inset along the face tangent, two quads per corner, boundary
     strips. It needs three vertex slots plus two copies per input vertex and
     twelve triangles per input triangle. */
  const requested=Number(thickness);
  if(!Number.isFinite(requested)||Math.abs(requested)<=1e-7)return geometry.clone();
  const viaCpp=runCppKernel(geometry,(v,t)=>[v*3+t*3+16,t*26+16],
    exp=>exp.fe_mod_wireframe(clamp(requested,.002,.5),clamp(Number(offset)||0,-1,1),
      replaceOriginal?1:0,boundary?1:0,evenOffset?1:0,relativeOffset?1:0,
      clamp(Number(thicknessVertexGroup)||0,0,1),invertVertexGroup?1:0),
    undefined,vertexWeights);
  if(viaCpp)return viaCpp;
  const p=assertPositions(geometry),idx=sourceIndices(geometry),r=clamp(Number(thickness)||.03,.002,.5)*.5;
  const box=geometry.boundingBox||(geometry.computeBoundingBox(),geometry.boundingBox);
  const eps=Math.max((box?box.getSize(new THREE.Vector3()).length():1)*1e-6,1e-8);
  const uniq=[],keyMap=new Map(),canon=new Uint32Array(p.count);
  for(let i=0;i<p.count;i++){
    const k=vertexKey(p.getX(i),p.getY(i),p.getZ(i),eps);
    let id=keyMap.get(k);if(id===undefined){id=uniq.length;keyMap.set(k,id);uniq.push(new THREE.Vector3(p.getX(i),p.getY(i),p.getZ(i)))}
    canon[i]=id;
  }
  const edges=new Map();
  for(let i=0;i+2<idx.length;i+=3){
    const a=canon[idx[i]],b=canon[idx[i+1]],c=canon[idx[i+2]];
    for(const [u,v]of [[a,b],[b,c],[c,a]]){
      if(u===v)continue;
      const lo=Math.min(u,v),hi=Math.max(u,v),ek=`${lo}:${hi}`;
      if(!edges.has(ek))edges.set(ek,[lo,hi]);
    }
  }
  if(!edges.size)throw new Error('Wireframe found no valid triangle edges');

  const outPos=[],outNrm=[],outUv=[],outIdx=[];
  if(!replaceOriginal){
    const base=geometry.index?geometry.clone():weldGeometry(geometry,1e-7);
    if(!base.attributes.normal)base.computeVertexNormals();
    const bp=base.attributes.position,bn=base.attributes.normal,bu=base.attributes.uv,bi=sourceIndices(base);
    for(let i=0;i<bp.count;i++){
      outPos.push(bp.getX(i),bp.getY(i),bp.getZ(i));
      outNrm.push(bn.getX(i),bn.getY(i),bn.getZ(i));
      outUv.push(bu?bu.getX(i):0,bu?bu.getY(i):0);
    }
    for(let i=0;i<bi.length;i++)outIdx.push(bi[i]);
    base.dispose();
  }

  /* 4-sided diamond prism strut per unique edge + octahedral vertex joints */
  const tangent=new THREE.Vector3(),uAxis=new THREE.Vector3(),vAxis=new THREE.Vector3(),up=new THREE.Vector3();
  for(const [ia,ib]of edges.values()){
    const pa=uniq[ia],pb=uniq[ib];
    tangent.subVectors(pb,pa);
    const len=tangent.length();if(len<1e-8)continue;
    tangent.multiplyScalar(1/len);
    up.set(Math.abs(tangent.y)<.9?0:1,Math.abs(tangent.y)<.9?1:0,0);
    uAxis.crossVectors(tangent,up).normalize();
    vAxis.crossVectors(tangent,uAxis).normalize();

    const dirs=[uAxis,vAxis,uAxis.clone().negate(),vAxis.clone().negate()];
    const baseIdx=outPos.length/3;
    for(let end=0;end<2;end++){
      const origin=end?pb:pa;
      for(let s=0;s<4;s++){
        const d=dirs[s];
        outPos.push(origin.x+d.x*r,origin.y+d.y*r,origin.z+d.z*r);
        outNrm.push(d.x,d.y,d.z);
        outUv.push(s/4,end);
      }
    }
    for(let s=0;s<4;s++){
      const sn=(s+1)%4;
      const a0=baseIdx+s,a1=baseIdx+sn,b0=baseIdx+4+s,b1=baseIdx+4+sn;
      outIdx.push(a0,b0,b1,a0,b1,a1);
    }
  }
  /* Compact octahedral joint hubs at unique vertices so corners are sealed */
  const hubDirs=[[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
  const hubFaces=[[0,2,4],[4,2,1],[1,2,5],[5,2,0],[4,3,0],[1,3,4],[5,3,1],[0,3,5]];
  const hr=r*1.08;
  for(const center of uniq){
    const baseIdx=outPos.length/3;
    for(const [dx,dy,dz]of hubDirs){
      outPos.push(center.x+dx*hr,center.y+dy*hr,center.z+dz*hr);
      outNrm.push(dx,dy,dz);
      outUv.push(.5,.5);
    }
    for(const [f0,f1,f2]of hubFaces)outIdx.push(baseIdx+f0,baseIdx+f1,baseIdx+f2);
  }

  const out=new THREE.BufferGeometry();
  out.setAttribute('position',new THREE.Float32BufferAttribute(outPos,3));
  out.setAttribute('normal',new THREE.Float32BufferAttribute(outNrm,3));
  out.setAttribute('uv',new THREE.Float32BufferAttribute(outUv,2));
  out.setIndex(new THREE.BufferAttribute(outIdx.length>65535?new Uint32Array(outIdx):new Uint16Array(outIdx),1));
  return updateBounds(out);
}

/* ---- True 3D Bernstein Free-Form Deformation (FFD) Lattice Cage & Evaluator ---- */
function cppLatticeCagePositions(targetGeometry, nx, ny, nz, padRatio) {
  const exp = cppExports();
  if (!exp || typeof exp.fe_mod_lattice_cage !== 'function') return null;
  const base = kernelCapacities(targetGeometry);
  if (!base) return null;
  for (const name of Object.keys(targetGeometry.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'uv') return null;
  try {
    if (exp.fe_mod_begin(base.v, base.t, 0) !== 0) return null;
    const buf = exp.memory.buffer;
    new Float32Array(buf, exp.fe_mod_in_pos_ptr(), base.v * 3).set(targetGeometry.attributes.position.array.subarray(0, base.v * 3));
    const idx = new Uint32Array(buf, exp.fe_mod_in_idx_ptr(), base.t * 3);
    if (targetGeometry.index) idx.set(targetGeometry.index.array.subarray(0, base.t * 3));
    else for (let i = 0; i < base.t * 3; i++) idx[i] = i;
    exp.fe_mod_set_counts(base.v, base.t);
    const points = exp.fe_mod_lattice_cage(nx, ny, nz, padRatio);
    if (points <= 0) return null;
    return Array.from(new Float32Array(exp.memory.buffer, exp.fe_mod_lattice_rest_ptr(), points * 3));
  } catch { return null; }
}

export function createLatticeCageGeometry(targetGeometry,divisions=[2,2,2],padRatio=0.04){
  assertPositions(targetGeometry);
  const nx=clamp(Math.round(divisions[0]||2),1,4),ny=clamp(Math.round(divisions[1]||2),1,4),nz=clamp(Math.round(divisions[2]||2),1,4);
  const id=(i,j,k)=>i+(nx+1)*(j+(ny+1)*k);
  let positions=cppLatticeCagePositions(targetGeometry,nx,ny,nz,padRatio);
  let boundsMin,boundsMax;
  if(positions){
    boundsMin=[Infinity,Infinity,Infinity];boundsMax=[-Infinity,-Infinity,-Infinity];
    for(let i=0;i<positions.length;i+=3)for(let a=0;a<3;a++){boundsMin[a]=Math.min(boundsMin[a],positions[i+a]);boundsMax[a]=Math.max(boundsMax[a],positions[i+a]);}
  }else{
    targetGeometry.computeBoundingBox();
    const box=targetGeometry.boundingBox.clone();
    const size=box.getSize(new THREE.Vector3());
    const pad=Math.max(size.length()*(padRatio>0?padRatio:.04),.04);
    box.min.subScalar(pad);box.max.addScalar(pad);
    positions=[];
    for(let k=0;k<=nz;k++)for(let j=0;j<=ny;j++)for(let i=0;i<=nx;i++){
      positions.push(
        THREE.MathUtils.lerp(box.min.x,box.max.x,i/nx),
        THREE.MathUtils.lerp(box.min.y,box.max.y,j/ny),
        THREE.MathUtils.lerp(box.min.z,box.max.z,k/nz)
      );
    }
    boundsMin=box.min.toArray();boundsMax=box.max.toArray();
  }
  /* Triangulate outer 6 faces of the FFD lattice so it is selectable, sculptable & editable in Edit Mode */
  const indices=[];
  const quad=(a,b,c,d)=>{indices.push(a,b,c,a,c,d)};
  for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){
    quad(id(i,j,nz),id(i+1,j,nz),id(i+1,j+1,nz),id(i,j+1,nz));
    quad(id(i+1,j,0),id(i,j,0),id(i,j+1,0),id(i+1,j+1,0));
  }
  for(let k=0;k<nz;k++)for(let j=0;j<ny;j++){
    quad(id(nx,j,k+1),id(nx,j,k),id(nx,j+1,k),id(nx,j+1,k+1));
    quad(id(0,j,k),id(0,j,k+1),id(0,j+1,k+1),id(0,j+1,k));
  }
  for(let k=0;k<nz;k++)for(let i=0;i<nx;i++){
    quad(id(i,ny,k+1),id(i+1,ny,k+1),id(i+1,ny,k),id(i,ny,k));
    quad(id(i,0,k),id(i+1,0,k),id(i+1,0,k+1),id(i,0,k+1));
  }
  const cage=new THREE.BufferGeometry();
  cage.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  cage.setIndex(indices);
  cage.computeVertexNormals();
  cage.userData={divisions:[nx,ny,nz],restPositions:Array.from(positions),boundsMin,boundsMax};
  return updateBounds(cage);
}

function bernstein(n,i,t){
  let binom=1;for(let k=1;k<=i;k++)binom=binom*(n-k+1)/k;
  return binom*Math.pow(1-t,n-i)*Math.pow(t,i);
}

export function latticeDeformGeometry(geometry,restCagePositions,deformedCagePositions,divisions=[2,2,2],relativeMatrixElements=null,strength=1){
  const p=assertPositions(geometry);
  const nx=clamp(Math.round(divisions[0]||2),1,4),ny=clamp(Math.round(divisions[1]||2),1,4),nz=clamp(Math.round(divisions[2]||2),1,4);
  const expected=(nx+1)*(ny+1)*(nz+1)*3;
  if(!restCagePositions||!deformedCagePositions||restCagePositions.length<expected||deformedCagePositions.length<expected){
    throw new Error('Lattice control-cage vertex count does not match FFD resolution');
  }
  const viaCpp=runCppKernel(geometry,null,
    exp=>exp.fe_mod_lattice_apply(nx,ny,nz,clamp(Number(strength)??1,0,2)),
    exp=>{
      const points=(nx+1)*(ny+1)*(nz+1);
      if(exp.fe_mod_lattice_alloc(points)!==0)return false;
      const buf=exp.memory.buffer;
      new Float32Array(buf,exp.fe_mod_lattice_rest_ptr(),points*3).set(Float32Array.from(restCagePositions).subarray(0,points*3));
      new Float32Array(buf,exp.fe_mod_lattice_deform_ptr(),points*3).set(Float32Array.from(deformedCagePositions).subarray(0,points*3));
      return writeSessionMatrix(exp,relativeMatrixElements);
    });
  if(viaCpp)return viaCpp;
  let minX=Infinity,minY=Infinity,minZ=Infinity,maxX=-Infinity,maxY=-Infinity,maxZ=-Infinity;
  for(let i=0;i<expected;i+=3){
    minX=Math.min(minX,restCagePositions[i]);maxX=Math.max(maxX,restCagePositions[i]);
    minY=Math.min(minY,restCagePositions[i+1]);maxY=Math.max(maxY,restCagePositions[i+1]);
    minZ=Math.min(minZ,restCagePositions[i+2]);maxZ=Math.max(maxZ,restCagePositions[i+2]);
  }
  const sx=Math.max(maxX-minX,1e-5),sy=Math.max(maxY-minY,1e-5),sz=Math.max(maxZ-minZ,1e-5);
  const mat=relativeMatrixElements?new THREE.Matrix4().fromArray(Array.from(relativeMatrixElements)):new THREE.Matrix4();
  const defPts=new Float64Array(expected);
  const tmp=new THREE.Vector3();
  for(let i=0;i<expected;i+=3){
    tmp.set(deformedCagePositions[i],deformedCagePositions[i+1],deformedCagePositions[i+2]).applyMatrix4(mat);
    defPts[i]=tmp.x;defPts[i+1]=tmp.y;defPts[i+2]=tmp.z;
  }
  const out=geometry.clone(),op=out.attributes.position,blend=clamp(Number(strength)??1,0,2);
  const bx=new Float64Array(nx+1),by=new Float64Array(ny+1),bz=new Float64Array(nz+1);
  const id=(i,j,k)=>(i+(nx+1)*(j+(ny+1)*k))*3;
  for(let v=0;v<op.count;v++){
    const vx=op.getX(v),vy=op.getY(v),vz=op.getZ(v);
    const u=clamp((vx-minX)/sx,0,1),w=clamp((vy-minY)/sy,0,1),t=clamp((vz-minZ)/sz,0,1);
    for(let i=0;i<=nx;i++)bx[i]=bernstein(nx,i,u);
    for(let j=0;j<=ny;j++)by[j]=bernstein(ny,j,w);
    for(let k=0;k<=nz;k++)bz[k]=bernstein(nz,k,t);
    let fx=0,fy=0,fz=0;
    for(let k=0;k<=nz;k++)for(let j=0;j<=ny;j++)for(let i=0;i<=nx;i++){
      const weight=bx[i]*by[j]*bz[k],c=id(i,j,k);
      fx+=defPts[c]*weight;fy+=defPts[c+1]*weight;fz+=defPts[c+2]*weight;
    }
    op.setXYZ(v,vx+(fx-vx)*blend,vy+(fy-vy)*blend,vz+(fz-vz)*blend);
  }
  op.needsUpdate=true;out.computeVertexNormals();return updateBounds(out);
}

/* ---- Volume-Preserving Dual-Quaternion / LBS Armature Skinning ---- */
export function armatureSkinGeometry(geometry,{influence=1,preserveVolume=true,bendDeg=25,twistDeg=0,rigRelativeMatrixElements=null}={}){
  const p=assertPositions(geometry);
  const out=geometry.clone(),op=out.attributes.position;
  out.computeBoundingBox();
  const minY=out.boundingBox.min.y,maxY=out.boundingBox.max.y,spanY=Math.max(maxY-minY,1e-4);
  const midY=minY+spanY*.5;
  const inf=clamp(Number(influence)??1,0,1);
  if(inf<=1e-6)return out;
  const viaCpp=runCppKernel(geometry,null,
    exp=>exp.fe_mod_armature(inf,preserveVolume?1:0,Number(bendDeg)||0,Number(twistDeg)||0),
    exp=>writeSessionMatrix(exp,rigRelativeMatrixElements));
  if(viaCpp){out.dispose();return viaCpp;}

  const bendRad=(Number(bendDeg)||0)*Math.PI/180*inf;
  const twistRad=(Number(twistDeg)||0)*Math.PI/180*inf;

  /* Upper-bone rigid transform around joint pivot (0, midY, 0) + optional Rig Object delta */
  const pivot=new THREE.Vector3(out.boundingBox.getCenter(new THREE.Vector3()).x,midY,out.boundingBox.getCenter(new THREE.Vector3()).z);
  const mPivotToOrigin=new THREE.Matrix4().makeTranslation(-pivot.x,-pivot.y,-pivot.z);
  const mOriginToPivot=new THREE.Matrix4().makeTranslation(pivot.x,pivot.y,pivot.z);
  const mBend=new THREE.Matrix4().makeRotationZ(bendRad);
  const mTwist=new THREE.Matrix4().makeRotationY(twistRad);
  const mBone1=new THREE.Matrix4().multiply(mOriginToPivot).multiply(mBend).multiply(mTwist).multiply(mPivotToOrigin);
  if(rigRelativeMatrixElements){
    const mRig=new THREE.Matrix4().fromArray(Array.from(rigRelativeMatrixElements));
    mBone1.premultiply(mRig);
  }

  /* Extract unit quaternion + translation for Dual-Quaternion volume-preserving skinning */
  const e=mBone1.elements;
  const trace=e[0]+e[5]+e[10];
  let qx,qy,qz,qw;
  if(trace>0){const s=.5/Math.sqrt(trace+1);qw=.25/s;qx=(e[6]-e[9])*s;qy=(e[8]-e[2])*s;qz=(e[1]-e[4])*s}
  else if(e[0]>e[5]&&e[0]>e[10]){const s=2*Math.sqrt(1+e[0]-e[5]-e[10]);qw=(e[6]-e[9])/s;qx=.25*s;qy=(e[4]+e[1])/s;qz=(e[8]+e[2])/s}
  else if(e[5]>e[10]){const s=2*Math.sqrt(1+e[5]-e[0]-e[10]);qw=(e[8]-e[2])/s;qx=(e[4]+e[1])/s;qy=.25*s;qz=(e[9]+e[6])/s}
  else{const s=2*Math.sqrt(1+e[10]-e[0]-e[5]);qw=(e[1]-e[4])/s;qx=(e[8]+e[2])/s;qy=(e[9]+e[6])/s;qz=.25*s}
  const qLen=Math.hypot(qx,qy,qz,qw)||1;qx/=qLen;qy/=qLen;qz/=qLen;qw/=qLen;
  if(qw<0){qx=-qx;qy=-qy;qz=-qz;qw=-qw}
  const tx=e[12],ty=e[13],tz=e[14];
  /* Dual part q_d = 0.5 * t * q_r */
  const dqx=.5*(tx*qw+ty*qz-tz*qy),dqy=.5*(-tx*qz+ty*qw+tz*qx),dqz=.5*(tx*qy-ty*qx+tz*qw),dqw=.5*(-tx*qx-ty*qy-tz*qz);

  const v0=new THREE.Vector3(),v1=new THREE.Vector3();
  for(let i=0;i<op.count;i++){
    const x=op.getX(i),y=op.getY(i),z=op.getZ(i);
    const tNorm=clamp((y-minY)/spanY,0,1);
    /* Smooth C2 heat-diffusion weight along bone chain */
    const w1=tNorm*tNorm*(3-2*tNorm);
    const w0=1-w1;
    if(!preserveVolume){
      v0.set(x,y,z);v1.set(x,y,z).applyMatrix4(mBone1);
      op.setXYZ(i,v0.x*w0+v1.x*w1,v0.y*w0+v1.y*w1,v0.z*w0+v1.z*w1);
    }else{
      /* Volume-preserving Dual Quaternion blend */
      let rx=qx*w1,ry=qy*w1,rz=qz*w1,rw=w0+qw*w1;
      let ex=dqx*w1,ey=dqy*w1,ez=dqz*w1,ew=dqw*w1;
      const invNorm=1/(Math.hypot(rx,ry,rz,rw)||1);
      rx*=invNorm;ry*=invNorm;rz*=invNorm;rw*=invNorm;
      ex*=invNorm;ey*=invNorm;ez*=invNorm;ew*=invNorm;
      /* Screw translation t = 2 * q_e * conj(q_r) */
      const btx=2*(-ew*rx+ex*rw-ey*rz+ez*ry);
      const bty=2*(-ew*ry+ex*rz+ey*rw-ez*rx);
      const btz=2*(-ew*rz-ex*ry+ey*rx+ez*rw);
      /* Rotate point by unit quaternion r + translate by bt */
      const ix=rw*x+ry*z-rz*y,iy=rw*y+rz*x-rx*z,iz=rw*z+rx*y-ry*x,iw=-rx*x-ry*y-rz*z;
      const sx=ix*rw+iw*-rx+iy*-rz-iz*-ry+btx;
      const sy=iy*rw+iw*-ry+iz*-rx-ix*-rz+bty;
      const sz=iz*rw+iw*-rz+ix*-ry-iy*-rx+btz;
      op.setXYZ(i,sx,sy,sz);
    }
  }
  op.needsUpdate=true;out.computeVertexNormals();return updateBounds(out);
}

/* ---- Barycentric + Normal Surface Deform Binding & Evaluator ---- */
function cppBindSurfaceDeform(geometry, targetGeometry, matrixElements) {
  const exp = cppExports();
  if (!exp || typeof exp.fe_mod_sd_bind !== 'function') return null;
  const base = kernelCapacities(geometry);
  if (!base) return null;
  for (const name of Object.keys(geometry.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'uv') return null;
  if (geometry.attributes.position.itemSize !== 3) return null;
  try {
    if (exp.fe_mod_begin(base.v, base.t, 0) !== 0) return null;
    const buf = exp.memory.buffer;
    new Float32Array(buf, exp.fe_mod_in_pos_ptr(), base.v * 3).set(geometry.attributes.position.array.subarray(0, base.v * 3));
    const idx = new Uint32Array(buf, exp.fe_mod_in_idx_ptr(), base.t * 3);
    if (geometry.index) idx.set(geometry.index.array.subarray(0, base.t * 3));
    else for (let i = 0; i < base.t * 3; i++) idx[i] = i;
    exp.fe_mod_set_counts(base.v, base.t);
    if (!uploadTargetMesh(exp, targetGeometry, matrixElements)) return null;
    if (exp.fe_mod_sd_bind() !== 0) return null;
    const triCount = exp.fe_mod_sd_tri_count();
    if (!triCount) return null;
    const ord = new Uint32Array(exp.memory.buffer, exp.fe_mod_sd_ordinal_ptr(), base.v).slice();
    const bary = new Float32Array(exp.memory.buffer, exp.fe_mod_sd_bary_ptr(), base.v * 3).slice();
    const scal = new Float32Array(exp.memory.buffer, exp.fe_mod_sd_scalars_ptr(), base.v * 2).slice();
    const tris = new Uint32Array(exp.memory.buffer, exp.fe_mod_sd_tris_ptr(), triCount * 3).slice();
    const normalOffset = new Float32Array(base.v), refScale = new Float32Array(base.v);
    for (let i = 0; i < base.v; i++) { normalOffset[i] = scal[i * 2]; refScale[i] = scal[i * 2 + 1]; }
    const triIndices = new Array(triCount);
    for (let t = 0; t < triCount; t++) triIndices[t] = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]];
    return { triIndices, vertexTri: ord, bary, normalOffset, refScale, targetVertexCount: targetGeometry.attributes.position.count };
  } catch { return null; }
}

export function bindSurfaceDeform(geometry,targetGeometry,relativeMatrixElements){
  const p=assertPositions(geometry),tp=assertPositions(targetGeometry),ti=sourceIndices(targetGeometry);
  const viaCpp=cppBindSurfaceDeform(geometry,targetGeometry,relativeMatrixElements);
  if(viaCpp)return viaCpp;
  const mat=new THREE.Matrix4().fromArray(Array.from(relativeMatrixElements||new THREE.Matrix4().elements));
  const tris=[];
  for(let i=0;i+2<ti.length;i+=3){
    const ia=ti[i],ib=ti[i+1],ic=ti[i+2];
    const a=new THREE.Vector3(tp.getX(ia),tp.getY(ia),tp.getZ(ia)).applyMatrix4(mat);
    const b=new THREE.Vector3(tp.getX(ib),tp.getY(ib),tp.getZ(ib)).applyMatrix4(mat);
    const c=new THREE.Vector3(tp.getX(ic),tp.getY(ic),tp.getZ(ic)).applyMatrix4(mat);
    const cross=new THREE.Vector3().crossVectors(b.clone().sub(a),c.clone().sub(a));
    const len=cross.length();
    if(len>1e-10)tris.push({ia,ib,ic,tri:new THREE.Triangle(a,b,c),normal:cross.multiplyScalar(1/len),scale:Math.sqrt(len*.5)});
  }
  if(!tris.length)throw new Error('Surface Deform target has no valid triangles');
  const triIdx=new Uint32Array(p.count),bary=new Float32Array(p.count*3),nOff=new Float32Array(p.count),refScale=new Float32Array(p.count);
  const q=new THREE.Vector3(),cp=new THREE.Vector3(),bc=new THREE.Vector3();
  for(let v=0;v<p.count;v++){
    q.set(p.getX(v),p.getY(v),p.getZ(v));
    let bestD=Infinity,bestT=0;
    for(let t=0;t<tris.length;t++){
      tris[t].tri.closestPointToPoint(q,cp);
      const d=cp.distanceToSquared(q);if(d<bestD){bestD=d;bestT=t}
    }
    const chosen=tris[bestT];
    chosen.tri.closestPointToPoint(q,cp);
    chosen.tri.getBarycoord(cp,bc);
    triIdx[v]=bestT;
    bary[v*3]=bc.x;bary[v*3+1]=bc.y;bary[v*3+2]=bc.z;
    nOff[v]=q.clone().sub(cp).dot(chosen.normal);
    refScale[v]=Math.max(chosen.scale,1e-5);
  }
  return {
    triIndices:Array.from(tris,t=>[t.ia,t.ib,t.ic]),
    vertexTri:triIdx,
    bary,
    normalOffset:nOff,
    refScale,
    targetVertexCount:tp.count
  };
}

export function surfaceDeformGeometry(geometry,binding,currentTargetGeometry,relativeMatrixElements,strength=1){
  const p=assertPositions(geometry),tp=assertPositions(currentTargetGeometry);
  if(!binding||tp.count!==binding.targetVertexCount||binding.vertexTri.length!==p.count){
    throw new Error('Surface Deform binding is out of date with target topology; re-bind surface.');
  }
  if(binding.triIndices){
    const viaCpp=runCppKernel(geometry,null,
      exp=>exp.fe_mod_sd_apply(clamp(Number(strength)??1,0,1)),
      exp=>{
        if(!uploadTargetMesh(exp,currentTargetGeometry,relativeMatrixElements))return false;
        const verts=binding.vertexTri.length,triCount=binding.triIndices.length;
        if(exp.fe_mod_sd_upload(verts,triCount)!==0)return false;
        const buf=exp.memory.buffer;
        new Uint32Array(buf,exp.fe_mod_sd_ordinal_ptr(),verts).set(binding.vertexTri);
        new Float32Array(buf,exp.fe_mod_sd_bary_ptr(),verts*3).set(binding.bary);
        const trisView=new Uint32Array(buf,exp.fe_mod_sd_tris_ptr(),triCount*3);
        for(let t=0;t<triCount;t++){const tri=binding.triIndices[t];trisView[t*3]=tri[0];trisView[t*3+1]=tri[1];trisView[t*3+2]=tri[2];}
        const scalView=new Float32Array(buf,exp.fe_mod_sd_scalars_ptr(),verts*2);
        for(let i=0;i<verts;i++){scalView[i*2]=binding.normalOffset[i];scalView[i*2+1]=binding.refScale[i];}
        return true;
      });
    if(viaCpp)return viaCpp;
  }
  const mat=new THREE.Matrix4().fromArray(Array.from(relativeMatrixElements||new THREE.Matrix4().elements));
  const out=geometry.clone(),op=out.attributes.position,blend=clamp(Number(strength)??1,0,1);
  const a=new THREE.Vector3(),b=new THREE.Vector3(),c=new THREE.Vector3(),n=new THREE.Vector3();
  for(let v=0;v<op.count;v++){
    const [ia,ib,ic]=binding.triIndices[binding.vertexTri[v]];
    a.set(tp.getX(ia),tp.getY(ia),tp.getZ(ia)).applyMatrix4(mat);
    b.set(tp.getX(ib),tp.getY(ib),tp.getZ(ib)).applyMatrix4(mat);
    c.set(tp.getX(ic),tp.getY(ic),tp.getZ(ic)).applyMatrix4(mat);
    n.crossVectors(b.clone().sub(a),c.clone().sub(a));
    const len=n.length(),curScale=len>1e-10?Math.sqrt(len*.5):binding.refScale[v];
    if(len>1e-10)n.multiplyScalar(1/len);else n.set(0,1,0);
    const bu=binding.bary[v*3],bv=binding.bary[v*3+1],bw=binding.bary[v*3+2];
    const ratio=clamp(curScale/binding.refScale[v],.25,4);
    const tx=a.x*bu+b.x*bv+c.x*bw+n.x*binding.normalOffset[v]*ratio;
    const ty=a.y*bu+b.y*bv+c.y*bw+n.y*binding.normalOffset[v]*ratio;
    const tz=a.z*bu+b.z*bv+c.z*bw+n.z*binding.normalOffset[v]*ratio;
    op.setXYZ(v,THREE.MathUtils.lerp(op.getX(v),tx,blend),THREE.MathUtils.lerp(op.getY(v),ty,blend),THREE.MathUtils.lerp(op.getZ(v),tz,blend));
  }
  op.needsUpdate=true;out.computeVertexNormals();return updateBounds(out);
}

