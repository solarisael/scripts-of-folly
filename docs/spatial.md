# Spatial scenes

Use `scripts-of-folly/spatial` for a 3D atlas on the document's shared GPU. Keep the links, labels and an alternative to pointer input in HTML. Give the canvas a CSS size and an accessible name.

```js
import { create_atlas, attach_atlas_controls, SPATIAL_LOD } from "scripts-of-folly/spatial";

const atlas = await create_atlas(canvas, { zone: 1 });
atlas.node({ id: 1, x: -70, y: 0, radius: 8, color: 0xffcc66ff });
atlas.node({ id: 2, x: 70, y: 0, z: -20, radius: 6 });
atlas.edge({ id: 1, src: 1, dst: 2, weight: 1.5 });
await atlas.render();

const controls = attach_atlas_controls(canvas, atlas, {
  on_select(id) {
    if (id && atlas.lod === SPATIAL_LOD.MICRO) showDetails(id);
  },
});
```

`width`, `height` and `dpr` default to the canvas dimensions and device pixel ratio. Call `atlas.viewport(width, height, dpr)` after a resize. Use `max_pixels` to limit the physical output. See the [compositor](scenes.md) for `backend`, `open_gpu`, `share` and `zone`.

Edits in one task share a render. `await atlas.render()` requests a frame and reports errors. Motion uses the [document clock](rendering.md). When `awake` becomes false, the atlas stops requesting frames. `stats` counts frames, data uploads, logical bytes, packs and packed records (`nodes`, `edges`). `pack_ms` is cumulative. `last_pack_ms` is zero on a frame that reuses the data. `on_frame(now)` and `on_upload(bytes)` report draws and data transfers.

Call `atlas.dispose()` when you remove the scene. A route swap, document stop or abort of the supplied `signal` also disposes it. `atlas.signal` aborts at disposal. Check `disposed` before using a retained atlas. Device replacement keeps the world and uploads its records to the new `backend`.

## Controls

Import `attach_atlas_controls` from `scripts-of-folly/spatial` or `scripts-of-folly/spatial/input`. Call `controls.dispose()` to detach without closing the atlas. The controls also detach when the atlas closes or the optional controls `signal` aborts.

| Input | Action |
| --- | --- |
| Click or tap | Select on release. A miss clears selection. |
| Primary drag | Orbit. Hold Shift or use the middle or right button to pan. |
| Wheel or pinch | Zoom about the pointer or pinch midpoint. Move two fingers together to pan. |
| Arrow keys / W A S D | Orbit / pan with the canvas focused. |
| `+` / `-` | Zoom in / out. |
| Escape / `0` or `R` | Clear selection / reset the camera. |

`deadzone` (5 CSS pixels) separates a click from a drag. `padding` (0) expands the pick radius. `hover_ms` (50) delays the hover change; use 0 for immediate feedback. Dragging suspends hover picks. Set `inertia: false` to omit the release glide. `reduced_motion` defaults to the live system preference. Reduced motion removes the glide and snaps camera moves to their targets.

Use `on_hover(id)` and `on_select(id, event)` to update HTML. Supply `on_reset(event)` to replace the default `fly_to()` reset. Do not install a second click handler to select the same item.

Set `bounds: { min: [x0, y0, z0], max: [x1, y1, z1] }` to limit the camera focus. A drag can stretch past the box. Release to return to the boundary. Without `bounds` the controls do not limit the focus to your data.

## Records

IDs are nonzero unsigned 32-bit integers, unique within each record type. Set an existing ID to edit a record. Edits return true on change. Coordinates use world units with positive Y up. Omit Z for a flat scene.

- `territory({ id, x, y, z, radius, flags })` defines a sphere. `anchor(territoryId, nodeId)` returns a deterministic point in it or `null` for a missing territory. A new node does not move its neighbors.
- `node({ id, x, y, z, radius, kind, weight, color, flags })` accepts straight `0xRRGGBBAA` color. `target(id, x, y, z)` moves a node smoothly.
- `edge({ id, src, dst, kind, weight, flags })` connects two existing nodes. `weight` sets the width in CSS pixels. Set `SPATIAL_FLAG.HIDDEN` to omit a node or edge. An invisible endpoint also hides its edges.
- `remove_node(id)` removes the node and all its edges. `remove_edge(id)` and `remove_territory(id)` remove single records.

## Camera and picking

- `fly_to({ x, y, z, zoom, yaw, pitch, instant })` sets the focus and orientation. At zero angles the camera looks down the negative Z axis. `pan(dx, dy)` drags the scene in CSS pixels. `orbit(yaw, pitch)` adds radians.
- `zoom(factor)` multiplies magnification. `zoom_at(x, y, factor, instant)` keeps the point under the cursor fixed. `snap()` completes pending camera motion. At zoom 1, one unit at the focus spans one CSS pixel. `lod` is `SPATIAL_LOD.MACRO` below 0.75, `MESO` below 2 and `MICRO` from 2.
- `halt()` stops at the displayed pose. `constrain(bounds, softness)` limits the target focus to a box. `softness` specifies the maximum stretch in CSS pixels. It defaults to 0.
- `slice(min, max, feather)` selects a world Z range. The outer margin fades over `feather` units. `slice()` or invalid bounds clear the filter. Read `slice_range` for a copy of the three values.
- `hit(x, y, padding)` picks in CSS pixels from the top left. `ray([x,y,z], [dx,dy,dz])` picks the nearest forward sphere in world space. Both return 0 for a miss. A bounding volume hierarchy (BVH) skips groups of nodes. Camera motion does not rebuild it. See [measurements](performance.md).
- `highlight(hoverId, selectedId)` sets the two IDs. Use 0 to clear either one. Read `hovered` and `selected` for the current IDs.

## World data and projection

`create_spatial({ width, height, dpr })` creates a world without a canvas. Call `step(deltaMilliseconds)` while `awake` is true. Call `dispose()` when done.

`pack()` returns `{ nodes, edges, generation, width, height, dpr }`. Compare `generation` with the last successful upload **on the same device**. Only data edits and node animation require new records. Orbit, pan, zoom, flight, viewport, slice and highlight changes upload **zero data texture bytes**. The two draws each have a 128-byte uniform block.

`view_proj` is a column-major 4×4 matrix with depth in [0, 1]. Subtract `origin` from each position **before** multiplying by the matrix. Read both and `slice_range` on the same step. These snapshots survive WASM memory growth. Coordinates use single precision. Near one billion, positions less than 64 units apart can round to the same coordinate. Use local units for finer detail.

Each row below is one RGBA32F texel. `SPATIAL_LAYOUT.NODE_FLOATS` and `EDGE_FLOATS` give the record strides in floats. For a 1024-wide texture, texel `i` is at `(i & 1023, i >> 10)`.

| Record | Byte offset | Four components |
| --- | ---: | --- |
| Node, 48 bytes | 0 | World X, Y, Z, radius |
| | 16 | Red, green, blue, alpha in [0, 1] |
| | 32 | Kind, weight, low 16 ID bits, high 16 ID bits |
| Edge, 32 bytes | 0 | Source X, Y, Z, width |
| | 16 | Destination X, Y, Z, kind |

The vertex shader clips edges before perspective division and applies the weaker endpoint's slice coverage. It draws edges first, then nodes in stable ID order, with hover and selection last. A shared fragment shader draws the soft edges and rings. Blending uses premultiplied color, not an opaque depth buffer.

`nodes` and `edges` are borrowed `Float32Array` views. Use them synchronously. Another call can move storage or grow WASM memory. Call `pack()` again for fresh views. Copy only to keep a snapshot. Public lengths exclude padding. The atlas uploads the final partial row of a multirow texture with zero padding.
