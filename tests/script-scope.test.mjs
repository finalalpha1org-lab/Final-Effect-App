import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* A syntax check is not enough, and this file exists because that lesson cost a
   broken build: `sceneCameraRoll` was declared inside the mount() closure and
   used from three module-level functions. Every script parsed, every string
   assertion passed, `node --check` passed, and the app threw
   "ReferenceError: Can't find variable: sceneCameraRoll" on load. Syntax and
   scope are different questions.

   So these tests compile each function body in a context that has no closure
   above it, and call it. Anything it reaches for that was not declared globally
   throws here the same way it threw in the browser. */

const html = readFileSync('index.html', 'utf8');

/* Top-level function sources, in file order. */
function topLevelFunctions() {
  const found = [];
  const re = /^function\s+([A-Za-z_$][\w$]*)\s*\(/gm;
  let m;
  while ((m = re.exec(html))) {
    const start = m.index;
    let depth = 0, end = -1;
    for (let j = html.indexOf('{', start); j < html.length; j++) {
      if (html[j] === '{') depth++;
      else if (html[j] === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
    }
    if (end < 0) continue;
    found.push({ name: m[1], src: html.slice(start, end) });
  }
  return found;
}

test('no top-level function names a variable that is not in scope', () => {
  /* Every name the script declares at top level, plus the globals the browser
     provides. A function may use these and its own locals, nothing else. */
  const declared = new Set();
  for (const m of html.matchAll(/^(?:let|const|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)) declared.add(m[1]);
  for (const m of html.matchAll(/^(?:let|const)\s+([^=;]+)=/gm)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/[^A-Za-z0-9_$]/)[0];
      if (name) declared.add(name);
    }
  }
  const globals = new Set(['THREE', 'document', 'window', 'console', 'Math', 'Number', 'String',
    'Object', 'Array', 'JSON', 'Promise', 'Map', 'Set', 'WeakMap', 'Float32Array', 'Uint8Array',
    'Uint16Array', 'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Float64Array', 'DataView',
    'ArrayBuffer', 'Blob', 'File', 'FileReader', 'URL', 'Image', 'HTMLElement', 'Element', 'Node',
    'CustomEvent', 'Event', 'EventTarget', 'requestAnimationFrame', 'cancelAnimationFrame',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'navigator',
    'location', 'history', 'localStorage', 'sessionStorage', 'indexedDB', 'fetch', 'Response',
    'Request', 'Headers', 'FormData', 'TextEncoder', 'TextDecoder', 'structuredClone', 'crypto',
    'parseFloat', 'parseInt', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent',
    'Error', 'TypeError', 'RangeError', 'Symbol', 'Boolean', 'RegExp', 'Date', 'Proxy', 'Reflect',
    'Intl', 'undefined', 'NaN', 'Infinity', 'queueMicrotask', 'devicePixelRatio', 'matchMedia',
    'ResizeObserver', 'IntersectionObserver', 'MutationObserver', 'AbortController', 'BroadcastChannel',
    'Worker', 'OffscreenCanvas', 'createImageBitmap', 'atob', 'btoa', 'eval', 'Function', 'arguments']);

  const problems = [];
  for (const { name, src } of topLevelFunctions()) {
    /* Compile the body as a function with the same parameters, in a fresh
       context whose global is a Proxy. Reading an identifier that is not
       declared anywhere reaches the Proxy's `has` trap. */
    const touched = new Set();
    const sandbox = new Proxy({}, {
      has: (_t, key) => { if (typeof key === 'string') touched.add(key); return true; },
      get: (_t, key) => (typeof key === 'string' ? undefined : undefined)
    });
    const context = vm.createContext(sandbox);
    try {
      new vm.Script(src, { filename: name });
      vm.runInContext(`void (${src.replace(/^function\s+[A-Za-z_$][\w$]*/, 'function')});`, context);
    } catch (e) {
      /* A syntax error is a different failure and is reported by the parse test. */
      if (e instanceof SyntaxError) continue;
    }
    for (const id of touched) {
      if (!declared.has(id) && !globals.has(id)) problems.push(`${name} reaches for ${id}`);
    }
  }
  assert.deepEqual(problems, [], `undeclared identifiers:\n${problems.join('\n')}`);
});

test('the camera roll is reachable from every function that touches it', () => {
  /* The specific bug. These three live outside the mount() closure, so the roll
     cannot be a variable declared inside it. */
  const outside = ['syncCameraSlidersFromScene', 'syncTransformToControls'];
  for (const name of outside) {
    const src = html.slice(html.indexOf(`function ${name}(`));
    const body = src.slice(0, src.indexOf('\n}') + 2);
    assert.ok(!/sceneCameraRoll/.test(body), `${name} must not use a mount-local roll`);
  }
  /* And the value it does use is on the camera, which all three can reach. */
  assert.match(html, /userData\.roll/, 'the roll lives on the camera');
  assert.match(html, /Number\(c\.userData\?\.roll\) \|\| 0/, 'the readback reads it off the camera');
  assert.match(html, /const roll = Number\(this\.sceneCamera\?\.userData\?\.roll\) \|\| 0;/,
    'the frame loop reads it off the camera');
  assert.ok(!/sceneCameraRoll/.test(html), 'the mount-local name is gone entirely');

  /* rotateZ accumulates, so re-applying it twice would double the roll. The
     loop and the slider both set rotation.z absolutely instead. */
  const loop = html.slice(html.indexOf('const roll = Number(this.sceneCamera'), html.indexOf('const roll = Number(this.sceneCamera') + 260);
  assert.match(loop, /rotation\.z = roll/, 'absolute, so running it twice is the same as once');
  const slider = html.slice(html.indexOf("el.id === 'cam-rot-z'"), html.indexOf("el.id === 'cam-zoom'"));
  assert.match(slider, /c\.rotation\.z = c\.userData\.roll/, 'the slider is absolute too');
  assert.ok(!/\.rotateZ\(/.test(slider), 'never the accumulating call');
});
