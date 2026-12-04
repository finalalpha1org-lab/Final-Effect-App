/* =========================================================================
 * C++ hot reload, the other half
 *
 * The page can swap a wasm instance without losing the scene (see
 * FECppEngine.reload), but something has to compile the file the moment it is
 * saved, and it has to do it somewhere a browser can see. This is that
 * something: it watches the C++ tree, rebuilds incrementally (one object per
 * changed source, then a link - a few seconds, not a full rebuild) and serves
 * the studio so a refresh, or the page's own hot-reload poll, picks the new
 * artifact up.
 *
 *   node scripts/dev-watch-cpp.mjs          # watch + serve on :3000
 *   node scripts/dev-watch-cpp.mjs --once   # build once and stop
 *   PORT=8080 node scripts/dev-watch-cpp.mjs
 *
 * In the browser console:  await FECppEngine.reload()
 * or set the page's own poll:  FECppEngine.watchForHotReload()
 * ========================================================================= */
import { execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WATCH_DIRS = ['cpp/src', 'cpp/include'];
const BUILD_SCRIPT = join(ROOT, 'scripts', 'build-cpp-wasm.mjs');
const ONCE = process.argv.includes('--once');

/* Debounce: an editor that writes a file in two passes (save, then format)
   should produce one build, not two half-built ones. */
const SETTLE_MS = 220;

function cppFiles() {
  const out = [];
  for (const dir of WATCH_DIRS) {
    const full = join(ROOT, dir);
    if (!existsSync(full)) continue;
    for (const name of readdirSync(full)) {
      if (!/\.(cpp|h|hpp|cc)$/.test(name)) continue;
      const path = join(full, name);
      try { out.push({ path, mtime: statSync(path).mtimeMs }); } catch { /* vanished */ }
    }
  }
  return out;
}

function build() {
  const started = Date.now();
  try {
    const output = execFileSync(process.execPath, [BUILD_SCRIPT], { cwd: ROOT, encoding: 'utf8' });
    const line = output.trim().split('\n').filter(Boolean).pop() || 'built';
    console.log(`[cpp-watch] ${new Date().toLocaleTimeString()}  ${((Date.now() - started) / 1000).toFixed(1)}s  ${line}`);
    return true;
  } catch (error) {
    /* A compile error is a normal state while typing: report the compiler's own
       words, keep watching, and leave the previous artifact in place so the
       running page is not left with a half-written binary. */
    const text = String(error.stdout || '') + String(error.stderr || '') || error.message;
    const firstError = text.split('\n').find((line) => /error|Error/.test(line)) || text.slice(0, 400);
    console.error(`[cpp-watch] build failed: ${firstError.trim()}`);
    return false;
  }
}

if (!ONCE) {
  /* Serving is deliberately optional: a developer who already has the preview
     running only wants the watcher, and a second listener on the same port
     would fail. A refused connection means the port is free. */
  const port = Number(process.env.PORT || 3000);
  const busy = await new Promise((resolve) => {
    const probe = createConnection({ host: '127.0.0.1', port });
    probe.setTimeout(400);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('timeout', () => { probe.destroy(); resolve(false); });
    probe.once('error', () => resolve(false));
  });
  if (busy) {
    console.log(`[cpp-watch] a preview server is already on :${port}; only watching`);
  } else {
    try {
      await import('./preview-server.mjs');
    } catch (error) {
      console.warn('[cpp-watch] could not start the preview server:', error.message);
    }
  }
  console.log('[cpp-watch] watching cpp/src and cpp/include; reload the page or call FECppEngine.reload()');
}

let known = new Map(cppFiles().map(({ path, mtime }) => [path, mtime]));
build();
if (ONCE) process.exit(0);

let timer = null;
let building = false;
setInterval(() => {
  const now = cppFiles();
  let changed = null;
  for (const { path, mtime } of now) {
    if (known.get(path) !== mtime) { changed = path; break; }
  }
  known = new Map(now.map(({ path, mtime }) => [path, mtime]));
  if (!changed || building) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    building = true;
    try { build(); } finally { building = false; }
  }, SETTLE_MS);
}, 400);
