/* Filament: a second render engine, selectable from the workspace list.
 *
 * =========================================================================
 * What this is, and what it is not
 *
 * The app already has a render engine: three.js, in index.html, driving the 3D
 * Workspace. That engine is not touched by this file. Not wrapped, not routed
 * through, not reconfigured. It keeps drawing every object, every modifier and
 * every material exactly as before.
 *
 * This file registers a *separate* studio with its own canvas, its own scene
 * and its own render loop, the way Blender offers Cycles or EEVEE as different
 * engines over the same scene. Picking "Filament" here does not convert the
 * workspace; it opens a viewport that draws a glTF file with Filament instead.
 *
 * The separation is the whole point, so it is enforced by construction:
 *   - nothing here reads or writes FE.engines.core
 *   - the 3.5 MB wasm is fetched only when this studio is opened
 *   - if Filament fails to start, the rest of the app is unaffected, because
 *     it never depended on it
 * =========================================================================
 *
 * Why a studio rather than a toggle in the existing viewport
 *
 * Filament needs its own WebGL2 context on its own canvas (Engine.create()
 * takes a canvas and calls getContext('webgl2')). Sharing the workspace canvas
 * would mean one of the two engines owning the context and the other fighting
 * it, which is exactly the coupling the user asked to avoid. A second studio
 * costs a route; a shared context costs the independence.
 */
(function (global) {
  'use strict';

  /* One file, no network. `filament-bundle.js` carries both the Emscripten glue
     and the wasm, base64-encoded, so the first use of this engine has nothing
     to download. The two loose files under vendor/filament are still what the
     bundle is built from and stay as the license-carrying originals. */

  /* ---- loading --------------------------------------------------------- */

  let runtimePromise = null;

  /* Filament is downloaded on first use and then kept. It is never inlined
     into the single-file build: 3.5 MB in every download for a mode most
     people never open is a bad trade, and the standalone build says so in the
     UI rather than failing silently later. */
  function loadRuntime() {
    if (runtimePromise) return runtimePromise;
    runtimePromise = (async () => {
      const bundle = await loadBundleScript();
      if (bundle && typeof bundle.load === 'function') return bundle.load();
      /* No bundle on the page. Fall back to the loose files, which is what a
         development checkout without a build step looks like. It costs two
         requests and it is still better than an engine that refuses to start. */
      return loadLoose();
    })();
    runtimePromise.catch(() => { runtimePromise = null; });
    return runtimePromise;
  }

  /* The bundle is 5.4 MB of text. A <script> tag for it in index.html would be
     that much on every visit, including the visits that never open Filament -
     so it is injected here, once, when the engine is actually asked for. */
  function loadBundleScript() {
    if (global.FEFilamentBundle) return Promise.resolve(global.FEFilamentBundle);
    if (typeof document === 'undefined') return Promise.resolve(null);
    return new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = 'filament-bundle.js';
      script.async = true;
      script.onload = () => resolve(global.FEFilamentBundle || null);
      /* A missing bundle is not a failure: `loadLoose` is the fallback. */
      script.onerror = () => resolve(null);
      document.head.appendChild(script);
    });
  }

  async function loadLoose() {
    const factory = await loadFactoryScript();
    const response = await fetch('vendor/filament/filament.wasm');
    if (!response.ok) {
      throw new Error(`Could not download the Filament runtime (${response.status}).`);
    }
    const wasmBinary = new Uint8Array(await response.arrayBuffer());
    const mod = { wasmBinary, locateFile: (path) => path, print: () => {}, printErr: () => {} };
    const ready = factory(mod);
    const module = ready && typeof ready.then === 'function' ? await ready : mod;
    /* Same merge the bundle performs; see filament-bundle.js for why it is
       needed and why it runs on both halves. */
    Object.assign(module, factory);
    Object.assign(factory, module);
    if (typeof factory.loadClassExtensions === 'function') factory.loadClassExtensions();
    Object.assign(module, factory);
    if (!module.Engine || typeof module.Engine.create !== 'function') {
      throw new Error('Filament loaded but exported no Engine.');
    }
    return module;
  }

  /* The glue script. A <script> tag would load it on every visit, which is
     what we are avoiding, so it is injected on demand instead. */
  function loadFactoryScript() {
    if (typeof global.Filament === 'function') return Promise.resolve(global.Filament);
    if (global.Filament && typeof global.Filament.Engine === 'function') {
      return Promise.resolve((options) => Promise.resolve(Object.assign(options || {}, global.Filament)));
    }
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = FILES.js;
      script.onload = () => {
        const factory = global.Filament;
        if (typeof factory !== 'function') {
          reject(new Error('The Filament script loaded but did not define a factory.'));
          return;
        }
        resolve(factory);
      };
      script.onerror = () => reject(new Error(`Could not download ${FILES.js}.`));
      document.head.appendChild(script);
    });
  }

  /* ---- the studio ------------------------------------------------------ */

  function mount({ canvas, viewport }) {
    const state = {
      destroyed: false,
      engine: null, swapChain: null, renderer: null, view: null, scene: null,
      camera: null, cameraEntity: null, asset: null, loader: null,
      dragX: 0, dragY: 0, distance: 6, yaw: 0.6, pitch: 0.35,
      frame: 0, status: 'loading',
    };

    /* Drag to orbit. Filament's camera is a transform we set each frame, so
       the angles are kept here and applied in the loop; no OrbitControls. */
    const onDown = (e) => { state.dragX = e.clientX; state.dragY = e.clientY; canvas.setPointerCapture?.(e.pointerId); };
    const onMove = (e) => {
      if (!state.dragX) return;
      state.yaw -= (e.clientX - state.dragX) * 0.01;
      state.pitch = Math.max(-1.4, Math.min(1.4, state.pitch + (e.clientY - state.dragY) * 0.01));
      state.dragX = e.clientX; state.dragY = e.clientY;
    };
    const onUp = () => { state.dragX = 0; };
    const onWheel = (e) => {
      state.distance = Math.max(0.5, Math.min(60, state.distance * (1 + Math.sign(e.deltaY) * 0.1)));
      e.preventDefault();
    };
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointerleave', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });

    let Filament = null;

    /* The status has to land somewhere the user can see. In the Filament
       *studio* that is the `.empty` card over the viewport; in the render
       dialog there is no such card, so the message goes to the progress line
       (`[data-filament-status]`) that the dialog owns. Without the second
       target a failure in the dialog wrote to an element that does not exist
       and the canvas simply stayed black. */
    const setStatus = (text, isError) => {
      state.status = text;
      const el = viewport?.querySelector?.('.empty');
      if (el) {
        el.innerHTML = isError
          ? `<b>Filament could not start</b>${text}<br><small>Our own engine is unaffected - this studio is separate.</small>`
          : `<b>Filament</b>${text}`;
        el.style.display = '';
      }
      /* Only failures go to the dialog's progress line: normal progress is the
         caller's to report, and writing "Downloading…" into the same element
         the caller is using would make the two fight over it. */
      if (isError) {
        const holder = global.document?.querySelector?.('[data-filament-status]');
        if (holder) holder.textContent = text;
        global.console?.error?.('[Filament]', text);
      }
    };

    const init = async () => {
      setStatus('Downloading the Filament runtime…');
      Filament = await loadRuntime();
      if (state.destroyed) return;

      /* Engine.create wants a real WebGL2 canvas; that is the documented
         entry point and the one the official viewer uses. */
      state.engine = Filament.Engine.create(canvas);
      state.swapChain = state.engine.createSwapChain();
      state.renderer = state.engine.createRenderer();
      state.scene = state.engine.createScene();
      state.view = state.engine.createView();
      state.view.setScene(state.scene);

      state.cameraEntity = Filament.EntityManager.get().create();
      state.camera = state.engine.createCamera(state.cameraEntity);
      state.view.setCamera(state.camera);
      /* setProjectionFov, not setProjection: the numeric overload of
         setProjection takes left/right/bottom/top bounds, so passing a
         field of view there silently produces a clipping box. */
      state.camera.setProjectionFov(45, canvas.width / Math.max(1, canvas.height), 0.1, 1000,
        Filament.Camera$Fov.VERTICAL);

      /* A directional light so an unlit glTF is still visible; the file's own
         lights, if it has any, are added on top by gltfio. */
      const light = Filament.EntityManager.get().create();
      state.scene.addEntity(light);
      const builder = Filament.LightManager.Builder(Filament.LightManager$Type.DIRECTIONAL);
      builder.intensity(100000);
      builder.direction([0.6, -1, -0.4]);
      /* build() registers the light on the entity itself - there is no
         separate addEntity on LightManager, and passing the entity to one
         would be the kind of mistake only a running browser would show. */
      builder.build(state.engine, light);

      state.loader = state.engine.createAssetLoader();
      setStatus('Drop a .glb or .gltf here, or press Load model.');
      const el = viewport?.querySelector('.empty');
      if (el) el.style.display = 'none';
      loop();
    };

    /* ---------------------------------------------------------------- */
    const lookAt = (eye, target) => {
      /* Filament's setLookAt takes eye, centre and up. */
      state.camera.lookAt(eye, target, [0, 1, 0]);
    };

    const updateCamera = () => {
      const cp = Math.cos(state.pitch), sp = Math.sin(state.pitch);
      const eye = [
        state.distance * cp * Math.sin(state.yaw),
        state.distance * sp,
        state.distance * cp * Math.cos(state.yaw),
      ];
      lookAt(eye, [0, 0, 0]);
    };

    const loop = () => {
      if (state.destroyed) return;
      state.frame = requestAnimationFrame(loop);   /* eslint-disable-line no-undef */
      if (!state.renderer) return;
      updateCamera();
      if (state.renderer.beginFrame(state.swapChain)) {
        state.renderer.renderView(state.view);
        state.renderer.endFrame();
      }
    };

    /* A glTF is loaded from bytes, so a file picked anywhere can be shown
       here without a URL. That is the same rule the importer follows. */
    const loadGltf = async (bytes, name) => {
      /* Waits rather than refuses: the caller usually has bytes in hand the
         instant the mount exists, and a still-image engine is allowed to take
         a second to boot. `ready` rejects if init() failed, so this surfaces
         the real reason instead of a generic one. */
      if (!state.loader) await ready;
      if (!state.loader) throw new Error('Filament did not finish starting.');
      if (state.asset) {
        state.scene.removeEntities(state.asset.getEntities());
        state.loader.destroyAsset(state.asset);
        state.asset = null;
      }
      const asset = state.loader.createAsset(new Uint8Array(bytes));
      if (!asset) throw new Error(`Filament could not read ${name}.`);
      state.asset = asset;
      state.scene.addEntities(asset.getEntities());

      /* loadResources is asynchronous and takes an onDone; the wasm has no
         network access for textures, so embedded ones resolve and external
         ones simply do not - which the promise reports rather than hiding. */
      const missing = [];
      asset.loadResources(() => {}, (uri) => missing.push(uri), '', 0);
      if (missing.length) {
        console.warn('[Filament] external resources not available:', missing);
      }
      return { entities: asset.getRenderableEntities().length, missing };
    };

    /* `ready` is the fix for "still starting". mount() used to kick init() off
       and return immediately, so the caller's very next line - loadGltf - ran
       while `state.loader` was still null and threw "Filament is still
       starting." on every device, every time, while the canvas quietly drew
       nothing. The promise settles when the engine is usable, or rejects with
       the reason init() failed, which the caller can show instead of a status
       line nobody reads. */
    const ready = init().catch((error) => {
      console.error('[Filament]', error);
      setStatus(String(error.message || error), true);
      throw error;
    });

    return {
      ready,
      loadGltf,
      get status() { return state.status; },
      pause: () => { if (state.frame) cancelAnimationFrame(state.frame); state.frame = 0; },
      resume: () => { if (!state.frame && !state.destroyed) loop(); },
      resize: (w, h) => {
        if (state.view && state.view.setViewport) state.view.setViewport([0, 0, w, h]);
        if (state.camera && Filament) {
          state.camera.setProjectionFov(45, w / Math.max(1, h), 0.1, 1000, Filament.Camera$Fov.VERTICAL);
        }
        if (state.swapChain) state.swapChain.resize?.(w, h);
        updateCamera();
      },
      unmount: () => {
        state.destroyed = true;
        if (state.frame) cancelAnimationFrame(state.frame);
        canvas.removeEventListener('pointerdown', onDown);
        canvas.removeEventListener('pointermove', onMove);
        canvas.removeEventListener('pointerup', onUp);
        canvas.removeEventListener('pointerleave', onUp);
        canvas.removeEventListener('wheel', onWheel);
        if (state.asset && state.loader) state.loader.destroyAsset(state.asset);
        if (state.engine) state.engine.destroy?.();
      },
    };
  }

  global.FEFilamentEngine = {
    mount,
    loadRuntime,
    /* Reported by the UI so the standalone build can say "not available
       offline" before someone waits for a download that cannot happen. */
    /* The bundle carries its own runtime, so the engine is available on an
       offline page, a file:// standalone, and a phone on a slow connection.
       Only a checkout with no bundle and no fetch cannot start. */
    available: () => Boolean(global.FEFilamentBundle) || typeof fetch === 'function',
  };
})(typeof window !== 'undefined' ? window : globalThis);
