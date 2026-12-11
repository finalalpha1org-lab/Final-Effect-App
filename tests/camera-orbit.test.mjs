import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

/* These run the real orbit maths against the real three.js in the repo. The
   bug this file exists for could not be seen by reading code or by asserting on
   strings: writing rotation.y is a perfectly valid thing to do, and the value
   is correct when it is written. It is the *next frame* that destroys it. */

const ctx = vm.createContext({ console });
ctx.self = ctx; ctx.window = ctx; ctx.globalThis = ctx;
vm.runInContext(fs.readFileSync('vendor/three/three.min.js', 'utf8'), ctx);
const THREE = ctx.THREE;

const html = fs.readFileSync('index.html', 'utf8');
function grab(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} has to exist`);
  let depth = 0;
  for (let j = html.indexOf('{', start); j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') { depth--; if (depth === 0) return html.slice(start, j + 1); }
  }
}
const { orbitSceneCameraTo, sceneCameraYawPitch } = new Function(
  'THREE', `${grab('orbitSceneCameraTo')}\n${grab('sceneCameraYawPitch')}\nreturn { orbitSceneCameraTo, sceneCameraYawPitch };`
)(THREE);

function rig() {
  const camera = new THREE.PerspectiveCamera(39.6, 1, 0.1, 1000);
  camera.position.set(-4.5, 3.5, 4.5);
  camera.rotation.order = 'YXZ';
  const target = new THREE.Vector3(0, 0, 0);
  camera.lookAt(target);
  /* The per-frame call that re-aims the camera - the thing that ate the
     slider's rotation. */
  const oc = { object: camera, target: target.clone(), update() { camera.lookAt(this.target); camera.updateMatrixWorld(true); } };
  return { camera, target, oc, eng: { sceneCamera: camera, sceneCameraTarget: target, oc } };
}

test('an orbit survives the frame update that re-aims the camera', () => {
  const { camera, oc, eng } = rig();
  orbitSceneCameraTo(eng, THREE.MathUtils.degToRad(180 - (-38.3)), 0);
  const before = camera.position.clone();
  oc.update();
  assert.ok(camera.position.distanceTo(before) < 1e-9,
    'OrbitControls.update() must not undo the slider');
});

test('writing the rotation instead is exactly what breaks - the old behaviour', () => {
  /* Kept as evidence: this is what the handlers used to do, and this is why the
     value vanished. If this assertion ever starts failing, the controls model
     has changed and the orbit code should be revisited. */
  const { camera, oc } = rig();
  const start = camera.rotation.y;
  camera.rotation.y = THREE.MathUtils.degToRad(-38.3);
  assert.notEqual(camera.rotation.y, start, 'the write lands');
  oc.update();
  assert.notEqual(camera.rotation.y, THREE.MathUtils.degToRad(-38.3),
    'and is gone after one frame - lookAt rewrites the whole rotation');
});

test('pan turns the camera around the target and tilt raises it', () => {
  const { camera, target, eng } = rig();
  const radius = camera.position.distanceTo(target);
  orbitSceneCameraTo(eng, THREE.MathUtils.degToRad(90), 0);
  assert.ok(Math.abs(camera.position.y) < 1e-6, 'tilt 0 is level with the target');
  assert.ok(Math.abs(camera.position.x - radius) < 1e-6, 'pan 90 puts it on +X');
  assert.ok(Math.abs(camera.position.distanceTo(target) - radius) < 1e-6, 'the radius never changes');

  orbitSceneCameraTo(eng, THREE.MathUtils.degToRad(90), THREE.MathUtils.degToRad(90));
  assert.ok(Math.abs(camera.position.y - radius) < 1e-6, 'tilt 90 is directly overhead');
});

test('the readback is the inverse of the orbit, wrapped into the slider range', () => {
  const { eng } = rig();
  const wrap = (d) => ((d + 180) % 360 + 360) % 360 - 180;
  for (const pan of [-135, -38.3, 0, 45, 179]) {
    for (const tilt of [-49.1, 0, 28.8]) {
      orbitSceneCameraTo(eng, THREE.MathUtils.degToRad(180 - pan), THREE.MathUtils.degToRad(tilt));
      const { yaw, pitch } = sceneCameraYawPitch(eng);
      assert.ok(Math.abs(wrap(180 - THREE.MathUtils.radToDeg(yaw)) - pan) < 1e-6, `pan ${pan} reads back`);
      assert.ok(Math.abs(THREE.MathUtils.radToDeg(pitch) - tilt) < 1e-6, `tilt ${tilt} reads back`);
    }
  }
});

test('roll survives lookAt only because it is re-applied from state', () => {
  const { camera, oc } = rig();
  const roll = THREE.MathUtils.degToRad(15);
  camera.rotateZ(roll);
  assert.ok(Math.abs(camera.rotation.z - roll) < 1e-6, 'the roll is set');
  oc.update();
  assert.ok(Math.abs(camera.rotation.z) < 1e-6, 'and lookAt wipes it');
  camera.rotateZ(roll);
  oc.update();
  assert.ok(Math.abs(camera.rotation.z) < 1e-6, 'which is why the loop re-applies it every frame');
});
