import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* These run the real code from index.html in a real vm context with the real
   three.js, so an undeclared variable throws here exactly as it threw in the
   browser. This file exists because a shipped build crashed on load with
   "ReferenceError: Can't find variable: sceneCameraRoll" while every syntax
   check, every string assertion and the whole unit suite passed.

   Two lessons are baked into the tests below:
   - Parsing is not scope. `new Function(src)` answers "is this valid JS", not
     "does every name resolve".
   - A write to an undeclared name does not throw; sloppy mode creates a global.
     Only a READ throws. So a test that only exercises the code that writes the
     value can never see this bug - it has to run the code that reads it. */

const html = readFileSync('index.html', 'utf8');

function braceBlock(src, from) {
  let d = 0;
  for (let j = src.indexOf('{', from); j < src.length; j++) {
    if (src[j] === '{') d++;
    else if (src[j] === '}') { d--; if (!d) return src.slice(src.indexOf('{', from), j + 1); }
  }
  throw new Error('unbalanced braces');
}

function threeContext(extra = {}) {
  const context = vm.createContext({ console, ...extra });
  vm.runInContext(readFileSync('vendor/three/three.min.js', 'utf8'), context);
  return context;
}

test('the frame-loop roll re-apply resolves its variables', () => {
  /* The render loop is where the app actually reads the roll. It lives inside
     resume(), so it can close over that method's scope but NOT over a variable
     declared inside mount(). */
  const anchor = 'if (!isTransformSliderInteracting && this.oc && this.oc.enabled';
  const at = html.indexOf(anchor);
  assert.ok(at > 0, 'the frame loop must be findable');
  const stop = html.indexOf('// Dynamic continuous autofocus', at);
  const block = html.slice(at, stop);

  const context = threeContext({ isTransformSliderInteracting: false, isCameraView: false });
  const THREE = context.THREE;
  const camera = new THREE.PerspectiveCamera(39.6, 1, 0.1, 1000);
  camera.position.set(-4.5, 3.5, 4.5);
  camera.rotation.order = 'YXZ';
  const target = new THREE.Vector3(0, 0, 0);
  camera.lookAt(target);
  const eng = {
    oc: { object: camera, target: target.clone(), enabled: true,
          update() { camera.lookAt(this.target); camera.updateMatrixWorld(true); } },
    sceneCamera: camera, sceneCameraTarget: target, transformControls: null
  };

  const run = vm.runInContext(`(function(){ ${block} })`, context);
  camera.userData.roll = THREE.MathUtils.degToRad(20);
  assert.doesNotThrow(() => run.call(eng),
    'a variable the loop reads must be in the loop\'s scope, or the app dies on load');
  assert.ok(Math.abs(camera.rotation.z * 180 / Math.PI - 20) < 1e-6,
    'and the roll is actually re-applied after lookAt zeroed it');
});

test('the slider handler resolves every name it reads', () => {
  /* The handler is a module-level arrow function, so it sees module scope only -
     not mount()'s closure. */
  const at = html.indexOf("document.querySelectorAll('#camera-sheet input[type=range]')");
  assert.ok(at > 0, 'the slider binding must be findable');
  const arrowAt = html.indexOf('el =>', at);
  const outer = braceBlock(html, arrowAt);
  /* outer is `{ el.addEventListener('input', () => { ... }); }` */
  const innerAt = outer.indexOf('=>', outer.indexOf("'input'"));
  const handler = braceBlock(outer, innerAt);

  const context = threeContext();
  const THREE = context.THREE;
  const camera = new THREE.PerspectiveCamera(39.6, 1, 0.1, 1000);
  camera.position.set(-4.5, 3.5, 4.5);
  camera.rotation.order = 'YXZ';
  const target = new THREE.Vector3(0, 0, 0);
  camera.lookAt(target);
  const oc = { object: camera, target: target.clone(), update() { camera.lookAt(this.target); camera.updateMatrixWorld(true); } };
  const eng = { sceneCamera: camera, sceneCameraTarget: target, oc };

  const els = new Map();
  const mkEl = (id) => { const el = { id, value: '0', textContent: '' }; els.set(id, el); return el; };
  const shared = {
    THREE, FE: { engines: { core: eng } },
    document: { getElementById: (id) => els.get(id) || null, activeElement: null },
    out: (id) => els.get('out-' + id) || null,
    isTransformSliderInteracting: false, GLOBAL_SETTINGS: { sensitivity: 1 },
    updateCameraFrame() {}, triggerAutofocus() {}, updateDoFFilter() {},
    releaseAimForManualLook() {}, syncTransformToControls() {}, setCameraZoom() {},
    applyCameraFov() {}, syncCameraPanelLabel() {}, updateWhiteBalance() {}
  };
  Object.assign(context, shared);
  /* The two orbit helpers are module-level siblings of the handler. */
  for (const name of ['orbitSceneCameraTo', 'sceneCameraYawPitch']) {
    const start = html.indexOf(`function ${name}(`);
    const block = braceBlock(html, start);            // starts at the '{'
    const end = html.indexOf('{', start) + block.length;
    vm.runInContext(html.slice(start, end), context);
  }

  const run = vm.runInContext(`(function(el){ ${handler} })`, context);
  for (const [id, value] of [['cam-pan', -38.3], ['cam-tilt', -49.1], ['cam-rot-x', 25], ['cam-rot-y', 40], ['cam-rot-z', 15]]) {
    mkEl(id); mkEl('out-' + id.replace(/^cam-/, ''));
    const el = els.get(id);
    el.value = String(value);
    assert.doesNotThrow(() => run(el), `${id} must resolve every name it reads`);
  }
  assert.ok(Math.abs(camera.rotation.z * 180 / Math.PI - 15) < 1e-6, 'and roll lands where the slider says');
  assert.equal(els.size, 10, 'each slider was exercised');
});

test('a variable declared inside mount() is not read by anything module-level', () => {
  /* Plain string guard, narrow on purpose: if a name is declared with let/const
     inside mount() and read from a module-level function, that is a guaranteed
     ReferenceError. Only names that are not ALSO declared at module scope. */
  const mountAt = html.indexOf('mount({');
  assert.ok(mountAt > 0);
  const mountBody = braceBlock(html, html.indexOf(')', html.indexOf('(', mountAt)) + 1);
  const mountLocals = new Set();
  for (const m of mountBody.matchAll(/\b(?:let|const|var)\s+([^=;\n]+)/g)) {
    for (const part of m[1].split(',')) {
      const id = part.trim().match(/^([A-Za-z_$][\w$]*)/);
      if (id) mountLocals.add(id[1]);
    }
  }
  const moduleLevel = new Set();
  for (const m of html.matchAll(/^(?:let|const|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)) moduleLevel.add(m[1]);

  /* The names the app reads across the mount boundary are the engine's own
     properties. A mount-local with one of these names would shadow them. */
  const readAcrossBoundary = ['sceneCameraRoll'];
  const offenders = readAcrossBoundary.filter((n) => mountLocals.has(n) && !moduleLevel.has(n));
  assert.deepEqual(offenders, [], `declared inside mount() but read outside it: ${offenders.join(', ')}`);
});
