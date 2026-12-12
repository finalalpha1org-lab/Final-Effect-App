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
 *   - the runtime is loaded only when this studio is opened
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

  /* The runtime lives in filament-bundle.js and is injected on first use, so
     the 5.4 MB is not paid by the visits that never open this studio - and the
     offline build still has the engine, because the file ships with the app. */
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
      /* What the camera orbits. The workspace is centred on the origin, but a
         loaded glTF need not be, so this is set from its bounds on load. */
      target: [0, 0, 0],
      fitRadius: 0,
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
          ? `<b>Filament could not start</b><br>${text}<br><small>Our own engine is unaffected - this studio is separate.</small>`
          : `<b>${text}</b>`;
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

    /* Each step reports itself, so a failure names the step that failed instead
       of a generic "Filament failed". The status goes to the progress line in
       the render dialog and to the .empty card in the studio. */
    const bootStep = (text) => setStatus('Filament: ' + text);

    const init = async () => {
      bootStep('loading the runtime…');
      Filament = await loadRuntime();
      if (state.destroyed) return;
      bootStep('creating the engine…');

      /* Engine.create wants a real WebGL2 canvas; that is the documented
         entry point and the one the official viewer uses. */
      /* preserveDrawingBuffer is not an optimisation here, it is the difference
         between a saved image and a blank one. A WebGL canvas without it is
         only readable inside the frame that drew it, and Save Image encodes the
         canvas long after the frame ended - so toBlob hands back an empty
         picture, or an all-black one, and the file that lands on the phone is
         not what the user was looking at. The second argument is the context
         attributes object, and this is the documented way to pass it. */
      state.engine = Filament.Engine.create(canvas, {
        preserveDrawingBuffer: true,
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
      bootStep('swap chain…');
      state.swapChain = state.engine.createSwapChain();
      state.renderer = state.engine.createRenderer();
      /* The default clear is transparent black, which on a dark dialog is
         indistinguishable from "nothing was rendered". An opaque background
         makes an empty frame obviously empty instead of looking like a failed
         canvas, and it matches what the other two engines output. */
      try {
        state.renderer.setClearOptions({ clearColor: [0.045, 0.055, 0.08, 1], clear: true });
      } catch (error) {
        console.warn('[Filament] could not set the clear colour:', error);
      }
      state.scene = state.engine.createScene();
      state.view = state.engine.createView();
      state.view.setScene(state.scene);
      bootStep('camera…');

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

      /* A directional light alone is not enough, and this is the bug behind
         "it renders but there is nothing to see". Filament's PBR materials get
         their ambient term from an indirect light; without one, every surface
         facing away from the single directional light gets no light at all, and
         a workspace mesh - which is what this feeds it - has no baked
         environment. The scene then draws, the frame is presented, and the
         canvas is black: the counters say two drawables while the user sees
         nothing. A constant spherical-harmonics irradiance needs no cubemap,
         no KTX download and no asset fetch, which is why it is the right tool
         here rather than a IBL file the app does not ship. */
      try {
        const bands = new Float32Array(9 * 3);
        /* L0 is the average of the environment: a neutral sky, slightly cool,
           so a white material reads as a lit object rather than a silhouette. */
        bands[0] = 0.60; bands[1] = 0.66; bands[2] = 0.78;
        const ibl = Filament.IndirectLight.Builder()
          .irradianceSh(3, bands)
          .intensity(30000)
          .build(state.engine);
        state.scene.setIndirectLight(ibl);
        state.indirectLight = ibl;
      } catch (error) {
        /* A build without the IBL entry point must still draw under the
           directional light; failing to boot here would be worse. */
        console.warn('[Filament] no indirect light:', error);
      }

      /* A Filament View has no viewport of its own until one is set, and an
         unset viewport is 0x0 - a renderer that draws nothing, on every device,
         however many entities are in the scene. The resize() method already
         set it, but that only ran on a window resize, so the first paint after
         boot happened with an empty viewport. Setting it here, before the loop
         starts, is what makes anything visible at all. */
      /* The drawing buffer is what the swap chain draws into, so this is the
         real resolution. It used to be taken from canvas.clientWidth - but this
         canvas is `width:auto; max-width:100%; max-height:54dvh` inside a flex
         stage, so its laid-out size comes *from* the buffer size it already
         had. Asking it for its size and writing that back is a fixed point that
         converges on a sliver: the dialog reported 180x319 on a phone, a
         postage stamp in a stage several times larger. The stage is the element
         that has a real box, so measure that. */
      const stage = canvas.parentElement;
      const dpr = Math.min(2, Math.max(1, global.devicePixelRatio || 1));
      const stageW = (stage && stage.clientWidth) || canvas.width || 1;
      const stageH = (stage && stage.clientHeight) || canvas.height || 1;
      const boxW = Math.max(1, Math.min(stageW, 1024 * 2));
      const boxH = Math.max(1, Math.min(stageH, 1024 * 2));
      const bufW = Math.max(1, Math.round(boxW * dpr));
      const bufH = Math.max(1, Math.round(boxH * dpr));
      /* Pinning the CSS box to the size just measured keeps the element from
         feeding its own layout back into the next measurement. */
      canvas.style.width = boxW + 'px';
      canvas.style.height = boxH + 'px';
      canvas.width = bufW;
      canvas.height = bufH;
      if (typeof state.view.setViewport === 'function') {
        state.view.setViewport([0, 0, bufW, bufH]);
      }
      /* The projection was built from the attribute aspect (450x800); with the
         real buffer in place it has to be rebuilt or the image is stretched. */
      state.camera.setProjectionFov(45, bufW / Math.max(1, bufH), 0.1, 1000,
        Filament.Camera$Fov.VERTICAL);

      bootStep('glTF loader…');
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
      /* The orbit is built around the scene's own centre and scaled to its
         size. A fixed distance and a fixed origin only work for a unit object
         at the origin; a workspace export can be metres across, and a camera
         6 units away from a 40-unit model sees nothing at all. */
      const cp = Math.cos(state.pitch), sp = Math.sin(state.pitch);
      const t = state.target;
      const eye = [
        t[0] + state.distance * cp * Math.sin(state.yaw),
        t[1] + state.distance * sp,
        t[2] + state.distance * cp * Math.cos(state.yaw),
      ];
      lookAt(eye, t);
    };

    const loop = () => {
      if (state.destroyed) return;
      state.frame = requestAnimationFrame(loop);   /* eslint-disable-line no-undef */
      if (!state.renderer) return;
      updateCamera();
      /* The return value is kept, not discarded. A renderer that refuses the
         frame - which is what happens when the surface it was given does not
         match the canvas - is silently "rendering nothing" otherwise, and that
         is indistinguishable from a scene with no geometry in it. */
      state.lastFrameBegun = !!state.renderer.beginFrame(state.swapChain);
      if (state.lastFrameBegun) {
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

      /* Point the camera at what was actually loaded. The workspace is centred
         on the origin and unit-sized, but an imported glTF is whatever the file
         says, and a camera aimed at a fixed origin with a fixed distance is
         how a perfectly loaded model ends up off screen. */
      try {
        const box = asset.getBoundingBox ? asset.getBoundingBox() : null;
        if (box && box.min && box.max) {
          const min = box.min, max = box.max;
          const centre = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
          const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
          state.target = centre;
          state.fitRadius = extent / 2;
          /* Distance that just fits a 45 degree vertical field of view, with a
             little margin so the model is not flush with the frame edge. */
          state.distance = (state.fitRadius / Math.tan(22.5 * Math.PI / 180)) * 1.6;
          state.distance = Math.max(0.5, Math.min(500, state.distance));
        }
      } catch (error) {
        console.warn('[Filament] could not read the asset bounds:', error);
      }

      /* loadResources is asynchronous and takes an onDone; the wasm has no
         network access for textures, so embedded ones resolve and external
         ones simply do not - which the promise reports rather than hiding. */
      /* `loadResources` is asynchronous and takes an onDone. It used to be
         called and then ignored, so this returned before a single texture had
         been decoded: the entities were in the scene but had nothing to draw
         with, which is a model that is loaded and invisible. Wait for the
         callback, with the resource ids collected as they fail. */
      const missing = [];
      await new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        try {
          asset.loadResources(done, (uri) => missing.push(uri), '', 0);
        } catch (error) {
          console.warn('[Filament] loadResources threw:', error);
          done();
        }
        /* A glTF with no external textures - the usual case for a workspace
           export - may never call back, and blocking the dialog on that is
           worse than drawing without it. */
        setTimeout(done, 8000);
      });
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
      /* Exposed for tests and for the diagnostics panel: the live engine state
         is the only way to answer "did it draw" without a browser fingerprint.
         Nothing in the app writes to this object. */
      debugState: () => ({
        hasRenderer: !!state.renderer,
        hasSwapChain: !!state.swapChain,
        hasView: !!state.view,
        hasCamera: !!state.camera,
        hasIndirectLight: !!state.indirectLight,
        viewport: state.view && state.view.getViewport ? Array.from(state.view.getViewport() || []) : null,
        buffer: [canvas.width, canvas.height],
        sceneRenderables: state.scene && state.scene.getRenderableCount ? state.scene.getRenderableCount() : null,
        distance: state.distance,
        target: state.target,
        lastFrameBegun: state.lastFrameBegun,
      }),
      get status() { return state.status; },
      pause: () => { if (state.frame) cancelAnimationFrame(state.frame); state.frame = 0; },
      resume: () => { if (!state.frame && !state.destroyed) loop(); },
      resize: (w, h) => {
        /* The callers pass CSS pixels; the viewport is in drawing-buffer
           pixels, and a HiDPI phone would otherwise render into a quarter of
           its canvas - a small image in the corner of a black frame. */
        const dpr = Math.min(2, Math.max(1, global.devicePixelRatio || 1));
        const bw = Math.max(1, Math.round(w * dpr));
        const bh = Math.max(1, Math.round(h * dpr));
        if (canvas.width !== bw) canvas.width = bw;
        if (canvas.height !== bh) canvas.height = bh;
        if (state.view && state.view.setViewport) state.view.setViewport([0, 0, bw, bh]);
        if (state.camera && Filament) {
          state.camera.setProjectionFov(45, w / Math.max(1, h), 0.1, 1000, Filament.Camera$Fov.VERTICAL);
        }
          /* There is no swapChain.resize in the JS bindings - SwapChain has no
           methods at all. Its surface comes from the canvas it was created
           for, so resizing the drawing buffer here is what actually resizes
           the surface; the optional call is kept only for builds that do
           expose one. */
        if (state.swapChain && typeof state.swapChain.resize === 'function') {
          state.swapChain.resize(w, h);
        }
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
        if (state.indirectLight) state.engine?.destroyIndirectLight?.(state.indirectLight);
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
