import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { appPath } from './app-paths.mjs';

const app = readFileSync(appPath('index.html'), 'utf8');
const simulation = readFileSync(appPath('simulationCore.js'), 'utf8');

test('Object tools wait for an explicit choice instead of opening Move automatically', () => {
  const start=app.indexOf('function renderObjectTools()'),end=app.indexOf('window.renderObjectTools',start);
  assert.ok(start>=0&&end>start);
  const body=app.slice(start,end);
  assert.ok(body.includes('closeAllFloatingPanels()'));
  /* The Move button may exist as a menu entry (a quoted action string), but
     building the menu must not *call* it. */
  assert.ok(!/openFloatingPanel\(['"]move['"]\)\s*;/.test(body),'the menu may list Move, but entry must not open it');
  assert.match(body, /choose one/,'the user is told to pick a tool instead of getting one chosen for them');
  /* Edit Mode is a real mode with its own toolbar; it must not be reached by
     swapping the object toolbar for a list of transform buttons. */
  assert.ok(!app.includes('function renderSubToolbar()'));
  /* The mode is entered through the bridge, and the shell now handles the two
     ways that can fail instead of swallowing them. */
  assert.ok(app.includes("const bridge = window.FEEditMode"), 'Edit Mode must be reached through its own bridge');
  assert.ok(app.includes("if (!bridge || typeof bridge.enter !== 'function')"), 'a missing bridge is reported, not ignored');
  assert.ok(app.includes('if (bridge.enter() === false)'), 'a refused entry puts the dropdown back');
});

test('Annotate creates world-space 3D lines and is bounded to the actual viewport', () => {
  /* The stroke pipeline, from the surface pick through the line it creates.
     The picker used to do both jobs - raycast the scene, then fall back to the
     ground plane - so the grid fallback lived in this body. It has moved into
     pick3DAnnotationSurface, which is only consulted for surface snapping;
     pick3DAnnotationPoint now decides between a surface and a view plane. */
  const start=app.indexOf('function pick3DAnnotationSurface');
  /* The whole stroke pipeline: the surface pick, the view-plane picker, the
     reticle, the line builder and the tube it becomes. */
  const end=app.indexOf('function toggleAnnotationDraw',start);
  assert.ok(start>=0&&end>start);
  const body=app.slice(start,end);
  /* The core engine exposes its renderer as `r`; there is no `renderer` key.
     The old assertion pinned the wrong name, so the test passed while the tool
     returned null on its second line and every stroke was discarded. */
  assert.ok(body.includes('const renderer = eng?.r || eng?.renderer;'),
    'the annotation picker must read the renderer name the engine actually exposes');
  assert.ok(body.includes('const rendererCanvas = renderer?.domElement;'));
  assert.ok(!body.includes('eng?.renderer?.domElement'),
    'reading only `renderer` is the bug: the engine has `r`');
  assert.ok(/new THREE\.Raycaster\(\)/.test(body));
  assert.ok(/new THREE\.Line\(/.test(body));
  assert.ok(/new THREE\.TubeGeometry\(curve,segments,radius,5,false\)/.test(body),'finished strokes should become thick world-space meshes');
  assert.ok(/Number\(getScreenElement\('#anno-size'\)/.test(body),'the stroke-width control should affect 3D annotation');
  assert.ok(/userData\.isAnnotation\s*=\s*true/.test(body));
  assert.ok(/intersectPlane\(ground, point\)/.test(body),'the grid is still reachable as a surface');
  /* And it is only reachable there: a stroke in free space must not be pulled
     onto the grid, which is what "my strokes only draw on the grid" was. */
  const pointPicker=app.slice(app.indexOf('function pick3DAnnotationPoint'),app.indexOf('function previewAnnotationPoint'));
  assert.ok(/if \(mode === 'surface'\) return pick\.surface;/.test(pointPicker),
    'the grid fallback only applies when surface snapping is chosen');
  const viewport=app.indexOf('<div class="viewport">'),annotation=app.indexOf('<canvas id="annotation-canvas"'),layer=app.indexOf('<div class="layer-bar">');
  assert.ok(viewport>=0&&annotation>viewport&&layer>annotation,'annotation input canvas must stay inside the 3D viewport');
});

test('Light selection rings are absent, light picking remains virtual, and helper geometry never casts/receives shadows', () => {
  assert.ok(!/new THREE\.SphereGeometry\(0\.56, 16, 12\)/.test(app));
  assert.ok(!/Light Selection Sphere|new THREE\.RingGeometry\(0\.26, 0\.38, 32\)/.test(app));
  assert.ok(/group\.raycast\s*=\s*function\(raycaster, intersections\)/.test(app));
  assert.ok(/group\.traverse\(object => \{\s*if \(!object\.isLight\) \{\s*object\.castShadow = false;\s*object\.receiveShadow = false;/.test(app));
  assert.ok(/group\.traverse\(node => \{ node\.castShadow = false; node\.receiveShadow = false; \}\)/.test(app));
});

test('workspace shading modes are reversible, preserve original materials, and work without the default Cube',()=>{
  const start=app.indexOf('function applyShadingMode('),end=app.indexOf('/* Shading mode handler */',start),mode=app.slice(start,end);
  assert.ok(start>=0&&end>start);
  assert.doesNotMatch(mode,/if\s*\(!eng\s*\|\|\s*!eng\.cube\)\s*return/,'shading should still work when the Cube is deleted');
  assert.ok(mode.includes('restoreShadingModeOverrides()'),'leaving a shading mode must restore its temporary display overrides');
  const materialStart=mode.indexOf("} else if (shading === 'material') {"),renderStart=mode.indexOf("} else if (shading === 'rendered') {",materialStart);
  assert.ok(materialStart>=0&&renderStart>materialStart);
  assert.doesNotMatch(mode.slice(materialStart,renderStart),/color\.set\(0x6366f1\)|roughness\s*=\s*0\.35|metalness\s*=\s*0\.25|emissive\?\.setHex\(0x000000\)/,'Material Preview must use authored colors and PBR values');
  assert.doesNotMatch(mode.slice(renderStart),/color\.set\(0x6366f1\)|roughness\s*=\s*0\.35|metalness\s*=\s*0\.2|emissive\?\.setHex\(0x000000\)/,'Rendered mode must not repaint user materials');
  assert.ok(mode.includes('applyShadingRuntimeMode(shading,eng,activeLight)'),'light and shadow visibility must be restored when exiting Solid/Wireframe');
});

test('shading-mode material and shadow overrides restore authored state exactly',()=>{
  const start=app.indexOf('const shadingMaterialOverrides=new Map()'),end=app.indexOf('function applyShadingWorldEnvironment',start);
  assert.ok(start>=0&&end>start);
  class Color{constructor(value){this.value=value}clone(){return new Color(this.value)}copy(other){this.value=other.value;return this}set(value){this.value=value;return this}setHex(value){this.value=value;return this}}
  const context={};
  vm.runInNewContext(app.slice(start,end)+';this.apply=applyShadingMaterialOverride;this.applyMesh=applyShadingMeshOverride;this.restore=restoreShadingModeOverrides;',context);
  const material={color:new Color(0xff8844),emissive:new Color(0x123456),wireframe:false,side:0,roughness:.42,metalness:.17,emissiveIntensity:.3,needsUpdate:false};
  const mesh={castShadow:false,receiveShadow:false};
  context.apply(material,{color:0x82899d,wireframe:true,side:2,roughness:.65,metalness:0,emissive:0});
  context.applyMesh(mesh,{castShadow:true,receiveShadow:true});
  assert.equal(material.color.value,0x82899d);assert.equal(material.wireframe,true);assert.equal(mesh.castShadow,true);
  context.restore();
  assert.equal(material.color.value,0xff8844);assert.equal(material.emissive.value,0x123456);assert.equal(material.wireframe,false);assert.equal(material.side,0);assert.equal(material.roughness,.42);assert.equal(material.metalness,.17);assert.equal(material.emissiveIntensity,.3);assert.equal(mesh.castShadow,false);assert.equal(mesh.receiveShadow,false);
});

test('default workspace remains a Cube and Material/Rendered modes retain its real shadow behavior', () => {
  const start=app.indexOf('// Default Cube at [0, 0, 0]'),end=app.indexOf('// Initial lookAt [0, 0, 0]',start);
  assert.ok(start>=0&&end>start);
  const setup=app.slice(start,end);
  assert.match(setup,/new THREE\.BoxGeometry\(1\.4,\s*1\.4,\s*1\.4\)/);
  assert.match(setup,/cube\.name\s*=\s*'Cube'/);
  assert.match(app,/id="chip-cube"[^>]*>Cube<\/button>/);
  const materialStart=app.indexOf("} else if (shading === 'material') {"),renderStart=app.indexOf("} else if (shading === 'rendered') {",materialStart),renderEnd=app.indexOf("if (activeLight?.isSpotLight) updateSpotHelper();",renderStart);
  assert.ok(materialStart>=0&&renderStart>materialStart&&renderEnd>renderStart);
  assert.match(app.slice(materialStart,renderStart),/applyShadingMeshOverride\(mesh,\{castShadow:true,receiveShadow:true\}\)/);
  assert.match(app.slice(materialStart,renderStart),/shadowFloor\.visible\s*=\s*true/);
  assert.match(app.slice(renderStart,renderEnd),/applyShadingMeshOverride\(mesh,\{castShadow:true,receiveShadow:true\}\)/);
  assert.match(app.slice(renderStart,renderEnd),/shadowFloor\.visible\s*=\s*true/);
  const restoreStart=app.indexOf('this.restoreAutosave=async data=>'),restoreEnd=app.indexOf('historyCtl=history;',restoreStart);
  assert.ok(restoreStart>=0&&restoreEnd>restoreStart);
  assert.doesNotMatch(app.slice(restoreStart,restoreEnd),/cube\.geometry=restored\.geometry/);
});

test('workspace autosave recovery selects the default mesh instead of reopening a saved Light selection', () => {
  const start=app.indexOf('this.restoreAutosave=async data=>'),end=app.indexOf('historyCtl=history;',start);
  assert.ok(start>=0&&end>start);
  const restore=app.slice(start,end);
  assert.match(restore,/const recoveredDefaultMesh=this\.cube\?\.parent===sc\?'cube'/);
  assert.match(restore,/activeObject=recoveredDefaultMesh/);
  assert.doesNotMatch(restore,/activeObject=camData\.activeObject/);
  assert.match(restore,/selectObject\(activeObject,'autosave-recovery'\)/);
});

test('Fluid exposes a higher-resolution, explicitly bounded simulation budget', () => {
  assert.ok(/\["Resolution","range",32,96,80,8\]/.test(app));
  assert.ok(/\["Surface Resolution","range",16,96,64,4\]/.test(app));
  assert.ok(simulation.includes('const MAX_PARTICLES = 768'));
  assert.ok(/number\(record\.params, 'Surface Resolution', 64\)\), 16, 96/.test(simulation));
  assert.ok(app.includes('768 SPH particles and 96 surface cells'));
  assert.ok(app.includes('not a 256³ grid/full CFD solver'));
});

test('a tool that needs a selection says so instead of doing nothing', () => {
  /* "Some of the tools do not work" was a tool with nothing selected: the
     kernel returned 0, no undo entry was pushed, and no message appeared - the
     same picture as a broken button. */
  const bridge = readFileSync('edit-mode.js', 'utf8');
  const runTool = bridge.slice(bridge.indexOf('function runTool(id)'), bridge.indexOf('function modeText()'));
  assert.match(runTool, /if \(tool\.needsSelection && exp\.fe_edit_sel_count\(\) === 0\)/,
    'the selection requirement is checked before anything touches the kernel');
  assert.match(runTool, /toast\(`\$\{tool\.label\}: select something first`\)/,
    'and it names the tool the user pressed');
  /* Enforcing it before the kernel call, not after: after, the toast reads as a
     failure of an operation that already ran. */
  const guardAt = runTool.indexOf('tool.needsSelection');
  const callAt = runTool.indexOf('result = handler(exp)');
  assert.ok(guardAt > 0 && guardAt < callAt, 'the guard runs first');
});

test('the performance governor ignores frames the user produced while dragging', () => {
  /* Dragging the camera or the gizmo costs frame time the resting scene does
     not. Feeding those frames to the governor made it step the resolution down
     mid-drag: the quality visibly dropped while working. */
  const engine = readFileSync('fe-cpp-engine.js', 'utf8');
  const tick = engine.slice(engine.indexOf('tickPerformanceGovernor() {'), engine.indexOf('const perfStats'));
  assert.match(tick, /const interacting =/, 'the tick has to know whether the user is interacting');
  assert.match(tick, /window\.FEInputBusy/, 'the drag flags live in index.html, so they are read through it');
  assert.match(tick, /if \(interacting\) \{[\s\S]{0,260}return;/,
    'and the sample is dropped before it reaches the kernel');
  assert.doesNotMatch(tick, /typeof isTransformSliderInteracting !== 'undefined'/,
    'reading a closure variable by name from another module is undefined, not false');

  /* The flags have to exist, and OrbitControls does not keep one. */
  const app = readFileSync('index.html', 'utf8');
  assert.match(app, /let orbitDragging = false;/);
  assert.match(app, /oc\.addEventListener\('start', \(\) => \{ orbitDragging = true; \}\)/);
  assert.match(app, /oc\.addEventListener\('end', \(\) => \{ orbitDragging = false; \}\)/);
  assert.match(app, /window\.FEInputBusy = \(\) => !!\(isGizmoDragging \|\| isTransformSliderInteracting \|\| orbitDragging\)/,
    'and one function publishes all three to the engine');
});

test('the Filament note describes what the build actually does', () => {
  /* It used to promise a ~3.5 MB download and warn that Filament was missing
     from the portable build. Both were true before the bundle existed and
     neither is now, so the yellow line was telling the user to expect a
     failure that cannot happen. */
  const app = readFileSync('index.html', 'utf8');
  const note = app.slice(app.indexOf('id="render-filament-note"'), app.indexOf('</p>', app.indexOf('id="render-filament-note"')));
  assert.ok(!/downloads ~3\.5 MB/.test(note), 'the download warning is stale');
  assert.ok(!/not in the portable build/.test(note), 'and so is the portable-build warning');
  assert.match(note, /no download/, 'the note says the runtime is built in');
});

test('temporal AA does not smear the picture while the camera is being dragged', () => {
  /* `blend` is the fraction of the new frame per frame. At the resting 0.12
     each frame is 88% the previous one, which is correct on a still scene and
     wrong during a drag: the image trails its own position by several frames,
     and that is what "the quality drops while I manipulate" was. The pass now
     takes a per-frame interactive flag and lowers its own accumulation. */
  const taa = readFileSync('fe-taa.js', 'utf8');
  assert.match(taa, /setInteractive\(value\) \{ opts\.interactive = !!value; \}/);
  assert.match(taa, /interactive: false,/, 'and starts with it off');
  assert.match(taa, /opts\.interactive \? 0\.5 : opts\.blend/,
    'the accumulation is lowered while a gesture is in progress');

  const app = readFileSync('index.html', 'utf8');
  assert.match(app, /this\.taa\.setInteractive\?\.\(typeof window\.FEInputBusy === 'function' && window\.FEInputBusy\(\)\)/,
    'and the engine tick tells it when the user is dragging');
});
