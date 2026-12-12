import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { appPath } from './app-paths.mjs';

/* Annotate drew only on the grid.

   The picker raycast the scene, and when nothing was hit it intersected the
   ground plane at y = 0. That is a reasonable fallback for a tool whose point is
   to mark surfaces, and the wrong one for a tool that claims to draw in 3D
   space: every stroke in empty space was pulled down onto the grid, so free
   space was unreachable no matter where the camera was.

   Blender's annotation tool draws on a plane through a fixed point, square to
   the camera: the stroke goes where the pointer points, at a depth the user
   chose, whether or not there is anything there. These tests run the real
   geometry through real three.js, because the property that matters - that the
   plane is square to the camera and not the ground - is not something a grep
   can see. */

const app = readFileSync(appPath('index.html'), 'utf8');

function grab(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start > 0, `${name} must exist`);
  let depth = 0;
  for (let j = app.indexOf('{', start); j < app.length; j++) {
    if (app[j] === '{') depth++;
    else if (app[j] === '}') { depth--; if (!depth) return app.slice(start, j + 1); }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

const helpers = new Function('THREE', [
  grab('annotationCameraDir'), grab('beginAnnotationPlane'), grab('beginAnnotationDepthPlane')
].join('\n') + '\nreturn { annotationCameraDir, beginAnnotationPlane, beginAnnotationDepthPlane };')(THREE);

function cameraAt(x, y, z, lookAt = [0, 0, 0]) {
  const camera = new THREE.PerspectiveCamera(45, 1.6, 0.1, 1000);
  camera.position.set(x, y, z);
  camera.lookAt(new THREE.Vector3(...lookAt));
  camera.updateMatrixWorld(true);
  return camera;
}

test('the drawing plane is square to the camera, through the anchor', () => {
  const camera = cameraAt(10, 10, 10);
  const anchor = new THREE.Vector3(0, 2, 0);
  const plane = helpers.beginAnnotationPlane({}, camera, anchor);
  const dir = helpers.annotationCameraDir(camera);
  /* A plane whose normal IS the view direction faces the viewer. */
  assert.ok(Math.abs(plane.normal.dot(dir) - 1) < 1e-6, 'the normal has to be the camera forward vector');
  assert.ok(Math.abs(plane.distanceToPoint(anchor)) < 1e-6, 'and the plane has to pass through the anchor');
});

test('a free-space stroke stays off the grid', () => {
  /* The camera looks straight down, which used to make "no surface hit" mean
     "y = 0". On a view plane through y = 2 the same ray lands at y = 2. */
  const camera = cameraAt(0, 10, 0);
  const anchor = new THREE.Vector3(0, 2, 0);
  const plane = helpers.beginAnnotationPlane({}, camera, anchor);
  const ray = new THREE.Raycaster();
  ray.set(new THREE.Vector3(0, 10, 0), new THREE.Vector3(0, -1, 0));
  const hit = new THREE.Vector3();
  assert.ok(ray.ray.intersectPlane(plane, hit), 'the ray must reach the plane');
  assert.ok(Math.abs(hit.y - 2) < 1e-6, `it landed at y=${hit.y}`);
  assert.ok(Math.abs(hit.y) > 1, 'and it is nowhere near the grid');
});

test('every pointer position maps onto that one plane, with no surface under it', () => {
  const camera = cameraAt(8, 6, 8);
  const plane = helpers.beginAnnotationPlane({}, camera, new THREE.Vector3(0, 0, 0));
  const points = [];
  for (const nx of [-0.8, -0.3, 0, 0.4, 0.9]) {
    for (const ny of [-0.7, 0, 0.6]) {
      const ray = new THREE.Raycaster();
      ray.setFromCamera(new THREE.Vector2(nx, ny), camera);
      const p = new THREE.Vector3();
      assert.ok(ray.ray.intersectPlane(plane, p), `pointer ${nx},${ny} has no point on the plane`);
      assert.ok(Math.abs(plane.distanceToPoint(p)) < 1e-6);
      points.push(p);
    }
  }
  const spreadX = Math.max(...points.map(p => p.x)) - Math.min(...points.map(p => p.x));
  const spreadY = Math.max(...points.map(p => p.y)) - Math.min(...points.map(p => p.y));
  const spreadZ = Math.max(...points.map(p => p.z)) - Math.min(...points.map(p => p.z));
  /* Two independent directions, or the "plane" is really a line and strokes
     would collapse into it. */
  const dims = [spreadX, spreadY, spreadZ].sort((a, b) => b - a);
  assert.ok(dims[1] > 0.1, `the points only span one direction: ${dims.map(d => d.toFixed(2))}`);
});

test('the plane is never the ground plane unless the camera is overhead', () => {
  for (const [x, y, z] of [[10, 10, 10], [-7, 3, 2], [0, 2, 12], [4, -6, 4]]) {
    const camera = cameraAt(x, y, z);
    const plane = helpers.beginAnnotationPlane({}, camera, new THREE.Vector3(0, 0, 0));
    const dir = helpers.annotationCameraDir(camera);
    assert.ok(Math.abs(plane.normal.dot(dir) - 1) < 1e-6, `camera at ${x},${y},${z} did not face its plane`);
    /* The old bug in one line: a horizontal plane. Only an overhead camera
       legitimately produces one. */
    if (Math.abs(dir.y) < 0.99) {
      assert.ok(Math.abs(plane.normal.y) < 0.9, `camera at ${x},${y},${z} produced a horizontal plane`);
    }
  }
});

test('the 3D cursor anchors the plane when the scene has one', () => {
  const start = app.indexOf('function annotationAnchorPoint(');
  assert.ok(start > 0);
  const body = app.slice(start, app.indexOf('\n}', start));
  assert.match(body, /eng\?\.cursor3d\?\.position/,
    'Blender anchors annotations to the 3D cursor; a fixed origin cannot be moved');
  assert.match(body, /clone\(\)/, 'the cursor position must not be handed out by reference');
});

test('the plane is chosen once per stroke, not rebuilt while dragging', () => {
  const stroke = app.slice(app.indexOf('function pick3DAnnotationPoint('), app.indexOf('function previewAnnotationPoint('));
  assert.match(stroke, /if \(start\)/, 'only pointerdown may choose the plane');
  assert.match(stroke, /annoStrokePlane = mode === 'depth'/, 'the stroke owns its plane');
  /* And an open stroke never re-reads the mode: switching the dropdown mid-drag
     must not bend the rest of a line drawn at another depth. */
  assert.match(stroke, /if \(!start && annoStrokePlane\)/,
    'once a stroke is open its plane is the stroke\'s, whatever the panel now says');
  const finish = app.slice(app.indexOf('function finishAnnotationStroke('));
  assert.match(finish.slice(0, 400), /annoStrokePlane = null/, 'and it is released when the stroke ends');
});

test('the reticle previews without disturbing an open stroke', () => {
  const body = app.slice(app.indexOf('function previewAnnotationPoint('), app.indexOf('function updateAnnotationReticle('));
  assert.ok(!/pick3DAnnotationPoint\(/.test(body),
    'previewing must not open a stroke or rebuild the plane under the finger');
  assert.match(app, /sphere|SphereGeometry/, 'a dot at the stroke point is the only feedback free space gives');
});

test('the Space control exists, and its three modes are all reachable', () => {
  const select = app.slice(app.indexOf('id="anno-space-mode"'), app.indexOf('</select>', app.indexOf('id="anno-space-mode"')));
  for (const value of ['view', 'surface', 'depth']) {
    assert.match(select, new RegExp(`value="${value}"`), `${value} must be selectable`);
  }
  assert.match(select, /value="view" selected/, 'free space is the Blender behaviour, so it is the default');
  const setter = app.slice(app.indexOf('function setAnnotationSpaceMode('));
  assert.match(setter.slice(0, 600), /annoStrokePlane = null/, 'changing the space must not reuse the old plane');
  assert.match(setter.slice(0, 800), /ANNO_SPACE_NOTES/, 'each mode says what it does');
});

test('surface snap still reaches the grid, and only in that mode', () => {
  const body = app.slice(app.indexOf('function pick3DAnnotationSurface('), app.indexOf('function pick3DAnnotationPoint('));
  assert.match(body, /intersectPlane\(ground, point\)/, 'the grid must still be reachable');
  const point = app.slice(app.indexOf('function pick3DAnnotationPoint('), app.indexOf('function previewAnnotationPoint('));
  assert.match(point, /if \(mode === 'surface'\) return pick\.surface;/,
    'the grid fallback must only apply when the user asked for surface snapping');
});


test('depth mode hangs the stroke at the depth that was touched', () => {
  /* The third mode: a plane through whatever was under the finger, square to
     the camera. It stops a stroke from jumping forward to the camera and from
     falling back onto the grid - it keeps the depth the user aimed at. */
  const camera = cameraAt(0, 5, 10);
  const touched = new THREE.Vector3(0.5, 0.2, 1.0);
  const plane = helpers.beginAnnotationDepthPlane({}, camera, touched);
  assert.ok(Math.abs(plane.distanceToPoint(touched)) < 1e-6, 'the plane passes through the touched point');

  const dir = helpers.annotationCameraDir(camera);
  assert.ok(Math.abs(plane.normal.dot(dir) - 1) < 1e-6, 'and it faces the camera');

  /* Every point of the stroke belongs to that one plane. Coplanarity, not
     equal distance: equal distance from a perspective camera would be a
     sphere, which is not what a drawing plane is. */
  for (const nx of [-0.5, 0, 0.5]) {
    for (const ny of [-0.4, 0.4]) {
      const ray = new THREE.Raycaster();
      ray.setFromCamera(new THREE.Vector2(nx, ny), camera);
      const p = new THREE.Vector3();
      assert.ok(ray.ray.intersectPlane(plane, p));
      assert.ok(Math.abs(plane.distanceToPoint(p)) < 1e-6, 'the stroke left the depth plane');
    }
  }
});

test('a touch with nothing under it still gets a depth to draw at', () => {
  /* Beginning a depth plane with no surface falls back to the cursor anchor
     rather than failing: an empty part of the viewport is still somewhere the
     user can draw. */
  const start = app.indexOf('function beginAnnotationDepthPlane(');
  const body = app.slice(start, app.indexOf('\n}', start));
  assert.match(body, /point \|\| annotationAnchorPoint/, 'a miss falls back to the anchor, it does not abort');
});

test('annotations and the reticle never reach an export', async () => {
  /* Strokes are world-space meshes living in the scene, so they were being
     baked into the GLB, the Cycles upload and the Filament preview along with
     the model. The reticle makes that worse: a dot that only means "your stroke
     starts here" has no business in an exported file. */
  const src = readFileSync(appPath('workspace-export.js'), 'utf8');
  const sandbox = {};
  new Function('globalThis', src)(sandbox);
  const W = sandbox.FEWorkspaceExport;

  const scene = new THREE.Scene();
  const model = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  model.name = 'Model';
  scene.add(model);

  const group = new THREE.Group();
  group.userData.isAnnotation = true;
  scene.add(group);
  const stroke = new THREE.Mesh(
    new THREE.TubeGeometry(new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0, 0), new THREE.Vector3(1, 1, 1),
    ]), 8, 0.02, 5, false), new THREE.MeshBasicMaterial());
  stroke.name = '3D Annotation Stroke';
  stroke.userData.isAnnotation = true;
  group.add(stroke);
  const reticle = new THREE.Mesh(new THREE.SphereGeometry(0.01, 8, 6), new THREE.MeshBasicMaterial());
  reticle.name = 'Annotation Reticle';
  reticle.userData.isAnnotation = true;
  reticle.userData.isHelper = true;
  group.add(reticle);

  const result = W.collect(scene, { triangleBudget: 900000 });
  assert.deepEqual(result.meshes.map((m) => m.name), ['Model'], 'only the model belongs in the file');
});
