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
