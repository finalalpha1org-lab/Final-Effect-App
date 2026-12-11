import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* Feature 3 of the Workspace: the Camera panel. It is a lot of controls over
   one camera, so the tests drive the functions the panel calls rather than the
   markup, with a fake camera and a fake DOM. Every failure below was a real one
   in the panel: three controls writing the same property, sliders that showed
   numbers the camera did not have, and a stabilization switch that did not
   switch anything off. */

const html = readFileSync('index.html', 'utf8');

/* Pull one top-level function out of index.html by name, braces matched. */
function extract(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} must exist in index.html`);
  let depth = 0, i = html.indexOf('{', start);
  const from = i;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') { depth--; if (depth === 0) break; }
  }
  return html.slice(start, i + 1);
}

function makeVector(x = 0, y = 0, z = 0) {
  return {
    x, y, z, isVector3: true,
    set(a, b, c) { this.x = a; this.y = b; this.z = c; return this; },
    copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; },
    clone() { return makeVector(this.x, this.y, this.z); },
    addScaledVector(v, s) { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; },
    distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
  };
}

function harness({ elements = {}, camera = {}, eng = {}, globalSettings = {} } = {}) {
  const dom = new Map(Object.entries(elements).map(([id, value]) => [id, value]));
  const document = {
    activeElement: null,
    getElementById: (id) => {
      const entry = dom.get(id);
      if (entry === undefined || entry === null) return null;
      return entry;
    }
  };
  const ctx = vm.createContext({
    document,
    window: { getActiveObjectMesh: () => eng.activeMesh || null },
    Math, Number, String, Array, Object, JSON, console, parseFloat, parseInt, Infinity,
    THREE: { Vector3: function (x, y, z) { return makeVector(x, y, z); }, MathUtils: { degToRad: (d) => d * Math.PI / 180, radToDeg: (r) => r * 180 / Math.PI } },
    GLOBAL_SETTINGS: { sensitivity: 1, ...globalSettings },
    FE: { engines: { core: eng } },
    timelineConfig: {},
    updateCameraFrame: () => { ctx.__frames = (ctx.__frames || 0) + 1; },
    out: () => null
  });
  ctx.__elements = dom;
  const stabDefaults = html.slice(html.indexOf('const CAMERA_STAB_DEFAULTS'), html.indexOf('\n', html.indexOf('const CAMERA_STAB_DEFAULTS')));
  const code = [
    stabDefaults,
    'let isTransformSliderInteracting = false;',
    'const cameraDisplayFov = (c) => (c && c.isPerspectiveCamera && Number.isFinite(c.fov)) ? c.fov : (Number(c && c.userData && c.userData.displayFov) || 39.6);',
    extract('cameraSensorCrop'), extract('cameraZoomSetting'), extract('applyCameraZoom'),
    extract('setCameraZoom'), extract('setCameraSensorCrop'),
    extract('applyCameraStabilization'), extract('syncCameraPanelLabel'),
    extract('getConfiguredCameraFocusTarget'), extract('syncCameraSlidersFromScene')
  ].join('\n\n');
  vm.runInContext(code, ctx);
  return { ctx, camera, eng, dom };
}

function makeCamera(extra = {}) {
  const camera = {
    userData: {},
    zoom: 1,
    aspect: 16 / 9,
    isPerspectiveCamera: true,
    position: makeVector(-4.5, 3.5, 4.5),
    rotation: { x: 0, y: 0, z: 0 },
    updateProjectionMatrix() { camera.__updated = (camera.__updated || 0) + 1; },
    getWorldDirection(v) { return v.set(0, 0, -1); },
    updateMatrixWorld() {},
    ...extra
  };
  return camera;
}

test('the sensor, the crop preset and zoom no longer overwrite each other', () => {
  const camera = makeCamera();
  const { ctx } = harness({ camera, eng: { sceneCamera: camera } });

  ctx.setCameraZoom(camera, 2);
  assert.equal(camera.zoom, 2, 'zoom alone is what the slider says');

  /* A smaller sensor sees less of the frame at the same focal length: 1.5x. */
  ctx.setCameraSensorCrop(camera, 1.5);
  assert.equal(camera.zoom, 3, 'the projection is the product of the two');
  assert.equal(ctx.cameraZoomSetting(camera), 2, 'and the zoom the user set is remembered');
  assert.equal(ctx.cameraSensorCrop(camera), 1.5, 'as is the sensor');

  /* Back to full frame: the user's zoom comes back instead of being lost. */
  ctx.setCameraSensorCrop(camera, 1);
  assert.equal(camera.zoom, 2);

  /* Both sliders are clamped to what the camera can hold. */
  ctx.setCameraZoom(camera, 999);
  assert.equal(ctx.cameraZoomSetting(camera), 10);
  ctx.setCameraSensorCrop(camera, 0.01);
  assert.equal(ctx.cameraSensorCrop(camera), 0.5);
  assert.equal(camera.zoom, 5, '10x zoom on a 0.5x sensor');

  /* Every change updates the projection, or the viewport would not move. */
  assert.ok(camera.__updated >= 4, 'the projection matrix is refreshed on every change');
  assert.ok(ctx.__frames >= 4, 'and the camera frame follows it');
});

test('the sliders show what the camera holds, not what was last typed', () => {
  const camera = makeCamera();
  const zoom = { id: 'cam-zoom', value: '1.00' };
  const crop = { id: 'cam-crop', value: '1', options: [{ value: '1' }, { value: '1.5' }, { value: '2' }, { value: '.88' }] };
  const label = { textContent: 'Camera 1' };
  const lens = { id: 'cam-lens-type', value: 'perspective' };
  const { ctx } = harness({
    camera,
    eng: { sceneCamera: camera },
    elements: {
      'cam-zoom': zoom, 'cam-crop': crop, 'camera-selected-label': label, 'cam-lens-type': lens
    }
  });

  ctx.setCameraZoom(camera, 1.75);
  ctx.setCameraSensorCrop(camera, 1.5);
  ctx.syncCameraSlidersFromScene();
  assert.equal(zoom.value, '1.75', 'the zoom slider shows the user\'s zoom, not the projection product');
  assert.equal(crop.value, '1.5', 'the crop preset follows the sensor');
  /* The header shows "Persp." on a phone - the full word was part of what ran
     the row out of width - and keeps "Perspective" in the title attribute. */
  assert.match(label.textContent, /Persp/, 'and the panel says which lens it is editing');
  assert.match(label.title, /Perspective/, 'with the full word kept for a hover');

  /* While the user is dragging a slider, the sync must not fight them. */
  zoom.value = '0.50';
  ctx.document.activeElement = zoom;
  ctx.syncCameraSlidersFromScene();
  assert.equal(zoom.value, '0.50', 'the slider under the finger is left alone');
  ctx.document.activeElement = null;
  ctx.syncCameraSlidersFromScene();
  assert.equal(zoom.value, '1.75', 'and it catches up as soon as the finger lifts');
});

test('stabilization Off puts the camera back and the sliders stay asleep', () => {
  const oc = { dampingFactor: 0.5, rotateSpeed: 3, enableDamping: true };
  const { ctx, dom } = harness({ eng: { oc } });
  dom.set('cam-stab-mode', { value: 'off' });
  dom.set('cam-stab-smooth', { value: '1' });
  dom.set('cam-stab-strength', { value: '1' });

  let state = ctx.applyCameraStabilization({ oc });
  assert.equal(state.mode, 'off');
  assert.equal(oc.dampingFactor, 0.08, 'the viewport default damping is restored');
  assert.equal(oc.rotateSpeed, 1, 'and the sensitivity from the settings, not a stabilization curve');

  dom.set('cam-stab-mode', { value: 'digital' });
  state = ctx.applyCameraStabilization({ oc });
  assert.equal(state.mode, 'digital');
  assert.ok(oc.dampingFactor < 0.08, 'smoothness eases the camera instead of snapping');
  assert.ok(oc.rotateSpeed < 1, 'strength takes speed away in digital mode');

  dom.set('cam-stab-mode', { value: 'optical' });
  ctx.applyCameraStabilization({ oc });
  assert.equal(oc.rotateSpeed, 1, 'optical only steadies the motion, it does not slow the camera');
  assert.ok(oc.dampingFactor < 0.08);

  /* A sensitivity setting is the base every mode returns to. */
  const base = harness({ eng: { oc }, globalSettings: { sensitivity: 0.6 } });
  base.dom.set('cam-stab-mode', { value: 'off' });
  base.ctx.applyCameraStabilization({ oc });
  assert.equal(oc.rotateSpeed, 0.6);
});

test('the focus point the panel asks for is the one autofocus and DoF use', () => {
  const camera = makeCamera();
  const cube = { position: makeVector(1, 2, 3) };
  const activeMesh = { position: makeVector(9, 9, 9) };
  const eng = { sceneCamera: camera, cube, activeMesh };
  const { ctx, dom } = harness({ camera, eng });

  const xyz = (v) => [v.x, v.y, v.z];
  dom.set('cam-focus-point', { value: 'center' });
  assert.deepEqual(xyz(ctx.getConfiguredCameraFocusTarget(eng, camera)), [0, 0, 0]);

  dom.set('cam-focus-point', { value: 'cube' });
  let point = ctx.getConfiguredCameraFocusTarget(eng, camera);
  assert.deepEqual(xyz(point), [1, 2, 3]);

  dom.set('cam-focus-point', { value: 'active' });
  point = ctx.getConfiguredCameraFocusTarget(eng, camera);
  assert.deepEqual(xyz(point), [9, 9, 9], 'the active mesh, not the starter cube');

  /* A scene whose starter cube was deleted still has a focus target. */
  dom.set('cam-focus-point', { value: 'cube' });
  const bare = { sceneCamera: camera };
  point = ctx.getConfiguredCameraFocusTarget(bare, camera);
  assert.ok(point, 'no cube is not a crash');

  /* The per-frame path reuses the caller's vector. */
  const reused = makeVector();
  dom.set('cam-focus-point', { value: 'cube' });
  const returned = ctx.getConfiguredCameraFocusTarget(eng, camera, reused);
  assert.equal(returned, reused, 'autofocus must not allocate a vector per frame');

  /* Camera-forward focus is where the lens is pointed, at the focus distance. */
  dom.set('cam-focus-point', { value: 'camera' });
  dom.set('cam-focus-distance', { value: '10' });
  point = ctx.getConfiguredCameraFocusTarget(eng, camera, makeVector());
  assert.deepEqual(xyz(point), [-4.5, 3.5, -5.5]);
});

test('the panel has no dead controls and no fake effects', () => {
  /* Lens Distortion used to round the canvas corners: a slider that damaged the
     viewport instead of distorting the lens. There is no lens shader in the
     viewport, so the control is gone rather than pretending. */
  assert.ok(!html.includes('id="cam-distortion"'), 'the fake distortion slider must stay gone');
  assert.ok(!html.includes('out-distortion'));
  assert.ok(!/cam-distortion/.test(html));

  /* The Camera dropdown listed one camera and nothing ever read it. */
  assert.ok(!html.includes('id="camera-selector"'), 'a selector nobody reads is not a feature');
  assert.ok(html.includes('id="camera-selected-label"'), 'the header still names the camera');
  assert.ok(html.includes('syncCameraPanelLabel()'), 'and it is kept in step with the lens');

  /* Autofocus may not require the starter cube to still exist. */
  const autofocus = html.slice(html.indexOf("else if (el.id === 'cam-autofocus')"), html.indexOf("else if (el.id === 'cam-focus-peaking')"));
  assert.ok(!/eng\.cube/.test(autofocus), 'autofocus must work in any scene');

  /* The camera frame rate is the project frame rate. */
  const fps = html.slice(html.indexOf("else if (el.id === 'cam-fps')"), html.indexOf("else if (el.id === 'cam-stab-mode')"));
  assert.match(fps, /timelineConfig\.fps = fps/, 'the frame-rate dropdown has to set the timeline rate');

  /* And the stabilization sliders go through the mode switch. */
  const sliders = html.slice(html.indexOf("el.id === 'cam-stab-smooth'"), html.indexOf("el.id === 'cam-stab-smooth'") + 400);
  assert.match(sliders, /applyCameraStabilization\(eng\)/);
  assert.ok(!/dampingFactor = 0\.01/.test(sliders), 'no second, ungated copy of the curve');
});

test('the camera header cannot push its close button off the screen', () => {
  /* The report: on a phone the title, the camera label and the "View as
     Camera" button each claimed their full text width in a flex row, so the
     close button - last item, margin-left:auto - was the one past the right
     edge. A control that cannot be reached is not a styling nit. */
  const head = html.slice(html.indexOf('.camera-sheet-head {'), html.indexOf('.camera-sheet-title {'));
  assert.match(head, /display:\s*grid/, 'the header is a grid, not a flex row holding text that cannot shrink');
  assert.match(head, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/,
    'the actions column is auto and the title column is the one that truncates');
  assert.doesNotMatch(head, /justify-content:\s*space-between/,
    'space-between was what let the last item leave the row');

  const actions = html.slice(html.indexOf('.camera-header-actions {'), html.indexOf('#btn-toggle-camera-view {'));
  assert.match(actions, /flex:\s*none/, 'the action group does not shrink');

  const close = html.slice(html.indexOf('.camera-close {'), html.indexOf('.camera-close:active'));
  assert.match(close, /width:\s*30px/, 'and the close button has a fixed touch target of its own');
  assert.match(close, /min-width:\s*30px/);

  /* The label is what used to take the room, so it must be allowed to shrink. */
  const title = html.slice(html.indexOf('.camera-sheet-title {'), html.indexOf('.camera-header-actions {'));
  assert.match(title, /min-width:\s*0/);
  assert.match(html, /\.camera-sheet-title small \{[^}]*text-overflow:\s*ellipsis/,
    'the camera name truncates instead of pushing');
});

test('Pan and Tilt cannot bank the camera, and a lock cannot fight them', () => {
  /* The scene camera defaulted to XYZ Euler order. Pan writes rotation.y and
     Tilt writes rotation.x, and in XYZ a pitch applied after a yaw banks the
     horizon - the camera leans towards a corner, which is the "it goes wrong,
     it leans to one angle" report. YXZ applies the yaw around the world up axis
     and the pitch inside it, so tilt stays a pitch. */
  assert.match(html, /sceneCamera\.rotation\.order = 'YXZ'/,
    'the scene camera has to use the order a camera wants');
  /* A camera swapped in later (project load) has to keep it. */
  const replace = html.slice(html.indexOf('const replaceSceneCamera ='), html.indexOf('const replaceViewportCamera ='));
  assert.match(replace, /nextCamera\.rotation\.order = 'YXZ'/);

  /* And an aim that runs every frame would overwrite a slider on the next tick,
     so touching Pan/Tilt/Rotation releases it. */
  assert.match(html, /function releaseAimForManualLook\(\)/);
  const pan = html.slice(html.indexOf("else if (el.id === 'cam-pan')"), html.indexOf("else if (el.id === 'cam-tilt')"));
  assert.match(pan, /releaseAimForManualLook\(\);/, 'Pan releases the aim before it writes');
  const tilt = html.slice(html.indexOf("else if (el.id === 'cam-tilt')"), html.indexOf("// 3. Focus"));
  assert.match(tilt, /releaseAimForManualLook\(\);/, 'so does Tilt');
});

test('Autofocus Active Target is a toggle, not a one-way switch', () => {
  /* It set the checkbox true and called triggerAutofocus(), and that was it:
     the camera then followed the focus target every frame for the rest of the
     session. The only way out was a checkbox further up the sheet. */
  const handler = html.slice(html.indexOf('const btnSnapFocus'), html.indexOf('const btnSnapFocus') + 1400);
  assert.match(handler, /const turningOn = !\(afCheck && afCheck\.checked\)/,
    'pressing it again has to turn the aim off');
  assert.match(handler, /setAutofocusTargetButton\(turningOn\)/);
  assert.match(html, /function setAutofocusTargetButton\(active\)/);
  /* The checkbox and the button are the same state. */
  assert.match(html, /setAutofocusTargetButton\(isChecked\)/,
    'the sheet checkbox has to keep the button in step');
  assert.match(html, /id="btn-snap-focus"[^>]*aria-pressed="false"/);
});

test('depth of field is per pixel, and one switch turns it on', () => {
  /* It used to push blur(px) into the canvas element's CSS filter, which has no
     depth information at all: the subject and the background went soft by the
     same amount, so the control either did nothing or made the viewport mushy. */
  const dof = html.slice(html.indexOf('function updateDoFFilter'), html.indexOf('function updateDoFFilter') + 2600);
  assert.doesNotMatch(dof, /filters\.push\(`blur\(/, 'no CSS blur pretending to be depth of field');
  assert.match(dof, /eng\.taa\.setDof\(/, 'the depth pass is what draws it');

  /* Two switches and two selects all had to agree before anything happened. */
  assert.match(dof, /const dofEnabled = document\.getElementById\('cam-dof'\)\?\.checked/);
  assert.ok(!/cam-bokeh-toggle/.test(html), 'the hidden second switch is gone');
  /* The pass has to run when it is the thing drawing DoF, even if TAA is off. */
  assert.match(html, /this\.taa\.ok && \(this\.taa\.enabled \|\| this\.taa\.dofEnabled\)\) this\.taa\.render\(/,
    'the engine picks the pass whenever it draws the depth effect');
});

test('Pan and Tilt orbit the camera, because a written rotation does not survive a frame', () => {
  /* This is the actual bug, and it took three attempts to see it. Writing
     rotation.y / rotation.x looks correct in a unit test - the value is there -
     but OrbitControls.update() re-aims the camera at its target with lookAt on
     every frame, and lookAt rewrites the whole rotation. The slider's value was
     gone before the next frame: the view snapped back and the number jumped.
     Orbiting changes the camera's position on a sphere instead, which is the
     same model OrbitControls keeps, so update() leaves it alone. */
  assert.match(html, /function orbitSceneCameraTo\(eng, yawRad, pitchRad\)/);
  const orbit = html.slice(html.indexOf('function orbitSceneCameraTo'), html.indexOf('function sceneCameraYawPitch'));
  assert.match(orbit, /camera\.position\.set\(/, 'it moves the camera');
  assert.match(orbit, /camera\.lookAt\(target\)/, 'and aims it at the target it orbits');
  assert.match(orbit, /eng\.oc\.update\(\)/, 'and tells the controls, so the next frame agrees');
  assert.ok(!/rotation\.[xyz]\s*=/.test(orbit), 'it must not write the rotation - that is what got wiped');

  const pan = html.slice(html.indexOf("else if (el.id === 'cam-pan')"), html.indexOf("else if (el.id === 'cam-tilt')"));
  assert.match(pan, /orbitSceneCameraTo\(/, 'Pan orbits');
  assert.ok(!/rotation\.y\s*=/.test(pan), 'Pan must not write rotation.y');
  const tilt = html.slice(html.indexOf("else if (el.id === 'cam-tilt')"), html.indexOf('// 3. Focus'));
  assert.match(tilt, /orbitSceneCameraTo\(/, 'Tilt orbits');
  assert.ok(!/rotation\.x\s*=/.test(tilt), 'Tilt must not write rotation.x');

  /* The readback has to come from the position, and be wrapped: the initial
     view sits at pan -135, and atan2 reports it as 225. */
  const sync = html.slice(html.indexOf('function syncCameraSlidersFromScene'), html.indexOf('function getConfiguredCameraFocusTarget'));
  assert.match(sync, /sceneCameraYawPitch\(eng\)/, 'the sliders read the orbit, not the euler');
  assert.match(sync, /% 360 \+ 360\) % 360 - 180/, 'and wrap into -180..180');
  /* Pan covers a full turn: -135 is where the camera starts. */
  assert.match(html, /id="cam-pan" type="range" min="-180" max="180"/,
    'a -90..90 slider cannot even show the starting pan of -135');
});

test('roll is state, because lookAt zeroes rotation.z every frame', () => {
  /* The roll cannot live in the euler and it cannot live in a mount() local
     either - the loop that re-applies it is a method on the engine, and the
     slider that sets it is a module-level handler. It lives on the camera's
     own userData, next to zoom and sensorCrop, which everything can reach. */
  assert.match(html, /userData\.roll/, 'the roll lives on the camera');
  const loop = html.slice(html.indexOf('const roll = Number(this.sceneCamera'), html.indexOf('const roll = Number(this.sceneCamera') + 260);
  assert.match(loop, /rotation\.z = roll/, 'the roll is re-applied after the orbit update');
  assert.ok(!/\.rotateZ\(/.test(loop), 'absolute, because rotateZ accumulates');
  const rz = html.slice(html.indexOf("el.id === 'cam-rot-z'"), html.indexOf("el.id === 'cam-zoom'"));
  assert.match(rz, /c\.userData\.roll = THREE\.MathUtils\.degToRad\(val\)/, 'the slider sets the state');
});
