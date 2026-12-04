import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newestExisting } from '../scripts/preview-server.mjs';

/* The preview server serves `build/client` before the source tree, because that
   is what a deploy ships. The side effect is that an edit made after the last
   build was invisible in the browser: the studio kept running yesterday's
   material while the file on disk was the new one — which reads exactly like
   "the fix did not work". The server now picks the newest copy of a file that
   exists in both places. */

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'fe-preview-'));
  const built = join(root, 'build', 'client');
  mkdirSync(built, { recursive: true });
  return { root, built };
}

test('a source edit newer than the build wins, so the preview never hides it', () => {
  const { root, built } = scratch();
  writeFileSync(join(root, 'terrain-main-02.js'), '/* new */');
  writeFileSync(join(built, 'terrain-main-02.js'), '/* old */');
  const older = new Date(Date.now() - 60000);
  utimesSync(join(built, 'terrain-main-02.js'), older, older);
  assert.equal(newestExisting([join(built, 'terrain-main-02.js'), join(root, 'terrain-main-02.js')]), join(root, 'terrain-main-02.js'));
});

test('a fresh build still wins over an untouched source', () => {
  const { root, built } = scratch();
  writeFileSync(join(root, 'terrain-main-02.js'), '/* source */');
  writeFileSync(join(built, 'terrain-main-02.js'), '/* minified */');
  const older = new Date(Date.now() - 60000);
  utimesSync(join(root, 'terrain-main-02.js'), older, older);
  assert.equal(newestExisting([join(built, 'terrain-main-02.js'), join(root, 'terrain-main-02.js')]), join(built, 'terrain-main-02.js'));
});

test('a file that only exists in one place is still served', () => {
  const { root, built } = scratch();
  writeFileSync(join(root, 'only-source.js'), '1');
  writeFileSync(join(built, 'only-build.html'), '2');
  assert.equal(newestExisting([join(built, 'only-build.html'), join(root, 'only-build.html')]), join(built, 'only-build.html'));
  assert.equal(newestExisting([join(built, 'only-source.js'), join(root, 'only-source.js')]), join(root, 'only-source.js'));
  assert.equal(newestExisting([join(built, 'missing.js'), join(root, 'missing.js')]), null);
});

test('the server resolves a real page from the repository', () => {
  /* The shipped page and the artifact both have to resolve, whichever copy is
     newest, and an import of the module must not take a port. */
  const html = newestExisting(['build/client/index.html', 'index.html']);
  const wasm = newestExisting(['build/client/fe_core_engine.wasm', 'fe_core_engine.wasm']);
  assert.ok(html && html.endsWith('index.html'));
  assert.ok(wasm && wasm.endsWith('fe_core_engine.wasm'));
});

/* The dev server's one extra route: the artifact stamp the hot reload polls. */
test('the preview server reports the artifact stamp it would serve', async (t) => {
  const http = await import('node:http');
  const { server, engineStamp } = await import('../scripts/preview-server.mjs');
  const stamp = engineStamp();
  assert.ok(stamp && stamp.bytes > 1000, 'a stamp needs a real artifact behind it');
  assert.equal(stamp.file, 'fe_core_engine.wasm');
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => server.close());
  const { port } = server.address();
  const body = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/__engine-stamp' }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text, type: res.headers['content-type'] }));
    }).on('error', reject);
  });
  assert.equal(body.status, 200);
  assert.match(body.type, /application\/json/);
  assert.deepEqual(JSON.parse(body.text), stamp);
});
