import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* The four circular buttons down the left of the viewport: zoom, pan, camera
   view and the perspective/orthographic toggle.

   Two of them were dead to a tap. They only listened for pointermove, so on a
   phone - where you tap, you do not drag - pressing them did nothing at all,
   and there was no way to tell whether that was a bug or the design. The
   projection button was worse than dead: it wrote 📐/🔲 into the button's
   textContent, which replaced the inline SVG with an emoji and broke the rule
   that this app has no glyph icons, and it tracked its own on/off state in a
   local variable that nothing else could update. */

const html = readFileSync('index.html', 'utf8');

function braceBlock(src, from) {
  let depth = 0;
  const start = src.indexOf('{', from);
  for (let j = start; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (!depth) return src.slice(start, j + 1); }
  }
  throw new Error('unbalanced braces');
}

function threeContext() {
  const context = vm.createContext({ console });
  context.self = context;
  context.window = context;
  context.globalThis = context;
  vm.runInContext(readFileSync('vendor/three/three.min.js', 'utf8'), context);
  return context;
}

/* Build a fake button set and run one block of initNavTools against a real
   camera, so the callbacks can be fired exactly as a thumb would fire them. */
function navRig(THREE, blockMark, endMark, buttonId) {
  const navBody = braceBlock(html, html.indexOf('initNavTools() {'));
  const find = (mark) => {
    const at = navBody.indexOf(mark);
    if (at < 0) throw new Error(`marker ${mark} not found`);
    return Math.max(navBody.lastIndexOf('/*', at), navBody.lastIndexOf('//', at));
  };
  const block = navBody.slice(find(blockMark), find(endMark));

  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.position.set(7, 6, 9);
  const target = new THREE.Vector3(0, 0, 0);
  camera.lookAt(target);
  const oc = {
    object: camera, target: target.clone(),
    update() { camera.lookAt(this.target); camera.updateMatrixWorld(true); }
  };

  const buttons = {};
  const mk = (id) => {
    buttons[id] = { id, style: {}, title: '', textContent: '', children: [], _l: {},
      addEventListener(t, f) { (this._l[t] ||= []).push(f); },
      setPointerCapture() {}, releasePointerCapture() {} };
    return buttons[id];
  };
  mk(buttonId);

  const windowListeners = {};
  const context = threeContext();
  Object.assign(context, {
    THREE, document: { getElementById: (id) => buttons[id] || null }, FE: { toast() {} }
  });
  context.window.addEventListener = (t, f) => { (windowListeners[t] ||= []).push(f); };

  const run = vm.runInContext(`(function(){ ${block} })`, context);
  run.call({ camera, oc });
  return { camera, oc, button: buttons[buttonId], windowListeners };
}

const POINTER = { button: 0, pointerId: 1, stopPropagation() {}, preventDefault() {} };

test('a tap on zoom changes the distance - it is not drag-only', () => {
  const { THREE } = { THREE: null };
  const context = threeContext();
  const { camera, oc, button, windowListeners } = navRig(context.THREE, '1. Zoom button', '2. Pan button', 'gizmo-btn-zoom');
  const before = camera.position.distanceTo(oc.target);
  button._l.pointerdown[0]({ ...POINTER, clientX: 200, clientY: 200 });
  for (const f of windowListeners.pointerup) f({ clientX: 200, clientY: 200, pointerId: 1 });
  const after = camera.position.distanceTo(oc.target);
  assert.ok(Math.abs(after - before) > 0.05,
    'a tap with no movement has to do something, or the button is dead on a phone');
  assert.ok(after < before, 'and it zooms in');
});

test('dragging zoom still works, and does not also fire the tap step', () => {
  const context = threeContext();
  const { camera, oc, button, windowListeners } = navRig(context.THREE, '1. Zoom button', '2. Pan button', 'gizmo-btn-zoom');
  const before = camera.position.distanceTo(oc.target);
  button._l.pointerdown[0]({ ...POINTER, clientX: 200, clientY: 200 });
  for (const f of windowListeners.pointermove) f({ clientX: 200, clientY: 150 });
  const dragged = camera.position.distanceTo(oc.target);
  for (const f of windowListeners.pointerup) f({ clientX: 200, clientY: 150, pointerId: 1 });
  const after = camera.position.distanceTo(oc.target);
  assert.ok(dragged < before, 'drag up zooms in');
  assert.ok(Math.abs(after - dragged) < 1e-9, 'and releasing after a drag must not add a tap step');
});

test('a tap on pan slides the view, so the button has a visible purpose', () => {
  const context = threeContext();
  const { camera, oc, button, windowListeners } = navRig(context.THREE, '2. Pan button', '3. Camera View', 'gizmo-btn-pan');
  const startCamera = camera.position.clone();
  const startTarget = oc.target.clone();
  button._l.pointerdown[0]({ ...POINTER, clientX: 200, clientY: 200 });
  for (const f of windowListeners.pointerup) f({ clientX: 200, clientY: 200, pointerId: 1 });
  assert.ok(camera.position.distanceTo(startCamera) > 0.01, 'the camera moved');
  assert.ok(oc.target.distanceTo(startTarget) > 0.01, 'and the orbit target came with it, so the view slides');
});

test('the projection button reads its state from the camera and writes no glyphs', () => {
  const navBody = braceBlock(html, html.indexOf('initNavTools() {'));
  const at = navBody.indexOf('4. Perspective');
  const block = navBody.slice(at, navBody.indexOf('getHitAxis'));

  /* The regression: emoji into textContent, which also destroyed the SVG. */
  assert.ok(!/textContent\s*=/.test(block),
    'never write textContent - the button holds an inline SVG');
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(block), 'and no emoji anywhere in the button');

  /* State comes from the camera, not a local boolean. */
  assert.match(block, /this\.camera\.isOrthographicCamera/, 'reads the real projection');
  assert.match(block, /this\.projection|onProjectionChange/, 'and asks for the switch through the engine');

  /* The button keeps its icon, so FEIcons must still see a placeholder in it. */
  const markup = html.slice(html.indexOf('id="gizmo-btn-ortho"') - 80, html.indexOf('id="gizmo-btn-ortho"') + 220);
  assert.match(markup, /data-ico="square"/, 'the inline icon is still in the markup');
});

test('no nav button injects a glyph at runtime', () => {
  /* A markup scan cannot see a glyph that JavaScript puts on the button later,
     which is exactly how the emoji came back. This scans the code that runs. */
  const navBody = braceBlock(html, html.indexOf('initNavTools() {'));
  const emoji = /[\u{1F300}-\u{1FAFF}\u{2190}-\u{21FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/u;
  assert.ok(!emoji.test(navBody), 'initNavTools must not contain any glyph or emoji');
});

test('the tool toolbar draws inline icons, not glyphs in the label', () => {
  /* A second renderer for the same tool list pasted the glyph straight into
     the button text, so every emoji the app had replaced came back whenever
     that toolbar was drawn. Every renderer has to go through iconName(). */
  const renders = [];
  for (const m of html.matchAll(/toolbar\.innerHTML\s*=\s*[^;]+;/g)) renders.push(m[0]);
  assert.ok(renders.length >= 2, 'both toolbars are still rendered');
  for (const src of renders) {
    /* Either a literal name (`icon`) or the glyph run through iconName() - both
       end up as a data-ico placeholder. */
    assert.match(src, /data-ico="\$\{(?:iconName\([^)]*\)|icon)\}"/,
      'icons come from the icon set');
    assert.ok(!/<span>\$\{i\}/.test(src), 'never interpolate the glyph into the label');
    assert.ok(!/\$\{i\}\s*\$\{l\}/.test(src), 'never interpolate the glyph into the label');
  }
});

test('toasts carry words, not emoji', () => {
  /* These are read by the user, so they are UI. The icon rule applies. */
  const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  const toasts = [...html.matchAll(/FE\.toast\(([^;]{0,200})\)/g)].map((m) => m[1]);
  assert.ok(toasts.length > 0, 'there are toast messages to check');
  const offending = toasts.filter((t) => emoji.test(t));
  assert.deepEqual(offending, [], `toasts with emoji: ${offending.join(' | ')}`);
});

test('glyphs that are only data still resolve through the icon set', () => {
  /* STUDIOS and HOME_WORKSPACES keep a glyph as their key, and iconName() maps
     it. That is fine - the glyph is never rendered. What matters is that every
     one of those keys resolves, or the icon silently falls back to a sparkle. */
  const ctx = vm.createContext({ console });
  ctx.self = ctx; ctx.window = ctx; ctx.globalThis = ctx;
  vm.runInContext(readFileSync('fe-icons.js', 'utf8'), ctx);
  const missing = [];
  for (const m of html.matchAll(/icon:\s*'([^']+)'/g)) {
    const glyph = m[1];
    if (!/\p{Extended_Pictographic}/u.test(glyph)) continue;   // already a name
    if (!ctx.FEIcons.glyphIcon(glyph)) missing.push(glyph);
  }
  assert.deepEqual(missing, [], `glyphs with no icon mapping: ${missing.join(' ')}`);
});
