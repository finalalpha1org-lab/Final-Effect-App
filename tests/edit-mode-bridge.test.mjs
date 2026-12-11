import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

/* Drives the real Edit Mode bridge (edit-mode.js) against the real kernel
   (wasm/fe_core_engine.wasm) with a deliberately small stand-in for three.js
   and the DOM. Everything below the UI — upload, kernel calls, geometry
   write-back, overlay buffers, undo — is the shipped code path, so a bridge
   regression fails here instead of on a phone. */

const artifact = readFileSync('wasm/fe_core_engine.wasm');
const instance = new WebAssembly.Instance(new WebAssembly.Module(artifact), {});
const exp = instance.exports;

/* ---- enough three.js to run the bridge ---------------------------------- */

class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  clone() { return new Vector3(this.x, this.y, this.z); }
  copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
  sub(v) { this.x -= v.x; this.y -= v.y; this.z -= v.z; return this; }
  addScaledVector(v, s) { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; }
  setFromMatrixColumn(matrix, column) {
    const e = matrix.elements;
    this.x = e[column * 4]; this.y = e[column * 4 + 1]; this.z = e[column * 4 + 2];
    return this;
  }
  setScalar(v) { this.x = v; this.y = v; this.z = v; return this; }
  length() { return Math.hypot(this.x, this.y, this.z); }
  normalize() { const l = this.length() || 1; this.x /= l; this.y /= l; this.z /= l; return this; }
  distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
}

class Matrix4 {
  constructor() { this.elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }
  multiplyMatrices(a, b) {
    const ae = a.elements, be = b.elements, out = this.elements;
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        out[c * 4 + r] = ae[r] * be[c * 4] + ae[4 + r] * be[c * 4 + 1] + ae[8 + r] * be[c * 4 + 2] + ae[12 + r] * be[c * 4 + 3];
      }
    }
    return this;
  }
  multiply(m) {
    const a = { elements: this.elements.slice() };
    return this.multiplyMatrices(a, m);
  }
}

class BufferAttribute {
  constructor(array, itemSize) {
    this.array = array;
    this.itemSize = itemSize;
    this.count = array.length / itemSize;
    this.needsUpdate = false;
    this.updateRange = { offset: 0, count: -1 };
  }
  setUsage() { return this; }
}

class BufferGeometry {
  constructor() { this.attributes = {}; this.index = null; this.drawRange = { start: 0, count: Infinity }; this.userData = {}; this.disposed = false; }
  setAttribute(name, attribute) { this.attributes[name] = attribute; return this; }
  setIndex(attribute) { this.index = attribute; return this; }
  setDrawRange(start, count) { this.drawRange = { start, count }; return this; }
  computeBoundingSphere() { this.boundingSphere = { radius: 1 }; }
  computeBoundingBox() { this.boundingBox = {}; }
  computeVertexNormals() {
    if (!this.attributes.normal) {
      this.setAttribute('normal', new BufferAttribute(new Float32Array(this.attributes.position.array.length), 3));
    }
  }
  dispose() { this.disposed = true; return this; }
}

class Object3D {
  constructor() { this.children = []; this.parent = null; this.userData = {}; this.position = new Vector3(); this.scale = new Vector3(1, 1, 1); this.rotation = new Vector3(); this.matrixWorld = new Matrix4(); this.quaternion = null; this.visible = true; this.frustumCulled = true; this.renderOrder = 0; }
  traverse(callback) { callback(this); for (const child of this.children) child.traverse?.(callback); }
  add(...children) { for (const child of children) { child.parent = this; this.children.push(child); } return this; }
  remove(child) { const at = this.children.indexOf(child); if (at >= 0) { this.children.splice(at, 1); child.parent = null; } return this; }
  getObjectByName(name) {
    if (this.name === name) return this;
    for (const child of this.children) { const hit = child.getObjectByName?.(name); if (hit) return hit; }
    return null;
  }
  updateMatrixWorld() {}
  localToWorld(v) { return v.clone().add(this.position); }
  worldToLocal(v) { return v.clone().sub(this.position); }
}

class Color {
  constructor(value = 0xffffff) { this.setHex(value); }
  setHex(value) { this.hex = value >>> 0; this.r = ((this.hex >> 16) & 255) / 255; this.g = ((this.hex >> 8) & 255) / 255; this.b = (this.hex & 255) / 255; return this; }
  getHex() { return this.hex; }
}

class Material {
  constructor(options = {}) {
    const { color, ...rest } = options;
    Object.assign(this, rest);
    if (color !== undefined) this.color = color instanceof Color ? color : new Color(color);
    this.needsUpdate = false;
  }
  dispose() { this.disposed = true; }
}

const THREE = {
  Vector3, Matrix4, BufferAttribute, BufferGeometry, Object3D, Material, Color,
  DynamicDrawUsage: 35048,
  DoubleSide: 2,
  Group: class Group extends Object3D { constructor() { super(); this.name = ''; } },
  LineSegments: class LineSegments extends Object3D {
    constructor(geometry, material) { super(); this.geometry = geometry; this.material = material; this.renderOrder = 0; }
  },
  Points: class Points extends Object3D {
    constructor(geometry, material) { super(); this.geometry = geometry; this.material = material; this.renderOrder = 0; }
  },
  Mesh: class Mesh extends Object3D {
    constructor(geometry = new BufferGeometry(), material = new Material()) { super(); this.geometry = geometry; this.material = material; this.isMesh = true; this.renderOrder = 0; }
  },
  CylinderGeometry: class CylinderGeometry extends BufferGeometry {},
  ConeGeometry: class ConeGeometry extends BufferGeometry {},
  TorusGeometry: class TorusGeometry extends BufferGeometry {},
  BoxGeometry: class BoxGeometry extends BufferGeometry {},
  SphereGeometry: class SphereGeometry extends BufferGeometry {},
  LineBasicMaterial: class LineBasicMaterial extends Material {},
  PointsMaterial: class PointsMaterial extends Material {},
  MeshBasicMaterial: class MeshBasicMaterial extends Material {},
  CanvasTexture: class CanvasTexture { constructor(canvas) { this.image = canvas; } }
};

/* ---- a scene good enough for the bridge --------------------------------- */

const CUBE_VERTS = new Float32Array([
  -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1,
  -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1
]);
const CUBE_TRIS = new Uint32Array([
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
  0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5,
  2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7
]);

function makeCube() {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(CUBE_VERTS), 3));
  geometry.setIndex(new BufferAttribute(new Uint32Array(CUBE_TRIS), 1));
  const cube = new THREE.Mesh(geometry, new Material());
  cube.name = 'Cube';
  const scene = new Object3D();
  scene.add(cube);
  return { cube, scene };
}

function makeEngine(scene, cube) {
  const camera = {
    isPerspectiveCamera: true,
    fov: 50,
    position: new Vector3(0, 0, 6),
    matrixWorld: new Matrix4(),
    projectionMatrix: new Matrix4(),
    matrixWorldInverse: new Matrix4(),
    updateMatrixWorld() {}
  };
  return {
    sc: scene,
    cube,
    getActiveCamera: () => camera,
    viewportCamera: camera,
    oc: { enableRotate: true, enablePan: true, enableZoom: true, enabled: true },
    transformControls: {
      detach() {},
      attach() {},
      setMode() {},
      updateMatrixWorld() {}
    },
    r: { domElement: null }
  };
}

/* ---- install the fakes, load the bridge ---------------------------------- */

const toasts = [];
const { cube, scene } = makeCube();
const engineStub = makeEngine(scene, cube);

globalThis.THREE = THREE;
/* The app gives the core engine a 3D cursor (index.html: eng.cursor3d), and
   Edit Mode's "Cursor" pivot reads it. Without it here the pivot would always
   fall back to the origin and the pivot test could not tell the two modes
   apart. */
engineStub.cursor3d = { position: new Vector3(0, 0, 0) };

globalThis.FE = {
  current: 'core',
  engines: { core: engineStub },
  toast: (message) => toasts.push(message)
};
globalThis.FECppEngine = {
  ready: true,
  exports: exp,
  memory: exp.memory,
  init: async () => exp
};
globalThis.getActiveObjectMesh = () => cube;
/* A tiny element stub: enough for the sheet, with a parser for the buttons a
   template string produces, so a click can be simulated on real markup. */
function parseButtons(html) {
  const buttons = [];
  for (const match of html.matchAll(/<button\b([^>]*)>/g)) {
    const attrs = match[1];
    const dataset = {};
    for (const attr of attrs.matchAll(/data-([a-z-]+)="([^"]*)"/g)) {
      const key = attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      dataset[key] = attr[2];
    }
    const id = /\bid="([^"]*)"/.exec(attrs)?.[1] || '';
    buttons.push({
      id, dataset, hidden: false, textContent: '', disabled: false, style: {},
      classList: { _set: new Set(), add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); }, toggle(c, on) { if (on === undefined) this._set.has(c) ? this._set.delete(c) : this._set.add(c); else if (on) this._set.add(c); else this._set.delete(c); }, contains(c) { return this._set.has(c); } },
      setAttribute() {}, getAttribute() { return null; }, addEventListener() {},
      onclick: null,
      click() { this.onclick?.({ shiftKey: false, ctrlKey: false, metaKey: false }); }
    });
  }
  return buttons;
}

class StubElement {
  constructor(id = '') {
    this.id = id;
    this.hidden = false;
    this.disabled = false;
    this.style = {};
    this.dataset = {};
    this.textContent = '';
    this.value = '';
    this.type = '';
    this.className = '';
    this.children = [];
    this._html = '';
    this.classList = { _set: new Set(), add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); }, toggle(c, on) { if (on === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); } else if (on) { this._set.add(c); } else { this._set.delete(c); } }, contains(c) { return this._set.has(c); } };
  }
  set innerHTML(html) { this._html = html; this.children = parseButtons(html); }
  get innerHTML() { return this._html; }
  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return this[name] ?? null; }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) { const at = this.children.indexOf(child); if (at >= 0) this.children.splice(at, 1); child.parentNode = null; return child; }
  querySelectorAll(selector) {
    const attr = /^\[data-([a-z-]+)\]$/.exec(selector);
    if (!attr) return [];
    const key = attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    return this.children.filter((child) => child.dataset && child.dataset[key] !== undefined);
  }
  querySelector(selector) {
    if (selector.startsWith('#')) return elements.get(selector.slice(1)) || null;
    return null;
  }
  addEventListener() {}
  set onclick(handler) { this._onclick = handler; }
  get onclick() { return this._onclick; }
  click() { this._onclick?.({ shiftKey: false, ctrlKey: false, metaKey: false }); }
}

const elements = new Map();
function elementFor(id) {
  if (!elements.has(id)) elements.set(id, new StubElement(id));
  return elements.get(id);
}

/* Seed the two containers with the markup that actually ships. */
const shippedHtml = readFileSync('index.html', 'utf8');
const categoryBarHtml = /<nav[^>]*id="edit-category-bar"[\s\S]*?<\/nav>/.exec(shippedHtml)?.[0] || '';
elementFor('edit-category-bar').innerHTML = categoryBarHtml;

const studioScreen = {
  querySelector(selector) { return selector.startsWith('#') ? elementFor(selector.slice(1)) : null; }
};

globalThis.document = {
  readyState: 'complete',
  body: { classList: { add() {}, remove() {}, toggle() {} } },
  getElementById: (id) => (id === 'studio-core' ? studioScreen : elementFor(id)),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  createElement: () => Object.assign(new StubElement(), {
    width: 0,
    height: 0,
    getContext: () => ({ beginPath() {}, arc() {}, fill() {}, set fillStyle(value) { this._fill = value; }, get fillStyle() { return this._fill; } })
  })
};
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init) { this.type = type; this.detail = init?.detail; }
};
globalThis.dispatchEvent = () => true;
globalThis.addEventListener = () => {};

await import(pathToFileURL(resolve('edit-mode.js')).href);
const EditMode = globalThis.FEEditMode;

function kernelCounts() {
  return {
    verts: exp.fe_edit_vert_count(),
    tris: exp.fe_edit_tri_count(),
    edges: exp.fe_edit_edge_count()
  };
}

test('entering Edit Mode uploads the object and swaps in the kernel mesh', () => {
  assert.ok(EditMode, 'edit-mode.js did not register FEEditMode');
  assert.equal(EditMode.isActive(), false);
  assert.equal(EditMode.enter(), true);
  assert.equal(EditMode.isActive(), true);
  assert.deepEqual(kernelCounts(), { verts: 8, tris: 12, edges: 18 });

  /* The viewport now draws the kernel's render mesh. The kernel starts in
     smooth shading, so a cube shares its eight corner normals. */
  const geometry = cube.geometry;
  assert.equal(geometry.attributes.position.count, 8);
  assert.equal(geometry.index.count, 36);
  assert.equal(geometry.drawRange.count, 36);
  assert.ok(geometry.attributes.normal, 'the render mesh must carry kernel normals');
  const overlay = cube.getObjectByName('EditModeOverlay');
  assert.ok(overlay, 'the vertex/edge overlay was not attached');
  assert.ok(overlay.getObjectByName('EditEdges'));
  assert.ok(overlay.getObjectByName('EditVertexDots'));
});

test('the tool table drives the kernel and keeps stats honest', () => {
  EditMode.runTool('all');
  assert.equal(exp.fe_edit_sel_count(), 8);
  assert.equal(EditMode.stats().selected, 8);

  EditMode.setMode('face');
  /* Six quads, not twelve triangles: the kernel pairs the two halves of a quad
     into one face (buildQuadGroups in cpp/src/fe_editmesh.cpp), and the shell
     has to report what the viewport draws. */
  assert.equal(exp.fe_edit_sel_count(), 6, 'face mode counts the faces of an all-vertex selection');

  EditMode.setMode('edge');
  assert.equal(exp.fe_edit_sel_count(), 18);

  EditMode.setMode('vertex');
  EditMode.runTool('none');
  assert.equal(exp.fe_edit_sel_count(), 0);
});

test('a mesh operation reaches the object and undo restores it', () => {
  /* Face mode extrudes the selection as one shell; vertex mode extrudes every
     face on its own, which is a different (also correct) result. */
  EditMode.setMode('face');
  EditMode.runTool('all');
  const before = { verts: 8, tris: 12, edges: 18 };
  const extruded = EditMode.runTool('extrude');
  assert.ok(extruded > 0, 'extrude changed nothing');
  assert.equal(kernelCounts().verts, 16);
  assert.equal(kernelCounts().tris, 24);
  /* The viewport geometry followed the kernel without a second upload. */
  assert.equal(cube.geometry.attributes.position.count, exp.fe_edit_render_vert_count());

  EditMode.undo();
  assert.deepEqual(kernelCounts(), before);

  EditMode.redo();
  assert.equal(kernelCounts().verts, 16);
  EditMode.undo();
  assert.equal(kernelCounts().verts, 8);
});

test('shading tools change the surface, not the topology', () => {
  const before = kernelCounts();
  EditMode.runTool('flat');
  /* The kernel keeps one shared vertex per corner and asks the material for
     derivative normals; the bridge has to carry that flag to the material. */
  assert.equal(exp.fe_edit_get_shade(), 0);
  assert.equal(cube.material.flatShading, true, 'flat shading never reached the material');
  EditMode.runTool('smooth');
  assert.equal(exp.fe_edit_get_shade(), 1);
  assert.equal(cube.material.flatShading, false);
  /* Sharp edges still split the mesh, and that is a geometry-level change. */
  EditMode.setMode('edge');
  EditMode.runTool('all');
  EditMode.runTool('sharp');
  assert.ok(exp.fe_edit_render_vert_count() > 8, 'marking every edge sharp must split the corners');
  assert.deepEqual(kernelCounts(), before);
});

test('leaving the mode writes the canonical mesh back to the object', () => {
  assert.equal(kernelCounts().tris, 12, 'this test starts from the unit cube');
  EditMode.setMode('face');
  EditMode.runTool('all');
  EditMode.runTool('subdivide');
  const afterSubdivide = kernelCounts();
  assert.equal(afterSubdivide.tris, 48);

  EditMode.exit();
  assert.equal(EditMode.isActive(), false);
  assert.equal(cube.geometry.attributes.position.count, exp.fe_edit_vert_count(), 'the object keeps shared vertices, not the split render mesh');
  assert.equal(cube.geometry.attributes.position.count, 26, 'subdividing the cube adds one vertex per edge');
  assert.equal(cube.geometry.index.count, afterSubdivide.tris * 3);
  assert.equal(cube.getObjectByName('EditModeOverlay'), null, 'the overlay must not survive the mode');
  assert.ok(engineStub.oc.enableRotate, 'orbiting must come back');
});

test('the bridge refuses an object with no mesh and reports it', () => {
  const saved = globalThis.getActiveObjectMesh;
  globalThis.getActiveObjectMesh = () => null;
  const entered = EditMode.enter();
  globalThis.getActiveObjectMesh = saved;
  assert.equal(entered, false);
  assert.equal(EditMode.isActive(), false);
  assert.ok(toasts.some((message) => /select a mesh/i.test(message)), 'the user must be told why nothing happened');
});

test("one button in the main toolbar opens the edit tools, and they reach the kernel", () => {
  elementFor('toolbar-core').hidden = false;
  assert.equal(EditMode.enter(), true);

  /* Nothing that was already in the main toolbar changes, and nothing is
     hidden: the edit feature adds exactly one button to it. */
  assert.equal(elementFor('toolbar-core').hidden, false, 'the object toolbar must stay as it was');
  const toggle = elementFor('toolbar-core').children.find((child) => child.id === 'edit-tools-btn');
  assert.ok(toggle, 'the main toolbar must gain one Edit tools button');
  assert.equal(toggle.dataset.tool, undefined, 'it must not pretend to be one of the object tools');

  /* Its panel carries the categories, the point / edge / face switch, and the
     tools of the open category; the sheet opens with the mode. */
  const sheet = elementFor('edit-sheet');
  assert.equal(sheet.hidden, false, 'the tool panel opens with the mode');
  assert.ok(sheet.classList.contains('open'));
  assert.equal(elementFor('edit-category-bar').hidden, false, 'the categories live inside that panel');

  const tools = elementFor('edit-sheet-tools');
  /* Buttons, not children: the row also carries hairlines between tool groups,
     which are not tools and must not be counted as one. */
  const toolButtons = () => [...tools.children].filter((child) => child.dataset && child.dataset.editCommand);
  assert.equal(toolButtons().length, 12, 'the Select sub-toolbar lists its twelve tools');
  const all = toolButtons().find((button) => button.dataset.editCommand === 'all');
  assert.ok(all, 'the Select sub-toolbar has an All button');
  all.click();
  assert.equal(exp.fe_edit_sel_count(), exp.fe_edit_vert_count(), 'the All button did not reach the kernel');

  const bar = elementFor('edit-category-bar');
  const mesh = bar.children.find((button) => button.dataset.editCategory === 'mesh');
  assert.ok(mesh, 'the Mesh category button is missing from the shipped panel');
  mesh.click();
  assert.equal(EditMode.state.category, 'mesh');
  assert.equal(toolButtons().length, 15, 'the Mesh sub-toolbar replaced the Select one');

  /* The amount slider belongs to the tool, not to the panel: it appears for
     Extrude and disappears for Poke. */
  EditMode.setMode('face');
  const meshTools = elementFor('edit-sheet-tools');
  [...meshTools.children].find((button) => button.dataset && button.dataset.editCommand === 'extrude').click();
  assert.equal(elementFor('edit-amount-row').hidden, false, 'Extrude needs its distance slider');
  assert.ok(exp.fe_edit_tri_count() > 12, 'Extrude did not change the mesh');

  const before = exp.fe_edit_tri_count();
  [...meshTools.children].find((button) => button.dataset && button.dataset.editCommand === 'poke').click();
  assert.ok(exp.fe_edit_tri_count() > before, 'Poke did not split the selected faces');
  assert.equal(elementFor('edit-amount-row').hidden, true, 'Poke has no amount to set');

  /* Undo and redo are in the top bar, so the edit panel carries no second pair:
     a duplicate would be two buttons doing one job in the same screen. */
  const barIds = [...(readFileSync('index.html', 'utf8').matchAll(/<button[^>]*id="(edit-[a-z-]+)"/g))].map((m) => m[1]);
  assert.ok(!barIds.includes('edit-undo'), 'the edit panel must not carry an undo button');
  assert.ok(!barIds.includes('edit-redo'), 'the edit panel must not carry a redo button');

  /* The one button folds the panel away and gives the whole viewport back. */
  toggle.click();
  assert.equal(elementFor('edit-sheet').hidden, true, 'the toggle button folds the tools away');
  toggle.click();
  assert.equal(elementFor('edit-sheet').hidden, false, 'and opens them again');

  EditMode.exit();
  assert.equal(elementFor('edit-sheet').hidden, true, 'leaving folds the panel');
  assert.equal(elementFor('toolbar-core').children.some((child) => child.id === 'edit-tools-btn'), false,
    'leaving takes the one added button away again');
  assert.equal(elementFor('toolbar-core').hidden, false, 'and the object toolbar is still there');
});

test('Edit Mode is entered from the mode dropdown and nowhere else', () => {
  /* Two different things used to share the word Edit: the ✏️ Edit tool in the
     main bar opened the Object Tools panel, and Edit Mode lives on the mode
     dropdown and edits vertices, edges and faces in the C++ kernel. The tool
     is gone - a second thing called Edit was forever being taken for the mode -
     so the dropdown is the only door, and this test holds that shut. */
  const html = readFileSync('index.html', 'utf8');
  const bar = html.slice(html.indexOf('tools:['), html.indexOf("['render','⚡','Render Engine']"));
  assert.ok(bar.length > 0, 'the main toolbar must be findable');
  assert.ok(!/\['edit',/.test(bar), 'the main bar must have no second Edit tool');
  assert.match(html, /modes:\[\['object','Object Mode'\],\['edit','Edit Mode'\]\]/,
    'the dropdown offers Object Mode and Edit Mode');

  /* Entering the mode is the dropdown's job: one event, one listener. */
  assert.match(html, /mode\.onchange=\(\)=>\{\s*emit\('mode',\{studio:id,mode:mode\.value\}\);/,
    'the dropdown is what announces a mode change');
  const bridge = readFileSync('edit-mode.js', 'utf8');
  assert.match(bridge, /events\.addEventListener\?\.\('fe:mode'/, 'the bridge enters on fe:mode');
  assert.ok(!/window\.FEEditMode/.test(bridge), 'the bridge must not reach through the window it lives on');

  /* The edit tools are one panel of this app's own language: a left-to-right
     row of categories over a left-to-right row of tools, both scrollable, and
     neither one a copy of another application's panel. */
  const barCss = html.slice(html.indexOf('.edit-sheet-head {'), html.indexOf('.edit-bar-sep {'));
  assert.match(barCss, /\.edit-sheet-head \.tool \{ gap: 6px;/, 'the category row is a row of tools');
  /* The tool row used to be a nowrap strip that scrolled sideways, which on a
     phone showed four of twelve tools and hid the rest behind a scroll nobody
     discovers. It wraps into a grid so the whole category is visible, and the
     groups are therefore visible too. */
  const subCss = html.slice(html.indexOf('#edit-sheet-tools {', barCss.length + html.indexOf('.edit-sheet-head {')), html.indexOf('.edit-tool {'));
  assert.match(subCss, /display: grid/, 'the tool row is a grid, not a strip that runs off the edge');
  assert.match(subCss, /grid-template-columns: repeat\(auto-fill, minmax\(74px, 1fr\)\)/,
    'and it fills the width it has');
  assert.ok(!/overflow-x: auto/.test(subCss), 'nothing hides behind a sideways scroll');
  /* The panel floats; it does not wall the viewport in. */
  const sheetCss = html.slice(html.indexOf('#edit-sheet {'), html.indexOf('.edit-sheet-head {'));
  assert.match(sheetCss, /position: fixed/, 'the tool panel is a popover');
  assert.match(sheetCss, /border-radius: 14px/, 'and it has its own rounded shape');
  /* A hard ceiling, in viewport units and in pixels: the panel is a strip of
     tools at the bottom of the screen and may never grow into the model. */
  assert.match(sheetCss, /max-height: min\(58dvh, 460px\)/, 'the panel has a hard maximum height');

  /* The panel does not scroll as a whole any more. It used to, and the grip and
     the pinned category row both stuck at top:0 and slid over one another -
     which is exactly what the sliced labels in the report were. The body takes
     the scroll; the grip and the head stay put. */
  const bodyStart = html.indexOf('#edit-sheet-body {');
  assert.ok(bodyStart > 0, 'the sheet needs a body that scrolls instead of the sheet');
  const bodyCss = html.slice(bodyStart, bodyStart + 600);
  assert.match(bodyCss, /overflow-y: auto/, 'the body is what scrolls');
  assert.match(bodyCss, /min-height: 0/, 'and it may shrink below its content, or it pushes the fixed rows out');
  assert.match(bodyCss, /flex: 1 1 auto/, 'it takes the height the fixed rows leave');
  /* and the head it sits under is no longer sticky at the same offset as the grip */
  const headCss = html.slice(html.indexOf('.edit-sheet-head {'), html.indexOf('.edit-sheet-head {') + 400);
  assert.ok(!/position: sticky/.test(headCss), 'the head no longer competes with the grip for top:0');
  assert.match(headCss, /flex: none/, 'the category row may not be squeezed by the sheet');

  /* The settings inside it read top to bottom: one label, one control across
     the full width. Side by side they left the right half of every row empty. */
  const stackStart = html.indexOf('.edit-sheet-row.edit-sheet-stack {');
  assert.ok(stackStart > 0, 'index.html has no stacked setting rows');
  const stackCss = html.slice(stackStart, stackStart + 900);
  assert.match(stackCss, /flex-direction: column/, 'a stacked setting puts its label above its control');
  for (const id of ['edit-axis-row', 'edit-prop-row', 'edit-exact-row']) {
    assert.match(html, new RegExp(`class="edit-sheet-row edit-sheet-stack" id="${id}"`),
      `${id} must use the stacked layout`);
  }
});

test('a face marked flat keeps its shading after leaving Edit Mode', () => {
  /* A cube whose faces were written down as flat, on a mesh that has no
     normals of its own - the cage the editor is handed back. The flags are the
     only record of the shading, which is exactly the case that used to be lost
     the moment the mode closed. */
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(CUBE_VERTS), 3));
  geometry.setIndex(new BufferAttribute(new Uint32Array(CUBE_TRIS), 1));
  geometry.userData.feFaceShading = new Uint8Array(12);
  const faceted = new THREE.Mesh(geometry, new Material());
  faceted.name = 'FacetedCube';
  scene.add(faceted);
  const savedObject = globalThis.getActiveObjectMesh;
  globalThis.getActiveObjectMesh = () => faceted;
  try {
    assert.equal(EditMode.enter(), true);
    assert.equal(exp.fe_edit_shade_state(), 0, 'the written flags must reach the kernel as flat faces');

    /* Everything smooth, then one face flat again: the mixed mesh is the case
       no whole-object switch can express. */
    EditMode.setMode('face');
    EditMode.runTool('all');
    EditMode.runTool('smooth');
    assert.equal(exp.fe_edit_shade_state(), 1);
    EditMode.runTool('none');
    exp.fe_arena_reset();
    const facePtr = exp.fe_malloc(4);
    new Uint32Array(exp.memory.buffer, facePtr, 1)[0] = 0;
    exp.fe_edit_select_by_index(2, 1, facePtr, 0);
    exp.fe_arena_reset();
    EditMode.runTool('flat');
    exp.fe_edit_build_render();
    assert.equal(exp.fe_edit_shade_state(), 2, 'one flat quad in a smooth cube');

    EditMode.exit();

    /* The object comes back split: a flat face and a smooth one cannot share a
       vertex, so the corners are broken apart and the normals say which is
       which - that is what survives export, and what the next tool reads. */
    const committed = faceted.geometry;
    const flags = committed.userData.feFaceShading;
    assert.ok(flags instanceof Uint8Array, 'the flags must travel with the committed geometry');
    assert.equal(flags.length, 12, 'one flag per triangle');
    assert.equal(Array.from(flags).filter((v) => v === 0).length, 2, 'the quad the user marked is still flat');
    assert.ok(committed.attributes.position.count > 8, `a mixed mesh cannot share vertices, got ${committed.attributes.position.count}`);
    assert.equal(committed.attributes.normal.count, committed.attributes.position.count);
    assert.equal(faceted.material.flatShading, false, 'the geometry carries the shading, not the material');

    /* And re-entering starts from those flags again, not from a guess. */
    assert.equal(EditMode.enter(), true);
    assert.equal(exp.fe_edit_shade_state(), 2, 'the mixed shading was not restored');
    EditMode.exit();
  } finally {
    globalThis.getActiveObjectMesh = savedObject;
    scene.remove(faceted);
    geometry.dispose?.();
  }
});

test('the cage wireframe follows the faces, so a face has no line across it', () => {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(CUBE_VERTS), 3));
  geometry.setIndex(new BufferAttribute(new Uint32Array(CUBE_TRIS), 1));
  const object = new THREE.Mesh(geometry, new Material());
  object.name = 'WireCube';
  scene.add(object);
  const savedObject = globalThis.getActiveObjectMesh;
  globalThis.getActiveObjectMesh = () => object;
  try {
    const entered = EditMode.enter();
    assert.equal(entered, true, `enter refused the object: ${toasts[toasts.length - 1] || 'no message'}`);
    const overlay = object.getObjectByName('EditModeOverlay');
    const edges = overlay.getObjectByName('EditEdges');
    assert.ok(edges, 'the wireframe was not attached');
    /* Every corner of the cube has three faces, so the drawn segments are the
       model's own edges: twelve of them, drawn once each (the two faces that
       share an edge contribute the same line twice and the overlay keeps one). */
    assert.equal(edges.geometry.attributes.position.count / 2, 12, 'a cube has twelve edges and six diagonals were drawn as well');

    /* Each drawn segment really is a pair of the cage's own points - no segment
       runs to the middle of anything, which is what a stray diagonal would look
       like once the positions are asked for. */
    const position = edges.geometry.attributes.position.array;
    const corners = new Set();
    for (let i = 0; i < edges.geometry.attributes.position.count; i++) {
      corners.add(`${position[i * 3].toFixed(3)},${position[i * 3 + 1].toFixed(3)},${position[i * 3 + 2].toFixed(3)}`);
    }
    assert.equal(corners.size, 8, 'the wireframe only ever uses the eight corners of the cube');
    assert.equal(exp.fe_edit_tri_count(), 12, 'the kernel still holds twelve triangles');
  } finally {
    EditMode.exit();
    globalThis.getActiveObjectMesh = savedObject;
    scene.remove(object);
  }
});

/* ---- kernel features that had no control -------------------------------- */

test('the pivot control turns a transform about the cursor, not the median', () => {
  /* fe_edit_set_pivot existed and was never called: rotate and scale always
     turned about the middle of the selection. Both modes are driven here over
     the same mesh and the same selection, and they must give different
     geometry - otherwise the control is decoration. */
  EditMode.enter();
  EditMode.setMode('vertex');
  EditMode.runTool('all');

  const readVerts = () => {
    const n = exp.fe_edit_vert_count();
    const ptr = exp.fe_edit_pos_ptr();
    return Array.from(new Float32Array(exp.memory.buffer, ptr, n * 3));
  };
  const xRange = (v) => {
    const xs = v.filter((_, i) => i % 3 === 0);
    return [Math.min(...xs), Math.max(...xs)];
  };

  /* Scale is a drag tool, not a one-shot command, so it is driven through the
     kernel the way the gesture path drives it. */
  const scaleAll = () => {
    exp.fe_edit_undo_push();
    exp.fe_edit_scale(2, 2, 2, 0);
  };

  EditMode.setPivot(0);
  assert.equal(EditMode.state.pivotMode, 0);
  scaleAll();
  const [medMin, medMax] = xRange(readVerts());
  EditMode.undo();

  /* Park the app's 3D cursor away from the mesh centre; the bridge reads it
     from FE.engines.core.cursor3d.position. */
  FE.engines.core.cursor3d.position.set(3, 0, 0);
  EditMode.setPivot(1);
  assert.equal(EditMode.state.pivotMode, 1);
  /* Re-apply with the cursor in its new place: setPivot reads the cursor, so
     the move has to happen before it, which it does. */
  scaleAll();
  const [curMin, curMax] = xRange(readVerts());

  assert.notDeepEqual([curMin, curMax], [medMin, medMax],
    'Cursor pivot must move the geometry somewhere the median pivot does not');
  EditMode.undo();
  FE.engines.core.cursor3d.position.set(0, 0, 0);
  EditMode.setPivot(0);
});

test('an unknown pivot mode falls back to the median instead of the missing one', () => {
  /* The kernel accepts 2 ("individual origins") and does not implement it: it
     silently behaves as the median. The control offers only 0 and 1 for that
     reason, and this pins the fallback so a future 2 cannot arrive unnoticed. */
  assert.equal(EditMode.setPivot(2), 0, 'mode 2 is not offered and not accepted');
  assert.equal(EditMode.setPivot(1), 1);
  assert.equal(EditMode.setPivot(0), 0);
});

test('the display angle decides which near-coplanar edges are drawn', () => {
  /* fe_edit_set_display_angle changes the threshold the kernel hides edges by,
     and nothing in the UI reached it. A folded pair of triangles is the case
     that shows the difference: flat enough to be one face at a low angle, a
     real crease at a high one. */
  const folded = new Float32Array([
    -1, 0, 0,
     0, 0, 0,
     1, 0.84, 0,
     0, 0, -1
  ]);
  const idx = new Uint32Array([0, 1, 3, 1, 2, 3]);
  const posPtr = exp.fe_malloc(folded.length * 4);
  new Float32Array(exp.memory.buffer, posPtr, folded.length).set(folded);
  const idxPtr = exp.fe_malloc(idx.length * 4);
  new Uint32Array(exp.memory.buffer, idxPtr, idx.length).set(idx);
  assert.equal(exp.fe_edit_upload(4, posPtr, 2, idxPtr, 0, 0), 1);

  const drawn = (degrees) => {
    exp.fe_edit_set_display_angle(degrees);
    const n = exp.fe_edit_edge_count();
    const p = exp.fe_edit_edge_display_ptr();
    return Array.from(new Uint8Array(exp.memory.buffer, p, n)).filter(Boolean).length;
  };

  const low = drawn(5);
  const high = drawn(90);
  assert.ok(low > high, `a low angle draws the crease (${low}), a high one drops it (${high})`);

  /* And the bridge clamps to the range the kernel takes. */
  assert.equal(EditMode.setDisplayAngle(500), 180);
  assert.equal(EditMode.setDisplayAngle(-20), 0);
  assert.equal(EditMode.setDisplayAngle(34), 34);
  assert.equal(EditMode.state.displayAngle, 34);

  exp.fe_edit_set_display_angle(34);
  EditMode.enter();
});

test('both controls exist in the sheet and are wired to the kernel', () => {
  const html = readFileSync('index.html', 'utf8');
  const bridge = readFileSync('edit-mode.js', 'utf8');
  for (const id of ['edit-pivot', 'edit-display-angle', 'edit-display-angle-out']) {
    assert.ok(html.includes(`id="${id}"`), `#${id} missing from the sheet`);
  }
  /* Two pivot options, and the one that does nothing is not one of them. */
  const select = html.slice(html.indexOf('id="edit-pivot"'));
  const options = select.slice(0, select.indexOf('</select>'));
  assert.equal((options.match(/<option/g) || []).length, 2);
  assert.match(options, /value="0"/);
  assert.match(options, /value="1"/);
  assert.ok(!/value="2"/.test(options), 'the unimplemented mode is not offered');

  assert.match(bridge, /fe_edit_set_pivot\(/);
  assert.match(bridge, /fe_edit_set_display_angle\(/);
  /* Applied on entry, so a session does not depend on the user touching them. */
  assert.match(bridge, /applyPivot\(\);[\s\S]{0,40}applyDisplayAngle\(\);/);
});

/* The report that started this: "every tool is broken and overlapping, the
   panel cannot be adjusted, and there is no order to the tools". The panel's
   rows were squeezed into each other because the rule that was supposed to
   prevent it named an id the element does not have. */
test('the sheet is laid out so nothing overlaps and the panel can be resized', () => {
  const html = readFileSync('index.html', 'utf8');

  /* The dead selector, and the class that replaced it. */
  assert.ok(!html.includes('#edit-sheet-head {'), 'the id-based selector must not come back: no element has that id');
  assert.ok(html.includes('<nav class="edit-sheet-head" id="edit-category-bar"'), 'the head is a class, so its rules must be too');

  /* No child of the sheet may be compressed. Every row keeps its height and the
     body scrolls instead. */
  const sheetCss = html.slice(html.indexOf('#edit-sheet {'), html.indexOf('.edit-sheet-row {'));
  assert.match(sheetCss, /#edit-sheet > \* \{ flex: none; \}/, 'rows may not be squeezed into each other');
  assert.match(sheetCss, /#edit-sheet > #edit-sheet-body \{ flex: 1 1 auto; \}/, 'except the one that takes the leftover height');

  /* The grip has a real range: up to the ceiling and down to a floor. A drag
     that could only ever go up is the "cannot adjust the panel" complaint. */
  const grip = html.slice(html.indexOf('FE-SHEET-GRIP'));
  assert.match(grip, /function floorFor/, 'the handle needs a floor to pull down to');
  assert.match(grip, /const floor = floorFor\(drag\.sheet, drag\.natural\);/, 'and the drag must use it');
  assert.match(grip, /SHEET_CEILING = \{ 'edit-sheet': 0\.62 \}/, 'the ceiling matches the stylesheet');
  /* It is raised above the resting height, or the handle has nowhere to travel. */
  assert.match(grip, /Math\.max\(Math\.round\(viewHeight\(\) \* cap\), natural \+ 90\)/);
});

test('the settings rows follow the tool instead of sitting there for every tool', () => {
  const bridge = readFileSync('edit-mode.js', 'utf8');
  /* Fill and Delete have no axis and no pivot; a row that changes nothing for
     them is the "UI sits there for no reason" part of the report. */
  assert.match(bridge, /const AXIS_TOOLS = new Set\(\[[^\]]*'move'[^\]]*\]\)/);
  assert.match(bridge, /axisRow\.hidden = !AXIS_TOOLS\.has\(state\.tool\)/);
  assert.match(bridge, /pivotRow\.hidden = state\.category !== 'transform'/);
});

test('the tool rows are ordered in groups, and every tool still renders', () => {
  const bridge = readFileSync('edit-mode.js', 'utf8');

  /* Every tool that exists must appear in some group, and every id in a group
     must be a real tool - a typo would silently sort a tool to the end. */
  const toolsBlock = bridge.slice(bridge.indexOf('const TOOLS = ['), bridge.indexOf('const BY_ID'));
  const ids = [...toolsBlock.matchAll(/\{ id: '([a-z]+)'/g)].map((m) => m[1]);
  const groupsBlock = bridge.slice(bridge.indexOf('const TOOL_GROUPS'), bridge.indexOf('const state = {'));
  const grouped = [...groupsBlock.matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  const ungrouped = ids.filter((id) => !grouped.includes(id));
  assert.deepEqual(ungrouped, [], `these tools have no group and would sort to the end: ${ungrouped}`);
  const ghosts = grouped.filter((id) => !ids.includes(id));
  assert.deepEqual(ghosts, [], `the groups name tools that do not exist: ${ghosts}`);

  /* And the divider is a hairline, not a tool. */
  assert.match(bridge, /edit-tool-sep/, 'groups are separated visually');
  const html = readFileSync('index.html', 'utf8');
  /* In a grid a 1px-wide flex item would be a cell, so the separator spans the
     row and draws a line across it. */
  assert.match(html, /\.edit-tool-sep \{[^}]*grid-column: 1 \/ -1/, 'the separator spans the row');
  assert.match(html, /\.edit-tool-sep \{[^}]*height: 1px/, 'and it is a hairline');
});

/* Screenshot two: the pivot and edge-angle row was still on screen with the
   Select tool chosen. The bridge hid it correctly - the stylesheet undid it.
   `#edit-pivot-row { display: grid }` is an id selector and outranks
   `.edit-sheet-row[hidden] { display: none }`, so the row could never be hidden
   at all. Any id that sets `display` needs its own [hidden] rule. */
test('a row whose id sets display can still be hidden', () => {
  const html = readFileSync('index.html', 'utf8');

  /* Every row the bridge can hide, and whether its id-based display rule is
     overridden for the hidden state. A row that is never hidden - the body, the
     tool grid - needs no such rule. */
  const bridge = readFileSync('edit-mode.js', 'utf8');
  /* `const row = byId('edit-x-row'); if (row) row.hidden = ...` */
  const hiddenIds = [...bridge.matchAll(/byId\('(edit-[a-z-]+)'\)[\s\S]{0,80}?\.hidden\s*=/g)].map((m) => m[1]);
  assert.ok(hiddenIds.includes('edit-pivot-row'), 'the pivot row is one the bridge hides');
  for (const id of [...new Set(hiddenIds)]) {
    const setsDisplay = new RegExp(`#${id}\\s*\\{[^}]*display\\s*:`).test(html);
    if (!setsDisplay) continue;
    assert.ok(
      new RegExp(`#${id}\\[hidden\\]\\s*\\{\\s*display:\\s*none`).test(html),
      `#${id} sets display but has no [hidden] rule, so the bridge cannot hide it`
    );
  }

  /* And it is the row the bridge actually hides, for the tool it chooses. */
  assert.match(bridge, /pivotRow\.hidden = state\.category !== 'transform'/);
});

/* Screenshot three: the Vertices / Edges / Faces row was crushed under the tool
   grid with its labels sliced, so the one control that decides what a selection
   takes was unreachable. */
test('the body cannot squash its rows, including the one that scrolls sideways', () => {
  const html = readFileSync('index.html', 'utf8');
  const bodyCss = html.slice(html.indexOf('#edit-sheet-body {'), html.indexOf('#edit-sheet-tools {'));
  assert.match(bodyCss, /display: flex/, 'the body is a column');
  assert.match(bodyCss, /#edit-sheet-body > \* \{ flex: none; \}/,
    'its rows may not be squeezed');
  /* The reason it matters here and not on the sheet: a flex item with its own
     overflow gets an automatic minimum size of zero, so the mode row - which
     has overflow-x: auto - shrinks to nothing and its buttons spill over. */
  const modeCss = html.slice(html.indexOf('.edit-mode-row {'), html.indexOf('.edit-mode-hint {'));
  assert.match(modeCss, /overflow-x: auto/, 'the mode row is one of those items');
  assert.match(modeCss, /\.edit-mode-row \.tool \{ flex: none/, 'and its own buttons do not shrink either');

  /* The row is a direct child of the body, so the rule reaches it. */
  const body = html.slice(html.indexOf('<div id="edit-sheet-body">'), html.indexOf('<p class="edit-hint"'));
  assert.match(body, /<div class="edit-mode-row" id="edit-mode-row"/, 'the mode row lives in the body');
});

test('changing category forgets the tool that belonged to the old one', () => {
  const bridge = readFileSync('edit-mode.js', 'utf8');
  const handler = bridge.slice(bridge.indexOf('state.category = id;') - 500, bridge.indexOf('state.category = id;') + 200);
  /* Sphere's Factor slider and the proportional row followed Select into
     view because `state.tool` still named a tool from Transform. */
  assert.match(handler, /state\.tool = null;[\s\S]{0,120}state\.category = id;/,
    'the tool is cleared before the new category is rendered');
  /* And nothing downstream assumes it is a tool that exists. */
  assert.match(bridge, /const tool = BY_ID\.get\(state\.tool\);/, 'the lookup is a Map.get, which tolerates null');
});
