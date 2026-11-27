/* =========================================================================
 * Watch the dev server for a newer C++ artifact and swap it in
 *
 * The page and the watcher agree on one tiny thing: /__engine-stamp reports the
 * mtime and size of the wasm file on disk. When either moves, the artifact was
 * rebuilt, and the running engine can be replaced in place - the scene, the
 * modifiers' inputs, materials and the camera all live in three.js and are not
 * touched.
 *
 * This file is optional and inert on a host that does not serve the route (the
 * first probe 404s and the poll stops), so it is safe to ship.
 * ========================================================================= */
(() => {
  'use strict';
  const STAMP_URL = './__engine-stamp';
  const PROBE_MS = 1500;
  let timer = 0;
  let started = false;
  let current = null;

  const currentEngine = () => globalThis.FECppEngine;

  async function probe() {
    const engine = currentEngine();
    if (!engine) { stop(); return; }
    let stamp = null;
    try {
      const res = await fetch(`${STAMP_URL}?t=${Date.now().toString(36)}`, { cache: 'no-store' });
      if (!res.ok) { stop(); return; }
      stamp = await res.json();
    } catch {
      stop();
      return;
    }
    if (!stamp || !stamp.builtAt) { stop(); return; }
    const key = `${stamp.builtAt}:${stamp.bytes}`;
    if (!current) { current = key; return; }
    if (key === current) return;
    current = key;
    engine.reload?.().then((report) => {
      if (report?.ok) {
        console.info(`[FEHot] C++ reloaded · ${(report.bytes / 1024).toFixed(0)} KB · ${report.exports} exports · state restored ${report.restored ? 'yes' : 'no'}`);
        globalThis.FE?.toast?.('C++ reloaded');
      } else {
        console.warn('[FEHot] C++ reload rejected:', report?.reason || report?.missing?.slice(0, 6));
      }
    });
  }

  function stop() {
    if (!started) return;
    started = false;
    clearInterval(timer);
  }

  /* This file loads before fe-cpp-engine.js - the WASM bridge is the biggest
     file on the page and the boot sequence wants it last - so the bridge is
     picked up when it arrives rather than assumed present. A microtask is
     enough: scripts in one document are parsed and run in order, so by the
     time this task yields, fe-cpp-engine.js has registered its global. (An
     earlier version polled with setInterval, which silently never attaches in
     any environment where timers are stubbed or throttled - and left the whole
     feature dead with no error.) */
  function start(options) {
    const engine = currentEngine();
    if (!engine || typeof engine.reload !== 'function') {
      console.warn('[FEHot] the engine bridge is not loaded yet');
      return null;
    }
    const interval = Math.max(500, Number(options?.interval) || PROBE_MS);
    started = true;
    clearInterval(timer);
    current = null;
    probe();
    timer = setInterval(probe, interval);
    return { stop, running: () => started };
  }

  function attach(engine) {
    if (!engine || engine.__hotReloadAttached) return !!engine;
    engine.__hotReloadAttached = true;
    engine.watchForHotReload = start;
    engine.stopHotReloadWatch = stop;
    return true;
  }

  /* Available immediately, whichever order the scripts run in: `start()` is the
     only thing that needs the bridge, and it looks the bridge up when called. */
  globalThis.FEHotReload = {
    start,
    stop,
    engine: () => currentEngine()
  };

  const kickOff = () => {
    attach(currentEngine());
    try {
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('hot')) start();
    } catch { /* no location: a worker or a test harness */ }
  };
  /* Already loaded (this file moved after the bridge): attach now. Otherwise
     the microtask above the parser's next task does it. */
  if (!attach(currentEngine())) Promise.resolve().then(kickOff);
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('load', kickOff, { once: true });
  }
})();
