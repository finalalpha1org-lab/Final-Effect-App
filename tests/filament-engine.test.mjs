import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';

/* Filament is a second render engine, and it cannot be tested by rendering
 * here: Engine.create() needs a real WebGL2 context, which this environment
 * does not have. Two things can still be asserted, and they are the two that
 * would break the promise made to the user:
 *
 *   1. it is genuinely separate from our engine, and
 *   2. it is genuinely optional - nothing downloads it unless someone asks.
 *
 * Claiming more than that would be dishonest, so this file does not claim the
 * engine draws correctly. That needs a browser, and the summary says so.
 */

const rawSource = readFileSync('render-filament.js', 'utf8');
const index = readFileSync('index.html', 'utf8');

/* Comments are documentation, not behaviour. The header of render-filament.js
   says "never touches FE.engines.core" in prose, and a naive regex finds that
   and calls it a violation. Strip comments before asserting anything about
   what the code does, or the tests end up measuring the writing instead of the
   engine. */
const source = stripComments(rawSource);

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')   /* block comments */
    .replace(/(^|[^:])\/\/.*$/gm, '$1')    /* line comments, not http:// */
    .trim();
}

test('Filament is a separate studio, not a mode inside our engine', () => {
  /* The user's model was Blender: Cycles and EEVEE are separate engines you
     pick between. The implementation has to match that claim, or the claim is
     only a comment. A separate FE.register() is the mechanical version of
     "separate engine". */
  assert.match(index, /FE\.register\('filament'/, 'registered as its own engine');
  assert.match(index, /STUDIOS\.filament\s*=/, 'and its own studio entry');

  /* Our engine's registration must not mention filament anywhere inside it.
     The slice ends at the next statement rather than at the next mention of
     the word, because the filament block's own comment contains the text
     "FE.register('core'" - the first version of this test walked past the end
     of core and failed on its own comment. */
  const coreStart = index.indexOf("FE.register('core',{");
  assert.ok(coreStart > 0, 'the core engine is still registered');
  const coreEndMarker = index.indexOf("\n});", coreStart);
  assert.ok(coreEndMarker > coreStart, 'the core engine registration closes');
  const coreBody = index.slice(coreStart, coreEndMarker);
  assert.ok(coreBody.length > 500, 'the slice covers the engine, not just its first line');
  assert.doesNotMatch(coreBody, /Filament|filament/i,
    'the core render engine must not reference Filament at all');
});

test('nothing here reaches into our engine or its scene', () => {
  /* FE.engines.core is the workspace. Touching it is exactly the coupling the
     user ruled out, so it is banned by test rather than by convention. */
  assert.doesNotMatch(source, /FE\.engines\.core/);
  assert.doesNotMatch(source, /engines\?\.['"]?core/);
  assert.doesNotMatch(source, /THREE\./, 'Filament draws its own scene; it does not poke three');
});

test('the runtime is not downloaded until the studio is opened', () => {
  /* 3.5 MB in every visit for a mode most people never use is the thing this
     design avoids. The fetch has to live inside the mount path. */
  /* What matters is that nothing *runs* at load time. Defining loadRuntime()
     above mount() is fine - it is a function. So the check is that the file
     ends by exporting, with no call to loadRuntime at the top level, and that
     the mount path is what calls it. (Checking for the fetch before mount()
     was the first attempt and it measured the wrong thing entirely: the
     function is defined there, and defining a download is not downloading.) */
  const topLevel = source.replace(/^\s*(function|const|let|var|global\.)[\s\S]*?^\s*\}/gm, '');
  assert.doesNotMatch(source, /^\s*(?:await\s+)?loadRuntime\(\);/m,
    'the module must not start the download when it loads');

  const mountIndex = source.indexOf('function mount(');
  assert.ok(mountIndex > 0);
  const mountBody = source.slice(mountIndex);
  assert.match(mountBody, /loadRuntime\(\)/, 'the mount path is what triggers the load');

  /* loadRuntime must be called from exactly one place: the mount. */
  const calls = [...source.matchAll(/(?<!function )loadRuntime\(\)/g)].length;
  assert.equal(calls, 1, 'one call site, inside mount');

  /* And the page must not carry a <script src> for it either: a tag downloads
     on first paint, which is the same mistake. */
  assert.doesNotMatch(index, /<script[^>]+src=["'][^"']*vendor\/filament/);
});

test('the app still works when Filament is missing entirely', () => {
  /* The standalone build has no Filament files. Opening that studio must
     explain itself, and closing it must leave everything else untouched. */
  assert.match(source, /Could not download/, 'a missing runtime is a sentence, not a crash');
  assert.match(source, /Our own engine is unaffected/, 'the failure text says what is still true');
  assert.match(index, /if \(!window\.FEFilamentEngine\) return;/, 'registration is skipped when absent');
});

test('a failed load does not poison the next attempt', () => {
  /* Caching a rejected promise means one bad network moment disables the
     studio until a reload. The cache is cleared on failure. */
  assert.match(source, /runtimePromise\.catch\(\(\) => \{ runtimePromise = null; \}\);/);
});

test('the vendored runtime is complete enough to load', () => {
  for (const file of ['vendor/filament/filament.js', 'vendor/filament/filament.wasm', 'vendor/filament/LICENSE']) {
    assert.ok(existsSync(file), `${file} must be vendored`);
  }
  const wasm = readFileSync('vendor/filament/filament.wasm');
  assert.equal(wasm.subarray(0, 4).toString('binary'), '\0asm', 'the wasm starts with the magic');
  assert.ok(wasm.length > 1_000_000, 'and it is the real 3.5 MB build, not a stub');

  const glue = readFileSync('vendor/filament/filament.js', 'utf8');
  assert.match(glue, /Filament\.Engine\.create/, 'the public entry point is present');
  assert.match(glue, /Engine\.create\s*=\s*function\s*\(canvas/,
    'and it takes a canvas, which is why this cannot run headless');
});

test('the camera and light calls match the shipped type definitions', () => {
  /* These two were wrong in the first draft - setProjection(45, ...) passes
     bounds where a field of view is meant, and LightManager has no addEntity -
     so the argument shapes are pinned against filament.d.ts. */
  const types = readFileSync('vendor/filament/filament.d.ts', 'utf8');
  assert.match(types, /setProjectionFov\(fovInDegrees: number, aspect: number/, 'fov is set by its own call');
  assert.match(source, /setProjectionFov\(45/, 'and that is the one used');
  assert.doesNotMatch(source, /setProjection\(45/, 'not the bounds overload');

  assert.match(types, /build\(engine: Engine, entity: Entity\): void;/, 'build takes the entity');
  assert.match(source, /builder\.build\(state\.engine, light\)/, 'and it is passed');
  assert.doesNotMatch(source, /getLightManager\(\)\.addEntity/, 'LightManager has no addEntity to call');
});

test('every script a page loads is copied into the deploy build', () => {
  /* The preview server reads from the source tree, so a missing staticAssets
     entry is invisible in development and 404s in production. render-filament.js
     was exactly that: served fine locally, absent from build/client. This
     checks the build's own copy list, not the folder, so it runs without a
     build having happened. */
  const build = readFileSync('scripts/build.mjs', 'utf8');
  const staticStart = build.indexOf('const staticAssets = [');
  const staticEnd = build.indexOf('];', staticStart);
  const declared = new Set(
    [...build.slice(staticStart, staticEnd).matchAll(/'([^']+)'|"([^"]+)"/g)].map(m => m[1] || m[2]),
  );

  const html = readFileSync('index.html', 'utf8');
  const localScripts = [...html.matchAll(/src="((?!https?:)[^"]+\.js)"/g)]
    .map(m => m[1].replace(/^\.\//, ''));

  for (const script of localScripts) {
    /* vendor/* is copied by its own loops, not by staticAssets. */
    if (script.startsWith('vendor/')) continue;
    assert.ok(declared.has(script), `${script} is loaded by the page but never copied into build/client`);
  }
});

/* ---- The engine offered where engines are offered ------------------------ */

test('Filament is one of the render engines in the Render Engine panel', () => {
  /* The user's model, again: Blender offers Cycles and EEVEE in one dropdown
     and you pick between them. Filament belongs in that dropdown, not on the
     home screen as a studio of its own - and the home screen must not grow a
     card for it. */
  const html = readFileSync('index.html', 'utf8');
  const select = html.slice(html.indexOf('id="render-engine-select"'));
  const options = select.slice(0, select.indexOf('</select>'));
  assert.match(options, /<option value="cycles_cpp">/);
  assert.match(options, /<option value="eevee_cpp">/);
  assert.match(options, /<option value="filament">/);

  /* And no Filament card on the home screen. */
  const home = html.slice(html.indexOf('const HOME_WORKSPACES = ['), html.indexOf('];', html.indexOf('const HOME_WORKSPACES = [')));
  assert.ok(!home.includes("'filament'"), 'Filament is not a home-screen studio');
  assert.ok(home.includes("'core'"), 'the workspace is still there');
});

test('choosing Filament routes to its own engine, not through the path tracer', () => {
  const bridge = readFileSync('fe-cpp-engine.js', 'utf8');

  /* The branch has to come before anything touches the trace target, and it
     has to return - falling through would render the workspace with the path
     tracer and then paint Filament over it. */
  const start = bridge.indexOf('async startStillRender()');
  const body = bridge.slice(start, bridge.indexOf('\n    },', start));
  const filAt = body.indexOf("this.renderState.engine === 'filament'");
  assert.ok(filAt > 0, 'startStillRender must know about Filament');
  assert.match(body.slice(filAt, filAt + 160), /await this\.renderFilamentPreview\(\);\s*\n\s*return;/,
    'it must return, not fall through into the trace');
  assert.ok(body.indexOf('this.teardownFilamentPreview()') > filAt,
    'other engines tear the Filament canvas down');

  /* Rendering is a separate method so it can be read on its own. */
  assert.match(bridge, /async renderFilamentPreview\(\) \{/);
  assert.match(bridge, /teardownFilamentPreview\(\) \{/);

  /* It owns its canvas; it must never draw into the trace canvas. */
  const methodStart = bridge.indexOf('async renderFilamentPreview()');
  const method = bridge.slice(methodStart, bridge.indexOf('\n    },', methodStart));
  assert.match(method, /getElementById\('render-filament-canvas'\)/);
  assert.ok(!/getContext\('2d'\)/.test(method), 'Filament does not draw into the 2D trace canvas');
});

test('the Filament runtime is still fetched on demand, never eagerly', () => {
  /* Reaching Filament from the render panel must not turn its 3.5 MB into
     something the page loads on startup: it is still only mounted when that
     engine is chosen. */
  const html = readFileSync('index.html', 'utf8');
  assert.ok(!/src="[^"]*vendor\/filament/.test(html), 'no <script> tag for the runtime');

  const bridge = readFileSync('fe-cpp-engine.js', 'utf8');
  const inStartup = bridge.slice(0, bridge.indexOf('async startStillRender()'));
  assert.ok(!inStartup.includes('FEFilamentEngine.mount'), 'nothing mounts Filament during init');
});

test('a build without the engine says it is missing, and does not blame the network', () => {
  /* The message used to promise a first-use download and blame the offline
     build. Both stopped being true when the runtime moved into
     filament-bundle.js, and a warning that describes a download nobody makes
     sends the user looking for a network problem that is not there. */
  const bridge = readFileSync('fe-cpp-engine.js', 'utf8');
  const start = bridge.indexOf('async renderFilamentPreview()');
  const method = bridge.slice(start, bridge.indexOf('\n    },', start));
  assert.match(method, /if \(!engine\)/, 'a build without the engine says it is missing');
  assert.match(method, /engine\.available\(\)/, 'the engine reports its own availability');
  assert.doesNotMatch(method, /downloads its runtime on first use/, 'no promise of a download the bundle removed');
  assert.doesNotMatch(method, /this offline build has no network/, 'and no offline excuse either');
});

test('every studio the shell builds survives a control it does not have', () => {
  /* The crash: buildStudio() removes the shading dropdown on Filament's screen,
     then dereferences it unconditionally two lines later, so every visit to that
     studio threw and the handlers below it never got wired. A guard is the fix;
     this is the test that keeps the guard. */
  const html = readFileSync('index.html', 'utf8');
  const at = html.indexOf("const shadingSel = $('.shading-select', el);");
  assert.ok(at > 0, 'the shading lookup must exist');
  const after = html.slice(at, at + 320);
  assert.match(after, /if \(shadingSel\) \{/, 'the null case is handled, not assumed away');
  /* Inside the guard, never before it: the assignment must sit after the
     opening brace of the if. */
  const guardAt = after.indexOf('if (shadingSel) {');
  const assignAt = after.indexOf('shadingSel.onchange');
  assert.ok(assignAt > guardAt, 'the handler must be assigned inside the guard, not before it');
});

/* ---------------------------------------------------------------------------
 * The bundle: why Filament never started.
 *
 * The engine was wired correctly and still failed on every device, because the
 * Emscripten factory and the JS helper classes are two different objects. The
 * factory resolves to a module carrying RawEngine and the enums; `Engine.create`
 * and the View/Scene sugar live on the factory function and only reach the
 * module when the official wrapper merges the two - which is one of the things
 * `Filament.init` does, and the one thing a hand-rolled loader leaves out.
 * `Engine.create` was undefined, so `renderFilamentPreview` threw before it drew
 * a single frame.
 *
 * These tests load the real bundle and assert on the real runtime. That is
 * possible here because loading wasm needs no GPU - only Engine.create does.
 * ------------------------------------------------------------------------- */

test('the bundle loads the real Filament runtime with its helper classes attached', async () => {
  const vm = await import('node:vm');
  const { readFileSync: read } = await import('node:fs');
  const sandbox = {
    console, setTimeout, clearTimeout, performance,
    TextDecoder, TextEncoder, WebAssembly, URL,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(read('filament-bundle.js', 'utf8'), context, { filename: 'filament-bundle.js' });

  assert.ok(context.FEFilamentBundle, 'the bundle must publish FEFilamentBundle');
  assert.equal(context.FEFilamentBundle.offline, true, 'and it carries its own runtime');

  const module = await context.FEFilamentBundle.load();
  /* The kernel side. */
  for (const name of ['Engine', 'EntityManager', 'LightManager', 'Camera$Fov', 'View', 'Scene', 'Renderer']) {
    assert.equal(typeof module[name], 'function', `the runtime did not export ${name}`);
  }
  /* And the half that was missing. This is the assertion that would have caught
     the original bug: everything above was already true while the engine could
     not start. */
  assert.equal(typeof module.Engine.create, 'function',
    'Engine.create is attached by loadClassExtensions; without it the engine cannot start');
  assert.equal(typeof module.LightManager.Builder, 'function', 'and so is the light builder');
  assert.equal(typeof module.View.prototype.setViewport, 'function', 'and the viewport sugar');
});

test('the bundle is the same bytes as the vendored wasm, and needs no fetch', () => {
  const wasm = readFileSync('vendor/filament/filament.wasm');
  const bundle = readFileSync('filament-bundle.js', 'utf8');
  const literal = bundle.slice(bundle.indexOf('var WASM_BASE64 ='), bundle.indexOf('function decodeBase64'));
  const value = eval(literal.replace('var WASM_BASE64 =', '').replace(/;\s*$/, ''));
  assert.equal(Buffer.from(value, 'base64').compare(wasm), 0,
    'the bundle must carry the vendored wasm byte for byte');

  /* The engine was told it needed a network. It does not. */
  const engine = readFileSync('render-filament.js', 'utf8');
  assert.ok(!/fetch\(FILES\.wasm\)/.test(engine), 'the studio must not fetch the wasm any more');
  assert.match(engine, /filament-bundle\.js/, 'it loads the bundle instead');
  assert.match(engine, /script\.onerror = \(\) => resolve\(null\)/,
    'and a missing bundle falls back rather than failing the render');
});

test('the bundle stays off the critical path', () => {
  const html = readFileSync('index.html', 'utf8');
  /* A 5.4 MB script tag in the page would be paid by every visit, including the
     ones that never open Filament. It is injected on first use instead. */
  assert.ok(!html.includes('src="filament-bundle.js"'), 'the bundle must not be a script tag in the page');
  const engine = readFileSync('render-filament.js', 'utf8');
  assert.match(engine, /script\.src = 'filament-bundle\.js'/, 'it is injected when the engine is asked for');

  /* And a deploy has to ship it. */
  const build = readFileSync('scripts/build.mjs', 'utf8');
  assert.match(build, /"filament-bundle\.js"/, 'the build must copy the bundle into build/client');
});

/* ---------------------------------------------------------------------------
 * "still starting" - the reason the dialog stayed black.
 *
 * mount() kicked init() off and returned at once, so the caller's very next
 * line called loadGltf, which found `state.loader` still null and threw
 * "Filament is still starting." That message is what the user saw, and nothing
 * was ever drawn. The mount now hands back a promise.
 * ------------------------------------------------------------------------- */

test('the mount hands back a promise that settles when the engine is usable', () => {
  const source = stripComments(readFileSync('render-filament.js', 'utf8'));
  /* The promise exists and is on the returned object. */
  assert.match(source, /const ready = init\(\)/, 'mount must keep the init promise');
  assert.match(source, /return \{\s*ready,/, 'and hand it to the caller');
  /* loadGltf waits on it rather than refusing. */
  const loadGltf = source.slice(source.indexOf('const loadGltf = async'));
  assert.match(loadGltf.slice(0, 400), /if \(!state\.loader\) await ready;/,
    'loadGltf must wait for the engine instead of throwing "still starting"');
  assert.ok(!/throw new Error\('Filament is still starting\.'\)/.test(source),
    'the message that hid the real failure is gone');
});

test('the caller waits for the mount before asking it to load anything', () => {
  const engine = stripComments(readFileSync('fe-cpp-engine.js', 'utf8'));
  /* The whole method: it ends at the `buildWorkspaceGLBForFilament` *method*
     definition, not at the call to it inside renderFilamentPreview. */
  const start = engine.indexOf('async renderFilamentPreview()');
  const end = engine.indexOf('    buildWorkspaceGLBForFilament() {', start);
  const filament = engine.slice(start, end);
  const awaitAt = filament.indexOf('await mount.ready');
  const loadAt = filament.indexOf('mount.loadGltf');
  assert.ok(awaitAt > 0, 'the dialog must await the mount');
  assert.ok(loadAt > awaitAt, 'and only then load the scene');
  /* A rejection is reported with its reason, not swallowed. */
  assert.match(filament.slice(awaitAt, awaitAt + 320), /catch \(error\)[\s\S]{0,200}say\(/,
    'a failure has to reach the progress line');
});

test('a Filament failure is visible in the render dialog, not only in the studio', () => {
  const html = readFileSync('index.html', 'utf8');
  assert.match(html, /id="render-progress-text" data-filament-status/,
    'the dialog progress line is the hook the mount writes failures to');
  const source = stripComments(readFileSync('render-filament.js', 'utf8'));
  assert.match(source, /'\[data-filament-status\]'/, 'and the mount looks for it');
});

/* ---------------------------------------------------------------------------
 * The tab that keeps running the old code.
 *
 * After the "still starting" fix the user reloaded and saw the same message.
 * It was not in the source any more: the tab had been open since before it, and
 * an open tab runs the scripts it parsed. No cache header reaches that - the
 * code is already executing - so the page has to notice on its own.
 * ------------------------------------------------------------------------- */

test('the page reloads itself when it is older than the shipped shell', () => {
  const engine = readFileSync('fe-cpp-engine.js', 'utf8');
  const sw = readFileSync('sw.js', 'utf8');

  /* The page reads the worker's version straight from the network. `no-store`
     is the point: asking a cache for the cache version is how this fails. */
  assert.match(engine, /fetch\('\.\/sw\.js', \{ cache: 'no-store' \}\)/,
    'the version check must bypass the HTTP cache');
  assert.match(engine, /reloaded = sessionStorage\.getItem\('fe-version-reload'\)/,
    'and reload at most once per tab, or an upgrade becomes a reload loop');

  /* The two copies of the version have to agree, or the check silently never
     fires - which is the failure mode with the worst symptom: everything looks
     deployed and nothing changes. */
  const shipped = engine.match(/const SHIPPED_VERSION = '([^']+)'/);
  const cached = sw.match(/const CACHE_NAME = '([^']+)'/);
  assert.ok(shipped, 'the page must know which shell it is');
  assert.ok(cached, 'and the worker must name its cache');
  assert.equal(shipped[1], cached[1],
    'SHIPPED_VERSION and CACHE_NAME must be the same string, or a stale tab is never asked to reload');
});

test('the glTF loader waits for its resources before reporting the model loaded', async () => {
  /* `loadResources` is asynchronous and takes an onDone callback. It used to
     be called and immediately ignored, so loadGltf resolved before a texture
     had been decoded: the entities were in the scene with nothing to draw
     them, which reads exactly like "the model did not load". */
  const src = readFileSync('render-filament.js', 'utf8');
  const fn = src.slice(src.indexOf('loadGltf ='), src.indexOf('return {', src.indexOf('loadGltf =')));
  assert.match(fn, /await new Promise/, 'the callback has to be awaited');
  assert.match(fn, /asset\.loadResources\(done,/, 'and the onDone passed to it resolves that promise');
  assert.match(fn, /setTimeout\(done, 8000\)/, 'with a cap, so a texture-less glTF cannot hang the dialog');
  /* The old shape must not come back. */
  assert.doesNotMatch(fn, /asset\.loadResources\(\(\) => \{\},/, 'fire-and-forget is the bug');
});

test('a Filament failure names the step it reached', () => {
  const src = readFileSync('render-filament.js', 'utf8');
  for (const step of ['loading the runtime…', 'creating the engine…', 'swap chain…', 'camera…', 'glTF loader…']) {
    assert.ok(src.includes(`bootStep('${step}')`), `the ${step} step reports itself`);
  }
  /* The dialog used to say "Starting Filament…" straight over the mount's own
     progress, so the screen never showed which step was running. */
  const engine = readFileSync('fe-cpp-engine.js', 'utf8');
  const filament = engine.slice(engine.indexOf('renderFilamentPreview'), engine.indexOf('mount.ready') + 200);
  assert.ok(!filament.includes("say('Starting Filament…')"), 'the dialog must not talk over the boot steps');
});

test('the Filament view is sized before the first frame, not only on resize', () => {
  /* A Filament View has no viewport until one is set and an unset viewport is
     0x0. Setting it only in resize() meant the first paint - and every paint
     after it, until the window was resized - happened into an empty rectangle:
     engine up, model loaded, canvas blank. The official web example sizes the
     viewport in the constructor for this reason. */
  const src = readFileSync('render-filament.js', 'utf8');
  const init = src.slice(src.indexOf('const init = async () =>'), src.indexOf('const lookAt ='));
  assert.match(init, /setViewport\(\[0, 0, bufW, bufH\]\)/, 'init sets the viewport');
  const viewportAt = init.indexOf('setViewport');
  const loopAt = init.indexOf('loop();');
  assert.ok(viewportAt > 0 && viewportAt < loopAt, 'and does it before starting the render loop');
  assert.match(init, /canvas\.width = bufW;\s*\n\s*canvas\.height = bufH;/, 'the drawing buffer is sized from the layout');
  assert.match(init, /devicePixelRatio/, 'at the device pixel ratio');
  assert.match(init, /setProjectionFov\(45, bufW \/ Math\.max\(1, bufH\)/,
    'the projection is rebuilt for the real aspect, or the image is stretched');
});

test('SwapChain is not asked for a resize it does not have', () => {
  /* SwapChain in the JS bindings has no methods at all: its surface is the
     canvas it was created from. An unguarded swapChain.resize() would throw. */
  const src = readFileSync('render-filament.js', 'utf8');
  assert.doesNotMatch(src, /swapChain\.resize\?\.\(/, 'optional-call shorthand hides that the method is missing');
  assert.ok(/typeof state\.swapChain\.resize === 'function'/.test(src) || !/swapChain\.resize\(/.test(src));
});
