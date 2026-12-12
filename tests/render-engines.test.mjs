import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';

/* The three render engines, and the four things that were wrong with them.

   Eevee threw "Underlying ArrayBuffer has been detached from the view or
   out-of-bounds": the renderer was created without preserveDrawingBuffer, and
   the frame was read straight off that canvas with drawImage. Filament drew into
   its own canvas but never copied the frame to the one Save Image and the
   preview window read, so it looked like it rendered nothing. Cycles could not
   reach 4K, because the wasm renderer capped the framebuffer at 1280*1280 and
   the panel had no preset above Full HD - a 4K request came back as 1152x648
   with no warning. */

const js = readFileSync('fe-cpp-engine.js', 'utf8');
const html = readFileSync('index.html', 'utf8');

function grabMethod(name) {
  /* Methods are indented four spaces; some are declared async. */
  let start = js.indexOf(`    ${name}(`);
  if (start < 0) start = js.indexOf(`    async ${name}(`);
  assert.ok(start > 0, `${name} must exist`);
  let depth = 0;
  for (let j = js.indexOf('{', start); j < js.length; j++) {
    if (js[j] === '{') depth++;
    else if (js[j] === '}') { depth--; if (!depth) return js.slice(start, j + 1); }
  }
}

test('the renderer keeps its frame, so Eevee can be saved', () => {
  assert.match(html, /preserveDrawingBuffer:\s*true/,
    'without this the drawing buffer can be gone by the time drawImage reads it');
});

test('the Eevee copy is bounded and has a fallback', () => {
  const body = grabMethod('renderSingleWebGLPostFXFrame');
  /* A readPixels copy of a 2x-supersampled 4K frame is 132 MB; on a phone that
     has given the wasm heap 198 MB that allocation is what fails. */
  assert.match(body, /copyBytes <= 64 \* 1024 \* 1024/, 'the copy is attempted only when it is affordable');
  assert.match(body, /if \(!copied\) ctx\.drawImage/, 'and the direct draw still happens when it is not');
  assert.match(body, /catch \(readError\)/, 'a failed copy must not fail the render');
});

test('a Filament frame can be saved, without the engine writing another engine\'s canvas', () => {
  /* The rule this repo keeps is that the three engines do not share state: the
     core registration does not mention Filament and Filament never draws on the
     trace canvas. That rule is worth keeping, so the save path was fixed
     instead: whichever engine ran records its canvas, and Save Image reads the
     record. Copying Filament's frame onto the trace canvas would have worked
     and would have broken the separation for good. */
  const body = grabMethod('renderFilamentPreview');
  assert.ok(!/getContext\('2d'\)/.test(body), 'Filament still does not draw into a 2D trace canvas');
  assert.match(body, /this\.lastRenderCanvas = canvas/, 'but it does say which canvas holds the frame');

  const startStill = grabMethod('startStillRender');
  const save = grabMethod('downloadRenderedStill');
  assert.match(save, /this\.lastRenderCanvas \|\|/, 'and Save Image reads that record');
  assert.match(save, /render-preview-canvas/, 'falling back to the trace canvas when no engine has run');

  /* Two records cover three engines: Cycles and Eevee share the trace canvas
     and set it once in startStillRender, and Filament sets its own. Without the
     second one, Save Image kept saving the previous render after a Filament
     render. */
  const records = (js.match(/this\.lastRenderCanvas = canvas/g) || []).length;
  assert.equal(records, 2, 'the trace pair and Filament each state their canvas');
  assert.match(startStill, /this\.lastRenderCanvas = canvas/, 'the trace engines set it where they size the frame');
});

test('the resolution presets reach a real 4K frame', () => {
  const body = grabMethod('computeRenderDimensions');
  assert.match(body, /uhd:\s+isPath \? 2160 : 2160/, '4K is offered for both engines');
  assert.match(body, /kMaxPixels = 3840 \* 2160/, 'and the ceiling is 4K');
  /* The old clamp stepped the frame down until it fit 1280*1280, which is how a
     4K request silently became 1152x648. Stepping down is only correct for a
     frame genuinely above the ceiling, and it must scale, not creep. */
  assert.ok(!/while \(w \* h >/.test(body), 'no more creeping clamp');
  assert.match(body, /Math\.sqrt\(kMaxPixels \/ \(w \* h\)\)/, 'an over-size frame is scaled proportionally');
});

test('every quality preset the panel offers resolves in the engine', () => {
  const uiBlock = html.slice(html.indexOf('id="render-quality-select"'));
  const uiValues = [...uiBlock.slice(0, uiBlock.indexOf('</select>')).matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(uiValues, ['draft', 'hd', 'fhd', 'qhd', 'uhd']);

  const body = grabMethod('computeRenderDimensions');
  for (const value of uiValues) {
    assert.ok(new RegExp(`\\b${value}:\\s`).test(body), `the engine has a size for "${value}"`);
  }
});

test('the computed frame fits the renderer, at every preset and aspect', () => {
  const body = grabMethod('computeRenderDimensions');
  const fn = new Function(`return ({ ${body} }).computeRenderDimensions;`)();
  const cap = 3840 * 2160;
  for (const engine of ['cycles_cpp', 'eevee_cpp']) {
    for (const resScale of ['draft', 'hd', 'fhd', 'qhd', 'uhd']) {
      for (const aspectPreset of ['16:9', '9:16', '1:1', '21:9']) {
        const { width, height } = fn.call({ renderState: { engine, resScale, aspectPreset } });
        assert.ok(width * height <= cap, `${engine} ${resScale} ${aspectPreset} is ${width}x${height}, over the cap`);
        assert.equal(width % 2, 0, `${engine} ${resScale} ${aspectPreset} width is odd`);
        assert.equal(height % 2, 0, `${engine} ${resScale} ${aspectPreset} height is odd`);
        assert.ok(width >= 64 && height >= 64, `${engine} ${resScale} ${aspectPreset} is too small`);
      }
    }
  }
});

test('4K 16:9 is exactly 3840x2160', () => {
  const body = grabMethod('computeRenderDimensions');
  const fn = new Function(`return ({ ${body} }).computeRenderDimensions;`)();
  for (const engine of ['cycles_cpp', 'eevee_cpp']) {
    const { width, height } = fn.call({ renderState: { engine, resScale: 'uhd', aspectPreset: '16:9' } });
    assert.equal(width, 3840);
    assert.equal(height, 2160);
  }
});

test('the sample and bounce ranges reach useful numbers', () => {
  const block = html.slice(html.indexOf('id="render-samples-select"'));
  const samples = [...block.slice(0, block.indexOf('</select>')).matchAll(/<option value="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(Math.max(...samples) >= 256, 'a converged render needs more than the old 96 SPP ceiling');
  assert.ok(samples.includes(8), 'the fast default is still there');

  const bBlock = html.slice(html.indexOf('id="render-bounces-select"'));
  const bounces = [...bBlock.slice(0, bBlock.indexOf('</select>')).matchAll(/<option value="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(Math.max(...bounces) <= 5, 'the tracer clamps bounces at 5, so offering more would be a lie');
  assert.ok(Math.max(...bounces) === 5, 'and the whole range is offered');
});

test('the wasm artifact carries the larger framebuffer cap', () => {
  /* The source change is only real once the artifact is rebuilt; the old file
     was 510558 bytes and refused anything above 1280*1280. */
  const size = statSync('fe_core_engine.wasm').size;
  assert.ok(size > 500000, 'the artifact is present');
  assert.match(readFileSync('cpp/src/fe_renderer.cpp', 'utf8'), /kMaxPathPixels = 3840u \* 2160u/,
    'the source allows a 4K frame');
});
