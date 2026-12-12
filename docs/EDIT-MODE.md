# Edit Mode

Edit Mode edits the active object's **vertices, edges and faces** on the phone.
All topology and geometry work runs in the C++20 kernel
(`cpp/src/fe_editmesh.cpp`, `cpp/src/fe_editmesh_tools.cpp`); `edit-mode.js` is a
bridge plus a touch UI, and it decides nothing about the mesh.

Nothing in the interface names the engine, the compiler or WebAssembly.

## Entry points: the Edit tool is not Edit Mode

They are two different things and stay that way.

* **✏️ Edit** — the tool in the main bar of the 3D Workspace. It opens the
  object bar (Move, Rotate, Scale, Transform, Annotate, Measure, 3D Cursor,
  Delete) exactly as before. It does not touch the mode dropdown and does not
  enter Edit Mode.
* **Edit Mode** — chosen on the mode dropdown (`Object Mode → Edit Mode`). The
  studio's normal main toolbar steps aside, a new main toolbar appears in the
  same place, and choosing one of its entries opens that category's
  sub-toolbar in the sheet above it.

Leaving is the same in reverse: `Done` on the bar, the dropdown, or leaving the
3D Workspace all put the mode dropdown back to `Object Mode`.

## What the mode does

| Area | Tools |
| --- | --- |
| Select | Tap, box, circle, all, none, invert, linked, expand, shrink, similar, random, edge loop |
| Transform | Move, rotate, scale (one-finger drag), shrink/fatten, slide, shear, to-sphere, bend, randomize, align, mirror, exact numeric entry |
| Mesh | Extrude, inset, subdivide, bevel, poke, duplicate, split, fill, bridge, merge, weld, collapse, bisect, symmetrize, delete |
| Shading | Recalculate outside, flip faces, shade smooth, shade flat, mark sharp, mark seam |

Selection is stored **on vertices only**. Edge and face selection are derived from
it, so the three modes can never disagree after an operation. A face counts as
selected only when all three of its corners are selected.

Every mutating tool pushes one undo snapshot before it changes anything, and a
tool that turns out to change nothing removes its own snapshot again, so the undo
button never "does nothing" once.

## The UI is this app's own

The bottom toolbar stops being the object toolbar and becomes a **left-to-right
bar of four categories** — Select, Transform, Mesh, Shading — followed by
see-through, snap, live counts and Done. Tapping a category opens **its own
sub-toolbar** in a scrollable sheet directly above the bar, in the same sheet
language as every other panel in the app: a header with live counts, a grid of
tools with SVG icons, the amount slider for the current tool, the axis lock,
proportional editing and one line of help. Undo and redo are not repeated in
the sheet; they live in the top bar where they already were.

### The vertex / edge / face switch

The switch is **its own row, directly above the Select tools** — Vertices,
Edges, Faces, with the live choice lit and a one-line label of what it takes
("Vertices only"). It is not a Select tool: it decides what every tap, box and
circle in the mode is allowed to take, and it is the only such selector, so
there is no way to be tapping points while the row says faces. In vertex mode a
box dragged across a whole model takes its points and no edges or faces; in edge
mode the same box takes only edges **both** of whose ends are inside it; in face
mode only faces all three of whose corners are inside. Tap follows the same
rule (`fe_edit_pick` returns the element of the current mode). Edges and faces
are still *derived* from the vertex flags inside the kernel, so the three modes
can never disagree about the mesh; the switch changes what a pick and a box are
allowed to touch, and which kind the tools operate on.

The sheet is a bottom sheet in portrait and docks to the right edge in landscape,
exactly like the camera and light sheets.

## Touch rules

- **Select** does not capture the drag: a tap picks, a swipe still orbits. That
  keeps the viewport usable in the mode people spend most time in.
- **Box**, **Circle**, **Move**, **Rotate** and **Scale** do capture the drag;
  a second finger is left to the orbit controls.
- A refused drag (for example Move with nothing selected) is not captured at all
  and falls through to orbiting.

## The viewport geometry

Inside the mode the object draws the kernel's **render mesh**: positions,
normals, colours and indices from `fe_edit_build_render`. That mesh splits
vertices on sharp edges, so it is the shaded surface a render or an export will
produce.

Leaving the mode writes the **canonical mesh** back into the object — one shared
vertex per corner, the kernel's triangles, its vertex colours — and rebuilds the
geometry, so the exporter, the physics bridge and the scene registry all see the
edit. A mesh that ends the session with any flat face is written back **split**
instead: `fe_edit_build_render_split()` runs the same render pass with the
all-flat shortcut switched off, so the object carries real per-face normals.
Everything downstream — the viewport's material, the glTF exporter, undo — only
understands normals, so a face marked flat is only flat if its corners are no
longer shared with its neighbours.

Smooth normals are computed in the kernel by summing each face normal **weighted
by the angle that face subtends at the vertex**. Area weighting - the obvious
choice, and the one this kernel shipped first - is visibly wrong on a
quad-split model: of the two triangles of a face only one owns the corner, so
that face counts half as much as its neighbours and a smooth-shaded cube comes
out lopsided. The angle is unchanged by the split, the two halves add up to the
quad's own corner angle, and a cube's eight smooth normals land exactly on
`(±0.5774, ±0.5774, ±0.5774)`. Both the vertex normals and the split render
mesh use that weight, and `cpp/tests/fe_editmesh_tests.cpp` asserts the
symmetry.

## Per-face shading

Shading is a **flag per face**, as in Blender: `M.fsmooth[]` in the kernel, one
byte per triangle, 1 = smooth and 0 = flat. A cylinder is round with flat caps,
and a single face can stay flat while the whole model around it rounds off — the
thing a whole-object `flatShading` switch can never express.

* `fe_edit_set_shade(1|0)` applies to the selected faces in Face mode and to the
  whole mesh otherwise, exactly as the two buttons read.
* `fe_edit_shade_state()` answers **0** all flat, **1** all smooth, **2** both.
  The viewport has exactly one mechanism in charge at a time: all-flat keeps the
  indexed mesh and the material's derivative normals (which is also the only way
  a dense flat mesh fits the render-vertex budget), while any smooth face makes
  the kernel split the corners and write real per-face normals, so the material
  goes back to smooth.
* `fe_edit_upload_face_shade(ptr, count)` restores flags that were written down.
  They are never re-derived: the cage the editor is handed back has shared
  vertices and averaged normals, so deriving would forget the cube was ever
  flat. The flags travel on the committed geometry as
  `userData.feFaceShading` (one byte per triangle).
* A topology tool appends triangles without touching the flags, so everything
  past the last written flag (`M.fsmoothCount`) takes the mesh's own answer
  instead of a stale byte; `buildRenderMesh()` settles the array before it is
  read.
* **The vote is settled per face, not per triangle.** Reading the shape's
  normals gives one answer per triangle, and two triangles of one face disagree
  often enough to matter: a quad sphere's corner rounds one half one way and its
  neighbour the other, a thirty-two sided cap has a couple of wedges that round
  differently from the rest. A face that is half flat and half smooth draws the
  diagonal, because the smooth half is interpolated and the flat half is not.
  `settleFaceShade()` runs once the faces are known - after the weld, and again
  after the app declares its rings - and settles each face by area: the majority
  of a face's surface decides, and a tie goes smooth, because a face that is
  genuinely flat votes flat with all of its triangles. An explicit
  `fe_edit_set_shade` or `fe_edit_upload_face_shade` cancels the pass, so a
  written flag is never second-guessed.

The same flags reach the modifier stack: `fe_mod_face_smooth_ptr`,
`fe_mod_set_face_smooth`, `fe_mod_derive_face_smooth` (reads
`fe_mod_in_nrm_ptr`) and `fe_mod_shade` (the normal-split pass on its own).
`commit()` applies the split whenever `flagMode` is on — set by
`fe_mod_set_counts`, cleared by solidify and decimate, whose output is new
surface — so a subdivided flat cube stays flat instead of coming back rounded.

## One normal per face, one line per edge

A quad is two triangles in the buffer, and shading them separately draws a line
down the diagonal the face does not have - the crease the model never had, and
the one the user kept finding on a cube. Two rules keep it off:

* **A flat face is one smoothing group, not two.** The render pass groups the
  faces at a vertex; a flat face normally stands alone, but the triangles that
  make up *one* face share a group, so every corner of the quad carries the
  face's own normal - the weighted average of the triangles the face is made of.
  A bent quad is still one face and is still shaded as one.
* **The material only shades when the kernel can hand it a planar mesh.** With
  every face flat *and* planar the indexed mesh goes to the material, whose
  derivative normals are exact (`fe_edit_flat_planar()` answers that). A bent
  face falls through to the split pass instead: the shader would derive a
  different normal for each half of it.

A face a tool cut up is put back together. The pairing above only recognises a
quad - two triangles that share their longest side - and half of what an inset,
a bevel or an extrude leaves behind is not a quad, so each piece used to survive
as a face of its own and the cage drew all of them. Two rules close that:

* **A fan is not a quad.** Two triangles of a fan always share the chord across
  the point they pass through, and the "quad" they make has a corner at 160
  degrees or flatter (or one at 20 degrees or sharper, which is the same failure
  as a sliver). `quadCornersAreFaceLike()` refuses the pairing, so a fan stays
  triangles.
* **One flat panel is one face.** Whatever is left unpaired is grown into a
  region across edges that do not fold (`coplanarWith`, the same 0.6 degree
  display angle the wireframe uses), and the region's **outline** becomes the
  face's ring. That is what turns an extruded cylinder cap back into the
  thirty-two-gon it is, and what stops the cage from drawing the fan inside it.
  A region whose outline is not one closed loop - a face with a hole, a pinched
  corner - is not drawn as one face: a ring that is not a loop draws lines the
  face does not have, so it falls back to one face per triangle.
* A tool whose whole point is triangles says so. `fe_edit_poke` builds one
  centre **per face**, not per triangle: a quad poked is four triangles round a
  single point, the way Blender's poke is, instead of six round two points with
  the quad's diagonal still running through the middle of it. Each fan triangle
  is stamped with its own face id as it is built (see *faces are written down*
  below), so the rebuild cannot fuse the fan back into the polygon it cut up and
  the tool cannot look like nothing happened.

A primitive's faces are written down when the shape is built. The pairing below
has to guess a quad from two triangles, and the guess is exact only while the
shape has not been touched; drag a cube's corner out far enough and its diagonal
is no longer the longest side of both halves, so the quad is nothing but
triangles and the cage draws that diagonal. `feQuadRings()` reads the shape once,
at the moment it is built - the same rule the kernel uses, applied to a shape
that is quads by construction - and `withQuadFaces()` stores the answer as face
rings. Every quad primitive (cube, plane, grid, ring, torus, knot) declares its
faces that way; a sphere's pole rows and a cone's side are left to the pairing,
which handles real folds correctly.

### Faces are written down, not guessed

The two rules above read the *shape*. They are exact while the shape is what the
model was drawn with, and they are the wrong question the moment an edit changes
it: drag one corner of a cube out far enough and its side stops looking like a
quad, and the diagonal it never had comes back. That is not a heuristic that can
be tuned - it is a guess, and the answer was known all along, by whoever built
the geometry.

So every triangle carries the id of the face it belongs to (`M.ftag`, read back
with `fe_edit_tri_tag_ptr` / `fe_edit_tri_tag_count`). The id is stamped by
`addTri()` from `g_tagPending` while a tool is building - a rim wall is one quad, so
both of its triangles get one id; a subdivided piece, a fan triangle and a copy
get one each - and `buildQuadGroups()` puts the triangles of one id together as
one face, walking their **outline** for the ring. It runs before the shape tests,
so a written-down face is never guessed at again, and anything a tool left
untagged is still decided by shape exactly as before.

Two properties make it safe:

* **A tag that does not close is not a face.** If an id's triangles do not form
  one closed loop - two shells fused by a drag, a copy of the face somewhere else
  - the walk fails and those triangles become faces of their own, which is the old
  behaviour and never worse than drawing a ring that is not there.
* **A tag never names a different mesh.** The ids are rewritten at the end of
  every rebuild (one per face) and thrown away by `fe_edit_reset`, so a fresh
  upload cannot inherit the previous mesh's faces, and a removal that compacts
  the triangle table (`removeMarkedTris`, `removeDegenerateTris`, `compactMesh`)
  moves the ids with the triangles.

Tools declare what they build, because the tool is what knows: both
`duplicateMarkedFaces` wall loops (region rim and individual), the whole-surface
copy (one id per source face, so the copy is not twenty-four triangles), the
individual and region inset rings, the subdivide pieces and the poke fan. A
subdivide is the one case where "what was built" depends on what was cut: a
triangle cut on *every* edge is cut into faces of its own, so its pieces are left
untagged and the shape pairs them back into quads (which is why subdividing a
cube gives twenty-four quads and not six eight-corner rings); a triangle cut on
one or two edges is a face whose outline merely gained a corner, so its pieces
keep the face's id and the whole side stays one ring.

A tool that works "on each face" works on the *face*, not on its triangles.
Individual mode (extrude, inset) moves one piece of geometry per face: its own
copy of the face's vertices, its own wall round the face's **outline**, and the
wall is found from each triangle's winding (`edgeInsideFace`, `captureFace` in
`fe_editmesh_tools.cpp`) so an edge whose second triangle is inside the same face
- a quad's diagonal, a fan's spoke - gets no wall at all. Working per triangle is
what used to leave two coincident walls under the diagonal of every quad that was
extruded or inset on its own.

Bevel writes down what it builds and never separates the triangles of one face:
the sector split unions two triangles that belong to the same face whatever is
being beveled (the edge between them is the face's own diagonal, not a seam), each
chamfer along an edge is one face, and each corner cut is one face - its fan's
outline, not one triangle per spoke. A *vertex* bevel also opens a gap on every
edge that touches a beveled corner; without it the corner patch was a lid over a
hole and a beveled cube had forty-eight open edges. Measured on a cube: one face
beveled is ten quads and no triangles, every face beveled is twenty-six faces
(six sides, twelve chamfers, eight corner triangles) and the surface is closed.

A face also survives leaving the mode. The rows above are written onto the
**cage** - the unsplit mesh the editor commits - and the cage is kept beside the
object as `userData.feEditCage`, because `object.geometry` becomes a *display*
mesh whenever the shading had to be baked into split normals (any flat or mixed
mesh). Before that cage was only kept when a modifier stack asked for it, so a
flat mesh left the mode with its rings thrown away and the next session re-guessed
its faces from a shape the user had already dragged - a bent quad stops passing
any shape test, and it came back as two triangles with a diagonal across it. The
rings are also translated onto the display mesh (by position, since the split
pass only copies points), which is where the viewport's Object Mode wireframe
reads them: without that, Wireframe shading inferred quads from the bent shape
and drew the diagonal there instead.

The overlay draws the **face rings**, not the edge table: `fe_edit_face_start_ptr`
and `fe_edit_face_ring_ptr` are the model's own boundary, so no interior edge can
be drawn even on a face that has been deformed. The edge table still answers
picking and the edge selection; the drawn line list is cached against the
topology counts so a drag does not rebuild it every frame.

## Kernel ABI

Lifecycle and readback:

```
fe_edit_reset            fe_edit_upload(vc, pos, tc, idx, colors, normals)
fe_edit_vert_count       fe_edit_tri_count        fe_edit_edge_count
fe_edit_tri_tag_ptr      fe_edit_tri_tag_count
fe_edit_max_verts        fe_edit_has_color
fe_edit_pos_interleaved_ptr   fe_edit_color_interleaved_ptr
fe_edit_idx_ptr          fe_edit_edge_ptr         fe_edit_edge_b_ptr
fe_edit_edge_face_ptr    fe_edit_edge_sel_ptr     fe_edit_vert_sel_ptr
fe_edit_face_sel_ptr     fe_edit_stats_ptr        fe_edit_bounds_ptr
```

Selection (`kind`: 0 vertex, 1 edge, 2 face; `op`: 0 replace, 1 add, 2 subtract,
3 toggle):

```
fe_edit_set_mode   fe_edit_get_mode   fe_edit_select_all   fe_edit_select_none
fe_edit_select_invert   fe_edit_sel_count   fe_edit_select_by_index
fe_edit_select_linked   fe_edit_select_more   fe_edit_select_less
fe_edit_select_similar  fe_edit_select_random
fe_edit_select_box(clip, x0, y0, x1, y1, op, xray)
fe_edit_select_circle(clip, cx, cy, radius, op, xray, aspect)
fe_edit_pick(clip, cx, cy)
fe_edit_select_loop(seedEdge)
```

Screen-space selectors take **normalised** coordinates: `(0,0)` is the top-left
of the viewport, `(1,1)` the bottom-right. `clip` is a column-major
projection × view × model matrix, the same array `THREE.Matrix4.elements`
provides. The circle takes the viewport's width/height ratio so a circle dragged
on a portrait phone selects a circle, not an ellipse.

Transforms (`axis`: 0 all, 1 X, 2 Y, 3 Z, 4 XY, 5 YZ, 6 XZ):

```
fe_edit_move(dx, dy, dz, axis)      fe_edit_rotate(angleDeg, axis)
fe_edit_scale(sx, sy, sz, axis)     fe_edit_shrink_fatten(amount)
fe_edit_shear(amount, axis, dir)    fe_edit_to_sphere(factor)
fe_edit_bend(angleDeg, axis)        fe_edit_randomize(amount, seed)
fe_edit_align(axis)                 fe_edit_mirror(axis, merge)
fe_edit_slide(amount)
fe_edit_set_proportional(enabled, falloff, radius, connected)
fe_edit_set_pivot(mode, x, y, z)    fe_edit_set_snap(mode, increment)
```

Topology:

```
fe_edit_extrude(distance, individual)   fe_edit_inset(thickness, individual)
fe_edit_subdivide(mode, smooth)         fe_edit_bevel(width, aroundVertices)
fe_edit_poke        fe_edit_duplicate        fe_edit_split
fe_edit_fill        fe_edit_bridge
fe_edit_merge_center                     fe_edit_merge_distance(threshold)
fe_edit_collapse    fe_edit_delete(kind)
fe_edit_bisect(px,py,pz, nx,ny,nz, keepPositive, fillCut, clearOther)
fe_edit_symmetrize(axis)
```

Shading and history:

```
fe_edit_set_shade   fe_edit_get_shade   fe_edit_shade_state   fe_edit_face_shade_ptr
fe_edit_face_shade_count  fe_edit_upload_face_shade(ptr, count)
fe_edit_build_render  fe_edit_build_render_split  fe_edit_render_weld_ptr
fe_edit_mark_sharp   fe_edit_mark_seam
fe_edit_sharp_count fe_edit_seam_count  fe_edit_recalc_normals(outside)
fe_edit_flip_normals
fe_edit_undo_push   fe_edit_undo   fe_edit_redo
fe_edit_undo_depth  fe_edit_redo_depth   fe_edit_undo_clear
```

## What transforms turn about, and which edges are drawn

Two kernel settings were reachable only from a script until they got a control;
both change what the next action does rather than what is selected.

**Pivot** (`fe_edit_set_pivot`). Rotate and scale turn about a point. Mode 0 is
the median of the selection; mode 1 is the 3D cursor, read from the app's own
`eng.cursor3d` so the pivot and the cursor on screen cannot disagree. The
control offers those two and no more.

Mode 2 exists in the kernel's signature and is **not implemented**: `pivotPoint`
tests `g_pivotMode == 1`, and everything else including 2 falls through to the
median. Measured over a cube scaled 2× with the cursor parked at (5,0,0):

| mode | x range after scale |
| --- | --- |
| 0 median | −2 … 2 |
| 1 cursor | −7 … 0 |
| 2 "individual" | −2 … 2 — identical to median |

So it is not in the dropdown. A third option that silently behaves as the first
is the kind of control this mode is meant not to have.

**Display angle** (`fe_edit_set_display_angle`). The edge table is built from
triangles, so a triangulated quad carries a diagonal and a fan carries spokes.
The kernel hides an edge whose two triangles are within this angle of each
other. The default is the kernel's own `0.6 rad` (34°). Measured on a folded
pair of triangles (one flat, one at ~40°):

| angle | edges drawn |
| --- | --- |
| 0–20° | 5 (the fold reads as one face) |
| 45–180° | 4 (the fold is a real crease and is drawn) |

Both are applied when Edit Mode is entered, so a session does not depend on
touching the controls first, and both are exposed as `FEEditMode.setPivot()` /
`setDisplayAngle()` so a shortcut or a test can drive them without the DOM.

## Limits

- 16 384 vertices, 32 768 triangles, 65 536 edges. A larger mesh is refused by
  `fe_edit_upload` (return 0) and the UI says so instead of truncating the model.
- 48 undo steps, in a 6 MB byte pool that compacts when full.
- One selection mode at a time; the selection survives a topology change only
  where the vertices survive it.

## What is not here, on purpose

- **N-gon dissolve / triangulate.** The kernel stores triangles. Dissolving an
  edge of two coplanar triangles and re-splitting the result along a different
  diagonal is visually identical and topologically pointless, so the mesh tools
  offer *collapse* and *weld* instead of pretending to have polygons.
- **Multi-segment bevel.** Bevel is one chamfer segment. Segments would need a
  ring of parallel edge loops that a triangle mesh cannot express without a
  half-edge structure.
- **Edge loops where the topology has none.** Edge Loop Select walks through
  valence-4 vertices; on a triangulated cube it correctly selects nothing rather
  than inventing a loop.
- **UV unwrap, vertex groups, weight paint.** Those are Object Mode features, not
  mesh editing, and are not wired to this kernel yet.

## Tests

- `cpp/tests/fe_editmesh_tests.cpp` — native suite over the kernel (topology
  invariants, volume preservation, undo/redo, render-mesh splitting, picking),
  built by `tests/cpp-editmesh.test.mjs` and by CMake/ctest.
- `tests/cpp-editmesh.test.mjs` — the same kernel through the shipped
  `wasm/fe_core_engine.wasm`, plus a check that every tool in the UI maps to a
  real export and to a real icon.
- `tests/edit-mode-bridge.test.mjs` — drives `edit-mode.js` against the real
  kernel with a stub three.js: upload, tool calls, geometry write-back, flat
  shading, undo, and the canonical mesh coming back on exit.

## The panel's own layout

The sheet is a flex column with a fixed bottom edge, so every direct child of
it is a flex item, and a flex item shrinks by default. The rule that prevented
that named `#edit-sheet-head`; the element carries the class `edit-sheet-head`
and the id `edit-category-bar`. No element ever had the id, so the rule was
dead and the category row, the mode row and the tool row all compressed until
their labels were cut in half.

The arrangement now:

| Row | Scrolls? | Notes |
| --- | --- | --- |
| `.sheet-grip` | no | first child, the handle |
| `.edit-sheet-head` | no | categories, See through, Snap, Done |
| `#edit-sheet-body` | **yes** | everything else, `flex: 1 1 auto; min-height: 0` |

`min-height: 0` is the part that is easy to leave out: without it a flex child
refuses to shrink below its content and pushes the fixed rows out of the panel
rather than scrolling, which looks like a panel that grew a tail.

Rows appear when they apply to the selected tool:

| Row | Tools it appears for |
| --- | --- |
| amount slider | whichever tool declares `amount` |
| axis | `move`, `rotate`, `scale`, `shear`, `bend`, `align` |
| proportional | `edit-prop` toggle |
| pivot / edge angle | the Transform category, and Extrude |
| exact | `exact` |

The pivot row is a three-column grid rather than one line of five items. Side
by side it wants about 380px and a phone gives the sheet 320, which is how the
`34°` readout ended up clipped at the right edge of the panel.

## Resizing the panel

The handle drags up to a ceiling and down to a floor. The ceiling is 62% of the
viewport for the edit sheet (`SHEET_CEILING`), and `ceilingFor` always adds
90px above the measured height so a resting panel is never already at its cap -
at the old 34% it effectively was, and the handle looked dead. The floor
(`floorFor`) lets a capped sheet be pulled down to make room for the model
without being closed; a sheet with no ceiling still refuses to shrink.
