import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/* The Animation Studio panel is an empty shell while it is rebuilt from the
   beginning. That is a deliberate state, not an unfinished one, and the tests
   here assert it stays that way cleanly rather than half-alive:

     - the shell keeps its frame, its header and its grab handle;
     - nothing inside it is a live control that would silently do nothing;
     - the three things that did NOT live in the panel still work: keying, the
       timeline, and glTF export with its animation tracks.

   The previous version of this file tested the dope sheet, the graph editor,
   the curve and track-mode dropdowns, onion skin and motion trails. Those
   controls are gone, so those tests are gone with them -- not deleted to make
   a build pass, but because there is no behaviour left to assert. The kernel
   side is still covered by cpp-core-engine.test.mjs and the animation studio
   kernels by animation-studio-kernels.test.mjs. */

const html = readFileSync('index.html', 'utf8');
const bridge = readFileSync('fe-cpp-engine.js', 'utf8');

const sheetStart = html.indexOf('<aside id="animation-sheet"');
const sheetEnd = html.indexOf('</aside>', sheetStart);
const sheet = html.slice(sheetStart, sheetEnd);

/* The panel's script-side home. Everything the studio used to export lives
   between this banner and the next section. */
const studioStart = bridge.indexOf('ANIMATION STUDIO — EMPTY SHELL');
const studioEnd = bridge.indexOf('Which controls the chosen engine can honour', studioStart);
const studioScript = bridge.slice(studioStart, studioEnd);

test('the panel keeps its frame, header, close button and grab handle', () => {
  assert.ok(sheetStart > 0, '#animation-sheet must exist');
  assert.match(sheet, /aria-label="Animation Studio"/);
  assert.match(sheet, /class="animation-sheet-head"/);
  assert.match(sheet, /<strong>Animation Studio<\/strong>/);
  assert.match(sheet, /class="btn animation-close"/);
  assert.match(sheet, /onclick="closeAnimationModal\(event\)"/);
  /* The grab handle is installed by installSheetGrips() from the id list, not
     written into the markup; what the panel has to keep is the id itself. */
  assert.ok(html.includes("'animation-sheet'"), 'the sheet must stay in the grip list');
});

test('the panel is empty: no dope sheet, no graph, no bake, no motion tools', () => {
  /* Every id the old panel carried. A rebuilt studio will bring some back, and
     when it does this list is the place that says which ones are expected. */
  for (const id of [
    'anim-dopesheet-canvas', 'anim-dopesheet-wrap', 'anim-editor-mode',
    'anim-graph-channel', 'anim-keying-set', 'anim-interp-select',
    'anim-extrap-select', 'anim-onion-toggle', 'anim-onion-range',
    'anim-trail-toggle', 'anim-bake-btn', 'anim-clear-bake-btn',
    'anim-bake-status', 'anim-camera-path-btn', 'anim-export-gltf-btn',
    'anim-dup-btn', 'anim-del-sel-btn', 'anim-range-start', 'anim-range-end',
    'anim-active-target', 'anim-key-count-badge', 'btn-anim-autokey'
  ]) {
    assert.ok(!sheet.includes(`id="${id}"`), `#${id} should not be in the empty panel`);
  }
});

test('the panel says what it is instead of showing a blank box', () => {
  /* A sheet that opens to nothing at all reads as a bug. It names its state and
     the reason for it. */
  assert.match(sheet, /being rebuilt/i);
  assert.match(sheet, /class="anim-empty-state"/);
  assert.doesNotMatch(sheet, /WASM|C\+\+20|C\+\+ Core|Rust\//);
});

test('nothing inside the empty panel is a control', () => {
  /* The one button allowed is the close button. Anything else would be a
     control with nothing behind it. */
  const buttons = sheet.match(/<button/g) || [];
  assert.equal(buttons.length, 1, 'only the close button belongs in the empty panel');
  assert.equal((sheet.match(/<select/g) || []).length, 0);
  assert.equal((sheet.match(/<input/g) || []).length, 0);
});

test('no element in the page calls a studio method that no longer exists', () => {
  /* The panel's controls were the only callers of these. Deleting the markup
     without deleting the handlers leaves onclick attributes that throw the
     moment someone taps the place the button used to be. */
  for (const name of [
    'toggleAutoKey', 'setKeyingSet', 'setAnimationInterpolation',
    'setTrackExtrapolation', 'setAnimationEditorMode', 'setGraphChannel',
    'deleteKeyframeAtCurrentFrame', 'clearActiveObjectAnimation',
    'bakeSimulation', 'clearSimulationBake', 'toggleOnionSkin', 'setOnionRange',
    'toggleMotionTrail', 'buildCameraPath', 'applyMotionPreset',
    'duplicateSelectedAnimationKey', 'deleteSelectedAnimationKey',
    'exportAnimatedGLTF'
  ]) {
    assert.ok(!html.includes(`FECppEngine.${name}`), `index.html still calls FECppEngine.${name}`);
  }
});

test('the panel keeps the state the rest of the app reads, and no more', () => {
  /* The diamond-button refresh reads keyingSet; the project save/load path
     walks selectedKey and the onion/trail groups. Those stay. Everything that
     only existed to draw the sheet is gone. */
  for (const keep of ['keyingSet', 'selectedKey', 'onionSkin', 'motionTrail']) {
    assert.match(studioScript, new RegExp(`\\b${keep}:`), `${keep} must stay on FECppEngine`);
  }
  /* renderDopeSheetAndCurveCanvas and refreshAnimationStudioUI stay as no-ops
     (the next test asserts them); these are the ones that must not survive. */
  for (const gone of [
    'setAnimationEditorMode', 'setGraphChannel',
    'hitTestAnimationKey', 'beginKeyDrag', 'updateKeyDrag', 'endKeyDrag',
    'bakeSimulation', 'toggleOnionSkin', 'toggleMotionTrail', 'buildCameraPath',
    'applyMotionPreset', 'toggleAutoKey', 'setKeyingSet'
  ]) {
    assert.ok(!bridge.includes(`${gone}(`), `${gone} should be gone from the bridge`);
  }
});

test('the panel exports the two hooks the rest of the page still calls', () => {
  /* Nine keying call sites ask for a refresh, and the timeline wrapper asks for
     a redraw on every frame change. Both must resolve to something, or a
     keyframe insert throws halfway through. */
  assert.match(studioScript, /function refreshAnimationStudioUI\(\)/);
  assert.match(studioScript, /window\.refreshAnimationStudioUI = refreshAnimationStudioUI;/);
  assert.match(studioScript, /function renderDopeSheetAndCurveCanvas\(\)/);
  assert.match(studioScript, /window\.renderDopeSheetAndCurveCanvas = renderDopeSheetAndCurveCanvas;/);
  assert.match(studioScript, /refreshPanel\(\)/);
  assert.match(studioScript, /applySimulationBakeAtFrame\(\) \{ return 0; \}/);
  assert.match(studioScript, /updateOnionSkin\(\) \{ return 0; \}/);
  assert.match(studioScript, /updateMotionTrail\(\) \{ return 0; \}/);
});

test('keying itself still works without the panel', () => {
  /* The transform panels' diamond buttons and the timeline's insert-key button
     are not the studio's, and they must keep writing keyframes. */
  assert.match(bridge, /insertKeyframeForActive\(/);
  assert.ok(html.includes('keyAxisChannel('), 'the transform panels keep their diamond buttons');
  assert.ok(html.includes('id="tb-insert-key-btn"'), 'the timeline keeps its insert-key button');
  /* The keying sets are how those buttons decide which channels to write. */
  assert.match(bridge, /const KEYING_SETS = \{/);
  assert.match(bridge, /function keyingSetChannels\(id\)/);
});

test('the timeline is not the panel: transport, range and fps all survive', () => {
  for (const id of ['tb-play-btn', 'tb-prev-btn', 'tb-next-btn', 'tb-first-btn',
    'tb-last-btn', 'tb-prev-key-btn', 'tb-next-key-btn', 'tb-snap-btn',
    'tb-insert-key-btn', 'tb-current-frame-input', 'tb-start-frame-input',
    'tb-end-frame-input', 'tb-fps-select']) {
    assert.ok(html.includes(`id="${id}"`), `#${id} must survive`);
  }
  assert.match(html, /function applyTimelineRange\(/);
  assert.match(html, /function toggleTimelinePlay\(/);
});

test('glTF export carries the animation now, through the export that was already there', () => {
  /* The animated export was the panel's button. It moved into exportGLTF(),
     which both export buttons call, so the animated path did not die with the
     panel and there is no second button to find. */
  const start = html.indexOf('function buildAnimatedChannels(');
  assert.ok(start > 0, 'the sampler must exist');
  const sampler = html.slice(start, html.indexOf('function exportGLTF(', start));
  assert.match(sampler, /fe_anim_sample_object/);
  assert.match(sampler, /fe_anim_get_total_keyframes\(\) === 0\) return null/,
    'a still scene must export no animations at all');

  const exp = html.slice(html.indexOf('function exportGLTF('));
  const body = exp.slice(0, exp.indexOf('window.exportGLTF = exportGLTF;'));
  assert.match(body, /const animations = buildAnimatedChannels\(eng\)/);
  assert.match(body, /if \(animations\) opts\.animations = animations;/,
    'animations must be spread in, not passed as undefined');
  assert.match(body, /animNote/);

  /* buildGLB and buildGLTF both have to honour the option, or one of the two
     buttons would drop the tracks. */
  const writer = readFileSync('workspace-export.js', 'utf8');
  assert.match(writer, /opts\.animations && opts\.animations\.length/);
});

test('the export buttons are the two that were already there, not a third', () => {
  const card = html.slice(html.indexOf('GLTF / GLB (.glb, .gltf)'));
  const group = card.slice(0, card.indexOf('</div>', card.indexOf('export-button-group')));
  const buttons = group.match(/<button[^>]*>/g) || [];
  assert.equal(buttons.length, 2, 'the glTF card keeps exactly its two buttons');
  assert.match(group, /onclick="exportGLTF\(true\)"/);
  assert.match(group, /onclick="exportGLTF\(false\)"/);
});
