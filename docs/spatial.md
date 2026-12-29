# Spatial scenes

Use `scripts-of-folly/spatial` to put a 3D scene on the document's shared GPU. Keep the links, labels and keyboard controls in HTML. Do not make the canvas the only way to select an item.

```js
import { create_atlas, SPATIAL_LOD } from "scripts-of-folly/spatial";

const atlas = await create_atlas(canvas, { zone: 1 });
atlas.node({ id: 1, x: -70, y: 0, radius: 8, color: 0xffcc66ff });
atlas.node({ id: 2, x: 70, y: 0, z: -20, radius: 6 });
atlas.edge({ id: 1, src: 1, dst: 2, weight: 1.5 });
await atlas.render();

canvas.addEventListener("click", (event) => {
  const rect = canvas.getBoundingClientRect();
  const id = atlas.hit(event.clientX - rect.left, event.clientY - rect.top, 4);
  atlas.highlight(0, id);
  if (id && atlas.lod === SPATIAL_LOD.MICRO) showDetails(id);
});
```

Give the canvas a CSS size. Call `atlas.viewport(width, height, dpr)` after a resize. The defaults are the canvas size and the device pixel ratio. Set `max_pixels` to bound the physical output. `backend`, `open_gpu`, `share` and `zone` have the same meanings as in the [compositor](scenes.md).

Edits in the same task share a render. `await atlas.render()` requests an explicit frame and reports errors. Motion uses the document frame loop. When motion stops, Folly does not submit more frames or upload unchanged data. `stats` reports completed frames, upload bytes, upload and pack counts, pack time in milliseconds and visible record counts. Optional `on_frame(now)` and `on_upload(bytes)` callbacks report draw and transfer activity.

Call `dispose()` when you remove the scene. A route swap, document stop or abort of the supplied `signal` also disposes it. Remove event listeners that you installed yourself. During a device replacement the world keeps its coordinates. Folly builds new GPU resources on the replacement device.

## Records and motion

IDs are nonzero unsigned 32-bit integers, unique within each record type. Set the same ID to update a record. The edit methods return true when the world changes.

- `territory({ id, x, y, z, radius, flags })` defines a sphere. `anchor(territoryId, nodeId)` returns a deterministic copy of a point in it, or `null` if the territory is missing. Placing a node does not move its neighbors.
- `node({ id, x, y, z, radius, kind, weight, color, flags })` uses world units, with positive Y up. Omit Z for a flat scene. `color` is a straight `0xRRGGBBAA` integer. Set `SPATIAL_FLAG.HIDDEN` to omit an item. `target(id, x, y, z)` moves a node smoothly.
- `edge({ id, src, dst, kind, weight, flags })` connects two existing nodes. Its weight is the width in CSS pixels. `remove_node(id)` also removes its edges. `remove_edge(id)` and `remove_territory(id)` remove single records.
- `fly_to({ x, y, z, zoom, yaw, pitch, instant })` sets the camera focus and orientation. At zero angles the camera looks down the negative Z axis. `pan(dx, dy)` drags the scene in CSS pixels. `orbit(yaw, pitch)` adds radians. `zoom(factor)` multiplies magnification. A zoom of 1 maps one unit at the focus to one CSS pixel. The LOD bands are macro below 0.75, meso below 2 and micro from 2.
- `slice(min, max, feather)` selects a world Z range. The outer margin fades over `feather` world units. `slice()` clears the filter. Nonfinite or unordered bounds disable it.
- `hit(x, y, padding)` picks at CSS pixel coordinates relative to the top left. `ray([x,y,z], [dx,dy,dz])` picks the nearest forward sphere in world space. Both return `0` for a miss. `highlight(hoverId, selectedId)` uses `0` to clear a highlight.

## Borrow packed data

For a custom renderer, `create_spatial({ width, height, dpr })` creates an independent world without a canvas. Call `step(deltaMilliseconds)` while `awake` is true.
`view_proj` is a camera-relative column-major 4×4 matrix with depth in [0, 1]. Subtract `origin` from each world position **before** multiplying by this matrix. Read both properties on the same step. They return independent copies that survive WASM memory growth.
Coordinates use single precision. At magnitudes near 1 billion, distinct positions less than 64 units apart can round to the same coordinate. Use local units when you need finer detail.
`pack()` returns `{ nodes, edges, generation, width, height, dpr }`. Compare `generation` with the last successful upload to the same device.

Each row below is one RGBA32F texel. `nodes` and `edges` are dense `Float32Array` views. The first texel of a record is at `recordIndex * texelsPerRecord`. For a 1024-wide data texture, texel `i` is at `(i & 1023, i >> 10)`.

| Record | Byte offset | Four components |
| --- | ---: | --- |
| Node, 48 bytes | 0 | Screen X, screen Y, projected radius in CSS pixels, depth |
| | 16 | Red, green, blue, alpha times slice coverage, all in [0, 1] |
| | 32 | Kind, weight, hover (0 or 1), selected (0 or 1) |
| Edge, 32 bytes | 0 | Source X, source Y, destination X, destination Y in CSS pixels |
| | 16 | Width, coverage, kind, flags |

The public arrays and upload counters exclude row padding. For a multirow texture the engine zeroes the final partial row after the last record. The atlas uploads that rectangle in one transfer per dirty plane.

Use the views synchronously. Another call can move the storage or grow WASM memory. Call `pack()` again to obtain valid views. Copy only if you need to keep a snapshot. Dispose the world when done.
