import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* Touch navigation of the viewport did not work at all, on any phone.

   The vendored OrbitControls binds pointer listeners, and its pointer handlers
   only had `case 'mouse'` and `case 'pen'` - the touch branch was a literal
   `// TODO touch`. Worse, the code that attaches the pointermove/pointerup
   listeners lived inside onMouseDown, so even after a touch set the state
   nothing was ever told the finger had moved.

   These tests drive the real OrbitControls with real PointerEvents. They would
   have caught it: the first one asserts a finger changes the camera, and the
   old code moved it by exactly zero. */

const THREE_SRC = readFileSync('vendor/three/three.min.js', 'utf8');
const CONTROLS_SRC = readFileSync('vendor/three/OrbitControls.js', 'utf8');

/* OrbitControls binds pointermove/pointerup to domElement.ownerDocument, so the
   fake document has to record listeners or the drag is invisible to the test. */
function orbitRig() {
  const docListeners = {};
  const doc = {
    addEventListener: (t, f) => { (docListeners[t] ||= []).push(f); },
    removeEventListener: (t, f) => {
      const list = docListeners[t];
      if (list) docListeners[t] = list.filter((x) => x !== f);
    },
    createElement: () => ({ style: {} }),
    documentElement: { style: {} }
  };
  const context = vm.createContext({ console, document: doc, navigator: { userAgent: 'node' } });
  context.self = context;
  context.window = context;
  context.globalThis = context;
  context.window.document = doc;
  vm.runInContext(THREE_SRC, context);
  vm.runInContext(CONTROLS_SRC, context);
  const THREE = context.THREE;

  const elementListeners = {};
  const canvas = {
    addEventListener: (t, f) => { (elementListeners[t] ||= []).push(f); },
    removeEventListener: () => {},
    setPointerCapture() {}, releasePointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    clientWidth: 800, clientHeight: 600,
    style: {}, ownerDocument: doc, focus() {}
  };

  const camera = new THREE.PerspectiveCamera(60, 800 / 600, 0.1, 1000);
  camera.position.set(7, 6, 9);
  const controls = new THREE.OrbitControls(camera, canvas);
  controls.enableDamping = false;
  controls.target.set(0, 0, 0);
  controls.update();

  const fire = (list, e) => { for (const f of list || []) f(e); };
  const pointer = (extra) => ({
    pointerType: 'touch', button: 0, buttons: 1, type: 'pointerdown',
    preventDefault() {}, stopPropagation() {}, ...extra
  });
  return {
    THREE, canvas, camera, controls, pointer, fire, docListeners, elementListeners,
    down: (o) => fire(elementListeners.pointerdown, pointer(o)),
    move: (o) => fire(docListeners.pointermove, pointer({ type: 'pointermove', ...o })),
    up: (o) => fire(docListeners.pointerup, pointer({ type: 'pointerup', ...o }))
  };
}

test('a finger drag orbits the camera', () => {
  const r = orbitRig();
  const before = r.camera.position.clone();
  r.down({ pointerId: 1, clientX: 400, clientY: 300, pageX: 400, pageY: 300 });
  r.move({ pointerId: 1, clientX: 520, clientY: 340, pageX: 520, pageY: 340 });
  r.controls.update();
  assert.ok(r.camera.position.distanceTo(before) > 0.1,
    'a touch drag has to move the camera, or the viewport is unusable on a phone');
});

test('a two-finger pinch changes the distance', () => {
  const r = orbitRig();
  const d0 = r.camera.position.distanceTo(r.controls.target);
  r.down({ pointerId: 1, clientX: 300, clientY: 300, pageX: 300, pageY: 300 });
  r.down({ pointerId: 2, clientX: 500, clientY: 300, pageX: 500, pageY: 300 });
  r.move({ pointerId: 2, clientX: 600, clientY: 300, pageX: 600, pageY: 300 });
  r.controls.update();
  const d1 = r.camera.position.distanceTo(r.controls.target);
  assert.ok(Math.abs(d1 - d0) > 0.05, 'a pinch has to zoom');
});

test('the drag is proportional to the finger, not a snap', () => {
  const travel = (px) => {
    const r = orbitRig();
    const before = r.camera.position.clone();
    r.down({ pointerId: 1, clientX: 400, clientY: 300, pageX: 400, pageY: 300 });
    r.move({ pointerId: 1, clientX: 400 + px, clientY: 300, pageX: 400 + px, pageY: 300 });
    r.controls.update();
    return r.camera.position.distanceTo(before);
  };
  const small = travel(20);
  const large = travel(80);
  assert.ok(small > 0.01, 'a small drag still moves');
  assert.ok(large > small * 2, 'a longer drag moves further - no fixed jump per event');
});

test('lifting one finger of a pinch keeps the other finger working', () => {
  const r = orbitRig();
  r.down({ pointerId: 1, clientX: 300, clientY: 300, pageX: 300, pageY: 300 });
  r.down({ pointerId: 2, clientX: 500, clientY: 300, pageX: 500, pageY: 300 });
  r.move({ pointerId: 2, clientX: 560, clientY: 300, pageX: 560, pageY: 300 });
  r.up({ pointerId: 1, clientX: 300, clientY: 300, pageX: 300, pageY: 300 });
  const before = r.camera.position.clone();
  r.move({ pointerId: 2, clientX: 620, clientY: 300, pageX: 620, pageY: 300 });
  r.controls.update();
  assert.ok(r.camera.position.distanceTo(before) > 0.01,
    'the finger that is still down must keep panning or rotating');
});

test('the last finger up releases the document listeners', () => {
  const r = orbitRig();
  r.down({ pointerId: 1, clientX: 400, clientY: 300, pageX: 400, pageY: 300 });
  assert.ok((r.docListeners.pointermove || []).length > 0, 'the drag attached its listeners');
  r.up({ pointerId: 1, clientX: 400, clientY: 300, pageX: 400, pageY: 300 });
  assert.equal((r.docListeners.pointermove || []).length, 0,
    'a finished gesture must not leave a listener behind, or every later drag stacks up');
  assert.equal((r.docListeners.pointerup || []).length, 0);
});

test('a mouse drag still works, so the fix did not cost the desktop', () => {
  const r = orbitRig();
  const before = r.camera.position.clone();
  const mouse = (extra) => ({ pointerType: 'mouse', button: 0, buttons: 1,
    preventDefault() {}, stopPropagation() {}, ...extra });
  r.fire(r.elementListeners.pointerdown, mouse({ type: 'pointerdown', pointerId: 1, clientX: 400, clientY: 300 }));
  r.fire(r.docListeners.pointermove, mouse({ type: 'pointermove', pointerId: 1, clientX: 500, clientY: 340 }));
  r.controls.update();
  assert.ok(r.camera.position.distanceTo(before) > 0.1, 'the mouse path is unchanged');
});
