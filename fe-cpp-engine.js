/* =========================================================================
 * Final Effect 3D — Thin HTML/JS Bridge for the C++20 Core Engine (WASM)
 * Connects Keyframe Animation Studio, Progressive C++ Path Tracer & Eevee
 * Post-FX Render Engine, C++ Mesh Sculpt/Vertex Paint, Mobile Touch HUD,
 * Adaptive Mobile GPU Governor, and Cross-Platform PWA Installability.
 * ========================================================================= */
(function () {
  'use strict';

  const CH = {
    POS_X: 0, POS_Y: 1, POS_Z: 2,
    ROT_X: 3, ROT_Y: 4, ROT_Z: 5,
    SCL_X: 6, SCL_Y: 7, SCL_Z: 8,
    EXTRA_A: 9, EXTRA_B: 10, COUNT: 11
  };



  const RAD2DEG = 180 / Math.PI;
  const DEG2RAD = Math.PI / 180;

  /* -----------------------------------------------------------------------
   * 1. C++20 WASM Loader & Linear Memory Marshal
   * ----------------------------------------------------------------------- */

  /* Kernels the shell expects from fe_core_engine.wasm. A deployment that serves
     an older artifact still boots (the ABI is forwards compatible), but the
     benchmark has to say exactly which subsystem is missing instead of a vague
     "unavailable". */
  const REQUIRED_KERNELS = Object.freeze({
    animation: ['fe_anim_insert_keyframe', 'fe_anim_evaluate_channel', 'fe_anim_bake_samples'],
    render: ['fe_render_trace_samples', 'fe_render_resolve_rgba8', 'fe_render_denoise', 'fe_render_update_convergence'],
    volumetrics: ['fe_vol_init', 'fe_vol_step', 'fe_vol_surface', 'fe_vol_stats_ptr', 'fe_vol_density_ptr', 'fe_vol_grid_size'],
    modifiers: ['fe_mod_begin', 'fe_mod_subdivide', 'fe_mod_lattice_apply', 'fe_mod_shrinkwrap',
      'fe_mod_vgroup_ptr', 'fe_mod_set_vgroup'],
    simulation: ['fe_sim_bake_compress', 'fe_sim_xpbd_deformable_step', 'fe_sim_liquid_pbf_step', 'fe_sim_pyro_step'],
    /* What the exporters, the sequence packer, the volume atlas and the TAA /
       fire-colour maths call through the bridge. If one of these is missing the
       JavaScript fallback still runs, but the benchmark says so by name. */
    packaging: ['fe_export_bake', 'fe_export_bake_instanced', 'fe_zip_crc32',
      'fe_volatlas_pack', 'fe_volatlas_pack_library', 'fe_volatlas_sample',
      'fe_volatlas_frame_at', 'fe_volatlas_parse_library',
      'fe_writer_obj_mesh', 'fe_writer_mtl_material'],
    renderMaths: ['fe_taa_halton', 'fe_taa_jitter', 'fe_taa_project',
      'fe_color_blackbody_rgb', 'fe_color_blackbody_lut'],
    /* The face law (cpp/src/fe_poly.cpp): what Object Mode's wireframe, See
       through and the selection outline are built from. Edit Mode has asked the
       engine for its faces for a while; an artifact without these is the one
       where the two views disagree, so the benchmark names it. */
    faces: ['fe_poly_begin', 'fe_poly_build', 'fe_poly_face_count',
      'fe_poly_face_start_ptr', 'fe_poly_face_ring_ptr', 'fe_poly_edge_ptr',
      'fe_poly_kind_counts_ptr', 'fe_poly_weld_rep_ptr']
  });

  function describeArtifact(exportsObject, byteLength = 0) {
    const names = exportsObject ? Object.keys(exportsObject) : [];
    const available = new Set(names);
    const missing = [];
    const modules = {};
    for (const [module, kernels] of Object.entries(REQUIRED_KERNELS)) {
      const absent = kernels.filter(kernel => !available.has(kernel));
      modules[module] = absent.length === 0;
      for (const kernel of absent) missing.push(kernel);
    }
    return {
      bytes: byteLength,
      exports: names.length,
      missing,
      modules,
      complete: missing.length === 0
    };
  }

  const FECppEngine = {
    ready: false,
    wasm: null,
    exports: null,
    memory: null,
    loadError: null,
    autoKey: false,
    currentInterp: 0, // 0=Bezier Smooth
    sculptState: {
      activeMode: 'object',
      brush: 0, // 0=Draw, 1=Smooth, 2=Inflate, 3=Pinch, 4=Flatten, 5=Grab
      invert: false,
      radius: 0.48,
      strength: 0.55,
      symmetryX: true,
      paintColor: '#6366f1',
      strokeActive: false,
      lastLocalHit: null
    },
    renderState: {
      engine: 'cycles_cpp', // 'cycles_cpp' | 'eevee_cpp'
      /* These defaults are the panel's own initial values. They used to differ
         (9:16 and 32 SPP), so anything that read the state before the first
         render - the range readout, the preview window - described a render the
         dialog was not showing. */
      aspectPreset: '16:9', // the panel's default: 16:9, 9:16, 1:1 or 21:9
      resScale: 'hd',       // 'draft' | 'hd' | 'fhd'
      targetSamples: 8,
      bounces: 2,
      tonemap: 0,           // 0=ACES, 1=AgX, 2=Reinhard, 3=Filmic, 4=Linear
      exposure: 1.25,
      contrast: 1.05,
      saturation: 1.08,
      temperature: 0.0,
      bloom: 0.22,
      vignette: 0.18,
      chromatic: 0.0,
      grain: 0.02,
      shadowCatcher: true,
      isRendering: false,
      isSequenceRendering: false,
      cancelRequested: false,
      previewBlocked: false,
      denoise: true,
      renderToken: 0,
      rafId: 0
    },
    objectSlots: new Map([
      ['cube', 0],
      ['camera', 1],
      ['light', 2]
    ]),
    nextCustomSlot: 3,
    deferredInstallPrompt: null,
    gpuModeOverride: 0, // 0=Auto, 1=Low, 2=Medium, 3=High
    lastPerfUpdate: 0,
    lastFrameTick: performance.now(),

    async init() {
      if (this.ready && this.exports) return this.exports;
      const mountWasmBuffer = async buf => {
        const mod = await WebAssembly.compile(buf);
        const inst = await WebAssembly.instantiate(mod, {});
        const exp = inst.exports;
        if (typeof exp.fe_core_abi_version !== 'function' || exp.fe_core_abi_version() !== 1) {
          throw new Error('Unexpected engine ABI version');
        }
        this.wasm = inst;
        this.exports = exp;
        this.memory = exp.memory;
        this.ready = true;
        this.loadError = null;
        /* Cached scratch blocks belong to the instance that allocated them. */
        this._scratch = null;
        this.artifactBytes = typeof buf === 'object' && buf ? (buf.byteLength || buf.length || 0) : 0;
        this.artifact = describeArtifact(exp, this.artifactBytes);
        if (!this.artifact.complete) {
          console.warn('[FECppEngine] Engine artifact is missing kernels:', this.artifact.missing.join(', '));
        }
        exp.fe_anim_reset();
        exp.fe_touch_reset();
        exp.fe_perf_reset();
        updateCppStatusBadges();
        return exp;
      };

      /* Support 1-file Standalone Portable HTML mode (works on file:// & mobile Downloads!) */
      if (typeof window !== 'undefined' && typeof window.__FE_CPP_WASM_BASE64__ === 'string' && window.__FE_CPP_WASM_BASE64__.length > 64) {
        try {
          const bin = atob(window.__FE_CPP_WASM_BASE64__);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return await mountWasmBuffer(bytes.buffer);
        } catch (err) {
          console.warn('[FECppEngine] Embedded WASM decode failed, trying network:', err);
        }
      }

      /* Both candidates are tried, and the one with the most kernels wins. The
         repo ships the ABI-checked binary at ./wasm/fe_core_engine.wasm, while
         ./fe_core_engine.wasm is an untracked copy written by the C++ build -
         so a host that kept an old root copy from an earlier deploy must never
         shadow the current artifact. */
      const urls = ['./fe_core_engine.wasm', './wasm/fe_core_engine.wasm'];
      let lastErr = null;
      let best = null;
      for (const rel of urls) {
        try {
          const url = new URL(rel, document.baseURI || window.location.href).href;
          const res = await fetch(url, { cache: 'no-cache' });
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${rel}`);
          const buf = await res.arrayBuffer();
          await mountWasmBuffer(buf);
          if (!best || this.artifact.exports > best.artifact.exports) best = { url, buf, artifact: this.artifact };
          if (this.artifact.complete) { this.artifactSource = rel; return this.exports; }
        } catch (err) {
          lastErr = err;
        }
      }
      if (best) {
        /* Keep the richest artifact found, even if no candidate is complete. */
        if (this.artifact?.exports !== best.artifact.exports) await mountWasmBuffer(best.buf);
        this.artifactUrl = best.url;
        this.artifactSource = 'best of ' + urls.join(' + ');
        /* An installed client can still hold an older binary in a browser or
           proxy cache: retry once with a cache-busting query before giving up. */
        await this.ensureFreshArtifact();
        if (!this.artifact?.complete) this.warnStaleArtifact();
        return this.exports;
      }
      this.loadError = lastErr;
      console.warn('[FECppEngine] Could not load fe_core_engine.wasm:', lastErr);
      updateCppStatusBadges();
      return null;
    },

    /* Re-fetch the artifact with a cache-busting query and swap it in when it
       carries more kernels than the copy already in memory. Returns true when
       the engine now has every kernel the shell needs. */
    async ensureFreshArtifact({ force = false } = {}) {
      if (!this.artifact || (this.artifact.complete && !force)) return this.artifact?.complete ?? false;
      if (typeof fetch !== 'function') return false;
      const base = this.artifactUrl || new URL('./fe_core_engine.wasm', document.baseURI || window.location.href).href;
      const bust = `${base}${base.includes('?') ? '&' : '?'}v=${Date.now().toString(36)}`;
      try {
        const res = await fetch(bust, { cache: 'reload' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const mod = await WebAssembly.compile(buf);
        const inst = await WebAssembly.instantiate(mod, {});
        const next = describeArtifact(inst.exports, buf.byteLength);
        if (!force && next.exports <= (this.artifact?.exports || 0)) {
          return this.artifact?.complete ?? false;
        }
        if (typeof inst.exports.fe_core_abi_version !== 'function' || inst.exports.fe_core_abi_version() !== 1) {
          throw new Error('Unexpected engine ABI version');
        }
        this.wasm = inst;
        this.exports = inst.exports;
        this.memory = inst.exports.memory;
        this.ready = true;
        this.loadError = null;
        /* A different instance is different linear memory: every cached
           scratch pointer now points at nothing. */
        this._scratch = null;
        this.artifact = next;
        this.artifactSource = 'cache-busted refetch';
        inst.exports.fe_anim_reset?.();
        inst.exports.fe_touch_reset?.();
        inst.exports.fe_perf_reset?.();
        updateCppStatusBadges();
        return next.complete;
      } catch (error) {
        console.warn('[FECppEngine] Artifact refresh failed:', error);
        return this.artifact?.complete ?? false;
      }
    },

    /* ---------------------------------------------------------------------
     * C++ hot reload
     *
     * A new WebAssembly instance cannot be patched into a live one: linear
     * memory, globals and the table belong to the instance that was compiled.
     * What *can* be swapped is everything the shell keeps in JavaScript, so
     * `reload` serialises the studio state (keyframes, the object slot map),
     * compiles the artifact the dev server just wrote, installs it, restores
     * the state into the new memory and re-runs the modifier stack. Geometry,
     * materials and the scene live in three.js and never move, which is the
     * whole reason this works without a page reload.
     * ------------------------------------------------------------------- */
    canHotReload() {
      return typeof fetch === 'function' && typeof WebAssembly === 'object';
    },

    /* The state that lives inside the engine, as plain JSON-safe values. */
    captureEngineState() {
      const state = { animation: null, objectSlots: null, nextCustomSlot: this.nextCustomSlot };
      try { state.animation = this.serializeAnimation(); } catch { state.animation = null; }
      state.objectSlots = {};
      for (const [id, slot] of this.objectSlots.entries()) state.objectSlots[id] = slot;
      return state;
    },

    restoreEngineState(state) {
      if (!state || !this.ready) return false;
      if (state.objectSlots && typeof state.objectSlots === 'object') {
        this.objectSlots.clear();
        let maxSlot = 2;
        for (const [id, slot] of Object.entries(state.objectSlots)) {
          const value = Number(slot);
          if (!Number.isFinite(value) || value < 0 || value >= 96) continue;
          this.objectSlots.set(id, value);
          if (value > maxSlot) maxSlot = value;
        }
        this.nextCustomSlot = Number.isFinite(state.nextCustomSlot)
          ? Math.min(95, Math.max(3, state.nextCustomSlot)) : Math.min(95, maxSlot + 1);
      }
      if (state.animation) {
        try { this.deserializeAnimation(state.animation); } catch { /* nothing to restore */ }
      }
      return true;
    },

    /* What the viewport has to be told after the engine underneath it changed.
       Kept here rather than in the caller so the watch script and the console
       command do exactly the same thing. */
    refreshAfterHotReload() {
      const rebuildStack = () => {
        const meshes = typeof window.getAllSceneMeshes === 'function' ? window.getAllSceneMeshes() : [];
        for (const mesh of meshes) {
          if (!mesh?.isMesh || !mesh.userData) continue;
          const stack = mesh.userData.modStack || [];
          if (!stack.some((mod) => mod.enabled)) continue;
          mesh.userData.forceModUpdate = true;
          try { window.updateModifiersOnScene?.(mesh); } catch (error) {
            console.warn('[FECppEngine] Modifier rebuild after hot reload failed:', error);
          }
        }
      };
      /* A mesh the user is editing right now is uploaded, not evaluated: the
         newer kernel has the vertex table of the older one, so re-upload it
         instead of rebuilding a stack it does not own. */
      const editMode = window.FEEditMode;
      if (editMode && typeof editMode.isActive === 'function' && editMode.isActive()) {
        const target = typeof editMode.target === 'function' ? editMode.target() : null;
        if (target) { try { editMode.enter?.(); } catch { /* already in */ } }
      } else {
        rebuildStack();
      }
      try { window.applyMeshSelectionOutline?.(window.FE?.getActiveObjectId?.() || undefined); } catch { /* no selection */ }
      try { refreshAnimationStudioUI(); } catch { /* sheet closed */ }
      if (typeof window.renderTimelineRulerCanvas === 'function') {
        try { window.renderTimelineRulerCanvas(); } catch { /* no ruler */ }
      }
    },

    /* Replace the running instance with the artifact at `url` (default: the
       same file the engine booted from, with a cache-busting query). Returns a
       report instead of throwing, because the caller is usually a console
       command or a dev watch script that has nothing useful to do with a
       stack trace. */
    async reload(url) {
      if (!this.canHotReload()) return { ok: false, reason: 'fetch or WebAssembly is unavailable' };
      const previous = this.artifact;
      const previousExports = this.exports;
      const previousMemory = this.memory;
      const state = this.captureEngineState();
      const target = new URL(url || this.artifactUrl || './fe_core_engine.wasm',
        (typeof document !== 'undefined' && document.baseURI) || (typeof location !== 'undefined' ? location.href : 'http://localhost/'));
      target.searchParams.set('hot', Date.now().toString(36));
      let instance;
      let bytes = 0;
      try {
        const res = await fetch(target.href, { cache: 'no-store' });
        if (!res.ok) return { ok: false, reason: `HTTP ${res.status} for ${target.href}` };
        const buffer = await res.arrayBuffer();
        bytes = buffer.byteLength;
        const module = await WebAssembly.compile(buffer);
        instance = await WebAssembly.instantiate(module, {});
      } catch (error) {
        /* Nothing has been touched yet: the old instance is still whole. */
        return { ok: false, reason: String(error?.message || error) };
      }
      const exp = instance.exports;
      if (typeof exp.fe_core_abi_version !== 'function' || exp.fe_core_abi_version() !== 1) {
        instance = null; /* let the candidate go: the live one stays */
        return { ok: false, reason: 'the new artifact is not ABI v1' };
      }
      /* From here the swap is unconditional: the compiled artifact has been
         accepted, so a failure to restore state is reported, not rolled back -
         half an engine is worse than a fresh one. */
      this.wasm = instance;
      this.exports = exp;
      this.memory = exp.memory;
      this.ready = true;
      this.loadError = null;
      this._scratch = null;
      this.artifactBytes = bytes;
      this.artifact = describeArtifact(exp, bytes);
      this.artifactSource = `hot reload ${new Date().toLocaleTimeString()}`;
      this._staleWarned = false;
      /* The kernel's own globals: every subsystem keeps per-session counters,
         and the arena the previous instance allocated no longer exists. */
      for (const name of ['fe_anim_reset', 'fe_touch_reset', 'fe_perf_reset', 'fe_edit_reset']) {
        try { exp[name]?.(); } catch { /* optional in an older artifact */ }
      }
      const restored = this.restoreEngineState(state);
      updateCppStatusBadges();
      this.refreshAfterHotReload();
      /* Keep a handle on the retired pair so a caller can prove the swap. */
      const retired = { exports: previousExports, memory: previousMemory, artifact: previous };
      if (!this.artifact.complete) this.warnStaleArtifact();
      return {
        ok: this.artifact.complete,
        bytes,
        exports: this.artifact.exports,
        missing: this.artifact.missing,
        restored,
        retiredExports: retired.exports ? Object.keys(retired.exports).length : 0,
        memory: exp.memory.buffer.byteLength
      };
    },

    /* Human readable one-liner used by the benchmark and the diagnostics sheet. */
    artifactSummary() {
      const a = this.artifact;
      if (!a) return 'Engine artifact not loaded';
      const size = a.bytes ? `${(a.bytes / 1024).toFixed(0)} KB · ` : '';
      return `${size}${a.exports} exports${a.complete ? '' : ` · missing ${a.missing.length} kernel${a.missing.length === 1 ? '' : 's'}`}`;
    },

    requiresDeploymentRefresh() {
      return !!this.artifact && !this.artifact.complete;
    },

    /* Console only, on purpose: the shell shows no engine/version chrome, so the
       stale-binary story is told where the user asked for it - the benchmark
       sheet, which owns the banner and the Repair Engine button. */
    warnStaleArtifact() {
      if (this._staleWarned) return;
      this._staleWarned = true;
      console.warn('[FECppEngine] Outdated engine artifact:', this.artifactSummary());
    },

    allocF32(length) {
      const ptr = this.exports.fe_malloc(length * 4);
      return { ptr, view: new Float32Array(this.memory.buffer, ptr, length) };
    },

    allocU32(length) {
      const ptr = this.exports.fe_malloc(length * 4);
      return { ptr, view: new Uint32Array(this.memory.buffer, ptr, length) };
    },

    allocU8(length) {
      const ptr = this.exports.fe_malloc(length);
      return { ptr, view: new Uint8Array(this.memory.buffer, ptr, length) };
    },

    /* A named block of engine memory that survives between calls. The heap is a
       bump allocator that never gives a byte back, so a kernel that is called
       once per frame must reuse its buffer instead of asking again: the slot
       keeps its pointer and only asks for more when the request outgrows it.
       Never cache a view - memory growth detaches it; make views from `ptr`
       when you need one. */
    scratch(name, bytes) {
      if (!this.ready || !this.exports) return { ptr: 0, length: 0 };
      if (!this._scratch) this._scratch = new Map();
      const wanted = Math.max(1, bytes | 0);
      const slot = this._scratch.get(name);
      if (slot && slot.length >= wanted) return slot;
      const ptr = this.exports.fe_malloc(wanted);
      const next = { ptr, length: wanted };
      this._scratch.set(name, next);
      return next;
    },

    getSlotForObjectId(objId) {
      if (!objId || objId === 'none') return 0;
      if (this.objectSlots.has(objId)) return this.objectSlots.get(objId);
      const slot = this.nextCustomSlot < 95 ? this.nextCustomSlot++ : 95;
      this.objectSlots.set(objId, slot);
      return slot;
    },

    resolveObjectById(objId) {
      const eng = window.FE?.engines?.core;
      if (!eng) return null;
      if (objId === 'cube') return eng.cube || null;
      if (objId === 'camera') return eng.blenderCam || null;
      if (objId === 'light') return eng.blenderLight || null;
      return eng.customObjects?.[objId] || null;
    },

    readObjectChannels11(objId) {
      const eng = window.FE?.engines?.core;
      const obj = this.resolveObjectById(objId);
      const out = new Float32Array([0, 0, 0, 0, 0, 0, 1, 1, 1, 50, 0.5]);
      if (!obj) return out;

      out[0] = obj.position.x;
      out[1] = obj.position.y;
      out[2] = obj.position.z;
      out[3] = obj.rotation.x * RAD2DEG;
      out[4] = obj.rotation.y * RAD2DEG;
      out[5] = obj.rotation.z * RAD2DEG;
      out[6] = Math.max(0.01, obj.scale.x);
      out[7] = Math.max(0.01, obj.scale.y);
      out[8] = Math.max(0.01, obj.scale.z);

      if (objId === 'camera' && eng?.sceneCamera) {
        out[9] = eng.sceneCamera.isPerspectiveCamera ? eng.sceneCamera.fov : 39.6;
      } else if (objId === 'light' && eng?.blenderLight?.light) {
        out[9] = eng.blenderLight.light.intensity ?? 2.5;
      } else if (obj.material && typeof obj.material.roughness === 'number') {
        out[10] = obj.material.roughness;
      }
      return out;
    },

    ensureObjectSynced(objId) {
      if (!this.ready) return -1;
      const slot = this.getSlotForObjectId(objId);
      if (this.exports.fe_anim_get_keyframe_count(slot, 0xFFFFFFFF) === 0) {
        this.exports.fe_arena_reset();
        const ch = this.readObjectChannels11(objId);
        const buf = this.allocF32(11);
        buf.view.set(ch);
        this.exports.fe_anim_ensure_object(slot, buf.ptr);
      }
      return slot;
    },

    /* ---- Keyframe Operations (C++ Backed) ---- */
    insertKeyframeForActive(group = 'locrotscale', silent = false) {
      if (!this.ready) {
        window.FE?.toast?.('Engine still starting…');
        return 0;
      }
      const objId = window.FE?.getActiveObjectId?.() || 'cube';
      const obj = this.resolveObjectById(objId);
      if (!obj) return 0;

      const slot = this.getSlotForObjectId(objId);
      const frame = Number(window.timelineConfig?.currentFrame || 0);
      const ch = this.readObjectChannels11(objId);

      this.exports.fe_arena_reset();
      const restBuf = this.allocF32(11);
      restBuf.view.set(ch);
      this.exports.fe_anim_ensure_object(slot, restBuf.ptr);

      let channelsToKey = [0, 1, 2, 3, 4, 5, 6, 7, 8];
      /* An explicit channel list is also accepted, so a single axis can be keyed. */
      if (Array.isArray(group)) channelsToKey = group.filter((c) => Number.isInteger(c) && c >= 0 && c <= 10);
      else if (group === 'loc') channelsToKey = [0, 1, 2];
      else if (group === 'rot') channelsToKey = [3, 4, 5];
      else if (group === 'scale') channelsToKey = [6, 7, 8];
      else if (group === 'extra') channelsToKey = [9, 10];
      else if (group === 'all') channelsToKey = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      else if (group === 'keyset') channelsToKey = keyingSetChannels(this.keyingSet);

      if (objId === 'camera' || objId === 'light') {
        channelsToKey = channelsToKey.filter(c => c < 6 || c === 9);
        if (group === 'locrotscale') channelsToKey.push(9);
      }

      for (const c of channelsToKey) {
        this.exports.fe_anim_insert_keyframe(slot, c, frame, ch[c], this.currentInterp);
      }

      refreshAnimationStudioUI();
      if (typeof window.renderTimelineRulerCanvas === 'function') window.renderTimelineRulerCanvas();
      if (!silent) {
        const name = window.getActiveObjectDisplayName?.() || objId;
        window.FE?.toast?.(`◆ Keyframed ${name} at frame ${frame}`);
      }
      return channelsToKey.length;
    },

    /* Key one axis on its own, the way Blender/Maya key a single channel:
       location X is channel 0, rotation Y is channel 4, scale Z is channel 8.
       The other two axes keep whatever they had at other frames. */
    insertAxisKeyframeForActive(prop, axis, silent = false) {
      const base = prop === 'loc' ? 0 : prop === 'rot' ? 3 : prop === 'scale' ? 6 : null;
      const index = axis === 'x' ? 0 : axis === 'y' ? 1 : axis === 'z' ? 2 : null;
      if (base === null || index === null) return 0;
      const channel = base + index;
      const keyed = this.insertKeyframeForActive([channel], true);
      if (keyed && !silent) {
        const name = window.getActiveObjectDisplayName?.() || window.FE?.getActiveObjectId?.() || 'object';
        const label = prop === 'loc' ? 'Location' : prop === 'rot' ? 'Rotation' : 'Scale';
        const frame = Number(window.timelineConfig?.currentFrame || 0);
        window.FE?.toast?.('\u25c6 ' + label + ' ' + String(axis).toUpperCase() + ' keyed on ' + name + ' at frame ' + frame);
      }
      return keyed;
    },

    /* Does this channel have a key on this frame, and how many keys does it have
       at all? Plain numbers, no views: the ◆ buttons ask this on every timeline
       redraw, and asking the heap for a fresh block that often is what grew the
       wasm memory under the rest of the engine and detached views it had cached
       - "Underlying ArrayBuffer has been detached from the view". Keep to the
       documented rule instead: a named scratch block that survives between
       calls, and a view made from its pointer when it is needed, never stored. */
    channelKeyState(slot, channel, frame) {
      const exp = this.exports;
      if (!exp || !this.ready) return { count: 0, here: false };
      const cap = 128;
      let count = 0;
      try {
        const block = this.scratch('animKeyQuery', cap * 3 * 4);
        if (!block.ptr) return { count: 0, here: false };
        count = exp.fe_anim_list_object_keyframes(slot, channel, block.ptr, cap) | 0;
        if (count <= 0) return { count: 0, here: false };
        /* After the call, so a growth during it cannot leave us holding a view
           of the old buffer. */
        const n = Math.min(count, cap);
        const view = new Float32Array(this.memory.buffer, block.ptr, n * 3);
        for (let i = 0; i < n; i++) {
          if (Math.abs(view[i * 3] - frame) < 0.5) return { count, here: true };
        }
      } catch (_) {
        /* A status query must never break a redraw. */
      }
      return { count, here: false };
    },

    hasKeyOnChannelAtFrame(slot, channel, frame) {
      return this.channelKeyState(slot, channel, frame).here;
    },

    /* The Key button for one axis, as a toggle: a channel that already has a key
       on this frame loses it, a channel without one gets it. That is what the lit
       ◆ promises - "there is a key here" - so pressing it again is the way to
       take that key back, instead of it only ever adding. Only this channel is
       touched: the other two axes keep whatever they have at other frames. */
    toggleAxisKeyframeForActive(prop, axis, silent = false) {
      const base = prop === 'loc' ? 0 : prop === 'rot' ? 3 : prop === 'scale' ? 6 : null;
      const index = axis === 'x' ? 0 : axis === 'y' ? 1 : axis === 'z' ? 2 : null;
      if (base === null || index === null) return 0;
      const channel = base + index;
      const objId = window.FE?.getActiveObjectId?.() || 'cube';
      const slot = this.getSlotForObjectId(objId);
      const frame = Number(window.timelineConfig?.currentFrame || 0);
      const label = (prop === 'loc' ? 'Location' : prop === 'rot' ? 'Rotation' : 'Scale') + ' ' + String(axis).toUpperCase();
      const name = window.getActiveObjectDisplayName?.() || objId;

      if (this.hasKeyOnChannelAtFrame(slot, channel, frame)) {
        /* The kernel takes one channel index here (not a bitmask - the mask form
           belongs to the range calls), and 0xFFFFFFFF means every channel. */
        const removed = this.exports.fe_anim_remove_keyframe_at(slot, channel, frame, 0.5);
        if (removed > 0) {
          if (this.selectedKey && this.selectedKey.slot === slot && this.selectedKey.channel === channel &&
              Math.abs(this.selectedKey.frame - frame) <= 0.5) {
            this.selectedKey = null;
          }
          this.evaluateSceneAtFrame(frame);
        }
        refreshAnimationStudioUI();
        if (typeof window.renderTimelineRulerCanvas === 'function') window.renderTimelineRulerCanvas();
        if (!silent) window.FE?.toast?.(removed > 0 ? ('\u25c7 removed ' + label + ' key on ' + name + ' at frame ' + frame) : ('No ' + label + ' key on frame ' + frame));
        return removed > 0 ? -1 : 0;
      }
      return this.insertAxisKeyframeForActive(prop, axis, silent);
    },

    /* The same toggle for a whole group (the ◆ Key X·Y·Z button): if all of the
       group's channels have a key on this frame, take them all off, otherwise
       put them all on. */
    toggleKeyframeForActive(group = 'locrotscale', silent = false) {
      const channels = group === 'loc' ? [0, 1, 2]
        : group === 'rot' ? [3, 4, 5]
        : group === 'scale' ? [6, 7, 8]
        : [0, 1, 2, 3, 4, 5, 6, 7, 8];
      const objId = window.FE?.getActiveObjectId?.() || 'cube';
      const slot = this.getSlotForObjectId(objId);
      const frame = Number(window.timelineConfig?.currentFrame || 0);
      if (!channels.every((c) => this.hasKeyOnChannelAtFrame(slot, c, frame))) {
        return this.insertKeyframeForActive(group, silent);
      }
      let removed = 0;
      for (const c of channels) removed += this.exports.fe_anim_remove_keyframe_at(slot, c, frame, 0.5);
      if (removed > 0) {
        const sel = this.selectedKey;
        if (sel && sel.slot === slot && channels.includes(sel.channel) && Math.abs(sel.frame - frame) <= 0.5) {
          this.selectedKey = null;
        }
        this.evaluateSceneAtFrame(frame);
      }
      refreshAnimationStudioUI();
      if (typeof window.renderTimelineRulerCanvas === 'function') window.renderTimelineRulerCanvas();
      if (!silent) {
        const name = window.getActiveObjectDisplayName?.() || objId;
        window.FE?.toast?.(removed > 0 ? ('\u25c7 removed the key on ' + name + ' at frame ' + frame) : ('No key on frame ' + frame));
      }
      return removed > 0 ? -channels.length : 0;
    },

    deleteKeyframeAtCurrentFrame() {
      if (!this.ready) return 0;
      const objId = window.FE?.getActiveObjectId?.() || 'cube';
      const slot = this.getSlotForObjectId(objId);
      const frame = Number(window.timelineConfig?.currentFrame || 0);
      const removed = this.exports.fe_anim_remove_keyframe_at(slot, 0xFFFFFFFF, frame, 0.5);
      if (removed > 0) {
        /* A selection on a key that just went away would leave Duplicate and
           Delete lit, and the object kept the pose the deleted key held: put
           the scene back on what the remaining keys say. */
        if (this.selectedKey && this.selectedKey.slot === slot &&
            Math.abs(this.selectedKey.frame - frame) <= 0.5) {
          this.selectedKey = null;
        }
        this.evaluateSceneAtFrame(frame);
      }
      refreshAnimationStudioUI();
      if (typeof window.renderTimelineRulerCanvas === 'function') window.renderTimelineRulerCanvas();
      window.FE?.toast?.(removed > 0 ? `Removed ${removed} keyframe channel(s) at Frame ${frame}` : `No keyframe on Frame ${frame}`);
      return removed;
    },

    clearActiveObjectAnimation() {
      if (!this.ready) return;
      const objId = window.FE?.getActiveObjectId?.() || 'cube';
      const slot = this.getSlotForObjectId(objId);
      this.exports.fe_anim_clear_object(slot);
      /* The selection pointed at a key that no longer exists: Duplicate and
         Delete would still light up and then do nothing. */
      this.selectedKey = null;
      refreshAnimationStudioUI();
      if (typeof window.renderTimelineRulerCanvas === 'function') window.renderTimelineRulerCanvas();
      window.FE?.toast?.(`Cleared animation keys for ${window.getActiveObjectDisplayName?.() || objId}`);
    },


    evaluateSceneAtFrame(frame) {
      if (!this.ready || this.exports.fe_anim_get_total_keyframes() === 0) return false;
      const eng = window.FE?.engines?.core;
      if (!eng) return false;

      const startF = Number(window.timelineConfig?.startFrame || 0);
      const endF = Number(window.timelineConfig?.endFrame || 250);
      this.exports.fe_arena_reset();
      const outBuf = this.allocF32(15);
      let updatedAny = false;

      for (const [objId, slot] of this.objectSlots.entries()) {
        if (this.exports.fe_anim_get_keyframe_count(slot, 0xFFFFFFFF) === 0) continue;
        const obj = this.resolveObjectById(objId);
        if (!obj) continue;

        const hasKeys = this.exports.fe_anim_evaluate_object(slot, frame, startF, endF, outBuf.ptr);
        if (hasKeys <= 0) continue;

        const v = outBuf.view;
        if (this.exports.fe_anim_get_keyframe_count(slot, 0) > 0) obj.position.x = v[0];
        if (this.exports.fe_anim_get_keyframe_count(slot, 1) > 0) obj.position.y = v[1];
        if (this.exports.fe_anim_get_keyframe_count(slot, 2) > 0) obj.position.z = v[2];

        const rotKeyed =
          this.exports.fe_anim_get_keyframe_count(slot, 3) > 0 ||
          this.exports.fe_anim_get_keyframe_count(slot, 4) > 0 ||
          this.exports.fe_anim_get_keyframe_count(slot, 5) > 0;
        if (rotKeyed) {
          obj.rotation.set(v[3] * DEG2RAD, v[4] * DEG2RAD, v[5] * DEG2RAD, 'XYZ');
        }

        if (objId !== 'camera' && objId !== 'light') {
          if (this.exports.fe_anim_get_keyframe_count(slot, 6) > 0) obj.scale.x = Math.max(0.01, v[6]);
          if (this.exports.fe_anim_get_keyframe_count(slot, 7) > 0) obj.scale.y = Math.max(0.01, v[7]);
          if (this.exports.fe_anim_get_keyframe_count(slot, 8) > 0) obj.scale.z = Math.max(0.01, v[8]);
        }

        if (objId === 'camera' && eng.sceneCamera) {
          eng.sceneCamera.position.copy(obj.position);
          if (rotKeyed) {
            eng.sceneCamera.quaternion.copy(obj.quaternion);
          } else if (eng.sceneCameraTarget) {
            eng.sceneCamera.lookAt(eng.sceneCameraTarget);
            obj.quaternion.copy(eng.sceneCamera.quaternion);
          }
          if (this.exports.fe_anim_get_keyframe_count(slot, 9) > 0 && eng.sceneCamera.isPerspectiveCamera) {
            eng.sceneCamera.fov = Math.max(10, Math.min(140, v[9]));
            eng.sceneCamera.updateProjectionMatrix();
          }
          eng.sceneCamera.updateMatrixWorld(true);
        } else if (objId === 'light' && eng.blenderLight?.light) {
          if (this.exports.fe_anim_get_keyframe_count(slot, 9) > 0) {
            eng.blenderLight.light.intensity = Math.max(0, v[9]);
          }
        }

        /* Channel 10 is roughness: it was keyed and drawn in the dope sheet but
           never read back, so a roughness key did nothing to the material. */
        if (objId !== 'camera' && objId !== 'light' &&
            this.exports.fe_anim_get_keyframe_count(slot, 10) > 0 &&
            obj.material && typeof obj.material.roughness === 'number') {
          obj.material.roughness = Math.max(0, Math.min(1, v[10]));
        }

        obj.updateMatrix();
        obj.updateMatrixWorld(true);
        updatedAny = true;
      }

      if (updatedAny && eng.selectionBox && typeof eng.selectionBox.update === 'function') {
        eng.selectionBox.update();
      }
      return updatedAny;
    },

    listDistinctKeyFramesForObject(objId) {
      if (!this.ready) return [];
      const slot = this.getSlotForObjectId(objId);
      if (this.exports.fe_anim_get_keyframe_count(slot, 0xFFFFFFFF) === 0) return [];
      this.exports.fe_arena_reset();
      const buf = this.allocF32(128 * 3);
      const frames = new Set();
      for (let c = 0; c < CH.COUNT; c++) {
        const n = this.exports.fe_anim_list_object_keyframes(slot, c, buf.ptr, 128);
        for (let i = 0; i < n; i++) {
          frames.add(Math.round(buf.view[i * 3] * 100) / 100);
        }
      }
      return Array.from(frames).sort((a, b) => a - b);
    },

    serializeAnimation() {
      if (!this.ready || this.exports.fe_anim_get_total_keyframes() === 0) return null;
      this.exports.fe_arena_reset();
      const count = this.exports.fe_anim_serialized_float_count();
      if (count <= 3) return null;
      const buf = this.allocF32(count);
      const written = this.exports.fe_anim_serialize(buf.ptr, count);
      if (!written) return null;
      const slotMap = {};
      for (const [id, slot] of this.objectSlots.entries()) slotMap[id] = slot;
      return {
        version: 1,
        slotMap,
        floats: Array.from(buf.view.subarray(0, written))
      };
    },

    deserializeAnimation(payload) {
      if (!this.ready || !payload || !Array.isArray(payload.floats)) return false;
      if (payload.slotMap && typeof payload.slotMap === 'object') {
        this.objectSlots.clear();
        let maxSlot = 2;
        for (const [k, v] of Object.entries(payload.slotMap)) {
          const s = Number(v);
          if (Number.isFinite(s) && s >= 0 && s < 96) {
            this.objectSlots.set(k, s);
            if (s > maxSlot) maxSlot = s;
          }
        }
        this.nextCustomSlot = Math.min(95, maxSlot + 1);
      }
      this.exports.fe_arena_reset();
      const buf = this.allocF32(payload.floats.length);
      buf.view.set(payload.floats);
      const res = this.exports.fe_anim_deserialize(buf.ptr, payload.floats.length);
      refreshAnimationStudioUI();
      if (typeof window.renderTimelineRulerCanvas === 'function') window.renderTimelineRulerCanvas();
      return res >= 0;
    },

    /* ---------------------------------------------------------------------
     * 2. C++ Progressive PBR Path Tracer & Post-Processing Render Engine
     * --------------------------------------------------------------------- */
    computeRenderDimensions() {
      const aspect = this.renderState.aspectPreset;
      const scale = this.renderState.resScale;
      const isPath = this.renderState.engine === 'cycles_cpp';
      /* The short side of the frame, per quality preset. The presets name what
         they produce rather than hiding it behind a multiplier, and the top one
         is a real 4K frame - the renderer allocates its framebuffer on demand
         and accepts up to 3840x2160, so there is no reason to stop below it. */
      const shortSide = {
        draft: isPath ? 270 : 480,
        hd:    isPath ? 720 : 720,
        fhd:   isPath ? 1080 : 1080,
        qhd:   isPath ? 1440 : 1440,
        uhd:   isPath ? 2160 : 2160,
      }[scale] ?? (isPath ? 720 : 720);
      const baseShort = shortSide;
      let w = baseShort, h = baseShort;
      if (aspect === '9:16') { w = baseShort; h = Math.round(baseShort * 16 / 9); }
      else if (aspect === '16:9') { w = Math.round(baseShort * 16 / 9); h = baseShort; }
      else if (aspect === '21:9') { w = Math.round(baseShort * 21 / 9); h = baseShort; }
      else if (aspect === '1:1') { w = baseShort; h = baseShort; }
      /* The renderer refuses anything above 4K and says so; stepping down here
         would silently hand back a smaller picture than the one that was
         asked for, which is what used to happen to every 4K request. */
      const kMaxPixels = 3840 * 2160;
      if (w * h > kMaxPixels) {
        const k = Math.sqrt(kMaxPixels / (w * h));
        w = Math.floor(w * k);
        h = Math.floor(h * k);
      }
      return { width: Math.max(64, w & ~1), height: Math.max(64, h & ~1) };
    },

    uploadWorkspaceSceneToCpp(aspectOverride) {
      if (!this.ready) return 0;
      const eng = window.FE?.engines?.core;
      if (!eng || !eng.sc || typeof THREE === 'undefined') return 0;

      const exp = this.exports;
      exp.fe_render_scene_clear();
      eng.sc.updateMatrixWorld(true);

      const vTemp = new THREE.Vector3();
      const nTemp = new THREE.Vector3();
      const normalMat = new THREE.Matrix3();

      eng.sc.traverse(obj => {
        if (!obj.visible || obj.userData?.isEditorHelper) return;
        if (!obj.isMesh || obj === eng.shadowFloor || obj === eng.studioFloor || obj === eng.grid) return;
        if (obj.name === 'ShadowFloor' || obj.name === 'StudioFloor' || obj.name === 'SelectionOutlineHelper') return;
        let parent = obj.parent;
        while (parent) {
          if (!parent.visible || parent === eng.blenderCam || parent === eng.blenderLight || parent === eng.cursor3d) return;
          parent = parent.parent;
        }

        const geom = obj.geometry;
        const posAttr = geom?.attributes?.position;
        if (!posAttr || posAttr.count < 3) return;

        const vCount = posAttr.count;
        const idxAttr = geom.index;
        const triCount = idxAttr ? Math.floor(idxAttr.count / 3) : Math.floor(vCount / 3);
        if (triCount <= 0 || vCount > 65000) return;

        exp.fe_arena_reset();
        const posBuf = this.allocF32(vCount * 3);
        const nrmAttr = geom.attributes.normal;
        const nrmBuf = nrmAttr ? this.allocF32(vCount * 3) : null;
        const idxBuf = idxAttr ? this.allocU32(triCount * 3) : null;

        const mw = obj.matrixWorld;
        normalMat.getNormalMatrix(mw);

        for (let i = 0; i < vCount; i++) {
          vTemp.fromBufferAttribute(posAttr, i).applyMatrix4(mw);
          posBuf.view[i * 3 + 0] = vTemp.x;
          posBuf.view[i * 3 + 1] = vTemp.y;
          posBuf.view[i * 3 + 2] = vTemp.z;
          if (nrmBuf && nrmAttr) {
            nTemp.fromBufferAttribute(nrmAttr, i).applyMatrix3(normalMat).normalize();
            nrmBuf.view[i * 3 + 0] = nTemp.x;
            nrmBuf.view[i * 3 + 1] = nTemp.y;
            nrmBuf.view[i * 3 + 2] = nTemp.z;
          }
        }

        if (idxBuf && idxAttr) {
          const srcIdx = idxAttr.array;
          for (let i = 0; i < triCount * 3; i++) idxBuf.view[i] = srcIdx[i];
        }

        const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
        const col = mat?.color || { r: 0.52, g: 0.55, b: 0.65 };
        const rough = typeof mat?.roughness === 'number' ? mat.roughness : 0.55;
        const metal = typeof mat?.metalness === 'number' ? mat.metalness : 0.05;
        const emis = (mat?.emissive && (mat.emissive.r + mat.emissive.g + mat.emissive.b > 0.01))
          ? (mat.emissiveIntensity ?? 1.0)
          : 0.0;

        exp.fe_render_add_mesh(
          posBuf.ptr,
          nrmBuf ? nrmBuf.ptr : 0,
          idxBuf ? idxBuf.ptr : 0,
          vCount,
          triCount,
          col.r, col.g, col.b,
          rough, metal, emis, 1.0
        );
      });

      /* Environment & Ground Shadow Catcher */
      const envSel = document.getElementById('render-env-select');
      const envId = envSel ? Number(envSel.value) || 0 : 0;
      exp.fe_render_set_environment(envId, 1.05, this.renderState.shadowCatcher ? 1 : 0, -0.002);

      /* Upload Scene Lights */
      let lightSlot = 0;
      const userLightGrp = eng.blenderLight;
      const userLight = userLightGrp?.light;
      if (userLightGrp?.visible && userLight) {
        const lp = new THREE.Vector3();
        userLightGrp.getWorldPosition(lp);
        const ld = new THREE.Vector3(0, -1, 0).applyQuaternion(userLightGrp.quaternion).normalize();
        let lType = 1; // Point
        if (userLight.isDirectionalLight) lType = 2;
        else if (userLight.isSpotLight) lType = 3;
        const c = userLight.color || { r: 1, g: 1, b: 1 };
        const cosOuter = userLight.isSpotLight ? Math.cos(userLight.angle || (Math.PI / 5)) : 0.5;
        exp.fe_render_set_light(
          lightSlot++, lType,
          lp.x, lp.y, lp.z,
          ld.x, ld.y, ld.z,
          c.r, c.g, c.b,
          Math.max(0.4, (userLight.intensity ?? 2.2) * (lType === 2 ? 1.0 : 2.8)),
          0.32,
          cosOuter
        );
      }

      /* Key Studio Sunlight fallback/fill so Solid-mode scenes still render cinematically */
      if (eng.d) {
        const sd = eng.d.position.clone().negate().normalize();
        const sc = eng.d.color || { r: 1, g: 0.95, b: 0.88 };
        exp.fe_render_set_light(
          lightSlot++, 2,
          eng.d.position.x, eng.d.position.y, eng.d.position.z,
          sd.x, sd.y, sd.z,
          sc.r, sc.g, sc.b,
          lightSlot === 1 ? 2.2 : 0.85,
          0.22,
          0.5
        );
      }

      /* Active Camera — resolved by the same rule the raster capture uses. The
         path tracer traces the authored frustum, which is the whole camera
         frame rather than the cropped viewport frame. */
      const cam = this.renderCamera() || eng.getActiveCamera?.() || eng.viewportCamera;
      cam.updateMatrixWorld(true);
      const eye = new THREE.Vector3();
      const fwd = new THREE.Vector3();
      const right = new THREE.Vector3();
      const up = new THREE.Vector3();
      cam.getWorldPosition(eye);
      cam.getWorldDirection(fwd);
      right.crossVectors(fwd, cam.up).normalize();
      up.crossVectors(right, fwd).normalize();

      /* These are the camera panel's own controls (index.html, "4. Depth of
         Field"): the DoF switch and the F-Stop slider. They used to be read as
         `cam-dof-enable` / `cam-fstop`, ids from a panel that no longer exists,
         so `dofCheck` was always null and every still render came out with
         aperture 0 - depth of field could be switched on in the panel and the
         path tracer never heard about it. */
      const dofCheck = document.getElementById('cam-dof');
      const fStopEl = document.getElementById('cam-aperture');
      const focusDistEl = document.getElementById('cam-focus-distance');
      const aperture = (dofCheck && dofCheck.checked)
        ? Math.max(0.0, Math.min(0.45, 0.28 / Math.max(0.8, Number(fStopEl?.value) || 2.8)))
        : 0.0;
      const focusDist = Math.max(0.5, Number(focusDistEl?.value) || eye.length() || 7.5);
      const fov = cam.isPerspectiveCamera ? cam.fov : 42.0;

      exp.fe_render_set_camera(
        eye.x, eye.y, eye.z,
        fwd.x, fwd.y, fwd.z,
        right.x, right.y, right.z,
        up.x, up.y, up.z,
        fov,
        aspectOverride || 1.0,
        aperture,
        focusDist
      );

      exp.fe_render_build_bvh();
      return exp.fe_render_get_triangle_count();
    },

    /* The camera a render uses: the authored rig, or the camera the viewport is
       drawing with. One resolver for both engines, because they used to answer
       this question differently and one of them answered it wrong. */
    renderCamera() {
      const eng = window.FE?.engines?.core;
      if (!eng) return null;
      const source = document.getElementById('render-cam-source')?.value || 'viewport';
      const RC = window.FERenderCapture;
      const active = typeof eng.getActiveCamera === 'function' ? eng.getActiveCamera() : eng.viewportCamera;
      const cam = RC
        ? RC.resolveRenderCamera(eng, source, active)
        : (source === 'scene' ? (eng.sceneCamera || eng.viewportCamera) : (active || eng.viewportCamera));
      if (!cam) return null;
      cam.updateMatrixWorld(true);
      return cam;
    },

    /* Reused between renders so a burst of stills does not allocate a new
       canvas per frame. Declared on the instance: the render loop and the
       sequence exporter both reach this method. */
    _scratchCanvas: null,
    renderSingleWebGLPostFXFrame(targetCanvas, width, height, frameSeed = 1) {
      const eng = window.FE?.engines?.core;
      if (!eng || !eng.r || !eng.sc) return false;
      targetCanvas.width = width;
      targetCanvas.height = height;

      const cam = this.renderCamera();
      if (!cam) return false;
      const RC = window.FERenderCapture;

      /* Temporarily render with authored materials & shadows if currently in Solid/Wireframe.
         This has to happen before helpers are hidden: switching to rendered shading is
         what turns the shadow catcher on. */
      const prevShading = eng.getShadingMode?.() || 'solid';
      const switchedShading = (prevShading === 'solid' || prevShading === 'wireframe') && typeof window.applyShadingMode === 'function';
      if (switchedShading) window.applyShadingMode('rendered');

      /* A render is the artwork, not the editor: no floor grid, no 3D cursor,
         no camera rig, no light gizmo. The one exception is the shadow catcher,
         which is a viewport helper but a rendered element when the dialog asks
         for one. */
      const keepShadowCatcher = this.renderState.shadowCatcher !== false && eng.shadowFloor
        ? new Set([eng.shadowFloor])
        : null;
      const hiddenHelpers = RC ? RC.hideEditorHelpers(eng.sc, eng, keepShadowCatcher) : [];
      const cameraState = RC ? RC.prepareRenderCamera(cam, width / height) : null;

      if (this.renderState.superSample === undefined) {
        const coarse = typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches;
        this.renderState.superSample = coarse ? 1 : 2;
      }
      const prevSize = new THREE.Vector2();
      eng.r.getSize(prevSize);
      const prevPR = eng.r.getPixelRatio();
      let ctx = null;
      try {
        /* Supersampling is what makes a still look like a render rather than a
           screenshot: a 1x framebuffer gives stair-stepped silhouettes on every
           leaf edge, and the browser's MSAA does not apply to a second render
           target. Rendering at 2x and letting the 2D canvas box-filter it down
           costs one extra pass and removes the aliasing the user called poor
           quality. The factor comes from the render panel (1x on a handset). */
        const ss = Math.max(1, Math.min(2, Number(this.renderState.superSample) || 1));
        eng.r.setPixelRatio(1);
        eng.r.setSize(Math.round(width * ss), Math.round(height * ss), false);
        eng.r.render(eng.sc, cam);

        ctx = targetCanvas.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        /* Read the pixels into a buffer of our own before drawing them down.
           The renderer was created without preserveDrawingBuffer, so its
           drawing buffer is only valid until the compositor takes it - and
           drawImage straight off that canvas is what produced "Underlying
           ArrayBuffer has been detached from the view or out-of-bounds". The
           scratch canvas holds a real copy, which the 2D context can then
           downscale safely. */
        /* drawImage straight from a WebGL canvas whose context was created
           without preserveDrawingBuffer is only reliable before the compositor
           takes the frame, which is why that path threw "Underlying ArrayBuffer
           has been detached". A readPixels copy is the safe route, but the
           buffer it needs for a 2x supersample of a 4K frame is 132 MB on a
           phone that has already given the wasm heap 198 MB, so it is only
           attempted when the frame is small enough to be worth it - otherwise
           the direct copy is used, which works at this point in the task. */
        const sw = Math.round(width * ss);
        const sh = Math.round(height * ss);
        const copyBytes = sw * sh * 4;
        const gl = typeof eng.r.getContext === 'function' ? eng.r.getContext() : null;
        let copied = false;
        if (gl && !gl.isContextLost?.() && copyBytes <= 64 * 1024 * 1024) {
          try {
            const pixels = new Uint8Array(copyBytes);
            gl.readPixels(0, 0, sw, sh, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            if (!this._scratchCanvas) this._scratchCanvas = document.createElement('canvas');
            const scratchCanvas = this._scratchCanvas;
            scratchCanvas.width = sw;
            scratchCanvas.height = sh;
            const sctx = scratchCanvas.getContext('2d');
            const image = sctx.createImageData(sw, sh);
            /* GL reads bottom-up and RGBA; ImageData wants top-down. */
            const rowBytes = sw * 4;
            for (let y = 0; y < sh; y++) {
              const from = (sh - 1 - y) * rowBytes;
              image.data.set(pixels.subarray(from, from + rowBytes), y * rowBytes);
            }
            sctx.putImageData(image, 0, 0);
            ctx.drawImage(scratchCanvas, 0, 0, width, height);
            copied = true;
          } catch (readError) {
            /* Fall through to the direct copy rather than failing the render
               over a copy that has a working alternative. */
            console.warn('[Eevee] pixel copy unavailable, drawing directly:', readError);
          }
        }
        if (!copied) ctx.drawImage(eng.r.domElement, 0, 0, width, height);
      } finally {
        /* Restore interactive viewport state immediately, even if the capture
           failed halfway: a lost context must not leave the editor stripped. */
        eng.r.setPixelRatio(prevPR);
        eng.r.setSize(prevSize.x, prevSize.y, false);
        if (RC) {
          RC.restoreRenderCamera(cam, cameraState);
          RC.restoreEditorHelpers(hiddenHelpers);
        }
        if (switchedShading) window.applyShadingMode(prevShading);
      }

      /* Run C++ Post-Processing Compositor on the captured RGBA8 frame */
      if (this.ready && ctx) {
        const img = ctx.getImageData(0, 0, width, height);
        this.exports.fe_arena_reset();
        const pxBuf = this.allocU8(img.data.length);
        pxBuf.view.set(img.data);
        const rs = this.renderState;
        const ok = this.exports.fe_postprocess_rgba8(
          pxBuf.ptr, width, height,
          rs.tonemap, rs.exposure, rs.contrast, rs.saturation,
          rs.temperature, rs.bloom, rs.vignette, rs.chromatic, rs.grain,
          frameSeed
        );
        if (ok === 1) {
          img.data.set(pxBuf.view);
          ctx.putImageData(img, 0, 0);
        }
      }
      return true;
    },

    /* A render has to keep going when the tab is not in front. rAF stops dead
       in a hidden tab, and on a phone the editor goes hidden the moment the
       Render Result window opens — which is how a four-second render turns
       into a ten-minute one. A message port is not throttled the same way, so
       the path tracer is driven by a tick queue instead of animation frames. */
    renderTicker() {
      if (this._renderTicker) return this._renderTicker;
      if (typeof MessageChannel === 'function') {
        const channel = new MessageChannel();
        let queued = null;
        channel.port1.onmessage = () => {
          const fn = queued;
          queued = null;
          if (fn) fn();
        };
        this._renderTicker = (fn) => { queued = fn; channel.port2.postMessage(0); };
      } else {
        this._renderTicker = (fn) => setTimeout(fn, 0);
      }
      return this._renderTicker;
    },

    /* One render, two places to look at it: the dialog's inline canvas keeps
       working, and the separate Render Result window — when the user asked for
       one and the browser allowed it — receives the same frame. */
    publishPreview(canvas, meta) {
      const preview = window.FERenderPreview;
      if (!preview || !preview.isOpen()) return false;
      return preview.pushCanvas(canvas, meta);
    },

    /* The Render button. A window can only be opened while the click is still
       being handled, so it is opened here, synchronously, before the first
       await — every later sample pass and animation frame is posted into the
       window that already exists. */
    renderFrameToPreview() {
      syncRenderControlsFromUI();
      const preview = window.FERenderPreview;
      if (preview && preview.enabled() && !preview.isOpen()) {
        const { width, height } = this.computeRenderDimensions();
        if (!preview.ensure({ title: 'Render Result', width, height, reset: true }) && !this.renderState.previewBlocked) {
          this.renderState.previewBlocked = true;
          window.FE?.toast?.('The browser blocked the preview window — the render stays visible in this dialog.');
        }
      }
      return this.startStillRender();
    },

    /* ---- Filament, the second engine, inside the Render Engine panel ------
       Filament is offered where Cycles and Eevee are offered because that is
       where a user goes to pick an engine - the Blender arrangement, not a
       studio on the home screen. It stays a separate engine underneath: its own
       runtime, its own canvas, its own scene. This method starts it, feeds it
       the workspace's meshes, and returns; it never touches this.renderState's
       trace buffers and the path tracer never touches its canvas.

       The 3.5 MB runtime is fetched on first use and not before, and it is not
       in the portable build - both decisions belong to the engine, not to this
       panel, and are unchanged by being reachable from here. */
    async renderFilamentPreview() {
      const statusEl = document.getElementById('render-progress-text');
      const barEl = document.getElementById('render-progress-fill');
      const canvas = document.getElementById('render-filament-canvas');
      const traceCanvas = document.getElementById('render-preview-canvas');
      const say = (msg) => { if (statusEl) statusEl.textContent = msg; };

      const engine = window.FEFilamentEngine;
      if (!engine) {
        say('Filament is not loaded in this build: render-filament.js is missing. Reinstall the app.');
        window.FE?.toast?.('Filament is not available in this build');
        return 0;
      }
      /* The runtime is inside filament-bundle.js, so this only fires on a
         checkout where the bundle and render-filament.js are both absent. The
         old text blamed the network and promised a download; neither applies. */
      if (!engine.available()) {
        say('Filament is not in this build. FE Cycles and FE Eevee still work.');
        window.FE?.toast?.('Filament is not available in this build');
        return 0;
      }
      if (!canvas) return 0;

      if (traceCanvas) traceCanvas.hidden = true;
      canvas.hidden = false;
      if (barEl) barEl.style.width = '0%';

      /* The Frame Aspect control is shared by all three engines, so it has to
         change this one too. It did not: Filament kept the canvas's default
         portrait buffer whatever aspect was chosen, and the selector looked
         like it did nothing. The size is computed here and pinned as the CSS
         box so the mount measures the intended shape rather than whatever the
         flex stage happens to give it. */
      const { width: frameW, height: frameH } = this.computeRenderDimensions();
      /* No "Starting Filament…" here: the mount reports its own boot step
         through [data-filament-status] ("creating the engine…", "swap chain…"),
         and an unconditional line over the top hid whichever step was running -
         which is the one thing that makes a failure diagnosable. */

      try {
        /* Mount once and reuse. Re-mounting on every dropdown change would
           rebuild Filament's engine object each time - seconds of work, and a
           new WebGL context per visit. */
        if (!this._filamentMount) {
          this.teardownFilamentPreview();
          /* The canvas carries width=450 height=800 as attributes, and a hidden
             canvas has no layout box, so its client size can be 0 at mount
             time. A swap chain built on a 0-wide surface draws nothing no
             matter what is in the scene, so the drawing buffer is set from the
             laid-out size when there is one and from the attributes otherwise. */
          /* Scaled down to fit the stage: a 4K buffer in a 300 px pane is a
             lot of pixels for a preview, and the aspect is what matters here. */
          const stageEl = canvas.parentElement;
          const maxW = Math.max(1, Math.round((stageEl && stageEl.clientWidth) || 450));
          const maxH = Math.max(1, Math.round((stageEl && stageEl.clientHeight) || 800));
          const scale = Math.min(1, maxW / frameW, maxH / frameH);
          const fitW = Math.max(1, Math.round(frameW * scale));
          const fitH = Math.max(1, Math.round(frameH * scale));
          canvas.style.width = fitW + 'px';
          canvas.style.height = fitH + 'px';
          canvas.width = fitW;
          canvas.height = fitH;
          this._filamentMount = engine.mount({ canvas, viewport: canvas.parentElement });
          this._filamentMountResize = () => {
            const w = canvas.clientWidth || canvas.width;
            const h = canvas.clientHeight || canvas.height;
            if (w && h) this._filamentMount?.resize(w, h);
          };
          window.addEventListener('resize', this._filamentMountResize);
        }
        const mount = this._filamentMount;
        /* Wait for the engine to exist before asking it to load anything. The
           mount returns as soon as it has started booting, and the very next
           call used to race it - which is the "still starting" failure, on
           every device. A rejection here is the real reason init() gave up, and
           saying it is better than a canvas that stays black. */
        /* The mount's own status already reads "Filament: creating the engine…"
           and so on, through [data-filament-status]; saying "Starting Filament…"
           over the top would hide which step it reached. */
        try {
          await mount.ready;
        } catch (error) {
          say('Filament could not start: ' + (error && error.message ? error.message : error));
          window.FE?.toast?.('Filament could not start');
          return 0;
        }
        /* The viewport and swap chain are sized inside the mount, but the
           dialog may have been laid out after the mount started - a phone
           rotating, a bottom sheet opening. Re-stating the size once the engine
           exists is cheap and removes a whole class of "canvas stays empty". */
        try {
          const rw = Math.max(1, Math.round(canvas.clientWidth || canvas.width));
          const rh = Math.max(1, Math.round(canvas.clientHeight || canvas.height));
          if (canvas.width !== rw || canvas.height !== rh) {
            canvas.width = rw;
            canvas.height = rh;
          }
          mount.resize(rw, rh);
        } catch (resizeError) {
          console.warn('[Filament] resize after boot failed:', resizeError);
        }
        const bytes = this.buildWorkspaceGLBForFilament();
        if (bytes) {
          say('Uploading the workspace to Filament…');
          const result = await mount.loadGltf(bytes, 'workspace.glb');
          say(`Filament · ${result.entities} drawable${result.entities === 1 ? '' : 's'} · ${canvas.width}×${canvas.height}`);
          /* Zero drawables is a scene with nothing Filament can shade - the
             export skipped every object, or the workspace only held empties.
             Saying "0 drawables" over an empty canvas leaves the user to work
             that out. */
          if (!result.entities) {
            window.FE?.toast?.('Filament: the workspace exported no drawable meshes');
          } else {
            window.FE?.toast?.(`Filament: ${result.entities} drawable${result.entities === 1 ? '' : 's'}`);
          }
          if (result.missing && result.missing.length) {
            window.FE?.toast?.(`${result.missing.length} external file(s) not available to Filament`);
          }
        } else {
          say('Filament · nothing in the workspace to show yet');
        }
        if (barEl) barEl.style.width = '100%';
        window.FERenderPreview?.reset?.('Filament');
        window.FERenderPreview?.progress?.(100);
        window.FERenderPreview?.done?.(undefined, 0);
        /* Which canvas holds the last render is stated, not guessed: the save
           and preview paths ask for it instead of assuming the trace target.
           Filament keeps its own canvas, and this is the one place that knows
           it - so this is the one place that records it. */
        this.lastRenderCanvas = canvas;
        return 1;
      } catch (err) {
        console.error('[Filament]', err);
        say('Filament failed: ' + (err.message || err));
        window.FE?.toast?.('Filament failed: ' + (err.message || err));
        return 0;
      }
    },

    /* The workspace as a single GLB, so Filament gets the same scene the other
       two engines render. Returns null when there is nothing to send, which is
       a normal state on a fresh page - not an error. */
    buildWorkspaceGLBForFilament() {
      const eng = window.FE?.engines?.core;
      const W = window.FEWorkspaceExport;
      if (!eng?.sc || !W?.buildGLB) return null;
      const { nodes } = window.workspaceExportNodes?.(eng) || {};
      if (!nodes || !nodes.length) return null;
      return W.buildGLB(nodes, { sceneName: '3D Workspace' });
    },

    teardownFilamentPreview() {
      if (this._filamentMountResize) {
        window.removeEventListener('resize', this._filamentMountResize);
        this._filamentMountResize = null;
      }
      if (this._filamentMount) {
        try { this._filamentMount.unmount(); } catch { /* already gone */ }
        this._filamentMount = null;
      }
    },

    setPreviewWindow(on) {
      const preview = window.FERenderPreview;
      if (!preview) return false;
      preview.setEnabled(!!on);
      if (on && preview.enabled()) preview.ensure({ title: 'Render Result' });
      return preview.enabled();
    },

    async startStillRender() {
      this.stopActiveRender();
      await this.init();
      const canvas = document.getElementById('render-preview-canvas');
      if (!canvas) return;
      syncRenderControlsFromUI();

      /* Filament is a second engine, not a second code path through this one.
         It draws on its own canvas with its own WebGL2 context and its own
         scene; nothing above this line touches its framebuffer, and nothing it
         does can reach the path tracer's buffers. Kept as an early return so
         the two engines never share state - the same shape as the Eevee branch
         below, for the same reason. */
      if (this.renderState.engine === 'filament') {
        await this.renderFilamentPreview();
        return;
      }
      this.teardownFilamentPreview();

      const { width, height } = this.computeRenderDimensions();
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      this.lastRenderCanvas = canvas;
      const statusEl = document.getElementById('render-progress-text');
      const barEl = document.getElementById('render-progress-fill');
      window.FERenderPreview?.reset?.('Render Result');

      if (this.renderState.engine === 'eevee_cpp' || !this.ready) {
        const t0 = performance.now();
        this.renderSingleWebGLPostFXFrame(canvas, width, height, 1);
        const dt = (performance.now() - t0).toFixed(1);
        if (statusEl) statusEl.textContent = `FE Eevee + Post-FX · ${width}×${height} · ${dt} ms`;
        if (barEl) barEl.style.width = '100%';
        this.publishPreview(canvas, { width, height, elapsed: Number(dt), final: true });
        window.FERenderPreview?.progress?.(100);
        window.FERenderPreview?.done?.(undefined, Number(dt));
        return;
      }

      /* C++ Progressive BVH Path Tracer */
      const triCount = this.uploadWorkspaceSceneToCpp(width / height);
      /* The tracer's targets are allocated on demand now, so a device with no
         room for a frame this size can refuse it. Say so instead of rendering
         into a buffer that was never allocated. */
      if (this.exports.fe_render_init_framebuffer(width, height) !== 1) {
        const message = `Not enough memory for a ${width}×${height} render. Lower the resolution and try again.`;
        if (statusEl) statusEl.textContent = message;
        if (barEl) barEl.style.width = '0%';
        window.FE?.toast?.(message);
        this.renderState.isRendering = false;
        return;
      }
      this.renderState.isRendering = true;
      this.renderState.cancelRequested = false;
      /* A finished render leaves the bar at 100%; the next one has to start
         from nothing or the dialog looks like it is already done. */
      if (barEl) barEl.style.width = '0%';
      if (statusEl) statusEl.textContent = 'Starting…';

      const targetSpp = Math.max(1, this.renderState.targetSamples);
      const bounces = this.renderState.bounces;
      /* Slice sizing is measured, not guessed. The old fixed 48 000-pixel
         slice took ~150 ms on a phone and produced exactly 192 animation
         frames per render; this keeps each slice near 9 ms, so the dialog
         stays responsive and a fast machine finishes in far fewer ticks. */
      /* A visible tab wants small slices so the UI stays responsive; a hidden
         one is being throttled anyway, so it takes fewer, longer slices instead
         of waiting out the throttle between many tiny ones. */
      const sliceTarget = () => (typeof document !== 'undefined' && document.visibilityState === 'hidden' ? 40 : 9);
      let sliceTargetMs = sliceTarget();
      let tileRows = Math.max(4, Math.min(height, Math.round(22000 / Math.max(64, width))));
      let curTileY = 0;
      let sliceMs = 0;
      const tStart = performance.now();
      const token = ++this.renderState.renderToken;
      const tick = this.renderTicker();

      const stepProgressive = () => {
        if (token !== this.renderState.renderToken) return;
        if (!this.renderState.isRendering || this.renderState.cancelRequested) {
          this.renderState.isRendering = false;
          return;
        }
        const rs = this.renderState;
        const sliceStart = performance.now();
        const doneSpp = this.exports.fe_render_trace_samples(1, bounces, curTileY, tileRows);
        sliceMs = performance.now() - sliceStart;
        curTileY += tileRows;
        /* When this slice finished a whole pass, freeze the pixels that have
           stopped moving so the remaining passes spend their budget on the
           shadows and edges instead of a sky that has already converged. */
        if (curTileY >= height && this.exports.fe_render_update_convergence) {
          this.exports.fe_render_update_convergence(0.03);
        }
        /* Aim for a slice the browser can schedule without stutter. The clamp
           keeps one pathological slice from collapsing to a single row. */
        if (sliceMs > 0) {
          sliceTargetMs = sliceTarget();
          const scale = sliceTargetMs / sliceMs;
          tileRows = Math.max(4, Math.min(height, Math.round(tileRows * (scale > 1.6 ? 1.6 : (scale < 0.6 ? 0.6 : scale)))));
        }

        if (curTileY >= height) {
          curTileY = 0;
          /* Everything converged: waiting for the sample target would only
             burn battery. */
          const active = this.exports.fe_render_active_pixels ? this.exports.fe_render_active_pixels() : 1;
          const finished = doneSpp >= targetSpp || active === 0;
          if (finished && rs.denoise !== false && this.exports.fe_render_denoise) {
            /* Eight noisy samples plus a filter that respects edges looks like
               three times as many samples, and costs a fraction of them.
               Three à-trous passes: two leaves low-frequency blotches on a
               large flat face, which is the one thing a cube makes obvious. */
            this.exports.fe_render_denoise(3, 1);
          }
          /* Bloom is a full-image pyramid blur; during the progressive passes
             the picture only has to be visible, so it is paid for once, at the
             end, rather than on every pass. */
          const tonemapArgs = [
            rs.tonemap, rs.exposure, rs.contrast, rs.saturation,
            rs.temperature, finished ? rs.bloom : 0, rs.vignette, rs.chromatic, rs.grain
          ];
          this.exports.fe_render_resolve_rgba8(...tonemapArgs);
          const rgbaPtr = this.exports.fe_render_get_rgba8_ptr();
          const rgbaView = new Uint8ClampedArray(this.memory.buffer, rgbaPtr, width * height * 4);
          const imgData = new ImageData(new Uint8ClampedArray(rgbaView), width, height);
          ctx.putImageData(imgData, 0, 0);

          const pct = Math.min(100, Math.round((doneSpp / targetSpp) * 100));
          if (barEl) barEl.style.width = pct + '%';
          const elapsedMs = performance.now() - tStart;
          const elapsed = (elapsedMs / 1000).toFixed(1);
          if (statusEl) {
            statusEl.textContent = `Path tracer · ${doneSpp}/${targetSpp} SPP · ${triCount} tris · ${width}×${height} (${elapsed}s)`;
          }
          this.publishPreview(canvas, {
            width, height, spp: doneSpp, sppTotal: targetSpp,
            elapsed: elapsedMs, final: doneSpp >= targetSpp
          });
          window.FERenderPreview?.progress?.(pct);

          if (finished) {
            this.renderState.isRendering = false;
            window.FERenderPreview?.done?.(undefined, elapsedMs);
            window.FE?.toast?.(`⚡ Path trace complete (${doneSpp} SPP)`);
            return;
          }
        }
        tick(stepProgressive);
      };

      if (statusEl) statusEl.textContent = `Building BVH (${triCount} triangles) & tracing ${width}×${height}…`;
      if (barEl) barEl.style.width = '4%';
      tick(stepProgressive);
    },

    stopActiveRender() {
      this.renderState.cancelRequested = true;
      this.renderState.isRendering = false;
      this.renderState.isSequenceRendering = false;
      /* Queued message-port ticks check this token, so a stopped render cannot
         come back to life a frame later. */
      this.renderState.renderToken = (this.renderState.renderToken || 0) + 1;
      if (this.renderState.rafId) {
        cancelAnimationFrame(this.renderState.rafId);
        this.renderState.rafId = 0;
      }
    },

    reResolveToneMapInstant() {
      if (!this.ready || this.renderState.engine !== 'cycles_cpp') {
        if (!this.renderState.isSequenceRendering) this.startStillRender();
        return;
      }
      if (this.exports.fe_render_get_accum_samples() === 0) return;
      const canvas = document.getElementById('render-preview-canvas');
      if (!canvas) return;
      const w = canvas.width, h = canvas.height;
      const rs = this.renderState;
      this.exports.fe_render_resolve_rgba8(
        rs.tonemap, rs.exposure, rs.contrast, rs.saturation,
        rs.temperature, rs.bloom, rs.vignette, rs.chromatic, rs.grain
      );
      const rgbaPtr = this.exports.fe_render_get_rgba8_ptr();
      const rgbaView = new Uint8ClampedArray(this.memory.buffer, rgbaPtr, w * h * 4);
      canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgbaView), w, h), 0, 0);
    },

    /* What a render can be saved as. PNG is the default because it is the only
       one that cannot lose a pixel; the lossy formats exist because a 4K still
       as PNG is a 30 MB file and sometimes the user is on mobile data. */
    stillFormat() {
      const el = document.getElementById('render-still-format');
      const value = el ? el.value : 'png';
      return window.FERenderExport ? window.FERenderExport.stillFormat(value) : { id: 'png', mime: 'image/png', ext: '.png', lossy: false };
    },

    syncStillQualityVisibility() {
      const format = this.stillFormat();
      const row = document.getElementById('render-still-quality-row');
      if (row) row.hidden = !format.lossy;
    },

    stillQuality() {
      const el = document.getElementById('render-still-quality');
      return el ? Number(el.value) / 100 : 0.92;
    },

    downloadRenderedStill() {
      /* Save Image used to read the trace canvas unconditionally, so a Filament
         render - which draws on its own canvas - had nothing to save and the
         button did nothing. lastRenderCanvas is set by whichever engine ran. */
      const canvas = this.lastRenderCanvas || document.getElementById('render-preview-canvas');
      if (!canvas) return false;
      const X = window.FERenderExport;
      if (!X) { window.FE?.toast?.('The export module did not load.'); return false; }
      /* The button used to do nothing at all when no frame had been rendered
         yet, which reads as a broken button. */
      if (!canvas.width || !canvas.height) {
        window.FE?.toast?.('Render a frame first — there is no image to save yet.');
        return false;
      }
      const frame = Number(window.timelineConfig?.currentFrame || 0);
      return X.encodeStill(canvas, this.stillFormat().id, this.stillQuality()).then(async (encoded) => {
        if (!encoded) {
          window.FE?.toast?.('This browser could not encode the image.');
          return false;
        }
        /* An engine that draws on its own canvas can hand back a picture with
           nothing in it, and a file full of nothing is worse than an error
           message: it looks saved. This is a cheap check of the decoded pixels,
           not a guess about which engine wrote them. */
        if (this.isBlankCanvas?.(canvas) && !this.renderState.allowBlankSave) {
          window.FE?.toast?.('The render is empty — press Render Frame first, then save.');
          return false;
        }
        const name = X.fileName('FinalEffect', canvas.width, canvas.height, `F${frame}`, encoded.ext);
        const result = await X.saveBlob(encoded.blob, name);
        /* "Saved" is only true once the platform took the file. A refused
           download used to be reported as success, which is why a phone could
           say "Saved" and produce nothing. */
        if (result.method === 'none') {
          return this.offerLongPressSave(canvas, name);
        }
        window.FE?.toast?.(result.method === 'share' ? `Saved ${name}` : `Downloading ${name}`);
        return true;
      });
    },

    /* The fallback that always works on a phone. iOS will not hand a file out
       of a background tab and will drop a download whose tap has expired, but a
       plain <img> in the page is not a download at all: the user long-presses it
       and chooses "Save to Photos". It is one extra gesture, and it beats a
       button that reports success and produces nothing. */
    offerLongPressSave(canvas, name) {
      try {
        const url = canvas.toDataURL('image/png');
        const preview = window.FERenderPreview;
        /* The dialog's own viewer is already on the page, so the picture appears
           where the user is looking instead of in a new tab. */
        if (preview && typeof preview.pushLook === 'function') {
          preview.pushLook({ src: url, name, meta: 'Long-press the image and choose “Save Image”' });
          window.FE?.toast?.('Long-press the image to save it');
          return true;
        }
        window.FE?.toast?.('This browser blocked the download. Long-press the image to save it.');
        return false;
      } catch (error) {
        window.FE?.toast?.('This browser blocked the download.');
        return false;
      }
    },

    /* Says whether a canvas is one flat colour, which is what an untouched or
       unreadable drawing buffer looks like. Sampling a grid of pixels keeps this
       cheap on a 4K frame: a real render changes between samples, a blank one
       does not. */
    isBlankCanvas(canvas) {
      try {
        if (!canvas || !canvas.width || !canvas.height) return true;
        const probe = document.createElement('canvas');
        probe.width = 16;
        probe.height = 16;
        const ctx = probe.getContext('2d', { willReadFrequently: true });
        if (!ctx) return false;
        ctx.drawImage(canvas, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;
        const first = [data[0], data[1], data[2], data[3]];
        for (let i = 4; i < data.length; i += 4) {
          if (Math.abs(data[i] - first[0]) > 8 ||
              Math.abs(data[i + 1] - first[1]) > 8 ||
              Math.abs(data[i + 2] - first[2]) > 8) return false;
        }
        return true;
      } catch (error) {
        /* A tainted canvas cannot be read; that is not the same as blank, and
           refusing to save here would be a guess. */
        return false;
      }
    },

    /* Kept under its old name: saved pages and the single-file build call it. */
    downloadRenderedPNG() {
      return this.downloadRenderedStill();
    },

    /* The range the next render will use, taken from the timeline itself —
       one source of truth, so a video can never disagree with the START/END
       the user typed. */
    renderRange() {
      const cfg = window.timelineConfig || {};
      const startEl = document.getElementById('tb-start-frame-input');
      const endEl = document.getElementById('tb-end-frame-input');
      const read = (el, fallback) => {
        /* An empty field means "not typed", not frame zero. */
        const raw = el && el.value !== undefined && el.value !== null ? String(el.value).trim() : '';
        const n = raw === '' ? NaN : Number(raw);
        return Number.isFinite(n) ? Math.round(n) : Math.round(Number(fallback) || 0);
      };
      const start = Math.max(0, read(startEl, cfg.startFrame ?? 0));
      const end = Math.max(start + 1, read(endEl, cfg.endFrame ?? 250));
      const fps = Math.max(1, Math.round(Number(cfg.fps) || 30));
      return { start, end, fps, frames: end - start + 1, seconds: (end - start + 1) / fps };
    },

    updateRenderRangeReadout() {
      const el = document.getElementById('render-range-info');
      if (!el) return;
      const X = window.FERenderExport;
      const range = this.renderRange();
      el.textContent = X
        ? X.rangeLabel(range.start, range.end, range.fps)
        : `Frames ${range.start}–${range.end} · ${range.frames} frames · ${range.fps} fps`;
    },

    async renderAnimationSequenceVideo() {
      if (this.renderState.isSequenceRendering) return;
      this.stopActiveRender();
      await this.init();
      syncRenderControlsFromUI();
      this.updateRenderRangeReadout();

      const canvas = document.getElementById('render-preview-canvas');
      if (!canvas) return;
      const { width, height } = this.computeRenderDimensions();
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');

      /* The timeline decides what gets rendered. Frames are inclusive, exactly
         as the START and END fields read. */
      const range = this.renderRange();
      const { start: startF, end: endF, fps, frames: totalFrames } = range;
      const statusEl = document.getElementById('render-progress-text');
      const barEl = document.getElementById('render-progress-fill');
      window.FERenderPreview?.reset?.('Render Result');

      const X = window.FERenderExport;
      if (!X) {
        window.FE?.toast?.('The export module did not load.');
        return;
      }

      /* A video from Filament is not something this can honestly produce.
         Filament paints one frame at a time on its own canvas from a glTF the
         workspace export took a snapshot of; stepping the timeline re-renders
         that same snapshot, so the "animation" would be a still held for N
         seconds. What the old code did was worse than that: the Filament branch
         was not handled at all here, so choosing Filament and pressing Render
         Video recorded FE Eevee frames and named the file after the timeline -
         the user asked for one engine and silently got another. */
      if (this.renderState.engine === 'filament') {
        const message = 'Filament renders stills. Render Video uses FE Cycles or FE Eevee.';
        if (statusEl) statusEl.textContent = message;
        window.FE?.toast?.(message);
        return;
      }

      /* Can this browser record at all? If not, the same buffered frames are
         written as a PNG sequence in a ZIP instead of a video. */
      const canRecord = X.videoSupported(typeof MediaRecorder !== 'undefined' ? MediaRecorder : null);
      const sequence = X.createSequence({ byteLimit: 640 * 1024 * 1024 });

      this.renderState.isSequenceRendering = true;
      this.renderState.cancelRequested = false;

      const savedFrame = Number(window.timelineConfig?.currentFrame || 0);
      const wasPlaying = !!window.timelineConfig?.isPlaying;
      if (window.timelineConfig) window.timelineConfig.isPlaying = false;

      const usePath = this.renderState.engine === 'cycles_cpp' && this.ready;
      const targetSpp = Math.max(1, this.renderState.targetSamples);
      const seqSpp = Math.min(8, Math.max(1, Math.round(targetSpp / 4)));
      const bounces = this.renderState.bounces;
      const seqDenoise = this.renderState.denoise !== false;
      const tStart = performance.now();
      let cancelled = false;

      /* Yield between slices, not only between frames: one frame at full
         resolution takes about a second on a phone, and a dialog that does not
         repaint for a second looks broken. */
      const yieldToBrowser = () => new Promise((resolve) => {
        if (typeof MessageChannel === 'function') {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => resolve();
          channel.port2.postMessage(0);
        } else {
          setTimeout(resolve, 0);
        }
      });
      let tileRows = Math.max(4, Math.min(height, Math.round(22000 / Math.max(64, width))));
      const traceWholeFrame = async () => {
        let y = 0;
        while (y < height) {
          if (this.renderState.cancelRequested) return false;
          const sliceStart = performance.now();
          this.exports.fe_render_trace_samples(seqSpp, bounces, y, tileRows);
          const sliceMs = performance.now() - sliceStart;
          y += tileRows;
          if (sliceMs > 0) {
            const scale = 9 / sliceMs;
            tileRows = Math.max(4, Math.min(height, Math.round(tileRows * (scale > 1.6 ? 1.6 : (scale < 0.6 ? 0.6 : scale)))));
          }
          await yieldToBrowser();
        }
        return true;
      };

      /* ---- Phase 1: render every frame into the buffer ---------------- */
      for (let f = startF; f <= endF; f++) {
        if (this.renderState.cancelRequested) { cancelled = true; break; }
        if (typeof window.setTimelineCurrentFrame === 'function') {
          window.setTimelineCurrentFrame(f);
        }

        if (usePath) {
          this.uploadWorkspaceSceneToCpp(width / height);
          if (this.exports.fe_render_init_framebuffer(width, height) !== 1) { cancelled = true; break; }
          const traced = await traceWholeFrame();
          if (!traced) { cancelled = true; break; }
          if (seqDenoise && this.exports.fe_render_denoise) this.exports.fe_render_denoise(2, 1);
          const rs = this.renderState;
          this.exports.fe_render_resolve_rgba8(
            rs.tonemap, rs.exposure, rs.contrast, rs.saturation,
            rs.temperature, rs.bloom, rs.vignette, rs.chromatic, rs.grain
          );
          const ptr = this.exports.fe_render_get_rgba8_ptr();
          const rgbaView = new Uint8ClampedArray(this.memory.buffer, ptr, width * height * 4);
          ctx.putImageData(new ImageData(new Uint8ClampedArray(rgbaView), width, height), 0, 0);
        } else {
          this.renderSingleWebGLPostFXFrame(canvas, width, height, f + 1);
        }

        /* A video frame is one video frame; a PNG sequence has to stay
           lossless, and there is no recorder to be kind to. */
        const encoded = await X.encodeStill(canvas, canRecord ? 'jpeg' : 'png', canRecord ? 0.92 : 1);
        if (encoded) sequence.add(encoded.blob);
        if (sequence.full) {
          window.FE?.toast?.(`Stopped at frame ${f - startF + 1}: the frame buffer is full. Render a shorter range or a smaller resolution.`);
          break;
        }

        const pct = Math.round(((f - startF + 1) / totalFrames) * 100);
        const elapsed = (performance.now() - tStart) / 1000;
        const eta = pct > 0 ? Math.max(0, Math.round(elapsed * (100 - pct) / pct)) : 0;
        if (barEl) barEl.style.width = pct + '%';
        if (statusEl) {
          statusEl.textContent = `Rendering frame ${f - startF + 1}/${totalFrames} (${pct}%) · ${width}×${height} · ${eta}s left`;
        }
        this.publishPreview(canvas, {
          width, height, index: f - startF + 1, total: totalFrames,
          force: true, final: f === endF
        });
        window.FERenderPreview?.progress?.(pct, `Frame ${f - startF + 1} of ${totalFrames}`);

        /* Yield to the browser so the dialog repaints, but never wait on the
           clock: the renderer already took as long as it needed. */
        await new Promise((resolve) => {
          if (typeof MessageChannel === 'function') {
            const channel = new MessageChannel();
            channel.port1.onmessage = () => resolve();
            channel.port2.postMessage(0);
          } else {
            setTimeout(resolve, 0);
          }
        });
      }

      this.renderState.isSequenceRendering = false;
      if (typeof window.setTimelineCurrentFrame === 'function') window.setTimelineCurrentFrame(savedFrame);
      if (window.timelineConfig) window.timelineConfig.isPlaying = wasPlaying;

      if (cancelled) {
        if (statusEl) statusEl.textContent = 'Animation render stopped';
        return;
      }
      if (sequence.count === 0) {
        window.FE?.toast?.('No frames were produced.');
        return;
      }

      /* ---- Phase 2: write the file ------------------------------------ */
      const rendered = sequence.count;
      if (!canRecord) {
        const zip = X.createZip();
        for (let i = 0; i < rendered; i++) {
          const frameNumber = startF + i;
          const bytes = new Uint8Array(await sequence.frames[i].arrayBuffer());
          zip.add(`frames/frame_${String(frameNumber).padStart(5, '0')}.png`, bytes);
          if (barEl) barEl.style.width = Math.round(((i + 1) / rendered) * 100) + '%';
        }
        const blob = zip.build();
        const name = X.fileName('FinalEffect', width, height, `${zip.count}frames`, '.zip');
        const result = await X.saveBlob(blob, name);
        if (result.method === 'none') {
          if (statusEl) statusEl.textContent = 'This browser blocked the download.';
          window.FE?.toast?.('This browser blocked the download — try opening the app in a tab.');
          return;
        }
        if (statusEl) statusEl.textContent = `PNG sequence saved · ${zip.count} frames · ${(blob.size / 1048576).toFixed(1)} MB`;
        window.FE?.toast?.(result.method === 'share' ? `Saved ${name}` : `Downloading ${name}`);
        if (barEl) barEl.style.width = '100%';
        return;
      }

      /* The recorder is opened here, not during rendering, so its clock starts
         when the frames are ready to be played — at the timeline's rate. */
      const recording = X.beginRecording(canvas, { bitrate: 12_000_000 });
      if (!recording) {
        window.FE?.toast?.('This browser could not start the video recorder.');
        return;
      }
      if (statusEl) statusEl.textContent = `Encoding ${rendered} frames at ${fps} fps (${(rendered / fps).toFixed(1)} s)…`;
      if (barEl) barEl.style.width = '0%';

      await X.playSequence(canvas, sequence.frames.slice(0, rendered), fps, (index) => {
        recording.capture();
        const pct = Math.round(((index + 1) / rendered) * 100);
        if (barEl) barEl.style.width = pct + '%';
        window.FERenderPreview?.progress?.(pct, `Encoding ${index + 1} of ${rendered}`);
      });

      const { blob, format, frames: recordedFrames } = await recording.finish();
      if (!blob || blob.size === 0) {
        window.FE?.toast?.('The recorder produced an empty file — try a shorter range.');
        if (statusEl) statusEl.textContent = 'The recorder produced an empty file — try a shorter range.';
        return;
      }
      /* The status line used to claim a video even when the recorder had
         captured no frames, because only the blob size was checked. A video
         with no frames is an empty file whatever its size. */
      if (!recordedFrames) {
        if (statusEl) statusEl.textContent = 'The recorder captured no frames. Try FE Cycles or a shorter range.';
        window.FE?.toast?.('The recorder captured no frames.');
        return;
      }
      const name = X.fileName('FinalEffect', width, height, `${fps}fps`, format.ext);
      const result = await X.saveBlob(blob, name);
      if (result.method === 'none') {
        if (statusEl) statusEl.textContent = 'This browser blocked the download.';
        window.FE?.toast?.('This browser blocked the download — try opening the app in a tab.');
        return;
      }
      if (statusEl) {
        statusEl.textContent = `${format.label} · ${rendered} frames · ${fps} fps · ${(rendered / fps).toFixed(1)} s · ${(blob.size / 1048576).toFixed(1)} MB`;
      }
      window.FE?.toast?.(result.method === 'share' ? `Saved ${name}` : `Downloading ${name}`);
      if (barEl) barEl.style.width = '100%';
    },

    /* The C++ sculpt / vertex / weight / texture paint brush pipeline that used
       to sit here was reachable only from the four paint modes, which are no
       longer part of the build: nothing can select them, so the stroke handler,
       its state machine and the paint toolbar markup are gone with them. The
       kernel primitives stay compiled (fe_sculpt_apply_brush,
       fe_vertex_paint_apply) and are still exercised by the benchmark, so a
       future sculpt implementation starts from a working core instead of from
       the half-finished brush layer that kept corrupting meshes. */

    subdivideActiveMeshForSculpt() {
      const mesh = window.getActiveObjectMesh?.();
      if (!mesh || !mesh.isMesh || !mesh.geometry) {
        window.FE?.toast?.('Select a 3D mesh to subdivide');
        return;
      }
      const curVerts = mesh.geometry.attributes.position?.count || 0;
      if (curVerts > 24000) {
        window.FE?.toast?.(`Mesh already high-detail (${curVerts} vertices)`);
        return;
      }
      if (window.ModifierGeometry?.subdivideLoop) {
        const nextGeo = window.ModifierGeometry.subdivideLoop(mesh.geometry, 1);
        mesh.geometry.dispose();
        mesh.geometry = nextGeo;
        if (typeof window.applyMeshSelectionOutline === 'function') {
          window.applyMeshSelectionOutline(window.FE?.getActiveObjectId?.() || 'cube');
        }
        window.FE?.engines?.core?.commitHistory?.('sculpt-subdivide');
        window.FE?.toast?.(`Subdivided mesh → ${nextGeo.attributes.position.count} vertices for smooth sculpting`);
      }
    },

    /* ---------------------------------------------------------------------
     * 4. Adaptive Mobile GPU Performance Governor Tick
     * --------------------------------------------------------------------- */
    tickPerformanceGovernor() {
      const now = performance.now();
      const dtMs = now - this.lastFrameTick;
      this.lastFrameTick = now;
      if (!this.ready || dtMs <= 0.2 || dtMs > 400) return;

      /* A finger on the model is not a verdict on the device. Orbiting, dragging
         the transform gizmo or a slider all cost frame time the resting scene
         does not, and the governor used to read those frames as "this device is
         slow" and step the resolution down *while the user was working* - the
         quality visibly dropping as they dragged. Interaction is tracked here
         and the samples are dropped; whatever the scene does when it settles is
         what the tier should be judged on. */
      /* The drag flags live inside index.html's closure, so they are read
         through the one function that publishes them. Reading them by name
         here would evaluate to undefined and the guard would never fire - the
         same silent-no-op shape as the `needsSelection` flag. */
      const interacting = typeof window.FEInputBusy === 'function' ? window.FEInputBusy() : false;
      if (interacting) {
        /* Do not let a long drag look like a long run of good frames either:
           the average has to resume from real measurement, not from silence. */
        this.lastPerfUpdate = now;
        return;
      }

      this.exports.fe_perf_push_frame_ms(dtMs);
      if (now - this.lastPerfUpdate < 1200) return;
      this.lastPerfUpdate = now;

      this.exports.fe_arena_reset();
      const mBuf = this.allocF32(6);
      this.exports.fe_perf_query_metrics(this.gpuModeOverride, window.devicePixelRatio || 1, mBuf.ptr);
      const [avgMs, fps, recDpr, shadowRes, , tier] = mBuf.view;

      const eng = window.FE?.engines?.core;
      if (eng?.r && !this.renderState.isRendering && !this.renderState.isSequenceRendering) {
        /* The tier is a *ceiling*, and the kernel's own recommendation (`recDpr`,
           from the frame times it has been fed) is the level under it. It used
           to be a floor: `clamp(devicePixelRatio, 1, 2)`. A phone reports three
           device pixels per CSS pixel, so that asked for 2x of 3 - nine device
           pixels per CSS pixel - and the "viewport bugs out" report is that
           frame time arriving: ~15 fps with temporal AA switched on, every line
           smearing while a finger drags the camera. Auto takes the kernel's
           recommendation as it comes; a fixed tier only narrows it, so High on
           a slow phone is still allowed to be fast. High Refresh Mode keeps its
           1.5x ceiling for 90-120 Hz panels. */
        const tier = this.gpuModeOverride | 0;
        const native = window.devicePixelRatio || 1;
        /* Sharp first, then give ground only while the frames are slow. The tier
           sets how much super-sampling is allowed (Low 1x, Medium 1.25x, High
           1.5x, Auto up to 2x or the device's own ratio) and the viewport starts
           at that ceiling, so a change of setting or a fresh load is sharp
           immediately rather than climbing there over half a minute.

           What it must not do is aim below the CSS resolution: `1x` is one
           drawing-buffer pixel per CSS pixel, and on a phone that reports three
           device pixels per CSS pixel the old rule - taking the kernel's
           recommendation of 0.85 - put a third of the detail on screen, which
           reads as "the viewport resolution is low". Below 1x is reserved for a
           device that is genuinely dropping frames. */
        /* Auto is the default and it must look right on a phone, whose
           devicePixelRatio is 3. Capping the starting scale at 2 meant the
           first frame was drawn at two thirds of the screen's detail and then
           read as blurry - and the tier's job is to keep the viewport smooth,
           not to make it soft. Auto starts at the device ratio (up to 3) and
           gives ground only when the frames are actually slow. */
        const ceilings = window.__feHighRefresh
          ? [1.5, 1, 1.25, 1.5]
          : [Math.min(native, 3), 1, 1.5, Math.min(native, 3)];
        /* Where a tier stops giving ground. A phone that reports three device
           pixels per CSS pixel is drawing a third of the detail a 1x scale
           carries per device pixel (index 1 in the space of scales, i.e. one
           drawing-buffer pixel per CSS pixel, is a ninth of the screen's
           pixels), so a viewport that settles at 1x on such a display reads as
           "the resolution is low". High and Auto hold 1.5x before the frame
           times are allowed to touch the scale, and High may go up to the
           device's own ratio, which is the sharpest a screen shows. Low keeps
           1x: that is the tier that trades sharpness for speed. */
        const floors = window.__feHighRefresh
          ? [1, 1, 1, 1]
          : [Math.min(native, 2), 1, 1.25, Math.min(native, 2)];
        /* Never aim below one drawing-buffer pixel per CSS pixel: under that the
           picture is a stretched screenshot rather than a sampled one, which is
           the "low resolution" report itself. The 0.75 here was the old bottom. */
        const ceiling = Math.max(1, ceilings[tier] ?? Math.min(native, 2));
        const floor = Math.min(ceiling, Math.max(1, floors[tier] ?? 1));
        const curPr = eng.r.getPixelRatio();
        const nowMs = performance.now();
        const settledFor = nowMs - (this._dprSettledAt || 0);
        let goal = curPr;
        if (!this._dprStarted) {
          this._dprStarted = true;
          goal = ceiling;
        } else if (avgMs > 40 && settledFor > (this._dprFalls ? 4000 : 1500) && curPr > floor) {
          /* Clearly dropping frames: give up a step, but not the sharpness the
             tier promises. 40 ms is 25 fps, and the wait is four seconds, so a
             single slow frame cannot start a visible pulse of resizes - each
             one reallocates the drawing buffer and its temporal AA targets,
             which is what flickering on a phone usually is. The first fall
             after a load or a tier change is allowed to happen sooner, because
             a device that cannot hold the scale at all should not spend half a
             minute flashing its way down; if it cannot hold it at *all* (60 ms,
             under 17 fps) the first fall goes straight to the floor. */
          this._dprFalls = (this._dprFalls || 0) + 1;
          goal = this._dprFalls === 1 && avgMs > 60 ? floor : Math.max(floor, curPr - (avgMs > 60 ? 0.5 : 0.25));
        } else if (avgMs > 55 && settledFor > 4000) {
          /* Unusable frame times: give ground past the tier's floor, but never
             below one drawing-buffer pixel per CSS pixel. 0.75 was the old
             hard bottom, and on a phone that reports three device pixels per
             CSS pixel it is a quarter of the screen's detail - which is exactly
             what "the viewport resolution is very low" looks like. One per CSS
             pixel is already a third on such a display; below that the picture
             is stretched, not sampled, and a slow device is better served by
             dropping TAA and shadow size than by blurring. */
          goal = Math.max(1, curPr - 0.25);
        } else if (avgMs > 0 && avgMs < 24 && settledFor > 3000) {
          goal = Math.min(native, ceiling, curPr + 0.25);   /* headroom: climb */
        }
        if (goal !== curPr && Math.abs(goal - curPr) >= 0.05) {
          this._dprSettledAt = nowMs;
          eng.r.setPixelRatio(goal);
          const vp = document.getElementById('viewport-core');
          if (vp && vp.clientWidth && vp.clientHeight) {
            eng.r.setSize(vp.clientWidth, vp.clientHeight, false);
          }
          /* A new drawing buffer means new temporal AA targets. The pass resizes
             itself on the next frame, so one frame used to be drawn into the old
             target and then stretched to the new one - what a resized viewport
             looks like is a warped image, and a phone changes its viewport size
             every time the browser chrome slides away. Do it here instead. */
          if (eng.taa?.setSize) {
            const db = this._drawingBufferSize || (this._drawingBufferSize = new THREE.Vector2());
            eng.r.getDrawingBufferSize(db);
            eng.taa.setSize(db.x, db.y);
            eng.taa.reset?.();
          }
        }
        const shadowTarget = window.__feHighRefresh ? Math.min(shadowRes, 1024) : shadowRes;
        const shadowNow = (eng.d && eng.d.shadow && eng.d.shadow.mapSize) ? eng.d.shadow.mapSize.x : 0;
        const shadowWait = (nowMs - (this._shadowSettledAt || 0)) > 6000;
        const shadowJump = shadowNow ? shadowTarget / shadowNow : 1;
        /* Re-allocating a shadow map is a visible pop (the map is disposed and
           rebuilt), so it only happens on a clear difference and at most once
           every six seconds. */
        if (eng.d?.shadow?.mapSize && shadowNow !== shadowTarget && shadowWait && (shadowJump > 1.25 || shadowJump < 0.8)) {
          this._shadowSettledAt = nowMs;
          eng.d.shadow.mapSize.set(shadowTarget, shadowTarget);
          if (eng.d.shadow.map) {
            eng.d.shadow.map.dispose();
            eng.d.shadow.map = null;
          }
        }
      }

      /* Auto quality may drop temporal AA when the device is already GPU-bound,
         and so may a fixed tier: the tier states a preference, the frame times
         have the last word. Asking for "High" used to force TAA on regardless
         of cost, which is the opposite of what the setting promises ("adapts
         resolution and shadow quality to keep the viewport smooth"). Hysteresis
         prevents the classic auto-quality ping-pong: TAA off raises the frame
         rate, the higher tier would switch it back on, the frame rate drops
         again. */
      if (eng?.taa && GLOBAL_SETTINGS.taa !== false && !GLOBAL_SETTINGS.highRefresh) {
        const tierSel = document.getElementById('set-gpu-tier');
        const qualitySel = document.getElementById('ws-quality');
        const tierValue = (tierSel && tierSel.value) || (qualitySel && qualitySel.value) || '0';
        /* Low opts out of TAA; Auto, Medium and High opt in as far as the
           device allows - which means there has to be real headroom, not merely
           "not slow yet". TAA costs a full extra pass (measured near 1.6x the
           frame time at 1.5x scale), so switching it on at 22 ms turns 22 into
           35 and switches it straight back off: that ping-pong is a flicker you
           can see. On (under 16 ms) is now a separate, tighter condition, and
           re-enabling waits for eight consecutive ticks - about ten seconds - of
           it. */
        const prefers = tierValue !== '1' && avgMs > 0 && avgMs < 16;
        if (avgMs > 24) {
          eng._autoTaa = false;
          eng._autoTaaGood = 0;
        } else if (eng._autoTaa === undefined) {
          eng._autoTaa = prefers;
        } else if (eng._autoTaa === false && prefers) {
          eng._autoTaaGood = (eng._autoTaaGood || 0) + 1;
          if (eng._autoTaaGood >= 8) { eng._autoTaa = true; eng._autoTaaGood = 0; }
        }
      }

      const vm = eng?.viewportMetrics || {};
      /* The render scale that is actually in use, not the one the kernel
         recommends: the readout next to the tier selector is what the user can
         check against what they see, and reporting a value the renderer is not
         using is how "0.85x" ended up printed under a tier that was drawing at
         1.5x. */
      const appliedDpr = eng?.r?.getPixelRatio ? eng.r.getPixelRatio() : recDpr;
      const perfStats = {
        fps: Math.min(120, Math.round(fps)),
        avgMs,
        tier,
        tierLabel: tier === 0 ? 'Low' : tier === 1 ? 'Medium' : 'High',
        dpr: appliedDpr,
        shadowRes,
        cpuMs: Number(vm.cpuMs || 0),
        renderMs: Number(vm.renderSubmitMs || 0),
        physicsMs: Number(vm.physicsMs || 0),
        drawCalls: Number(vm.drawCalls || 0),
        triangles: Number(vm.triangles || 0),
        taa: !!eng?.taa?.enabled && !!eng?.taa?.ok
      };
      /* One-time hint: the panel is clearly capable of more than 60 Hz. */
      try {
        if (!window.__feRefreshHinted && (window.__feDisplayHz || 0) >= 90 && !GLOBAL_SETTINGS.highRefresh &&
            !localStorage.getItem('fe_high_refresh_hint')) {
          window.__feRefreshHinted = true;
          localStorage.setItem('fe_high_refresh_hint', '1');
          window.FE?.toast?.('This display runs above 85 Hz — enable High Refresh Mode in ⚙ for smoother motion');
        }
      } catch (_) {}

      window.FEWorkspacePerf = perfStats;
      window.fepdateWorkspacePerf?.(perfStats);
      const settingsPerfLabel = document.getElementById('cpp-perf-live-readout');
      if (settingsPerfLabel) {
        const tierNames = ['Low (Mobile 60fps)', 'Medium (Balanced)', 'High (Pro Quality)'];
        settingsPerfLabel.textContent = `${avgMs.toFixed(1)} ms · ${Math.round(fps)} FPS · ${tierNames[tier] || 'High'} quality · ${appliedDpr.toFixed(2)}x`;
      }
    }
  };


  /* -----------------------------------------------------------------------
   * UI Wiring Helpers (Animation Dope Sheet, Render Studio, Sculpt & Mobile)
   * ----------------------------------------------------------------------- */
  function updateCppStatusBadges() {
    /* Engine state stays available to the app, but the viewport chrome does not
       advertise the implementation. */
    if (typeof document !== 'undefined' && document.body) {
      document.body.dataset.engineReady = FECppEngine.ready ? '1' : '0';
      document.body.dataset.engineFallback = FECppEngine.loadError ? '1' : '0';
    }
  }


  /* -----------------------------------------------------------------------
   * Keying sets: which channels Auto-Key and the per-group key buttons write.
   * The Animation Studio panel is empty while it is rebuilt (see the note
   * below), but keying itself still runs, so the sets stay.
   * --------------------------------------------------------------------- */
  const KEYING_SETS = {
    transform: { label: 'Keying Set: Full Transform', channels: [0, 1, 2, 3, 4, 5, 6, 7, 8] },
    location: { label: 'Keying Set: Location', channels: [0, 1, 2] },
    rotation: { label: 'Keying Set: Rotation', channels: [3, 4, 5] },
    scale: { label: 'Keying Set: Scale', channels: [6, 7, 8] },
    locrot: { label: 'Keying Set: Location + Rotation', channels: [0, 1, 2, 3, 4, 5] },
    all: { label: 'Keying Set: All Channels', channels: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
    extra: { label: 'Keying Set: Lens / Light', channels: [9, 10] }
  };


  function keyingSetChannels(id) {
    return (KEYING_SETS[id] || KEYING_SETS.transform).channels.slice();
  }





  function sceneTimeConfig() {
    const cfg = window.timelineConfig || {};
    const startF = Number(cfg.startFrame || 0);
    const endF = Math.max(startF + 1, Number(cfg.endFrame || 250));
    const curF = Number(cfg.currentFrame || 0);
    const fps = Math.max(1, Number(cfg.fps || 30));
    return { startF, endF, curF, fps };
  }

  /* ------------------------------------------------------------------------
     ANIMATION STUDIO — EMPTY SHELL, DELIBERATELY

     Everything the panel carried has been removed: the dope sheet, the curve
     graph editor, keying sets, the curve and track-mode dropdowns, the
     simulation bake controls, onion skin, motion trails, camera path, the
     motion clips bar and the timeline range strip. The panel keeps its frame,
     its header and its grab handle and nothing else. Nothing is left
     half-live: a control that silently does nothing is worse than no control.

     Three things deliberately did NOT go with it, and none of them lived in
     the panel:

       1. Keying. The diamond buttons in the Move / Rotate / Scale panels and
          the timeline bar's insert-key button still write keyframes.
       2. The timeline. Playback, scrubbing, the ruler, start/end and fps.
       3. Animated glTF export. It used to be this panel's button; it now
          samples the same channels inside `exportGLTF()` - the export that was
          already there - so a keyed scene still leaves the app with its
          animation.

     What leaves with the panel: onion skin, motion trail, camera path,
     simulation bake, motion clips, keying sets and track extrapolation have no
     other control anywhere in the app. Their kernel entry points are still in
     the wasm, so the rebuilt studio can call them again - nothing in the UI
     reaches them today.
     ------------------------------------------------------------------------ */

  /* State the panel owned, kept because code outside this section still reads
     it: the diamond-button refresh looks at keyingSet, and the project
     save/load path walks selectedKey and the onion/trail groups. */
  Object.assign(FECppEngine, {
    keyingSet: 'transform',
    selectedKey: null,
    onionSkin: { enabled: false, before: 2, after: 2 },
    motionTrail: { enabled: false, length: 30 },
    _onionGroup: null,
    _trailGroup: null,
    _trailLine: null,

    /* No controls to keep in step while the panel is empty. This stays a real
       method because keying calls it from nine places outside this section and
       a missing function there throws in the middle of an insert. */
    refreshPanel() {},

    /* The timeline wrapper calls these on every frame change. With the panel
       empty there is nothing to update, and returning 0 says so without
       throwing. */
    applySimulationBakeAtFrame() { return 0; },
    updateOnionSkin() { return 0; },
    updateMotionTrail() { return 0; },
  });

  /* Exported under the old names as well, so the timeline wrapper and the
     open/close hooks do not have to know the panel changed. */
  function refreshAnimationStudioUI() {
    FECppEngine.refreshPanel();
  }
  window.refreshAnimationStudioUI = refreshAnimationStudioUI;

  /* The dope sheet canvas no longer exists, but the timeline wrapper still
     asks for a redraw. A no-op that returns cleanly is the correct answer. */
  function renderDopeSheetAndCurveCanvas() {
    return 0;
  }
  window.renderDopeSheetAndCurveCanvas = renderDopeSheetAndCurveCanvas;


  /* Which controls the chosen engine can honour. The path tracer takes samples
     and bounces; the raster engine has neither, so leaving those two live makes
     a user change a number that cannot do anything. They are disabled with a
     reason instead of silently ignored. */
  function syncRenderEngineEnabled() {
    const engine = document.getElementById('render-engine-select')?.value || 'cycles_cpp';
    const isPath = engine === 'cycles_cpp';
    const reason = engine === 'filament'
      ? 'Filament is not a path tracer: it lights and renders the scene with its own PBR pipeline, so samples and bounces do not apply.'
      : 'Only the path tracer takes samples and bounces; FE Eevee renders the WebGL frame once.';
    for (const id of ['render-samples-select', 'render-bounces-select']) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.disabled = !isPath;
      el.title = isPath ? '' : reason;
      const row = el.closest('.render-row');
      if (row) row.style.opacity = isPath ? '' : '0.55';
    }

    /* The note about the download, shown only while Filament is the choice. */
    const note = document.getElementById('render-filament-note');
    if (note) note.hidden = engine !== 'filament';

    /* Two canvases, one visible. The trace target keeps its last frame, so
       switching back to Cycles or Eevee does not need a re-render to look
       right - and switching to Filament does not leave a stale trace image
       sitting over the Filament canvas. */
    const traceCanvas = document.getElementById('render-preview-canvas');
    const filCanvas = document.getElementById('render-filament-canvas');
    if (traceCanvas && filCanvas) {
      const isFil = engine === 'filament';
      filCanvas.hidden = !isFil;
      traceCanvas.hidden = isFil;
    }
  }

  function syncRenderControlsFromUI() {
    const rs = FECppEngine.renderState;
    syncRenderEngineEnabled();
    const getVal = (id, def) => {
      const el = document.getElementById(id);
      return el ? el.value : def;
    };
    rs.engine = getVal('render-engine-select', rs.engine);
    rs.aspectPreset = getVal('render-aspect-select', rs.aspectPreset);
    rs.resScale = getVal('render-quality-select', rs.resScale);
    rs.targetSamples = Math.max(2, parseInt(getVal('render-samples-select', rs.targetSamples), 10) || 32);
    rs.bounces = Math.max(0, parseInt(getVal('render-bounces-select', rs.bounces), 10) || 2);
    rs.tonemap = parseInt(getVal('render-tonemap-select', rs.tonemap), 10) || 0;
    rs.exposure = parseFloat(getVal('render-exp-range', rs.exposure)) || 1.25;
    rs.contrast = parseFloat(getVal('render-contrast-range', rs.contrast)) || 1.05;
    rs.saturation = parseFloat(getVal('render-sat-range', rs.saturation)) || 1.08;
    rs.temperature = parseFloat(getVal('render-temp-range', rs.temperature)) || 0.0;
    rs.bloom = parseFloat(getVal('render-bloom-range', rs.bloom)) || 0;
    rs.vignette = parseFloat(getVal('render-vig-range', rs.vignette)) || 0;
    rs.chromatic = parseFloat(getVal('render-ca-range', rs.chromatic)) || 0;
    rs.grain = parseFloat(getVal('render-grain-range', rs.grain)) || 0;
    const scEl = document.getElementById('render-shadow-catcher');
    if (scEl) rs.shadowCatcher = !!scEl.checked;
    const dnEl = document.getElementById('render-denoise-toggle');
    if (dnEl) rs.denoise = !!dnEl.checked;
  }

  function openRenderEngineModal() {
    const modal = document.getElementById('render-engine-modal');
    if (!modal) return;
    if (typeof window.closeAnimationModal === 'function') window.closeAnimationModal();
    if (typeof window.closeModifiersModal === 'function') window.closeModifiersModal();
    const camSheet = document.getElementById('camera-sheet');
    if (camSheet) camSheet.style.display = 'none';
    const lightSheet = document.getElementById('light-sheet');
    if (lightSheet) { lightSheet.hidden = true; lightSheet.style.display = 'none'; }
    modal.hidden = false;
    const previewToggle = document.getElementById('render-new-window');
    if (previewToggle && window.FERenderPreview) previewToggle.checked = window.FERenderPreview.enabled();
    FECppEngine.updateRenderRangeReadout();
    syncRenderEngineEnabled();
    FECppEngine.startStillRender();
  }
  window.openRenderEngineModal = openRenderEngineModal;

  function closeRenderEngineModal() {
    FECppEngine.stopActiveRender();
    /* Filament holds a WebGL2 context and an animation loop of its own. Left
       mounted with the dialog closed it would keep drawing to a canvas nobody
       can see, on a phone, for as long as the page lives. */
    FECppEngine.teardownFilamentPreview();
    const modal = document.getElementById('render-engine-modal');
    if (modal) modal.hidden = true;
  }
  window.closeRenderEngineModal = closeRenderEngineModal;

  /* ---- Focus Camera Smoothly on Active Object (Mobile 1-Tap & Double-Tap) ---- */
  function focusActiveObjectInViewport() {
    const eng = window.FE?.engines?.core;
    const obj = window.getActiveObjectMesh?.();
    if (!eng || !eng.oc || !obj) return;
    const cam = eng.getActiveCamera ? eng.getActiveCamera() : eng.viewportCamera;
    if (!cam) return;

    const targetPos = new THREE.Vector3();
    obj.getWorldPosition(targetPos);

    let radius = 2.2;
    if (obj.geometry) {
      if (!obj.geometry.boundingSphere) obj.geometry.computeBoundingSphere();
      const bs = obj.geometry.boundingSphere;
      if (bs && Number.isFinite(bs.radius)) {
        const maxScale = Math.max(obj.scale.x, obj.scale.y, obj.scale.z, 0.2);
        radius = Math.max(1.6, bs.radius * maxScale * 2.4);
      }
    }

    const dir = cam.position.clone().sub(eng.oc.target);
    if (dir.lengthSq() < 0.01) dir.set(1, 0.75, 1);
    dir.normalize();

    const startTarget = eng.oc.target.clone();
    const startCam = cam.position.clone();
    const endCam = targetPos.clone().addScaledVector(dir, radius * 2.1);
    const t0 = performance.now();

    const step = now => {
      const u = Math.min(1, (now - t0) / 240);
      const ease = 1 - Math.pow(1 - u, 3);
      eng.oc.target.lerpVectors(startTarget, targetPos, ease);
      cam.position.lerpVectors(startCam, endCam, ease);
      eng.oc.update();
      if (u < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    window.FE?.toast?.(`🎯 Focused ${window.getActiveObjectDisplayName?.() || 'Object'}`);
  }
  window.focusActiveObjectInViewport = focusActiveObjectInViewport;

  function toggleMobileFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }
  window.toggleMobileFullscreen = toggleMobileFullscreen;

  /* ---- PWA Install Handler (Android/Desktop prompt + iOS Safari guide) ---- */
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    FECppEngine.deferredInstallPrompt = e;
    document.querySelectorAll('.pwa-install-btn').forEach(btn => { btn.hidden = false; });
  });

  async function installFinalEffectPWA() {
    if (FECppEngine.deferredInstallPrompt) {
      FECppEngine.deferredInstallPrompt.prompt();
      await FECppEngine.deferredInstallPrompt.userChoice.catch(() => null);
      FECppEngine.deferredInstallPrompt = null;
      return;
    }
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
    if (isIOS) {
      window.FE?.toast?.('📲 On iPhone/iPad: tap Share (↑) → "Add to Home Screen" to install Final Effect 3D');
    } else {
      window.FE?.toast?.('📲 Use browser menu → "Install App / Add to Home Screen" for full-screen mobile mode');
    }
  }
  window.installFinalEffectPWA = installFinalEffectPWA;

  /* -----------------------------------------------------------------------
   * Hook into Workspace Lifecycle Once DOM & Inline Scripts Are Ready
   * ----------------------------------------------------------------------- */
  function wireWorkspaceIntegration() {
    FECppEngine.init();

    /* 1. Wrap setTimelineCurrentFrame so C++ Animation evaluates on every scrub/play/render step */
    const origSetFrame = window.setTimelineCurrentFrame;
    if (typeof origSetFrame === 'function' && !origSetFrame._cppWrapped) {
      const wrapped = function (frame, options) {
        origSetFrame(frame, options);
        const current = Number(window.timelineConfig?.currentFrame || frame || 0);
        FECppEngine.evaluateSceneAtFrame(current);
        FECppEngine.applySimulationBakeAtFrame(current);
        FECppEngine.updateOnionSkin();
        FECppEngine.updateMotionTrail();
        const sheet = document.getElementById('animation-sheet');
        if (sheet && sheet.style.display !== 'none') {
          renderDopeSheetAndCurveCanvas();
        }
      };
      wrapped._cppWrapped = true;
      window.setTimelineCurrentFrame = wrapped;
    }

    /* 2. Wrap renderTimelineRulerCanvas to overlay C++ Keyframe Diamonds ◆ on the bottom timeline */
    const origRenderRuler = window.renderTimelineRulerCanvas;
    if (typeof origRenderRuler === 'function' && !origRenderRuler._cppWrapped) {
      const wrappedRuler = function () {
        /* The ◆ buttons in the transform panels answer "is there a key on this
           frame" for their own channel, so they follow every timeline redraw -
           which is every scrub, every key and every selection change. */
        try { window.syncKeyButtonStates?.(); } catch (_) {}
        origRenderRuler();
        if (!FECppEngine.ready) return;
        const canvas = document.getElementById('timeline-ruler-canvas');
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const objId = window.FE?.getActiveObjectId?.() || 'cube';
        const frames = FECppEngine.listDistinctKeyFramesForObject(objId);
        if (!frames.length) return;
        const curF = Number(window.timelineConfig?.currentFrame || 0);
        const centerX = canvas.width * 0.5;
        const spacing = 14;
        const y = canvas.height - 9;
        const project = typeof window.timelineFrameToX === 'function'
          ? kf => window.timelineFrameToX(kf, canvas.width)
          : kf => centerX + (kf - curF) * spacing;
        for (const kf of frames) {
          const x = project(kf);
          if (x < -10 || x > canvas.width + 10) continue;
          ctx.fillStyle = Math.abs(kf - curF) < 0.5 ? '#fde047' : '#f59e0b';
          ctx.strokeStyle = '#0f172a';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x, y - 5);
          ctx.lineTo(x + 4.5, y);
          ctx.lineTo(x, y + 5);
          ctx.lineTo(x - 4.5, y);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
      };
      wrappedRuler._cppWrapped = true;
      window.renderTimelineRulerCanvas = wrappedRuler;
    }

    /* 3. Wrap openAnimationModal to refresh Dope Sheet immediately */
    const origOpenAnim = window.openAnimationModal;
    if (typeof origOpenAnim === 'function' && !origOpenAnim._cppWrapped) {
      const wrappedAnim = function () {
        origOpenAnim();
        requestAnimationFrame(refreshAnimationStudioUI);
      };
      wrappedAnim._cppWrapped = true;
      window.openAnimationModal = wrappedAnim;
    }

    /* 3b. Hide ghosts and trails when the Animation Studio closes */
    const origCloseAnim = window.closeAnimationModal;
    if (typeof origCloseAnim === 'function' && !origCloseAnim._cppWrapped) {
      const wrappedClose = function () {
        origCloseAnim();
        if (FECppEngine._onionGroup) FECppEngine._onionGroup.visible = false;
        if (FECppEngine._trailGroup) FECppEngine._trailGroup.visible = false;
      };
      wrappedClose._cppWrapped = true;
      window.closeAnimationModal = wrappedClose;
    }

    /* 4. Listen for tool='render' & object selection & mode changes */
    document.addEventListener('fe:tool', e => {
      if (e.detail?.studio === 'core' && e.detail?.tool === 'render') {
        openRenderEngineModal();
      }
    });

    document.addEventListener('fe:mode', e => {
      if (e.detail?.studio !== 'core') return;
      /* Object Mode and Edit Mode are the modes that exist; leaving a mode has
         one job left here, which is to put the object outline back. */
      const mesh = window.getActiveObjectMesh?.();
      const outline = mesh?.getObjectByName?.('SelectionOutlineHelper');
      if (outline) outline.visible = true;
    });


    /* 6. Bind Sculpt/Paint strokes + C++ Touch Gesture + Mobile Double-Tap Focus on #canvas-core */
    const bindCoreViewportHooks = () => {
      const eng = window.FE?.engines?.core;
      const canvas = document.getElementById('canvas-core');
      if (!eng || !eng.sc || !canvas) {
        setTimeout(bindCoreViewportHooks, 200);
        return;
      }
      if (canvas.dataset.cppHooksBound) return;
      canvas.dataset.cppHooksBound = '1';

      /* Auto-Key when TransformControls drag completes */
      if (eng.transformControls) {
        eng.transformControls.addEventListener('dragging-changed', ev => {
          if (!ev.value && FECppEngine.autoKey) {
            FECppEngine.insertKeyframeForActive('keyset', true);
            window.FE?.toast?.(`⏺ Auto-Keyed Frame ${window.timelineConfig?.currentFrame || 0}`);
          }
        });
      }

      /* Wrap serializeAutosave / restoreAutosave to persist C++ Keyframe Animation */
      if (eng.serializeAutosave && !eng.serializeAutosave._cppWrapped) {
        const baseSerialize = eng.serializeAutosave.bind(eng);
        const wrappedSerialize = () => {
          const data = baseSerialize();
          const anim = FECppEngine.serializeAnimation();
          if (anim) data.cppAnimation = anim;
          return data;
        };
        wrappedSerialize._cppWrapped = true;
        eng.serializeAutosave = wrappedSerialize;
      }
      if (eng.restoreAutosave && !eng.restoreAutosave._cppWrapped) {
        const baseRestore = eng.restoreAutosave.bind(eng);
        const wrappedRestore = async data => {
          const ok = await baseRestore(data);
          if (data?.cppAnimation) {
            await FECppEngine.init();
            FECppEngine.deserializeAnimation(data.cppAnimation);
          }
          return ok;
        };
        wrappedRestore._cppWrapped = true;
        eng.restoreAutosave = wrappedRestore;
      }

      /* Multi-pointer tracking for C++ Touch Filter, Sculpt/Paint stroke & Double-Tap Focus */
      const activePointers = new Map();
      let lastTapTime = 0, lastTapX = 0, lastTapY = 0;

      canvas.addEventListener('pointerdown', ev => {
        activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, downX: ev.clientX, downY: ev.clientY, t: performance.now() });

      }, { passive: true });

      canvas.addEventListener('pointermove', ev => {
        const rec = activePointers.get(ev.pointerId);
        if (rec) { rec.x = ev.clientX; rec.y = ev.clientY; }

        if (FECppEngine.ready && activePointers.size > 0) {
          const pts = Array.from(activePointers.values());
          FECppEngine.exports.fe_arena_reset();
          const out8 = FECppEngine.allocF32(8);
          FECppEngine.exports.fe_touch_update(
            pts.length,
            pts[0].x, pts[0].y,
            pts[1]?.x || 0, pts[1]?.y || 0,
            canvas.clientWidth || 800, canvas.clientHeight || 600,
            1 / 60,
            out8.ptr
          );
        }

      }, { passive: true });

      const finishPointer = ev => {
        const rec = activePointers.get(ev.pointerId);
        activePointers.delete(ev.pointerId);

        /* Touch Double-Tap on Viewport -> Smooth Focus Active Object */
        if (rec && ev.pointerType === 'touch' && activePointers.size === 0) {
          const moved = Math.hypot(ev.clientX - rec.downX, ev.clientY - rec.downY);
          const dur = performance.now() - rec.t;
          if (moved < 14 && dur < 280) {
            const now = performance.now();
            if (now - lastTapTime < 320 && Math.hypot(ev.clientX - lastTapX, ev.clientY - lastTapY) < 36) {
              focusActiveObjectInViewport();
              lastTapTime = 0;
            } else {
              lastTapTime = now;
              lastTapX = ev.clientX;
              lastTapY = ev.clientY;
            }
          }
        }
      };

      canvas.addEventListener('pointerup', finishPointer, { passive: true });
      canvas.addEventListener('pointercancel', finishPointer, { passive: true });

      /* Performance samples are supplied by the actual Workspace render loop. */
    };

    bindCoreViewportHooks();

    /* 7. Wire GPU Performance Mode selector in Application Settings */
    const gpuSel = document.getElementById('set-gpu-tier');
    if (gpuSel) {
      let savedTier = '0';
      try { savedTier = localStorage.getItem('fe_cpp_gpu_tier') || '0'; } catch (_) {}
      FECppEngine.gpuModeOverride = parseInt(savedTier, 10) || 0;
      gpuSel.value = String(FECppEngine.gpuModeOverride);
      gpuSel.addEventListener('change', e => {
        const v = parseInt(e.target.value, 10) || 0;
        FECppEngine.gpuModeOverride = v;
        try { localStorage.setItem('fe_cpp_gpu_tier', String(v)); } catch (_) {}
        /* The workspace's own Quality tier shows the same setting, and it was
           showing a stale value after a change here - which is also what the
           governor used to read. Keep them one value. */
        const mirrorSel = document.getElementById('ws-quality');
        if (mirrorSel && mirrorSel.value !== String(v)) mirrorSel.value = String(v);
        FECppEngine.lastPerfUpdate = 0;
        /* Let the new ceiling take effect immediately - jumping to it is the
           point of choosing a tier - and do not wait out the cooldown meant for
           frame-time noise. */
        FECppEngine._dprSettledAt = 0;
        FECppEngine._dprStarted = false;
        FECppEngine._dprFalls = 0;
        FECppEngine._shadowSettledAt = 0;
        const names = ['Auto (Adaptive)', 'Low (High battery life)', 'Medium (Balanced)', 'High (Best quality)'];
        window.FE?.toast?.(`GPU Performance: ${names[v] || 'Auto'}`);
      });
    }

    /* 8. Register PWA Service Worker cleanly (only on http/https production-compatible origins) */
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});

      /* A tab that has been open since before a fix is still running the
         scripts it parsed, and no cache header can reach it: the code is
         already executing. That is how a real fix looks like it did nothing.
         Read the worker's version (unconditionally, straight from the network)
         and compare it with the one this page booted with; if they differ,
         reload once. The guard is per-tab, so a worker that is mid-upgrade
         cannot start a reload loop. */
      const SHIPPED_VERSION = 'final-effect-cpp-v105';
      fetch('./sw.js', { cache: 'no-store' })
        .then((response) => (response.ok ? response.text() : ''))
        .then((text) => {
          const match = text.match(/CACHE_NAME\s*=\s*'([^']+)'/);
          if (!match || match[1] === SHIPPED_VERSION) return;
          let reloaded = false;
          try { reloaded = sessionStorage.getItem('fe-version-reload') === match[1]; } catch (_) {}
          if (reloaded) return;
          try { sessionStorage.setItem('fe-version-reload', match[1]); } catch (_) {}
          location.reload();
        })
        .catch(() => {});
    }
  }

  /* -----------------------------------------------------------------------
   * Live On-Device C++20 Engine Self-Test & Visual Ray-Trace Benchmark
   * Lets any user on Phone or Desktop verify every C++ subsystem in 1 tap!
   * ----------------------------------------------------------------------- */
  FECppEngine.runLiveSelfTest = async function (previewCanvas) {
    const results = [];
    const tTotal0 = performance.now();
    await this.init();

    if (!this.ready || !this.exports) {
      results.push({ name: 'Engine initialization', ok: false, detail: String(this.loadError || 'engine unavailable') });
      return { ok: false, results, totalMs: +(performance.now() - tTotal0).toFixed(1) };
    }
    const exp = this.exports;

    /* Save existing animation tracks before running isolated self-test */
    const savedAnim = this.serializeAnimation();

    /* 1. Freestanding ABI v1 & Memory Arena */
    let t0 = performance.now();
    const abi = exp.fe_core_abi_version();
    exp.fe_arena_reset();
    const probe = this.allocF32(64);
    probe.view[0] = 42.5;
    results.push({
      name: 'Core Engine (ABI v1)',
      ok: abi === 1 && probe.ptr > 0 && probe.view[0] === 42.5,
      detail: `ABI v${abi} · Heap ${(exp.fe_heap_used_bytes() / 1024).toFixed(1)} KB · ${this.artifactSummary()} · ${(performance.now() - t0).toFixed(2)} ms`
    });

    /* 2. Keyframe Bezier Curve & Motion Preset Engine */
    t0 = performance.now();
    exp.fe_anim_reset();
    exp.fe_anim_insert_keyframe(90, 0, 0, 0.0, 0);
    exp.fe_anim_insert_keyframe(90, 0, 60, 10.0, 0);
    const midVal = exp.fe_anim_evaluate_channel(90, 0, 30, 0, 60);
    const rest11 = this.allocF32(11);
    rest11.view.set([0, 0, 0, 0, 0, 0, 1, 1, 1, 50, 0.5]);
    const presetKeys = exp.fe_anim_apply_preset(91, 2, 0, 120, 1.0, rest11.ptr);
    exp.fe_anim_reset();
    if (savedAnim) this.deserializeAnimation(savedAnim);
    results.push({
      name: 'Keyframe Curves & Motion Clips',
      ok: Math.abs(midVal - 5.0) < 0.05 && presetKeys >= 6,
      detail: `Bezier f=30 → ${midVal.toFixed(2)} · Bounce Preset (${presetKeys} keys) · ${(performance.now() - t0).toFixed(2)} ms`
    });

    /* 3. C++ 3D Sculpt Symmetry & Smooth Normal Kernel */
    t0 = performance.now();
    exp.fe_arena_reset();
    const vPos = this.allocF32(6);
    const vNrm = this.allocF32(6);
    vPos.view.set([0.4, 0.2, 0.0, -0.4, 0.2, 0.0]);
    vNrm.view.set([0, 1, 0, 0, 1, 0]);
    const moved = exp.fe_sculpt_apply_brush(vPos.ptr, vNrm.ptr, 2, 0, 0.4, 0.2, 0.0, 0, 1, 0, 0, 0, 0, 0.5, 0.6, 1);
    const symMatch = Math.abs(vPos.view[1] - vPos.view[4]) < 1e-4 && vPos.view[1] > 0.2;
    results.push({
      name: 'Sculpt Brush & Mirror-X Symmetry',
      ok: moved === 2 && symMatch,
      detail: `Moved ${moved} symmetric verts (Y=${vPos.view[1].toFixed(3)}) · ${(performance.now() - t0).toFixed(2)} ms`
    });

    /* 4. C++ Touch Filter & Mobile GPU Governor */
    t0 = performance.now();
    exp.fe_arena_reset();
    const touchOut = this.allocF32(8);
    const perfOut = this.allocF32(6);
    exp.fe_touch_reset();
    exp.fe_touch_update(2, 120, 200, 240, 200, 800, 600, 0.016, touchOut.ptr);
    exp.fe_perf_reset();
    exp.fe_perf_push_frame_ms(16.2);
    exp.fe_perf_query_metrics(0, 2.0, perfOut.ptr);
    results.push({
      name: 'Multi-Touch & GPU Governor',
      ok: perfOut.view[1] > 30 && perfOut.view[3] >= 512,
      detail: `${Math.round(perfOut.view[1])} FPS est · Shadow ${perfOut.view[3]}px · DPR ${perfOut.view[2].toFixed(2)}x`
    });

    /* 5 & 6. C++ SAH BVH Path Tracer + ACES Filmic & HDR Bloom Render */
    t0 = performance.now();
    exp.fe_render_scene_clear();
    exp.fe_arena_reset();
    /* Build an icosahedron-like UV sphere + beveled pedestal right in memory for visual proof */
    const segU = 20, segV = 14;
    const sVerts = [];
    const sNrms = [];
    const sIdx = [];
    for (let y = 0; y <= segV; y++) {
      const v = y / segV;
      const phi = v * Math.PI;
      for (let x = 0; x <= segU; x++) {
        const u = x / segU;
        const th = u * Math.PI * 2;
        const nx = -Math.cos(th) * Math.sin(phi);
        const ny = Math.cos(phi);
        const nz = Math.sin(th) * Math.sin(phi);
        sVerts.push(nx * 0.95 - 0.65, ny * 0.95 + 0.95, nz * 0.95);
        sNrms.push(nx, ny, nz);
      }
    }
    for (let y = 0; y < segV; y++) {
      for (let x = 0; x < segU; x++) {
        const a = y * (segU + 1) + x;
        const b = a + segU + 1;
        sIdx.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
    const svBuf = this.allocF32(sVerts.length);
    const snBuf = this.allocF32(sNrms.length);
    const siBuf = this.allocU32(sIdx.length);
    svBuf.view.set(sVerts);
    snBuf.view.set(sNrms);
    siBuf.view.set(sIdx);
    exp.fe_render_add_mesh(svBuf.ptr, snBuf.ptr, siBuf.ptr, sVerts.length / 3, sIdx.length / 3, 0.39, 0.42, 0.96, 0.18, 0.82, 0.0, 1.0);

    /* Add golden metallic cube beside the sphere */
    const cPos = [
      0.35,0, -0.55,  1.65,0, -0.55,  1.65,1.3,-0.55,  0.35,1.3,-0.55,
      0.35,0,  0.75,  1.65,0,  0.75,  1.65,1.3, 0.75,  0.35,1.3, 0.75
    ];
    const cIdx = [
      4,5,6, 4,6,7,  1,0,3, 1,3,2,  3,7,6, 3,6,2,
      0,1,5, 0,5,4,  1,2,6, 1,6,5,  0,4,7, 0,7,3
    ];
    const cpBuf = this.allocF32(cPos.length);
    const ciBuf = this.allocU32(cIdx.length);
    cpBuf.view.set(cPos);
    ciBuf.view.set(cIdx);
    exp.fe_render_add_mesh(cpBuf.ptr, 0, ciBuf.ptr, 8, 12, 0.96, 0.68, 0.22, 0.26, 0.65, 0.0, 1.0);

    exp.fe_render_set_environment(4, 1.15, 1, 0.0);
    exp.fe_render_set_light(0, 2, 5, 8, 6, -0.52, -0.72, -0.46, 1.0, 0.95, 0.86, 2.6, 0.2, 0.5);
    exp.fe_render_set_camera(0.2, 2.25, 4.4, -0.03, -0.28, -0.96, 0.999, 0, -0.03, -0.008, 0.96, -0.28, 40, 16 / 9, 0.0, 4.5);
    const bvhOk = exp.fe_render_build_bvh();
    const tris = exp.fe_render_get_triangle_count();

    const rw = 240, rh = 135;
    exp.fe_render_init_framebuffer(rw, rh);
    const spp = exp.fe_render_trace_samples(3, 2, 0, rh);
    exp.fe_render_resolve_rgba8(0, 1.28, 1.06, 1.12, 0.04, 0.24, 0.16, 0.0, 0.01);
    const rgbaPtr = exp.fe_render_get_rgba8_ptr();
    const rgbaView = new Uint8ClampedArray(this.memory.buffer, rgbaPtr, rw * rh * 4);

    let litPx = 0;
    for (let i = 0; i < rgbaView.length; i += 4) {
      if (rgbaView[i] > 18 || rgbaView[i + 1] > 18 || rgbaView[i + 2] > 18) litPx++;
    }
    if (previewCanvas && previewCanvas.getContext) {
      previewCanvas.width = rw;
      previewCanvas.height = rh;
      previewCanvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgbaView), rw, rh), 0, 0);
    }
    const rtMs = (performance.now() - t0).toFixed(1);
    results.push({
      name: 'SAH BVH Builder & PBR Path Tracer',
      ok: bvhOk >= 1 && tris > 500 && spp === 3 && litPx > rw * rh * 0.7,
      detail: `${tris} tris · ${spp} SPP @ ${rw}×${rh} · ${rtMs} ms`
    });
    results.push({
      name: 'ACES Filmic Tone-Map & HDR Bloom',
      ok: litPx > rw * rh * 0.7,
      detail: `${((litPx / (rw * rh)) * 100).toFixed(1)}% lit pixels · Golden Sunset HDRI`
    });

    /* A stale artifact is the usual reason a kernel row fails on a device that
       was working yesterday: retry with a cache-busted fetch before judging. */
    let activeExp = this.exports;
    if (this.artifact && !this.artifact.complete) {
      await this.ensureFreshArtifact();
      activeExp = this.exports;
    }

    /* 7. Eulerian smoke & fire core: MAC-grid transport + pressure projection
       + the dual isosurface, exercised at a small grid so this row is cheap
       enough to run on a phone. There is no volume renderer yet - this row
       proves the solver runs, not that fire is visible in the viewport. */
    t0 = performance.now();
    try {
      let smokeOk = false, smokeDetail = 'Smoke & fire solver unavailable';
      const smokeExports = activeExp;
      if (typeof smokeExports.fe_vol_init !== 'function' || typeof smokeExports.fe_vol_step !== 'function' || typeof smokeExports.fe_vol_surface !== 'function') {
        smokeDetail = this.artifact && !this.artifact.complete
          ? `Engine artifact is stale: ${Object.keys(smokeExports).length} exports · no volume kernel (fe_vol_init) — reload or redeploy fe_core_engine.wasm`
          : 'Smoke & fire solver unavailable in this build';
      } else {
        const grid = 16, cells = grid * grid * grid;
        /* The solver's lattice is allocated on demand now. A device that cannot
           give back the 9.5 MB gets a failed row that says so, not a read
           through a pointer that was never handed out. */
        if (smokeExports.fe_vol_init(grid, grid, grid) !== 0) {
          throw new Error('smoke solver could not allocate its grid on this device');
        }
        smokeExports.fe_vol_source(0.5, 0.2, 0.5, 0.16, 1.2, 0.6, 0.8);
        for (let step = 0; step < 4; step++) smokeExports.fe_vol_step(1 / 60, 4, 1, 0.2, 0.3, 24);
        const stats = new Float32Array(smokeExports.memory.buffer, smokeExports.fe_vol_stats_ptr(), 6);
        const density = new Float32Array(smokeExports.memory.buffer, smokeExports.fe_vol_density_ptr(), cells);
        let smokeMass = 0;
        for (let n = 0; n < cells; n++) smokeMass += density[n];
        for (let k = 0; k < grid; k++) {
          for (let j = 0; j < grid; j++) {
            for (let i = 0; i < grid; i++) {
              const x = (i + 0.5) / grid - 0.5, y = (j + 0.5) / grid - 0.5, z = (k + 0.5) / grid - 0.5;
              density[(k * grid + j) * grid + i] = 0.3 - Math.sqrt(x * x + y * y + z * z);
            }
          }
        }
        const verts = smokeExports.fe_vol_surface(0, 1 << 16);
        smokeOk = smokeExports.fe_vol_grid_size() === grid && Number.isFinite(stats[1]) &&
          stats[1] <= stats[0] && smokeMass > 0 && verts > 0 &&
          smokeExports.fe_vol_surface_index_count() > 0 && smokeExports.fe_vol_surface_index_count() % 3 === 0;
        smokeDetail = `16³ MAC grid · div ${Number(stats[0]).toFixed(1)}→${Number(stats[1]).toFixed(2)} · ${verts} surface verts · ${(performance.now() - t0).toFixed(2)} ms`;
        smokeExports.fe_vol_init(grid, grid, grid);
      }
      results.push({ name: 'Smoke & Fire Volume Solver', ok: smokeOk, detail: smokeDetail });
    } catch (error) {
      results.push({ name: 'Smoke & Fire Volume Solver', ok: false, detail: String(error.message || error) });
    }

    const allOk = results.every(r => r.ok);
    return {
      ok: allOk,
      results,
      totalMs: +(performance.now() - tTotal0).toFixed(1),
      artifact: this.artifact || null,
      artifactSummary: this.artifactSummary()
    };
  };

  async function openCppDiagnosticsModal() {
    let modal = document.getElementById('cpp-diagnostics-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'cpp-diagnostics-modal';
      modal.className = 'render-modal-backdrop';
      modal.onclick = e => { if (e.target === modal) modal.hidden = true; };
      modal.innerHTML =
        '<div class="render-modal-window" style="max-width:680px;">' +
          '<header class="render-modal-head">' +
            '<div style="display:flex;align-items:center;gap:10px;">' +
              '<i class="ico" data-ico="flask" data-size="22"></i>' +
              '<div>' +
                '<strong style="font-size:15px;color:#f8fafc;">Performance Benchmark</strong>' +
                '<div style="font-size:11px;color:#94a3b8;">Measures animation, sculpt, touch and path-tracing speed on this device</div>' +
              '</div>' +
            '</div>' +
            '<button class="export-modal-close" type="button" aria-label="Close" onclick="document.getElementById(\'cpp-diagnostics-modal\').hidden=true"><i class="ico" data-ico="close"></i></button>' +
          '</header>' +
          '<div class="diagnostics-body" style="padding:14px;display:flex;flex-direction:column;gap:12px;overflow-y:auto;">' +
            '<div style="background:#090b10;border:1px solid #262c40;border-radius:12px;padding:10px;text-align:center;">' +
              '<canvas id="cpp-diag-canvas" width="320" height="180" style="width:100%;max-width:460px;height:auto;border-radius:8px;"></canvas>' +
              '<div id="cpp-diag-summary" style="margin-top:8px;font-size:12px;font-weight:700;color:#34d399;">Running benchmark…</div>' +
            '</div>' +
            '<div id="cpp-diag-list" style="display:flex;flex-direction:column;gap:7px;"></div>' +
            '<div id="cpp-diag-artifact" hidden style="display:none;background:rgba(248,113,113,.1);border:1px solid rgba(248,113,113,.45);border-radius:10px;padding:10px 12px;gap:8px;flex-direction:column;"></div>' +
          '</div>' +
          '<footer class="render-actions-bar">' +
            '<button class="export-action-btn" type="button" id="cpp-diag-repair" onclick="repairEngineArtifact()"><i class="ico" data-ico="gear"></i> <span id="cpp-diag-repair-label">Repair Engine</span></button>' +
            '<button class="export-action-btn" type="button" onclick="openCppDiagnosticsModal()"><i class="ico" data-ico="refresh"></i> Re-Run Benchmark</button>' +
            '<button class="export-action-btn" type="button" style="background:#4f46e5;border-color:#818cf8;" onclick="document.getElementById(\'cpp-diagnostics-modal\').hidden=true;FE.open(\'core\')"><i class="ico" data-ico="cube3d"></i> Open 3D Workspace</button>' +
            '<button class="btn btn-secondary" type="button" style="margin-left:auto;" onclick="document.getElementById(\'cpp-diagnostics-modal\').hidden=true">Close</button>' +
          '</footer>' +
        '</div>';
      document.body.appendChild(modal);
    }
    modal.hidden = false;
    const summaryEl = document.getElementById('cpp-diag-summary');
    const listEl = document.getElementById('cpp-diag-list');
    const cv = document.getElementById('cpp-diag-canvas');
    if (summaryEl) summaryEl.textContent = 'Running performance benchmark…';
    if (listEl) listEl.innerHTML = '';

    let report;
    try {
      report = await FECppEngine.runLiveSelfTest(cv);
    } catch (error) {
      report = {ok:false, totalMs:0, results:[{name:'Diagnostics execution',ok:false,detail:String(error.message || error)}]};
    } finally {
      FECppEngine.exports?.fe_perf_reset();
      FECppEngine.lastFrameTick = performance.now();
    }
    FECppEngine.lastDiagnosticsReport = report;
    console.info('[FECppEngine] Diagnostics report', report);
    if (summaryEl) {
      summaryEl.style.color = report.ok ? '#34d399' : '#f87171';
      summaryEl.textContent = report.ok
        ? `All ${report.results.length} checks passed · ${report.totalMs} ms total`
        : `Failed: ${report.results.filter(r => !r.ok).map(r => r.name).join(' · ')}`;
    }
    const artifactEl = document.getElementById('cpp-diag-artifact');
    if (artifactEl) {
      const stale = report.artifact && !report.artifact.complete;
      artifactEl.hidden = !stale;
      artifactEl.style.display = stale ? 'flex' : 'none';
      artifactEl.innerHTML = stale
        ? '<strong style="font-size:12px;color:#fca5a5;">Engine artifact is outdated</strong>' +
          `<span style="font-size:11px;color:#fecaca;line-height:1.45;">This page is running ${report.artifact.exports} engine exports` +
          `${report.artifact.bytes ? ` (${Math.round(report.artifact.bytes / 1024)} KB)` : ''}, so ${report.artifact.missing.length} kernel` +
          `${report.artifact.missing.length === 1 ? '' : 's'} cannot run: ${report.artifact.missing.slice(0, 6).join(', ')}` +
          `${report.artifact.missing.length > 6 ? '…' : ''}. Tap <b>Repair Engine</b> to fetch the current fe_core_engine.wasm; ` +
          'if it stays outdated the deployed file itself is old (redeploy the 185-export build).</span>'
        : '';
    }
    if (listEl) {
      listEl.innerHTML = report.results.map(r =>
        `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 11px;border-radius:9px;background:#161926;border:1px solid ${r.ok ? 'rgba(52,211,153,0.32)' : 'rgba(248,113,113,0.4)'};">` +
          `<span style="display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;color:#e2e8f0;"><i class="ico" data-ico="${r.ok ? 'check' : 'close'}" data-size="15"></i>${r.name}</span>` +
          `<span style="font-size:11px;color:#94a3b8;font-family:ui-monospace,monospace;">${r.detail}</span>` +
        `</div>`
      ).join('');
    }
  }
  window.openCppDiagnosticsModal = openCppDiagnosticsModal;

  /* One-tap recovery from a stale binary: swap in a cache-busted artifact and
     re-run the benchmark so the user sees the result immediately. */
  window.repairEngineArtifact = async function repairEngineArtifact() {
    const btn = document.getElementById('cpp-diag-repair');
    /* Only the label is swapped - rewriting textContent would delete the icon. */
    const label = document.getElementById('cpp-diag-repair-label');
    if (btn) btn.disabled = true;
    if (label) label.textContent = 'Repairing…';
    try {
      await FECppEngine.ensureFreshArtifact({ force: true });
      await openCppDiagnosticsModal();
    } finally {
      if (btn) btn.disabled = false;
      const fresh = document.getElementById('cpp-diag-repair-label');
      if (fresh) fresh.textContent = 'Repair Engine';
    }
  };
  window.FECppEngine = FECppEngine;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireWorkspaceIntegration);
  } else {
    setTimeout(wireWorkspaceIntegration, 0);
  }
})();
